use std::collections::{HashMap, HashSet};
use std::fs;
use std::fs::OpenOptions;
use std::os::unix::fs::DirBuilderExt;
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;

use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use serde_json::{Value, json};

use crate::{observe, store};

fn source_id(mapping: &Value) -> Option<(&str, &str)> {
    let thread = mapping["reportThread"].as_str()?;
    let item = mapping["item"].as_str()?;
    if !(1..=128).contains(&thread.len())
        || !thread
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    {
        return None;
    }

    Some((thread, item))
}

pub(crate) fn target_id(mapping: &Value) -> Option<String> {
    let id = &mapping["identity"];

    Some(
        json!([
            id["parentThreadId"].as_str()?,
            id["generation"].as_str()?,
            id["taskId"].as_str()?
        ])
        .to_string(),
    )
}

fn source(desk: &Path, thread: &str, item: &str) -> Result<Connection> {
    let path = crate::database(desk, thread);
    let metadata: Value = serde_json::from_slice(&fs::read(path.with_extension("json"))?)?;
    let report: Value = serde_json::from_slice(&fs::read(
        metadata["report"].as_str().context("missing old report")?,
    )?)?;

    observe::validate_report(&report)?;
    ensure!(
        report["reportThread"] == thread
            && report["items"]
                .as_array()
                .is_some_and(|items| items.iter().any(|i| i["key"] == item)),
        "old item missing"
    );

    Ok(Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY,
    )?)
}

