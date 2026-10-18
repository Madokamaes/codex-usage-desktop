use crate::types::ThroughputStats;
use chrono::{DateTime, Utc};
use serde_json::Value;
use std::collections::BTreeSet;

pub struct ThroughputSample {
    pub timestamp: DateTime<Utc>,
    pub model: String,
    pub project_path: String,
    pub stats: ThroughputStats,
}

struct Window {
    start: DateTime<Utc>,
    end: DateTime<Utc>,
    model: String,
    project_path: String,
}

// Includes first-token waiting and transport overhead, while excluding tools
// and time between user turns. This is an estimate, not decode-only speed.
#[derive(Default)]
pub struct ThroughputParser {
    start: Option<DateTime<Utc>>,
    end: Option<DateTime<Utc>>,
    pending: Option<Window>,
    recorded_response: bool,
    previous_output_total: Option<i64>,
    response_ids: BTreeSet<String>,
    session_id: Option<String>,
    samples: Vec<ThroughputSample>,
}

impl ThroughputParser {
    pub fn ingest(&mut self, entry: &Value, model: Option<&str>, project: Option<&str>) {
        let Some(timestamp) = entry
            .get("timestamp")
            .and_then(Value::as_str)
            .and_then(|value| value.parse::<DateTime<Utc>>().ok())
        else {
            return;
        };
        let payload = entry.get("payload").unwrap_or(&Value::Null);
        let entry_type = entry.get("type").and_then(Value::as_str).unwrap_or("");
        let kind = payload.get("type").and_then(Value::as_str).unwrap_or("");
        let window = |start, end| Window {
            start,
            end,
            model: model.unwrap_or("gpt-5").to_string(),
            project_path: project.unwrap_or("Unknown").to_string(),
        };

        match (entry_type, kind) {
            ("session_meta", _) => {
                self.session_id = payload.get("id").and_then(Value::as_str).map(str::to_owned);
            }
            ("event_msg", "task_started") => {
                self.reset_window();
                self.start = Some(timestamp);
            }
            ("turn_context", _) if self.start.is_none() && self.pending.is_none() => {
                self.start = Some(timestamp);
            }
            ("response_item", "function_call_output" | "custom_tool_call_output") => {
                self.start = Some(timestamp);
                self.end = None;
            }
            ("response_item", "function_call" | "custom_tool_call") => {
                if let Some(start) = self.start.take() {
                    self.pending = Some(window(start, timestamp));
                } else if let Some(pending) = &mut self.pending {
                    pending.end = timestamp;
                }
                self.end = None;
            }
            ("response_item", "reasoning") => self.end = Some(timestamp),
            ("response_item", "message")
                if payload.get("role").and_then(Value::as_str) == Some("assistant") =>
            {
                self.end = Some(timestamp);
            }
            ("event_msg", "agent_message" | "agent_reasoning") => self.end = Some(timestamp),
            ("token_usage_record", _) => {
                // A fork can retain a parent's records; count this session's responses.
                if let (Some(session), Some(thread)) = (
                    self.session_id.as_deref(),
                    payload.get("thread_id").and_then(Value::as_str),
                ) {
                    if session != thread {
                        self.reset_window();
                        self.recorded_response = true;
                        return;
                    }
                }
                if let Some(id) = payload.get("response_id").and_then(Value::as_str) {
                    if !self.response_ids.insert(id.to_string()) {
                        return;
                    }
                }
                self.recorded_response = true;
                let tokens = payload
                    .pointer("/usage/output_tokens")
                    .and_then(Value::as_i64);
                let measured = self.pending.take().or_else(|| {
                    self.end = None;
                    self.start.take().map(|start| window(start, timestamp))
                });
                if let (Some(measured), Some(tokens)) = (measured, tokens) {
                    self.record(measured, tokens);
                }
            }
            ("event_msg", "token_count") => {
                let info = payload.get("info").unwrap_or(&Value::Null);
                let total = info
                    .pointer("/total_token_usage/output_tokens")
                    .and_then(Value::as_i64);
                let tokens = info
                    .pointer("/last_token_usage/output_tokens")
                    .and_then(Value::as_i64)
                    .or_else(|| {
                        total
                            .zip(self.previous_output_total)
                            .map(|(now, before)| now - before)
                    });
                if let Some(total) = total {
                    self.previous_output_total = Some(total);
                }
                if !info.is_object() {
                    return;
                }
                // token_count mirrors token_usage_record, often after a tool returns.
                if self.recorded_response {
                    self.recorded_response = false;
                    return;
                }
                let measured = self.pending.take().or_else(|| {
                    self.start.zip(self.end).map(|(start, end)| {
                        self.start = None;
                        self.end = None;
                        window(start, end)
                    })
                });
                if let (Some(measured), Some(tokens)) = (measured, tokens) {
                    self.record(measured, tokens);
                }
            }
            ("event_msg", "task_complete" | "task_completed" | "turn_aborted") => {
                self.reset_window()
            }
            _ => {}
        }
    }

