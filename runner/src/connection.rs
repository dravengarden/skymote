//! One WebSocket per session that uses this machine. A round trip on an open connection takes half as long as a new
//! request, and results arrive as soon as they exist. Every message can be sent again on another connection.
use crate::machine::{Machine, Refusal, RunRequest};
use axum::{body::Bytes, extract::ws::{Message, WebSocket}};
use base64::{Engine, engine::general_purpose::STANDARD};
use flate2::{Compression, read::GzDecoder, write::GzEncoder};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::VecDeque, io::{Read, Write}, sync::Arc, time::Duration};
use tokio::{sync::{Semaphore, mpsc}, task::JoinSet, time::{Instant, timeout, timeout_at}};

pub const LARGEST_MESSAGE: usize = 1024 * 1024;
const FILE_LIMIT: usize = 256 * 1024;
/// The other side sends something at least every 10 seconds.
const SILENCE: Duration = Duration::from_secs(45);
/// Then the other side connects again and shows a new token.
const LIFE: Duration = Duration::from_secs(15 * 60);
const AT_ONCE: usize = 64;
/// For all connections together, because this work goes on when its connection ends.
static ALL_SLOTS: Semaphore = Semaphore::const_new(256);
const COMPRESS_FROM: usize = 1024;
/// Files of at least this size are kept for a while, so that the same content need not be sent twice.
const REMEMBER_FROM: usize = 4096;
const REMEMBERED: usize = 8 * 1024 * 1024;

