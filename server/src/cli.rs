use std::fs::{self, OpenOptions, TryLockError};
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use anyhow::{Context, Result, bail};
use clap::{Parser, Subcommand};
use rusqlite::Connection;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{App, actions, database, observe, prstate, report_at, report_thread, rows, store};

const LIMIT: u64 = 32768;

#[derive(Parser)]
struct Args {
    #[arg(long, default_value_os_t = default_desk())]
    desk: PathBuf,
    #[arg(long)]
    report: PathBuf,
    #[command(subcommand)]
    operation: Operation,
}

fn default_desk() -> PathBuf {
    std::env::var_os("HOME").map_or_else(
        || PathBuf::from("agent-desk"),
        |home| PathBuf::from(home).join("agent-desk"),
    )
}

#[derive(Subcommand)]
enum Operation {
    Serve,
    Start,
    TeamRead {
        id: Option<String>,
    },
    TeamReply {
        id: String,
    },
    WorkerInfo {
        key: String,
    },
    Assess {
        key: String,
        worker: String,
        turn: String,
    },
    ReconcileList,
    ReconcileStop {
        key: String,
        worker: String,
        turn: String,
        reason: String,
    },
    ReconcileClaim {
        key: String,
        worker: String,
        turn: String,
    },
    QuestionList,
    ConsultationList,
    ConsultationResolve {
        id: String,
    },
    QuestionResolve {
        key: String,
        worker: String,
        turn: String,
        id: String,
    },
    QuestionClaim {
        key: String,
        worker: String,
        turn: String,
        id: String,
    },
    QuestionReply {
        key: String,
        worker: String,
        turn: String,
        id: String,
    },
    QuestionEscalate {
        key: String,
        worker: String,
        turn: String,
        id: String,
    },
}

fn input() -> Result<String> {
    let mut text = String::new();

    std::io::stdin().take(LIMIT + 1).read_to_string(&mut text)?;
    if text.len() as u64 > LIMIT {
        bail!("入力が長すぎます");
    }

    Ok(text)
}

fn one(db: &Connection, sql: &str, params: impl rusqlite::Params) -> Result<Option<Value>> {
    Ok(rows(db, sql, params)?.into_iter().next())
}

fn print_json(value: &Value) -> Result<()> {
    writeln!(std::io::stdout(), "{value}")?;

    Ok(())
}

fn string(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

fn item<'a>(report: &'a Value, key: &str) -> Result<&'a Value> {
    report["items"]
        .as_array()
        .and_then(|items| items.iter().find(|item| item["key"] == key))
        .context("報告対象ではありません")
}

fn serve_local(desk: &Path, report_path: &Path, thread: &str) -> Result<()> {
    let path = database(desk, thread);
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .open(path.with_extension("lock"))?;
    let metadata = path.with_extension("json");
    match lock.try_lock() {
        Ok(()) => (),
        Err(TryLockError::WouldBlock) => {
            let previous: Value = serde_json::from_slice(&fs::read(metadata)?)?;
            if previous["report"] != report_path.canonicalize()?.to_string_lossy().as_ref() {
                bail!("同じスレッドで別の報告が開いています");
            }

            writeln!(std::io::stdout(), "{}", string(&previous["url"]))?;

            return Ok(());
        }
        Err(TryLockError::Error(error)) => return Err(error.into()),
    }

    let app = App::new(desk, report_path, thread, true)?;
    let result = crate::serve(app, &metadata);

    drop(lock);

    result
}

