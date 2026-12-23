use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;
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

use crate::{RUNTIME, common_store, http};

#[derive(Parser)]
struct Args {
    #[arg(long, conflicts_with = "parent", required_unless_present = "parent")]
    input: Option<PathBuf>,
    #[arg(long, requires = "generation")]
    parent: Option<String>,
    #[arg(long, requires = "parent")]
    generation: Option<String>,
    #[arg(long, requires = "parent")]
    selection: Option<PathBuf>,
    #[arg(long, default_value_os_t = default_desk())]
    desk: PathBuf,
}

fn default_desk() -> PathBuf {
    std::env::var_os("HOME").map_or_else(
        || PathBuf::from("agent-desk"),
        |home| PathBuf::from(home).join("agent-desk"),
    )
}

fn text<'a>(value: &'a Value, name: &str) -> Result<&'a str> {
    value[name]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .with_context(|| format!("invalid {name}"))
}

fn optional_fields(value: &Value, strings: &[&str], booleans: &[&str]) -> Result<()> {
    for field in strings {
        ensure!(
            value.get(field).is_none_or(Value::is_string),
            "invalid {field}"
        );
    }
    for field in booleans {
        ensure!(
            value.get(field).is_none_or(Value::is_boolean),
            "invalid {field}"
        );
    }
    Ok(())
}

fn validate_task(task: &Value) -> Result<()> {
    for field in ["title", "group", "goal", "progress"] {
        text(task, field)?;
    }
    match task.get("updatedAt") {
        Some(Value::Null) => (),
        Some(Value::String(value)) => {
            time::OffsetDateTime::parse(value, &time::format_description::well_known::Rfc3339)?;
        }
        _ => anyhow::bail!("invalid updatedAt"),
    }
    ensure!(
        task["blocker"].is_null() || task["blocker"].is_string(),
        "invalid blocker"
    );
    ensure!(
        matches!(
            task["nextActor"].as_str(),
            Some("person" | "coordinator" | "worker" | "none" | "unknown")
        ),
        "invalid nextActor"
    );
    for field in ["artifacts", "validation"] {
        ensure!(
            task[field]
                .as_array()
                .is_some_and(|a| a.iter().all(Value::is_string)),
            "invalid {field}"
        );
    }
    let completion = &task["completion"];
    ensure!(
        matches!(
            completion["target"].as_str(),
            Some("research" | "implementation" | "draft_pr" | "merge" | "unknown")
        ),
        "invalid target"
    );
    text(completion, "claimed")?;
    ensure!(completion["verified"].is_boolean(), "invalid verification");
    ensure!(
        completion["target"] != "unknown" || completion["verified"] == false,
        "unknown target cannot be verified"
    );
    ensure!(
        completion
            .get("reason")
            .is_none_or(|v| v.is_null() || v.is_string()),
        "invalid completion reason"
    );
    ensure!(
        completion
            .get("evidence")
            .is_none_or(|v| v.is_null() || v.is_object() || v.is_array()),
        "invalid completion evidence"
    );
    if let Some(result) = task.get("researchResult").filter(|v| !v.is_null()) {
        text(result, "conclusion")?;
        ensure!(
            result["evidence"]
                .as_array()
                .is_some_and(|items| items.iter().all(Value::is_string)),
            "invalid research evidence"
        );
    }
    if let Some(coverage) = task.get("coverage") {
        ensure!(
            coverage
                .as_object()
                .is_some_and(|values| values.values().all(Value::is_string)),
            "invalid task coverage"
        );
    }
    let questions = task["questions"].as_array().context("invalid questions")?;
    let mut ids = HashSet::new();
    for q in questions {
        ensure!(ids.insert(text(q, "id")?), "duplicate question");
        text(q, "text")?;
        optional_fields(q, &["reason"], &[])?;
        ensure!(
            matches!(q["kind"].as_str(), Some("decision" | "action")),
            "invalid kind"
        );
        ensure!(
            matches!(q["recipient"].as_str(), Some("person" | "coordinator")),
            "invalid recipient"
        );
        if let Some(options) = q.get("options") {
            for option in options.as_array().context("invalid options")? {
                text(option, "text")?;
                optional_fields(option, &["reason"], &["recommended"])?;
            }
        }
    }
    Ok(())
}

