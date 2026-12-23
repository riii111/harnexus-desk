use anyhow::{Context, Result, bail};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::{
    fs::OpenOptions,
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    path::Path,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

const SCHEMA: &str = r"
        CREATE TABLE IF NOT EXISTS drafts (
            item TEXT PRIMARY KEY, body TEXT NOT NULL, mode TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS draft_workers (
            item TEXT PRIMARY KEY, worker TEXT NOT NULL
        );
        CREATE TRIGGER IF NOT EXISTS clear_draft_worker AFTER DELETE ON drafts
        BEGIN
            DELETE FROM draft_workers WHERE item=OLD.item;
        END;
        CREATE TRIGGER IF NOT EXISTS reset_draft_worker AFTER UPDATE ON drafts
        BEGIN
            DELETE FROM draft_workers WHERE item=OLD.item;
        END;
        CREATE TABLE IF NOT EXISTS consultations (
            id TEXT PRIMARY KEY, item TEXT NOT NULL, worker TEXT NOT NULL,
            head TEXT, body TEXT NOT NULL, mode TEXT NOT NULL, state TEXT NOT NULL,
            turn TEXT, answer TEXT, created REAL NOT NULL, baseline TEXT,
            pr TEXT, decision TEXT, base TEXT, wire_format TEXT NOT NULL DEFAULT 'legacy'
        );
        CREATE UNIQUE INDEX IF NOT EXISTS one_active_per_worker
            ON consultations(worker)
            WHERE state IN ('reserved', 'unknown', 'sent');
        CREATE TABLE IF NOT EXISTS consultation_resolutions (
            id TEXT PRIMARY KEY, evidence TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS snapshots (
            item TEXT PRIMARY KEY, data TEXT NOT NULL, checked TEXT NOT NULL,
            error TEXT
        );
        CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS questions (
            item TEXT NOT NULL, worker TEXT NOT NULL, turn TEXT NOT NULL, id TEXT NOT NULL,
            data TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'open', pending TEXT,
            answer TEXT, draft TEXT NOT NULL DEFAULT '{}', dispatch TEXT,
            PRIMARY KEY (item, worker, turn, id)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS question_pending ON questions(pending) WHERE pending IS NOT NULL;
        CREATE TABLE IF NOT EXISTS assessments (
            item TEXT NOT NULL, worker TEXT NOT NULL, turn TEXT NOT NULL, data TEXT NOT NULL,
            PRIMARY KEY (item, worker, turn)
        );
        CREATE TABLE IF NOT EXISTS reconciliation (
            item TEXT NOT NULL, worker TEXT NOT NULL, turn TEXT NOT NULL,
            state TEXT NOT NULL, reason TEXT, request TEXT NOT NULL,
            PRIMARY KEY (item, worker, turn)
        );
        CREATE TABLE IF NOT EXISTS team_requests (
            id TEXT PRIMARY KEY, report_thread TEXT NOT NULL, targets TEXT NOT NULL,
            body TEXT NOT NULL, state TEXT NOT NULL, answer TEXT, created REAL NOT NULL,
            target_keys TEXT NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS one_identical_team_request
            ON team_requests(report_thread, body, target_keys) WHERE state='waiting';
    ";

pub(crate) fn connect(path: &Path) -> Result<Connection> {
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .mode(0o600)
        .open(path)?;
    file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    drop(file);

    let db = Connection::open(path)?;
    db.busy_timeout(Duration::from_secs(10))?;
    initialize(&db)?;

    Ok(db)
}

pub(crate) fn connect_common(path: &Path) -> Result<Connection> {
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .mode(0o600)
        .open(path)?;
    file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    drop(file);
    let db = Connection::open(path)?;
    db.busy_timeout(Duration::from_secs(10))?;
    db.execute_batch("CREATE TABLE IF NOT EXISTS legacy_mapping (thread TEXT NOT NULL,item TEXT NOT NULL,target TEXT NOT NULL UNIQUE,PRIMARY KEY(thread,item));
        CREATE TABLE IF NOT EXISTS legacy_records (thread TEXT NOT NULL,source_table TEXT NOT NULL,source_key TEXT NOT NULL,target TEXT NOT NULL,kind TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(thread,source_table,source_key));
        CREATE TABLE IF NOT EXISTS common_seen (target TEXT PRIMARY KEY, revision TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS common_response_drafts (
            target TEXT NOT NULL, kind TEXT NOT NULL, question_id TEXT NOT NULL,
            read_revision TEXT NOT NULL, snapshot TEXT NOT NULL, body TEXT NOT NULL,
            version INTEGER NOT NULL,
            PRIMARY KEY(target,kind,question_id)
        );
        CREATE TABLE IF NOT EXISTS common_response_operations (
            id TEXT PRIMARY KEY, target TEXT NOT NULL, kind TEXT NOT NULL,
            question_id TEXT NOT NULL, wire TEXT NOT NULL, state TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS common_response_archive (
            id TEXT PRIMARY KEY, target TEXT NOT NULL, kind TEXT NOT NULL,
            question_id TEXT NOT NULL, read_revision TEXT NOT NULL,
            snapshot TEXT NOT NULL, body TEXT NOT NULL
        );")?;

    Ok(db)
}

fn initialize(db: &Connection) -> Result<()> {
    db.execute_batch(SCHEMA)?;

    for (table, column, alter) in [
        (
            "questions",
            "dispatch",
            "ALTER TABLE questions ADD COLUMN dispatch TEXT",
        ),
        (
            "consultations",
            "wire_format",
            "ALTER TABLE consultations ADD COLUMN wire_format TEXT NOT NULL DEFAULT 'legacy'",
        ),
    ] {
        let mut statement = db.prepare(&format!("PRAGMA table_info({table})"))?;
        let names = statement
            .query_map([], |row| row.get::<_, String>(1))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        if !names.iter().any(|name| name == column) {
            db.execute_batch(alter)?;
        }
    }

    Ok(())
}

fn mode_valid(mode: &str) -> bool {
    matches!(mode, "質問" | "修正依頼" | "相談")
}

fn now() -> Result<f64> {
    Ok(SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs_f64())
}

pub(crate) fn save_draft(
    db: &mut Connection,
    item: &str,
    body: &str,
    mode: &str,
    worker: Option<&str>,
) -> Result<()> {
    if !mode_valid(mode) {
        bail!("invalid mode");
    }

    let tx = db.transaction()?;
    tx.execute("INSERT INTO drafts VALUES (?, ?, ?) ON CONFLICT(item) DO UPDATE SET body=excluded.body, mode=excluded.mode", params![item, body, mode])?;
    if !body.is_empty()
        && let Some(worker) = worker.filter(|s| !s.is_empty())
    {
        tx.execute(
            "INSERT INTO draft_workers VALUES (?, ?)",
            params![item, worker],
        )?;
    }
    tx.commit()?;

    Ok(())
}

pub(crate) struct Consultation<'a> {
    pub(crate) id: &'a str,
    pub(crate) item: &'a str,
    pub(crate) worker: &'a str,
    pub(crate) head: Option<&'a str>,
    pub(crate) body: &'a str,
    pub(crate) mode: &'a str,
    pub(crate) baseline: Option<&'a str>,
    pub(crate) pr: Option<&'a str>,
    pub(crate) base: Option<&'a str>,
    pub(crate) question: Option<(&'a str, &'a str, &'a str)>,
    pub(crate) hold: bool,
    pub(crate) wire_format: &'a str,
}

pub(crate) fn reserve(
    tx: &rusqlite::Transaction<'_>,
    consultation: &Consultation<'_>,
) -> Result<bool> {
    let Consultation {
        id,
        item,
        worker,
        head,
        body,
        mode,
        baseline,
        pr,
        base,
        question,
        hold,
        wire_format,
    } = *consultation;
    if [id, item, worker, body].iter().any(|s| s.trim().is_empty()) {
        bail!("missing consultation field");
    }
    if !mode_valid(mode) {
        bail!("invalid mode");
    }
    if !matches!(wire_format, "legacy" | "raw") {
        bail!("invalid wire format");
    }

    let old = tx
        .query_row(
            "SELECT item,worker,head,body,mode,pr,base FROM consultations WHERE id=?",
            [id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, Option<String>>(5)?,
                    r.get::<_, Option<String>>(6)?,
                ))
            },
        )
        .optional()?;
    if let Some((oi, ow, oh, ob, om, op, oba)) = old {
        if (
            oi.as_str(),
            ow.as_str(),
            oh.as_deref(),
            ob.as_str(),
            om.as_str(),
            op.as_deref(),
            oba.as_deref(),
        ) != (item, worker, head, body, mode, pr, base)
        {
            bail!("request ID already used");
        }

        return Ok(false);
    }

    tx.execute("INSERT INTO consultations (id,item,worker,head,body,mode,state,turn,answer,created,baseline,pr,decision,base,wire_format) VALUES (?,?,?,?,?,?,'reserved',NULL,NULL,?,?,?,NULL,?,?)",
        params![id,item,worker,head,body,mode,now()?,baseline,pr,base,wire_format])?;
    if let Some((turn, qid, data)) = question {
        let answer = json!({"body":body,"hold":hold,"request":id}).to_string();
        let changed = tx.execute("UPDATE questions SET pending=?, answer=? WHERE item=? AND worker=? AND turn=? AND id=? AND data=? AND state IN ('open','claimed') AND pending IS NULL",
            params![id,answer,item,worker,turn,qid,data])?;
        if changed == 0 {
            bail!("確認事項は送信中か、回答済みです");
        }
    }

    Ok(true)
}

fn finish_delivery(db: &Connection, id: &str) -> Result<()> {
    db.execute(
        "DELETE FROM drafts WHERE EXISTS (
        SELECT 1 FROM consultations AS c LEFT JOIN draft_workers AS w ON w.item=c.item
        WHERE c.id=? AND c.item=drafts.item AND c.body=drafts.body AND c.mode=drafts.mode
        AND (w.worker IS NULL OR w.worker=c.worker))",
        [id],
    )?;

    let answer: Option<Option<String>> = db
        .query_row("SELECT answer FROM questions WHERE pending=?", [id], |r| {
            r.get(0)
        })
        .optional()?;
    if let Some(answer) = answer {
        let value: Value =
            serde_json::from_str(answer.as_deref().context("missing question answer")?)?;
        let state = if value["hold"] == true {
            "open"
        } else {
            "completed"
        };

        db.execute(
            "UPDATE questions SET state=?,pending=NULL,draft='{}' WHERE pending=?",
            params![state, id],
        )?;
    }

    Ok(())
}

pub(crate) fn delivery(
    db: &mut Connection,
    id: &str,
    state: &str,
    turn: Option<&str>,
) -> Result<bool> {
    if !matches!(state, "sent" | "unknown" | "not_sent")
        || (state == "sent" && turn.is_none_or(str::is_empty))
    {
        bail!("invalid delivery outcome");
    }

    let tx = db.transaction()?;
    let count = tx.execute(
        "UPDATE consultations SET state=?,turn=? WHERE id=? AND state='reserved'",
        params![state, turn, id],
    )?;
    if count > 0 && state == "sent" {
        finish_delivery(&tx, id)?;
    }
    if count > 0 && state == "not_sent" {
        tx.execute("UPDATE questions SET pending=NULL WHERE pending=?", [id])?;
    }
    tx.commit()?;

    Ok(count > 0)
}

pub(crate) fn answer(
    db: &Connection,
    id: &str,
    turn: &str,
    text: &str,
    decision: Option<&str>,
) -> Result<bool> {
    if text.trim().is_empty() {
        bail!("empty answer");
    }

    Ok(db.execute("UPDATE consultations SET state='unread',answer=?,decision=? WHERE id=? AND turn=? AND state='sent'", params![text,decision,id,turn])? > 0)
}

pub(crate) fn stopped(db: &Connection, id: &str, turn: &str, reason: &str) -> Result<bool> {
    Ok(db.execute(
        "UPDATE consultations SET state='stopped',answer=? WHERE id=? AND turn=? AND state='sent'",
        params![reason, id, turn],
    )? > 0)
}

pub(crate) fn reconciled(db: &mut Connection, id: &str, turn: &str) -> Result<bool> {
    let tx = db.transaction()?;
    let count = tx.execute(
        "UPDATE consultations SET state='sent',turn=? WHERE id=? AND state='unknown'",
        params![turn, id],
    )?;
    if count > 0 {
        finish_delivery(&tx, id)?;
    }
    tx.commit()?;

    Ok(count > 0)
}

pub(crate) fn answer_uncertain_turn(
    db: &mut Connection,
    id: &str,
    turn: &str,
    text: &str,
    decision: Option<&str>,
) -> Result<bool> {
    if text.trim().is_empty() {
        bail!("empty answer");
    }

    let tx = db.transaction()?;
    let count = tx.execute("UPDATE consultations SET state='unread',answer=?,decision=?,turn=? WHERE id=? AND (turn IS NULL OR turn=?) AND state='unknown'", params![text,decision,turn,id,turn])?;
    if count > 0 {
        finish_delivery(&tx, id)?;
    }
    tx.commit()?;

    Ok(count > 0)
}

pub(crate) fn conflict(db: &mut Connection, id: &str, turn: &str) -> Result<bool> {
    let tx = db.transaction()?;
    let count = tx.execute("UPDATE consultations SET state='unknown',answer=? WHERE id=? AND turn=? AND state IN ('sent','unknown')", params!["依頼番号が一致しないため、元のチャットで回答を確認してください。",id,turn])?;
    if count > 0 {
        tx.execute("INSERT OR IGNORE INTO drafts(item,body,mode) SELECT item,body,mode FROM consultations WHERE id=?", [id])?;
    }
    tx.commit()?;

    Ok(count > 0)
}

pub(crate) fn mark(db: &Connection, id: &str, state: &str) -> Result<bool> {
    let from = match state {
        "read" => ["unread", "unread"],
        "closed" => ["unread", "read"],
        _ => bail!("invalid transition"),
    };

    Ok(db.execute(
        "UPDATE consultations SET state=? WHERE id=? AND state IN (?,?)",
        params![state, id, from[0], from[1]],
    )? > 0)
}

pub(crate) fn save_snapshot(
    tx: &rusqlite::Transaction<'_>,
    item: &str,
    data: &Value,
    checked: &str,
) -> Result<()> {
    let worker = &data["worker"];
    if let (Some(thread), Some(turn)) = (worker["thread"].as_str(), worker["turnId"].as_str())
        && !thread.is_empty()
        && !turn.is_empty()
        && data["workerError"].as_str().unwrap_or_default().is_empty()
        && let Some(questions) = data["questions"].as_array()
    {
        for question in questions {
            let id = question["id"].as_str().context("missing question id")?;
            let mut query = tx.prepare("SELECT data FROM questions WHERE item=? AND worker=? AND id=? AND state IN ('open','claimed')")?;
            let existing = query
                .query_map(params![item, thread, id], |r| r.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            if existing
                .iter()
                .any(|s| serde_json::from_str::<Value>(s).is_ok_and(|v| v == *question))
            {
                continue;
            }

            tx.execute(
                "INSERT OR IGNORE INTO questions(item,worker,turn,id,data) VALUES (?,?,?,?,?)",
                params![item, thread, turn, id, question.to_string()],
            )?;
        }
    }
    tx.execute("INSERT INTO snapshots VALUES (?,?,?,NULL) ON CONFLICT(item) DO UPDATE SET data=excluded.data,checked=excluded.checked,error=NULL",
        params![item,data.to_string(),checked])?;

    Ok(())
}

pub(crate) fn snapshot_error(db: &Connection, item: &str, reason: &str) -> Result<()> {
    db.execute("INSERT INTO snapshots VALUES (?, '{}', '', ?) ON CONFLICT(item) DO UPDATE SET error=excluded.error", params![item,reason])?;

    Ok(())
}

pub(crate) fn setting(db: &Connection, key: &str, value: &Value) -> Result<()> {
    db.execute(
        "INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        params![key, value.to_string()],
    )?;

    Ok(())
}

pub(crate) fn team_reserve(
    tx: &rusqlite::Transaction<'_>,
    id: &str,
    thread: &str,
    targets: &Value,
    body: &str,
) -> Result<(String, bool)> {
    let array = targets.as_array().context("missing team consultation")?;
    if id.is_empty() || thread.is_empty() || array.is_empty() || body.trim().is_empty() {
        bail!("missing team consultation");
    }

    let mut keys = array
        .iter()
        .map(|t| t["key"].as_str().context("missing target key"))
        .collect::<Result<Vec<_>>>()?;
    keys.sort_unstable();
    // Python's json.dumps uses a space after commas for the indexed key.
    let keys = format!(
        "[{}]",
        keys.iter()
            .map(serde_json::to_string)
            .collect::<serde_json::Result<Vec<_>>>()?
            .join(", ")
    );
    let old = tx
        .query_row(
            "SELECT report_thread,target_keys,body FROM team_requests WHERE id=?",
            [id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            },
        )
        .optional()?;
    if let Some((ot, ok, ob)) = old {
        if (ot.as_str(), ok.as_str(), ob.as_str()) != (thread, keys.as_str(), body) {
            bail!("request ID already used");
        }

        return Ok((id.to_owned(), false));
    }

    let existing: Option<String> = tx.query_row("SELECT id FROM team_requests WHERE report_thread=? AND body=? AND target_keys=? AND state='waiting'",
        params![thread,body,keys], |r| r.get(0)).optional()?;
    if let Some(existing) = existing {
        return Ok((existing, false));
    }

    tx.execute(
        "INSERT INTO team_requests VALUES (?,?,?,?,'waiting',NULL,?,?)",
        params![id, thread, targets.to_string(), body, now()?, keys],
    )?;

    Ok((id.to_owned(), true))
}

pub(crate) fn team_reply(db: &Connection, id: &str, thread: &str, answer: &str) -> Result<bool> {
    if answer.trim().is_empty() {
        bail!("empty answer");
    }

    Ok(db.execute("UPDATE team_requests SET state='unread',answer=? WHERE id=? AND report_thread=? AND state='waiting'", params![answer,id,thread])? > 0)
}

pub(crate) fn team_mark(db: &Connection, id: &str, state: &str) -> Result<bool> {
    let from = match state {
        "read" => "unread",
        "closed" => "read",
        _ => bail!("invalid transition"),
    };

    Ok(db.execute(
        "UPDATE team_requests SET state=? WHERE id=? AND state=?",
        params![state, id, from],
    )? > 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migration_preserves_legacy_unknown_delivery() -> Result<()> {
        let db = Connection::open_in_memory()?;
        db.execute_batch(
            "CREATE TABLE consultations (
                id TEXT PRIMARY KEY, item TEXT NOT NULL, worker TEXT NOT NULL,
                head TEXT, body TEXT NOT NULL, mode TEXT NOT NULL, state TEXT NOT NULL,
                turn TEXT, answer TEXT, created REAL NOT NULL, baseline TEXT,
                pr TEXT, decision TEXT, base TEXT
            );
            INSERT INTO consultations VALUES
                ('old','A','worker',NULL,'body','相談','unknown','turn',NULL,0,'turn',NULL,NULL,NULL);",
        )?;
        initialize(&db)?;
        let row = db.query_row(
            "SELECT state,turn,wire_format FROM consultations WHERE id='old'",
            [],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            },
        )?;

        assert_eq!(row, ("unknown".into(), "turn".into(), "legacy".into()));

        Ok(())
    }

    fn database() -> Result<Connection> {
        let db = Connection::open_in_memory()?;
        db.execute_batch(SCHEMA)?;

        Ok(db)
    }

    fn reserve_test(db: &mut Connection, id: &str, item: &str, worker: &str) -> Result<bool> {
        let tx = db.transaction()?;
        let created = reserve(
            &tx,
            &Consultation {
                id,
                item,
                worker,
                head: None,
                body: "question",
                mode: "質問",
                baseline: None,
                pr: None,
                base: None,
                question: None,
                hold: false,
                wire_format: "legacy",
            },
        )?;

        tx.commit()?;

        Ok(created)
    }

    #[test]
    fn restart_and_unrelated_answers() -> Result<()> {
        let mut db = database()?;

        save_draft(&mut db, "A", "question", "質問", None)?;

        assert!(reserve_test(&mut db, "1", "A", "worker A")?);
        assert!(reserve_test(&mut db, "2", "B", "worker B")?);
        assert!(delivery(&mut db, "1", "sent", Some("turn A"))?);
        assert!(delivery(&mut db, "2", "sent", Some("turn B"))?);
        assert!(!reserve_test(&mut db, "1", "A", "worker A")?);
        assert!(reserve_test(&mut db, "3", "C", "worker A").is_err());
        assert!(!answer(&db, "1", "turn B", "wrong", None)?);
        assert!(answer(&db, "2", "turn B", "answer B", None)?);
        assert!(answer(&db, "1", "turn A", "answer A", None)?);
        assert!(!answer(&db, "1", "turn A", "duplicate", None)?);
        assert!(mark(&db, "1", "closed")?);
        assert!(!mark(&db, "1", "read")?);
        assert!(mark(&db, "2", "read")?);
        assert!(mark(&db, "2", "closed")?);

        Ok(())
    }

    #[test]
    fn unknown_blocks_resend_and_preserves_draft() -> Result<()> {
        let mut db = database()?;

        save_draft(&mut db, "A", "question", "質問", None)?;
        reserve_test(&mut db, "1", "A", "worker")?;
        delivery(&mut db, "1", "unknown", None)?;

        assert!(reserve_test(&mut db, "2", "A", "worker").is_err());

        let body: String = db.query_row("SELECT body FROM drafts", [], |r| r.get(0))?;

        assert_eq!(body, "question");

        Ok(())
    }

    #[test]
    fn delivery_preserves_other_recipient_drafts() -> Result<()> {
        for route in ["sent", "reconciled", "answer"] {
            for recipient in [None, Some("first"), Some("second")] {
                let mut db = database()?;

                reserve_test(&mut db, "1", "A", "first")?;
                save_draft(&mut db, "A", "question", "質問", recipient)?;
                if route == "sent" {
                    delivery(&mut db, "1", "sent", Some("turn"))?;
                } else {
                    delivery(&mut db, "1", "unknown", None)?;
                    if route == "reconciled" {
                        reconciled(&mut db, "1", "turn")?;
                    } else {
                        answer_uncertain_turn(&mut db, "1", "turn", "reply", None)?;
                    }
                }
                let remains: bool =
                    db.query_row("SELECT EXISTS(SELECT 1 FROM drafts)", [], |r| r.get(0))?;

                assert_eq!(remains, recipient == Some("second"));
            }
        }

        Ok(())
    }
}
