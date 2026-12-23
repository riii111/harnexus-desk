use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex};

use anyhow::{Context, Result, bail, ensure};
use axum::{
    Json, Router,
    body::to_bytes,
    extract::{Request, State},
    http::{Method, StatusCode, header},
    response::{Html, IntoResponse, Response},
};
use serde_json::{Value, json};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use tokio::net::TcpListener;
use uuid::Uuid;

use crate::{RUNTIME, http};

#[derive(Clone)]
pub(crate) struct Preview {
    pub(crate) snapshot: Value,
    pub(crate) selected: Option<Vec<String>>,
    pub(crate) reservations: HashMap<String, Value>,
    pub(crate) operations: HashMap<String, Operation>,
}

#[derive(Clone)]
pub(crate) struct Operation {
    kind: &'static str,
    input: Value,
    result: Value,
}

fn text<'a>(value: &'a Value, name: &str) -> Result<&'a str> {
    value[name]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .with_context(|| format!("invalid {name}"))
}

fn array<'a>(value: &'a Value, name: &str) -> Result<&'a Vec<Value>> {
    value[name]
        .as_array()
        .with_context(|| format!("invalid {name}"))
}

fn strings(value: &Value, name: &str) -> Result<Vec<String>> {
    array(value, name)?
        .iter()
        .map(|item| {
            item.as_str()
                .filter(|s| !s.trim().is_empty())
                .map(str::to_owned)
                .with_context(|| format!("invalid {name}"))
        })
        .collect()
}

fn time(value: &Value, name: &str) -> Result<OffsetDateTime> {
    Ok(OffsetDateTime::parse(text(value, name)?, &Rfc3339)?)
}

fn integer(value: &Value, name: &str) -> Result<u64> {
    value[name]
        .as_u64()
        .with_context(|| format!("invalid {name}"))
}

pub(crate) fn validate_snapshot(snapshot: &Value) -> Result<()> {
    let slot = &snapshot["slot"];
    text(slot, "id")?;
    ensure!(
        time(slot, "startsAt")? < time(slot, "endsAt")?,
        "invalid slot"
    );
    ensure!(
        time(slot, "endsAt")? <= time(slot, "expiresAt")?,
        "invalid expiry"
    );
    ensure!(integer(slot, "limit")? > 0, "invalid limit");
    integer(slot, "maxContinuations")?;
    ensure!(
        integer(slot, "running")?.saturating_add(integer(slot, "usedNotRunning")?)
            <= integer(slot, "limit")?,
        "invalid occupancy"
    );
    let mut keys = std::collections::HashSet::new();
    let mut identities = std::collections::HashSet::new();
    let key_pattern = regex::Regex::new(
        r"^(?:gh:[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+#[1-9][0-9]*|manual:[a-z0-9-]+)$",
    )?;
    for item in array(snapshot, "candidates")? {
        let key = text(item, "key")?;
        ensure!(
            key_pattern.is_match(key) && keys.insert(key),
            "invalid or duplicate candidate"
        );
        let expected = key
            .strip_prefix("gh:")
            .map(str::to_owned)
            .or_else(|| key.strip_prefix("manual:").map(|v| format!("manual/{v}")))
            .context("invalid key")?;
        ensure!(text(item, "taskId")? == expected, "invalid taskId");
        let candidate_identities = strings(item, "identities")?;
        ensure!(
            candidate_identities.iter().any(|id| id == key),
            "missing identity"
        );
        for id in candidate_identities {
            ensure!(
                key_pattern.is_match(&id) && identities.insert(id),
                "invalid or duplicate identity"
            );
        }
        text(item, "task")?;
        let grant = &item["grant"];
        text(grant, "purpose")?;
        text(grant, "scope")?;
        for field in ["repositories", "issues", "operations"] {
            strings(grant, field)?;
        }
        let targets = strings(item, "targets")?;
        ensure!(
            !targets.is_empty()
                && targets
                    .iter()
                    .all(|v| ["research", "implementation", "draft_pr"].contains(&v.as_str())),
            "invalid targets"
        );
    }
    Ok(())
}

fn exact_fields(value: &Value, fields: &[&str]) -> Result<()> {
    let object = value.as_object().context("invalid input")?;
    ensure!(
        object.len() == fields.len() && fields.iter().all(|f| object.contains_key(*f)),
        "invalid input fields"
    );
    Ok(())
}

