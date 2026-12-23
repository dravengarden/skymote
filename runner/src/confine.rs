//! `skymote-runner confine`: give up everything a program does not need, then start it. If the kernel cannot enforce
//! a rule, the program does not start.
use landlock::{ABI, Access, AccessFs, AccessNet, CompatLevel, Compatible, NetPort, PathBeneath, PathFd, Ruleset, RulesetAttr, RulesetCreatedAttr, RulesetStatus, Scope};
use std::os::unix::process::CommandExt;

type Failure = Box<dyn std::error::Error>;

/// Landlock knows the ports of plain TCP only: not UDP, nor MPTCP, which reaches the same services, nor who connects to
/// a socket file. This closes the rest. With `tcp`, plain TCP over IPv4 can be used. Without, there is no network, and
/// not even a socket file can be connected to: the one of another sandbox would run commands in it.
fn limit_sockets(tcp: bool) -> Result<(), Failure> {
    const ARCH: u32 = 0xc000_003e; // x86-64
    const X32: u32 = 0x4000_0000;
    const DENY: u32 = libc::SECCOMP_RET_ERRNO | libc::EPERM as u32;
    let load = |at: u32| libc::sock_filter { code: (libc::BPF_LD | libc::BPF_W | libc::BPF_ABS) as u16, jt: 0, jf: 0, k: at };
    let end = |k: u32| libc::sock_filter { code: (libc::BPF_RET | libc::BPF_K) as u16, jt: 0, jf: 0, k };
    // `jt` and `jf` say how many steps are left out.
    let equal = |k: u32, jt: u8, jf: u8| libc::sock_filter { code: (libc::BPF_JMP | libc::BPF_JEQ | libc::BPF_K) as u16, jt, jf, k };
    let least = |k: u32, jt: u8, jf: u8| libc::sock_filter { code: (libc::BPF_JMP | libc::BPF_JGE | libc::BPF_K) as u16, jt, jf, k };
    let (number, arch, argument) = (0, 4, |n: u32| 16 + 8 * n);
    let mut steps = vec![
        load(arch), equal(ARCH, 1, 0), end(libc::SECCOMP_RET_KILL_PROCESS),
        load(number), least(X32, 0, 1), end(libc::SECCOMP_RET_KILL_PROCESS),
        equal(libc::SYS_io_uring_setup as u32, 0, 1), end(DENY), // it could connect without a system call that is seen here
    ];
    if !tcp { steps.extend([equal(libc::SYS_connect as u32, 0, 1), end(DENY)]); }
    steps.extend([equal(libc::SYS_socket as u32, 1, 0), end(libc::SECCOMP_RET_ALLOW), load(argument(0)), equal(libc::AF_UNIX as u32, 0, 1), end(libc::SECCOMP_RET_ALLOW)]);
    if tcp {
        steps.extend([
            equal(libc::AF_INET as u32, 1, 0), end(DENY),
            load(argument(1)), libc::sock_filter { code: (libc::BPF_ALU | libc::BPF_AND | libc::BPF_K) as u16, jt: 0, jf: 0, k: 0xf }, equal(libc::SOCK_STREAM as u32, 1, 0), end(DENY),
            load(argument(2)), equal(0, 1, 0), equal(libc::IPPROTO_TCP as u32, 0, 1), end(libc::SECCOMP_RET_ALLOW),
        ]);
    }
    steps.push(end(DENY));
    let program = libc::sock_fprog { len: steps.len() as u16, filter: steps.as_mut_ptr() };
    if unsafe { libc::syscall(libc::SYS_seccomp, libc::SECCOMP_SET_MODE_FILTER, 0, &raw const program) } != 0 { return Err(std::io::Error::last_os_error().into()); }
    Ok(())
}

/// For the runner itself, before it starts any thread: it only accepts connections, so it may not open one to other
/// services of the host, nor signal their processes.
pub fn restrict_self() -> Result<(), Failure> {
    let abi = ABI::V6;
    let status = Ruleset::default().set_compatibility(CompatLevel::HardRequirement).handle_access(AccessNet::ConnectTcp)?.scope(Scope::from_all(abi))?.create()?.no_new_privs(true).restrict_self()?;
    if status.ruleset != RulesetStatus::FullyEnforced || !status.no_new_privs { return Err("the kernel cannot enforce the rules".into()); }
    Ok(())
}