fn import_one(
    db: &mut Connection,
    desk: &Path,
    thread: &str,
    item: &str,
    target: &str,
) -> Result<bool> {
    let Ok(old) = source(desk, thread, item) else {
        return Ok(false);
    };
    let tx = db.transaction()?;
    let existing: Option<String> = tx
        .query_row(
            "SELECT target FROM legacy_mapping WHERE thread=? AND item=?",
            [thread, item],
            |r| r.get(0),
        )
        .optional()?;
    let other: Option<(String, String)> = tx
        .query_row(
            "SELECT thread,item FROM legacy_mapping WHERE target=?",
            [&target],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    if existing.as_deref().is_some_and(|value| value != target)
        || other
            .as_ref()
            .is_some_and(|(t, i)| t != thread || i != item)
    {
        return Ok(false);
    }
    if existing.is_some() {
        tx.commit()?;

        return Ok(true);
    }

    tx.execute(
        "INSERT INTO legacy_mapping VALUES (?,?,?)",
        params![thread, item, target],
    )?;
    let drafts = crate::rows(
        &old,
        "SELECT d.item,d.body,d.mode,w.worker FROM drafts d LEFT JOIN draft_workers w USING(item) WHERE d.item=?",
        [item],
    )?;
    for draft in drafts {
        tx.execute(
            "INSERT OR IGNORE INTO legacy_records VALUES (?,?,?,?,?,?)",
            params![thread, "drafts", item, target, "draft", draft.to_string()],
        )?;
    }
    for row in crate::rows(
        &old,
        "SELECT id,state FROM consultations WHERE item=? AND state IN ('unread','read','closed')",
        [item],
    )? {
        tx.execute(
            "INSERT OR IGNORE INTO legacy_records VALUES (?,?,?,?,?,?)",
            params![
                thread,
                "consultations",
                row["id"].as_str().context("invalid old id")?,
                target,
                "seen",
                json!({"state":row["state"]}).to_string()
            ],
        )?;
    }
    for row in crate::rows(
        &old,
        "SELECT item,worker,turn,id,draft FROM questions WHERE item=? AND draft != '{}'",
        [item],
    )? {
        let key = json!([row["item"], row["worker"], row["turn"], row["id"]]).to_string();

        tx.execute(
            "INSERT OR IGNORE INTO legacy_records VALUES (?,?,?,?,?,?)",
            params![
                thread,
                "questions",
                key,
                target,
                "questionDraft",
                row.to_string()
            ],
        )?;
    }
    tx.commit()?;

    Ok(true)
}

pub(crate) fn migrate(desk: &Path, report: &Value) -> Result<Value> {
    let mappings = report["legacyMappings"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let mut counts: HashMap<(String, String), usize> = HashMap::new();
    let mut targets: HashMap<String, usize> = HashMap::new();
    for m in &mappings {
        if let (Some((thread, item)), Some(target)) = (source_id(m), target_id(m)) {
            *counts.entry((thread.into(), item.into())).or_default() += 1;
            *targets.entry(target).or_default() += 1;
        }
    }
    let dir = desk.join("runs");

    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&dir)?;
    let mut db = store::connect_common(&dir.join("report.sqlite3"))?;
    let mut rejected = 0;
    for mapping in &mappings {
        let Some((thread, item)) = source_id(mapping) else {
            rejected += 1;
            continue;
        };
        let Some(target) = target_id(mapping) else {
            rejected += 1;
            continue;
        };
        let present = report["tasks"].as_array().is_some_and(|tasks| {
            tasks
                .iter()
                .any(|task| target_id(task) == Some(target.clone()))
        });
        if !present
            || counts.get(&(thread.into(), item.into())) != Some(&1)
            || targets.get(&target) != Some(&1)
        {
            rejected += 1;
            continue;
        }

        if !import_one(&mut db, desk, thread, item, &target)? {
            rejected += 1;
        }
    }
    let visible: HashSet<String> = report["tasks"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(target_id)
        .collect();
    let mut records = crate::rows(
        &db,
        "SELECT thread,source_table,source_key,target,kind,data FROM legacy_records",
        [],
    )?;
    records.retain(|row| {
        row["target"]
            .as_str()
            .is_some_and(|id| visible.contains(id))
    });
    for row in &mut records {
        row["data"] = serde_json::from_str(row["data"].as_str().context("invalid data")?)?;
    }
    let mut seen = crate::rows(&db, "SELECT target,revision FROM common_seen", [])?;
    seen.retain(|row| {
        row["target"]
            .as_str()
            .is_some_and(|id| visible.contains(id))
    });

    Ok(json!({"records":records,"rejected":rejected,"seen":seen}))
}

pub(crate) fn mark_read(desk: &Path, target: &str, revision: &str) -> Result<()> {
    let db = store::connect_common(&desk.join("runs/report.sqlite3"))?;
    db.execute("INSERT INTO common_seen VALUES (?,?) ON CONFLICT(target) DO UPDATE SET revision=excluded.revision", params![target, revision])?;

    Ok(())
}

pub(crate) fn save_response_draft(
    desk: &Path,
    target: &str,
    kind: &str,
    question_id: &str,
    input: &Value,
) -> Result<u64> {
    ensure!(
        matches!(kind, "answer" | "consultation"),
        "invalid draft kind"
    );
    ensure!(
        (kind == "answer" && !question_id.is_empty())
            || (kind == "consultation" && question_id.is_empty()),
        "invalid question"
    );
    let snapshot = &input["snapshot"];
    let body = &input["response"];
    let revision = input["revision"].as_str().context("invalid revision")?;
    let expected = input["expectedVersion"]
        .as_u64()
        .context("invalid draft version")?;
    let expected_sql = i64::try_from(expected).context("invalid draft version")?;
    ensure!(
        expected < i64::MAX as u64 && snapshot.is_object() && body.is_object(),
        "invalid draft"
    );
    let db = store::connect_common(&desk.join("runs/report.sqlite3"))?;
    let changed = if expected == 0 {
        db.execute(
            "INSERT OR IGNORE INTO common_response_drafts VALUES (?,?,?,?,?,?,1)",
            params![
                target,
                kind,
                question_id,
                revision,
                snapshot.to_string(),
                body.to_string()
            ],
        )?
    } else {
        db.execute("UPDATE common_response_drafts SET read_revision=?,snapshot=?,body=?,version=version+1 WHERE target=? AND kind=? AND question_id=? AND version=?", params![revision,snapshot.to_string(),body.to_string(),target,kind,question_id,expected_sql])?
    };
    ensure!(changed == 1, "draft changed");

    Ok(expected + 1)
}

pub(crate) fn response_state(desk: &Path, target: &str) -> Result<Value> {
    let db = store::connect_common(&desk.join("runs/report.sqlite3"))?;
    let mut drafts = crate::rows(
        &db,
        "SELECT kind,question_id,read_revision,snapshot,body,version FROM common_response_drafts WHERE target=?",
        [target],
    )?;
    for draft in &mut drafts {
        for field in ["snapshot", "body"] {
            draft[field] = serde_json::from_str(draft[field].as_str().context("invalid draft")?)?;
        }
    }
    let mut operations = crate::rows(
        &db,
        "SELECT id,kind,question_id,state,wire FROM common_response_operations WHERE target=? ORDER BY rowid",
        [target],
    )?;
    for operation in &mut operations {
        let wire: Value =
            serde_json::from_str(operation["wire"].as_str().context("invalid operation")?)?;
        operation["response"] = wire["response"].clone();
        operation["snapshotRevision"] = wire["revision"].clone();
        operation
            .as_object_mut()
            .context("invalid operation")?
            .remove("wire");
    }
    let mut archived = crate::rows(
        &db,
        "SELECT id,kind,question_id,read_revision,snapshot,body FROM common_response_archive WHERE target=? ORDER BY rowid",
        [target],
    )?;
    for draft in &mut archived {
        for field in ["snapshot", "body"] {
            draft[field] =
                serde_json::from_str(draft[field].as_str().context("invalid archived draft")?)?;
        }
    }

    Ok(json!({"drafts":drafts,"operations":operations,"archived":archived}))
}

pub(crate) fn archive_response_draft(
    desk: &Path,
    target: &str,
    revision: &str,
    snapshot: &Value,
    body: &Value,
) -> Result<()> {
    ensure!(snapshot.is_object() && body.is_object(), "invalid draft");
    let (kind, question_id) = match body["kind"].as_str() {
        Some("answer") if body.as_object().is_some_and(|fields| fields.len() == 3) => {
            let id = body["questionId"]
                .as_str()
                .filter(|id| !id.is_empty())
                .context("invalid question")?;
            ensure!(body["option"].is_string(), "invalid option");
            ("answer", id)
        }
        Some("consultation")
            if body.as_object().is_some_and(|fields| fields.len() == 2)
                && body["text"]
                    .as_str()
                    .is_some_and(|s| s.trim().encode_utf16().count() <= 64_000) =>
        {
            ("consultation", "")
        }
        _ => anyhow::bail!("invalid draft"),
    };
    let db = store::connect_common(&desk.join("runs/report.sqlite3"))?;
    db.execute(
        "INSERT INTO common_response_archive VALUES (?,?,?,?,?,?,?)",
        params![
            uuid::Uuid::new_v4().to_string(),
            target,
            kind,
            question_id,
            revision,
            snapshot.to_string(),
            body.to_string()
        ],
    )?;

    Ok(())
}

pub(crate) fn reserve_response(
    desk: &Path,
    target: &str,
    kind: &str,
    question_id: &str,
    wire: &Value,
) -> Result<()> {
    let mut db = store::connect_common(&desk.join("runs/report.sqlite3"))?;
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let mut query = tx.prepare(
        "SELECT kind,question_id,wire,state FROM common_response_operations WHERE target=?",
    )?;
    let mut rows = query.query([target])?;
    while let Some(row) = rows.next()? {
        let previous_kind: String = row.get(0)?;
        let previous_question: String = row.get(1)?;
        let previous_wire: String = row.get(2)?;
        let previous_state: String = row.get(3)?;
        let previous: Value = serde_json::from_str(&previous_wire)?;
        let superseded = previous_state == "not_sent"
            && previous_kind == "answer"
            && kind == "answer"
            && previous_question != question_id
            && previous["revision"] != wire["revision"];
        ensure!(
            previous_state == "done" || superseded,
            "existing operation must be reconciled"
        );
        let same_slot = previous_kind == kind && previous_question == question_id;
        if same_slot {
            ensure!(
                previous_state == "done" && kind == "consultation",
                "existing operation must be reconciled"
            );
            ensure!(
                previous["response"] != wire["response"],
                "consultation already delivered"
            );
        }
    }
    drop(rows);
    drop(query);
    let id = wire["eventId"].as_str().context("missing event id")?;

    tx.execute(
        "INSERT INTO common_response_operations VALUES (?,?,?,?,?,'pending')",
        params![id, target, kind, question_id, wire.to_string()],
    )?;
    tx.commit()?;

    Ok(())
}

pub(crate) fn response_operation(desk: &Path, target: &str, id: &str) -> Result<(Value, String)> {
    let db = store::connect_common(&desk.join("runs/report.sqlite3"))?;
    let (wire, state): (String, String) = db.query_row(
        "SELECT wire,state FROM common_response_operations WHERE target=? AND id=?",
        [target, id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;

    Ok((serde_json::from_str(&wire)?, state))
}

pub(crate) fn retry_operation(
    desk: &Path,
    target: &str,
    id: &str,
    snapshot: &Value,
) -> Result<Value> {
    let (wire, state) = response_operation(desk, target, id)?;
    ensure!(state == "not_sent", "operation cannot be retried");
    for field in [
        "parentThreadId",
        "generation",
        "taskId",
        "workerThreadId",
        "revision",
        "reportRevision",
    ] {
        ensure!(wire[field] == snapshot[field], "snapshot changed");
    }

    Ok(wire)
}

pub(crate) fn set_response_state(desk: &Path, target: &str, id: &str, state: &str) -> Result<()> {
    let db = store::connect_common(&desk.join("runs/report.sqlite3"))?;
    ensure!(db.execute("UPDATE common_response_operations SET state=CASE WHEN state='done' THEN state ELSE ? END WHERE target=? AND id=?", [state,target,id])? == 1, "missing operation");

    Ok(())
}

pub(crate) fn response_lock(desk: &Path) -> Result<Connection> {
    let path = desk.join("runs/response-lock.sqlite3");

    OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .mode(0o600)
        .open(&path)?;
    let db = Connection::open(path)?;
    db.busy_timeout(std::time::Duration::from_secs(60))?;
    db.execute_batch("BEGIN IMMEDIATE")?;

    Ok(db)
}

pub(crate) fn begin_retry(desk: &Path, target: &str, id: &str) -> Result<()> {
    let db = store::connect_common(&desk.join("runs/report.sqlite3"))?;
    ensure!(db.execute("UPDATE common_response_operations SET state='pending' WHERE target=? AND id=? AND state='not_sent'", [target,id])? == 1, "operation cannot be retried");

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn fixture() -> Result<(TempDir, Value)> {
        let dir = tempfile::tempdir()?;
        let base = dir.path();

        fs::create_dir_all(base.join("runs/morning"))?;
        let report_path = base.join("old-report.json");

        fs::write(&report_path, json!({"reportThread":"old", "items":[{"key":"manual:one", "group":"g", "title":"t", "summary":"s"}]}).to_string())?;
        let db_path = crate::database(base, "old");

        fs::write(
            db_path.with_extension("json"),
            json!({"report":report_path}).to_string(),
        )?;
        let db = store::connect(&db_path)?;
        db.execute(
            "INSERT INTO drafts VALUES ('manual:one','original','相談')",
            [],
        )?;
        db.execute(
            "INSERT INTO draft_workers VALUES ('manual:one','old-worker')",
            [],
        )?;
        db.execute("INSERT INTO consultations (id,item,worker,body,mode,state,created) VALUES ('r1','manual:one','w','body','相談','unread',0)", [])?;
        let id = json!({"parentThreadId":"p", "generation":"g", "taskId":"t"});

        Ok((
            dir,
            json!({"tasks":[{"identity":id}], "legacyMappings":[{"reportThread":"old", "item":"manual:one", "identity":id}]}),
        ))
    }

    #[test]
    fn imports_once_and_rejects_remapping() -> Result<()> {
        let (dir, mut report) = fixture()?;
        let first = migrate(dir.path(), &report)?;

        assert_eq!(first["rejected"], 0);
        assert_eq!(first["records"].as_array().context("records")?.len(), 2);

        let old = store::connect(&crate::database(dir.path(), "old"))?;
        old.execute("UPDATE drafts SET body='new old draft'", [])?;
        let again = migrate(dir.path(), &report)?;

        assert_eq!(again, first);

        report["tasks"][0]["identity"]["generation"] = json!("new");
        report["legacyMappings"][0]["identity"]["generation"] = json!("new");
        let moved = migrate(dir.path(), &report)?;

        assert_eq!(moved["rejected"], 1);
        assert_eq!(moved["records"].as_array().context("records")?.len(), 0);

        let old_body: String = old.query_row("SELECT body FROM drafts", [], |r| r.get(0))?;

        assert_eq!(old_body, "new old draft");

        Ok(())
    }

    #[test]
    fn read_revision_is_scoped_to_identity_and_survives_reload() -> Result<()> {
        let (dir, mut report) = fixture()?;

        migrate(dir.path(), &report)?;
        let target = target_id(&report["tasks"][0]).context("target")?;

        mark_read(dir.path(), &target, "2026-01-01T23:59:00Z")?;
        let reloaded = migrate(dir.path(), &report)?;

        assert_eq!(reloaded["seen"][0]["revision"], "2026-01-01T23:59:00Z");
        assert_eq!(reloaded["seen"][0]["target"], target);

        report["tasks"][0]["identity"]["generation"] = json!("next");

        assert_ne!(target_id(&report["tasks"][0]), Some(target));

        Ok(())
    }

    #[test]
    fn conflicting_or_missing_sources_are_not_imported() -> Result<()> {
        let (dir, mut report) = fixture()?;
        let second = json!({"parentThreadId":"p", "generation":"g", "taskId":"other"});

        report["tasks"]
            .as_array_mut()
            .context("tasks")?
            .push(json!({"identity":second}));
        report["legacyMappings"]
            .as_array_mut()
            .context("mappings")?
            .push(json!({"reportThread":"old", "item":"manual:one", "identity":second}));
        let state = migrate(dir.path(), &report)?;

        assert_eq!(state["rejected"], 2);
        assert_eq!(state["records"].as_array().context("records")?.len(), 0);

        report["legacyMappings"] =
            json!([{"reportThread":"old", "item":"manual:missing", "identity":second}]);
        let missing = migrate(dir.path(), &report)?;

        assert_eq!(missing["rejected"], 1);
        assert_eq!(missing["records"].as_array().context("records")?.len(), 0);

        Ok(())
    }
}