impl Preview {
    fn retry(&self, id: &str, kind: &str, input: &Value) -> Result<Option<Value>> {
        let Some(operation) = self.operations.get(id) else {
            return Ok(None);
        };
        ensure!(
            operation.kind == kind && operation.input == *input,
            "operation_conflict"
        );
        let status = self.status(&json!({"operationId":id}))?;
        let mut result = operation.result.clone();
        result["status"] = status["status"].clone();
        Ok(Some(result))
    }

    fn available(&self) -> u64 {
        let slot = &self.snapshot["slot"];
        slot["limit"]
            .as_u64()
            .unwrap_or(0)
            .saturating_sub(slot["running"].as_u64().unwrap_or(0))
            .saturating_sub(slot["usedNotRunning"].as_u64().unwrap_or(0))
    }

    pub(crate) fn state(&self) -> Value {
        let candidates: Vec<_> = self.snapshot["candidates"].as_array().into_iter().flatten().map(|item| json!({
            "key": item["key"], "task": item["task"], "slotId": self.snapshot["slot"]["id"],
            "purpose": item["grant"]["purpose"], "scope": item["grant"]["scope"],
            "repositories": item["grant"]["repositories"], "issues": item["grant"]["issues"],
            "allowedOperations": item["grant"]["operations"], "targets": item["targets"],
            "reservation": self.reservations.get(item["key"].as_str().unwrap_or_default())
        })).collect();
        json!({"candidates":candidates,"selected":self.selected,"slot":self.snapshot["slot"],"available":self.available()})
    }

    pub(crate) fn select(&mut self, data: &Value) -> Result<Value> {
        exact_fields(data, &["keys"])?;
        ensure!(self.selected.is_none(), "selection already fixed");
        let keys = strings(data, "keys")?;
        let mut unique = std::collections::HashSet::new();
        ensure!(
            !keys.is_empty() && u64::try_from(keys.len())? <= self.available(),
            "invalid selection size"
        );
        for key in &keys {
            ensure!(
                unique.insert(key)
                    && self.snapshot["candidates"]
                        .as_array()
                        .context("invalid candidates")?
                        .iter()
                        .any(|v| v["key"] == *key),
                "invalid selection"
            );
        }
        self.selected = Some(keys);
        Ok(self.state())
    }

    pub(crate) fn propose(&mut self, data: &Value) -> Result<Value> {
        exact_fields(data, &["operationId", "key", "expectedRevision", "draft"])?;
        let operation_id = text(data, "operationId")?.to_owned();
        Uuid::parse_str(&operation_id)?;
        if let Some(result) = self.retry(&operation_id, "propose", data)? {
            return Ok(result);
        }
        let key = text(data, "key")?;
        ensure!(
            self.selected
                .as_ref()
                .is_some_and(|keys| keys.iter().any(|k| k == key)),
            "not selected"
        );
        let current = self.reservations.get(key);
        let revision = current.map_or(&Value::Null, |v| &v["revision"]);
        ensure!(&data["expectedRevision"] == revision, "revision_changed");
        if let Some(value) = current {
            ensure!(
                [
                    "awaiting_confirmation",
                    "parent_pending",
                    "ready",
                    "declined"
                ]
                .contains(&value["status"].as_str().unwrap_or_default()),
                "operation unavailable"
            );
        }
        let item = self.snapshot["candidates"]
            .as_array()
            .context("invalid candidates")?
            .iter()
            .find(|v| v["key"] == key)
            .context("invalid candidate")?;
        let draft = &data["draft"];
        exact_fields(
            draft,
            &[
                "startsAt",
                "endsAt",
                "expiresAt",
                "slotLimit",
                "continuationLimit",
                "target",
                "operations",
                "stopCondition",
            ],
        )?;
        let slot = &self.snapshot["slot"];
        let start = time(draft, "startsAt")?;
        let end = time(draft, "endsAt")?;
        let expiry = time(draft, "expiresAt")?;
        ensure!(
            time(slot, "startsAt")? <= start
                && start < end
                && end <= time(slot, "endsAt")?
                && end <= expiry
                && expiry <= time(slot, "expiresAt")?,
            "invalid time"
        );
        ensure!(
            integer(draft, "slotLimit")? == integer(slot, "limit")?,
            "invalid slot limit"
        );
        ensure!(
            integer(draft, "continuationLimit")? <= integer(slot, "maxContinuations")?,
            "invalid continuation limit"
        );
        let target = text(draft, "target")?;
        ensure!(
            strings(item, "targets")?.iter().any(|v| v == target),
            "invalid target"
        );
        let operations = strings(draft, "operations")?;
        let allowed = strings(&item["grant"], "operations")?;
        let unique: std::collections::HashSet<_> = operations.iter().collect();
        ensure!(
            !operations.is_empty()
                && unique.len() == operations.len()
                && operations.iter().all(|v| allowed.contains(v)),
            "invalid operations"
        );
        text(draft, "stopCondition")?;
        let reservation_id = current
            .and_then(|v| v["reservationId"].as_str())
            .map_or_else(|| Uuid::new_v4().to_string(), str::to_owned);
        let next = current.and_then(|v| v["sequence"].as_u64()).unwrap_or(0) + 1;
        let proposal = json!({"taskId":item["taskId"],"identities":item["identities"],"slotId":slot["id"],"startsAt":draft["startsAt"],"endsAt":draft["endsAt"],"expiresAt":draft["expiresAt"],"slotLimit":draft["slotLimit"],"continuationLimit":draft["continuationLimit"],"stopCondition":draft["stopCondition"],"target":target,"grant":{"purpose":item["grant"]["purpose"],"scope":item["grant"]["scope"],"repositories":item["grant"]["repositories"],"issues":item["grant"]["issues"],"operations":operations}});
        let request = json!({"operationId":operation_id,"reservationId":reservation_id,"expectedRevision":revision,"proposal":proposal});
        let result = json!({"operationId":operation_id,"reservationId":reservation_id,"revision":format!("mock-{next}"),"status":"awaiting_confirmation","sequence":next,"proposal":proposal,"request":request});
        self.operations.insert(
            operation_id,
            Operation {
                kind: "propose",
                input: data.clone(),
                result: result.clone(),
            },
        );
        self.reservations.insert(key.to_owned(), result.clone());
        Ok(result)
    }

