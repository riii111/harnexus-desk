use std::collections::{HashMap, HashSet};
use std::fs;
use std::os::unix::fs::DirBuilderExt;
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
