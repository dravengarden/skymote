//! The way to npm and GitHub from inside. Programs connect to two loopback addresses. Each connection is paired with one that
//! the runner has opened and left waiting, because nothing in here can open a connection to the outside.
use std::{collections::VecDeque, fs::File, io::{self, Read, Write}, net::{Shutdown, TcpListener, TcpStream}, os::fd::AsRawFd, sync::{Condvar, Mutex}};

pub const PORT: u32 = 2;
/// Set by the runner on the kernel's command line if the owner of the machine allows downloads.
pub fn allowed() -> bool { std::env::var("downloads").as_deref() == Ok("1") }

pub const SETTINGS: [(&str, &str); 14] = [
    ("npm_config_registry", "http://npm.sandbox/"), ("npm_config_audit", "false"), ("npm_config_fund", "false"), ("npm_config_update_notifier", "false"), ("npm_config_cache", "/tmp/npm-cache"),
    ("npm_config_nodedir", "/usr"), // headers for native modules, which npm would download from nodejs.org
    ("GIT_TERMINAL_PROMPT", "0"), ("GIT_CONFIG_COUNT", "3"),
    ("GIT_CONFIG_KEY_0", "url.http://git.sandbox/.insteadOf"), ("GIT_CONFIG_VALUE_0", "https://github.com/"),
    ("GIT_CONFIG_KEY_1", "url.http://git.sandbox/.insteadOf"), ("GIT_CONFIG_VALUE_1", "git@github.com:"),
    ("GIT_CONFIG_KEY_2", "url.http://git.sandbox/.insteadOf"), ("GIT_CONFIG_VALUE_2", "ssh://git@github.com/"),
];

static WAITING: (Mutex<VecDeque<File>>, Condvar) = (Mutex::new(VecDeque::new()), Condvar::new());

pub fn add(connection: File) {
    WAITING.0.lock().unwrap().push_back(connection);
    WAITING.1.notify_one();
}

/// The runner closes waiting connections when the last command ends; those are left out.
fn take() -> File {
    let mut waiting = WAITING.0.lock().unwrap();
    loop {
        while let Some(connection) = waiting.pop_front() {
            let mut poll = libc::pollfd { fd: connection.as_raw_fd(), events: libc::POLLIN | libc::POLLRDHUP, revents: 0 };
            if unsafe { libc::poll(&raw mut poll, 1, 0) } == 0 { return connection; }
        }
        waiting = WAITING.1.wait(waiting).unwrap();
    }
}

fn copy(mut from: impl Read, mut to: impl Write) {
    let mut buffer = vec![0; 64 * 1024];
    while let Ok(n @ 1..) = from.read(&mut buffer) { if to.write_all(&buffer[..n]).is_err() { break; } }
}

fn pair(client: TcpStream, service: u8) -> io::Result<()> {
    let mut outside = take();
    outside.write_all(&[service])?;
    let (from_client, to_outside) = (client.try_clone()?, outside.try_clone()?);
    std::thread::spawn(move || {
        copy(&from_client, &to_outside);
        // The client has gone, so nobody wants the rest of an answer.
        unsafe { libc::shutdown(to_outside.as_raw_fd(), libc::SHUT_RDWR); }
    });
    copy(&outside, &client);
    let _ = client.shutdown(Shutdown::Both);
    Ok(())
}

/// Ports below 1024, so that no command can take the place of this program.
pub fn listen() -> io::Result<()> {
    for (address, service) in [("127.0.0.2:80", b'n'), ("127.0.0.3:80", b'g')] {
        let listener = TcpListener::bind(address)?;
        std::thread::spawn(move || for client in listener.incoming().flatten() {
            let _ = std::thread::Builder::new().stack_size(128 * 1024).spawn(move || pair(client, service));
        });
    }
    Ok(())
}