fn start_server(desk: &Path, report_path: &Path) -> Result<()> {
    let mut command = Command::new(std::env::current_exe()?);

    command
        .arg("morning")
        .arg("--desk")
        .arg(desk)
        .arg("--report")
        .arg(report_path)
        .arg("serve")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

    // Detach the server so it survives the invoking command.
    unsafe {
        command.pre_exec(|| {
            if libc::setsid() == -1 {
                return Err(std::io::Error::last_os_error());
            }

            Ok(())
        });
    }

    let mut child = command.spawn()?;
    let mut line = String::new();

    BufReader::new(child.stdout.take().context("標準出力を取得できません")?)
        .read_line(&mut line)?;

    if !line.starts_with("http://127.0.0.1:") {
        bail!("画面を開始できません");
    }

    writeln!(std::io::stdout(), "{}", line.trim())?;

    Ok(())
}

pub(crate) fn morning(args: &[String]) -> Result<()> {
    let args = Args::parse_from(std::iter::once("morning").chain(args.iter().map(String::as_str)));
    let report = report_at(&args.report)?;
    let thread = report_thread(&report)?;

    let path = database(&args.desk, &thread);
    if let Some(parent) = path.parent() {
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(parent)?;
    }

    match args.operation {
        Operation::Serve => serve_local(&args.desk, &args.report, &thread)?,
        Operation::Start => start_server(&args.desk, &args.report)?,
        Operation::QuestionList => {
            list_questions(&path)?;
        }
        Operation::ConsultationList => {
            let db = store::connect(&path)?;
            let list = rows(
                &db,
                "SELECT c.id,c.item,c.worker,c.turn,c.state,c.decision FROM consultations c LEFT JOIN consultation_resolutions r ON c.id=r.id WHERE c.decision IS NOT NULL AND c.state IN ('unread','read') AND r.id IS NULL ORDER BY c.created",
                [],
            )?;

            print_json(&json!(list))?;
        }
        Operation::ConsultationResolve { id } => {
            resolve_consultation(&path, &id)?;
        }
        Operation::QuestionResolve {
            key,
            worker,
            turn,
            id,
        } => {
            item(&report, &key)?;
            resolve_question(&path, &key, &worker, &turn, &id)?;
        }
        Operation::WorkerInfo { key } => {
            item(&report, &key)?;
            let (entry, path) = observe::ledger(&args.desk, &key)?;
            let target = observe::owner(&args.desk, &key, &entry, &path)?;
            if string(&target["thread"]).is_empty() {
                bail!("担当を照合できません");
            }

            print_json(&target)?;
        }
        Operation::TeamRead { id } => {
            let db = store::connect(&path)?;
            let id = if let Some(id) = id {
                actions::request_id(&json!(id))?.to_owned()
            } else {
                let list = rows(
                    &db,
                    "SELECT id FROM team_requests WHERE report_thread=? AND state='waiting' ORDER BY created",
                    [&thread],
                )?;
                if list.len() != 1 {
                    bail!(
                        "未処理の相談が1件ではありません。依頼番号を指定してください: {}",
                        list.iter()
                            .map(|r| string(&r["id"]))
                            .collect::<Vec<_>>()
                            .join(", ")
                    );
                }

                string(&list[0]["id"]).to_owned()
            };
            let mut row = one(
                &db,
                "SELECT id,targets,body,state FROM team_requests WHERE id=? AND report_thread=?",
                [&id, &thread],
            )?
            .filter(|row| row["state"] == "waiting")
            .context("相談が見つからないか、回答済みです")?;
            row["targets"] = serde_json::from_str(string(&row["targets"]))?;
            print_json(&row)?;
        }
        Operation::TeamReply { id } => {
            let id_value = json!(id);
            let id = actions::request_id(&id_value)?;
            let answer = input()?;
            let db = store::connect(&path)?;
            if !store::team_reply(&db, id, &thread, &answer)? {
                bail!("相談に回答を保存できません");
            }
        }
        Operation::Assess { key, worker, turn } => {
            assess(&args.desk, &report, &path, &key, &worker, &turn)?;
        }
        operation @ (Operation::QuestionClaim { .. }
        | Operation::QuestionReply { .. }
        | Operation::QuestionEscalate { .. }) => {
            handle_question(operation, &args.desk, &args.report, &report, &thread, &path)?;
        }
        operation => reconcile(operation, &report, &path)?,
    }

    Ok(())
}