    pub(crate) fn cancel(&mut self, data: &Value) -> Result<Value> {
        exact_fields(data, &["operationId", "key", "revision"])?;
        let operation_id = text(data, "operationId")?.to_owned();
        Uuid::parse_str(&operation_id)?;
        if let Some(result) = self.retry(&operation_id, "cancel", data)? {
            return Ok(result);
        }
        let key = text(data, "key")?;
        let current = self.reservations.get(key).context("not_found")?;
        ensure!(data["revision"] == current["revision"], "revision_changed");
        ensure!(
            [
                "awaiting_confirmation",
                "parent_pending",
                "ready",
                "declined",
                "consumed"
            ]
            .contains(&current["status"].as_str().unwrap_or_default()),
            "operation unavailable"
        );
        let sequence = current["sequence"].as_u64().context("invalid sequence")?;
        let status = if current["status"] == "consumed" {
            "stopped"
        } else {
            "cancelled"
        };
        let result = json!({"operationId":operation_id,"reservationId":current["reservationId"],"revision":current["revision"],"status":status,"sequence":sequence,"proposal":current["proposal"],"request":{"operationId":operation_id,"reservationId":current["reservationId"],"revision":current["revision"]}});
        self.operations.insert(
            operation_id,
            Operation {
                kind: "cancel",
                input: data.clone(),
                result: result.clone(),
            },
        );
        self.reservations.insert(key.to_owned(), result.clone());
        Ok(result)
    }

    fn status(&self, data: &Value) -> Result<Value> {
        let result = if data.get("operationId").is_some() {
            exact_fields(data, &["operationId"])?;
            let id = text(data, "operationId")?;
            let operation = &self.operations.get(id).context("not_found")?.result;
            let current = self
                .reservations
                .values()
                .find(|r| r["reservationId"] == operation["reservationId"])
                .context("not_found")?;
            let status = if operation["revision"] == current["revision"] {
                &current["status"]
            } else {
                &json!("unknown")
            };
            json!({"operationId":id,"reservationId":operation["reservationId"],"revision":operation["revision"],"status":status})
        } else {
            exact_fields(data, &["reservationId"])?;
            let id = text(data, "reservationId")?;
            let current = self
                .reservations
                .values()
                .find(|r| r["reservationId"] == id)
                .context("not_found")?;
            json!({"operationId":current["operationId"],"reservationId":id,"revision":current["revision"],"status":current["status"]})
        };
        Ok(result)
    }
}

