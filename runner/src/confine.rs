//! `skymote-runner confine`: give up everything a program does not need, then start it. If the kernel cannot enforce
//! a rule, the program does not start.
use landlock::{ABI, Access, AccessFs, AccessNet, CompatLevel, Compatible, NetPort, PathBeneath, PathFd, Ruleset, RulesetAttr, RulesetCreatedAttr, RulesetStatus, Scope};
use std::os::unix::process::CommandExt;

type Failure = Box<dyn std::error::Error>;

/// Arguments: `[--ro PATH] [--rw PATH] [--device PATH] [--connect PORT] [--bind PORT] [--fsize BYTES] ... -- PROGRAM ARGS`
pub fn main(args: Vec<String>) -> Result<(), Failure> {
    let abi = ABI::V6;
    let read = AccessFs::from_read(abi);
    let write = AccessFs::ReadFile | AccessFs::WriteFile | AccessFs::Truncate;
    let mut rules = Ruleset::default().set_compatibility(CompatLevel::HardRequirement)
        .handle_access(AccessFs::from_all(abi))?.handle_access(AccessNet::from_all(abi))?.scope(Scope::from_all(abi))?.create()?;
    let mut args = args.into_iter();
    loop {
        let flag = args.next().ok_or("no program")?;
        if flag == "--" { break; }
        let value = args.next().ok_or("missing value")?;
        rules = match flag.as_str() {
            "--ro" => {
                let access = if std::fs::metadata(&value)?.is_dir() { read } else { AccessFs::ReadFile | AccessFs::Execute };
                rules.add_rule(PathBeneath::new(PathFd::new(&value)?, access))?
            }
            "--rw" => {
                let access = if std::fs::metadata(&value)?.is_dir() { write | AccessFs::ReadDir | AccessFs::RemoveFile | AccessFs::MakeSock } else { write };
                rules.add_rule(PathBeneath::new(PathFd::new(&value)?, access))?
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
    let program = args.next().ok_or("no program")?;
    Err(std::process::Command::new(program).args(args).exec().into())
}
