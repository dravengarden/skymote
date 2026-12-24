//! Runs commands of skymote in virtual machines on this machine. It listens on loopback; `cloudflared` brings requests.
mod auth;
mod config;
mod confine;
mod connection;
mod downloads;
mod machine;
mod vm;

use axum::{Router, extract::{State, WebSocketUpgrade}, http::{HeaderMap, StatusCode, header::AUTHORIZATION}, response::{IntoResponse, Response}, routing::any};
use machine::Machine;
use std::{os::fd::FromRawFd, sync::Arc};
use tokio::sync::Semaphore;

const CONNECTIONS: usize = 32;

struct App { rules: config::TokenRules, machine: Arc<Machine>, places: Arc<Semaphore> }

/// The only way in. The token is checked before anything else is looked at.
async fn connect(State(app): State<Arc<App>>, headers: HeaderMap, upgrade: Result<WebSocketUpgrade, axum::extract::ws::rejection::WebSocketUpgradeRejection>) -> Response {
    if let Err(why) = auth::check(&app.rules, headers.get(AUTHORIZATION).and_then(|h| h.to_str().ok())) {
        eprintln!("refused: {why}");
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let upgrade = match upgrade { Ok(upgrade) => upgrade, Err(rejection) => return rejection.into_response() };
    let Ok(place) = app.places.clone().try_acquire_owned() else { return StatusCode::SERVICE_UNAVAILABLE.into_response() };
    let machine = app.machine.clone();
    upgrade.max_message_size(connection::LARGEST_MESSAGE).max_frame_size(connection::LARGEST_MESSAGE).on_upgrade(async move |socket| {
        connection::serve(socket, machine).await;
        drop(place);
    })
}

/// systemd opens the port and hands it over, so the runner and its virtual machines need no network at all.
fn inherited_listener() -> Result<tokio::net::TcpListener, Box<dyn std::error::Error>> {
    if std::env::var("LISTEN_PID").ok() != Some(std::process::id().to_string()) || std::env::var("LISTEN_FDS").as_deref() != Ok("1") { return Err("systemd must hand over one socket".into()); }
    let listener = std::net::TcpListener::from(unsafe { std::os::fd::OwnedFd::from_raw_fd(3) });
    // No program started from here may have it.
    if unsafe { libc::fcntl(3, libc::F_SETFD, libc::FD_CLOEXEC) } != 0 { return Err(std::io::Error::last_os_error().into()); }
    listener.set_nonblocking(true)?;
    if !listener.local_addr()?.ip().is_loopback() { return Err("the socket must be on a loopback address".into()); }
    Ok(tokio::net::TcpListener::from_std(listener)?)
}

async fn serve(file: &str) -> Result<(), Box<dyn std::error::Error>> {
    let config: config::Config = toml::from_str(&std::fs::read_to_string(file)?)?;
    let listener = inherited_listener()?;
    let (rules, machine) = (config.token.clone(), Machine::new(config)?);
    tokio::spawn(machine.clone().sweep());
    let app = Router::new().fallback(any(connect)).with_state(Arc::new(App { rules, machine, places: Arc::new(Semaphore::new(CONNECTIONS)) }));
    eprintln!("listening on {}", listener.local_addr()?);
    // On a stop signal systemd ends every virtual machine with this program.
    axum::serve(listener, app).await?;
    Ok(())
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args().skip(1);
    match args.next().as_deref() {
        Some("confine") => confine::main(args.collect()),
        Some("serve") => {
            confine::restrict_self()?;
            tokio::runtime::Runtime::new()?.block_on(serve(&args.next().ok_or("no configuration file")?))
        }
        _ => Err("usage: skymote-runner serve FILE | confine OPTIONS -- PROGRAM".into()),
    }
}
