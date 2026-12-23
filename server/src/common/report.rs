#![allow(dead_code, reason = "入力形式だけを検査するフィールドも宣言する")]

use std::collections::{HashMap, HashSet};

use anyhow::{Context, Result, ensure};
use regex::Regex;
use serde::{
    Deserialize, Deserializer,
    de::{Error, IntoDeserializer},
};
use serde_json::Value;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

// 通常の構造体は配列も受け取るため、flatten でマップに限定する。
#[derive(Deserialize, Default)]
struct Object<T> {
    #[serde(flatten)]
    fields: T,
}

#[derive(Deserialize, Eq, Hash, PartialEq)]
#[serde(try_from = "String")]
struct NonBlank(String);

impl TryFrom<String> for NonBlank {
    type Error = &'static str;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        if value.trim().is_empty() {
            return Err("blank string");
        }

        Ok(Self(value))
    }
}

// 列挙型の別表現 {"person": null} は報告形式に含まれない。
fn string_enum<'de, D: Deserializer<'de>, T: Deserialize<'de>>(input: D) -> Result<T, D::Error> {
    T::deserialize(String::deserialize(input)?.into_deserializer())
}

fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    input: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(input).map(Some)
}

fn updated_at<'de, D: Deserializer<'de>>(input: D) -> Result<(), D::Error> {
    if let Some(value) = Option::<&str>::deserialize(input)? {
        OffsetDateTime::parse(value, &Rfc3339).map_err(D::Error::custom)?;
    }

    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Coverage {
    #[serde(default)]
    parent_tasks: String,
}

#[derive(Deserialize, Eq, Hash, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Identity {
    parent_thread_id: NonBlank,
    generation: NonBlank,
    task_id: NonBlank,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Task {
    identity: Object<Identity>,
    title: NonBlank,
    group: NonBlank,
    goal: NonBlank,
    progress: NonBlank,
    #[serde(deserialize_with = "updated_at")]
    updated_at: (),
    blocker: Option<String>,
    #[serde(deserialize_with = "string_enum")]
    next_actor: Actor,
    artifacts: Vec<String>,
    validation: Vec<String>,
    completion: Object<Completion>,
    research_result: Option<Object<ResearchResult>>,
    #[serde(default)]
    coverage: HashMap<String, String>,
    questions: Vec<Object<Question>>,
    pull_requests: Vec<Object<PullRequest>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Actor {
    Person,
    Coordinator,
    Worker,
    None,
    Unknown,
}

#[derive(Deserialize)]
struct Completion {
    #[serde(deserialize_with = "string_enum")]
    target: Target,
    claimed: NonBlank,
    verified: bool,
    reason: Option<String>,
    evidence: Option<Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Target {
    Research,
    Implementation,
    DraftPr,
    Merge,
    Unknown,
}

#[derive(Deserialize)]
struct ResearchResult {
    conclusion: NonBlank,
    evidence: Vec<String>,
}

#[derive(Deserialize)]
struct Question {
    id: NonBlank,
    text: NonBlank,
    #[serde(default)]
    reason: String,
    #[serde(deserialize_with = "string_enum")]
    kind: Kind,
    #[serde(deserialize_with = "string_enum")]
    recipient: Recipient,
    #[serde(default)]
    options: Vec<Object<QuestionOption>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Kind {
    Decision,
    Action,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Recipient {
    Person,
    Coordinator,
}

#[derive(Deserialize)]
struct QuestionOption {
    text: NonBlank,
    #[serde(default)]
    reason: String,
    #[serde(default)]
    recommended: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PullRequest {
    url: NonBlank,
    #[serde(default)]
    title: String,
    #[serde(default)]
    error: String,
    #[serde(default)]
    title_stale: bool,
    #[serde(default)]
    stale: bool,
    #[serde(default)]
    snapshot: Object<Snapshot>,
    #[serde(default, deserialize_with = "present")]
    branches: Option<Object<Branches>>,
    #[serde(default, deserialize_with = "present")]
    stage: Option<Object<Stage>>,
    #[serde(default)]
    depends_on: Vec<String>,
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct Snapshot {
    state: String,
    head: String,
    base: String,
    merge: String,
    ci: String,
    review_decision: String,
    draft: bool,
    ci_stale: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Branches {
    base_repository: NonBlank,
    head_repository: NonBlank,
    base_name: NonBlank,
    head_name: NonBlank,
    #[serde(default)]
    title: String,
}

#[derive(Deserialize)]
struct Stage {
    head: NonBlank,
    label: NonBlank,
}

pub(super) fn validate(report: &Value) -> Result<()> {
    ensure!(report["version"] == 1, "invalid version");
    let tasks = report["tasks"].as_array().context("invalid tasks")?;
    if let Some(coverage) = report.get("coverage") {
        Object::<Coverage>::deserialize(coverage)?;
    }
    let pr_url =
        Regex::new(r"\Ahttps://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/pull/[1-9][0-9]*\z")?;
    let mut identities = HashSet::new();
    let mut prs = HashMap::new();
    for raw in tasks {
        let task = Object::<Task>::deserialize(raw)?.fields;
        ensure!(
            identities.insert(task.identity.fields),
            "duplicate identity"
        );
        let completion = task.completion.fields;
        ensure!(
            !matches!(completion.target, Target::Unknown) || !completion.verified,
            "unknown target cannot be verified"
        );
        ensure!(
            completion
                .evidence
                .is_none_or(|v| v.is_object() || v.is_array()),
            "invalid completion evidence"
        );
        let mut ids = HashSet::new();
        for question in task.questions {
            ensure!(ids.insert(question.fields.id), "duplicate question");
        }
        for (index, Object { fields: pr }) in task.pull_requests.into_iter().enumerate() {
            ensure!(pr_url.is_match(&pr.url.0), "invalid pull request URL");
            let key = pr.url.0.to_ascii_lowercase();
            // 未知の項目や省略の違いも比較するため、元の JSON を使う。
            let original = &raw["pullRequests"][index];
            if let Some((previous, _)) = prs.insert(key, (original, pr.depends_on)) {
                ensure!(previous == original, "inconsistent pull request");
            }
        }
    }
    for (url, (_, dependencies)) in &prs {
        for dep in dependencies {
            let key = dep.to_ascii_lowercase();
            ensure!(prs.contains_key(&key) && key != *url, "invalid dependency");
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn fixture() -> Result<Value> {
        Ok(serde_json::from_str(include_str!(
            "../../../tests/fixtures/common-report/report.json"
        ))?)
    }

    #[test]
    fn reject_alternate_serde_representations_and_explicit_nulls() -> Result<()> {
        for (pointer, value) in [
            ("/nextActor", json!({"person": null})),
            ("/questions/0/kind", json!({"decision": null})),
            ("/questions/0/options", Value::Null),
            ("/pullRequests/0/snapshot", json!([])),
            ("/pullRequests/0/title", Value::Null),
            ("/title", json!(" \t")),
        ] {
            let mut report = fixture()?;
            *report["tasks"][0]
                .pointer_mut(pointer)
                .context("fixture field")? = value;

            assert!(validate(&report).is_err(), "{pointer}");
        }
        let mut report = fixture()?;
        report["tasks"][0]["pullRequests"][0]["branches"] = Value::Null;

        assert!(validate(&report).is_err());

        Ok(())
    }

    #[test]
    fn duplicate_pull_requests_must_match_including_unknown_fields() -> Result<()> {
        let mut report = fixture()?;
        let mut second = report["tasks"][0].clone();
        second["identity"]["taskId"] = json!("other");
        report["tasks"]
            .as_array_mut()
            .context("tasks")?
            .push(second);
        validate(&report)?;
        report["tasks"][1]["pullRequests"][0]["extra"] = json!(true);

        assert!(validate(&report).is_err());

        Ok(())
    }
}