fn list_questions(path: &Path) -> Result<()> {
    let db = store::connect(path)?;
    let mut list = rows(
        &db,
        "SELECT * FROM questions WHERE state IN ('open','claimed') ORDER BY rowid",
        [],
    )?;
    for row in &mut list {
        row["data"] = serde_json::from_str(string(&row["data"]))?;
        row.as_object_mut()
            .context("確認事項が不正です")?
            .remove("draft");
    }
    print_json(&json!(list))
}

fn resolution_evidence() -> Result<String> {
    let evidence = input()?;
    let evidence = evidence.trim();
    if evidence.is_empty() || evidence.chars().count() > 4000 {
        bail!("解決の根拠を入力してください");
    }

    Ok(evidence.to_owned())
}

fn resolve_consultation(path: &Path, id: &str) -> Result<()> {
    let evidence = resolution_evidence()?;
    let db = store::connect(path)?;
    let changed = db.execute(
        "INSERT INTO consultation_resolutions(id,evidence) SELECT id,? FROM consultations WHERE id=? AND decision IS NOT NULL AND state IN ('unread','read') ON CONFLICT(id) DO NOTHING",
        [evidence.as_str(), id],
    )?;
    if changed == 0 {
        bail!("未解決の相談を確認できません");
    }

    print_json(&json!({"state":"resolved"}))
}

fn resolve_question(path: &Path, key: &str, worker: &str, turn: &str, id: &str) -> Result<()> {
    let evidence = resolution_evidence()?;
    let db = store::connect(path)?;
    let answer = json!({"body":evidence,"hold":false,"source":"external"}).to_string();
    let changed = db.execute(
        "UPDATE questions SET state='completed',answer=?,draft='{}' WHERE item=? AND worker=? AND turn=? AND id=? AND state IN ('open','claimed') AND pending IS NULL",
        rusqlite::params![answer, key, worker, turn, id],
    )?;
    if changed == 0 {
        bail!("未解決の確認事項を照合できません");
    }

    print_json(&json!({"state":"completed"}))
}

