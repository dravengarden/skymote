//! The only program of ours inside a sandbox's virtual machine. It is process 1, runs commands as an ordinary user and
//! answers the runner over vsock. The runner does not trust it: whatever runs here may have taken it over.
mod downloads;

use serde::{Deserialize, Serialize};
use std::ffi::CString;
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

const PORT: u32 = 1;
const USER: u32 = 1000;
const GROUP: u32 = 100;
const OUTPUT_LIMIT: usize = 1024 * 1024;
const RETURNED: usize = 64 * 1024;
const FILE_LIMIT: u64 = 256 * 1024;
const RESERVED_BYTES: u64 = 96 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(tag = "do", rename_all = "lowercase")]
enum Request {
    Ping,
    Run { command: String, cwd: Option<String>, timeout_ms: u64 },
    Read { path: String },
    Write { path: String, size: u64 },
    Shutdown,
}

#[derive(Serialize, Default)]
struct Reply {
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    exit_code: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    stopped: Option<&'static str>,
    /// Lengths of the parts that follow the header line.
    parts: Vec<usize>,
}

fn check(result: libc::c_int) -> io::Result<libc::c_int> {
    if result < 0 { Err(io::Error::last_os_error()) } else { Ok(result) }
}
fn c(text: &str) -> io::Result<CString> {
    CString::new(text).map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "a NUL character is not allowed"))
}

fn mount(source: &str, target: &str, kind: &str, flags: libc::c_ulong, data: &str) -> io::Result<()> {
    let (s, t, k, d) = (c(source)?, c(target)?, c(kind)?, c(data)?);
    check(unsafe { libc::mount(s.as_ptr(), t.as_ptr(), k.as_ptr(), flags, d.as_ptr().cast()) })
        .map(drop)
        .map_err(|e| io::Error::other(format!("mount {target}: {e}")))
}

fn setup() -> io::Result<()> {
    let safe = libc::MS_NOSUID | libc::MS_NODEV;
    mount("proc", "/proc", "proc", safe | libc::MS_NOEXEC, "")?;
    mount("sys", "/sys", "sysfs", safe | libc::MS_NOEXEC | libc::MS_RDONLY, "")?;
    // The kernel may have mounted /dev already.
    if !fs::exists("/dev/null")? { mount("dev", "/dev", "devtmpfs", libc::MS_NOSUID, "mode=755")?; }
    fs::create_dir_all("/dev/shm")?;
    mount("shm", "/dev/shm", "tmpfs", safe, "size=64m,mode=1777")?;
    fs::create_dir_all("/dev/pts")?;
    mount("pts", "/dev/pts", "devpts", libc::MS_NOSUID | libc::MS_NOEXEC, "mode=620,ptmxmode=666")?;
    for (link, to) in [("/dev/fd", "/proc/self/fd"), ("/dev/stdin", "/proc/self/fd/0"), ("/dev/stdout", "/proc/self/fd/1"), ("/dev/stderr", "/proc/self/fd/2")] {
        let _ = std::os::unix::fs::symlink(to, link);
    }
    mount("cgroup", "/sys/fs/cgroup", "cgroup2", safe | libc::MS_NOEXEC, "")?;
    mount("/dev/vdb", "/disk", "ext4", safe, "")?;
    for (dir, mode) in [("/disk/work", 0o755), ("/disk/tmp", 0o1777)] {
        if !fs::exists(dir)? {
            fs::create_dir(dir)?;
            std::os::unix::fs::chown(dir, Some(USER), Some(GROUP))?;
            fs::set_permissions(dir, std::os::unix::fs::PermissionsExt::from_mode(mode))?;
        }
    }
    mount("/disk/work", "/work", "", libc::MS_BIND, "")?;
    mount("/disk/tmp", "/tmp", "", libc::MS_BIND, "")?;
    // Loopback for servers and tests inside one command. There is no other network device.
    unsafe {
        let s = check(libc::socket(libc::AF_INET, libc::SOCK_DGRAM | libc::SOCK_CLOEXEC, 0))?;
        let mut request: libc::ifreq = std::mem::zeroed();
        request.ifr_name[0] = b'l' as _;
        request.ifr_name[1] = b'o' as _;
        request.ifr_ifru.ifru_flags = (libc::IFF_UP | libc::IFF_RUNNING) as _;
        check(libc::ioctl(s, libc::SIOCSIFFLAGS as _, &request))?;
        libc::close(s);
    }
    let name = c("sandbox")?;
    check(unsafe { libc::sethostname(name.as_ptr(), 7) })?;
    // Commands together leave some memory for this program, so that it can still answer.
    fs::write("/sys/fs/cgroup/cgroup.subtree_control", "+memory +pids")?;
    fs::create_dir("/sys/fs/cgroup/commands")?;
    let total = fs::read_to_string("/proc/meminfo")?.lines().next().and_then(|l| l.split_whitespace().nth(1)?.parse::<u64>().ok()).unwrap_or(0) * 1024;
    fs::write("/sys/fs/cgroup/commands/memory.max", total.saturating_sub(RESERVED_BYTES).to_string())?;
    fs::write("/sys/fs/cgroup/commands/pids.max", "1024")?;
    fs::write("/sys/fs/cgroup/commands/cgroup.subtree_control", "+memory +pids")
}

