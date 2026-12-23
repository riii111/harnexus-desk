use crate::delivery;
use anyhow::{Context, Result, bail};
use regex::Regex;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

static KEY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\A(?:gh:[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+#[1-9][0-9]*|manual:[a-z0-9-]+)\z")
        .expect("valid key regex")
});
static PR: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\Ahttps://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/pull/[1-9][0-9]*\z")
        .expect("valid PR regex")
});
static SHA: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\A[0-9a-f]{40}\z").expect("valid SHA regex"));

fn nonempty(v: &Value) -> bool {
    v.as_str().is_some_and(|s| !s.trim().is_empty())
}

fn one_of(v: &Value, choices: &[&str]) -> bool {
    v.as_str().is_some_and(|s| choices.contains(&s))
}

pub(crate) fn validate_report(report: &Value) -> Result<()> {
    let items = report["items"].as_array().context("報告対象が不正")?;
    if !nonempty(&report["reportThread"]) {
        bail!("報告スレッドが不明");
    }

    let mut seen = HashSet::new();
    for item in items {
        let key = item["key"].as_str().context("項目の識別子が不正か重複")?;
        if !KEY.is_match(key) || !seen.insert(key) {
            bail!("項目の識別子が不正か重複");
        }

        for field in ["group", "title", "summary"] {
            if !nonempty(&item[field]) {
                bail!("報告の必須項目が空");
            }
        }
        for field in [
            "question",
            "detail",
            "workerTurn",
            "workerThread",
            "questionKind",
            "questionReason",
        ] {
            if item.get(field).is_some_and(|v| !v.is_string()) {
                bail!("報告項目が不正");
            }
        }
        if !item["questionKind"].is_null()
            && !one_of(&item["questionKind"], &["decision", "action"])
        {
            bail!("確認事項の種別が不正");
        }
        if item.get("dependencies").is_some_and(|v| !v.is_array()) {
            bail!("依存関係が不正");
        }
    }

    for item in items {
        if item["dependencies"].as_array().is_some_and(|deps| {
            deps.iter().any(|d| {
                d.as_str()
                    .is_none_or(|s| !seen.contains(s) || Some(s) == item["key"].as_str())
            })
        }) {
            bail!("依存先が報告対象にない");
        }
    }

    if !report["prGraph"].is_null() {
        let graph = report["prGraph"].as_array().context("PRの関係図が不正")?;
        let mut urls = HashSet::new();
        for entry in graph {
            let url = entry["url"]
                .as_str()
                .context("PRの関係図のURLが不正か重複")?;
            if !PR.is_match(url) || !urls.insert(url.to_lowercase()) {
                bail!("PRの関係図のURLが不正か重複");
            }
        }

        for entry in graph {
            if entry.get("dependsOn").is_some_and(|v| !v.is_array())
                || entry["dependsOn"].as_array().is_some_and(|deps| {
                    deps.iter().any(|d| {
                        d.as_str().is_none_or(|s| {
                            !urls.contains(&s.to_lowercase())
                                || s.eq_ignore_ascii_case(entry["url"].as_str().unwrap_or_default())
                        })
                    })
                })
            {
                bail!("PRの依存先が不正");
            }

            let stage = &entry["stage"];
            if !stage.is_null()
                && (!stage.is_object()
                    || !stage["head"].as_str().is_some_and(|s| SHA.is_match(s))
                    || !nonempty(&stage["label"]))
            {
                bail!("PRの反映工程が不正");
            }
        }
    }

    Ok(())
}

pub(crate) fn item_file(desk: &Path, key: &str) -> Result<PathBuf> {
    if !KEY.is_match(key) {
        bail!("不正な項目");
    }

    let name: String = key
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();

    Ok(desk.join("items").join(format!("{name}.yaml")))
}

pub(crate) fn ledger(desk: &Path, key: &str) -> Result<(Value, PathBuf)> {
    let path = item_file(desk, key)?;

    let path_str = path.to_str().context("台帳のパスが不正")?;
    let output = crate::command("yq", &["-o=json", ".", path_str], None, 30)?;
    let data: Value = serde_json::from_str(&output)?;
    if !data.is_object() || data["key"] != key {
        bail!("台帳の識別子が一致しない");
    }

    if !data["pr"].is_null()
        && data["pr"]
            .as_str()
            .is_none_or(|s| !s.is_empty() && !PR.is_match(s))
    {
        bail!("台帳のPR URLが不正");
    }

    Ok((data, path))
}

