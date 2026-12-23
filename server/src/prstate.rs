use crate::{delivery, observe as obs};
use anyhow::{Context, Result, bail};
use serde_json::{Value, json};
use std::path::Path;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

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

fn crew_review(key: &str, worker: &str, target: &Value) -> Result<Value> {
    let head = target["head"].as_str().context("対象版を確認できません")?;
    let mut args = vec![
        "review-status",
        "--task",
        key,
        "--worker",
        worker,
        "--head",
        head,
    ];
    if let Some(url) = target["url"].as_str() {
        args.extend(["--pr", url]);
    }

    let review = query("harnexus-crew", &args)?;
    Ok(display_review(&review, key, worker, target))
}

fn display_review(review: &Value, key: &str, worker: &str, target: &Value) -> Value {
    if review["task"] != key
        || review["worker"] != worker
        || review["head"] != target["head"]
        || review["pr"] != target["url"]
        || !sha(&review["head"])
        || (matches!(review["status"].as_str(), Some("waiting" | "answered"))
            && (!sha(&review["base"])
                || review["reviewer"]
                    .as_str()
                    .is_none_or(|r| r.is_empty() || r == worker)))
    {
        return json!({"status":"unknown","verdict":"unknown","stage":"レビュー状態未確認"});
    }

    let (status, verdict, stage) = match (review["status"].as_str(), review["verdict"].as_str()) {
        (Some("waiting"), _) => ("waiting", "unknown", "独立レビュー中 · 次はレビュー担当"),
        (Some("failed"), _) => ("failed", "unknown", "レビューが停止しました"),
        (Some("answered"), Some("lgtm")) => ("answered", "passed", "独立レビュー合格"),
        (Some("answered"), Some("changes")) => ("answered", "changes", "独立レビュー修正依頼"),
        (Some("answered"), _) => ("answered", "unknown", "レビュー回答あり · 受理未確認"),
        _ => ("unknown", "unknown", "レビュー状態未確認"),
    };
    json!({"stage":stage,"status":status,"verdict":verdict,"reviewer":review["reviewer"],"base":review["base"],"head":review["head"]})
}

fn check_labels(rows: Option<&Vec<Value>>) -> Vec<&'static str> {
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
    labels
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

        let mut labels = check_labels(rows);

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

fn keep_previous_review(previous: &Value, current: &mut Value) {
    let old_worker = &previous["worker"]["thread"];
    let old_pr = &previous["pr"];
    let new_pr = &current["pr"];
    if old_worker.as_str().is_none()
        || old_worker != &current["worker"]["thread"]
        || old_pr["url"].as_str().is_none()
        || ["url", "base", "head"]
            .iter()
            .any(|k| old_pr[*k] != new_pr[*k])
    {
        return;
    }

    current["review"] = previous["review"].clone();
    current["reviewChecked"] = previous["reviewChecked"].clone();
}

fn ci_wait_only(record: &Value) -> bool {
    if record["outcome"] != "stopped" {
        return false;
    }
    if let Some(wait) = record.get("waitFor") {
        return wait == "ci";
    }
    // 旧形式には待機対象がないため、単独のCI待ちと確認できる報告だけを移行する。
    let reason = record["reason"]
        .as_str()
        .unwrap_or_default()
        .trim()
        .trim_end_matches(['。', '.']);
    if matches!(
        reason,
        "必須チェックの照合保留" | "観測したCIは成功したが、必須チェックの網羅性を確認できない"
    ) {
        return true;
    }
    let Some(reason) = reason.strip_prefix("CI") else {
        return false;
    };
    let reason = reason.trim();
    let reason = reason
        .strip_prefix("待機中")
        .or_else(|| reason.strip_prefix("待機"))
        .unwrap_or(reason)
        .trim();
    let reason = reason
        .strip_prefix('の')
        .or_else(|| reason.strip_prefix('に'))
        .unwrap_or(reason)
        .trim();
    matches!(reason, "期限切れ" | "タイムアウト") || reason.eq_ignore_ascii_case("timeout")
}