    fn reset_window(&mut self) {
        self.start = None;
        self.end = None;
        self.pending = None;
        self.recorded_response = false;
    }

    fn record(&mut self, window: Window, output_tokens: i64) {
        let elapsed_ms = (window.end - window.start).num_milliseconds();
        if output_tokens <= 0 || elapsed_ms <= 0 {
            return;
        }
        self.samples.push(ThroughputSample {
            timestamp: window.end,
            model: window.model,
            project_path: window.project_path,
            stats: ThroughputStats {
                output_tokens,
                elapsed_ms,
                samples: 1,
            },
        });
    }

    pub fn into_samples(self) -> Vec<ThroughputSample> {
        self.samples
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn entry(parser: &mut ThroughputParser, seconds: i64, kind: &str, payload: Value) {
        parser.ingest(&json!({
            "timestamp": DateTime::from_timestamp(1_788_000_000 + seconds, 0).unwrap().to_rfc3339(),
            "type": kind, "payload": payload,
        }), Some("gpt-6.1-sol"), Some("/repo"));
    }

    fn count(tokens: i64) -> Value {
        json!({"type":"token_count","info":{"last_token_usage":{"output_tokens":tokens}}})
    }

    #[test]
    fn prefers_response_records_and_excludes_tools_and_idle_time() {
        let mut parser = ThroughputParser::default();
        entry(&mut parser, 0, "event_msg", json!({"type":"task_started"}));
        entry(
            &mut parser,
            2,
            "response_item",
            json!({"type":"custom_tool_call"}),
        );
        let record = json!({"response_id":"response-1","usage":{"output_tokens":200,"reasoning_output_tokens":150}});
        entry(&mut parser, 2, "token_usage_record", record.clone());
        entry(
            &mut parser,
            62,
            "response_item",
            json!({"type":"custom_tool_call_output"}),
        );
        entry(&mut parser, 62, "event_msg", count(200));
        entry(&mut parser, 62, "token_usage_record", record);
        entry(
            &mut parser,
            65,
            "response_item",
            json!({"type":"message","role":"assistant"}),
        );
        entry(
            &mut parser,
            65,
            "token_usage_record",
            json!({"response_id":"response-2","usage":{"output_tokens":900}}),
        );
        entry(&mut parser, 65, "event_msg", count(900));
        entry(
            &mut parser,
            65,
            "event_msg",
            json!({"type":"task_complete"}),
        );
        entry(
            &mut parser,
            3600,
            "event_msg",
            json!({"type":"task_started"}),
        );
        entry(
            &mut parser,
            3601,
            "token_usage_record",
            json!({"response_id":"response-3","usage":{"output_tokens":100}}),
        );
        let samples = parser.into_samples();
        assert_eq!(samples.len(), 3);
        assert_eq!(
            samples
                .iter()
                .map(|sample| sample.stats.output_tokens)
                .sum::<i64>(),
            1200
        );
        assert_eq!(
            samples
                .iter()
                .map(|sample| sample.stats.elapsed_ms)
                .sum::<i64>(),
            6000
        );
        assert_eq!(samples[1].model, "gpt-6.1-sol");
        assert_eq!(samples[1].project_path, "/repo");
    }

    #[test]
    fn legacy_counts_use_generation_end_before_parallel_tool_results() {
        let mut parser = ThroughputParser::default();
        entry(&mut parser, 0, "turn_context", json!({}));
        entry(
            &mut parser,
            1,
            "response_item",
            json!({"type":"function_call"}),
        );
        entry(
            &mut parser,
            1,
            "response_item",
            json!({"type":"function_call"}),
        );
        entry(
            &mut parser,
            15,
            "response_item",
            json!({"type":"function_call_output"}),
        );
        entry(
            &mut parser,
            30,
            "response_item",
            json!({"type":"function_call_output"}),
        );
        entry(&mut parser, 30, "event_msg", count(100));
        entry(
            &mut parser,
            33,
            "response_item",
            json!({"type":"message","role":"assistant"}),
        );
        entry(&mut parser, 35, "event_msg", count(900));
        entry(&mut parser, 35, "event_msg", count(900));
        let samples = parser.into_samples();
        assert_eq!(samples.len(), 2);
        assert_eq!(samples[0].stats.elapsed_ms, 1000);
        assert_eq!(samples[1].stats.elapsed_ms, 3000);
        assert_eq!(samples[1].stats.output_tokens, 900);
    }

    #[test]
    fn ignores_missing_invalid_interrupted_and_inherited_windows() {
        let mut parser = ThroughputParser::default();
        entry(&mut parser, 0, "session_meta", json!({"id":"child"}));
        entry(
            &mut parser,
            1,
            "token_usage_record",
            json!({"response_id":"missing-start","usage":{"output_tokens":100}}),
        );
        entry(&mut parser, 2, "event_msg", json!({"type":"task_started"}));
        entry(
            &mut parser,
            2,
            "token_usage_record",
            json!({"response_id":"zero-duration","usage":{"output_tokens":100}}),
        );
        entry(&mut parser, 10, "event_msg", json!({"type":"task_started"}));
        entry(
            &mut parser,
            9,
            "token_usage_record",
            json!({"response_id":"negative-duration","usage":{"output_tokens":100}}),
        );
        entry(&mut parser, 20, "event_msg", json!({"type":"task_started"}));
        entry(&mut parser, 21, "event_msg", json!({"type":"turn_aborted"}));
        entry(&mut parser, 22, "event_msg", count(100));
        entry(&mut parser, 30, "event_msg", json!({"type":"task_started"}));
        entry(
            &mut parser,
            31,
            "token_usage_record",
            json!({"thread_id":"parent","response_id":"parent","usage":{"output_tokens":100}}),
        );
        entry(&mut parser, 31, "event_msg", count(100));
        assert!(parser.into_samples().is_empty());
    }

    #[test]
    fn cumulative_fallback_requires_a_known_baseline() {
        let mut parser = ThroughputParser::default();
        for (second, total) in [(0, 5000), (10, 5200)] {
            entry(
                &mut parser,
                second,
                "event_msg",
                json!({"type":"task_started"}),
            );
            entry(
                &mut parser,
                second + 2,
                "response_item",
                json!({"type":"message","role":"assistant"}),
            );
            entry(
                &mut parser,
                second + 2,
                "event_msg",
                json!({"type":"token_count","info":{"total_token_usage":{"output_tokens":total}}}),
            );
        }
        let samples = parser.into_samples();
        assert_eq!(samples.len(), 1);
        assert_eq!(samples[0].stats.output_tokens, 200);
        assert_eq!(samples[0].stats.elapsed_ms, 2000);
    }
}