pub(crate) fn task_matches(key: &str, task: &Value, refs: &Value) -> bool {
    let expected = key
        .strip_prefix("gh:")
        .map_or_else(|| key.replace(':', "/"), str::to_owned);
    if task.as_str() == Some(&expected) {
        return true;
    }
    if let Some((repo, number)) = key.strip_prefix("gh:").and_then(|s| s.split_once('#')) {
        return task.as_str() == Some(number)
            && refs.as_array().is_some_and(|a| {
                a.iter().any(|r| {
                    r.as_str() == Some(&format!("https://github.com/{repo}/issues/{number}"))
                })
            });
    }

    false
}

fn continuation_scope(worker: &str, turn: &Value) -> Option<Value> {
    static TARGET: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?m)^進めてよい範囲:[ \t]*(implementation|draft_pr)[ \t]*$")
            .expect("valid target regex")
    });
    static KIND: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?m)^朝報の作業種別:[ \t]*(implementation|research)[ \t]*$")
            .expect("valid kind regex")
    });
    let ident = turn["id"].as_str();
    let mut page = turn.clone();
    let mut seen = HashSet::new();
    loop {
        let items = page["items"].as_array()?;
        let mut messages = Vec::new();
        for item in items {
            if item["type"] == "userMessage"
                && let Some(parts) = item["content"].as_array()
            {
                for part in parts {
                    if part["type"] == "text"
                        && let Some(text) = part["text"].as_str()
                    {
                        messages.push(text.to_owned());
                    }
                }
            }
        }
        if !messages.is_empty() {
            let body = messages.join("\n");
            let targets: Vec<_> = TARGET.captures_iter(&body).collect();
            let kinds: Vec<_> = KIND.captures_iter(&body).collect();

            return (targets.len() == 1 && kinds.len() == 1)
                .then(|| json!({"target": &targets[0][1], "kind": &kinds[0][1]}));
        }

        let cursor = page["nextItemCursor"].as_str()?;
        if cursor.is_empty() || !seen.insert(cursor.to_owned()) {
            return None;
        }

        page = delivery::older_items(worker, ident?, cursor).ok()?;
    }
}

fn latest_message(worker: &str, turn: &Value) -> Result<Option<String>> {
    let wanted = if turn["status"] == "completed" {
        "final_answer"
    } else {
        "commentary"
    };
    let mut page = turn.clone();
    let mut seen = HashSet::new();
    loop {
        let items = match page.get("items") {
            Some(items) => items
                .as_array()
                .context("担当の報告を確認できない")?
                .as_slice(),
            None => &[],
        };
        if let Some(message) = items.iter().rev().find_map(|item| {
            (item["type"] == "agentMessage" && item["phase"] == wanted && nonempty(&item["text"]))
                .then(|| item["text"].as_str().unwrap_or_default().to_owned())
        }) {
            return Ok(Some(message));
        }

        let Some(cursor) = page["nextItemCursor"].as_str().filter(|s| !s.is_empty()) else {
            return Ok(None);
        };
        if !seen.insert(cursor.to_owned()) {
            bail!("担当の報告を確認できない");
        }

        page = delivery::older_items(
            worker,
            turn["id"].as_str().context("担当の報告を確認できない")?,
            cursor,
        )?;
        if page.is_null() {
            bail!("担当の報告を確認できない");
        }
    }
}

