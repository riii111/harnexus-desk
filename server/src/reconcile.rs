use anyhow::Result;
use rusqlite::{TransactionBehavior, params};
use serde_json::Value;
use std::collections::HashSet;
use std::path::Path;

use crate::{App, actions::reconciliation_target, delivery, rows};

fn quote(path: &Path) -> String {
    format!("'{}'", path.to_string_lossy().replace('\'', "'\\''"))
}

impl App {
    fn desk_command(&self) -> String {
        format!(
            "harnexus-desk-morning-report --desk {} --report {}",
            quote(&self.desk),
            quote(&self.report_path)
        )
    }

    pub(super) fn reconcile(&self, items: &[Value], notify: bool) -> Result<()> {
        let request = uuid::Uuid::new_v4().to_string();
        let mut db = self.db()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;

        for item in items {
            let Some(key) = item["key"].as_str() else {
                continue;
            };
            let snapshot = rows(&tx, "SELECT data,error FROM snapshots WHERE item=?", [key])?;
            let target = snapshot
                .first()
                .and_then(|row| reconciliation_target(item, row));
            let (worker, turn) = target
                .as_ref()
                .map_or(("", ""), |(worker, turn)| (worker.as_str(), turn.as_str()));

            tx.execute(
                "UPDATE reconciliation SET reason=NULL, state=CASE WHEN state IN ('delivery_unknown','reserved','superseded_unknown') THEN 'superseded_unknown' ELSE 'resolved' END WHERE item=? AND (worker != ? OR turn != ? OR ? = 0)",
                params![key, worker, turn, i32::from(target.is_some())],
            )?;
            if target.is_some() {
                tx.execute(
                    "INSERT INTO reconciliation VALUES (?, ?, ?, 'pending', NULL, ?) ON CONFLICT(item,worker,turn) DO UPDATE SET state=CASE WHEN state='resolved' THEN 'pending' WHEN state='superseded_unknown' THEN 'delivery_unknown' ELSE state END",
                    params![key, worker, turn, request],
                )?;
            }
        }

        if !notify {
            tx.commit()?;

            return Ok(());
        }

        tx.execute(
            "UPDATE reconciliation SET state='reserved', request=? WHERE state='pending'",
            [&request],
        )?;
        let pending = rows(
            &tx,
            "SELECT item FROM reconciliation WHERE request=? ORDER BY item",
            [&request],
        )?;

        tx.commit()?;
        if pending.is_empty() {
            return Ok(());
        }

        let keys = pending
            .iter()
            .filter_map(|row| row["item"].as_str())
            .collect::<Vec<_>>()
            .join(", ");
        let prompt = format!(
            "朝報の自動照合で保留になった案件を統括役として引き取ってください。対象: {keys}\n担当の最新報告、対象コミット、検証結果と依頼範囲を照合し、朝報画面の手順に従って reconcile-claim で引き取りを記録し、assess か reconcile-stop で結果を保存してください。本人の判断が必要なときだけ具体的な問いを保存し、GitHubへの投稿やマージはしないでください。\n対象と状態: {} reconcile-list",
            self.desk_command()
        );
        let (outcome, _) = delivery::send(&self.thread, &prompt);
        let (state, reason) = if outcome == "sent" {
            ("sent", None)
        } else {
            (
                "delivery_unknown",
                Some("統括役への送達を確認できないため、送達を確認してから照合を再開する"),
            )
        };

        db.execute(
            "UPDATE reconciliation SET state=?, reason=? WHERE request=? AND state='reserved'",
            params![state, reason, request],
        )?;

        Ok(())
    }

