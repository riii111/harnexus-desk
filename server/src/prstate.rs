use crate::{delivery, observe};
use anyhow::{Context, Result, bail};
use serde_json::{Value, json};
use std::path::Path;

fn query(program: &str, args: &[&str]) -> Result<Value> {
    let output = crate::command(program, args, None, 60)?;
    let data: Value = serde_json::from_str(&output).context("照会結果を読み取れません")?;
    if !data.is_object()
        || data
            .get("errors")
            .is_some_and(|v| !v.is_null() && v != &json!([]))
    {
        bail!("照会結果が不完全です");
    }
    Ok(data)
}

fn sha(value: &Value) -> bool {
    value.as_str().is_some_and(|s| {
        s.len() == 40
            && s.bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    })
}

fn pull(data: &Value, url: &str) -> Result<Value> {
    let p = &data["data"]["pullRequest"];
    if p["url"] != url
        || !sha(&p["headRefOid"])
        || !sha(&p["baseRefOid"])
        || !matches!(p["state"].as_str(), Some("OPEN" | "CLOSED" | "MERGED"))
        || !p["isDraft"].is_boolean()
    {
        bail!("PRの対象版を確認できない");
    }
    Ok(p.clone())
}

pub(crate) fn crew_snapshot(manifest: &Path, state: &Path) -> Result<Value> {
    let manifest = manifest.to_str().context("対象ファイルのパスが不正です")?;
    let state = state.to_str().context("状態ファイルのパスが不正です")?;
    query(
        "harnexus-crew",
        &[
            "monitor",
            "list",
            "--manifest",
            manifest,
            "--state",
            state,
            "--all",
        ],
    )
}

pub(crate) fn crew_review(snapshot: &Value, key: &str, worker: &str, pr: &Value) -> Value {
    let unknown = || json!({"stage":"レビュー未確認","status":"unknown","verdict":"unknown"});
    let Some(evidence) = snapshot["evidence"].as_array() else {
        return legacy_review(snapshot, key, worker, pr);
    };
    let matches: Vec<_> = evidence
        .iter()
        .filter(|e| {
            let task_matches = e["task"] == key
                || e["independentReviews"].as_array().is_some_and(|reviews| {
                    reviews.iter().any(|r| {
                        r["worker"] == worker
                            && observe::task_matches(key, &e["task"], &r["documentRefs"])
                    })
                });
            task_matches
                && e["pr"] == pr["url"]
                && e["head"] == pr["head"]
                && e["base"] == pr["base"]
        })
        .collect();
    if matches.len() != 1 {
        return unknown();
    }
    let Some(reviews) = matches[0]["independentReviews"].as_array() else {
        return unknown();
    };
    let current: Vec<_> = reviews
        .iter()
        .filter(|r| {
            r["worker"] == worker
                && (matches[0]["task"] == key
                    || observe::task_matches(key, &matches[0]["task"], &r["documentRefs"]))
                && r["matchesHead"] == true
                && r["head"] == pr["head"]
                && sha(&r["base"])
        })
        .collect();
    if current.len() != 1 {
        return unknown();
    }
    let review = current[0];
    if !review["reviewer"]
        .as_str()
        .is_some_and(|id| !id.trim().is_empty() && id != worker)
    {
        return unknown();
    }
    let status = match (
        review["requestConfirmed"].as_bool(),
        review["turn"].as_str(),
    ) {
        (Some(true), Some("completed")) => "answered",
        (Some(true), Some("inProgress")) => "waiting",
        (Some(true), Some("failed" | "interrupted" | "cancelled")) => "failed",
        _ => "unknown",
    };
    let verdict = match (status, review["verdict"].as_str()) {
        ("answered", Some("lgtm"))
            if review["source"]
                .as_str()
                .is_some_and(|s| !s.trim().is_empty())
                && review["at"].as_f64().is_some_and(|n| n > 0.0) =>
        {
            "passed"
        }
        ("answered", Some("changes")) => "changes",
        _ => "unknown",
    };
    let stage = match (status, verdict) {
        ("waiting", _) => "独立レビュー中 · 次はレビュー担当",
        ("failed", _) => "レビューが停止しました",
        ("answered", "passed") => "独立レビュー合格",
        ("answered", "changes") => "独立レビュー修正依頼",
        ("answered", _) => "レビュー回答あり · 受理未確認",
        _ => "レビュー状態未確認",
    };
    json!({"stage":stage,"status":status,"verdict":verdict,"reviewer":review["reviewer"],"base":review["base"],"head":review["head"]})
}

