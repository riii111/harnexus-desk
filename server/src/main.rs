mod actions;
mod cli;
mod common;
mod common_response;
mod common_store;
mod delivery;
mod http;
mod observe;
mod prstate;
mod reconcile;
mod refresh;
mod reservation_connection;
mod reservation_preview;
mod store;

use anyhow::{Context, Result, bail, ensure};
use http::serve;
use rusqlite::{Connection, Params, types::ValueRef};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::env;
use std::fs::{self, DirBuilder};
use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use tokio::io::AsyncWriteExt;
use tokio::runtime::Runtime;

fn main() -> Result<()> {
    let args = env::args().skip(1).collect::<Vec<_>>();
    match args.split_first() {
        Some((mode, args)) if mode == "morning" => cli::morning(args),
        Some((mode, args)) if mode == "report" => common::run(args),
        Some((mode, [path])) if mode == "picker" => http::picker(Path::new(path)),
        Some((mode, [path])) if mode == "reservation-preview" => {
            reservation_preview::serve(Path::new(path))
        }
        Some((mode, [path, root])) if mode == "reservation-connect" => {
            reservation_connection::serve(Path::new(path), Path::new(root))
        }
        Some((mode, [path, root])) if mode == "reservation-list" => {
            reservation_connection::list(Path::new(path), Path::new(root))
        }
        _ => bail!("usage: harnexus-desk morning --help | report --help | picker PLAN"),
    }
}

static RUNTIME: LazyLock<Runtime> = LazyLock::new(|| Runtime::new().expect("Tokio runtime"));

fn command(program: &str, args: &[&str], stdin: Option<&str>, timeout_secs: u64) -> Result<String> {
    RUNTIME.block_on(async {
        tokio::time::timeout(Duration::from_secs(timeout_secs), async {
            let mut child = tokio::process::Command::new(program)
                .args(args)
                .kill_on_drop(true)
                .stdin(if stdin.is_some() {
                    Stdio::piped()
                } else {
                    Stdio::null()
                })
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()?;

            if let Some(input) = stdin {
                child
                    .stdin
                    .take()
                    .context("stdin")?
                    .write_all(input.as_bytes())
                    .await?;
            }

            let output = child.wait_with_output().await?;
            ensure!(output.status.success(), "{program} failed");
            Ok(String::from_utf8(output.stdout)?)
        })
        .await?
    })
}

fn report_at(path: &Path) -> Result<Value> {
    let report = serde_json::from_slice(&fs::read(path)?)?;
    observe::validate_report(&report)?;
    Ok(report)
}

fn report_thread(report: &Value) -> Result<String> {
    let thread = report["reportThread"].as_str().unwrap_or_default();
    ensure!(
        (1..=128).contains(&thread.len())
            && thread
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
            && env::var("CODEX_THREAD_ID").as_deref() == Ok(thread),
        "この報告スレッドと一致しません"
    );
    Ok(thread.to_owned())
}

fn database(desk: &Path, thread: &str) -> PathBuf {
    desk.join("runs/morning").join(format!("{thread}.sqlite3"))
}

fn rows(db: &Connection, sql: &str, params: impl Params) -> Result<Vec<Value>> {
    let mut stmt = db.prepare(sql)?;
    let mut cursor = stmt.query(params)?;
    let mut values = Vec::new();
    while let Some(row) = cursor.next()? {
        let mut data = json!({});
        for (i, name) in row.as_ref().column_names().enumerate() {
            data[name] = match row.get_ref(i)? {
                ValueRef::Null => Value::Null,
                ValueRef::Integer(n) => n.into(),
                ValueRef::Real(n) => n.into(),
                ValueRef::Text(s) => std::str::from_utf8(s)?.into(),
                ValueRef::Blob(_) => bail!("unexpected binary data"),
            };
        }
        values.push(data);
    }
    Ok(values)
}

#[derive(Clone)]
struct App {
    desk: PathBuf,
    report_path: PathBuf,
    thread: String,
    refreshing: Arc<AtomicBool>,
    polling: Arc<Mutex<HashSet<String>>>,
}

