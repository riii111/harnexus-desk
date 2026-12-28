mod checks;
mod store;
mod validation;

use std::fs;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, ensure};
use axum::{
    Json, Router,
    body::to_bytes,
    extract::{Request, State},
    http::{Method, StatusCode, header},
    response::{Html, IntoResponse, Response},
};
use clap::Parser;
use regex::Regex;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::{net::TcpListener, sync::Mutex};

use crate::{RUNTIME, http};
use validation::validate;

#[derive(Parser)]
struct Args {
    #[arg(long, conflicts_with = "parent", required_unless_present = "parent")]
    input: Option<PathBuf>,
    #[arg(long, requires = "generation")]
    parent: Option<String>,
    #[arg(long, requires = "parent")]
    generation: Option<String>,
    #[arg(long, default_value_os_t = default_desk())]
    desk: PathBuf,
}

fn default_desk() -> PathBuf {
    std::env::var_os("HOME").map_or_else(
        || PathBuf::from("agent-desk"),
        |home| PathBuf::from(home).join("agent-desk"),
    )
}

fn canonical(value: &Value, output: &mut String) -> Result<()> {
    match value {
        Value::Object(object) => {
            let mut keys: Vec<_> = object.keys().collect();

            keys.sort_unstable();
            output.push('{');
            for (index, key) in keys.iter().enumerate() {
                if index > 0 {
                    output.push(',');
                }
                output.push_str(&serde_json::to_string(key)?);
                output.push(':');
                canonical(&object[*key], output)?;
            }
            output.push('}');
        }
        Value::Array(values) => {
            output.push('[');
            for (index, value) in values.iter().enumerate() {
                if index > 0 {
                    output.push(',');
                }
                canonical(value, output)?;
            }
            output.push(']');
        }
        _ => output.push_str(&serde_json::to_string(value)?),
    }

    Ok(())
}

fn remove_check_times(value: &mut Value) {
    match value {
        Value::Object(fields) => {
            for (key, child) in fields {
                if key == "fixedChecks"
                    && let Some(checks) = child.as_object_mut()
                {
                    checks.remove("observedAt");
                }
                remove_check_times(child);
            }
        }
        Value::Array(items) => items.iter_mut().for_each(remove_check_times),
        _ => {}
    }
}

fn revision(task: &Value) -> Result<String> {
    let mut input = task.clone();

    input
        .as_object_mut()
        .context("invalid task")?
        .remove("revision");
    remove_check_times(&mut input);
    let mut text = String::new();

    canonical(&input, &mut text)?;

    Ok(format!("sha256:{:x}", Sha256::digest(text.as_bytes())))
}

fn parse(bytes: &[u8]) -> Result<Value> {
    ensure!(bytes.len() <= 10_000_000, "report too large");
    let mut value: Value = serde_json::from_slice(bytes)?;

    validate(&value)?;
    for task in value["tasks"].as_array_mut().context("invalid tasks")? {
        task["revision"] = json!(revision(task)?);
    }

    Ok(value)
}

#[derive(Clone)]
enum Source {
    File(PathBuf),
    Crew {
        parent: String,
        generation: String,
        cache: Arc<Mutex<CrewCache>>,
    },
}

#[derive(Default)]
struct CrewCache {
    completed: Option<Instant>,
    report: Option<Value>,
}

impl Source {
    const fn kind(&self) -> &'static str {
        match self {
            Self::File(_) => "file",
            Self::Crew { .. } => "crew",
        }
    }

    async fn read(&self, fresh: bool) -> Result<Value> {
        match self {
            Self::File(path) => parse(&fs::read(path)?),
            Self::Crew {
                parent,
                generation,
                cache,
            } => {
                let requested = Instant::now();
                let mut cache = cache.lock().await;
                if cache.completed.is_some_and(|completed| {
                    if fresh {
                        completed >= requested
                    } else {
                        completed.elapsed() < Duration::from_secs(10)
                    }
                }) {
                    return cache.report.clone().context("Crew report unavailable");
                }

                let result: Result<Value> = async {
                    let mut command = tokio::process::Command::new("harnexus-crew");
                    command.args(["reports", "--parent", parent, "--generation", generation]);
                    let output = tokio::time::timeout(
                        Duration::from_secs(60),
                        command.kill_on_drop(true).output(),
                    )
                    .await??;
                    ensure!(output.status.success(), "Crew report unavailable");
                    let mut report = parse(&output.stdout)?;
                    ensure!(
                        report["coverage"]["parentTasks"].is_string(),
                        "Crew coverage unavailable"
                    );
                    ensure!(
                        report["tasks"].as_array().is_some_and(|tasks| tasks
                            .iter()
                            .all(|task| task["coverage"].is_object())),
                        "Crew task coverage unavailable"
                    );
                    ensure!(
                        report["tasks"].as_array().is_some_and(|tasks| tasks
                            .iter()
                            .all(|task| task["identity"]["parentThreadId"] == *parent
                                && task["identity"]["generation"] == *generation)),
                        "Crew report identity mismatch"
                    );

                    checks::enrich(&mut report).await?;

                    Ok(report)
                }
                .await;
                cache.completed = Some(Instant::now());
                cache.report = result.as_ref().ok().cloned();

                result
            }
        }
    }
}

