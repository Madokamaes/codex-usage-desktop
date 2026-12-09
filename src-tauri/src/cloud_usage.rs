use reqwest::{redirect::Policy, StatusCode, Url};
use serde::{Deserialize, Serialize};
use std::time::Duration;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CloudTaskRegistration {
    task: String,
    device_id: String,
    device_name: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CloudUsageReport {
    pub(super) collector: String,
    pub(super) tasks: Vec<CloudUsageTask>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CloudUsageTask {
    pub(super) thread_id: String,
    device_id: String,
    device_name: String,
    handled_turn: Option<String>,
    tokens: Option<CloudUsageTokens>,
    partial: bool,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CloudUsageTokens {
    input_tokens: Option<u64>,
    cached_input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    reasoning_output_tokens: Option<u64>,
    pub(super) total_tokens: u64,
}

#[derive(Clone, PartialEq, Eq)]
pub(super) struct CloudSyncConfig {
    base: Url,
    api_key: String,
}

impl CloudSyncConfig {
    pub(super) fn new(server: &str, api_key: String) -> Result<Self, String> {
        let base = sync_base_url(server)?;
        Ok(Self { base, api_key })
    }
}

pub(super) struct CloudSync {
    config: CloudSyncConfig,
    client: reqwest::Client,
}

fn sync_base_url(server: &str) -> Result<Url, String> {
    let url = Url::parse(server.trim()).map_err(|_| "invalid_server".to_string())?;
    if url.host_str().is_none()
        || !(url.scheme() == "https" || url.scheme() == "http" && is_loopback(&url))
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("invalid_server".to_string());
    }
    Ok(url)
}

fn is_loopback(url: &Url) -> bool {
    matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
}

impl CloudSync {
    pub(super) fn new(config: CloudSyncConfig) -> Result<Self, String> {
        let mut builder = reqwest::Client::builder()
            .redirect(Policy::none())
            .timeout(Duration::from_secs(6));
        if is_loopback(&config.base) {
            builder = builder.no_proxy();
        }
        let client = builder.build().map_err(|_| "cloud_request".to_string())?;
        Ok(Self { config, client })
    }

    pub(super) async fn request<T: serde::de::DeserializeOwned>(
        &self,
        path: [&str; 2],
        body: Option<serde_json::Value>,
    ) -> Result<T, String> {
        let mut url = self.config.base.clone();
        url.path_segments_mut()
            .map_err(|_| "invalid_server".to_string())?
            .pop_if_empty()
            .extend(path);
        let request = match body {
            Some(body) => self.client.post(url).json(&body),
            None => self.client.get(url),
        };
        let response = request
            .bearer_auth(&self.config.api_key)
            .send()
            .await
            .map_err(|_| "cloud_request".to_string())?;
        match response.status() {
            StatusCode::OK => response
                .json()
                .await
                .map_err(|_| "cloud_request".to_string()),
            StatusCode::BAD_REQUEST | StatusCode::PAYLOAD_TOO_LARGE => {
                Err("invalid_task".to_string())
            }
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => Err("cloud_auth".to_string()),
            StatusCode::CONFLICT => Err("task_conflict".to_string()),
            _ => Err("cloud_request".to_string()),
        }
    }

    pub(super) async fn report(&self) -> Result<CloudUsageReport, String> {
        self.request(["v1", "tasks"], None).await
    }
}

impl CloudUsageReport {
    pub(super) fn registered(&self, thread_id: &str) -> Option<Option<&str>> {
        self.tasks
            .iter()
            .find(|task| task.thread_id == thread_id)
            .map(|task| task.handled_turn.as_deref())
    }
}

#[tauri::command]
pub(crate) async fn fetch_cloud_usage(
    capture: tauri::State<'_, crate::cloud_capture::CloudCapture>,
    server: String,
    api_key: String,
    registration: Option<CloudTaskRegistration>,
) -> Result<CloudUsageReport, String> {
    let sync = CloudSync::new(CloudSyncConfig::new(&server, api_key)?)?;
    let body = registration.map(|task| {
        serde_json::json!({
            "task": task.task,
            "deviceId": task.device_id,
            "deviceName": task.device_name,
        })
    });
    let registered = body.is_some();
    let report = sync.request(["v1", "tasks"], body).await?;
    if registered {
        capture.wake();
    }
    Ok(report)
}