/// Open `path` below /work. No `..`, absolute path or symbolic link can lead out of it.
fn open_inside(path: &str, flags: libc::c_int) -> io::Result<OwnedFd> {
    let (root, path) = (File::open("/work")?, c(path)?);
    let mut how: libc::open_how = unsafe { std::mem::zeroed() };
    // Without O_NONBLOCK, opening a pipe would wait for ever.
    let safe = if flags & libc::O_PATH != 0 { 0 } else { libc::O_NONBLOCK | libc::O_NOCTTY };
    how.flags = (flags | safe | libc::O_CLOEXEC) as u64;
    how.mode = if flags & libc::O_CREAT != 0 { 0o644 } else { 0 };
    how.resolve = libc::RESOLVE_BENEATH | libc::RESOLVE_NO_MAGICLINKS;
    let fd = unsafe { libc::syscall(libc::SYS_openat2, root.as_raw_fd(), path.as_ptr(), &how, size_of::<libc::open_how>()) };
    check(fd as _).map(|fd| unsafe { OwnedFd::from_raw_fd(fd) })
}

/// File access of this thread happens as the user who runs the commands.
fn as_user() {
    unsafe {
        libc::setfsgid(GROUP);
        libc::setfsuid(USER);
    }
}

fn read_file(path: &str) -> io::Result<Vec<u8>> {
    as_user();
    let file = File::from(open_inside(path, libc::O_RDONLY)?);
    let info = file.metadata()?;
    if !info.is_file() { return Err(io::Error::other("not a regular file")); }
    if info.len() > FILE_LIMIT { return Err(io::Error::other(format!("{} bytes, more than the limit of {FILE_LIMIT}. Work on it with commands inside the sandbox", info.len()))); }
    let mut data = Vec::new();
    file.take(FILE_LIMIT + 1).read_to_end(&mut data)?;
    if data.len() as u64 > FILE_LIMIT { return Err(io::Error::other("the file is growing")); }
    Ok(data)
}

fn write_file(path: &str, data: &[u8]) -> io::Result<()> {
    as_user();
    let mut dir = String::new();
    let parts: Vec<&str> = path.split('/').collect();
    for part in &parts[..parts.len() - 1] {
        dir.push_str(part);
        if !dir.is_empty() && open_inside(&dir, libc::O_PATH | libc::O_DIRECTORY).is_err() {
            let (parent, name) = dir.rsplit_once('/').unwrap_or((".", &dir));
            let (parent, name) = (open_inside(parent, libc::O_PATH | libc::O_DIRECTORY)?, c(name)?);
            // Another write may create it at the same moment.
            if unsafe { libc::mkdirat(parent.as_raw_fd(), name.as_ptr(), 0o755) } < 0 && io::Error::last_os_error().kind() != io::ErrorKind::AlreadyExists { return Err(io::Error::last_os_error()); }
        }
        dir.push('/');
    }
    let mut file = File::from(open_inside(path, libc::O_WRONLY | libc::O_CREAT)?);
    if !file.metadata()?.is_file() { return Err(io::Error::other("not a regular file")); }
    file.set_len(0)?;
    file.write_all(data)?;
    save()
}

/// What we report as done must survive the end of the virtual machine, which can come at any time.
fn save() -> io::Result<()> { check(unsafe { libc::syncfs(File::open("/work")?.as_raw_fd()) }).map(drop) }

/// Keeps the beginning and the end of a stream.
#[derive(Default)]
struct Kept { head: Vec<u8>, tail: Vec<u8>, total: usize }
impl Kept {
    fn add(&mut self, mut data: &[u8]) {
        self.total += data.len();
        let room = (RETURNED / 2 - self.head.len()).min(data.len());
        self.head.extend_from_slice(&data[..room]);
        data = &data[room..];
        self.tail.extend_from_slice(data);
        if self.tail.len() > RETURNED { self.tail.drain(..self.tail.len() - RETURNED / 2); }
    }
    fn finish(mut self) -> Vec<u8> {
        let from = self.tail.len().saturating_sub(RETURNED / 2);
        let left_out = self.total - self.head.len() - (self.tail.len() - from);
        if left_out > 0 {
            let _ = write!(self.head, "\n[{left_out} bytes left out. Write long output to a file and read the part you need.]\n");
        }
        self.head.extend_from_slice(&self.tail[from..]);
        self.head
    }
}

