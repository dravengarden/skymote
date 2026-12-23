//! Runs commands of skymote in virtual machines on this machine. It listens on loopback; `cloudflared` brings requests.
mod auth;
mod config;
mod confine;
mod connection;
mod machine;
mod vm;

use axum::{Router, extract::{State, WebSocketUpgrade}, http::{HeaderMap, StatusCode, header::AUTHORIZATION}, response::{IntoResponse, Response}, routing::any};
use machine::Machine;
use std::sync::Arc;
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

async fn serve(file: &str) -> Result<(), Box<dyn std::error::Error>> {
    let config: config::Config = toml::from_str(&std::fs::read_to_string(file)?)?;
    if !config.listen.ip().is_loopback() { return Err("`listen` must be a loopback address".into()); }
    let (listen, rules, machine) = (config.listen, config.token.clone(), Machine::new(config)?);
    tokio::spawn(machine.clone().sweep());
    let app = Router::new().fallback(any(connect)).with_state(Arc::new(App { rules, machine, places: Arc::new(Semaphore::new(CONNECTIONS)) }));
    let listener = tokio::net::TcpListener::bind(listen).await?;
    eprintln!("listening on {listen}");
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
