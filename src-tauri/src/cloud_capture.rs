use crate::cloud_usage::{CloudSync, CloudSyncConfig, CloudUsageTokens};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tokio::{net::TcpStream, sync::watch, task::JoinSet, time};
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{
        client::IntoClientRequest, http::HeaderValue, protocol::WebSocketConfig, Message,
    },
    MaybeTlsStream, WebSocketStream,
};

const CLOUD_ENDPOINT: &str = "wss://codex-cloud-backend.chatgpt.com/";
const RPC_TIMEOUT: Duration = Duration::from_secs(8);
const MAX_RECENT_SECONDS: i64 = 300;
const MAX_CONNECTIONS: usize = 4;

#[derive(Default)]
pub(crate) struct CloudCapture(Mutex<Option<RunningCapture>>);

struct RunningCapture {
    config: CloudSyncConfig,
    stop: watch::Sender<bool>,
    status: Arc<Mutex<&'static str>>,
    wake: Arc<tokio::sync::Notify>,
}

impl CloudCapture {
    pub(super) fn wake(&self) {
        if let Ok(running) = self.0.lock() {
            if let Some(capture) = running.as_ref() {
                capture.wake.notify_one();
            }
        }
    }
}

#[tauri::command]
pub(crate) async fn set_cloud_capture(
    state: tauri::State<'_, CloudCapture>,
    server: String,
    api_key: String,
    enabled: bool,
) -> Result<(), String> {
    let mut running = state.0.lock().map_err(|_| "cloud_request".to_string())?;
    if !enabled {
        if let Some(previous) = running.take() {
            let _ = previous.stop.send(true);
        }
        return Ok(());
    }
    let config = CloudSyncConfig::new(&server, api_key)?;
    if running
        .as_ref()
        .is_some_and(|previous| previous.config == config)
    {
        return Ok(());
    }
    let sync = Arc::new(CloudSync::new(config.clone())?);
    if let Some(previous) = running.take() {
        let _ = previous.stop.send(true);
    }
    let (stop, receive) = watch::channel(false);
    let status = Arc::new(Mutex::new("local_waiting"));
    let wake = Arc::new(tokio::sync::Notify::new());
    tauri::async_runtime::spawn(run(sync, receive, status.clone(), wake.clone()));
    *running = Some(RunningCapture {
        config,
        stop,
        status,
        wake,
    });
    Ok(())
}

