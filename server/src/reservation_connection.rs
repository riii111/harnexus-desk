use std::collections::HashMap;
use std::fs;
use std::io::{self, Write};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{Context, Result, bail, ensure};
use axum::{
    Json, Router,
    body::to_bytes,
    extract::{Request, State},
    http::{Method, StatusCode, header},
    response::{Html, IntoResponse, Response},
};
use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use serde_json::{Value, json};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use tokio::io::AsyncWriteExt;
use tokio::net::TcpListener;
use uuid::Uuid;

use crate::{
    RUNTIME, common, http,
    reservation_preview::{Preview, validate_snapshot},
};

struct ConnectionState {
    root: PathBuf,
    db: Connection,
    preview: Preview,
    plan: String,
}

fn string<'a>(v: &'a Value, key: &str) -> Result<&'a str> {
    v[key]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .with_context(|| format!("invalid {key}"))
}

fn fields(v: &Value, names: &[&str]) -> Result<()> {
    let obj = v.as_object().context("invalid object")?;
    ensure!(
        obj.len() == names.len() && names.iter().all(|name| obj.contains_key(*name)),
        "invalid fields"
    );
    Ok(())
}

fn command(root: &Path, executable: &str, args: &[&str], input: &Value) -> Result<Value> {
    RUNTIME.block_on(async {
        tokio::time::timeout(Duration::from_secs(15), async {
            let mut child = tokio::process::Command::new(executable)
                .args(args)
                .kill_on_drop(true)
                .env_clear()
                .env(
                    "PATH",
                    std::env::var_os("PATH").context("PATH unavailable")?,
                )
                .env("HOME", root)
                .env("HARNEXUS_STATE_PATH", root.join("host/threads.json"))
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()?;
            child
                .stdin
                .take()
                .context("stdin unavailable")?
                .write_all(serde_json::to_string(input)?.as_bytes())
                .await?;
            let output = child.wait_with_output().await?;
            ensure!(
                output.status.success() && output.stdout.len() <= 10_000_000,
                "command unavailable"
            );
            Ok(serde_json::from_slice(&output.stdout)?)
        })
        .await?
    })
}

impl ConnectionState {
    fn candidate(&self, item: &Value) -> Result<()> {
        let slot = &self.preview.snapshot["slot"];
        let output = command(
            &self.root,
            "harnexus-crew",
            &["reservation-observe"],
            &json!({"kind":"candidate","taskId":item["taskId"],"slotId":slot["id"]}),
        )?;
        let c = &output["candidate"];
        fields(
            c,
            &[
                "taskId",
                "identities",
                "repositories",
                "issues",
                "operations",
                "slotId",
                "startsAt",
                "endsAt",
                "slotLimit",
                "continuationLimit",
            ],
        )?;
        for (a, b) in [
            (&c["taskId"], &item["taskId"]),
            (&c["identities"], &item["identities"]),
            (&c["repositories"], &item["grant"]["repositories"]),
            (&c["issues"], &item["grant"]["issues"]),
            (&c["operations"], &item["grant"]["operations"]),
            (&c["slotId"], &slot["id"]),
            (&c["startsAt"], &slot["startsAt"]),
            (&c["endsAt"], &slot["endsAt"]),
            (&c["slotLimit"], &slot["limit"]),
            (&c["continuationLimit"], &slot["maxContinuations"]),
        ] {
            ensure!(a == b, "candidate mismatch");
        }
        Ok(())
    }

    fn host(&self, operation: &str, input: &Value) -> Result<Value> {
        command(&self.root, "harnexus", &["autonomy", operation], input)
    }

    fn pending(&self) -> Result<Option<(String, String)>> {
        Ok(self.db.query_row("SELECT id, key FROM operations WHERE plan=?1 AND state='pending' ORDER BY rowid LIMIT 1", [&self.plan], |row| Ok((row.get(0)?, row.get(1)?))).optional()?)
    }

