use std::collections::{HashMap, HashSet};
use std::time::Duration;

use anyhow::{Result, ensure};
use serde_json::{Value, json};
use tokio::{process::Command, task::JoinSet, time::timeout};

use super::revision;

async fn states(url: &str, head: &str) -> Option<Vec<String>> {
    let output = Command::new("gh-loupe")
        .args([
            "pr",
            "checks",
            url,
            "--wait",
            "--head",
            head,
            "--wait-timeout",
            "4",
        ])
        .kill_on_drop(true)
        .output()
        .await
        .ok()?;
    let (bytes, status) = match output.status.code()? {
        0 => (output.stdout, "passed"),
        3 => (output.stderr, "failed"),
        _ => return None,
    };
    let result: Value = serde_json::from_slice(&bytes).ok()?;
    let data = &result["data"];
    if result["schemaVersion"] != 1
        || data["head"] != head
        || data["status"] != status
        || !data["errors"].is_null()
    {
        return None;
    }

    let conclusions: Vec<String> = data["checks"]
        .as_array()?
        .iter()
        .map(|check| check["state"].as_str().map(str::to_owned))
        .collect::<Option<_>>()?;

    if status == "failed" && conclusions.iter().all(|state| state == "SUCCESS") {
        return None;
    }

    Some(conclusions)
}

fn targets(task: &Value) -> impl Iterator<Item = (&str, &str)> {
    task["pullRequests"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|pull| {
            let url = pull["url"].as_str()?;
            let snapshot = &pull["snapshot"];
            let head = snapshot["head"].as_str()?;
            if snapshot["state"] != "OPEN"
                || head.len() != 40
                || !head.bytes().all(|b| b.is_ascii_hexdigit())
            {
                return None;
            }

            let rows = task["observations"].as_array()?;

            // 集計の成功数はスキップを含むため、成功候補だけ個別の結果を取得する。
            rows.iter()
                .any(|row| {
                    let pr = &row["observation"]["pr"];
                    let all = &pr["allChecks"];

                    row["url"] == url
                        && pr["head"] == head
                        && all["total"].as_u64().is_some_and(|n| n > 0)
                        && all["total"] == all["passed"]
                })
                .then_some((url, head))
        })
}

pub(super) async fn enrich(report: &mut Value) -> Result<()> {
    let Some(tasks) = report["tasks"].as_array_mut() else {
        anyhow::bail!("invalid tasks")
    };
    let mut targets = tasks
        .iter()
        .flat_map(targets)
        .collect::<HashSet<_>>()
        .into_iter();
    let mut results = HashMap::new();
    let mut jobs = JoinSet::new();

    let _ = timeout(Duration::from_secs(6), async {
        loop {
            for (url, head) in targets.by_ref().take(5 - jobs.len()) {
                let url = url.to_owned();
                let head = head.to_owned();

                jobs.spawn(async move {
                    let checks = states(&url, &head).await?;

                    Some((url, json!({"head":head,"states":checks})))
                });
            }
            let Some(job) = jobs.join_next().await else {
                break;
            };
            if let Ok(Some((url, checks))) = job {
                results.insert(url, checks);
            }
        }
    })
    .await;

    drop(targets);
    for task in tasks {
        let mut changed = false;
        for pull in task["pullRequests"].as_array_mut().into_iter().flatten() {
            if let Some(checks) = pull["url"].as_str().and_then(|url| results.get(url)) {
                ensure!(
                    checks["head"] == pull["snapshot"]["head"],
                    "inconsistent head"
                );
                pull["runChecks"] = checks.clone();
                changed = true;
            }
        }
        if changed {
            task["revision"] = json!(revision(task)?);
        }
    }

    Ok(())
}
