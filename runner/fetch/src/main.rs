//! Fetches npm packages and public GitHub repositories for one connection of one sandbox, and nothing else. systemd
//! starts one process per connection, without a network: the only ways out are two sockets that lead to fixed addresses.
mod http;
mod route;

use http::Length;
use route::{Route, Service, renamed, route};
use rustls::{ClientConfig, ClientConnection, RootCertStore, StreamOwned, pki_types::{CertificateDer, ServerName, pem::PemObject}};
use std::{io::{self, BufRead, BufReader, Read, Write}, os::{fd::{AsRawFd, FromRawFd}, unix::net::UnixStream}, path::PathBuf, sync::{Arc, Mutex}, time::{Duration, Instant}};

const SILENCE: Duration = Duration::from_secs(60);
/// One request from its first byte to the last byte of the answer.
const LONGEST: Duration = Duration::from_secs(300);
const REQUEST_BODY: usize = 1024 * 1024;
const ANSWER: u64 = 1024 * 1024 * 1024;
/// Before the first request the runner writes the service and which sandbox asks.
const PREFIX: usize = 41;

type Upstream = BufReader<StreamOwned<ClientConnection, UnixStream>>;

struct Fetcher { service: Service, host: &'static str, outlet: PathBuf, tls: Arc<ClientConfig>, open: Option<Upstream> }

struct Asked { route: Route, copied: String, body: Vec<u8>, post: bool }

/// Why a request gets an error instead of an answer.
enum Failure { Refused(u16, &'static str), Broken(io::Error) }
impl From<io::Error> for Failure { fn from(e: io::Error) -> Self { Self::Broken(e) } }

fn refuse(to: &mut impl Write, status: u16, why: &str) -> io::Result<()> {
    write!(to, "HTTP/1.1 {status} Refused\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{why}\n", why.len() + 1)
}

/// Read one request completely. Only a few of its headers are used.
fn read(service: Service, from: &mut BufReader<UnixStream>, to: &mut UnixStream) -> Result<Option<Asked>, Failure> {
    let Some(head) = http::head(from, 16 * 1024)? else { return Ok(None) };
    let mut headers = [httparse::EMPTY_HEADER; 64];
    let mut request = httparse::Request::new(&mut headers);
    if !matches!(request.parse(&head), Ok(httparse::Status::Complete(n)) if n == head.len()) || request.version != Some(1) { return Err(Failure::Refused(400, "This is not HTTP/1.1")); }
    let (method, headers) = (request.method.unwrap_or_default(), &*request.headers);
    let length = http::length(headers).map_err(|_| Failure::Refused(400, "The length of the request is unclear"))?;
    let Some(route) = route(service, method, request.path.unwrap_or_default()) else {
        return Err(Failure::Refused(403, "Sandboxes can only download npm packages and clone public GitHub repositories. Nothing can be uploaded."));
    };
    let post = method == "POST";
    if !post && !matches!(length, Length::None | Length::Known(0)) { return Err(Failure::Refused(400, "This request cannot have a body")); }
    let mut copied = String::new();
    for name in ["Accept", "Accept-Encoding", "Content-Type", "Content-Encoding", "Git-Protocol"] {
        if let Some(value) = http::value(headers, name).filter(|v| v.len() <= 256) { copied += &format!("{name}: {value}\r\n"); }
    }
    if http::value(headers, "Expect").is_some_and(|v| v.eq_ignore_ascii_case("100-continue")) { to.write_all(b"HTTP/1.1 100 Continue\r\n\r\n")?; }
    let mut body = Vec::new();
    let mut large = false;
    let read = http::body(from, length, |piece| {
        large = body.len() + piece.len() > REQUEST_BODY;
        if large { return Err(http::bad("too large")); }
        body.extend_from_slice(piece);
        Ok(())
    });
    if large { return Err(Failure::Refused(413, "The request is larger than 1 MiB")); }
    read?;
    Ok(Some(Asked { route, copied, body, post }))
}

impl Fetcher {
    fn connect(&self) -> io::Result<Upstream> {
        let socket = UnixStream::connect(&self.outlet)?;
        socket.set_read_timeout(Some(SILENCE))?;
        socket.set_write_timeout(Some(SILENCE))?;
        let name = ServerName::try_from(self.host).map_err(io::Error::other)?;
        let tls = ClientConnection::new(self.tls.clone(), name).map_err(io::Error::other)?;
        Ok(BufReader::with_capacity(64 * 1024, StreamOwned::new(tls, socket)))
    }

    /// Send the request and wait for the head of the answer.
    fn ask(&self, upstream: &mut Upstream, asked: &Asked) -> io::Result<Vec<u8>> {
        // GitHub speaks git's protocol only with programs that call themselves git.
        let (method, agent) = (if asked.post { "POST" } else { "GET" }, if self.service == Service::Git { "git/2 (skymote)" } else { "skymote" });
        let mut request = format!("{method} {} HTTP/1.1\r\nHost: {}\r\nUser-Agent: {agent}\r\n{}", asked.route.path, self.host, asked.copied);
        if asked.post { request += &format!("Content-Length: {}\r\n", asked.body.len()); }
        request += "\r\n";
        let out = upstream.get_mut();
        out.write_all(request.as_bytes())?;
        out.write_all(&asked.body)?;
        out.flush()?;
        loop {
            let head = http::head(upstream, 64 * 1024)?.ok_or(io::ErrorKind::UnexpectedEof)?;
            if !head.starts_with(b"HTTP/1.1 1") { return Ok(head); }
        }
    }

    /// Answer one request. An error after the head was sent must end the connection: that is how the client notices.
    fn answer(&mut self, asked: &Asked, to: &mut UnixStream) -> Result<(u16, u64), Failure> {
        // A connection that was used before may have been closed meanwhile. Every request only reads, so it can be repeated.
        let reused = self.open.take().and_then(|mut u| self.ask(&mut u, asked).ok().map(|head| (u, head)));
        let (mut upstream, head) = match reused { Some(both) => both, None => { let mut u = self.connect()?; let head = self.ask(&mut u, asked)?; (u, head) } };
        let mut headers = [httparse::EMPTY_HEADER; 128];
        let mut answer = httparse::Response::new(&mut headers);
        if !matches!(answer.parse(&head), Ok(httparse::Status::Complete(_))) { return Err(Failure::Broken(http::bad("the answer is not HTTP"))); }
        let (status, headers) = (answer.code.unwrap_or(0), &*answer.headers);
        if status < 200 { return Err(Failure::Broken(http::bad("unexpected status"))); }
        let mut length = http::length(headers)?;
        if status == 204 || status == 304 { length = Length::None; } else if length == Length::None { length = Length::UntilClose; }
        let mut reply = format!("HTTP/1.1 {status} {}\r\n", if status < 300 { "OK" } else { "Upstream" });
        if (300..400).contains(&status) && status != 304 {
            let Some(path) = http::value(headers, "location").filter(|_| asked.route.discovery).and_then(renamed) else { return Err(Failure::Refused(403, "This address leads somewhere else, which is not allowed")); };
            reply += &format!("Location: {path}\r\n");
        }
        for name in ["Content-Type", "Content-Encoding", "ETag", "Cache-Control", "Last-Modified"] {
            if let Some(value) = http::value(headers, name) { reply += &format!("{name}: {value}\r\n"); }
        }
        match length { Length::None => reply += "\r\n", Length::Known(n) => reply += &format!("Content-Length: {n}\r\n\r\n"), _ => reply += "Transfer-Encoding: chunked\r\n\r\n" }
        let close = length == Length::UntilClose || http::value(headers, "connection").is_some_and(|v| v.eq_ignore_ascii_case("close"));
        to.write_all(reply.as_bytes())?;
        let mut size = 0;
        http::body(&mut upstream, length, |piece| {
            size += piece.len() as u64;
            if size > ANSWER { return Err(http::bad("the answer is larger than 1 GiB")); }
            if matches!(length, Length::Known(_)) { to.write_all(piece) } else { http::chunk(to, piece) }
        })?;
        if matches!(length, Length::Chunked | Length::UntilClose) { to.write_all(b"0\r\n\r\n")?; }
        if !close { self.open = Some(upstream); }
        Ok((status, size))
    }
}

/// When the request that is being worked on began.
static BEGAN: Mutex<Option<Instant>> = Mutex::new(None);

/// End the process at once when the sandbox has gone or a request takes too long, whatever the main thread waits for.
/// Otherwise requests that nobody wants any more would use up the machine's connections.
fn watch(client: UnixStream) {
    loop {
        let mut poll = libc::pollfd { fd: client.as_raw_fd(), events: libc::POLLRDHUP, revents: 0 };
        if unsafe { libc::poll(&raw mut poll, 1, 1000) } > 0 { std::process::exit(0); }
        if BEGAN.lock().unwrap().is_some_and(|began| began.elapsed() > LONGEST) { println!("a request took longer than 5 minutes"); std::process::exit(1); }
    }
}

fn serve(client: UnixStream, npm: PathBuf, git: PathBuf, authorities: PathBuf) -> io::Result<()> {
    client.set_read_timeout(Some(SILENCE))?;
    client.set_write_timeout(Some(SILENCE))?;
    let watched = client.try_clone()?;
    std::thread::spawn(move || watch(watched));
    let (mut from, mut to) = (BufReader::new(client.try_clone()?), client);
    let mut prefix = [0; PREFIX];
    from.read_exact(&mut prefix)?;
    let sandbox = std::str::from_utf8(&prefix[1..9]).ok().filter(|s| s.bytes().all(|b| b.is_ascii_hexdigit())).ok_or_else(|| http::bad("wrong prefix"))?;
    let (service, host, outlet) = match prefix[0] { b'n' => (Service::Npm, "registry.npmjs.org", npm), b'g' => (Service::Git, "github.com", git), _ => return Err(http::bad("unknown service")) };
    let mut roots = RootCertStore::empty();
    roots.add_parsable_certificates(CertificateDer::pem_file_iter(authorities).map_err(io::Error::other)?.flatten());
    let tls = ClientConfig::builder_with_provider(Arc::new(rustls::crypto::aws_lc_rs::default_provider())).with_safe_default_protocol_versions().map_err(io::Error::other)?.with_root_certificates(roots).with_no_client_auth();
    let mut fetcher = Fetcher { service, host, outlet, tls: Arc::new(tls), open: None };
    loop {
        from.fill_buf()?; // waits for the next request
        *BEGAN.lock().unwrap() = Some(Instant::now());
        let asked = read(service, &mut from, &mut to);
        let (what, result) = match asked {
            Ok(None) => return Ok(()),
            Ok(Some(asked)) => { let result = fetcher.answer(&asked, &mut to); (asked.route.path, result) }
            Err(failure) => ("-".into(), Err(failure)),
        };
        match result {
            Ok((status, size)) => { *BEGAN.lock().unwrap() = None; println!("{sandbox} {host}{what} {status} {size}"); }
            Err(Failure::Refused(status, why)) => {
                println!("{sandbox} {host} {what} refused: {why}");
                refuse(&mut to, status, why)?;
                // Closing with unread data would take the answer away from the client.
                to.shutdown(std::net::Shutdown::Write)?;
                from.get_ref().set_read_timeout(Some(Duration::from_secs(2)))?;
                let _ = io::copy(&mut from.take(2 * REQUEST_BODY as u64), &mut io::sink());
                return Ok(());
            }
            // Before its head was sent the client would get nothing at all; clients repeat such a request.
            Err(Failure::Broken(e)) => { println!("{sandbox} {host}{what} broken: {e}"); return Ok(()); }
        }
    }
}

fn main() -> io::Result<()> {
    let mut paths = std::env::args_os().skip(1).map(PathBuf::from);
    let (Some(npm), Some(git), Some(authorities)) = (paths.next(), paths.next(), paths.next()) else { return Err(io::Error::other("usage: skymote-fetch NPM_SOCKET GIT_SOCKET CERTIFICATES, with a connection as standard input")) };
    // systemd hands over the connection as standard input.
    serve(unsafe { UnixStream::from_raw_fd(0) }, npm, git, authorities)
}
