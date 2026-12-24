//! All sandboxes of this machine: their directories, virtual machines and commands.
use crate::{config::Config, downloads::Downloads, vm::{LARGEST_FILE, LARGEST_OUTPUT, Vm, ask}};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{collections::{HashMap, VecDeque}, fs, io::{Read, Write}, os::fd::AsRawFd, path::{Path, PathBuf}, sync::{Arc, Mutex as SyncMutex}, time::{Duration, SystemTime}};
use tokio::{sync::{Mutex, Notify, OnceCell, watch}, time::{Instant, sleep, timeout, timeout_at}};

/// What a request gets instead of an answer.
#[derive(Clone, Debug)]
pub struct Refusal(pub u16, pub String);
type Answer<T> = Result<T, Refusal>;
fn refuse<T>(status: u16, text: impl Into<String>) -> Answer<T> { Err(Refusal(status, text.into())) }
fn broken(error: std::io::Error) -> Refusal { eprintln!("error: {error}"); Refusal(500, "The machine failed to do this".into()) }

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Outcome {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stopped: Option<String>,
}
impl Outcome {
    fn lost() -> Self { Self { exit_code: 137, stdout: String::new(), stderr: "The command was interrupted and its result is lost. It will not start again.".into(), stopped: Some("lost".into()) } }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunRequest { pub key: String, pub op: String, pub command: String, pub cwd: Option<String>, pub timeout_ms: u64 }

/// `watched` counts who waits for the command, and holds the time the last one left.
pub struct Op { result: watch::Receiver<Option<Answer<Outcome>>>, stop: Notify, watched: SyncMutex<(usize, Instant)> }

/// Someone waits for the command. Dropped when the connection ends.
struct Watcher(Arc<Op>);
impl Watcher {
    fn new(op: Arc<Op>) -> Self { op.watched.lock().unwrap().0 += 1; Self(op) }
}
impl Drop for Watcher {
    fn drop(&mut self) { let mut watched = self.0.watched.lock().unwrap(); *watched = (watched.0 - 1, Instant::now()); }
}
pub enum Started { Done(Outcome), Running(Arc<Op>) }
impl Started {
    /// Wait for the end. Dropping the future only ends the waiting; a command nobody waits for is stopped later.
    pub async fn finish(self) -> Answer<Outcome> {
        let op = match self { Self::Done(outcome) => return Ok(outcome), Self::Running(op) => op };
        let watcher = Watcher::new(op);
        let mut result = watcher.0.result.clone();
        let ended = result.wait_for(Option::is_some).await.ok().and_then(|r| r.clone());
        ended.unwrap_or_else(|| Ok(Outcome::lost()))
    }
}

/// The hashes of a sandbox's key and of an `op` in it.
type Name = (String, String);

struct Running { vm: Vm, users: usize, idle_since: Instant }

pub struct Machine {
    config: Config,
    vms: Mutex<HashMap<String, Running>>,
    ops: SyncMutex<HashMap<Name, Arc<Op>>>,
    writes: SyncMutex<VecDeque<(Name, Arc<OnceCell<()>>)>>,
    downloads: Option<Arc<Downloads>>,
}

/// Enough for all writes that can still be repeated: a lost connection is replaced within seconds.
const WRITES_REMEMBERED: usize = 4096;
/// Commands that run or wait for their turn, for all sandboxes.
const COMMANDS: usize = 128;
const LONGEST_COMMAND: usize = 256 * 1024;
/// Results are kept outside the sandbox's disk, so they have their own limit.
const RESULTS_BYTES: u64 = 128 * 1024 * 1024;

/// Names from requests never become paths.
fn hash(text: &str) -> String { Sha256::digest(text.as_bytes()).iter().take(20).map(|b| format!("{b:02x}")).collect() }

/// A name that nobody can guess: whoever knows the directory of a virtual machine might reach its socket.
fn random_name() -> std::io::Result<String> {
    let mut bytes = [0; 16];
    fs::File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

fn sync_dir(path: &Path) -> std::io::Result<()> { fs::File::open(path)?.sync_all() }

impl Machine {
    pub fn new(config: Config) -> std::io::Result<Arc<Self>> {
        fs::create_dir_all(config.state_dir.join("boxes"))?;
        // Left by a runner that ended while it created or removed a sandbox.
        let unfinished = config.state_dir.join("unfinished");
        let _ = fs::remove_dir_all(&unfinished);
        fs::create_dir(unfinished)?;
        let downloads = config.downloads.clone().map(|socket| Downloads::new(socket, &config));
        Ok(Arc::new(Self { downloads, config, vms: Mutex::default(), ops: SyncMutex::default(), writes: SyncMutex::default() }))
    }

    fn home(&self, id: &str) -> PathBuf { self.config.state_dir.join("boxes").join(id) }
    fn existing(&self, id: &str) -> Answer<PathBuf> {
        let home = self.home(id);
        if !home.join("disk").exists() { return refuse(404, "This sandbox no longer exists. Destroy it and create it again."); }
        let _ = fs::write(home.join("used"), "");
        Ok(home)
    }

    pub async fn open(&self, key: &str) -> Answer<()> {
        let (id, limits) = (hash(key), &self.config.limits);
        let _guard = self.vms.lock().await;
        if self.existing(&id).is_ok() { return Ok(()); }
        if fs::read_dir(self.config.state_dir.join("boxes")).map_err(broken)?.count() >= limits.sandboxes { return refuse(503, format!("This machine already has {} sandboxes, its limit. Unused ones are removed after a day.", limits.sandboxes)); }
        let mut space: libc::statvfs = unsafe { std::mem::zeroed() };
        let path = std::ffi::CString::new(self.config.state_dir.as_os_str().as_encoded_bytes()).unwrap();
        if unsafe { libc::statvfs(path.as_ptr(), &mut space) } != 0 { return Err(broken(std::io::Error::last_os_error())); }
        if space.f_bavail * space.f_frsize / (1024 * 1024) < limits.keep_free_mib + limits.disk_mib { return refuse(503, "This machine has too little free disk space"); }
        let fresh = self.config.state_dir.join("unfinished").join(&id);
        let _ = fs::remove_dir_all(&fresh);
        let make = || -> std::io::Result<()> {
            fs::create_dir(&fresh)?;
            fs::create_dir(fresh.join("ops"))?;
            fs::write(fresh.join("used"), "")?;
            // Taken from the free space now, so that sandboxes that fill up later cannot fill the machine.
            let disk = fs::File::create(fresh.join("disk"))?;
            if unsafe { libc::fallocate(disk.as_raw_fd(), 0, 0, (limits.disk_mib * 1024 * 1024) as libc::off_t) } != 0 { return Err(std::io::Error::last_os_error()); }
            let made = std::process::Command::new(&self.config.image.mkfs).args(["-q", "-F", "-m", "0", "-E", "lazy_itable_init=1,lazy_journal_init=1,nodiscard"]).arg(fresh.join("disk")).env_clear().stderr(std::process::Stdio::null()).status()?;
            if !made.success() { return Err(std::io::Error::other("mkfs failed")); }
            fs::rename(&fresh, self.home(&id))
        };
        make().map_err(broken)
    }

    pub fn exists(&self, key: &str) -> bool { self.existing(&hash(key)).is_ok() }

    pub async fn destroy(&self, key: &str) -> Answer<()> { self.remove(&mut *self.vms.lock().await, &hash(key)).await }

    /// The caller holds the lock, so no virtual machine starts meanwhile.
    async fn remove(&self, vms: &mut HashMap<String, Running>, id: &str) -> Answer<()> {
        if let Some(running) = vms.remove(id) { running.vm.end(false).await; }
        let trash = self.config.state_dir.join("unfinished").join(id);
        let _ = fs::remove_dir_all(&trash);
        match fs::rename(self.home(id), &trash) {
            Ok(()) => fs::remove_dir_all(&trash).map_err(broken),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(broken(e)),
        }
    }

    /// The socket of the sandbox's virtual machine, which is started if needed. `release` must follow. It must not be
    /// dropped half-way: it may be waiting for another virtual machine to end.
    async fn lease(&self, id: &str) -> Answer<PathBuf> {
        let end = Instant::now() + Duration::from_secs(60);
        loop {
            {
                let mut vms = self.vms.lock().await;
                let home = self.existing(id)?;
                if vms.get_mut(id).is_some_and(|r| !r.vm.alive()) { vms.remove(id).unwrap().vm.end(false).await; }
                if !vms.contains_key(id) && vms.len() >= self.config.limits.running {
                    let idle = vms.iter().filter(|(_, r)| r.users == 0).min_by_key(|(_, r)| r.idle_since).map(|(id, _)| id.clone());
                    if let Some(idle) = idle { vms.remove(&idle).unwrap().vm.end(true).await; }
                }
                if !vms.contains_key(id) && vms.len() < self.config.limits.running {
                    let vm = Vm::start(&self.config, &random_name().map_err(broken)?, &home).map_err(broken)?;
                    vms.insert(id.into(), Running { vm, users: 0, idle_since: Instant::now() });
                }
                if let Some(running) = vms.get_mut(id) {
                    running.users += 1;
                    return Ok(running.vm.socket());
                }
            }
            if Instant::now() > end { return refuse(503, format!("This machine already runs {} sandboxes, its limit. Try again later.", self.config.limits.running)); }
            sleep(Duration::from_millis(200)).await;
        }
    }
    async fn release(&self, id: &str, socket: &Path) {
        if let Some(running) = self.vms.lock().await.get_mut(id).filter(|r| r.vm.socket() == socket) { running.users = running.users.saturating_sub(1); running.idle_since = Instant::now(); }
    }
    /// The virtual machine does not answer as it should.
    async fn kill(&self, id: &str, socket: &Path) {
        let mut vms = self.vms.lock().await;
        if vms.get(id).is_some_and(|r| r.vm.socket() == socket) { vms.remove(id).unwrap().vm.end(false).await; }
    }

    async fn file(&self, key: &str, request: serde_json::Value, data: &[u8]) -> Answer<Vec<Vec<u8>>> {
        let id = hash(key);
        let socket = self.lease(&id).await?;
        let reply = timeout(Duration::from_secs(30), ask(&socket, &request, data, LARGEST_FILE)).await;
        self.release(&id, &socket).await;
        match reply {
            Ok(Ok(reply)) => match reply.error { None => Ok(reply.data), Some(text) => refuse(422, text) },
            Ok(Err(_)) | Err(_) => { self.kill(&id, &socket).await; refuse(502, "The sandbox did not answer and was restarted") }
        }
    }
    pub async fn read(&self, key: &str, path: &str) -> Answer<Vec<u8>> {
        self.file(key, json!({ "do": "read", "path": path }), &[]).await?.pop().ok_or(Refusal(502, "The sandbox sent nothing".into()))
    }
    /// The same `op` writes once. Without that, a repeated write could undo what a command did in between.
    pub async fn write(&self, key: &str, op: &str, path: &str, data: &[u8]) -> Answer<()> {
        let name = (hash(key), hash(op));
        let once = {
            let mut writes = self.writes.lock().unwrap();
            if let Some((_, once)) = writes.iter().find(|(n, _)| *n == name) { once.clone() } else {
                if writes.len() >= WRITES_REMEMBERED { writes.pop_front(); }
                let once = Arc::new(OnceCell::new());
                writes.push_back((name, once.clone()));
                once
            }
        };
        once.get_or_try_init(|| async { self.file(key, json!({ "do": "write", "path": path, "size": data.len() }), data).await.map(drop) }).await.copied()
    }

    /// Start a command, or find it: the same `op` never starts twice. The result comes from `finish`.
    pub fn start(self: &Arc<Self>, request: RunRequest) -> Answer<Started> {
        if request.timeout_ms == 0 || request.timeout_ms > self.config.limits.command_seconds * 1000 { return refuse(422, "The time limit is not allowed on this machine"); }
        if request.command.len() > LONGEST_COMMAND { return refuse(413, "The command is too long. Write it to a file first."); }
        let id = hash(&request.key);
        let name = (id.clone(), hash(&request.op));
        let mut ops = self.ops.lock().unwrap();
        if let Some(op) = ops.get(&name) { return Ok(Started::Running(op.clone())); }
        let home = self.existing(&id)?;
        if let Some(done) = self.recorded(&home, &name.1) { return Ok(Started::Done(done)); }
        if ops.len() >= COMMANDS { return refuse(503, "This machine is busy with too many commands. Try again later."); }
        let (files, bytes) = fs::read_dir(home.join("ops")).map_err(broken)?.flatten().fold((0, 0), |(files, bytes), f| (files + 1, bytes + f.metadata().map_or(0, |m| m.len())));
        if files >= self.config.limits.ops_per_sandbox * 2 || bytes > RESULTS_BYTES { return refuse(422, "This sandbox has run its maximum number of commands. Create another one."); }
        let (send, result) = watch::channel(None);
        let op = Arc::new(Op { result, stop: Notify::new(), watched: SyncMutex::new((0, Instant::now())) });
        ops.insert(name.clone(), op.clone());
        let (machine, op_) = (self.clone(), op.clone());
        tokio::spawn(async move {
            let result = machine.execute(&name, &op_, request).await;
            // First the result can be found on disk, then the entry goes.
            let _ = send.send(Some(result));
            machine.ops.lock().unwrap().remove(&name);
        });
        Ok(Started::Running(op))
    }

    /// The result of a command that is not running. One that has started but has none was interrupted.
    fn recorded(&self, home: &Path, op: &str) -> Option<Outcome> {
        if let Ok(text) = fs::read(home.join("ops").join(format!("{op}.json"))) { return Some(serde_json::from_slice(&text).unwrap_or_else(|_| Outcome::lost())); }
        home.join("ops").join(op).exists().then(Outcome::lost)
    }

    async fn execute(self: &Arc<Self>, name: &Name, op: &Op, request: RunRequest) -> Answer<Outcome> {
        let id = &name.0;
        let (machine, id_) = (self.clone(), id.clone());
        let mut lease = tokio::spawn(async move { machine.lease(&id_).await });
        let socket = tokio::select! {
            socket = &mut lease => socket.map_err(|_| Refusal(500, "The machine failed to do this".into()))??,
            () = op.stop.notified() => {
                let (machine, id) = (self.clone(), id.clone());
                tokio::spawn(async move { if let Ok(Ok(socket)) = lease.await { machine.release(&id, &socket).await; } });
                // Recorded like one that had started, so that a late repetition does not start it after all.
                let _ = self.mark(name);
                return Ok(Outcome::lost());
            }
        };
        let result = self.execute_in(name, op, request, &socket).await;
        self.release(id, &socket).await;
        result
    }

    /// On disk before it starts, so that not even a power failure lets it start twice.
    fn mark(&self, name: &Name) -> std::io::Result<()> {
        let ops = self.home(&name.0).join("ops");
        fs::File::create_new(ops.join(&name.1))?.sync_all()?;
        sync_dir(&ops)
    }

    async fn execute_in(&self, name: &Name, op: &Op, request: RunRequest, socket: &Path) -> Answer<Outcome> {
        let ops = self.home(&name.0).join("ops");
        self.mark(name).map_err(broken)?;
        // Open while commands run, and never a reason to keep the virtual machine.
        let _downloads = self.downloads.as_ref().map(|d| d.serve(&name.0, socket, &self.home(&name.0)));
        let end = Instant::now() + Duration::from_millis(request.timeout_ms) + Duration::from_secs(25);
        let message = json!({ "do": "run", "command": request.command, "cwd": request.cwd, "timeout_ms": request.timeout_ms });
        let unwatched = async {
            let longest = Duration::from_secs(self.config.limits.unwatched_seconds);
            loop {
                let (watchers, since) = *op.watched.lock().unwrap();
                if watchers == 0 && since.elapsed() > longest { return; }
                sleep(Duration::from_millis(500)).await;
            }
        };
        let outcome = tokio::select! {
            reply = timeout_at(end, ask(socket, &message, &[], LARGEST_OUTPUT)) => match reply {
                Ok(Ok(reply)) => {
                    if let Some(text) = reply.error { Outcome { exit_code: 126, stdout: String::new(), stderr: text, stopped: None } } else {
                        let mut parts = reply.data.iter().map(|p| String::from_utf8_lossy(p).into_owned());
                        let stopped = reply.stopped.filter(|s| ["timeout", "memory", "output", "lost"].contains(&s.as_str()));
                        Outcome { exit_code: reply.exit_code.unwrap_or(137), stdout: parts.next().unwrap_or_default(), stderr: parts.next().unwrap_or_default(), stopped }
                    }
                }
                // The machine inside is broken or taken over: end it as a whole.
                Ok(Err(_)) => { self.kill(&name.0, socket).await; Outcome::lost() }
                Err(_) => { self.kill(&name.0, socket).await; Outcome { stopped: Some("timeout".into()), exit_code: 124, stdout: String::new(), stderr: String::new() } }
            },
            () = op.stop.notified() => Outcome::lost(),
            () = unwatched => Outcome::lost(),
        };
        let record = || -> std::io::Result<()> {
            let (temporary, path) = (ops.join(format!("{}.new", name.1)), ops.join(format!("{}.json", name.1)));
            let mut file = fs::File::create(&temporary)?;
            file.write_all(&serde_json::to_vec(&outcome)?)?;
            file.sync_all()?;
            fs::rename(temporary, path)
        };
        // Without a record the command counts as lost, which is safe. The sandbox may also have been destroyed.
        let _ = record();
        Ok(outcome)
    }

    pub fn stop(&self, key: &str, op: &str) {
        let op = self.ops.lock().unwrap().get(&(hash(key), hash(op))).cloned();
        if let Some(op) = op { op.stop.notify_one(); }
    }

    /// Ends idle virtual machines and removes unused sandboxes.
    pub async fn sweep(self: Arc<Self>) {
        let limits = self.config.limits.clone();
        loop {
            sleep(Duration::from_secs(5)).await;
            // Under the lock, because a new virtual machine must not use the disk before the old one has ended. One at a
            // time, so that others need not wait for all of them.
            loop {
                let mut vms = self.vms.lock().await;
                let Some(id) = vms.iter_mut().find_map(|(id, r)| ((r.users == 0 && r.idle_since.elapsed().as_secs() >= limits.idle_seconds) || !r.vm.alive()).then(|| id.clone())) else { break };
                vms.remove(&id).unwrap().vm.end(true).await;
            }
            let Ok(boxes) = fs::read_dir(self.config.state_dir.join("boxes")) else { continue };
            for entry in boxes.flatten() {
                let id = entry.file_name().to_string_lossy().into_owned();
                let mut vms = self.vms.lock().await;
                let used = fs::metadata(entry.path().join("used")).and_then(|m| m.modified()).unwrap_or(SystemTime::UNIX_EPOCH);
                let unused = used.elapsed().unwrap_or_default().as_secs_f64() > limits.unused_hours * 3600.0;
                if unused && vms.get(&id).is_none_or(|r| r.users == 0) { let _ = self.remove(&mut vms, &id).await; }
            }
        }
    }
}

