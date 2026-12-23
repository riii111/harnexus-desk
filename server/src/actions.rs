use anyhow::{Context, Result, bail};
use rusqlite::{OptionalExtension, params};
use serde_json::{Value, json};
use std::{thread, time::Duration};

use crate::{App, delivery, observe, prstate, store};

pub(crate) fn text(value: &Value, maximum: usize) -> Result<&str> {
    let value = value.as_str().context("入力が不正")?;
    if value.chars().count() > maximum {
        bail!("入力が不正");
    }
    Ok(value)
}

pub(crate) fn request_id(value: &Value) -> Result<&str> {
    let value = value.as_str().context("依頼番号が不正")?;
    let parsed = uuid::Uuid::parse_str(value).context("依頼番号が不正")?;
    if parsed.to_string() != value {
        bail!("依頼番号が不正");
    }
    Ok(value)
}

pub(crate) fn should_poll(state: &str, wire_format: &str) -> bool {
    state == "sent" || (state == "unknown" && wire_format != "raw")
}

pub(crate) fn reconciliation_target(item: &Value, row: &Value) -> Option<(String, String)> {
    if row.is_null() {
        return None;
    }
    let obs: Value = serde_json::from_str(row["data"].as_str()?).ok()?;
    let worker = &obs["worker"];
    let err = !row["error"].is_null() || !obs["workerError"].is_null();
    if matches!(worker["status"].as_str(), Some("active" | "inProgress")) && !err {
        return None;
    }
    let known = obs.get("question").is_some()
        || (item["workerThread"].as_str().is_some()
            && item["workerTurn"].as_str().is_some()
            && item["workerThread"] == worker["thread"]
            && item["workerTurn"] == worker["turnId"]);
    if !(err
        || obs["completion"] == "unknown"
        || (worker["turn"] == "completed"
            && (!known || (obs["pr"].is_null() && obs["completion"].is_null()))))
    {
        return None;
    }
    Some((
        worker["thread"].as_str().unwrap_or_default().into(),
        worker["turnId"].as_str().unwrap_or_default().into(),
    ))
}

