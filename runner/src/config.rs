use serde::Deserialize;
use std::path::PathBuf;

/// `/etc/skymote/runner.toml`, written by the owner of the machine. A request can only ask for less.
#[derive(Deserialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct Config {
    pub state_dir: PathBuf,
    pub run_dir: PathBuf,
    pub token: TokenRules,
    pub image: Image,
    #[serde(default)]
    pub limits: Limits,
    /// Socket of `skymote-fetch`. Without it sandboxes have no way to the outside at all.
    pub downloads: Option<PathBuf>,
}

/// Whose requests are accepted.
#[derive(Deserialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct TokenRules { pub keys_file: PathBuf, pub issuer: String, pub audience: String, pub subject: String }

#[derive(Deserialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct Image { pub firecracker: PathBuf, pub kernel: PathBuf, pub root: PathBuf, pub mkfs: PathBuf }

#[derive(Deserialize, Clone)]
#[serde(default, deny_unknown_fields)]
pub struct Limits {
    pub sandboxes: usize,
    /// Virtual machines at the same time. An idle sandbox has none.
    pub running: usize,
    pub vcpus: u32,
    pub memory_mib: u64,
    pub disk_mib: u64,
    /// Free space the machine always keeps.
    pub keep_free_mib: u64,
    pub disk_mib_per_second: u64,
    pub ops_per_sandbox: usize,
    pub command_seconds: u64,
    /// A command nobody asks about is stopped after this time.
    pub unwatched_seconds: u64,
    pub idle_seconds: u64,
    pub unused_hours: f64,
    /// What a sandbox may download and send in its whole life, and all of them download in a day. Roughly: a crash of the
    /// runner forgets up to 16 MiB per sandbox.
    pub received_mib: u64,
    pub sent_mib: u64,
    pub received_mib_per_day: u64,
}
impl Default for Limits {
    fn default() -> Self {
        Self { sandboxes: 10, running: 5, vcpus: 2, memory_mib: 1536, disk_mib: 4096, keep_free_mib: 51_200, disk_mib_per_second: 300, ops_per_sandbox: 2000,
            command_seconds: 600, unwatched_seconds: 120, idle_seconds: 60, unused_hours: 24.0,
            received_mib: 2048, sent_mib: 8, received_mib_per_day: 20_480 }
    }
}
