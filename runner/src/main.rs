//! Runs commands of skymote in virtual machines on this machine. It listens on loopback; `cloudflared` brings requests.
mod auth;
mod config;
mod confine;
mod machine;
mod vm;

use axum::{Json, Router, extract::{DefaultBodyLimit, Request, State}, http::{StatusCode, header::AUTHORIZATION}, middleware::{self, Next}, response::{IntoResponse, Response}, routing::post};
use base64::{Engine, engine::general_purpose::STANDARD};
use machine::{Machine, OpName, Refusal, RunRequest};
use serde::Deserialize;
use serde_json::json;
use std::{sync::Arc, time::Duration};

const LONGEST_WAIT: Duration = Duration::from_secs(25);
const FILE_LIMIT: usize = 256 * 1024;

type App = State<Arc<Machine>>;
type Answer = Result<Response, Refusal>;
impl IntoResponse for Refusal {
    fn into_response(self) -> Response { (StatusCode::from_u16(self.0).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR), Json(json!({ "error": self.1 }))).into_response() }
}
fn ok() -> Answer { Ok(Json(json!({})).into_response()) }

#[derive(Deserialize)] struct Key { key: String }
#[derive(Deserialize)] struct FileName { key: String, path: String }
#[derive(Deserialize)] struct NewFile { key: String, path: String, data: String }
#[derive(Deserialize)] struct Wait { ops: Vec<OpName> }

async fn open(State(m): App, Json(r): Json<Key>) -> Answer { m.open(&r.key).await?; ok() }
async fn status(State(m): App, Json(r): Json<Key>) -> Answer { Ok(Json(json!({ "exists": m.exists(&r.key) })).into_response()) }
async fn destroy(State(m): App, Json(r): Json<Key>) -> Answer { m.destroy(&r.key).await?; ok() }
async fn run(State(m): App, Json(r): Json<RunRequest>) -> Answer { Ok(Json(json!({ "done": m.run(r, Duration::from_secs(2)).await? })).into_response()) }
async fn stop(State(m): App, Json(r): Json<OpName>) -> Answer { m.stop(&r); ok() }
async fn wait(State(m): App, Json(r): Json<Wait>) -> Answer {
    if r.ops.is_empty() || r.ops.len() > 200 { return Err(Refusal(422, "1 to 200 commands".into())); }
    let done: Vec<_> = m.wait(r.ops, LONGEST_WAIT).await.into_iter().map(|(name, result)| match result {
        Ok(outcome) => json!({ "key": name.key, "op": name.op, "done": outcome }),
        Err(Refusal(_, error)) => json!({ "key": name.key, "op": name.op, "error": error }),
    }).collect();
    Ok(Json(json!({ "ended": done })).into_response())
}
async fn read(State(m): App, Json(r): Json<FileName>) -> Answer { Ok(Json(json!({ "data": STANDARD.encode(m.read(&r.key, &r.path).await?) })).into_response()) }
async fn write(State(m): App, Json(r): Json<NewFile>) -> Answer {
    let data = STANDARD.decode(&r.data).map_err(|_| Refusal(422, "The data is not base64".into()))?;
    if data.len() > FILE_LIMIT { return Err(Refusal(413, format!("At most {FILE_LIMIT} bytes"))); }
    m.write(&r.key, &r.path, &data).await?;
    ok()
}

/// Before anything else, even before the body is read.
async fn only_our_worker(State(rules): State<Arc<config::TokenRules>>, request: Request, next: Next) -> Response {
    match auth::check(&rules, request.headers().get(AUTHORIZATION).and_then(|h| h.to_str().ok())) {
        Ok(()) => next.run(request).await,
        Err(why) => { eprintln!("refused: {why}"); Refusal(401, "Unauthorized".into()).into_response() }
    }
}

async fn serve(file: &str) -> Result<(), Box<dyn std::error::Error>> {
    let config: config::Config = toml::from_str(&std::fs::read_to_string(file)?)?;
    if !config.listen.ip().is_loopback() { return Err("`listen` must be a loopback address".into()); }
    let (listen, rules, machine) = (config.listen, Arc::new(config.token.clone()), Machine::new(config)?);
    tokio::spawn(machine.clone().sweep());
    let app = Router::new()
        .route("/open", post(open)).route("/status", post(status)).route("/destroy", post(destroy))
        .route("/run", post(run)).route("/wait", post(wait)).route("/stop", post(stop))
        .route("/read", post(read)).route("/write", post(write))
        .with_state(machine).layer(DefaultBodyLimit::max(1024 * 1024)).layer(tower_http::compression::CompressionLayer::new())
        .layer(middleware::from_fn_with_state(rules, only_our_worker));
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
        Some("serve") => tokio::runtime::Runtime::new()?.block_on(serve(&args.next().ok_or("no configuration file")?)),
        _ => Err("usage: skymote-runner serve FILE | confine OPTIONS -- PROGRAM".into()),
    }
}