impl App {
    pub(crate) fn send(
        &self,
        data: &Value,
        question: Option<(&str, &str, &str)>,
        hold: bool,
        synchronous: bool,
    ) -> Result<Value> {
        let key = text(&data["item"], 512)?;
        self.item(key)?;
        let ident = request_id(&data["id"])?;
        let body = text(&data["body"], 16000)?;
        let mode = data["mode"].as_str().unwrap_or_default();
        let displayed = &data["displayed"];
        if !displayed.is_object() {
            bail!("表示中の担当と対象版を確認できません");
        }
        if body.trim().is_empty() || !matches!(mode, "質問" | "修正依頼" | "相談") {
            bail!("相談内容を入力してください");
        }

        let db = self.db()?;
        let existing = crate::rows(
            &db,
            "SELECT item,worker,body,mode,pr,base,head FROM consultations WHERE id=?",
            [ident],
        )?;
        if let Some(existing) = existing.first() {
            let item = existing["item"].as_str().context("item")?;
            let worker = &existing["worker"];
            let old_body = existing["body"].as_str().context("body")?;
            let old_mode = existing["mode"].as_str();
            let pr = &existing["pr"];
            let base = &existing["base"];
            let head = &existing["head"];
            if item != key
                || old_body != body
                || old_mode != Some(mode)
                || displayed != &json!({"worker":worker,"pr":pr,"base":base,"head":head})
            {
                bail!("依頼番号が重複しています");
            }
            if let Some((turn, qid, qdata)) = question {
                let answer: Option<String> = db.query_row("SELECT answer FROM questions WHERE item=? AND worker=? AND turn=? AND id=? AND data=?",
                    params![key,worker.as_str().unwrap_or_default(),turn,qid,qdata], |r| r.get(0)).optional()?.flatten();
                if answer
                    .and_then(|a| serde_json::from_str::<Value>(&a).ok())
                    .as_ref()
                    .and_then(|a| a["request"].as_str())
                    != Some(ident)
                {
                    bail!("確認事項が一致しません");
                }
            }
            return Ok(json!({"id":ident,"reused":true}));
        }

        let snap: Option<(String, Option<String>)> = db
            .query_row(
                "SELECT data,error FROM snapshots WHERE item=?",
                [key],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let Some((raw, None)) = snap else {
            bail!("更新して担当と対象版を確認してください");
        };
        let old: Value = serde_json::from_str(&raw)?;
        if !old["workerError"].is_null() || !old["prError"].is_null() {
            bail!("担当または対象版を取得できません");
        }
        let expected = json!({"worker":old["worker"]["thread"],"pr":old["pr"]["url"],"base":old["pr"]["base"],"head":old["pr"]["head"]});
        if displayed != &expected {
            bail!("表示後に担当または対象版が変わりました。更新して確認してください");
        }
        let (entry, path) = observe::ledger(&self.desk, key)?;
        let worker = observe::owner(&self.desk, key, &entry, &path)?;
        if worker["sendable"] != true || worker["thread"] != old["worker"]["thread"] {
            bail!(
                "{}",
                worker["reason"]
                    .as_str()
                    .unwrap_or("担当が変わりました。更新してください")
            );
        }
        if question.is_some()
            && (worker["turnId"].is_null() || worker["turnId"] != old["worker"]["turnId"])
        {
            bail!("担当のターンが変わりました。更新してください");
        }

        let pr_url = entry["pr"].as_str().filter(|s| !s.is_empty());
        if pr_url.unwrap_or_default() != old["pr"]["url"].as_str().unwrap_or_default() {
            bail!("対象PRが変わりました。更新してください");
        }
        let current = pr_url.map(prstate::pr_snapshot).transpose()?;
        if let Some(ref pr) = current
            && (pr["head"] != old["pr"]["head"] || pr["base"] != old["pr"]["base"])
        {
            bail!("対象版が変わりました。更新して差分を確認してください");
        }

        let head = current.as_ref().and_then(|p| p["head"].as_str());
        let base = current.as_ref().and_then(|p| p["base"].as_str());
        let thread_id = worker["thread"].as_str().context("担当が変わりました")?;
        let baseline = delivery::position(thread_id)?;
        if question.is_some() && worker["turnId"].as_str() != Some(baseline.as_str()) {
            bail!("担当のターンが変わりました。更新してください");
        }

        drop(db);
        let mut db = self.db()?;
        // A fast reply may release the worker before another request reserves it.
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        if question.is_none() {
            let duplicate: Option<String> = tx.query_row("SELECT id FROM consultations WHERE item=? AND worker=? AND head IS ? AND base IS ? AND pr IS ? AND body=? AND state IN ('reserved','unknown','sent','unread','read') ORDER BY created LIMIT 1",
                params![key,thread_id,head,base,pr_url,body], |r| r.get(0)).optional()?;
            if let Some(id) = duplicate {
                return Ok(json!({"id":id,"reused":true}));
            }
        }
        let created = store::reserve(&tx,ident,key,thread_id,head,body,mode,Some(&baseline),pr_url,base,question,hold,"raw")
            .map_err(|e| if e.downcast_ref::<rusqlite::Error>().is_some_and(|e| matches!(e, rusqlite::Error::SqliteFailure(err,_) if err.code == rusqlite::ErrorCode::ConstraintViolation)) {
                anyhow::anyhow!("同じ担当への相談が未完了です")
            } else { e })?;
        tx.commit()?;

        if created {
            let app = self.clone();
            let args = (
                ident.to_owned(),
                thread_id.to_owned(),
                body.to_owned(),
                baseline,
            );
            let send = move || app.send_reserved(&args.0, &args.1, &args.2, &args.3);
            if synchronous {
                send()?;
            } else {
                thread::spawn(move || {
                    let _ = send();
                });
            }
        }

        Ok(json!({"id":ident,"reused":!created}))
    }

    fn send_reserved(&self, ident: &str, worker: &str, body: &str, baseline: &str) -> Result<()> {
        let (mut outcome, turn) = delivery::send(worker, body);
        if outcome == "sent" && turn.as_deref() == Some(baseline) {
            outcome = "unknown".into();
        }

        store::delivery(&mut self.db()?, ident, &outcome, turn.as_deref())?;
        if should_poll(&outcome, "raw") {
            self.start_poll(ident);
        }
        Ok(())
    }

    pub(crate) fn start_poll(&self, ident: &str) {
        if !self
            .polling
            .lock()
            .expect("poll lock")
            .insert(ident.to_owned())
        {
            return;
        }
        let app = self.clone();
        let ident = ident.to_owned();
        thread::spawn(move || {
            let _ = app.poll(&ident);
            app.polling.lock().expect("poll lock").remove(&ident);
        });
    }

    fn poll(&self, ident: &str) -> Result<()> {
        loop {
            let rows = crate::rows(
                &self.db()?,
                "SELECT state,wire_format,worker,turn,baseline,item,body,mode,head,pr,base FROM consultations WHERE id=?",
                [ident],
            )?;
            let Some(row) = rows.first() else {
                return Ok(());
            };
            let state = row["state"].as_str().context("state")?;
            let wire = row["wire_format"].as_str().context("wire_format")?;
            let worker = row["worker"].as_str().context("worker")?;
            let turn = row["turn"].as_str();
            let baseline = row["baseline"].as_str();
            let item = row["item"].as_str().context("item")?;
            let body = row["body"].as_str().context("body")?;
            let mode = row["mode"].as_str().context("mode")?;
            let head = row["head"].as_str();
            let pr = row["pr"].as_str();
            let base = row["base"].as_str();
            if !should_poll(state, wire) {
                return Ok(());
            }
            if state == "unknown" {
                if let Some(turn) = turn {
                    let (status, response) = delivery::observe_turn(worker, turn);
                    if status == "answered"
                        && let Some(response) = response
                    {
                        if delivery::receipt_state(&response, ident) == "conflict" {
                            store::conflict(&mut self.db()?, ident, turn)?;
                            return Ok(());
                        }
                        if delivery::has_receipt(&response, ident) {
                            let response = delivery::clean_receipt(&response, ident);
                            store::answer_uncertain_turn(
                                &mut self.db()?,
                                ident,
                                turn,
                                &response,
                                delivery::decision(&response).as_deref(),
                            )?;
                            return Ok(());
                        }
                    }
                } else if let Some((turn, response)) =
                    delivery::find_receipt(worker, baseline, ident)
                {
                    let response = delivery::clean_receipt(&response, ident);
                    store::answer_uncertain_turn(
                        &mut self.db()?,
                        ident,
                        &turn,
                        &response,
                        delivery::decision(&response).as_deref(),
                    )?;
                    return Ok(());
                } else {
                    let prompt = delivery::prompt(ident, item, head, body, mode, pr, base);
                    if let Ok(Some(turn)) = delivery::find_delivery(worker, baseline, &prompt) {
                        store::reconciled(&mut self.db()?, ident, &turn)?;
                        continue;
                    }
                }
                thread::sleep(Duration::from_secs(15));
                continue;
            }
            let Some(turn) = turn else {
                return Ok(());
            };
            let (status, answer) = delivery::observe_turn(worker, turn);
            if let Some(answer) = answer {
                if status == "answered" {
                    if wire != "raw" && delivery::receipt_state(&answer, ident) == "conflict" {
                        store::conflict(&mut self.db()?, ident, turn)?;
                    } else {
                        let answer = if wire == "raw" {
                            answer
                        } else {
                            delivery::clean_receipt(&answer, ident)
                        };
                        store::answer(
                            &self.db()?,
                            ident,
                            turn,
                            &answer,
                            delivery::decision(&answer).as_deref(),
                        )?;
                    }
                    return Ok(());
                }
                if status == "stopped" {
                    store::stopped(&self.db()?, ident, turn, &answer)?;
                    return Ok(());
                }
            }
            thread::sleep(Duration::from_secs(if status == "pending" {
                5
            } else {
                15
            }));
        }
    }

    fn question_action(&self, name: &str, data: &Value) -> Result<Value> {
        let key = text(&data["item"], 512)?;
        self.item(key)?;
        let worker = text(&data["worker"], 128)?;
        let turn = text(&data["turn"], 128)?;
        let qid = text(&data["questionId"], 128)?;
        let db = self.db()?;
        let raw: Option<String> = db
            .query_row(
                "SELECT data FROM questions WHERE item=? AND worker=? AND turn=? AND id=?",
                params![key, worker, turn, qid],
                |r| r.get(0),
            )
            .optional()?;
        let raw = raw.context("確認事項が見つかりません")?;
        let question: Value = serde_json::from_str(&raw)?;
        if !observe::valid_questions(&json!([question])) {
            bail!("確認事項の形式を確認してください");
        }
        if name == "question-draft" {
            let draft = &data["draft"];
            let Some(map) = draft.as_object() else {
                bail!("下書きが不正です");
            };
            if map.iter().any(|(k, v)| {
                !matches!(k.as_str(), "choice" | "other")
                    || v.as_str().is_none_or(|s| s.chars().count() > 4000)
            }) {
                bail!("下書きが不正です");
            }
            db.execute("UPDATE questions SET draft=? WHERE item=? AND worker=? AND turn=? AND id=? AND state='open' AND pending IS NULL",
                params![draft.to_string(),key,worker,turn,qid])?;
            return Ok(json!({}));
        }
        if question["recipient"].as_str().unwrap_or("unknown") != "person" {
            bail!("回答先を確認してください");
        }
        let displayed = &data["displayed"];
        if !displayed.is_object() || displayed["worker"] != worker {
            bail!("担当が一致しません");
        }
        let state = self.state()?;
        let snapshot = state["items"]
            .as_array()
            .and_then(|a| a.iter().find(|i| i["key"] == key))
            .context("確認事項が見つかりません")?["observation"]
            .clone();
        if data["currentTurn"].as_str().is_none_or(str::is_empty)
            || data["currentTurn"] != snapshot["worker"]["turnId"]
        {
            bail!("担当のターンが変わりました。更新してください");
        }
        if question["kind"] == "action" && question["notify"] == false {
            let (entry, path) = observe::ledger(&self.desk, key)?;
            let current = observe::owner(&self.desk, key, &entry, &path)?;
            if current["thread"] != worker
                || current["turnId"].as_str().is_none_or(str::is_empty)
                || current["turnId"] != snapshot["worker"]["turnId"]
                || data["currentTurn"] != current["turnId"]
            {
                bail!("担当が変わりました");
            }
            let changed = db.execute("UPDATE questions SET state='completed',answer=? WHERE item=? AND worker=? AND turn=? AND id=? AND data=? AND state='open' AND pending IS NULL",
                params![json!({"body":"対応した","hold":false}).to_string(),key,worker,turn,qid,raw])?;
            if changed == 0 {
                bail!("確認事項は対応済みです");
            }
            return Ok(json!({}));
        }
        let choice = data
            .get("choice")
            .map(|v| text(v, 4000))
            .transpose()?
            .unwrap_or_default()
            .trim();
        let other = data
            .get("other")
            .map(|v| text(v, 4000))
            .transpose()?
            .unwrap_or_default()
            .trim();
        let options = question["options"].as_array();
        let (answer, hold) = if question["kind"] == "action" {
            ("対応した", false)
        } else if choice == "__hold__" {
            ("保留する", true)
        } else if choice == "__other__" || options.is_none_or(Vec::is_empty) {
            (other, matches!(other, "保留" | "保留する"))
        } else {
            let selected = options
                .and_then(|a| {
                    a.iter()
                        .find(|v| v["text"].as_str().is_some_and(|s| s.trim() == choice))
                })
                .context("選択肢が一致しません")?;
            (
                choice,
                selected["kind"] == "hold" || matches!(choice, "保留" | "保留する" | "一旦保留"),
            )
        };
        if answer.is_empty() {
            bail!("回答を入力してください");
        }
        let body = format!(
            "対象の問い: {}\n回答: {}",
            question["text"].as_str().unwrap_or_default(),
            answer
        );
        let request =
            json!({"item":key,"id":data["id"],"body":body,"mode":"相談","displayed":displayed});
        self.send(&request, Some((turn, qid, &raw)), hold, false)
    }

    pub(crate) fn action(&self, name: &str, data: &Value) -> Result<Value> {
        if matches!(name, "question-draft" | "question-answer") {
            return self.question_action(name, data);
        }
        if !data.is_object() {
            bail!("入力が不正");
        }
        match name {
            "refresh" => {
                self.refresh(false);
                Ok(json!({}))
            }
            "draft" => {
                let key = text(&data["item"], 512)?;
                if key != "__team__" {
                    self.item(key)?;
                }
                let worker = if data["worker"].is_null() {
                    None
                } else {
                    Some(text(&data["worker"], 512)?)
                };
                store::save_draft(
                    &mut self.db()?,
                    key,
                    text(&data["body"], 16000)?,
                    data["mode"].as_str().unwrap_or_default(),
                    worker,
                )?;
                Ok(json!({}))
            }
            "send" => self.send(data, None, false, false),
            "dismiss-question" => {
                let item = self.item(text(&data["item"], 512)?)?;
                let state = self.state()?;
                let current = state["items"]
                    .as_array()
                    .and_then(|a| a.iter().find(|i| i["key"] == item["key"]))
                    .context("確認事項がありません")?;
                let obs = &current["observation"];
                let worker = &obs["worker"];
                let initial = if item["workerThread"].is_string()
                    && item["workerThread"] == worker["thread"]
                    && item["workerTurn"].is_string()
                    && item["workerTurn"] == worker["turnId"]
                {
                    item["question"].as_str().unwrap_or_default()
                } else {
                    ""
                };
                let question = obs["unassignedAction"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .or_else(|| obs.get("question").map_or(Some(initial), Value::as_str))
                    .unwrap_or_default();
                if question.is_empty()
                    || data["question"] != question
                    || data["worker"] != worker["thread"]
                    || data["turn"] != worker["turnId"]
                {
                    bail!("確認事項がありません");
                }
                let mut db = self.db()?;
                let tx = db.transaction()?;
                let raw: Option<String> = tx
                    .query_row(
                        "SELECT value FROM settings WHERE key='dismissedQuestions'",
                        [],
                        |r| r.get(0),
                    )
                    .optional()?;
                let mut dismissed: Value = raw
                    .map(|r| serde_json::from_str(&r))
                    .transpose()?
                    .unwrap_or_else(|| json!({}));
                let identity =
                    json!({"question":question,"worker":worker["thread"],"turn":worker["turnId"]});
                if data["resolved"].as_bool().unwrap_or(true) {
                    dismissed[item["key"].as_str().context("項目が不正")?] = identity;
                } else {
                    let key = item["key"].as_str().context("項目が不正")?;
                    let previous = &dismissed[key];
                    let legacy = previous == question
                        && item["workerThread"] == worker["thread"]
                        && item["workerTurn"] == worker["turnId"];
                    if worker["thread"].as_str().is_none_or(str::is_empty)
                        || worker["turnId"].as_str().is_none_or(str::is_empty)
                        || !(previous == &identity || legacy)
                    {
                        bail!("確認事項が変わりました。更新してください");
                    }
                    if let Some(map) = dismissed.as_object_mut() {
                        map.remove(key);
                    }
                }
                tx.execute("INSERT INTO settings(key,value) VALUES ('dismissedQuestions',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",[dismissed.to_string()])?;
                tx.commit()?;
                Ok(json!({}))
            }
            "mark" | "team-mark" => {
                let ident = request_id(&data["id"])?;
                let state = data["state"].as_str().unwrap_or_default();
                let changed = if name == "mark" {
                    store::mark(&self.db()?, ident, state)?
                } else {
                    store::team_mark(&self.db()?, ident, state)?
                };
                if !changed {
                    bail!("状態が変わりました。更新してください");
                }
                Ok(json!({}))
            }
            "exclude" | "team-selection" => {
                let field = if name == "exclude" { "groups" } else { "items" };
                let report = self.report()?;
                let field_name = if name == "exclude" { "group" } else { "key" };
                let items = report["items"].as_array().context("選択対象が不正")?;
                let values = data[field].as_array().context("選択対象が不正")?;
                if values
                    .iter()
                    .any(|v| !v.is_string() || !items.iter().any(|i| i[field_name] == *v))
                {
                    bail!("選択対象が不正");
                }
                if name == "exclude" && !data["hideDone"].is_boolean() {
                    bail!("完了項目の設定が不正");
                }
                let mut db = self.db()?;
                let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
                if name == "team-selection" {
                    let raw: Option<String> = tx
                        .query_row("SELECT value FROM settings WHERE key='excluded'", [], |r| {
                            r.get(0)
                        })
                        .optional()?;
                    let excluded: Value = raw
                        .map(|r| serde_json::from_str(&r))
                        .transpose()?
                        .unwrap_or_else(|| json!([]));
                    if items.iter().any(|i| {
                        values.contains(&i["key"])
                            && excluded.as_array().is_some_and(|a| a.contains(&i["group"]))
                    }) {
                        bail!("除外中の項目は選択できません");
                    }
                }
                let mut unique = Vec::new();
                for v in values {
                    if !unique.contains(v) {
                        unique.push(v.clone());
                    }
                }
                store::setting(
                    &tx,
                    if name == "exclude" {
                        "excluded"
                    } else {
                        "teamSelected"
                    },
                    &json!(unique),
                )?;
                if name == "exclude" {
                    store::setting(&tx, "hideDone", &data["hideDone"])?;
                }
                tx.commit()?;
                Ok(json!({}))
            }
            "team" => {
                let ident = request_id(&data["id"])?;
                let body = text(&data["body"], 16000)?;
                let keys = data["items"]
                    .as_array()
                    .context("相談対象を選択してください")?;
                if keys.is_empty()
                    || keys
                        .iter()
                        .enumerate()
                        .any(|(n, k)| !k.is_string() || keys[..n].contains(k))
                {
                    bail!("相談対象を選択してください");
                }
                let mut db = self.db()?;
                let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
                let mut targets = Vec::new();
                let raw: Option<String> = tx
                    .query_row("SELECT value FROM settings WHERE key='excluded'", [], |r| {
                        r.get(0)
                    })
                    .optional()?;
                let excluded: Value = raw
                    .map(|r| serde_json::from_str(&r))
                    .transpose()?
                    .unwrap_or_else(|| json!([]));
                for key in keys {
                    let item = self.item(key.as_str().context("相談対象を選択してください")?)?;
                    if excluded
                        .as_array()
                        .is_some_and(|a| a.contains(&item["group"]))
                    {
                        bail!("除外中の項目は相談できません");
                    }
                    let raw: Option<String> = tx
                        .query_row(
                            "SELECT data FROM snapshots WHERE item=?",
                            [key.as_str().unwrap_or_default()],
                            |r| r.get(0),
                        )
                        .optional()?;
                    let value: Value = raw
                        .map(|r| serde_json::from_str(&r))
                        .transpose()?
                        .unwrap_or(Value::Null);
                    targets.push(json!({"key":key,"title":item["title"],"pr":value["pr"]}));
                }
                let (id, created) =
                    store::team_reserve(&tx, ident, &self.thread, &json!(targets), body)?;
                tx.execute(
                    "DELETE FROM drafts WHERE item='__team__' AND body=?",
                    [body],
                )?;
                let count: i64 = tx.query_row(
                    "SELECT count(*) FROM team_requests WHERE report_thread=? AND state='waiting'",
                    [&self.thread],
                    |r| r.get(0),
                )?;
                tx.commit()?;
                Ok(json!({"id":id,"waiting":count,"reused":!created}))
            }
            _ => bail!("不明な操作"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{reconciliation_target, request_id, should_poll, text};
    use serde_json::json;

    #[test]
    fn validates_request_ids_and_input_lengths() {
        assert!(request_id(&json!("123e4567-e89b-12d3-a456-426614174000")).is_ok());
        assert!(request_id(&json!("123E4567-E89B-12D3-A456-426614174000")).is_err());
        assert!(request_id(&json!(null)).is_err());
        assert!(text(&json!("あいう"), 3).is_ok());
        assert!(text(&json!("あいう"), 2).is_err());
    }

    #[test]
    fn raw_unknown_delivery_is_never_retried() {
        assert!(!should_poll("unknown", "raw"));
        assert!(should_poll("unknown", "legacy"));
        assert!(should_poll("sent", "raw"));
        assert!(!should_poll("reserved", "raw"));
    }

    #[test]
    fn active_workers_are_not_reconciled_without_an_error() {
        let item = json!({"workerThread":"w","workerTurn":"t"});
        let observation =
            json!({"worker":{"thread":"w","turnId":"t","status":"active","turn":"completed"}});
        let row = json!({"data":observation.to_string(),"error":null});
        assert!(reconciliation_target(&item, &row).is_none());
        let row = json!({"data":observation.to_string(),"error":"unavailable"});
        assert_eq!(
            reconciliation_target(&item, &row),
            Some(("w".into(), "t".into()))
        );
    }
    #[test]
    fn team_selection_respects_exclusions_and_drafts() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("report.json");
        let report = json!({"reportThread":"fixture","items":[
            {"key":"manual:first","group":"A","title":"First","summary":"Summary"},
            {"key":"manual:second","group":"B","title":"Second","summary":"Summary"}
        ]});
        std::fs::write(&path, report.to_string())?;
        let app = crate::App::new(dir.path(), &path, "fixture", false)?;
        app.action(
            "draft",
            &json!({"item":"manual:first","body":"hello","mode":"質問"}),
        )?;
        app.action("exclude", &json!({"groups":["A"],"hideDone":true}))?;
        assert!(
            app.action("team-selection", &json!({"items":["manual:first"]}))
                .is_err()
        );
        app.action("team-selection", &json!({"items":["manual:second"]}))?;
        let id = "123e4567-e89b-12d3-a456-426614174000";
        assert!(
            app.action(
                "team",
                &json!({"id":id,"body":"hello","items":["manual:first"]})
            )
            .is_err()
        );
        let result = app.action(
            "team",
            &json!({"id":id,"body":"hello","items":["manual:second"]}),
        )?;
        assert_eq!(result["waiting"], 1);
        let duplicate = app.action(
            "team",
            &json!({"id":id,"body":"hello","items":["manual:second"]}),
        )?;
        assert_eq!(duplicate["reused"], true);
        Ok(())
    }
}
