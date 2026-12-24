//! One Firecracker virtual machine per sandbox, running only while it is needed. Everything it sends is untrusted.
use crate::config::Config;
use serde::Deserialize;
use serde_json::json;
use std::{path::{Path, PathBuf}, process::Stdio, time::Duration};
use tokio::{io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader}, net::UnixStream, process::{Child, Command}, time::{Instant, sleep, timeout}};

const BOOT: Duration = Duration::from_secs(20);
/// More than this the guest never sends: a file, or one stream of a command's output.
pub const LARGEST_FILE: usize = 256 * 1024;
pub const LARGEST_OUTPUT: usize = 66 * 1024;

pub struct Vm { child: Child, dir: PathBuf }

#[derive(Deserialize, Debug)]
pub struct Reply {
    pub error: Option<String>,
    pub exit_code: Option<i32>,
    pub stopped: Option<String>,
    #[serde(default)]
    parts: Vec<usize>,
    #[serde(skip)]
    pub data: Vec<Vec<u8>>,
}

impl Vm {
    /// Start the machine for the sandbox in `home`. Its only devices are two disks and a socket to this program.
    /// `name` is never used again, so nobody can take a later machine of the same sandbox for this one.
    pub fn start(config: &Config, name: &str, home: &Path) -> std::io::Result<Self> {
        let (limits, dir, disk) = (&config.limits, config.run_dir.join(name), home.join("disk"));
        std::fs::create_dir(&dir)?;
        let rate = limits.disk_mib_per_second * 1024 * 1024;
        let limiter = json!({ "bandwidth": { "size": rate, "refill_time": 1000 }, "ops": { "size": 20_000, "refill_time": 1000 } });
        let settings = json!({
            "boot-source": { "kernel_image_path": config.image.kernel, "boot_args": format!("8250.nr_uarts=0 quiet reboot=k panic=1 root=/dev/vda ro rootfstype=erofs init=/init random.trust_cpu=on{}", if config.downloads.is_some() { " downloads=1" } else { "" }) },
            "drives": [
                { "drive_id": "root", "path_on_host": config.image.root, "is_root_device": true, "is_read_only": true, "cache_type": "Unsafe", "io_engine": "Sync", "rate_limiter": limiter },
                { "drive_id": "disk", "path_on_host": disk, "is_root_device": false, "is_read_only": false, "cache_type": "Unsafe", "io_engine": "Sync", "rate_limiter": limiter },
            ],
            "machine-config": { "vcpu_count": limits.vcpus, "mem_size_mib": limits.memory_mib, "smt": false },
            // Bit 5 is VMX: without it the guest cannot use nested virtualization, which has a history of kernel bugs.
            "cpu-config": dir.join("cpu.json"),
            "vsock": { "guest_cid": 3, "uds_path": dir.join("vsock") },
        });
        std::fs::write(dir.join("cpu.json"), json!({ "cpuid_modifiers": [{ "leaf": "0x1", "subleaf": "0x0", "flags": 0, "modifiers": [{ "register": "ecx", "bitmap": "0bxxxxxxxxxxxxxxxxxxxxxxxxxx0xxxxx" }] }] }).to_string())?;
        std::fs::write(dir.join("vm.json"), settings.to_string())?;
        let mut command = Command::new(std::env::current_exe()?);
        command.arg("confine").args(["--device", "/dev/kvm", "--ro", "/nix/store", "--sockets"]).arg(&dir).arg("--rw").arg(&disk).args(["--network", "none"]);
        command.arg("--fsize").arg((limits.disk_mib * 1024 * 1024).to_string());
        command.arg("--").arg(&config.image.firecracker).args(["--no-api", "--id", name, "--config-file"]).arg(dir.join("vm.json"));
        // Its log goes to the journal, which limits the rate; the guest has no console.
        let child = command.env_clear().stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::inherit()).kill_on_drop(true).spawn()?;
        Ok(Self { child, dir })
    }

    pub fn socket(&self) -> PathBuf { self.dir.join("vsock") }
    pub fn alive(&mut self) -> bool { matches!(self.child.try_wait(), Ok(None)) }

    /// End the machine. Only after this may its disk be used again.
    pub async fn end(mut self, gently: bool) {
        if gently && self.alive() {
            let _ = timeout(Duration::from_secs(2), async { let _ = ask(&self.socket(), &json!({ "do": "shutdown" }), &[], 0).await; self.child.wait().await }).await;
        }
        let _ = self.child.kill().await; // also waits
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// Connect to a port of the program inside, waiting for the machine to start.
pub async fn connect(socket: &Path, port: u32, pause: Duration) -> std::io::Result<BufReader<UnixStream>> {
    let end = Instant::now() + BOOT;
    loop {
        let attempt = async {
            let mut stream = BufReader::new(UnixStream::connect(socket).await?);
            stream.write_all(format!("CONNECT {port}\n").as_bytes()).await?;
            let line = line(&mut stream, 64).await?;
            if line.starts_with("OK ") { Ok(stream) } else { Err(std::io::Error::other("not ready")) }
        };
        match timeout(Duration::from_secs(2), attempt).await {
            Ok(Ok(stream)) => return Ok(stream),
            _ if Instant::now() > end || !socket.parent().is_some_and(Path::exists) => return Err(std::io::Error::other("the sandbox did not start, or was ended")),
            _ => sleep(pause).await,
        }
    }
}

async fn line(stream: &mut BufReader<UnixStream>, longest: u64) -> std::io::Result<String> {
    let mut text = String::new();
    stream.take(longest).read_line(&mut text).await?;
    if text.ends_with('\n') { Ok(text) } else { Err(std::io::Error::other("the sandbox ended")) }
}

/// One request to the program inside. Dropping the future closes the connection, which stops a command.
pub async fn ask(socket: &Path, request: &serde_json::Value, data: &[u8], largest: usize) -> std::io::Result<Reply> {
    let mut stream = connect(socket, 1, Duration::from_millis(20)).await?;
    stream.write_all(format!("{request}\n").as_bytes()).await?;
    stream.write_all(data).await?;
    let mut reply: Reply = serde_json::from_str(&line(&mut stream, 64 * 1024).await?)?;
    if reply.parts.len() > 2 || reply.parts.iter().any(|&n| n > largest) { return Err(std::io::Error::other("the sandbox sent too much")); }
    for size in std::mem::take(&mut reply.parts) {
        let mut part = vec![0; size];
        stream.read_exact(&mut part).await?;
        reply.data.push(part);
    }
    Ok(reply)
}

#[cfg(test)]
mod tests {
    use super::*;
    /// What `ask` makes of a guest that sends this.
    async fn answered(sent: Vec<u8>) -> std::io::Result<Reply> {
        static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let path = std::env::temp_dir().join(format!("skymote-guest-{}-{}", std::process::id(), NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)));
        let listener = tokio::net::UnixListener::bind(&path).unwrap();
        let guest = tokio::spawn(async move {
            let mut stream = BufReader::new(listener.accept().await.unwrap().0);
            line(&mut stream, 64).await.unwrap();
            stream.write_all(b"OK 1\n").await.unwrap();
            line(&mut stream, 64).await.unwrap();
            let _ = stream.write_all(&sent).await;
        });
        let reply = timeout(Duration::from_secs(10), ask(&path, &json!({}), &[], 100)).await.expect("it must not wait");
        guest.abort();
        std::fs::remove_file(path).unwrap();
        reply
    }
    #[tokio::test]
    async fn a_hostile_guest_gets_an_error() {
        assert_eq!(answered(b"{\"parts\":[2,1]}\nabc".to_vec()).await.unwrap().data, [b"ab".to_vec(), b"c".to_vec()]);
        for bad in ["", "{", "{}", "[]\n", "{\"parts\":[101]}\n", "{\"parts\":[1,1,1]}\nabc", "{\"parts\":[-1]}\n", "{\"parts\":[18446744073709551615]}\n", "{\"parts\":[9]}\nshort"] {
            assert!(answered(bad.into()).await.is_err(), "{bad}");
        }
        assert!(answered(vec![b' '; 10_000_000]).await.is_err());
        assert!(answered([vec![0xff; 9], b"\n".to_vec()].concat()).await.is_err());
    }
}