pub(crate) fn owner(desk: &Path, key: &str, entry: &Value, path: &Path) -> Result<Value> {
    let Some(worker) = entry["worker_thread"].as_str().filter(|s| !s.is_empty()) else {
        return Ok(json!({"sendable":false,"reason":"担当が未確定"}));
    };
    let request = desk.join("requests").join(format!(
        "{}.json",
        path.file_stem()
            .and_then(|s| s.to_str())
            .context("台帳のパスが不正")?
    ));
    let request_data: Value = serde_json::from_slice(&std::fs::read(&request)?)?;
    if !task_matches(key, &request_data["taskId"], &request_data["documentRefs"]) {
        bail!("起動依頼が台帳と一致しない");
    }
    if let Some(issue) = key
        .strip_prefix("gh:")
        .and_then(|s| s.split_once('#'))
        .map(|(r, n)| format!("https://github.com/{r}/issues/{n}"))
        && !request_data["documentRefs"]
            .as_array()
            .is_some_and(|refs| refs.iter().any(|v| v.as_str() == Some(&issue)))
    {
        bail!("起動依頼のIssueが一致しない");
    }

    let state: Value = serde_json::from_str(&crate::command(
        "harnexus-crew",
        &[
            "state",
            "--request",
            request.to_str().context("依頼パスが不正")?,
        ],
        None,
        30,
    )?)?;
    if state["kind"] != "launch"
        || state["taskId"] != request_data["taskId"]
        || state["workerThreadId"] != worker
        || !state["pending"].is_null()
        || !state["pendingThreadId"].is_null()
    {
        bail!("担当の起動記録を照合できない");
    }

    worker_snapshot(worker, entry, &request_data, &state)
}

fn worker_snapshot(
    worker: &str,
    entry: &Value,
    request_data: &Value,
    state: &Value,
) -> Result<Value> {
    let sendable = state["autonomyGeneration"].is_null() || state["autonomyGeneration"] == "";
    let mut result = json!({"thread":worker,"sendable":sendable});
    if !sendable {
        result["reason"] = json!("自律委任の担当は元のチャットで相談");
    }
    let value = delivery::read(json!({"threadId":worker,"turnLimit":2,"itemLimit":100,"includeOutputs":false,"maxOutputCharsPerItem":20000})).context("担当のチャットを確認できない")?;
    let thread = &value["thread"];
    if thread["id"] != worker {
        bail!("担当のチャットを確認できない");
    }
    if !thread["status"].is_object() {
        bail!("担当の状態を確認できない");
    }

    result["title"] = if nonempty(&thread["title"]) {
        thread["title"].clone()
    } else {
        json!("担当")
    };
    result["status"] = thread["status"]
        .get("type")
        .cloned()
        .unwrap_or_else(|| json!("unknown"));
    let turns = value["turns"]
        .as_array()
        .context("担当のターンを確認できない")?;
    if let Some(turn) = turns.first() {
        if !turn.is_object() {
            bail!("担当のターンを確認できない");
        }

        result["turn"] = turn
            .get("status")
            .cloned()
            .unwrap_or_else(|| json!("unknown"));
        result["turnId"] = turn["id"].clone();
        result["cwd"] = thread["cwd"].clone();
        result["createdAt"] = thread["createdAt"].clone();
        result["launchTarget"] = request_data["completionTarget"].clone();
        let research = request_data["documentRefs"].as_array().is_some_and(|refs| {
            refs.iter().any(|r| {
                r.as_str()
                    .is_some_and(|s| s.ends_with("/task-worker/references/research.md"))
            })
        });
        result["launchKind"] = json!(if research {
            "research"
        } else {
            "implementation"
        });
        let count = entry["attempts"].as_array().map_or(0, |a| {
            a.iter().filter(|a| a["result"] == "continue_sent").count()
        });
        result["continuationCount"] = json!(count);
        result["hasContinuation"] = json!(count > 0);
        if count > 0 {
            result["turnScope"] = continuation_scope(worker, turn).unwrap_or(Value::Null);
        }
        result["turnStartedAt"] = turn["startedAt"].clone();
        result["reportAt"] = if turn["completedAt"].is_null() {
            turn["startedAt"].clone()
        } else {
            turn["completedAt"].clone()
        };
        if let Some(message) = latest_message(worker, turn)? {
            result["report"] = json!(message);
        }
        if turns.len() > 1 && value["page"]["order"] == "newest_first" {
            let previous = &turns[1];
            if previous["status"] == "completed"
                && nonempty(&previous["id"])
                && previous["id"] != turn["id"]
                && let Some(message) = latest_message(worker, previous)?
            {
                result["previousTurn"] = json!({"id":previous["id"],"startedAt":previous["startedAt"],"completedAt":previous["completedAt"],"report":message});
            }
        }
    }

    Ok(result)
}