    pub(super) fn dispatch_questions(&self) -> Result<()> {
        let valid_items: HashSet<String> = self.report()?["items"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|item| item["key"].as_str().map(str::to_owned))
            .collect();
        let mut db = self.db()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let candidates = rows(
            &tx,
            "SELECT q.item,q.worker,q.turn,q.id,q.data,s.data AS snapshot,s.error FROM questions q JOIN snapshots s ON s.item=q.item WHERE q.state='open' AND q.dispatch IS NULL",
            [],
        )?;

        let mut reserved = Vec::new();
        for row in candidates {
            if !eligible_question(&row, &valid_items) {
                continue;
            }

            tx.execute(
                "UPDATE questions SET dispatch='reserved' WHERE item=? AND worker=? AND turn=? AND id=? AND dispatch IS NULL",
                params![row["item"].as_str(), row["worker"].as_str(), row["turn"].as_str(), row["id"].as_str()],
            )?;
            reserved.push(row);
        }
        tx.commit()?;
        if reserved.is_empty() {
            return Ok(());
        }

        let prompt = format!(
            "朝報の確認事項を統括役として振り分けてください。本人の許可や操作が不要な相談は引き取り、担当に回答してください。本人が必要な場合は問いを差し戻してください。\n{} question-list\n各操作は朝報の手順に従ってください。GitHubへの投稿やマージの許可は推測しないでください。",
            self.desk_command()
        );
        let (outcome, _) = delivery::send(&self.thread, &prompt);
        let dispatch = match outcome.as_str() {
            "sent" => Some("sent"),
            "unknown" => Some("unknown"),
            _ => None,
        };
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;

        for row in reserved {
            tx.execute(
                "UPDATE questions SET dispatch=? WHERE item=? AND worker=? AND turn=? AND id=? AND dispatch='reserved'",
                params![dispatch, row["item"].as_str(), row["worker"].as_str(), row["turn"].as_str(), row["id"].as_str()],
            )?;
        }
        tx.commit()?;

        Ok(())
    }
}

fn eligible_question(row: &Value, valid_items: &HashSet<String>) -> bool {
    let Some(key) = row["item"].as_str() else {
        return false;
    };
    let Some(worker) = row["worker"].as_str() else {
        return false;
    };
    let Some(snapshot) = row["snapshot"]
        .as_str()
        .and_then(|s| serde_json::from_str::<Value>(s).ok())
    else {
        return false;
    };
    let Some(question) = row["data"]
        .as_str()
        .and_then(|s| serde_json::from_str::<Value>(s).ok())
    else {
        return false;
    };
    valid_items.contains(key)
        && row["error"].is_null()
        && snapshot["workerError"].is_null()
        && snapshot["worker"]["thread"] == worker
        && question["recipient"] != "person"
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reconciliation_preserves_uncertain_delivery_and_reopens_resolved_targets() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let report = dir.path().join("report.json");

        std::fs::write(&report, "{}")?;
        let app = App::new(dir.path(), &report, "thread", false)?;
        let db = app.db()?;
        let item = json!({"key":"item"});
        let snapshot = json!({"worker":{"thread":"worker","turnId":"turn"},"completion":"unknown"});

        db.execute(
            "INSERT INTO snapshots(item,data,checked) VALUES (?,?,?)",
            rusqlite::params!["item", snapshot.to_string(), "now"],
        )?;
        app.reconcile(std::slice::from_ref(&item), false)?;
        let state = || -> Result<String> {
            Ok(db.query_row(
                "SELECT state FROM reconciliation WHERE item='item'",
                [],
                |r| r.get(0),
            )?)
        };

        assert_eq!(state()?, "pending");

        db.execute("UPDATE reconciliation SET state='reserved'", [])?;
        db.execute("UPDATE snapshots SET data='{}'", [])?;
        app.reconcile(std::slice::from_ref(&item), false)?;

        assert_eq!(state()?, "superseded_unknown");

        db.execute("UPDATE snapshots SET data=?", [snapshot.to_string()])?;
        app.reconcile(std::slice::from_ref(&item), false)?;

        assert_eq!(state()?, "delivery_unknown");

        db.execute("UPDATE reconciliation SET state='resolved'", [])?;
        app.reconcile(&[item], false)?;

        assert_eq!(state()?, "pending");

        Ok(())
    }

    #[test]
    fn shell_quotes_paths() {
        assert_eq!(quote(Path::new("/tmp/a'b c")), "'/tmp/a'\\''b c'");
    }

    #[test]
    fn dispatch_requires_current_worker_and_non_person_recipient() {
        let items = HashSet::from(["item".to_owned()]);
        let mut row = json!({"item":"item","worker":"worker","data":"{}",
            "snapshot":"{\"worker\":{\"thread\":\"worker\"}}","error":null});

        assert!(eligible_question(&row, &items));

        row["data"] = json!("{\"recipient\":\"person\"}");

        assert!(!eligible_question(&row, &items));

        row["data"] = json!("{}");
        row["worker"] = json!("other");

        assert!(!eligible_question(&row, &items));

        row["worker"] = json!("worker");
        row["error"] = json!("unavailable");

        assert!(!eligible_question(&row, &items));
    }
}