fn assess_open_pr(
    worker: &Value,
    record: &Value,
    pr: &Value,
    review: &Value,
    merge_target: bool,
) -> Value {
    if worker["turn"] != "completed"
        || matches!(worker["status"].as_str(), Some("active" | "inProgress"))
    {
        return json!({});
    }
    let waiting = ci_wait_only(record);
    if record["outcome"] == "stopped" && !waiting {
        return json!({"completion":"stopped","completionReason":record["reason"]});
    }
    if review["verdict"] == "changes" {
        return json!({"completion":"stopped","completionReason":"独立レビューの指摘が未解決です"});
    }
    if pr["reviewDecision"] == "CHANGES_REQUESTED"
        || pr["unresolvedThreads"].as_u64().is_some_and(|n| n > 0)
    {
        return json!({"completion":"stopped","completionReason":"PRの指摘が未解決です"});
    }
    if merge_target && pr["merge"] == "DIRTY" {
        return json!({"completion":"stopped","completionReason":"マージ競合の解消が必要です"});
    }
    if record["tests"]["status"] == "failed" && record["commit"] == pr["head"] {
        return json!({"completion":"stopped","completionReason":record["tests"]["evidence"]});
    }
    if !merge_target && worker["completionTarget"] != "draft_pr" {
        return json!({"completion":"unknown","completionReason":"統括役が現在の依頼範囲を確認"});
    }
    if !pr["ciError"].is_null() || pr["ciStale"] == true {
        return json!({"completion":"unknown","completionReason":"統括役が必須CIを確認"});
    }
    match pr["ciState"].as_str() {
        Some("failure") => {
            return json!({"completion":"stopped","completionReason":pr["ci"].as_str().unwrap_or("CI失敗")});
        }
        Some("pending") => {
            return json!({"completion":"unknown","completionReason":"CI待ち","draftPhase":"ci_pending"});
        }
        Some("success") => (),
        _ => return json!({"completion":"unknown","completionReason":"統括役が必須CIを確認"}),
    }
    if record["outcome"] != "completed" && !waiting {
        return json!({"completion":"unknown","completionReason":"担当の完了報告を確認できません"});
    }

    let tests = &record["tests"];
    if record["commit"] != pr["head"]
        || tests["status"] != "passed"
        || tests["evidence"].as_str().is_none_or(str::is_empty)
    {
        return json!({"completion":"unknown","completionReason":"統括役が現行headの検証結果を確認"});
    }

    if review["verdict"] != "passed" {
        return json!({"completion":"unknown","completionReason":"統括役が現行headの独立レビューを確認"});
    }
    if pr["unresolvedThreads"].as_u64().is_none() {
        return json!({"completion":"unknown","completionReason":"統括役がPRの指摘を確認"});
    }
    if merge_target {
        return json!({"completion":"unknown","completionReason":"マージ待ち","draftPhase":"merge_pending"});
    }

    json!({"completion":"verified","completionReason":"Draft PRの到達を確認",
        "testEvidence":tests["evidence"],"evidence":{"head":pr["head"],"worker":worker["thread"]}})
}

fn merge(target: &mut Value, fields: &Value) {
    if let (Some(to), Some(from)) = (target.as_object_mut(), fields.as_object()) {
        to.extend(from.clone());
    }
}

fn initial_snapshot(
    desk: &Path,
    item: &Value,
    old: &Value,
    key: &str,
    entry: &Value,
    path: &Path,
    pr: &str,
) -> Result<Value> {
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
            && matches!(entry["completion_target"].as_str().unwrap_or("draft_pr"), "draft_pr" | "merge"),
        "checked":OffsetDateTime::now_utc().format(&Rfc3339)?
    });

    if let Ok(worker) = obs::owner(desk, key, entry, path) {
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

    Ok(result)
}

