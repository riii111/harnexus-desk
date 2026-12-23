use std::process::Stdio;
use std::time::Duration;

use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use tokio::io::AsyncWriteExt;

async fn crew(operation: &str, input: &Value) -> Result<Value> {
    tokio::time::timeout(Duration::from_secs(60), async {
        let mut child = tokio::process::Command::new("harnexus-crew")
            .arg(operation)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()?;

        child
            .stdin
            .take()
            .context("stdin")?
            .write_all(input.to_string().as_bytes())
            .await?;
        let output = child.wait_with_output().await?;
        ensure!(output.status.success(), "Crew response unavailable");
        ensure!(output.stdout.len() <= 1_000_000, "Crew response too large");

        Ok(serde_json::from_slice(&output.stdout)?)
    })
    .await?
}

pub(crate) fn future(value: &Value) -> bool {
    value
        .as_str()
        .and_then(|v| OffsetDateTime::parse(v, &Rfc3339).ok())
        .is_some_and(|v| v > OffsetDateTime::now_utc())
}

pub(crate) fn response_kind<'a>(
    snapshot: &Value,
    response: &'a Value,
    draft: bool,
    retry: bool,
) -> Option<(&'static str, &'a str)> {
    let fields = response.as_object()?;
    match response["kind"].as_str()? {
        "answer" if fields.len() == 3 => {
            let id = response["questionId"].as_str()?;
            let question = snapshot["questions"]
                .as_array()?
                .iter()
                .find(|q| q["id"] == id)?;
            if (question["consumed"] != false && !retry)
                || !future(&question["expiresAt"])
                || !(question["options"]
                    .as_array()
                    .is_some_and(|options| options.contains(&response["option"]))
                    || (draft && response["option"] == ""))
            {
                return None;
            }

            Some(("answer", id))
        }
        "consultation"
            if fields.len() == 2
                && response["text"].as_str().is_some_and(|s| {
                    (draft || !s.trim().is_empty()) && s.trim().encode_utf16().count() <= 64_000
                }) =>
        {
            Some(("consultation", ""))
        }
        _ => None,
    }
}

pub(crate) async fn registration(task: &Value) -> Result<Value> {
    let identity = &task["identity"];
    let result = crew("desk-get", identity).await?;
    if matches!(
        result["status"].as_str(),
        Some("unregistered" | "expired" | "stopped" | "stale")
    ) {
        return Ok(json!({"status": result["status"]}));
    }

    ensure!(
        result["status"] == "registered",
        "invalid registration status"
    );
    for name in ["parentThreadId", "generation", "taskId"] {
        ensure!(
            result[name] == identity[name],
            "registration identity mismatch"
        );
    }
    ensure!(
        result["workerThreadId"]
            .as_str()
            .is_some_and(|s| !s.is_empty()),
        "invalid worker"
    );
    ensure!(
        result["revision"].as_str().is_some_and(|s| !s.is_empty()),
        "invalid snapshot revision"
    );
    ensure!(
        result["reportRevision"].as_u64().is_some(),
        "invalid report revision"
    );
    ensure!(future(&result["expiresAt"]), "registration expired");
    let questions = result["questions"]
        .as_array()
        .context("invalid registration questions")?;
    let reported = task["questions"]
        .as_array()
        .context("invalid report questions")?;
    let mut ids = std::collections::HashSet::new();
    for question in questions {
        let id = question["id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .context("invalid question id")?;
        ensure!(ids.insert(id), "duplicate question");
        ensure!(question["consumed"].is_boolean(), "invalid consumption");
        ensure!(
            question["expiresAt"]
                .as_str()
                .and_then(|v| OffsetDateTime::parse(v, &Rfc3339).ok())
                .is_some(),
            "invalid question expiry"
        );
        let report = reported
            .iter()
            .find(|q| q["id"] == id)
            .context("question missing")?;
        ensure!(
            report["recipient"] == "person" && report["text"] == question["text"],
            "question mismatch"
        );
        let options = question["options"].as_array().context("invalid options")?;
        let report_options = report["options"].as_array().context("missing options")?;
        ensure!(
            !options.is_empty() && options.len() == report_options.len(),
            "option mismatch"
        );
        ensure!(
            options
                .iter()
                .zip(report_options)
                .all(|(a, b)| a.as_str().is_some_and(|s| !s.is_empty()) && a == &b["text"]),
            "option mismatch"
        );
        let mut unique = std::collections::HashSet::new();
        ensure!(
            options
                .iter()
                .all(|option| option.as_str().is_some_and(|value| unique.insert(value))),
            "duplicate options"
        );
    }

    Ok(result)
}

pub(crate) async fn outcome(operation: &str, input: &Value) -> Result<String> {
    ensure!(
        matches!(operation, "desk-send" | "desk-status"),
        "invalid operation"
    );
    let result = crew(operation, input).await?;
    for field in ["parentThreadId", "generation", "eventId"] {
        ensure!(result[field] == input[field], "delivery identity mismatch");
    }
    let outcome = result["outcome"].as_str().context("missing outcome")?;
    ensure!(
        matches!(outcome, "done" | "pending" | "unknown" | "not_sent")
            || (operation == "desk-status" && outcome == "not_recorded"),
        "invalid outcome"
    );

    Ok(outcome.to_owned())
}
