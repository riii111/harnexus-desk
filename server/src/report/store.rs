use anyhow::{Context, Result};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::fs::{self, OpenOptions};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::path::Path;
use std::time::Duration;

pub(super) fn target_id(task: &Value) -> Option<String> {
    let id = &task["identity"];

    Some(
        json!([
            id["parentThreadId"].as_str()?,
            id["generation"].as_str()?,
            id["taskId"].as_str()?
        ])
        .to_string(),
    )
}

fn connect(desk: &Path) -> Result<Connection> {
    let dir = desk.join("runs");

    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&dir)?;
    let path = dir.join("report.sqlite3");
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .mode(0o600)
        .open(&path)?;
    file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    drop(file);
    let db = Connection::open(path)?;
    db.busy_timeout(Duration::from_secs(10))?;
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS common_seen (target TEXT PRIMARY KEY, revision TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS review_drafts (id TEXT PRIMARY KEY, data TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS review_baselines (id TEXT PRIMARY KEY, data TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS review_previous_comments (id TEXT PRIMARY KEY, data TEXT NOT NULL);",
    )?;

    Ok(db)
}

pub(super) fn records(desk: &Path, table: &str) -> Result<Vec<Value>> {
    let db = connect(desk)?;
    let sql = match table {
        "baselines" => "SELECT data FROM review_baselines ORDER BY id",
        _ => "SELECT data FROM review_previous_comments ORDER BY id",
    };
    let mut query = db.prepare(sql)?;
    let rows = query.query_map([], |row| row.get::<_, String>(0))?;
    rows.map(|row| Ok(serde_json::from_str(&row?)?)).collect()
}

pub(super) fn save_baselines(desk: &Path, values: &[Value]) -> Result<()> {
    let mut db = connect(desk)?;
    let tx = db.transaction()?;
    for value in values {
        let id = value["id"].as_str().context("missing baseline id")?;

        tx.execute(
            "INSERT INTO review_baselines VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
            params![id, value.to_string()],
        )?;
    }
    tx.commit()?;

    Ok(())
}

pub(super) fn drafts(desk: &Path) -> Result<Vec<Value>> {
    let db = connect(desk)?;
    let mut query = db.prepare("SELECT data FROM review_drafts ORDER BY id")?;
    let rows = query.query_map([], |row| row.get::<_, String>(0))?;
    rows.map(|row| Ok(serde_json::from_str(&row?)?)).collect()
}

pub(super) fn save_draft(desk: &Path, id: &str, data: &Value) -> Result<()> {
    let db = connect(desk)?;
    db.execute(
        "INSERT INTO review_drafts VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
        params![id, data.to_string()],
    )?;

    Ok(())
}

pub(super) fn delete_draft(desk: &Path, id: &str) -> Result<()> {
    let db = connect(desk)?;
    db.execute("DELETE FROM review_drafts WHERE id=?", [id])?;

    Ok(())
}

pub(super) fn copied(desk: &Path, drafts: &[Value], time: &str) -> Result<()> {
    let mut db = connect(desk)?;
    let tx = db.transaction()?;
    for draft in drafts {
        let id = draft["id"].as_str().context("missing draft id")?;
        let mut updated = draft.clone();
        updated["copiedAt"] = json!(time);
        tx.execute(
            "UPDATE review_drafts SET data=? WHERE id=? AND data=?",
            params![updated.to_string(), id, draft.to_string()],
        )?;
        if draft["question"].is_null() && !draft["url"].as_str().unwrap_or("").is_empty() {
            tx.execute(
                "INSERT INTO review_previous_comments VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
                params![id, updated.to_string()],
            )?;
        }
    }
    tx.commit()?;

    Ok(())
}

pub(super) fn seen(desk: &Path, report: &Value) -> Result<Vec<Value>> {
    let db = connect(desk)?;
    let mut query = db.prepare("SELECT revision FROM common_seen WHERE target=?")?;
    let mut seen = Vec::new();
    for task in report["tasks"].as_array().context("invalid tasks")? {
        let target = target_id(task).context("invalid identity")?;
        if let Some(revision) = query
            .query_row([&target], |row| row.get::<_, String>(0))
            .optional()?
        {
            seen.push(json!({"target": target, "revision": revision}));
        }
    }

    Ok(seen)
}

pub(super) fn mark_read(
    desk: &Path,
    target: &str,
    revision: &str,
    baselines: &[Value],
) -> Result<()> {
    let mut db = connect(desk)?;
    let tx = db.transaction()?;
    tx.execute("INSERT INTO common_seen VALUES (?,?) ON CONFLICT(target) DO UPDATE SET revision=excluded.revision", params![target, revision])?;
    for value in baselines {
        let id = value["id"].as_str().context("missing baseline id")?;

        tx.execute("INSERT INTO review_baselines VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data=excluded.data", params![id, value.to_string()])?;
    }
    tx.commit()?;

    Ok(())
}