fn handle_question(
    operation: Operation,
    desk: &Path,
    report_path: &Path,
    report: &Value,
    thread: &str,
    path: &Path,
) -> Result<()> {
    let claim = matches!(&operation, Operation::QuestionClaim { .. });
    let escalate = matches!(&operation, Operation::QuestionEscalate { .. });
    match operation {
        Operation::QuestionClaim {
            key,
            worker,
            turn,
            id,
        }
        | Operation::QuestionReply {
            key,
            worker,
            turn,
            id,
        }
        | Operation::QuestionEscalate {
            key,
            worker,
            turn,
            id,
        } => {
            item(report, &key)?;
            let mut db = store::connect(path)?;
            let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let row = one(
                &tx,
                "SELECT * FROM questions WHERE item=? AND worker=? AND turn=? AND id=?",
                [&key, &worker, &turn, &id],
            )?
            .context("確認事項または担当を確認できません")?;
            let snapshot = one(&tx, "SELECT data,error FROM snapshots WHERE item=?", [&key])?
                .filter(|s| s["error"].is_null())
                .context("確認事項または担当を確認できません")?;
            let current: Value = serde_json::from_str(string(&snapshot["data"]))?;
            if !current["workerError"].is_null() || current["worker"]["thread"] != worker {
                bail!("担当が変わりました");
            }

            let question: Value = serde_json::from_str(string(&row["data"]))?;
            if question["recipient"] == "person" {
                bail!("本人宛ての確認事項です");
            }

            if claim {
                let changed = tx.execute("UPDATE questions SET state='claimed' WHERE item=? AND worker=? AND turn=? AND id=? AND state='open' AND pending IS NULL", [&key, &worker, &turn, &id])?;
                if changed == 0 {
                    bail!("確認事項を引き取れません");
                }

                tx.commit()?;
                print_json(&json!({"state":"claimed"}))?;
            } else if escalate {
                let mut proposed: Value = serde_json::from_str(&input()?)?;
                let object = proposed.as_object_mut().context("差戻しが不正です")?;
                object.insert("id".into(), json!(id));
                object.insert("recipient".into(), json!("person"));
                if !observe::valid_questions(&json!([proposed])) {
                    bail!("差戻しが不正です");
                }

                let changed = tx.execute("UPDATE questions SET state='open', data=?, dispatch=NULL, draft='{}' WHERE item=? AND worker=? AND turn=? AND id=? AND state='claimed' AND pending IS NULL", rusqlite::params![proposed.to_string(), key, worker, turn, id])?;
                if changed == 0 {
                    bail!("引き取り済みの確認事項ではありません");
                }

                tx.commit()?;
                print_json(&json!({"state":"open"}))?;
            } else {
                if row["state"] != "claimed" || !row["pending"].is_null() {
                    bail!("引き取り済みの確認事項ではありません");
                }

                let body = input()?;
                let body = body.trim();
                if body.is_empty() || body.chars().count() > 16000 {
                    bail!("回答が不正です");
                }

                let pr = &current["pr"];
                let displayed =
                    json!({"worker":worker,"pr":pr["url"],"base":pr["base"],"head":pr["head"]});
                let data = json!({
                    "item":key, "id":Uuid::new_v4().to_string(), "mode":"相談",
                    "displayed":displayed,
                    "body":format!("統括役から手順相談への回答\n対象の問い: {}\n回答: {}\n本人の許可ではありません。", string(&question["text"]), body)
                });
                let raw = string(&row["data"]).to_owned();

                drop(tx);
                drop(db);
                let app = App::new(desk, report_path, thread, false)?;
                let result = app.send(&data, Some((&turn, &id, &raw)), false, true)?;
                let db = app.db()?;
                let sent = one(
                    &db,
                    "SELECT state FROM consultations WHERE id=?",
                    [string(&result["id"])],
                )?
                .context("相談を確認できません")?;

                print_json(&json!({"id":result["id"],"state":sent["state"]}))?;
            }
        }
        _ => bail!("操作が不正です"),
    }

    Ok(())
}

fn assessment_fields(previous: &Value) -> Value {
    let mut assessed = json!({});
    for field in [
        "completion",
        "completionReason",
        "draftPhase",
        "question",
        "questionKind",
        "questions",
        "evidence",
        "testEvidence",
    ] {
        if let Some(value) = previous.get(field) {
            assessed[field] = value.clone();
        }
    }

    assessed
}