pub(crate) fn completion_scope(
    entry: &Value,
    worker: &Value,
    manual: Option<&Value>,
) -> Option<String> {
    let kind = entry
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or("implementation");
    let target = entry
        .get("completion_target")
        .and_then(Value::as_str)
        .unwrap_or("draft_pr");
    if kind != "implementation" || !matches!(target, "implementation" | "draft_pr") {
        return None;
    }

    let launch_kind = worker
        .get("launchKind")
        .and_then(Value::as_str)
        .unwrap_or("implementation");
    let launch_target = worker
        .get("launchTarget")
        .or_else(|| worker.get("completionTarget"))
        .and_then(Value::as_str);
    if launch_kind == kind && launch_target == Some(target) && worker["hasContinuation"] != true {
        return Some(target.to_owned());
    }

    let scope = &worker["turnScope"];
    if scope["kind"] == kind && scope["target"] == target {
        return Some(target.to_owned());
    }
    if let Some(scope) = manual.and_then(|m| m.get("scope"))
        && scope["kind"] == kind
        && scope["target"] == target
        && nonempty(&scope["evidence"])
    {
        return Some(target.to_owned());
    }

    None
}

fn git(path: &Path, args: &[&str]) -> Option<String> {
    let mut command_args = vec![
        "GIT_CONFIG_NOSYSTEM=1",
        "GIT_CONFIG_GLOBAL=/dev/null",
        "GIT_OPTIONAL_LOCKS=0",
        "git",
        "-c",
        "core.fsmonitor=false",
        "-C",
        path.to_str()?,
    ];
    command_args.extend_from_slice(args);
    crate::command("env", &command_args, None, 10)
        .ok()
        .map(|s| s.trim_end_matches('\n').to_owned())
}
fn checkout(entry: &Value, key: &str, cwd: &str) -> Option<PathBuf> {
    static REPO: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\A[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+\z").expect("valid repo regex")
    });

    let path = std::fs::canonicalize(cwd).ok()?;
    let home = std::env::var_os("HOME")?;
    let root = std::fs::canonicalize(PathBuf::from(home).join(".codex/worktrees")).ok()?;
    if !path.starts_with(&root) || path == root || !path.join(".git").is_file() {
        return None;
    }

    let repo = entry["implementation_repo"].as_str().or_else(|| {
        key.strip_prefix("gh:")
            .and_then(|s| s.split_once('#'))
            .map(|(r, _)| r)
    })?;
    if !REPO.is_match(repo) {
        return None;
    }

    let origin = git(&path, &["remote", "get-url", "origin"])?;
    let allowed = [
        format!("https://github.com/{repo}"),
        format!("https://github.com/{repo}.git"),
        format!("git@github.com:{repo}"),
        format!("git@github.com:{repo}.git"),
        format!("ssh://git@github.com/{repo}"),
        format!("ssh://git@github.com/{repo}.git"),
    ];
    if !allowed.contains(&origin)
        || std::fs::canonicalize(git(&path, &["rev-parse", "--show-toplevel"])?).ok()? != path
    {
        return None;
    }

    Some(path)
}

pub(crate) fn local_target(entry: &Value, key: &str, worker: &Value) -> Option<Value> {
    let path = checkout(entry, key, worker["cwd"].as_str()?)?;
    let head = git(&path, &["rev-parse", "HEAD"])?;
    if !SHA.is_match(&head)
        || !git(&path, &["status", "--porcelain", "--untracked-files=no"])?.is_empty()
    {
        return None;
    }

    Some(json!({"url":null,"head":head}))
}