fn legacy_review(snapshot: &Value, key: &str, worker: &str, pr: &Value) -> Value {
    let unknown = || json!({"stage":"レビュー未確認","status":"unknown","verdict":"unknown"});
    let Some(records) = snapshot.as_object() else {
        return unknown();
    };
    let mut matches = Vec::new();
    for path in records.keys() {
        let Some((directory, name)) = path.rsplit_once('/') else {
            continue;
        };
        if !directory.contains("/review/") || !matches!(name, "pending.json" | "state.json") {
            continue;
        }
        let pending = records.get(&format!("{directory}/pending.json"));
        if name == "state.json" && pending.is_some() {
            continue;
        }
        let record = &records[path];
        let candidate = &record["candidate"];
        if observe::task_matches(key, &candidate["taskId"], &candidate["documentRefs"])
            && candidate["workerChatId"] == worker
            && candidate["head"] == pr["head"]
            && (candidate["prUrl"].is_null() || candidate["prUrl"] == pr["url"])
            && sha(&candidate["base"])
        {
            matches.push((record, pending));
        }
    }
    let [(record, pending)] = matches.as_slice() else {
        return unknown();
    };
    if let Some(pending) = pending {
        if pending["status"] == "refused" {
            let reason = if pending["answer"]["outcome"] == "model_mismatch" {
                "レビュー担当のモデルが一致しません"
            } else {
                "レビュー依頼が拒否されました"
            };
            return json!({"stage":reason,"status":"failed","verdict":"unknown"});
        }
        return json!({"stage":"レビュー依頼の送達を確認中","verdict":"unknown"});
    }
    let candidate = &record["candidate"];
    let reviewer = &record["reviewer"];
    let sent = &record["sent"];
    let prompt = sent["prompt"].as_str().unwrap_or_default();
    let base = candidate["base"].as_str().unwrap_or_default();
    let head = candidate["head"].as_str().unwrap_or_default();
    if reviewer.as_str().is_none_or(str::is_empty)
        || prompt.is_empty()
        || prompt.len() > 19000
        || !prompt.contains(worker)
        || !prompt.contains(base)
        || !prompt.contains(head)
    {
        return unknown();
    }
    let answer = &sent["answer"];
    if matches!(
        answer["outcome"].as_str(),
        Some("not_sent" | "invalid" | "unsupported")
    ) || answer["result"]["isError"] == true
    {
        return json!({"stage":"レビュー依頼に失敗しました","status":"failed","verdict":"unknown"});
    }
    json!({"stage":"レビュー判定未確認","status":"unknown","verdict":"unknown","reviewer":reviewer,"base":base,"head":head})
}