fn restore_local_completion(
    entry: &Value,
    key: &str,
    worker: &Value,
    old: &Value,
    result: &mut Value,
) {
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
        if let Some(proof) = obs::completion_evidence(entry, key, &proof_worker, &prior["commit"]) {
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

fn assess_worker(
    entry: &Value,
    key: &str,
    item: &Value,
    old: &Value,
    assessments: &[Value],
    result: &mut Value,
) -> Option<Value> {
    let mut worker = result["worker"].clone();
    let mut record = worker["report"].as_str().and_then(obs::result_record);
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
    worker["completionTarget"] = json!(obs::completion_scope(entry, &worker, manual.as_ref()));
    if let Some(assessment) = obs::assess(
        entry,
        key,
        &worker,
        record.as_ref().unwrap_or(&Value::Null),
        Some(old),
    ) {
        merge(result, &assessment);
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

    if entry["pr"].as_str().unwrap_or_default().is_empty()
        && record.as_ref().is_none_or(|r| r["outcome"].is_null())
    {
        restore_local_completion(entry, key, &worker, old, result);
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
    result["worker"] = worker;
    record
}

pub(crate) fn observe(
    desk: &Path,
    item: &Value,
    old: &Value,
    assessments: &[Value],
) -> Result<Value> {
    let key = item["key"].as_str().context("案件のキーがありません")?;
    let (entry, path) = obs::ledger(desk, key)?;
    let pr = entry["pr"].as_str().unwrap_or_default();
    let mut result = initial_snapshot(desk, item, old, key, &entry, &path, pr)?;
    let record = if result["workerError"].is_null() {
        assess_worker(&entry, key, item, old, assessments, &mut result)
    } else {
        None
    };
    let worker = result["worker"].clone();

    if !result["workerError"].is_null() || !result["prError"].is_null() {
        keep_previous_review(old, &mut result);
        result["reviewError"] =
            json!("担当または対象版が未確認のためレビュー工程を再確認できません");
    } else if let Some(thread) = worker["thread"].as_str() {
        let target = if pr.is_empty() {
            obs::local_target(&entry, key, &worker)
        } else {
            Some(result["pr"].clone())
        };
        if let Some(target) = target {
            if let Ok(review) = crew_review(key, thread, &target) {
                result["review"] = review;
                result["reviewChecked"] = json!(OffsetDateTime::now_utc().format(&Rfc3339)?);
            } else {
                result["reviewError"] = json!("レビュー工程を取得できません");
            }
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
            && matches!(result["review"]["status"].as_str(), None | Some("unknown"))
        {
            result["review"] = json!({"status":"failed","stage":reason});
            result.as_object_mut().map(|m| m.remove("reviewError"));
        }
    }

    if entry["kind"].as_str().unwrap_or("implementation") == "implementation"
        && matches!(
            entry["completion_target"].as_str().unwrap_or("draft_pr"),
            "draft_pr" | "merge"
        )
        && result["pr"]["state"] == "OPEN"
        && result["workerError"].is_null()
        && result["prError"].is_null()
    {
        let assessment = assess_open_pr(
            &worker,
            record.as_ref().unwrap_or(&Value::Null),
            &result["pr"],
            if result["reviewError"].is_null() {
                &result["review"]
            } else {
                &Value::Null
            },
            entry["completion_target"] == "merge",
        );
        merge(&mut result, &assessment);
    } else if record.as_ref().is_some_and(ci_wait_only)
        && result["workerError"].is_null()
        && result["prError"].is_null()
        && result["pr"]["ciError"].is_null()
        && result["pr"]["ciStale"] != true
    {
        match result["pr"]["ciState"].as_str() {
            Some("pending") if result["pr"]["state"] == "OPEN" => merge(
                &mut result,
                &json!({"completion":"unknown","completionReason":"CI待ち","draftPhase":"ci_pending"}),
            ),
            Some("success")
                if matches!(result["pr"]["state"].as_str(), Some("OPEN" | "MERGED")) =>
            {
                merge(
                    &mut result,
                    &json!({"completion":"unknown","completionReason":"統括役が現在の到達点を確認"}),
                );
            }
            _ => (),
        }
    }

    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crew_verdict_is_bound_to_the_requested_review() {
        let target = json!({"url":"https://github.com/a/b/pull/1","head":"a".repeat(40)});
        let review = json!({"task":"gh:a/b#1","worker":"worker","reviewer":"reviewer",
            "pr":target["url"],"head":target["head"],"base":"b".repeat(40),"status":"answered","verdict":"lgtm"});
        let display = |r: &Value| display_review(r, "gh:a/b#1", "worker", &target);
        assert_eq!(display(&review)["verdict"], "passed");

        for (key, value) in [
            ("task", "gh:a/b#2"),
            ("worker", "other"),
            ("reviewer", "worker"),
            ("pr", "other"),
            ("head", &"c".repeat(40)),
            ("base", ""),
            ("status", "waiting"),
        ] {
            let mut invalid = review.clone();
            invalid[key] = json!(value);
            assert_eq!(display(&invalid)["verdict"], "unknown", "{key}");
        }
    }

    #[test]
    fn local_review_displays_progress_and_requested_changes() {
        let target = json!({"url":null,"head":"a".repeat(40)});
        let mut review = json!({"task":"manual:local","worker":"w","reviewer":"r","pr":null,
            "head":target["head"],"base":"b".repeat(40),"status":"waiting","verdict":"unknown"});
        assert_eq!(
            display_review(&review, "manual:local", "w", &target)["status"],
            "waiting"
        );

        review["status"] = json!("answered");
        review["verdict"] = json!("changes");
        assert_eq!(
            display_review(&review, "manual:local", "w", &target)["verdict"],
            "changes"
        );
    }

    #[test]
    fn draft_completion_requires_current_ci_and_review() {
        let assess_draft = |worker: &Value, record: &Value, pr: &Value, review: &Value| {
            assess_open_pr(worker, record, pr, review, false)
        };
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
        for reason in ["完了を待っています", "チェック集計中", "実行中"] {
            let mut waiting = record.clone();
            merge(
                &mut waiting,
                &json!({"outcome":"stopped","waitFor":"ci","reason":reason}),
            );
            assert_eq!(
                assess_draft(&worker, &waiting, &pr, &review)["completion"],
                "verified"
            );
            for blocker in [
                json!({"unresolvedThreads":1}),
                json!({"reviewDecision":"CHANGES_REQUESTED"}),
                json!({"ciState":"failure"}),
            ] {
                let mut blocked = pr.clone();
                merge(&mut blocked, &blocker);
                assert_eq!(
                    assess_draft(&worker, &waiting, &blocked, &review)["completion"],
                    "stopped"
                );
            }
        }
        let blocked = json!({"outcome":"stopped","reason":"CI失敗の修正と照合を保留"});
        assert_eq!(
            assess_draft(&worker, &blocked, &pr, &review)["completion"],
            "stopped"
        );
        let mixed = json!({"outcome":"stopped","reason":"必須チェックの照合保留。秘密情報が差分に残っているため作業を停止"});
        assert_eq!(
            assess_draft(&worker, &mixed, &pr, &review)["completion"],
            "stopped"
        );
        for reason in ["CI待機タイムアウト", "CI timeout", "CI待機中にタイムアウト"]
        {
            let waiting = json!({"outcome":"stopped","reason":reason,"commit":"head","tests":{"status":"passed","evidence":"checks"}});
            assert_eq!(
                assess_draft(&worker, &waiting, &pr, &review)["completion"],
                "verified"
            );
        }
        let mixed = json!({"outcome":"stopped","reason":"CI timeout; 配備権限がない"});
        assert_eq!(
            assess_draft(&worker, &mixed, &pr, &review)["completion"],
            "stopped"
        );
    }
}
