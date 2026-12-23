use anyhow::{Context, Result};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::fs::{self, OpenOptions};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::path::Path;
use std::time::Duration;

pub(crate) fn target_id(task: &Value) -> Option<String> {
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
        "CREATE TABLE IF NOT EXISTS common_seen (target TEXT PRIMARY KEY, revision TEXT NOT NULL);",
    )?;

    Ok(db)
}

pub(crate) fn seen(desk: &Path, report: &Value) -> Result<Vec<Value>> {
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

pub(crate) fn mark_read(desk: &Path, target: &str, revision: &str) -> Result<()> {
    let db = connect(desk)?;
    db.execute("INSERT INTO common_seen VALUES (?,?) ON CONFLICT(target) DO UPDATE SET revision=excluded.revision", params![target, revision])?;

    Ok(())
}