pub(crate) fn pr_snapshot(url: &str) -> Result<Value> {
    for _ in 0..2 {
        let first = query("gh-loupe", &["pr", "overview", url])?;
        let p = pull(&first, url)?;
        let checks = query("gh-loupe", &["pr", "checks", url]);
        let required = query("gh-loupe", &["pr", "checks", url, "--required"]);
        let threads = query("gh-loupe", &["pr", "review-threads", url])
            .ok()
            .and_then(|t| t["data"]["reviewThreads"].as_array().map(Vec::len));
        let last = query("gh-loupe", &["pr", "overview", url])?;
        let q = pull(&last, url)?;
        let changed = [
            "headRefOid",
            "baseRefOid",
            "state",
            "isDraft",
            "reviewDecision",
            "mergeStateStatus",
        ]
        .iter()
        .any(|k| p[*k] != q[*k]);
        if changed {
            continue;
        }
        let mut out = json!({
            "url":url, "head":q["headRefOid"], "base":q["baseRefOid"], "state":q["state"],
            "draft":q["isDraft"], "merge":q["mergeStateStatus"], "reviewDecision":q["reviewDecision"],
            "unresolvedThreads":threads, "checked":last["observedAt"],
            "ci":"CI未取得", "ciState":"unknown"
        });
        if first["data"]["checks"] != last["data"]["checks"] {
            out["ciError"] = json!("確認中にPRまたはCIが更新されました");
            return Ok(out);
        }
        let (Ok(checks), Ok(required)) = (checks, required) else {
            out["ciError"] = json!("CI詳細を取得できません");
            return Ok(out);
        };
        let count = last["data"]["checks"]["required"].as_u64();
        let rows = checks["data"]["checks"].as_array();
        let req = required["data"]["checks"].as_array();
        if [rows, req]
            .into_iter()
            .any(|list| list.is_none_or(|v| !v.iter().all(Value::is_object)))
        {
            out["ciError"] = json!("CI詳細を取得できません");
            return Ok(out);
        }
        let mut labels = Vec::new();
        if let Some(rows) = rows {
            if rows
                .iter()
                .any(|r| r["bucket"] == "fail" && r["state"] != "CANCELLED")
            {
                labels.push("CI失敗");
            }
            if rows.iter().any(|r| r["state"] == "CANCELLED") {
                labels.push("CIキャンセル");
            }
            if rows.iter().any(|r| r["state"] == "IN_PROGRESS") {
                labels.push("CI実行中");
            }
            if rows.iter().any(|r| {
                matches!(
                    r["state"].as_str(),
                    Some("QUEUED" | "WAITING" | "PENDING" | "REQUESTED")
                )
            }) {
                labels.push("CI実行待ち");
            }
            if rows.iter().any(|r| {
                !matches!(
                    r["bucket"].as_str(),
                    Some("pass" | "fail" | "pending" | "cancel" | "skipping")
                )
            }) {
                labels.push("CI未確認");
            }
        }
        let (state, label) = match req {
            Some(req) if count.is_some_and(|n| n > 0 && n == req.len() as u64) => {
                if req
                    .iter()
                    .any(|r| matches!(r["bucket"].as_str(), Some("fail" | "cancel")))
                {
                    ("failure", "必須CI失敗")
                } else if req.iter().any(|r| r["bucket"] == "pending") {
                    ("pending", "必須CI実行中")
                } else if req
                    .iter()
                    .all(|r| matches!(r["bucket"].as_str(), Some("pass" | "skipping")))
                {
                    (
                        "success",
                        if req.iter().any(|r| r["bucket"] == "skipping") {
                            "必須CI完了（スキップあり）"
                        } else {
                            "必須CI通過"
                        },
                    )
                } else {
                    ("unknown", "必須CI未確認")
                }
            }
            _ => ("unknown", "必須CI未確認"),
        };
        labels.push(label);
        out["ci"] = json!(labels.join("・"));
        out["ciState"] = json!(state);
        out["ciChecked"] = checks["observedAt"].clone();
        return Ok(out);
    }
    bail!("確認中にPRが更新されました")
}

pub(crate) fn crew_states() -> Result<Value> {
    if let (Some(manifest), Some(state)) = (
        std::env::var_os("HARNEXUS_CREW_MANIFEST"),
        std::env::var_os("HARNEXUS_CREW_STATE"),
    ) {
        return crew_snapshot(Path::new(&manifest), Path::new(&state));
    }
    query("harnexus-crew", &["state"])
}

pub(crate) fn graph_branches(url: &str, snapshot: &Value) -> Result<Value> {
    let fields = "url,title,headRefOid,baseRefOid,state,isDraft,mergeStateStatus,reviewDecision,baseRefName,headRefName,headRepository";
    let data = query("gh", &["pr", "view", url, "--json", fields])?;
    let repo = url
        .strip_prefix("https://github.com/")
        .and_then(|s| s.split_once("/pull/"))
        .map(|(r, _)| r.to_ascii_lowercase());
    let same = [
        ("headRefOid", "head"),
        ("baseRefOid", "base"),
        ("state", "state"),
        ("isDraft", "draft"),
        ("mergeStateStatus", "merge"),
        ("reviewDecision", "reviewDecision"),
    ]
    .iter()
    .all(|(a, b)| data[*a] == snapshot[*b]);
    let nonempty = |v: &Value| v.as_str().is_some_and(|s| !s.trim().is_empty());
    if !same
        || !data["url"]
            .as_str()
            .is_some_and(|s| s.eq_ignore_ascii_case(url))
        || repo.is_none()
        || !nonempty(&data["baseRefName"])
        || !nonempty(&data["headRefName"])
        || !nonempty(&data["headRepository"]["nameWithOwner"])
    {
        bail!("PRのブランチを確認できない")
    }
    Ok(json!({
        "title":data["title"].as_str().filter(|s| !s.trim().is_empty()),
        "baseName":data["baseRefName"], "headName":data["headRefName"],
        "baseRepository":repo,
        "headRepository":data["headRepository"]["nameWithOwner"].as_str().map(str::to_ascii_lowercase)
    }))
}