pub(crate) fn completion_evidence(
    entry: &Value,
    key: &str,
    worker: &Value,
    commit: &Value,
) -> Option<Value> {
    if worker["completionTarget"] != "implementation"
        || entry
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("implementation")
            != "implementation"
    {
        return None;
    }

    let cwd = worker["cwd"].as_str()?;
    let commit = commit.as_str().filter(|s| SHA.is_match(s))?;
    let created = worker["createdAt"].as_f64()?;
    let started = worker["turnStartedAt"].as_f64()?;
    let finished = worker["reportAt"].as_f64()?;
    let path = checkout(entry, key, cwd)?;
    let git = |args: &[&str]| git(&path, args);
    if git(&["rev-parse", "HEAD"])? != commit
        || !git(&["status", "--porcelain", "--untracked-files=normal"])?.is_empty()
    {
        return None;
    }

    let branch = git(&["branch", "--show-current"])?;
    if branch.is_empty() {
        return None;
    }

    let log = git(&[
        "reflog",
        "show",
        "--date=unix",
        "--format=%H%x09%gD%x09%gs",
        "HEAD",
    ])?;
    let rows: Vec<Vec<&str>> = log
        .lines()
        .rev()
        .map(|line| line.splitn(3, '\t').collect())
        .collect();
    if rows.is_empty() || rows.iter().any(|r| r.len() != 3) {
        return None;
    }

    let time = |s: &str| {
        s.strip_prefix("HEAD@{")?
            .strip_suffix('}')?
            .parse::<f64>()
            .ok()
    };
    let base = rows[0][0];
    if !SHA.is_match(base)
        || !rows[0][2].is_empty()
        || (time(rows[0][1])? - created).abs() > 300.0
        || base == commit
    {
        return None;
    }

    let switches: Vec<_> = rows
        .iter()
        .skip(1)
        .filter(|r| r[2].starts_with("checkout:"))
        .collect();
    if switches.len() != 1
        || switches[0][0] != base
        || switches[0][2] != format!("checkout: moving from {base} to {branch}")
    {
        return None;
    }

    let row = rows
        .iter()
        .skip(1)
        .rfind(|r| r[0] == commit && r[2].starts_with("commit"))?;
    let at = time(row[1])?;
    if at < started - 1.0 || at > finished + 1.0 {
        return None;
    }

    git(&["merge-base", "--is-ancestor", base, commit])?;

    Some(
        json!({"checkout":path,"commit":commit,"base":base,"source":"worktree-reflog","worker":worker["thread"],"turn":worker["turnId"],"turnStartedAt":started,"reportAt":finished,"continuationCount":worker.get("continuationCount").cloned().unwrap_or_else(|| json!(0))}),
    )
}

pub(crate) fn valid_questions(questions: &Value) -> bool {
    static ID: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\A[A-Za-z0-9_-]{1,128}\z").expect("valid id regex"));

    let Some(questions) = questions.as_array().filter(|a| a.len() <= 50) else {
        return false;
    };
    let mut ids = HashSet::new();
    for q in questions {
        let Some(id) = q["id"].as_str() else {
            return false;
        };
        let Some(body) = q["text"].as_str() else {
            return false;
        };
        let reason = q.get("reason").map_or(Some(""), Value::as_str);
        if !ID.is_match(id)
            || !ids.insert(id)
            || !one_of(&q["kind"], &["decision", "action"])
            || body.trim().is_empty()
            || body.chars().count() > 2000
            || reason.is_none_or(|s| s.chars().count() > 4000)
            || !q["notify"].is_boolean()
            || (q["kind"] == "decision" && q["notify"] != true)
            || !q
                .get("recipient")
                .is_none_or(|v| one_of(v, &["person", "coordinator", "unknown"]))
        {
            return false;
        }

        let options = match q.get("options") {
            None => &[][..],
            Some(v) => match v.as_array() {
                Some(a) => a.as_slice(),
                None => return false,
            },
        };
        if options.len() > 20 || (q["kind"] == "action" && !options.is_empty()) {
            return false;
        }

        let mut labels = HashSet::new();
        for opt in options {
            let Some(label) = opt["text"].as_str() else {
                return false;
            };
            if !opt.as_object().is_some_and(|m| {
                m.keys()
                    .all(|k| matches!(k.as_str(), "text" | "kind" | "recommended" | "reason"))
            }) || label.trim().is_empty()
                || matches!(label.trim(), "__other__" | "__hold__")
                || label.chars().count() > 1000
                || !labels.insert(label.trim())
                || !opt
                    .get("kind")
                    .is_none_or(|v| one_of(v, &["choice", "hold"]))
                || !opt.get("recommended").is_none_or(Value::is_boolean)
                || opt
                    .get("reason")
                    .map_or(Some(""), Value::as_str)
                    .is_none_or(|s| s.chars().count() > 2000)
            {
                return false;
            }
        }
    }
    true
}

pub(crate) fn legacy_question(body: &str, kind: &str, reason: &str) -> Value {
    json!({"id":"legacy","kind":if kind.is_empty() {"decision"} else {kind},"text":body,"reason":reason,"options":[],"notify":true,"recipient":"unknown"})
}