#[tauri::command]
pub(crate) fn cloud_capture_status(state: tauri::State<'_, CloudCapture>) -> &'static str {
    state
        .0
        .lock()
        .ok()
        .and_then(|running| {
            running
                .as_ref()
                .and_then(|capture| capture.status.lock().ok().map(|status| *status))
        })
        .unwrap_or("local_disabled")
}

async fn run(
    sync: Arc<CloudSync>,
    mut stop: watch::Receiver<bool>,
    status: Arc<Mutex<&'static str>>,
    wake: Arc<tokio::sync::Notify>,
) {
    let mut running = JoinSet::new();
    let mut active = HashSet::new();
    let mut ticks = time::interval(Duration::from_secs(8));
    ticks.set_missed_tick_behavior(time::MissedTickBehavior::Skip);
    let attach_failed = Arc::new(AtomicBool::new(false));
    loop {
        tokio::select! {
            biased;
            _ = stop.changed() => break,
            Some(Ok(id)) = running.join_next(), if !running.is_empty() => { active.remove(&id); }
            _ = async { tokio::select! { _ = ticks.tick() => {}, _ = wake.notified() => {} } },
                if active.len() < MAX_CONNECTIONS => {
                let result = discover(&sync, &mut active, &mut running, &stop, &attach_failed).await;
                if let Ok(mut state) = status.lock() {
                    *state = result.unwrap_or_else(|error| error);
                }
            }
        }
    }
    // Stop streaming and give an in-flight final snapshot time to reach the sync server.
    let _ = time::timeout(Duration::from_secs(22), async {
        while running.join_next().await.is_some() {}
    })
    .await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_matching_thread_tokens_and_marks_a_counter_reset() {
        let mut observed = Observed::default();
        let update = |thread, turn, total| {
            json!({
                "method": "thread/tokenUsage/updated",
                "params": { "threadId": thread, "turnId": turn, "tokenUsage": { "total": { "totalTokens": total } } },
            })
        };
        observed.receive(update("other", "turn", 1000), "task", "turn");
        observed.receive(update("task", "older", 1000), "task", "turn");
        assert!(observed.tokens.is_none());
        observed.receive(update("task", "turn", 21), "task", "turn");
        observed.receive(update("task", "turn", 5), "task", "turn");
        assert_eq!(observed.tokens.unwrap().total_tokens, 21);
        assert!(observed.reset);
        observed.receive(json!({
            "method": "turn/completed", "params": { "threadId": "task", "turn": { "id": "turn" } },
        }), "task", "turn");
        assert!(observed.completed);
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CloudThread {
    id: String,
    originator: Option<String>,
    updated_at: f64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ThreadList {
    data: Vec<CloudThread>,
    next_cursor: Option<String>,
}

async fn discover(
    sync: &Arc<CloudSync>,
    active: &mut HashSet<String>,
    running: &mut JoinSet<String>,
    stop: &watch::Receiver<bool>,
    attach_failed: &Arc<AtomicBool>,
) -> Result<&'static str, &'static str> {
    let report = sync.report().await.map_err(|_| "local_sync_unavailable")?;
    if report.collector != "local" {
        return Err("local_server_upgrade");
    }
    let login = tauri::async_runtime::spawn_blocking(crate::codex_limits::load_cloud_login)
        .await
        .ok()
        .flatten()
        .ok_or("local_login_required")?;
    if report.tasks.is_empty() || *stop.borrow() {
        return Ok("local_waiting");
    }
    let mut cloud = Rpc::connect(&login)
        .await
        .map_err(|_| "local_cloud_unavailable")?;
    let cutoff = (chrono::Utc::now().timestamp() - MAX_RECENT_SECONDS) as f64;
    let mut cursor = None;
    for _ in 0..3 {
        let value = cloud
            .call(
                "thread/list",
                json!({
                    "limit": 50, "sortKey": "updated_at", "sortDirection": "desc", "cursor": cursor,
                }),
                &mut |_| {},
            )
            .await
            .map_err(|_| "local_cloud_unavailable")?;
        let page: ThreadList =
            serde_json::from_value(value).map_err(|_| "local_cloud_unavailable")?;
        let reached_older = page.data.iter().any(|row| row.updated_at < cutoff);
        for row in page.data {
            if active.len() >= MAX_CONNECTIONS || *stop.borrow() {
                return Ok("local_ready");
            }
            if row.originator.as_deref() != Some("codex_cloud")
                || row.updated_at < cutoff
                || active.contains(&row.id)
            {
                continue;
            }
            let Some(handled) = report.registered(&row.id) else {
                continue;
            };
            let handled = handled.map(str::to_owned);
            active.insert(row.id.clone());
            let sync = sync.clone();
            let login = login.clone();
            let stop = stop.clone();
            let failed = attach_failed.clone();
            running.spawn(async move {
                if capture_turn(&sync, &login, &row, handled.as_deref(), stop)
                    .await
                    .is_err()
                {
                    failed.store(true, Ordering::Relaxed);
                }
                row.id
            });
        }
        cursor = page.next_cursor;
        if cursor.is_none() || reached_older {
            break;
        }
    }
    if attach_failed.swap(false, Ordering::Relaxed) {
        return Err("local_capture_unavailable");
    }
    Ok("local_ready")
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Turn {
    id: String,
    started_at: Option<f64>,
    status: String,
}

async fn newest_turn(cloud: &mut Rpc, thread_id: &str) -> Result<Option<Turn>, ()> {
    #[derive(Deserialize)]
    struct Page {
        data: Vec<Turn>,
    }
    let value = cloud
        .call(
            "thread/turns/list",
            json!({
                "threadId": thread_id, "limit": 1, "itemsView": "notLoaded",
            }),
            &mut |_| {},
        )
        .await
        .map_err(|_| ())?;
    let page: Page = serde_json::from_value(value).map_err(|_| ())?;
    Ok(page
        .data
        .into_iter()
        .next()
        .filter(|turn| turn.status == "inProgress"))
}

async fn capture_turn(
    sync: &CloudSync,
    login: &(String, String),
    row: &CloudThread,
    handled: Option<&str>,
    mut stop: watch::Receiver<bool>,
) -> Result<(), ()> {
    let mut cloud = Rpc::connect(login).await?;
    let thread_id = &row.id;
    let Some(turn) = newest_turn(&mut cloud, thread_id).await? else {
        return Ok(());
    };
    if handled == Some(turn.id.as_str()) || *stop.borrow() {
        return Ok(());
    }
    let goal = match cloud
        .call(
            "thread/goal/get",
            json!({ "threadId": thread_id }),
            &mut |_| {},
        )
        .await
    {
        Ok(result) => result,
        Err(RpcError::GoalsDisabled) => json!({ "goal": null }),
        Err(RpcError::Unavailable) => return Err(()),
    };
    if !goal
        .get("goal")
        .is_some_and(|goal| goal.is_null() || goal["status"] == "complete")
    {
        return Ok(());
    }
    let queue = cloud
        .call(
            "thread/queue/list",
            json!({ "threadId": thread_id, "limit": 1 }),
            &mut |_| {},
        )
        .await
        .map_err(|_| ())?;
    if !queue["data"].as_array().is_some_and(Vec::is_empty) || !queue["nextCursor"].is_null() {
        return Ok(());
    }
    if *stop.borrow() || chrono::Utc::now().timestamp() - row.updated_at as i64 > MAX_RECENT_SECONDS
    {
        return Ok(());
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Claim {
        claim_id: Option<String>,
    }
    let claim: Claim = sync.request(["v2", "claim"], Some(json!({
        "threadId": thread_id, "turnId": turn.id, "startedAt": (turn.started_at.unwrap_or(row.updated_at) * 1000.0) as i64,
    }))).await.map_err(|_| ())?;
    let Some(claim_id) = claim.claim_id else {
        return Ok(());
    };
    let mut counts = Observed::default();
    let result = stream_turn(
        sync,
        &mut cloud,
        thread_id,
        &turn.id,
        &claim_id,
        &mut stop,
        &mut counts,
    )
    .await;
    // Never retry resume for a claimed turn. Snapshot writes are idempotent.
    for attempt in 0..3 {
        if upload(
            sync,
            &claim_id,
            counts.tokens,
            true,
            counts.completed && !counts.reset && counts.tokens.is_some(),
        )
        .await
        .is_ok()
        {
            return result;
        }
        if attempt < 2 {
            time::sleep(Duration::from_secs(1)).await;
        }
    }
    Err(())
}

#[derive(Default)]
struct Observed {
    tokens: Option<CloudUsageTokens>,
    completed: bool,
    dirty: bool,
    reset: bool,
}

impl Observed {
    fn receive(&mut self, event: Value, thread_id: &str, turn_id: &str) {
        let params = &event["params"];
        if !event["id"].is_null() || params["threadId"] != thread_id {
            return;
        }
        if event["method"] == "thread/tokenUsage/updated" && params["turnId"] == turn_id {
            if let Ok(tokens) =
                serde_json::from_value::<CloudUsageTokens>(params["tokenUsage"]["total"].clone())
            {
                if self
                    .tokens
                    .is_some_and(|previous| tokens.total_tokens < previous.total_tokens)
                {
                    self.reset = true;
                    return;
                }
                self.tokens = Some(tokens);
                self.dirty = true;
            }
        }
        if event["method"] == "turn/completed" && params["turn"]["id"] == turn_id {
            self.completed = true;
        }
    }
}

async fn stream_turn(
    sync: &CloudSync,
    cloud: &mut Rpc,
    thread_id: &str,
    turn_id: &str,
    claim: &str,
    stop: &mut watch::Receiver<bool>,
    counts: &mut Observed,
) -> Result<(), ()> {
    let current = newest_turn(cloud, thread_id).await?;
    if *stop.borrow() || !current.is_some_and(|turn| turn.id == turn_id) {
        return Ok(());
    }
    let response = cloud
        .call(
            "thread/resume",
            json!({ "threadId": thread_id, "excludeTurns": true }),
            &mut |event| counts.receive(event, thread_id, turn_id),
        )
        .await;
    if !response.is_ok_and(|reply| reply["resumeKind"] == "warm") {
        *counts = Observed::default();
        return Err(());
    }
    let mut flush = time::interval(Duration::from_secs(2));
    flush.set_missed_tick_behavior(time::MissedTickBehavior::Skip);
    let timeout = time::sleep(Duration::from_secs(6 * 60 * 60));
    tokio::pin!(timeout);
    while !counts.completed {
        tokio::select! {
            _ = &mut timeout => break,
            _ = stop.changed() => break,
            _ = flush.tick() => {
                if counts.dirty && upload(sync, claim, counts.tokens, false, false).await.is_ok() {
                    counts.dirty = false;
                }
            }
            message = cloud.receive() => counts.receive(message?, thread_id, turn_id),
        }
    }
    Ok(())
}

async fn upload(
    sync: &CloudSync,
    claim_id: &str,
    tokens: Option<CloudUsageTokens>,
    finished: bool,
    complete: bool,
) -> Result<(), ()> {
    sync.request::<Value>(
        ["v2", "snapshot"],
        Some(json!({
            "claimId": claim_id, "tokens": tokens, "finished": finished, "complete": complete,
        })),
    )
    .await
    .map(|_| ())
    .map_err(|_| ())
}

enum RpcError {
    Unavailable,
    GoalsDisabled,
}

struct Rpc {
    socket: WebSocketStream<MaybeTlsStream<TcpStream>>,
    next_id: u64,
}

impl Rpc {
    async fn connect(login: &(String, String)) -> Result<Self, ()> {
        let mut request = CLOUD_ENDPOINT.into_client_request().map_err(|_| ())?;
        let headers = request.headers_mut();
        let mut protocol = HeaderValue::from_str(&format!(
            "codex-app-server, codex-client.codex-usage-desktop, openai-bearer.{}",
            login.0,
        ))
        .map_err(|_| ())?;
        protocol.set_sensitive(true);
        headers.insert("sec-websocket-protocol", protocol);
        headers.insert(
            "chatgpt-account-id",
            HeaderValue::from_str(&login.1).map_err(|_| ())?,
        );
        headers.insert("origin", HeaderValue::from_static("https://chatgpt.com"));
        headers.insert(
            "originator",
            HeaderValue::from_static("codex-usage-desktop"),
        );
        headers.insert("x-openai-product-sku", HeaderValue::from_static("codex"));
        headers.insert(
            "x-openai-allow-environmentless-fallback",
            HeaderValue::from_static("true"),
        );
        let config = WebSocketConfig::default().max_message_size(Some(2 * 1024 * 1024));
        let (socket, response) = time::timeout(
            RPC_TIMEOUT,
            connect_async_with_config(request, Some(config), false),
        )
        .await
        .map_err(|_| ())?
        .map_err(|_| ())?;
        if response
            .headers()
            .get("sec-websocket-protocol")
            .is_some_and(|protocol| protocol != "codex-app-server")
        {
            return Err(());
        }
        let mut rpc = Self { socket, next_id: 0 };
        rpc.call("initialize", json!({
            "clientInfo": { "name": "codex-usage-desktop", "version": env!("CARGO_PKG_VERSION") },
            "capabilities": { "experimentalApi": true },
        }), &mut |_| {}).await.map_err(|_| ())?;
        rpc.send(json!({ "jsonrpc":"2.0", "method":"initialized", "params":{} }))
            .await?;
        Ok(rpc)
    }

    async fn send(&mut self, value: Value) -> Result<(), ()> {
        time::timeout(
            RPC_TIMEOUT,
            self.socket.send(Message::text(value.to_string())),
        )
        .await
        .map_err(|_| ())?
        .map_err(|_| ())
    }

    async fn receive(&mut self) -> Result<Value, ()> {
        while let Some(message) = self.socket.next().await {
            match message.map_err(|_| ())? {
                Message::Text(payload) => {
                    let value: Value = serde_json::from_str(&payload).map_err(|_| ())?;
                    if value["method"] == "account/chatgptAuthTokens/refresh" {
                        return Err(());
                    }
                    return Ok(value);
                }
                Message::Ping(_) => self.socket.flush().await.map_err(|_| ())?,
                Message::Close(_) => break,
                _ => {}
            }
        }
        Err(())
    }

    async fn call(
        &mut self,
        method: &str,
        params: Value,
        notify: &mut (impl FnMut(Value) + Send),
    ) -> Result<Value, RpcError> {
        self.next_id += 1;
        let id = self.next_id;
        self.send(json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }))
            .await
            .map_err(|_| RpcError::Unavailable)?;
        time::timeout(RPC_TIMEOUT, async {
            loop {
                let value = self.receive().await.map_err(|_| RpcError::Unavailable)?;
                if !value["method"].is_null() || value["id"] != id {
                    notify(value);
                    continue;
                }
                if value["error"]["code"] == -32600
                    && value["error"]["message"] == "goals feature is disabled"
                {
                    return Err(RpcError::GoalsDisabled);
                }
                return value.get("result").cloned().ok_or(RpcError::Unavailable);
            }
        })
        .await
        .map_err(|_| RpcError::Unavailable)?
    }
}