#[derive(Clone)]
struct Server {
    source: Source,
    desk: PathBuf,
    host: String,
    prefix: String,
}

async fn handle_draft(server: &Server, name: &str, req: Request) -> Response {
    if !http::exactly(
        req.headers(),
        header::ORIGIN,
        &format!("http://{}", server.host),
    ) || !http::exactly(req.headers(), header::CONTENT_TYPE, "application/json")
    {
        return StatusCode::FORBIDDEN.into_response();
    }

    let Ok(bytes) = to_bytes(req.into_body(), 1_000_000).await else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let Ok(data) = serde_json::from_slice::<Value>(&bytes) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let result = match name {
        "draft" => match data["id"].as_str() {
            Some(id) if !id.is_empty() && id.len() <= 4096 && data.is_object() => {
                store::save_draft(&server.desk, id, &data)
            }
            _ => return StatusCode::BAD_REQUEST.into_response(),
        },
        "delete-draft" => match data["id"].as_str() {
            Some(id) => store::delete_draft(&server.desk, id),
            None => return StatusCode::BAD_REQUEST.into_response(),
        },
        "baselines" => match data["baselines"].as_array() {
            Some(values)
                if values.iter().all(|value| {
                    value["id"]
                        .as_str()
                        .is_some_and(|id| !id.is_empty() && id.len() <= 4096)
                }) =>
            {
                store::save_baselines(&server.desk, values)
            }
            _ => return StatusCode::BAD_REQUEST.into_response(),
        },
        _ => match (data["drafts"].as_array(), data["time"].as_str()) {
            (Some(drafts), Some(time)) => store::copied(&server.desk, drafts, time),
            _ => return StatusCode::BAD_REQUEST.into_response(),
        },
    };
    match result {
        Ok(()) => Json(json!({})).into_response(),
        Err(_) => StatusCode::SERVICE_UNAVAILABLE.into_response(),
    }
}

async fn handle_mark_read(server: &Server, req: Request) -> Response {
    if !http::exactly(
        req.headers(),
        header::ORIGIN,
        &format!("http://{}", server.host),
    ) || !http::exactly(req.headers(), header::CONTENT_TYPE, "application/json")
    {
        return StatusCode::FORBIDDEN.into_response();
    }

    let Ok(bytes) = to_bytes(req.into_body(), 1_000_000).await else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let Ok(data) = serde_json::from_slice::<Value>(&bytes) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let (Some(target), Some(revision)) = (data["target"].as_str(), data["revision"].as_str())
    else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let Ok(report) = server.source.read(true).await else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let current = report["tasks"].as_array().is_some_and(|tasks| {
        tasks.iter().any(|task| {
            store::target_id(task).as_deref() == Some(target) && task["revision"] == revision
        })
    });
    if !current {
        return StatusCode::CONFLICT.into_response();
    }

    let baselines = match data.get("baselines") {
        None => &[][..],
        Some(Value::Array(values))
            if values.iter().all(|value| {
                value["id"]
                    .as_str()
                    .is_some_and(|id| !id.is_empty() && id.len() <= 4096)
            }) =>
        {
            values.as_slice()
        }
        _ => return StatusCode::BAD_REQUEST.into_response(),
    };
    match store::mark_read(&server.desk, target, revision, baselines) {
        Ok(()) => Json(json!({})).into_response(),
        Err(_) => StatusCode::SERVICE_UNAVAILABLE.into_response(),
    }
}