#[derive(Deserialize)]
struct Envelope { id: u64, #[serde(flatten)] request: Request }

#[derive(Deserialize)]
#[serde(tag = "do", rename_all = "lowercase")]
enum Request {
    Open { key: String },
    Status { key: String },
    Destroy { key: String },
    Run(RunRequest),
    Stop { key: String, op: String },
    Read { key: String, path: String },
    /// `data` is base64. With `sha256` instead, it is content that this connection has carried before.
    Write { key: String, op: String, path: String, data: Option<String>, sha256: Option<String> },
}

/// Content seen on this connection. Never shared between connections: one session must not learn what another has.
#[derive(Default)]
struct Memory { items: VecDeque<(String, Arc<Vec<u8>>)>, bytes: usize }
impl Memory {
    fn add(&mut self, data: &Arc<Vec<u8>>) {
        let name: String = Sha256::digest(data.as_slice()).iter().map(|b| format!("{b:02x}")).collect();
        if data.len() < REMEMBER_FROM || self.find(&name).is_some() { return; }
        self.bytes += data.len();
        self.items.push_back((name, data.clone()));
        while self.bytes > REMEMBERED { if let Some((_, old)) = self.items.pop_front() { self.bytes -= old.len(); } }
    }
    fn find(&self, name: &str) -> Option<Arc<Vec<u8>>> { self.items.iter().find(|(n, _)| n == name).map(|(_, d)| d.clone()) }
}

fn decode(message: Message) -> Option<Envelope> {
    let text = match message {
        Message::Text(text) => text.as_bytes().to_vec(),
        Message::Binary(packed) => {
            let mut text = Vec::new();
            GzDecoder::new(packed.as_ref()).take(LARGEST_MESSAGE as u64 + 1).read_to_end(&mut text).ok()?;
            if text.len() > LARGEST_MESSAGE { return None; }
            text
        }
        _ => return None,
    };
    serde_json::from_slice(&text).ok()
}

fn encode(id: u64, result: Result<Value, Refusal>) -> Message {
    let text = match result { Ok(value) => json!({ "id": id, "ok": value }), Err(Refusal(status, error)) => json!({ "id": id, "status": status, "error": error }) }.to_string();
    if text.len() < COMPRESS_FROM { return Message::Text(text.into()); }
    let mut packed = GzEncoder::new(Vec::new(), Compression::fast());
    match packed.write_all(text.as_bytes()).and_then(|()| packed.finish()) { Ok(packed) => Message::Binary(Bytes::from(packed)), Err(_) => Message::Text(text.into()) }
}

pub async fn serve(socket: WebSocket, machine: Arc<Machine>) {
    let (mut out, mut incoming) = socket.split();
    let (send, mut answers) = mpsc::channel::<Message>(AT_ONCE);
    let writer = tokio::spawn(async move {
        while let Some(message) = answers.recv().await {
            if !matches!(timeout(SILENCE, out.send(message)).await, Ok(Ok(()))) { return; }
        }
        let _ = timeout(Duration::from_secs(5), out.close()).await;
    });
    // Only waiting for commands ends with the connection. Everything else runs to its end, also when nobody is left to
    // hear the answer: a half-finished `destroy` could leave a virtual machine behind.
    let mut waiting = JoinSet::new();
    let (slots, end, mut memory) = (Arc::new(Semaphore::new(AT_ONCE)), Instant::now() + LIFE, Memory::default());
    while let Ok(Ok(Some(Ok(message)))) = timeout_at(end, timeout(SILENCE, incoming.next())).await {
        while waiting.try_join_next().is_some() {}
        if matches!(&message, Message::Text(t) if t.as_str() == "ping") {
            if send.try_send(Message::Text("pong".into())).is_err() { break; }
            continue;
        }
        if matches!(message, Message::Ping(_) | Message::Pong(_)) { continue; }
        // Anything else that is not a request is an error of the other side; it may connect again.
        let Some(Envelope { id, request }) = decode(message) else { break };
        let (machine, send) = (machine.clone(), send.clone());
        if let Request::Run(request) = request {
            let started = if waiting.len() < 4 * AT_ONCE { machine.start(request) } else { Err(Refusal(503, "Too many commands at once".into())) };
            waiting.spawn(async move {
                let result = match started { Ok(started) => started.finish().await, Err(refusal) => Err(refusal) };
                let _ = send.send(encode(id, result.map(|outcome| json!(outcome)))).await;
            });
            continue;
        }
        let data = match &request {
            Request::Write { data: Some(data), .. } => STANDARD.decode(data).ok().map(Arc::new),
            Request::Write { sha256: Some(name), .. } => memory.find(name),
            _ => None,
        };
        if let Some(data) = data.as_ref().filter(|d| d.len() <= FILE_LIMIT) { memory.add(data); }
        let Ok(slot) = slots.clone().acquire_owned().await else { break };
        let Ok(shared) = ALL_SLOTS.acquire().await else { break };
        tokio::spawn(async move {
            let result = answer(&machine, request, data).await;
            let _ = send.send(encode(id, result)).await;
            drop((slot, shared));
        });
    }
    waiting.shutdown().await;
    drop(send);
    let _ = writer.await;
}

async fn answer(machine: &Arc<Machine>, request: Request, data: Option<Arc<Vec<u8>>>) -> Result<Value, Refusal> {
    match request {
        Request::Open { key } => machine.open(&key).await.map(|()| json!({})),
        Request::Status { key } => Ok(json!({ "exists": machine.exists(&key) })),
        Request::Destroy { key } => machine.destroy(&key).await.map(|()| json!({})),
        Request::Stop { key, op } => { machine.stop(&key, &op); Ok(json!({})) }
        Request::Read { key, path } => Ok(json!({ "data": STANDARD.encode(machine.read(&key, &path).await?) })),
        Request::Write { key, op, path, .. } => {
            let data = data.ok_or(Refusal(409, "Send the data".into()))?;
            if data.len() > FILE_LIMIT { return Err(Refusal(413, format!("At most {FILE_LIMIT} bytes"))); }
            machine.write(&key, &op, &path, &data).await.map(|()| json!({}))
        }
        Request::Run(_) => Err(Refusal(500, "unreachable".into())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_packed_message_cannot_grow_without_limit() {
        let mut bomb = GzEncoder::new(Vec::new(), Compression::best());
        bomb.write_all(&vec![b' '; 50 * LARGEST_MESSAGE]).unwrap();
        assert!(decode(Message::Binary(Bytes::from(bomb.finish().unwrap()))).is_none());
    }
    #[test]
    fn remembered_content_is_limited() {
        let mut memory = Memory::default();
        for i in 0..100u8 { memory.add(&Arc::new(vec![i; 200_000])); }
        assert!(memory.bytes <= REMEMBERED && memory.items.len() > 30);
        memory.add(&Arc::new(vec![1; 10]));
        assert!(memory.items.iter().all(|(_, d)| d.len() >= REMEMBER_FROM));
    }
    #[test]
    fn messages_survive_packing() {
        let long = "x".repeat(5000);
        let Message::Binary(packed) = encode(7, Ok(json!({ "do": "read", "key": long, "path": "p" }))) else { panic!("not packed") };
        assert!(packed.len() < 200);
        assert!(matches!(encode(7, Ok(json!({}))), Message::Text(_)));
    }
}