fn validate(report: &Value) -> Result<()> {
    ensure!(report["version"] == 1, "invalid version");
    let tasks = report["tasks"].as_array().context("invalid tasks")?;
    ensure!(
        report.get("legacyMappings").is_none_or(Value::is_array),
        "invalid legacyMappings"
    );
    if let Some(coverage) = report.get("coverage") {
        ensure!(coverage.is_object(), "invalid coverage");
        optional_fields(coverage, &["parentTasks"], &[])?;
        if let Some(unmatched) = coverage.get("legacyUnmatched") {
            for item in unmatched
                .as_array()
                .context("invalid unmatched selection")?
            {
                text(item, "reportThread")?;
                text(item, "item")?;
            }
        }
    }
    let pr_url =
        Regex::new(r"\Ahttps://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/pull/[1-9][0-9]*\z")?;
    let mut identities = HashSet::new();
    let mut prs = HashMap::new();
    for task in tasks {
        let id = &task["identity"];
        ensure!(
            identities.insert((
                text(id, "parentThreadId")?,
                text(id, "generation")?,
                text(id, "taskId")?
            )),
            "duplicate identity"
        );
        validate_task(task)?;
        for pr in task["pullRequests"]
            .as_array()
            .context("invalid pull requests")?
        {
            let url = text(pr, "url")?;
            optional_fields(pr, &["title", "error"], &["titleStale", "stale"])?;
            if let Some(snapshot) = pr.get("snapshot") {
                ensure!(snapshot.is_object(), "invalid snapshot");
                optional_fields(
                    snapshot,
                    &["state", "head", "base", "merge", "ci", "reviewDecision"],
                    &["draft", "ciStale"],
                )?;
            }
            if let Some(branches) = pr.get("branches") {
                ensure!(branches.is_object(), "invalid branches");
                for field in ["baseRepository", "headRepository", "baseName", "headName"] {
                    text(branches, field)?;
                }
                optional_fields(branches, &["title"], &[])?;
            }
            if let Some(stage) = pr.get("stage") {
                ensure!(stage.is_object(), "invalid stage");
                text(stage, "head")?;
                text(stage, "label")?;
            }
            ensure!(pr_url.is_match(url), "invalid pull request URL");
            let key = url.to_ascii_lowercase();
            if let Some(previous) = prs.insert(key, pr) {
                ensure!(previous == pr, "inconsistent pull request");
            }
        }
    }
    for pr in prs.values() {
        if let Some(dependencies) = pr.get("dependsOn") {
            for dep in dependencies.as_array().context("invalid dependencies")? {
                let url = dep.as_str().context("invalid dependency")?;
                ensure!(
                    prs.contains_key(&url.to_ascii_lowercase())
                        && !url.eq_ignore_ascii_case(text(pr, "url")?),
                    "invalid dependency"
                );
            }
        }
    }
    Ok(())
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

fn revision(task: &Value) -> Result<String> {
    let mut input = task.clone();
    input
        .as_object_mut()
        .context("invalid task")?
        .remove("revision");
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
        selection: Option<Arc<tempfile::NamedTempFile>>,
        selected: Option<HashSet<String>>,
        cache: Arc<Mutex<CrewCache>>,
    },
}

#[derive(Default)]
struct CrewCache {
    completed: Option<Instant>,
    report: Option<Value>,
}