pub(crate) fn result_record(report: &str) -> Option<Value> {
    let mut lines = report
        .lines()
        .filter_map(|line| line.strip_prefix("朝報結果: ").filter(|s| !s.is_empty()));
    let value: Value = serde_json::from_str(lines.next()?).ok()?;
    if lines.next().is_some()
        || !value.is_object()
        || (!value["outcome"].is_null()
            && !one_of(&value["outcome"], &["completed", "stopped", "unknown"]))
        || !["outcome", "question", "questions", "scope"]
            .iter()
            .any(|k| value.get(k).is_some())
    {
        return None;
    }
    if !value["question"].is_null() && !nonempty(&value["question"]) {
        return None;
    }

    let scope = &value["scope"];
    if !scope.is_null()
        && (!one_of(&scope["kind"], &["research", "implementation"])
            || !one_of(&scope["target"], &["implementation", "draft_pr"])
            || !nonempty(&scope["evidence"]))
    {
        return None;
    }
    if !value["questionKind"].is_null() && !one_of(&value["questionKind"], &["decision", "action"])
    {
        return None;
    }
    if value.get("questions").is_some_and(|q| !valid_questions(q)) {
        return None;
    }

    let tests = &value["tests"];
    if !tests.is_null()
        && (!one_of(&tests["status"], &["passed", "failed", "not_run"])
            || !nonempty(&tests["evidence"]))
    {
        return None;
    }
    if value["outcome"] == "stopped" && !nonempty(&value["reason"]) {
        return None;
    }

    Some(value)
}