fn assess(
    desk: &Path,
    report: &Value,
    path: &Path,
    key: &str,
    worker: &str,
    turn: &str,
) -> Result<()> {
    item(report, key)?;
    let (entry, ledger_path) = observe::ledger(desk, key)?;
    let mut target = observe::owner(desk, key, &entry, &ledger_path)?;
    if target["thread"] != worker
        || target["turnId"] != turn
        || target["turn"] != "completed"
        || matches!(string(&target["status"]), "active" | "inProgress")
    {
        bail!("担当または対象ターンが一致しません");
    }

    let source = input()?;
    let record = observe::result_record(&format!("朝報結果: {}", source.trim()))
        .context("判定の形式が不正です")?;
    let mut db = store::connect(path)?;
    let read_snapshot =
        |db: &Connection| one(db, "SELECT data,error FROM snapshots WHERE item=?", [key]);
    let snapshot = read_snapshot(&db)?;
    let mut previous: Value = snapshot.as_ref().map_or_else(
        || Ok(json!({})),
        |row| serde_json::from_str(string(&row["data"])),
    )?;
    let read_assessment = |db: &Connection| {
        one(
            db,
            "SELECT data FROM assessments WHERE item=? AND worker=? AND turn=?",
            [key, worker, turn],
        )
    };
    let old = read_assessment(&db)?;
    let mut merged = observe::result_record(string(&target["report"])).unwrap_or_else(|| json!({}));
    if let Some(old) = &old {
        let old: Value = serde_json::from_str(string(&old["data"]))?;

        merge(&mut merged, &old)?;
    }
    if record.get("commit").is_some() && record["commit"] != merged["commit"] {
        merged["tests"] = Value::Null;
    }
    if record.get("outcome").is_some() && merged.get("waitFor").is_some() {
        merged["waitFor"] = Value::Null;
    }
    merge(&mut merged, &record)?;
    if observe::result_record(&format!("朝報結果: {merged}")).is_none() {
        bail!("判定の形式が不正です");
    }

    target["completionTarget"] = json!(observe::completion_scope(&entry, &target, Some(&merged)));
    let mut assessed = observe::assess(&entry, key, &target, &merged, Some(&previous))
        .context("到達の根拠を照合できません")?;
    if merged["outcome"] == "completed"
        && entry["pr"].is_null()
        && assessed["completion"] != "verified"
    {
        bail!("到達の根拠を照合できません");
    }

    let matching = snapshot.is_some()
        && previous["worker"]["thread"] == worker
        && previous["worker"]["turnId"] == turn;
    let has_pr = !string(&entry["pr"]).is_empty();
    if matching && has_pr {
        let assessment = json!({"worker":worker,"turn":turn,"data":merged.to_string()});
        previous = prstate::observe(desk, item(report, key)?, &previous, &[assessment])?;
        if !previous["workerError"].is_null()
            || previous["worker"]["thread"] != worker
            || previous["worker"]["turnId"] != turn
            || previous["worker"]["turn"] != "completed"
            || matches!(
                string(&previous["worker"]["status"]),
                "active" | "inProgress"
            )
            || previous["prUrl"] != entry["pr"]
        {
            bail!("担当または対象PRを再確認してください");
        }

        assessed = assessment_fields(&previous);
    } else if matching {
        merge(&mut previous, &assessed)?;
    }
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    if read_snapshot(&tx)? != snapshot || read_assessment(&tx)? != old {
        bail!("照合中に朝報が更新されました。再実行してください");
    }

    tx.execute("INSERT INTO assessments VALUES (?, ?, ?, ?) ON CONFLICT(item,worker,turn) DO UPDATE SET data=excluded.data", rusqlite::params![key, worker, turn, merged.to_string()])?;
    if matching {
        let row = json!({"data":previous.to_string(),"error":snapshot.as_ref().and_then(|s|s.get("error"))});
        if actions::reconciliation_target(item(report, key)?, &row).is_none() {
            tx.execute("UPDATE reconciliation SET state='resolved', reason=NULL WHERE item=? AND worker=? AND turn=?", [key, worker, turn])?;
        }
        if has_pr {
            store::save_snapshot(&tx, key, &previous, string(&previous["checked"]))?;
        } else {
            tx.execute(
                "UPDATE snapshots SET data=? WHERE item=?",
                rusqlite::params![previous.to_string(), key],
            )?;
        }
    }
    tx.commit()?;
    print_json(&assessed)?;

    Ok(())
}