static NEXT: AtomicU64 = AtomicU64::new(0);

/// Run one command. If the runner closes the connection, the command ends.
fn run(command: &str, cwd: Option<&str>, timeout: Duration, client: RawFd) -> io::Result<(Reply, Vec<Vec<u8>>)> {
    let group = format!("/sys/fs/cgroup/commands/{}", NEXT.fetch_add(1, Ordering::Relaxed));
    fs::create_dir(&group)?;
    let result = run_in(&group, command, cwd, timeout, client);
    let _ = fs::write(format!("{group}/cgroup.kill"), "1");
    for _ in 0..200 {
        if fs::remove_dir(&group).is_ok() { break; }
        std::thread::sleep(Duration::from_millis(5));
    }
    save().map_err(|e| io::Error::other(format!("the command ended, but its files could not be saved: {e}")))?;
    result
}

fn run_in(group: &str, command: &str, cwd: Option<&str>, timeout: Duration, client: RawFd) -> io::Result<(Reply, Vec<Vec<u8>>)> {
    fs::write(format!("{group}/memory.oom.group"), "1")?;
    let dir = open_inside(cwd.unwrap_or("."), libc::O_PATH | libc::O_DIRECTORY).map_err(|e| io::Error::other(format!("cwd: {e}")))?;
    let (dir_fd, procs) = (dir.as_raw_fd(), fs::OpenOptions::new().write(true).open(format!("{group}/cgroup.procs"))?);
    let procs_fd = procs.as_raw_fd();
    c(command)?;
    let mut builder = Command::new("/bin/bash");
    builder.arg("-c").arg(command).env_clear().envs([("HOME", "/work"), ("PATH", "/bin"), ("LANG", "C.UTF-8"), ("TMPDIR", "/tmp"), ("USER", "agent")]);
    if downloads::allowed() { builder.envs(downloads::SETTINGS); }
    builder.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    unsafe {
        builder.pre_exec(move || {
            check(libc::write(procs_fd, b"0".as_ptr().cast(), 1) as _)?;
            check(libc::fchdir(dir_fd))?;
            check(libc::setsid())?;
            check(libc::setgroups(0, std::ptr::null()))?;
            check(libc::setresgid(GROUP, GROUP, GROUP))?;
            check(libc::setresuid(USER, USER, USER))?;
            check(libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0))?;
            Ok(())
        });
    }
    let mut child = builder.spawn()?;
    let mut pipes = [File::from(OwnedFd::from(child.stdout.take().unwrap())), File::from(OwnedFd::from(child.stderr.take().unwrap()))];
    let ended = unsafe { OwnedFd::from_raw_fd(check(libc::syscall(libc::SYS_pidfd_open, child.id(), 0) as _)?) };
    let (deadline, mut open, mut kept, mut stopped) = (Instant::now() + timeout, [true, true], [Kept::default(), Kept::default()], None);
    let mut buffer = vec![0u8; 64 * 1024];
    let kill = || fs::write(format!("{group}/cgroup.kill"), "1");
    let mut killed = false;
    while open[0] || open[1] || !killed {
        let mut polled = [
            libc::pollfd { fd: if open[0] { pipes[0].as_raw_fd() } else { -1 }, events: libc::POLLIN, revents: 0 },
            libc::pollfd { fd: if open[1] { pipes[1].as_raw_fd() } else { -1 }, events: libc::POLLIN, revents: 0 },
            libc::pollfd { fd: if killed { -1 } else { ended.as_raw_fd() }, events: libc::POLLIN, revents: 0 },
            libc::pollfd { fd: if killed { -1 } else { client }, events: libc::POLLRDHUP, revents: 0 },
        ];
        let left = if killed { 2000 } else { deadline.saturating_duration_since(Instant::now()).as_millis().min(i32::MAX as u128 - 1) as i32 + 1 };
        let ready = unsafe { libc::poll(polled.as_mut_ptr(), 4, left) };
        if ready < 0 {
            if io::Error::last_os_error().kind() == io::ErrorKind::Interrupted { continue; }
            return Err(io::Error::last_os_error());
        }
        if ready == 0 && killed { break; }
        for i in 0..2 {
            if polled[i].revents == 0 { continue; }
            match pipes[i].read(&mut buffer) {
                Ok(0) | Err(_) => open[i] = false,
                Ok(n) => kept[i].add(&buffer[..n]),
            }
        }
        if killed { continue; }
        if kept[0].total + kept[1].total > OUTPUT_LIMIT { stopped = Some("output"); }
        else if Instant::now() >= deadline { stopped = Some("timeout"); }
        else if polled[3].revents != 0 { stopped = Some("lost"); }
        // Whatever the command left in the background ends with it.
        if stopped.is_some() || polled[2].revents != 0 { kill()?; killed = true; }
    }
    let status = child.wait()?;
    let memory = fs::read_to_string(format!("{group}/memory.events"))?.lines().any(|l| l.strip_prefix("oom_kill ").is_some_and(|n| n != "0"));
    if memory && stopped.is_none() { stopped = Some("memory"); }
    let exit_code = if stopped == Some("timeout") { 124 } else { status.code().unwrap_or_else(|| 128 + status.signal().unwrap_or(0)) };
    let parts: Vec<Vec<u8>> = kept.into_iter().map(Kept::finish).collect();
    Ok((Reply { exit_code: Some(if stopped.is_some() && exit_code == 0 { 137 } else { exit_code }), stopped, ..Reply::default() }, parts))
}

