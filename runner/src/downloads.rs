//! Carries bytes between sandboxes and `skymote-fetch`, which alone understands them. The runner opens all connections,
//! counts what passes, and closes everything when a sandbox's last command ends.
use crate::{config::Config, vm};
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, fs, path::{Path, PathBuf}, sync::{Arc, Mutex}, time::{Duration, SystemTime}};
use tokio::{io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt}, net::UnixStream, sync::Semaphore, task::JoinSet, time::{Instant, sleep, sleep_until, timeout}};

const PORT: u32 = 2;
/// Connections of one sandbox. npm opens 15.
const PLACES: usize = 16;
/// Connections of all sandboxes; systemd allows a few more.
const IN_USE: usize = 48;
/// Each connection starts a process, so a place can be used again only after this time.
const PAUSE: Duration = Duration::from_secs(1);
const LONGEST: Duration = Duration::from_secs(600);
const MIB: u64 = 1024 * 1024;
/// How much passes before the count is written to disk.
const WRITE_EVERY: u64 = 16 * MIB;

#[derive(Serialize, Deserialize, Default, Clone, Copy)]
#[serde(default)]
struct Count { received: u64, sent: u64, day: u64 }

/// A count with its file.
struct Counter { file: PathBuf, now: Count, written: u64 }
impl Counter {
    fn open(file: PathBuf) -> Self {
        let now = fs::read(&file).ok().and_then(|text| serde_json::from_slice(&text).ok()).unwrap_or_default();
        Self { file, now, written: 0 }
    }
    fn add(&mut self, received: u64, sent: u64) {
        self.now.received += received;
        self.now.sent += sent;
        self.written += received + sent;
        if self.written >= WRITE_EVERY { self.save(); }
    }
    /// If the sandbox is gone, so is the directory, and nothing is written.
    fn save(&mut self) {
        self.written = 0;
        let new = self.file.with_extension("new");
        let _ = fs::write(&new, serde_json::to_vec(&self.now).unwrap()).and_then(|()| fs::rename(new, &self.file));
    }
}

pub struct Downloads { socket: PathBuf, limits: Count, per_day: u64, in_use: Semaphore, day: Mutex<Counter>, open: Mutex<HashMap<PathBuf, Open>> }
struct Open { commands: usize, _places: JoinSet<()>, count: Arc<Mutex<Counter>> }

/// A command is running. Dropped when it ends.
pub struct Serving { downloads: Arc<Downloads>, socket: PathBuf }
impl Drop for Serving {
    fn drop(&mut self) {
        let mut open = self.downloads.open.lock().unwrap();
        let Some(of) = open.get_mut(&self.socket) else { return };
        of.commands -= 1;
        if of.commands == 0 {
            let of = open.remove(&self.socket).unwrap(); // this ends its connections
            of.count.lock().unwrap().save();
            self.downloads.day.lock().unwrap().save();
        }
    }
}

fn today() -> u64 { SystemTime::UNIX_EPOCH.elapsed().unwrap_or_default().as_secs() / 86_400 }

impl Downloads {
    pub fn new(socket: PathBuf, config: &Config) -> Arc<Self> {
        let l = &config.limits;
        Arc::new(Self { socket, limits: Count { received: l.received_mib * MIB, sent: l.sent_mib * MIB, day: 0 }, per_day: l.received_mib_per_day * MIB, in_use: Semaphore::new(IN_USE),
            day: Mutex::new(Counter::open(config.state_dir.join("downloads.json"))), open: Mutex::default() })
    }

    /// `vm` is the socket of one start of a virtual machine, `home` the directory of its sandbox.
    pub fn serve(self: &Arc<Self>, id: &str, vm: &Path, home: &Path) -> Serving {
        let mut open = self.open.lock().unwrap();
        open.entry(vm.into()).or_insert_with(|| {
            let (mut places, count) = (JoinSet::new(), Arc::new(Mutex::new(Counter::open(home.join("downloads.json")))));
            for _ in 0..PLACES { places.spawn(self.clone().place(id.into(), vm.into(), count.clone())); }
            Open { commands: 0, _places: places, count }
        }).commands += 1;
        Serving { downloads: self.clone(), socket: vm.into() }
    }

    /// One connection after the other. A guest that closes them early only slows itself down.
    async fn place(self: Arc<Self>, id: String, vm: PathBuf, count: Arc<Mutex<Counter>>) {
        let mut pause = PAUSE;
        loop {
            let again = Instant::now() + PAUSE;
            pause = if self.connection(&id, &vm, &count).await.is_ok() { PAUSE } else { (pause * 2).min(Duration::from_secs(30)) };
            sleep_until(again + pause - PAUSE).await;
        }
    }