pub(crate) fn assess(
    entry: &Value,
    key: &str,
    worker: &Value,
    record: &Value,
    previous: Option<&Value>,
) -> Option<Value> {
    static ABBREV: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\b[0-9a-f]{7,40}\b").expect("valid commit regex"));

    if worker["turn"] != "completed"
        || one_of(&worker["status"], &["active", "inProgress"])
        || worker["turnId"].is_null()
        || !record.is_object()
    {
        return None;
    }

    let question = || -> Value {
        if record.get("question").is_some() {
            json!({"question":record["question"],"questionKind":record["questionKind"]})
        } else {
            json!({})
        }
    };
    let merge = |mut result: Value| -> Value {
        if let (Some(out), Some(q)) = (result.as_object_mut(), question().as_object()) {
            for (k, v) in q {
                out.insert(k.clone(), v.clone());
            }
        }

        result
    };
    if nonempty(&entry["pr"]) && record["outcome"] != "stopped" {
        return Some(question());
    }
    if record["outcome"].is_null() || record["outcome"] == "unknown" {
        return Some(merge(
            json!({"completion":"unknown","completionReason":"到達点を確認できません"}),
        ));
    }
    if record["outcome"] == "stopped" {
        return Some(merge(
            json!({"completion":"stopped","completionReason":record["reason"]}),
        ));
    }

    let commit = &record["commit"];
    let mut proof = completion_evidence(entry, key, worker, commit);
    let prior_turn = &worker["previousTurn"];
    if proof.is_none()
        && commit.as_str().is_some_and(|c| {
            SHA.is_match(c)
                && ABBREV
                    .find_iter(prior_turn["report"].as_str().unwrap_or_default())
                    .any(|m| c.starts_with(m.as_str()))
        })
    {
        let mut old_worker = worker.clone();
        old_worker["turnId"] = prior_turn["id"].clone();
        old_worker["turnStartedAt"] = prior_turn["startedAt"].clone();
        old_worker["reportAt"] = prior_turn["completedAt"].clone();
        proof = completion_evidence(entry, key, &old_worker, commit);
    }
    let prior = previous.map(|p| &p["evidence"]);
    if proof.is_none()
        && let (Some(prior), Some(cwd)) = (prior, worker["cwd"].as_str())
        && prior["worker"] == worker["thread"]
        && prior["commit"] == *commit
        && worker["completionTarget"] == "implementation"
        && std::fs::canonicalize(cwd)
            .ok()
            .and_then(|p| p.to_str().map(str::to_owned))
            .as_deref()
            == prior["checkout"].as_str()
    {
        let mut old_worker = worker.clone();
        old_worker["turnId"] = prior["turn"].clone();
        old_worker["turnStartedAt"] = prior["turnStartedAt"].clone();
        old_worker["reportAt"] = prior["reportAt"].clone();
        proof = completion_evidence(entry, key, &old_worker, commit);
    }
    let Some(proof) = proof else {
        return Some(merge(
            json!({"completion":"unknown","completionReason":"コミットの到達を照合できません"}),
        ));
    };
    if record["tests"]["status"] != "passed" {
        return Some(merge(
            json!({"completion":"unknown","completionReason":"コミット済み・テスト結果の根拠を確認できません","evidence":proof}),
        ));
    }

    Some(merge(
        json!({"completion":"verified","completionReason":format!("コミット確認済み {}", &proof["commit"].as_str().unwrap_or_default()[..12]),"evidence":proof,"testEvidence":record["tests"]["evidence"]}),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_invalid_and_duplicate_keys_and_dependencies() {
        let item = json!({"key":"gh:org/repo#1","group":"g","title":"t","summary":"s"});
        let mut report = json!({"reportThread":"thread","items":[item]});

        assert!(validate_report(&report).is_ok());

        report["items"][0]["dependencies"] = json!(["gh:org/repo#1"]);

        assert!(validate_report(&report).is_err());

        report["items"] = json!([item, item]);

        assert!(validate_report(&report).is_err());
        assert!(item_file(Path::new("/tmp"), "../escape").is_err());
    }

    #[test]
    fn matches_issue_reference_and_validates_result() {
        assert!(task_matches(
            "gh:a/b#42",
            &json!("42"),
            &json!(["https://github.com/a/b/issues/42"])
        ));
        assert!(!task_matches("gh:a/b#42", &json!("42"), &json!([])));
        assert!(result_record("朝報結果: {\"outcome\":\"stopped\"}").is_none());
        assert!(
            result_record("朝報結果: {\"outcome\":\"stopped\",\"reason\":\"blocked\"}").is_some()
        );
        assert!(result_record("朝報結果: {}\n朝報結果: {}").is_none());
    }

    #[test]
    fn questions_require_unique_ids_and_decision_notification() {
        let q = json!({"id":"a","kind":"decision","text":"choose","notify":true});

        assert!(valid_questions(&json!([q])));
        assert!(!valid_questions(&json!([q, q])));
        assert!(!valid_questions(
            &json!([{"id":"a","kind":"decision","text":"choose","notify":false}])
        ));
    }

    #[test]
    fn incomplete_worker_and_unverified_commit_stay_unknown() {
        let entry = json!({});
        let record = json!({"outcome":"completed","commit":"a".repeat(40),"tests":{"status":"passed","evidence":"test"}});

        assert!(assess(&entry, "manual:a", &json!({}), &record, None).is_none());

        let worker = json!({"turn":"completed","turnId":"turn","status":"idle"});

        assert_eq!(
            assess(&entry, "manual:a", &worker, &record, None).expect("result")["completion"],
            "unknown"
        );
    }
}

#[cfg(test)]
mod scope_tests {
    use super::*;

    #[test]
    fn continuation_requires_matching_scope_or_explicit_evidence() {
        let entry = json!({"kind":"implementation","completion_target":"draft_pr"});
        let worker =
            json!({"launchKind":"implementation","launchTarget":"draft_pr","hasContinuation":true});

        assert!(completion_scope(&entry, &worker, None).is_none());

        let manual =
            json!({"scope":{"kind":"implementation","target":"draft_pr","evidence":"確認済み"}});

        assert_eq!(
            completion_scope(&entry, &worker, Some(&manual)).as_deref(),
            Some("draft_pr")
        );

        let wrong = json!({"scope":{"kind":"implementation","target":"implementation","evidence":"確認済み"}});

        assert!(completion_scope(&entry, &worker, Some(&wrong)).is_none());
    }

    #[test]
    fn rejects_duplicate_prs_and_invalid_question_options() {
        let mut report = json!({"reportThread":"thread","items":[],"prGraph":[
            {"url":"https://github.com/a/b/pull/1"},
            {"url":"https://github.com/a/b/pull/1"}
        ]});

        assert!(validate_report(&report).is_err());

        report["prGraph"].as_array_mut().expect("graph").pop();

        assert!(validate_report(&report).is_ok());

        let q = json!({"id":"a","kind":"action","text":"do","notify":true,"options":[{"text":"choice"}]});

        assert!(!valid_questions(&json!([q])));
    }
}
