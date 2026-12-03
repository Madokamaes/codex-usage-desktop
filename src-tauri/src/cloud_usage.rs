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
    collector: String,
    tasks: Vec<CloudUsageTask>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct CloudUsageTask {
    thread_id: String,
    device_id: String,
    device_name: String,
    tokens: Option<CloudUsageTokens>,
    partial: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct CloudUsageTokens {
    input_tokens: Option<u64>,
    cached_input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    reasoning_output_tokens: Option<u64>,
    total_tokens: u64,
}

fn tasks_url(server: &str) -> Result<Url, String> {
    let mut url = Url::parse(server.trim()).map_err(|_| "invalid_server".to_string())?;
    let loopback = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if url.host_str().is_none()
        || !(url.scheme() == "https" || url.scheme() == "http" && loopback)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("invalid_server".to_string());
    }
    url.path_segments_mut()
        .map_err(|_| "invalid_server".to_string())?
        .pop_if_empty()
        .extend(["v1", "tasks"]);
    Ok(url)
}

#[tauri::command]
pub(crate) async fn fetch_cloud_usage(
    server: String,
    api_key: String,
    registration: Option<CloudTaskRegistration>,
) -> Result<CloudUsageReport, String> {
    let url = tasks_url(&server)?;
    let client = reqwest::Client::builder()
        .redirect(Policy::none())
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(|_| "cloud_request".to_string())?;
    let request = if let Some(task) = registration {
        client.post(url).json(&serde_json::json!({
            "task": task.task,
            "deviceId": task.device_id,
            "deviceName": task.device_name,
        }))
    } else {
        client.get(url)
    };
    let response = request
        .bearer_auth(api_key)
        .send()
        .await
        .map_err(|_| "cloud_request".to_string())?;
    match response.status() {
        StatusCode::OK => response.json().await.map_err(|_| "cloud_request".to_string()),
        StatusCode::BAD_REQUEST | StatusCode::PAYLOAD_TOO_LARGE => Err("invalid_task".to_string()),
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => Err("cloud_auth".to_string()),
        StatusCode::CONFLICT => Err("task_conflict".to_string()),
        _ => Err("cloud_request".to_string()),
    }
}