    async fn connection(&self, id: &str, vm: &Path, count: &Mutex<Counter>) -> std::io::Result<()> {
        let mut guest = vm::connect(vm, PORT, Duration::from_millis(250)).await?;
        let service = guest.read_u8().await?; // waits until a program needs it
        let _one = self.in_use.acquire().await.map_err(std::io::Error::other)?;
        if let Some(why) = self.used_up(count) { return refuse(&mut guest, why).await; }
        let mut fetch = match UnixStream::connect(&self.socket).await { Ok(fetch) => fetch, Err(e) => { eprintln!("downloads: {e}"); return refuse(&mut guest, "Downloads do not work on this machine now").await; } };
        fetch.write_all(format!("{}{id:0<40.40}", if service == b'n' { 'n' } else { 'g' }).as_bytes()).await?;
        let ((guest_out, guest_in), (fetch_out, fetch_in)) = (tokio::io::split(guest), fetch.split());
        let up = self.copy(guest_out, fetch_in, count, false);
        let down = self.copy(fetch_out, guest_in, count, true);
        // Whichever side ends first, everything it sent has been passed on; then both are closed.
        tokio::select! { r = up => r, r = down => r, () = sleep(LONGEST) => Ok(()) }
    }

    async fn copy(&self, mut from: impl AsyncRead + Unpin, mut to: impl AsyncWrite + Unpin, count: &Mutex<Counter>, received: bool) -> std::io::Result<()> {
        let mut buffer = vec![0; 64 * 1024];
        loop {
            let n = from.read(&mut buffer).await?;
            if n == 0 { return Ok(()); }
            let (down, up) = if received { (n as u64, 0) } else { (0, n as u64) };
            count.lock().unwrap().add(down, up);
            self.day.lock().unwrap().add(down, up);
            if let Some(why) = self.used_up(count) { return Err(std::io::Error::other(why)); }
            to.write_all(&buffer[..n]).await?;
        }
    }

    fn used_up(&self, count: &Mutex<Counter>) -> Option<&'static str> {
        let now = count.lock().unwrap().now;
        if now.received >= self.limits.received || now.sent >= self.limits.sent { return Some("This sandbox has used up its downloads"); }
        let mut day = self.day.lock().unwrap();
        if day.now.day != today() { day.now = Count { day: today(), ..Count::default() }; }
        (day.now.received >= self.per_day).then_some("This machine has used up its downloads for today")
    }
}

/// The only HTTP the runner knows: one fixed answer, without looking at the request.
async fn refuse(guest: &mut (impl AsyncRead + AsyncWrite + Unpin), why: &str) -> std::io::Result<()> {
    guest.write_all(format!("HTTP/1.1 403 Refused\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{why}\n", why.len() + 1).as_bytes()).await?;
    // Let the client read it before the connection goes.
    let _ = timeout(Duration::from_secs(2), async { let mut rest = [0; 4096]; while guest.read(&mut rest).await.is_ok_and(|n| n > 0) {} }).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn counts_survive_a_restart_and_the_day_starts_again() {
        let dir = std::env::temp_dir().join(format!("skymote-count-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let downloads = |day| Downloads { socket: "/x".into(), limits: Count { received: 100, sent: 10, day: 0 }, per_day: 150, in_use: Semaphore::new(1), day: Mutex::new(day), open: Mutex::default() };
        let open = |name: &str| Counter::open(dir.join(name));
        let (d, a) = (downloads(open("day.json")), Mutex::new(open("a.json")));
        assert!(d.used_up(&a).is_none());
        a.lock().unwrap().add(100, 0); a.lock().unwrap().save();
        assert!(d.used_up(&a).unwrap().contains("sandbox"));
        assert!(d.used_up(&Mutex::new(open("a.json"))).is_some());
        let b = Mutex::new(open("b.json")); b.lock().unwrap().add(0, 10); assert!(d.used_up(&b).is_some());
        d.day.lock().unwrap().add(150, 0); d.day.lock().unwrap().save();
        let (d, c) = (downloads(open("day.json")), Mutex::new(open("c.json")));
        assert!(d.used_up(&c).unwrap().contains("today"));
        d.day.lock().unwrap().now.day -= 1;
        assert!(d.used_up(&c).is_none());
        fs::write(dir.join("a.json"), "broken").unwrap(); let _ = open("a.json");
        fs::remove_dir_all(dir).unwrap();
    }
}