#[derive(Clone)]
struct Server {
    host: String,
    prefix: String,
    preview: Arc<Mutex<Preview>>,
}

async fn handle(State(server): State<Server>, request: Request) -> Response {
    let denied = || StatusCode::FORBIDDEN.into_response();
    if !http::exactly(request.headers(), header::HOST, &server.host) {
        return denied();
    }
    let uri = request.uri().to_string();
    let Some(path) = uri.strip_prefix(&server.prefix) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if request.method() == Method::GET {
        return match path {
            "" => Html(include_str!("../static/reservation.html")).into_response(),
            "state" => server.preview.lock().map_or_else(
                |_| StatusCode::SERVICE_UNAVAILABLE.into_response(),
                |state| Json(state.state()).into_response(),
            ),
            _ => StatusCode::NOT_FOUND.into_response(),
        };
    }
    if request.method() != Method::POST
        || !http::exactly(
            request.headers(),
            header::ORIGIN,
            &format!("http://{}", server.host),
        )
        || !http::exactly(request.headers(), header::CONTENT_TYPE, "application/json")
    {
        return denied();
    }
    let action = path.to_owned();
    let Ok(body) = to_bytes(request.into_body(), 32768).await else {
        return denied();
    };
    let Ok(data) = serde_json::from_slice::<Value>(&body) else {
        return denied();
    };
    let Ok(mut preview) = server.preview.lock() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let result = match action.as_str() {
        "select" => preview.select(&data),
        "propose" => preview.propose(&data),
        "cancel" => preview.cancel(&data),
        "status" => preview.status(&data),
        _ => bail_response(),
    };
    match result {
        Ok(value) => Json(value).into_response(),
        Err(error) => (
            StatusCode::CONFLICT,
            Json(json!({"error":error.to_string()})),
        )
            .into_response(),
    }
}

fn bail_response() -> Result<Value> {
    bail!("not_found")
}