async fn handle(State(server): State<Server>, req: Request) -> Response {
    if !http::exactly(req.headers(), header::HOST, &server.host) {
        return StatusCode::FORBIDDEN.into_response();
    }

    let Some(name) = req.uri().path().strip_prefix(&server.prefix) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let name = name.to_owned();
    if req.method() == Method::POST
        && ["draft", "delete-draft", "copied-drafts", "baselines"].contains(&name.as_str())
    {
        return handle_draft(&server, &name, req).await;
    }
    if req.method() == Method::POST && name == "mark-read" {
        return handle_mark_read(&server, req).await;
    }
    if req.method() != Method::GET {
        return StatusCode::FORBIDDEN.into_response();
    }

    match name.as_str() {
        "baselines" => match (
            store::records(&server.desk, "baselines"),
            store::records(&server.desk, "comments"),
        ) {
            (Ok(baselines), Ok(comments)) => {
                Json(json!({"baselines": baselines, "comments": comments})).into_response()
            }
            _ => StatusCode::SERVICE_UNAVAILABLE.into_response(),
        },
        "drafts" => store::drafts(&server.desk).map_or_else(
            |_| StatusCode::SERVICE_UNAVAILABLE.into_response(),
            |drafts| Json(json!({"drafts": drafts})).into_response(),
        ),
        "" => Html(include_str!("../../static/report.html")).into_response(),
        "state" => match server.source.read(false).await {
            Ok(report) => store::seen(&server.desk, &report).map_or_else(
                |_| {
                    (
                        StatusCode::SERVICE_UNAVAILABLE,
                        Json(json!({"error":"記録を読み取れません","source":server.source.kind()})),
                    )
                        .into_response()
                },
                |seen| {
                    Json(json!({"commonReport":report,"seen":seen,"source":server.source.kind()}))
                        .into_response()
                },
            ),
            Err(_) => (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({"error":"報告を読み取れません","source":server.source.kind()})),
            )
                .into_response(),
        },
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

pub(crate) fn run(args: &[String]) -> Result<()> {
    let args = Args::parse_from(std::iter::once("report").chain(args.iter().map(String::as_str)));
    let source = if let Some(path) = args.input {
        Source::File(path.canonicalize()?)
    } else {
        let parent = args.parent.context("parent is required")?;
        let generation = args.generation.context("generation is required")?;
        let id = Regex::new(r"\A[A-Za-z0-9_-]{1,128}\z")?;
        ensure!(
            id.is_match(&parent) && id.is_match(&generation),
            "invalid parent or generation"
        );
        Source::Crew {
            parent,
            generation,
            cache: Arc::default(),
        }
    };

    RUNTIME.block_on(source.read(false))?;
    RUNTIME.block_on(async {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
        let host = listener.local_addr()?.to_string();
        let prefix = format!("{}/", http::token());
        let url = format!("http://{host}{prefix}");
        let router = Router::new()
            .fallback(handle)
            .with_state(Server {
                source,
                desk: args.desk,
                host,
                prefix,
            })
            .layer(axum::middleware::map_response(|response: Response| async {
                http::secure(response)
            }));

        http::announce(&url)?;
        axum::serve(listener, router).await?;

        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn completion_targets_include_merge_and_unverified_unknown() -> Result<()> {
        let mut report: Value = serde_json::from_str(include_str!(
            "../../../tests/fixtures/common-report/report.json"
        ))?;
        for target in ["research", "implementation", "draft_pr", "merge"] {
            report["tasks"][0]["completion"]["target"] = json!(target);
            for verified in [false, true] {
                report["tasks"][0]["completion"]["verified"] = json!(verified);
                validate(&report)?;
            }
        }
        report["tasks"][0]["completion"]["target"] = json!("unknown");
        report["tasks"][0]["completion"]["verified"] = json!(false);
        validate(&report)?;
        report["tasks"][0]["completion"]["verified"] = json!(true);

        assert!(validate(&report).is_err());

        Ok(())
    }

    #[test]
    fn goal_evidence_accepts_legacy_null_and_rejects_invalid_shapes() -> Result<()> {
        let mut report: Value = serde_json::from_str(include_str!(
            "../../../tests/fixtures/common-report/report.json"
        ))?;

        validate(&report)?;
        report["tasks"][0]["researchResult"] = Value::Null;
        report["tasks"][0]["completion"]["reason"] = Value::Null;
        report["tasks"][0]["completion"]["evidence"] = Value::Null;
        validate(&report)?;
        report["tasks"][0]["researchResult"] = json!({"conclusion":"result","evidence":["source"]});
        report["tasks"][0]["completion"]["reason"] = json!("unverified");
        report["tasks"][0]["completion"]["evidence"] = json!({"assessment":null});
        validate(&report)?;
        report["tasks"][0]["researchResult"]["evidence"] = json!([42]);

        assert!(validate(&report).is_err());

        report["tasks"][0]["researchResult"] = Value::Null;
        report["tasks"][0]["completion"]["evidence"] = json!("invalid");

        assert!(validate(&report).is_err());

        Ok(())
    }

    #[test]
    fn updated_at_is_required_and_accepts_only_null_or_rfc3339() -> Result<()> {
        let mut report: Value = serde_json::from_str(include_str!(
            "../../../tests/fixtures/common-report/report.json"
        ))?;

        validate(&report)?;
        report["tasks"][0]["updatedAt"] = json!("2026-01-02T00:00:00Z");
        validate(&report)?;
        report["tasks"][0]["updatedAt"] = json!("unknown");

        assert!(validate(&report).is_err());

        report["tasks"][0]
            .as_object_mut()
            .context("task")?
            .remove("updatedAt");

        assert!(validate(&report).is_err());

        Ok(())
    }
}