/// Arguments: `--network none|tcp [--ro PATH] [--rw FILE] [--sockets DIR] [--device PATH] [--connect PORT] [--bind PORT] [--fsize BYTES] ... -- PROGRAM ARGS`
pub fn main(args: Vec<String>) -> Result<(), Failure> {
    let abi = ABI::V6;
    let read = AccessFs::from_read(abi);
    let write = AccessFs::ReadFile | AccessFs::WriteFile | AccessFs::Truncate;
    let mut rules = Ruleset::default().set_compatibility(CompatLevel::HardRequirement)
        .handle_access(AccessFs::from_all(abi))?.handle_access(AccessNet::from_all(abi))?.scope(Scope::from_all(abi))?.create()?;
    let mut args = args.into_iter();
    let mut network = None;
    loop {
        let flag = args.next().ok_or("no program")?;
        if flag == "--" { break; }
        let value = args.next().ok_or("missing value")?;
        rules = match flag.as_str() {
            "--ro" => {
                let access = if std::fs::metadata(&value)?.is_dir() { read } else { AccessFs::ReadFile | AccessFs::Execute };
                rules.add_rule(PathBeneath::new(PathFd::new(&value)?, access))?
            }
            "--rw" => rules.add_rule(PathBeneath::new(PathFd::new(&value)?, write))?,
            // Its files can be read, but only sockets can be made: a directory in memory must not be filled.
            "--sockets" => rules.add_rule(PathBeneath::new(PathFd::new(&value)?, AccessFs::ReadFile | AccessFs::RemoveFile | AccessFs::MakeSock))?,
            "--network" => {
                network = Some(match value.as_str() { "none" => false, "tcp" => true, _ => return Err("unknown network".into()) });
                rules
            }
            "--device" => rules.add_rule(PathBeneath::new(PathFd::new(&value)?, AccessFs::ReadFile | AccessFs::WriteFile | AccessFs::IoctlDev))?,
            "--connect" => rules.add_rule(NetPort::new(value.parse()?, AccessNet::ConnectTcp))?,
            "--bind" => rules.add_rule(NetPort::new(value.parse()?, AccessNet::BindTcp))?,
            "--fsize" => {
                let bytes = value.parse()?;
                let limit = libc::rlimit { rlim_cur: bytes, rlim_max: bytes };
                if unsafe { libc::setrlimit(libc::RLIMIT_FSIZE, &limit) } != 0 { return Err(std::io::Error::last_os_error().into()); }
                rules
            }
            _ => return Err(format!("unknown option {flag}").into()),
        };
    }
    let status = rules.no_new_privs(true).restrict_self()?;
    if status.ruleset != RulesetStatus::FullyEnforced || !status.no_new_privs { return Err("the kernel cannot enforce the rules".into()); }
    limit_sockets(network.ok_or("no --network")?)?;
    let program = args.next().ok_or("no program")?;
    Err(std::process::Command::new(program).args(args).exec().into())
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_runner_accepts_connections_but_opens_none() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        assert!(std::net::TcpStream::connect(address).is_ok());
        // The rules hold for this thread only.
        std::thread::spawn(move || {
            super::restrict_self().unwrap();
            assert_eq!(std::net::TcpStream::connect(address).unwrap_err().kind(), std::io::ErrorKind::PermissionDenied);
            assert!(std::net::TcpListener::bind("127.0.0.1:0").is_ok());
        }).join().unwrap();
    }

    #[test]
    fn only_the_named_kinds_of_sockets_can_be_made() {
        let make = |domain, kind, protocol| unsafe { let s = libc::socket(domain, kind, protocol); if s >= 0 { libc::close(s); } s >= 0 };
        for tcp in [false, true] {
            std::thread::spawn(move || {
                assert_eq!(unsafe { libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) }, 0);
                assert!(make(libc::AF_INET, libc::SOCK_DGRAM, 0));
                super::limit_sockets(tcp).unwrap();
                assert!(make(libc::AF_UNIX, libc::SOCK_STREAM, 0));
                for protocol in [0, libc::IPPROTO_TCP] { assert_eq!(make(libc::AF_INET, libc::SOCK_STREAM | libc::SOCK_CLOEXEC | libc::SOCK_NONBLOCK, protocol), tcp); }
                for (domain, kind, protocol) in [(libc::AF_INET, libc::SOCK_DGRAM, 0), (libc::AF_INET, libc::SOCK_STREAM, libc::IPPROTO_MPTCP), (libc::AF_INET, libc::SOCK_STREAM, libc::IPPROTO_SCTP), (libc::AF_INET6, libc::SOCK_STREAM, 0), (libc::AF_NETLINK, libc::SOCK_RAW, 0)] { assert!(!make(domain, kind, protocol)); }
                assert_eq!(unsafe { libc::syscall(libc::SYS_io_uring_setup, 1, 0) }, -1);
                assert_eq!(std::io::Error::last_os_error().raw_os_error(), Some(libc::EPERM));
                let path = std::env::temp_dir().join(format!("skymote-{}-{tcp}", std::process::id()));
                let _listener = std::os::unix::net::UnixListener::bind(&path).unwrap();
                assert_eq!(std::os::unix::net::UnixStream::connect(&path).is_ok(), tcp);
                std::fs::remove_file(path).unwrap();
            }).join().unwrap();
        }
    }
}