pub(crate) fn serve(path: &Path) -> Result<()> {
    let snapshot: Value = serde_json::from_slice(&fs::read(path)?)?;
    validate_snapshot(&snapshot)?;
    let preview = Arc::new(Mutex::new(Preview {
        snapshot,
        selected: None,
        reservations: HashMap::new(),
        operations: HashMap::new(),
    }));
    RUNTIME.block_on(async {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
        let host = listener.local_addr()?.to_string();
        let prefix = format!("{}/", http::token());
        http::announce(&format!("http://{host}{prefix}"))?;
        let router = Router::new()
            .fallback(handle)
            .with_state(Server {
                host,
                prefix,
                preview,
            })
            .layer(axum::middleware::map_response(|response: Response| async {
                http::secure(response)
            }));
        axum::serve(listener, router).await?;
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn preview() -> Result<Preview> {
        let snapshot: Value = serde_json::from_str(include_str!(
            "../../tests/fixtures/reservation-preview.json"
        ))?;
        validate_snapshot(&snapshot)?;
        Ok(Preview {
            snapshot,
            selected: None,
            reservations: HashMap::new(),
            operations: HashMap::new(),
        })
    }

    fn draft() -> Value {
        json!({"startsAt":"2030-01-01T06:00:00+09:00","endsAt":"2030-01-01T07:00:00+09:00","expiresAt":"2030-01-01T08:00:00+09:00","slotLimit":2,"continuationLimit":1,"target":"research","operations":["research"],"stopCondition":"調査完了"})
    }

    #[test]
    fn fixed_selection_and_trusted_proposal() -> Result<()> {
        let mut p = preview()?;
        assert!(
            p.select(&json!({"keys":["gh:org/repo#7", "manual:example"]}))
                .is_err()
        );
        assert!(p.select(&json!({"keys":["manual:other"]})).is_err());
        p.select(&json!({"keys":["gh:org/repo#7"]}))?;
        assert!(p.select(&json!({"keys":["manual:example"]})).is_err());
        assert!(p.propose(&json!({"operationId":Uuid::new_v4().to_string(),"key":"manual:example","expectedRevision":null,"draft":draft()})).is_err());
        let mut extra = draft();
        extra["identities"] = json!(["manual:other"]);
        assert!(p.propose(&json!({"operationId":Uuid::new_v4().to_string(),"key":"gh:org/repo#7","expectedRevision":null,"draft":extra})).is_err());
        let mut extra = draft();
        extra["operations"] = json!(["merge"]);
        assert!(p.propose(&json!({"operationId":Uuid::new_v4().to_string(),"key":"gh:org/repo#7","expectedRevision":null,"draft":extra})).is_err());
        let result = p.propose(&json!({"operationId":Uuid::new_v4().to_string(),"key":"gh:org/repo#7","expectedRevision":null,"draft":draft()}))?;
        assert_eq!(result["status"], "awaiting_confirmation");
        assert_eq!(
            result["request"]["proposal"]["identities"],
            json!(["gh:org/repo#7"])
        );
        assert_eq!(
            result["request"]["proposal"]["grant"]["repositories"],
            json!(["org/repo"])
        );
        assert!(p.propose(&json!({"operationId":Uuid::new_v4().to_string(),"key":"gh:org/repo#7","expectedRevision":null,"draft":draft()})).is_err());
        Ok(())
    }

    #[test]
    fn versions_times_and_cancellation_are_checked() -> Result<()> {
        let mut p = preview()?;
        p.select(&json!({"keys":["gh:org/repo#7"]}))?;
        let mut invalid = draft();
        invalid["endsAt"] = json!("2030-01-01T08:00:00+09:00");
        assert!(p.propose(&json!({"operationId":Uuid::new_v4().to_string(),"key":"gh:org/repo#7","expectedRevision":null,"draft":invalid})).is_err());
        let mut invalid = draft();
        invalid["continuationLimit"] = json!(2);
        assert!(p.propose(&json!({"operationId":Uuid::new_v4().to_string(),"key":"gh:org/repo#7","expectedRevision":null,"draft":invalid})).is_err());
        let first = p.propose(&json!({"operationId":Uuid::new_v4().to_string(),"key":"gh:org/repo#7","expectedRevision":null,"draft":draft()}))?;
        let second = p.propose(&json!({"operationId":Uuid::new_v4().to_string(),"key":"gh:org/repo#7","expectedRevision":first["revision"],"draft":draft()}))?;
        assert_eq!(
            p.status(&json!({"operationId":first["operationId"]}))?["status"],
            "unknown"
        );
        assert!(p.cancel(&json!({"operationId":Uuid::new_v4().to_string(),"key":"gh:org/repo#7","revision":first["revision"]})).is_err());
        let cancelled = p.cancel(&json!({"operationId":Uuid::new_v4().to_string(),"key":"gh:org/repo#7","revision":second["revision"]}))?;
        assert_eq!(cancelled["status"], "cancelled");
        assert_eq!(cancelled["revision"], second["revision"]);
        assert_eq!(
            p.status(&json!({"operationId":second["operationId"]}))?["status"],
            "cancelled"
        );
        assert!(p.cancel(&json!({"operationId":Uuid::new_v4().to_string(),"key":"gh:org/repo#7","revision":cancelled["revision"]})).is_err());
        Ok(())
    }

    #[test]
    fn identical_operations_replay_without_overwriting_newer_versions() -> Result<()> {
        let mut p = preview()?;
        p.select(&json!({"keys":["gh:org/repo#7"]}))?;
        let id = Uuid::new_v4().to_string();
        let first_input =
            json!({"operationId":id,"key":"gh:org/repo#7","expectedRevision":null,"draft":draft()});
        let first = p.propose(&first_input)?;
        assert_eq!(p.propose(&first_input)?, first);
        let mut conflict = first_input.clone();
        conflict["draft"]["stopCondition"] = json!("別の条件");
        assert_eq!(
            p.propose(&conflict)
                .err()
                .context("expected conflict")?
                .to_string(),
            "operation_conflict"
        );
        let second = p.propose(&json!({"operationId":Uuid::new_v4().to_string(),"key":"gh:org/repo#7","expectedRevision":first["revision"],"draft":draft()}))?;
        assert_eq!(p.propose(&first_input)?["status"], "unknown");
        assert_eq!(
            p.reservations["gh:org/repo#7"]["revision"],
            second["revision"]
        );
        let cancel_input = json!({"operationId":Uuid::new_v4().to_string(),"key":"gh:org/repo#7","revision":second["revision"]});
        let cancelled = p.cancel(&cancel_input)?;
        assert_eq!(p.cancel(&cancel_input)?, cancelled);
        let mut altered = cancel_input;
        altered["revision"] = json!("other");
        assert_eq!(
            p.cancel(&altered)
                .err()
                .context("expected conflict")?
                .to_string(),
            "operation_conflict"
        );
        Ok(())
    }
}