pub(crate) fn keep_previous_review(previous: &Value, current: &mut Value, reviewer: Option<&str>) {
    let old_worker = &previous["worker"]["thread"];
    let old_pr = &previous["pr"];
    let new_pr = &current["pr"];
    if old_worker.as_str().is_none()
        || old_worker != &current["worker"]["thread"]
        || old_pr["url"].as_str().is_none()
        || ["url", "base", "head"]
            .iter()
            .any(|k| old_pr[*k] != new_pr[*k])
        || reviewer.is_some_and(|r| previous["review"]["reviewer"] != r)
    {
        return;
    }
    current["review"] = previous["review"].clone();
    current["reviewChecked"] = previous["reviewChecked"].clone();
}

pub(crate) fn assess_draft(worker: &Value, record: &Value, pr: &Value, review: &Value) -> Value {
    if worker["turn"] != "completed"
        || matches!(worker["status"].as_str(), Some("active" | "inProgress"))
    {
        return json!({});
    }
    if record["outcome"].is_null() {
        return json!({"completionReason":"担当の完了報告を確認できません"});
    }
    let reason = record["reason"].as_str().unwrap_or_default();
    let timeout = record["outcome"] == "stopped"
        && reason.contains("CI")
        && (reason.contains("期限")
            || reason.contains("タイムアウト")
            || reason.to_ascii_lowercase().contains("timeout"));
    if record["outcome"] == "stopped" && !timeout {
        return json!({"completion":"stopped","completionReason":reason});
    }
    if worker["completionTarget"] != "draft_pr" {
        return json!({"completion":"unknown","completionReason":"Draftまでの到達目標を確認できません"});
    }
    match pr["ciState"].as_str() {
        Some("failure") => {
            return json!({"completion":"stopped","completionReason":pr["ci"].as_str().unwrap_or("CI失敗")});
        }
        Some("pending") => {
            return json!({"completion":"unknown","completionReason":"CI待ち","draftPhase":"ci_pending"});
        }
        Some("success") if pr["ciError"].is_null() && pr["ciStale"] != true => (),
        _ => return json!({"completion":"unknown","completionReason":"必須CIを確認できません"}),
    }
    if record["outcome"] != "completed" && !timeout {
        return json!({"completion":"unknown","completionReason":"担当の完了報告を確認できません"});
    }
    let tests = &record["tests"];
    if record["commit"] != pr["head"]
        || tests["status"] != "passed"
        || tests["evidence"].as_str().is_none_or(str::is_empty)
    {
        return json!({"completion":"unknown","completionReason":"現行headの検証結果を確認できません"});
    }
    if review["verdict"] == "changes" {
        return json!({"completion":"unknown","completionReason":"独立レビューの指摘が未解決です"});
    }
    if review["verdict"] != "passed" {
        return json!({"completion":"unknown","completionReason":"現行headの独立レビュー承認を確認できません"});
    }
    match pr["unresolvedThreads"].as_u64() {
        None => {
            return json!({"completion":"unknown","completionReason":"PRの指摘を確認できません"});
        }
        Some(n) if n > 0 => {
            return json!({"completion":"unknown","completionReason":"PRの指摘が未解決です"});
        }
        _ => (),
    }
    json!({"completion":"verified","completionReason":"Draft PRの到達を確認",
        "testEvidence":tests["evidence"],"evidence":{"head":pr["head"],"worker":worker["thread"]}})
}

fn merge(target: &mut Value, fields: &Value) {
    if let (Some(to), Some(from)) = (target.as_object_mut(), fields.as_object()) {
        to.extend(from.clone());
    }
}