fn reconcile(operation: Operation, report: &Value, path: &Path) -> Result<()> {
    match operation {
        Operation::ReconcileList => {
            let db = store::connect(path)?;
            if let Some(row) = one(&db, "SELECT value FROM settings WHERE key='refreshing'", [])?
                && serde_json::from_str::<Value>(string(&row["value"]))? == true
            {
                bail!("一覧を取得中です。取得後に再実行してください");
            }

            let list = rows(
                &db,
                "SELECT r.item,r.worker,r.turn,r.state,r.reason,s.data,s.error FROM reconciliation r JOIN snapshots s ON s.item=r.item WHERE r.state NOT IN ('resolved','superseded_unknown') ORDER BY r.rowid",
                [],
            )?;
            let mut result = Vec::new();
            for row in list {
                let Ok(target) = item(report, string(&row["item"])) else {
                    continue;
                };
                if actions::reconciliation_target(target, &row)
                    .is_some_and(|(worker, turn)| row["worker"] == worker && row["turn"] == turn)
                {
                    result.push(json!({"item":row["item"],"worker":row["worker"],"turn":row["turn"],"state":row["state"],"reason":row["reason"]}));
                }
            }
            print_json(&json!(result))?;
        }
        Operation::ReconcileClaim { key, worker, turn } => {
            item(report, &key)?;
            let db = store::connect(path)?;
            let row = one(&db, "SELECT data,error FROM snapshots WHERE item=?", [&key])?
                .context("照合対象が更新されました")?;
            let target = item(report, &key)?;
            if actions::reconciliation_target(target, &row) != Some((worker.clone(), turn.clone()))
            {
                bail!("照合対象が更新されました");
            }

            let changed = db.execute("UPDATE reconciliation SET state='claimed', reason=NULL WHERE item=? AND worker=? AND turn=? AND state IN ('pending','sent','delivery_unknown','stopped')", [&key, &worker, &turn])?;
            if changed == 0 {
                bail!("照合対象が一致しません");
            }

            print_json(&json!({"state":"claimed"}))?;
        }
        Operation::ReconcileStop {
            key,
            worker,
            turn,
            reason,
        } => {
            if item(report, &key).is_err()
                || reason.trim().is_empty()
                || reason.chars().count() > 1000
            {
                bail!("停止理由が不正です");
            }

            let db = store::connect(path)?;
            let changed = db.execute("UPDATE reconciliation SET state='stopped', reason=? WHERE item=? AND worker=? AND turn=? AND state IN ('sent','delivery_unknown','claimed')", [&reason, &key, &worker, &turn])?;
            if changed == 0 {
                bail!("照合対象が一致しません");
            }

            print_json(&json!({"state":"stopped","reason":reason}))?;
        }
        _ => bail!("操作が不正です"),
    }

    Ok(())
}

fn merge(target: &mut Value, source: &Value) -> Result<()> {
    let target = target.as_object_mut().context("判定の形式が不正です")?;
    let source = source.as_object().context("判定の形式が不正です")?;

    target.extend(source.clone());

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_ids_must_be_canonical() {
        let id = "550e8400-e29b-41d4-a716-446655440000";

        assert!(actions::request_id(&json!(id)).is_ok());
        assert!(actions::request_id(&json!(id.to_uppercase())).is_err());
        assert!(actions::request_id(&json!("not-a-uuid")).is_err());
    }

    #[test]
    fn reconciliation_uses_the_observed_turn_and_preserves_active_workers() {
        let mut row = json!({
            "data": json!({"worker":{"thread":"worker","turnId":"turn","turn":"completed"}}).to_string(),
            "error":null, "item_worker":null, "item_turn":null
        });

        assert_eq!(
            actions::reconciliation_target(&json!({}), &row),
            Some(("worker".into(), "turn".into()))
        );

        row["data"] = json!({"worker":{"thread":"worker","turnId":"turn","status":"active"}})
            .to_string()
            .into();

        assert!(actions::reconciliation_target(&json!({}), &row).is_none());

        row["error"] = json!("取得失敗");

        assert_eq!(
            actions::reconciliation_target(&json!({}), &row),
            Some(("worker".into(), "turn".into()))
        );
    }

    #[test]
    fn known_questions_allow_completed_work_to_finish() {
        let row = json!({
            "data": json!({"worker":{"thread":"worker","turnId":"turn","turn":"completed"},"question":null,"completion":"verified"}).to_string(),
            "error":null, "item_worker":null, "item_turn":null
        });

        assert!(actions::reconciliation_target(&json!({}), &row).is_none());
    }
}