    fn refresh(&mut self) -> Result<()> {
        let mut statement = self
            .db
            .prepare("SELECT key,reservation_id FROM bindings WHERE plan=?1")?;
        let rows = statement
            .query_map([&self.plan], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        self.preview.reservations.clear();
        for (key, id) in rows {
            let result = self.host("reservation-get", &json!({"reservationId":id}))?;
            if result["error"] == "not_found" {
                let accepted: bool = self.db.query_row("SELECT EXISTS(SELECT 1 FROM operations WHERE plan=?1 AND key=?2 AND state='done')", params![self.plan, key], |row| row.get(0))?;
                if !accepted {
                    continue;
                }
            }
            ensure!(
                result.get("error").is_none() && result["reservationId"] == id,
                "reservation unavailable"
            );
            let item = self.preview.snapshot["candidates"]
                .as_array()
                .context("candidates")?
                .iter()
                .find(|v| v["key"] == key)
                .context("candidate missing")?;
            ensure!(
                result["proposal"]["taskId"] == item["taskId"]
                    && result["proposal"]["identities"] == item["identities"]
                    && result["proposal"]["slotId"] == self.preview.snapshot["slot"]["id"],
                "reservation identity mismatch"
            );
            string(&result, "revision")?;
            let status = string(&result, "status")?;
            ensure!(
                [
                    "awaiting_confirmation",
                    "parent_pending",
                    "ready",
                    "declined",
                    "consumed",
                    "cancelled",
                    "stopped",
                    "expired",
                    "unknown"
                ]
                .contains(&status),
                "invalid status"
            );
            let mut value = result.clone();
            value["operationId"] = json!("");
            value["sequence"] = json!(1);
            self.preview.reservations.insert(key, value);
        }
        Ok(())
    }

    fn state(&mut self) -> Result<Value> {
        self.refresh()?;
        let mut value = self.preview.state();
        for item in value["candidates"].as_array_mut().context("candidates")? {
            let key = string(item, "key")?;
            let Some(saved) = self.preview.reservations.get(key) else {
                continue;
            };
            if !["consumed", "stopped", "expired"]
                .contains(&saved["status"].as_str().unwrap_or_default())
            {
                continue;
            }
            let result = (|| -> Result<Value> {
                let parent = string(saved, "parentThreadId")?;
                let generation = string(saved, "generation")?;
                let task = string(&saved["proposal"], "taskId")?;
                let report = command(
                    &self.root,
                    "harnexus-crew",
                    &[
                        "reports",
                        "--parent",
                        parent,
                        "--generation",
                        generation,
                        "--task-id",
                        task,
                    ],
                    &Value::Null,
                )?;
                common::validate(&report)?;
                let tasks = report["tasks"].as_array().context("invalid report")?;
                ensure!(
                    tasks.len() == 1
                        && tasks[0]["identity"]
                            == json!({"parentThreadId":parent,"generation":generation,"taskId":task}),
                    "report identity mismatch"
                );
                Ok(tasks[0].clone())
            })();
            item["morningReport"] = result.unwrap_or(Value::Null);
            item["morningUnavailable"] = json!(item["morningReport"].is_null());
        }
        value["pendingOperation"] = self
            .pending()?
            .map_or(Value::Null, |(id, key)| json!({"operationId":id,"key":key}));
        value["connected"] = json!(true);
        Ok(value)
    }

    fn select(&mut self, data: &Value) -> Result<Value> {
        ensure!(self.pending()?.is_none(), "operation pending");
        let mut candidate = self.preview.clone();
        candidate.select(data)?;
        for key in candidate.selected.as_ref().context("selection")? {
            let item = candidate.snapshot["candidates"]
                .as_array()
                .context("candidates")?
                .iter()
                .find(|v| v["key"] == *key)
                .context("candidate")?;
            self.candidate(item)?;
        }
        let selected = serde_json::to_string(&candidate.selected)?;
        ensure!(
            self.db.execute(
                "UPDATE plans SET selected=?1 WHERE id=?2 AND selected IS NULL",
                params![selected, self.plan]
            )? == 1,
            "selection already fixed"
        );
        self.preview = candidate;
        self.state()
    }

    fn submit(&mut self, action: &str, data: &Value) -> Result<Value> {
        ensure!(self.pending()?.is_none(), "operation pending");
        self.refresh()?;
        let key = string(data, "key")?.to_owned();
        let id = string(data, "operationId")?.to_owned();
        Uuid::parse_str(&id)?;
        let item = self.preview.snapshot["candidates"]
            .as_array()
            .context("candidates")?
            .iter()
            .find(|v| v["key"] == key)
            .context("candidate")?;
        self.candidate(item)?;
        let mut p = self.preview.clone();
        let local = match action {
            "propose" => p.propose(data)?,
            "cancel" => p.cancel(data)?,
            _ => bail!("invalid action"),
        };
        let mut wire = local["request"].clone();
        if action == "propose" {
            for name in ["startsAt", "endsAt"] {
                let proposed = OffsetDateTime::parse(string(&wire["proposal"], name)?, &Rfc3339)?;
                let allowed =
                    OffsetDateTime::parse(string(&self.preview.snapshot["slot"], name)?, &Rfc3339)?;
                ensure!(proposed == allowed, "invalid slot time");
            }
        }
        let mut reservation_id = string(&wire, "reservationId")?.to_owned();
        let task_id = string(item, "taskId")?.to_owned();
        if let Some(existing) = self
            .db
            .query_row(
                "SELECT reservation_id FROM bindings WHERE plan=?1 AND task_id=?2 AND key=?3",
                params![self.plan, task_id, key],
                |row| row.get::<_, String>(0),
            )
            .optional()?
        {
            if self.preview.reservations.contains_key(&key) {
                ensure!(reservation_id == existing, "reservation changed");
            } else {
                reservation_id = existing;
                wire["reservationId"] = json!(reservation_id);
            }
        }
        let tx = self.db.transaction()?;
        tx.execute("INSERT INTO bindings(plan,task_id,key,reservation_id) VALUES (?1,?2,?3,?4) ON CONFLICT(plan,task_id) DO NOTHING", params![self.plan, task_id, key, reservation_id])?;
        let stored: String = tx.query_row(
            "SELECT reservation_id FROM bindings WHERE plan=?1 AND task_id=?2 AND key=?3",
            params![self.plan, task_id, key],
            |r| r.get(0),
        )?;
        ensure!(stored == reservation_id, "reservation changed");
        tx.execute(
            "INSERT INTO operations(id,plan,key,kind,wire,state) VALUES (?1,?2,?3,?4,?5,'pending')",
            params![id, self.plan, key, action, serde_json::to_string(&wire)?],
        )?;
        tx.commit()?;
        let result = self.host(
            if action == "propose" {
                "reservation-propose"
            } else {
                "reservation-cancel"
            },
            &wire,
        )?;
        self.finish(&id, &reservation_id, &result)?;
        Ok(result)
    }

    fn finish(&self, operation: &str, reservation: &str, result: &Value) -> Result<()> {
        if let Some(code) = result["error"].as_str() {
            if [
                "invalid",
                "not_found",
                "revision_changed",
                "operation_conflict",
                "invalid_state",
                "task_changed",
            ]
            .contains(&code)
            {
                self.db.execute(
                    "UPDATE operations SET state='rejected' WHERE id=?1 AND plan=?2",
                    params![operation, self.plan],
                )?;
                bail!("{code}");
            }
            bail!("operation unknown");
        }
        ensure!(
            result["operationId"] == operation && result["reservationId"] == reservation,
            "operation mismatch"
        );
        let revision = string(result, "revision")?;
        let (kind, encoded): (String, String) = self.db.query_row(
            "SELECT kind,wire FROM operations WHERE id=?1 AND plan=?2 AND state IN ('pending','done')",
            params![operation, self.plan],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        let wire: Value = serde_json::from_str(&encoded)?;
        ensure!(
            kind != "cancel" || wire["revision"] == revision,
            "operation revision mismatch"
        );
        let status = string(result, "status")?;
        ensure!(
            [
                "awaiting_confirmation",
                "parent_pending",
                "ready",
                "declined",
                "consumed",
                "cancelled",
                "stopped",
                "expired"
            ]
            .contains(&status),
            "operation unknown"
        );
        ensure!(
            kind != "cancel" || ["cancelled", "stopped"].contains(&status),
            "operation unknown"
        );
        self.db.execute(
            "UPDATE operations SET state='done' WHERE id=?1 AND plan=?2",
            params![operation, self.plan],
        )?;
        Ok(())
    }

    fn reconcile(&self, data: &Value) -> Result<Value> {
        fields(data, &["operationId"])?;
        let id = string(data, "operationId")?;
        let wire: String = self.db.query_row(
            "SELECT wire FROM operations WHERE id=?1 AND plan=?2 AND state IN ('pending','done')",
            params![id, self.plan],
            |row| row.get(0),
        )?;
        let wire: Value = serde_json::from_str(&wire)?;
        let reservation = string(&wire, "reservationId")?;
        let result = self.host("reservation-status", data)?;
        ensure!(result.get("error").is_none(), "operation unknown");
        if result["status"] == "unknown" {
            ensure!(
                result["operationId"] == id && result["reservationId"] == reservation,
                "operation mismatch"
            );
            string(&result, "revision")?;
            return Ok(result);
        }
        self.finish(id, reservation, &result)?;
        Ok(result)
    }
}

#[derive(Clone)]
struct Server {
    host: String,
    prefix: String,
    state: Arc<Mutex<ConnectionState>>,
}

async fn handle(State(server): State<Server>, request: Request) -> Response {
    if !http::exactly(request.headers(), header::HOST, &server.host) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let uri = request.uri().to_string();
    let Some(path) = uri.strip_prefix(&server.prefix) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if request.method() == Method::GET && path.is_empty() {
        return Html(include_str!("../static/reservation.html")).into_response();
    }
    let action = path.to_owned();
    let input = if request.method() == Method::GET && action == "state" {
        Value::Null
    } else {
        if request.method() != Method::POST
            || !http::exactly(
                request.headers(),
                header::ORIGIN,
                &format!("http://{}", server.host),
            )
            || !http::exactly(request.headers(), header::CONTENT_TYPE, "application/json")
        {
            return StatusCode::FORBIDDEN.into_response();
        }
        let Ok(bytes) = to_bytes(request.into_body(), 32768).await else {
            return StatusCode::BAD_REQUEST.into_response();
        };
        let Ok(value) = serde_json::from_slice(&bytes) else {
            return StatusCode::BAD_REQUEST.into_response();
        };
        value
    };
    let state = server.state.clone();
    let result = tokio::task::spawn_blocking(move || {
        let mut state = state
            .lock()
            .map_err(|_| anyhow::anyhow!("state unavailable"))?;
        match action.as_str() {
            "state" => state.state(),
            "select" => state.select(&input),
            "propose" | "cancel" => match state.submit(&action, &input) {
                Err(error) => {
                    let id = input["operationId"].as_str().unwrap_or_default();
                    let pending: bool = state.db.query_row("SELECT EXISTS(SELECT 1 FROM operations WHERE plan=?1 AND id=?2 AND state='pending')", params![state.plan, id], |row| row.get(0))?;
                    if pending || ["revision_changed", "operation_conflict", "invalid_state", "task_changed", "not_found"].contains(&error.to_string().as_str()) { Err(error) } else { bail!("invalid") }
                }
                result => result,
            },
            "status" => state.reconcile(&input),
            _ => bail!("not_found"),
        }
    })
    .await;
    match result {
        Ok(Ok(value)) => Json(value).into_response(),
        Ok(Err(error))
            if [
                "invalid",
                "not_found",
                "revision_changed",
                "operation_conflict",
                "invalid_state",
                "task_changed",
            ]
            .contains(&error.to_string().as_str()) =>
        {
            (
                StatusCode::CONFLICT,
                Json(json!({"error":error.to_string()})),
            )
                .into_response()
        }
        Ok(Err(_)) | Err(_) => StatusCode::SERVICE_UNAVAILABLE.into_response(),
    }
}

fn isolated_root(root: &Path) -> Result<PathBuf> {
    let root = root.canonicalize()?;
    let tmp = std::env::temp_dir().canonicalize()?;
    let private_tmp = Path::new("/private/tmp").canonicalize().ok();
    ensure!(
        root != tmp
            && (root.starts_with(&tmp)
                || private_tmp
                    .as_ref()
                    .is_some_and(|p| root != *p && root.starts_with(p))),
        "isolated temporary directory required"
    );
    ensure!(
        fs::metadata(&root)?.permissions().mode().trailing_zeros() >= 6,
        "private directory required"
    );
    Ok(root)
}

pub(crate) fn serve(path: &Path, root: &Path) -> Result<()> {
    let root = isolated_root(root)?;
    fs::create_dir_all(root.join("host"))?;
    ensure!(
        root.join("host").canonicalize()?.starts_with(&root),
        "invalid host directory"
    );
    let snapshot: Value = serde_json::from_slice(&fs::read(path)?)?;
    ensure!(snapshot["mode"] == "reservation", "invalid mode");
    let plan = string(&snapshot, "planId")?.to_owned();
    let revision = string(&snapshot, "planRevision")?;
    validate_snapshot(&snapshot)?;
    let db_path = root.join("desk.sqlite3");
    if let Ok(metadata) = fs::symlink_metadata(&db_path) {
        ensure!(
            metadata.is_file() && !metadata.file_type().is_symlink(),
            "invalid database"
        );
    }
    let db = Connection::open(db_path)?;
    db.execute_batch("CREATE TABLE IF NOT EXISTS plans(id TEXT PRIMARY KEY, revision TEXT NOT NULL, snapshot TEXT NOT NULL, selected TEXT); CREATE TABLE IF NOT EXISTS bindings(plan TEXT NOT NULL, task_id TEXT NOT NULL, key TEXT NOT NULL, reservation_id TEXT NOT NULL UNIQUE, PRIMARY KEY(plan,task_id), UNIQUE(plan,key)); CREATE TABLE IF NOT EXISTS operations(id TEXT PRIMARY KEY, plan TEXT NOT NULL, key TEXT NOT NULL, kind TEXT NOT NULL, wire TEXT NOT NULL, state TEXT NOT NULL); CREATE UNIQUE INDEX IF NOT EXISTS pending_per_plan ON operations(plan) WHERE state='pending';")?;
    let encoded = serde_json::to_string(&snapshot)?;
    db.execute(
        "INSERT OR IGNORE INTO plans(id,revision,snapshot) VALUES (?1,?2,?3)",
        params![plan, revision, encoded],
    )?;
    let (saved_revision, saved_snapshot, selected): (String, String, Option<String>) = db
        .query_row(
            "SELECT revision,snapshot,selected FROM plans WHERE id=?1",
            [&plan],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?;
    ensure!(
        saved_revision == revision && saved_snapshot == encoded,
        "plan changed"
    );
    let selected = selected
        .map(|v| serde_json::from_str(&v))
        .transpose()?
        .flatten();
    let preview = Preview {
        snapshot,
        selected,
        reservations: HashMap::new(),
        operations: HashMap::new(),
    };
    let state = Arc::new(Mutex::new(ConnectionState {
        root,
        db,
        preview,
        plan,
    }));
    RUNTIME.block_on(async {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
        let host = listener.local_addr()?.to_string();
        let prefix = format!("{}/", http::token());
        http::announce(&format!("http://{host}{prefix}"))?;
        let router = Router::new()
            .fallback(handle)
            .with_state(Server {
                host,
                prefix,
                state,
            })
            .layer(axum::middleware::map_response(|response: Response| async {
                http::secure(response)
            }));
        axum::serve(listener, router).await?;
        Ok(())
    })
}

fn list_entry(
    root: &Path,
    snapshot: &Value,
    item: &Value,
    id: Option<&str>,
    pending: bool,
) -> Value {
    let mut version = Value::Null;
    let mut status = "unknown".to_owned();
    let host_dir_safe = root
        .join("host")
        .canonicalize()
        .is_ok_and(|path| path.starts_with(root));
    let host_db = root.join("host/threads.json.autonomy.sqlite");
    if let Some(reservation) = id
        && !pending
        && host_dir_safe
        && fs::symlink_metadata(&host_db).is_ok_and(|m| m.is_file() && !m.file_type().is_symlink())
    {
        let response = command(
            root,
            "harnexus",
            &["autonomy", "reservation-get"],
            &json!({"reservationId":reservation}),
        );
        if let Ok(value) = response
            && value["reservationId"] == reservation
            && value["proposal"]["taskId"] == item["taskId"]
            && value["proposal"]["identities"] == item["identities"]
            && value["proposal"]["slotId"] == snapshot["slot"]["id"]
            && let (Ok(found_revision), Ok(found_status)) =
                (string(&value, "revision"), string(&value, "status"))
            && [
                "awaiting_confirmation",
                "parent_pending",
                "ready",
                "declined",
                "consumed",
                "cancelled",
                "stopped",
                "expired",
                "unknown",
            ]
            .contains(&found_status)
        {
            version = json!(found_revision);
            found_status.clone_into(&mut status);
        }
    }
    json!({"taskId":item["taskId"],"reservationId":id,"revision":version,"status":status})
}

pub(crate) fn list(path: &Path, root: &Path) -> Result<()> {
    let root = isolated_root(root)?;
    let snapshot: Value = serde_json::from_slice(&fs::read(path)?)?;
    ensure!(snapshot["mode"] == "reservation", "invalid mode");
    validate_snapshot(&snapshot)?;
    let plan = string(&snapshot, "planId")?;
    let revision = string(&snapshot, "planRevision")?;
    let db_path = root.join("desk.sqlite3");
    let metadata = fs::symlink_metadata(&db_path)?;
    ensure!(
        metadata.is_file() && !metadata.file_type().is_symlink(),
        "invalid database"
    );
    let mut db = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let tx = db.transaction()?;
    let (saved_revision, saved_snapshot, selection): (String, String, Option<String>) = tx
        .query_row(
            "SELECT revision,snapshot,selected FROM plans WHERE id=?1",
            [plan],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?;
    ensure!(
        saved_revision == revision && saved_snapshot == serde_json::to_string(&snapshot)?,
        "plan changed"
    );
    let selected: Vec<String> =
        serde_json::from_str(selection.as_deref().context("selection not fixed")?)?;
    ensure!(!selected.is_empty(), "selection not fixed");
    let mut seen = std::collections::HashSet::new();
    let mut entries = Vec::new();
    for key in selected {
        ensure!(seen.insert(key.clone()), "duplicate selection");
        let item = snapshot["candidates"]
            .as_array()
            .context("invalid candidates")?
            .iter()
            .find(|v| v["key"] == key)
            .context("invalid selection")?;
        let task = string(item, "taskId")?;
        let reservation: Option<String> = tx
            .query_row(
                "SELECT reservation_id FROM bindings WHERE plan=?1 AND task_id=?2 AND key=?3",
                params![plan, task, key],
                |row| row.get(0),
            )
            .optional()?;
        let pending: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM operations WHERE plan=?1 AND key=?2 AND state='pending')",
            params![plan, key],
            |row| row.get(0),
        )?;
        entries.push((item.clone(), reservation, pending));
    }
    let reservations: Vec<_> = entries
        .into_iter()
        .map(|(item, id, pending)| list_entry(&root, &snapshot, &item, id.as_deref(), pending))
        .collect();
    tx.commit()?;
    let mut stdout = io::stdout().lock();
    serde_json::to_writer(
        &mut stdout,
        &json!({"planId":plan,"planRevision":revision,"reservations":reservations}),
    )?;
    writeln!(stdout)?;
    Ok(())
}