pub(crate) fn observe(
    desk: &Path,
    item: &Value,
    old: &Value,
    reviews: Option<&Value>,
    assessments: &[Value],
) -> Result<Value> {
    use crate::observe as obs;
    use time::{OffsetDateTime, format_description::well_known::Rfc3339};
    let key = item["key"].as_str().context("案件のキーがありません")?;
    let (entry, path) = obs::ledger(desk, key)?;
    let pr = entry["pr"].as_str().unwrap_or_default();
    let mut unassigned = Value::Null;
    if entry["worker_thread"].is_null() && entry["status"] == "needs_decision" {
        let attempts = entry["attempts"].as_array().cloned().unwrap_or_default();
        let failure = attempts.iter().rev().find(|a| a["result"] == "failed");
        let status = attempts.iter().rev().find(|a| a["result"] == "status");
        let unknown = status.is_some_and(|a| a["note"] == "running→needs_decision: 起動結果不明")
            || failure.is_some_and(|a| a["note"].as_str().is_some_and(|s| s.starts_with("起動")));
        if unknown
            && entry["next_action"]
                .as_str()
                .is_some_and(|s| s.contains("App") && s.contains("確認"))
        {
            unassigned = entry["next_action"].clone();
        } else if item["questionKind"] == "action"
            && !item["question"].is_null()
            && item["question"] == entry["question"]
        {
            unassigned = item["question"].clone();
        }
    }
    let mut result = json!({
        "unassignedAction":unassigned, "status":entry["status"].as_str().unwrap_or("unknown"),
        "next":entry["next_action"].as_str().unwrap_or_default(), "pr":null,
        "prUrl":if pr.is_empty() { None } else { Some(pr) },
        "prRequired":entry["kind"].as_str().unwrap_or("implementation") == "implementation"
            && entry["completion_target"].as_str().unwrap_or("draft_pr") == "draft_pr",
        "checked":OffsetDateTime::now_utc().format(&Rfc3339)?
    });
    if let Ok(worker) = obs::owner(desk, key, &entry, &path) {
        result["worker"] = worker;
        result["workerChecked"] = json!(OffsetDateTime::now_utc().format(&Rfc3339)?);
    } else {
        let same = old["worker"]["thread"].as_str().is_some()
            && old["worker"]["thread"] == entry["worker_thread"];
        result["worker"] = if same {
            old["worker"].clone()
        } else {
            json!({})
        };
        result["worker"]["sendable"] = json!(false);
        result["worker"]["reason"] = json!("担当を取得できません");
        result["workerChecked"] = if same {
            old["workerChecked"].clone()
        } else {
            Value::Null
        };
        result["workerError"] = json!("担当を取得できません");
    }
    if !pr.is_empty() {
        if let Ok(mut current) = pr_snapshot(pr) {
            let previous = &old["pr"];
            if !current["ciError"].is_null()
                && !previous["ciChecked"].is_null()
                && !previous["ci"].is_null()
                && ["url", "base", "head"]
                    .iter()
                    .all(|k| current[*k] == previous[*k])
            {
                current["ci"] = previous["ci"].clone();
                current["ciChecked"] = previous["ciChecked"].clone();
                current["ciStale"] = json!(true);
            }
            result["pr"] = current;
        } else {
            if old["pr"]["url"] == pr {
                result["pr"] = old["pr"].clone();
            }
            result["prError"] = json!("PRまたはCIを取得できません");
        }
    }
    let mut worker = result["worker"].clone();
    let mut record = None;
    if result["workerError"].is_null() {
        record = worker["report"].as_str().and_then(obs::result_record);
        let mut manual = None;
        for candidate in assessments {
            if candidate["worker"] == worker["thread"]
                && candidate["turn"] == worker["turnId"]
                && let Some(parsed) = obs::result_record(&format!(
                    "朝報結果: {}",
                    candidate["data"].as_str().unwrap_or_default()
                ))
            {
                manual = Some(parsed.clone());
                if let Some(existing) = record.as_mut() {
                    merge(existing, &parsed);
                } else {
                    record = Some(parsed);
                }
            }
        }
        worker["completionTarget"] = json!(obs::completion_scope(&entry, &worker, manual.as_ref()));
        if let Some(assessment) = obs::assess(
            &entry,
            key,
            &worker,
            record.as_ref().unwrap_or(&Value::Null),
            Some(old),
        ) {
            merge(&mut result, &assessment);
        } else if worker["turn"] == "completed" {
            result["completionReason"] = json!("到達点と問いの有無を確認できません");
        }
        if let Some(ref rec) = record {
            if !rec["questions"].is_null() {
                result["questions"] = rec["questions"].clone();
                result["question"] = Value::Null;
            } else if let Some(q) = rec["question"].as_str() {
                result["questions"] = json!([obs::legacy_question(
                    q,
                    rec["questionKind"].as_str().unwrap_or_default(),
                    ""
                )]);
            }
        }
        if record.is_none()
            && worker["turn"] == "completed"
            && !matches!(worker["status"].as_str(), Some("active" | "inProgress"))
        {
            let (known, question, kind) =
                delivery::question_state(worker["report"].as_str().unwrap_or_default());
            if known {
                result["question"] = json!(question);
                result["questionKind"] = json!(kind);
            }
        }
        if pr.is_empty() && record.as_ref().is_none_or(|r| r["outcome"].is_null()) {
            let prior = &old["evidence"];
            let same_checkout = worker["cwd"]
                .as_str()
                .and_then(|s| std::fs::canonicalize(s).ok())
                .and_then(|p| p.to_str().map(|s| prior["checkout"] == s))
                .unwrap_or(false);
            if old["completion"] == "verified"
                && !old["testEvidence"].is_null()
                && prior["worker"] == worker["thread"]
                && same_checkout
                && prior["continuationCount"]
                    .as_u64()
                    .is_some_and(|n| n == worker["continuationCount"].as_u64().unwrap_or(0))
                && entry["kind"].as_str().unwrap_or("implementation") == "implementation"
                && entry["completion_target"].as_str().unwrap_or("draft_pr") == "implementation"
            {
                let mut proof_worker = worker.clone();
                for (to, from) in [
                    ("turnId", "turn"),
                    ("turnStartedAt", "turnStartedAt"),
                    ("reportAt", "reportAt"),
                ] {
                    proof_worker[to] = prior[from].clone();
                }
                proof_worker["completionTarget"] = json!("implementation");
                if let Some(proof) =
                    obs::completion_evidence(&entry, key, &proof_worker, &prior["commit"])
                {
                    let commit = proof["commit"].as_str().unwrap_or_default();
                    result["completion"] = json!("verified");
                    result["completionReason"] = json!(format!(
                        "コミット確認済み {}",
                        commit.chars().take(12).collect::<String>()
                    ));
                    result["evidence"] = proof;
                    result["testEvidence"] = old["testEvidence"].clone();
                }
            }
        }
        if result["questions"].is_null() {
            let legacy = result["question"].as_str().or_else(|| {
                if result.get("question").is_none()
                    && item["workerThread"] == worker["thread"]
                    && item["workerTurn"] == worker["turnId"]
                {
                    item["question"].as_str()
                } else {
                    None
                }
            });
            if let Some(q) = legacy {
                result["questions"] = json!([obs::legacy_question(
                    q,
                    result["questionKind"]
                        .as_str()
                        .or_else(|| item["questionKind"].as_str())
                        .unwrap_or_default(),
                    item["questionReason"].as_str().unwrap_or_default()
                )]);
            }
        }
        result["worker"] = worker.clone();
    }
    if !result["workerError"].is_null() || !result["prError"].is_null() {
        keep_previous_review(old, &mut result, None);
        result["reviewError"] =
            json!("担当または対象版が未確認のためレビュー工程を再確認できません");
    } else if let Some(thread) = worker["thread"].as_str() {
        if let Some(snapshot) = reviews {
            let target = if pr.is_empty() {
                obs::local_target(&entry, key, &worker)
            } else {
                Some(result["pr"].clone())
            };
            if let Some(target) = target {
                result["review"] = crew_review(snapshot, key, thread, &target);
                result["reviewChecked"] = json!(OffsetDateTime::now_utc().format(&Rfc3339)?);
            }
        } else {
            keep_previous_review(old, &mut result, None);
            result["reviewError"] = json!("レビュー工程を取得できません");
        }
    }
    if let Some(ref rec) = record
        && rec["outcome"] == "stopped"
    {
        let reason = rec["reason"].as_str().unwrap_or_default();
        if reason.contains("レビュー")
            && reason.contains("依頼")
            && ["失敗", "拒否", "未送信"]
                .iter()
                .any(|s| reason.contains(s))
            && result["review"]["status"] != "waiting"
        {
            result["review"] = json!({"status":"failed","stage":reason});
            result.as_object_mut().map(|m| m.remove("reviewError"));
        }
    }
    if entry["kind"].as_str().unwrap_or("implementation") == "implementation"
        && entry["completion_target"].as_str().unwrap_or("draft_pr") == "draft_pr"
        && result["pr"]["state"] == "OPEN"
        && result["workerError"].is_null()
        && result["prError"].is_null()
    {
        let assessment = assess_draft(
            &worker,
            record.as_ref().unwrap_or(&Value::Null),
            &result["pr"],
            if result["reviewError"].is_null() {
                &result["review"]
            } else {
                &Value::Null
            },
        );
        merge(&mut result, &assessment);
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn review_requires_matching_version_and_unique_evidence() {
        let pr = json!({"url":"https://github.com/a/b/pull/1","head":"head","base":"base"});
        let review = json!({"worker":"worker","reviewer":"reviewer","head":"head","base":"a".repeat(40),"matchesHead":true,
            "requestConfirmed":true,"turn":"completed","verdict":"lgtm","source":"record","at":123});
        let evidence = json!({"task":"a/b#1","pr":pr["url"],"head":"head","base":"base","independentReviews":[review]});
        assert_eq!(
            crew_review(&json!({"evidence":[evidence]}), "gh:a/b#1", "worker", &pr)["verdict"],
            "passed"
        );
        assert_eq!(
            crew_review(
                &json!({"evidence":[evidence,evidence]}),
                "gh:a/b#1",
                "worker",
                &pr
            )["verdict"],
            "unknown"
        );
        assert_eq!(
            crew_review(&json!({"evidence":[]}), "gh:a/b#1", "worker", &pr)["verdict"],
            "unknown"
        );
    }

    #[test]
    fn only_a_confirmed_independent_review_is_waiting() {
        let pr = json!({"url":"https://github.com/a/b/pull/1","head":"head","base":"base"});
        let stage = |reviewer: &str, confirmed: bool, head: &str| {
            let review = json!({"worker":"worker","reviewer":reviewer,"head":head,"base":"b".repeat(40),
                "matchesHead":true,"requestConfirmed":confirmed,"turn":"inProgress","verdict":"not_recorded"});
            let evidence = json!({"task":"a/b#1","pr":pr["url"],"head":"head","base":"base","independentReviews":[review]});
            crew_review(&json!({"evidence":[evidence]}), "gh:a/b#1", "worker", &pr)
        };
        let ongoing = stage("reviewer", true, "head");
        assert_eq!(ongoing["status"], "waiting");
        assert_eq!(ongoing["verdict"], "unknown");
        assert_eq!(stage("worker", true, "head")["status"], "unknown");
        assert_eq!(stage("reviewer", false, "head")["status"], "unknown");
        assert_eq!(stage("reviewer", true, "old")["status"], "unknown");
    }

    #[test]
    fn draft_completion_requires_current_ci_and_review() {
        let worker = json!({"turn":"completed","completionTarget":"draft_pr","thread":"worker"});
        let record = json!({"outcome":"completed","commit":"head","tests":{"status":"passed","evidence":"checks"}});
        let pr = json!({"head":"head","ciState":"success","unresolvedThreads":0});
        let review = json!({"verdict":"passed"});
        assert_eq!(
            assess_draft(&worker, &record, &pr, &review)["completion"],
            "verified"
        );
        let mut stale = pr.clone();
        stale["ciStale"] = json!(true);
        assert_eq!(
            assess_draft(&worker, &record, &stale, &review)["completion"],
            "unknown"
        );
        assert_eq!(
            assess_draft(&worker, &record, &pr, &Value::Null)["completion"],
            "unknown"
        );
    }
}