impl Source {
    async fn read(&self, fresh: bool) -> Result<Value> {
        match self {
            Self::File(path) => parse(&fs::read(path)?),
            Self::Crew {
                parent,
                generation,
                selection,
                selected,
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
                    if let Some(file) = selection {
                        command.arg("--selection").arg(file.path());
                    }
                    let output = tokio::time::timeout(
                        Duration::from_secs(60),
                        command.kill_on_drop(true).output(),
                    )
                    .await??;
                    ensure!(output.status.success(), "Crew report unavailable");
                    let report = parse(&output.stdout)?;
                    ensure!(
                        report["coverage"]["parentTasks"].is_string()
                            && report["coverage"]["legacyUnmatched"].is_array(),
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
                    if let Some(selected) = selected {
                        ensure!(
                            report["tasks"]
                                .as_array()
                                .is_some_and(|tasks| tasks.iter().all(|task| {
                                    task["identity"]["taskId"]
                                        .as_str()
                                        .is_some_and(|id| selected.contains(id))
                                })),
                            "Crew report selection mismatch"
                        );
                    }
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

async fn handle(State(server): State<Server>, req: Request) -> Response {
    if !http::exactly(req.headers(), header::HOST, &server.host) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Some(name) = req.uri().path().strip_prefix(&server.prefix) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let name = name.to_owned();
    if req.method() == Method::POST && name == "mark-read" {
        if !http::exactly(
            req.headers(),
            header::ORIGIN,
            &format!("http://{}", server.host),
        ) || !http::exactly(req.headers(), header::CONTENT_TYPE, "application/json")
        {
            return StatusCode::FORBIDDEN.into_response();
        }
        let Ok(bytes) = to_bytes(req.into_body(), 4096).await else {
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
                common_store::target_id(task).as_deref() == Some(target)
                    && task["revision"] == revision
            })
        });
        if !current {
            return StatusCode::CONFLICT.into_response();
        }
        return match common_store::mark_read(&server.desk, target, revision) {
            Ok(()) => Json(json!({})).into_response(),
            Err(_) => StatusCode::SERVICE_UNAVAILABLE.into_response(),
        };
    }
    if req.method() != Method::GET {
        return StatusCode::FORBIDDEN.into_response();
    }
    match name.as_str() {
        "" => Html(include_str!("../static/morning.html")).into_response(),
        "state" => match server.source.read(false).await {
            Ok(report) => common_store::migrate(&server.desk, &report).map_or_else(
                |_| {
                    (
                        StatusCode::SERVICE_UNAVAILABLE,
                        Json(json!({"error":"記録を読み取れません"})),
                    )
                        .into_response()
                },
                |legacy| Json(json!({"commonReport":report,"legacy":legacy})).into_response(),
            ),
            Err(_) => (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({"error":"報告を読み取れません"})),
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
        let (selection, selected) = if let Some(path) = args.selection {
            let bytes = fs::read(path)?;
            ensure!(bytes.len() <= 1_000_000, "selection too large");
            let value: Value = serde_json::from_slice(&bytes)?;
            text(&value, "reportThread")?;
            let mut selected = HashSet::new();
            for item in value["items"].as_array().context("invalid selection")? {
                text(item, "item")?;
                if let Some(identity) = item.get("identity").filter(|value| !value.is_null()) {
                    ensure!(
                        identity["parentThreadId"] == parent
                            && identity["generation"] == generation,
                        "selection identity mismatch"
                    );
                    ensure!(
                        selected.insert(text(identity, "taskId")?.to_owned()),
                        "duplicate selection"
                    );
                }
            }
            let mut snapshot = tempfile::NamedTempFile::new()?;
            snapshot.write_all(&bytes)?;
            (Some(Arc::new(snapshot)), Some(selected))
        } else {
            (None, None)
        };
        Source::Crew {
            parent,
            generation,
            selection,
            selected,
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
            "../../tests/fixtures/common-report/report.json"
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
            "../../tests/fixtures/common-report/report.json"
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
            "../../tests/fixtures/common-report/report.json"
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