impl App {
    fn new(desk: &Path, report_path: &Path, thread: &str, recover: bool) -> Result<Self> {
        DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(desk.join("runs/morning"))?;
        let app = Self {
            desk: desk.into(),
            report_path: report_path.canonicalize()?,
            thread: thread.into(),
            refreshing: Arc::default(),
            polling: Arc::default(),
        };
        if recover {
            let mut db = app.db()?;
            let tx = db.transaction()?;
            tx.execute_batch("UPDATE consultations SET state='unknown' WHERE state='reserved';
                UPDATE questions SET dispatch='unknown' WHERE dispatch='reserved';
                UPDATE reconciliation SET state='delivery_unknown',reason='統括役への送達を確認できないため、送達を確認してから照合を再開する' WHERE state='reserved';")?;
            tx.commit()?;
            app.poll_pending(&rows(
                &db,
                "SELECT id,state,wire_format FROM consultations WHERE state IN ('sent','unknown')",
                [],
            )?)?;
        }
        Ok(app)
    }

    fn db(&self) -> Result<Connection> {
        store::connect(&database(&self.desk, &self.thread))
    }

    fn report(&self) -> Result<Value> {
        let report = report_at(&self.report_path)?;
        ensure!(
            report["reportThread"] == self.thread,
            "報告スレッドが変わりました"
        );
        Ok(report)
    }

    fn item(&self, key: &str) -> Result<Value> {
        let mut report = self.report()?;
        Ok(report["items"]
            .as_array_mut()
            .context("items")?
            .iter_mut()
            .find(|i| i["key"] == key)
            .context("報告対象ではありません")?
            .take())
    }

    fn poll_pending(&self, consultations: &[Value]) -> Result<()> {
        for row in consultations {
            if actions::should_poll(string(row, "state")?, string(row, "wire_format")?) {
                self.start_poll(string(row, "id")?);
            }
        }
        Ok(())
    }

    fn state(&self) -> Result<Value> {
        let mut report = self.report()?;
        let mut db = self.db()?;
        let tx = db.transaction()?;

        let snapshots = rows(&tx, "SELECT * FROM snapshots", [])?;
        let mut drafts = json!({});
        for mut row in rows(
            &tx,
            "SELECT item,body,mode,worker FROM drafts LEFT JOIN draft_workers USING(item)",
            [],
        )? {
            let key = row["item"].take();
            row.as_object_mut().context("draft")?.remove("item");
            drafts[key.as_str().context("item")?] = row;
        }

        let mut consultations = rows(
            &tx,
            "SELECT consultations.*, consultation_resolutions.evidence AS resolution FROM consultations LEFT JOIN consultation_resolutions USING(id) ORDER BY created",
            [],
        )?;
        for row in &mut consultations {
            row["decisionKind"] =
                json!(delivery::decision_data(row["answer"].as_str().unwrap_or_default()).1);
        }

        let mut questions = rows(&tx, "SELECT * FROM questions ORDER BY rowid", [])?;
        for row in &mut questions {
            for field in ["data", "draft", "answer"] {
                if let Some(s) = row[field].as_str() {
                    row[field] = serde_json::from_str(s)?;
                }
            }
        }
        let team = rows(
            &tx,
            "SELECT * FROM team_requests WHERE report_thread=? ORDER BY created",
            [&self.thread],
        )?;
        let mut result = json!({"excluded":[],"teamSelected":[],"dismissedQuestions":{},"hideDone":false,"recentMerged":[],"recentChanges":[],"prGraph":[]});
        for row in rows(&tx, "SELECT * FROM settings", [])? {
            let key = string(&row, "key")?;
            if result.get(key).is_some() {
                result[key] = serde_json::from_str(string(&row, "value")?)?;
            }
        }
        let handoffs = rows(
            &tx,
            "SELECT * FROM reconciliation WHERE state NOT IN ('resolved','superseded_unknown')",
            [],
        )?;
        tx.commit()?;
        self.poll_pending(&consultations)?;
        let recorded =
            OffsetDateTime::from(self.report_path.metadata()?.modified()?).format(&Rfc3339)?;
        for item in report["items"].as_array_mut().context("items")? {
            item["reportRecordedAt"] = json!(recorded);
            let Some(snap) = snapshots.iter().find(|r| r["item"] == item["key"]) else {
                item["error"] = json!("未取得");
                continue;
            };
            let mut obs: Value = serde_json::from_str(string(snap, "data")?)?;
            let worker = &obs["worker"];
            if let Some(h) = handoffs.iter().find(|r| {
                r["item"] == item["key"]
                    && r["worker"] == worker["thread"].as_str().unwrap_or_default()
                    && r["turn"] == worker["turnId"].as_str().unwrap_or_default()
            }) {
                obs["handoff"] = json!({"state":h["state"],"reason":h["reason"]});
            }
            item["error"] = json!(
                [
                    &snap["error"],
                    &obs["workerError"],
                    &obs["prError"],
                    &obs["reviewError"],
                    &obs["pr"]["ciError"]
                ]
                .into_iter()
                .filter_map(Value::as_str)
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join("・")
            );
            item["checked"] = snap["checked"].clone();
            item["observation"] = obs;
        }
        result["items"] = report["items"].take();
        result["drafts"] = drafts;
        result["consultations"] = consultations.into();
        result["questions"] = questions.into();
        result["team"] = team.into();
        result["refreshing"] = self.refreshing.load(Ordering::Acquire).into();
        Ok(result)
    }
}
fn string<'a>(value: &'a Value, key: &str) -> Result<&'a str> {
    value[key]
        .as_str()
        .with_context(|| format!("invalid {key}"))
}