fn serve(stream: File) -> io::Result<()> {
    let mut reader = BufReader::new(stream.try_clone()?);
    let mut line = String::new();
    reader.by_ref().take(1024 * 1024).read_line(&mut line)?;
    let request: Request = serde_json::from_str(&line)?;
    let result = match request {
        Request::Ping => Ok((Reply::default(), vec![])),
        Request::Run { command, cwd, timeout_ms } => run(&command, cwd.as_deref(), Duration::from_millis(timeout_ms), stream.as_raw_fd()),
        Request::Read { path } => read_file(&path).map(|data| (Reply::default(), vec![data])).map_err(|e| io::Error::other(format!("{path}: {e}"))),
        Request::Write { path, size } => {
            let mut data = Vec::new();
            reader.take(size.min(FILE_LIMIT)).read_to_end(&mut data)?;
            if data.len() as u64 != size { return Ok(()); }
            write_file(&path, &data).map(|()| (Reply::default(), vec![])).map_err(|e| io::Error::other(format!("{path}: {e}")))
        }
        Request::Shutdown => {
            let _ = fs::write("/sys/fs/cgroup/commands/cgroup.kill", "1");
            power_off()
        }
    };
    let (mut reply, parts) = result.unwrap_or_else(|e| (Reply { error: Some(e.to_string()), ..Reply::default() }, vec![]));
    reply.parts = parts.iter().map(Vec::len).collect();
    let mut out = &stream;
    out.write_all(serde_json::to_string(&reply)?.as_bytes())?;
    out.write_all(b"\n")?;
    for part in parts { out.write_all(&part)?; }
    Ok(())
}

fn power_off() -> ! {
    unsafe {
        libc::sync();
        libc::reboot(libc::RB_AUTOBOOT); // the virtual machine ends
        libc::_exit(1)
    }
}

/// Accept connections of the runner on one port, for ever.
fn listen(port: u32, each: fn(File)) -> io::Result<()> {
    let listener = unsafe {
        let s = check(libc::socket(libc::AF_VSOCK, libc::SOCK_STREAM | libc::SOCK_CLOEXEC, 0))?;
        let mut address: libc::sockaddr_vm = std::mem::zeroed();
        address.svm_family = libc::AF_VSOCK as _;
        address.svm_cid = libc::VMADDR_CID_ANY;
        address.svm_port = port;
        check(libc::bind(s, (&raw const address).cast(), size_of::<libc::sockaddr_vm>() as _))?;
        check(libc::listen(s, 64))?;
        s
    };
    loop {
        let client = check(unsafe { libc::accept4(listener, std::ptr::null_mut(), std::ptr::null_mut(), libc::SOCK_CLOEXEC) })?;
        each(unsafe { File::from_raw_fd(client) });
    }
}

fn main() {
    if let Err(e) = setup() {
        eprintln!("skymote-guest: {e}");
        power_off();
    }
    // Process 1 only collects ended processes; a child does the work, so the two never take each other's children.
    let worker = unsafe { libc::fork() };
    if worker == 0 {
        if downloads::allowed() {
            if let Err(e) = downloads::listen() { eprintln!("skymote-guest: {e}"); }
            std::thread::spawn(|| listen(downloads::PORT, downloads::add));
        }
        // A new thread each time: `as_user` changes the thread for good.
        let each = |stream| { std::thread::spawn(move || if let Err(e) = serve(stream) { eprintln!("skymote-guest: {e}") }); };
        if let Err(e) = listen(PORT, each) { eprintln!("skymote-guest: {e}"); }
        std::process::exit(1);
    }
    loop {
        let pid = unsafe { libc::wait(std::ptr::null_mut()) };
        if pid == worker || pid < 0 { power_off(); }
    }
}
