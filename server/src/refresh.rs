use crate::{App, prstate, rows, store, string};
use anyhow::{Context, Result};
use serde_json::{Value, json};
use std::{collections::HashMap, io::Write, sync::atomic::Ordering, thread};

fn changes(old: &Value, new: &Value) -> Vec<&'static str> {
    let mut labels = vec![];
    if old.is_null() {
        return labels;
    }

    let before = &old["worker"];
    let after = &new["worker"];
    if (old.get("completion").is_some() || before["turn"] != "completed")
        && old["completion"] != new["completion"]
    {
        labels.push(match new["completion"].as_str() {
            Some("verified") => "到達を確認",
            Some("stopped") => "停止",
            _ => "到達点の確認状況",
        });
    }

    if (old.get("question").is_some() || before["turn"] != "completed")
        && new.get("question").is_some()
        && (old["question"] != new["question"] || old["questionKind"] != new["questionKind"])
    {
        labels.push("確認事項");
    }

    if after["turn"] == "completed"
        && after["report"].as_str().is_some_and(|s| !s.is_empty())
        && (before["turn"] != "completed"
            || before["report"] != after["report"]
            || ["turnId", "reportAt"].iter().any(|&key| {
                !before[key].is_null() && !after[key].is_null() && before[key] != after[key]
            }))
    {
        labels.push("新しい回答");
    }

    labels
}

impl App {
    pub(super) fn refresh(&self, initial: bool) {
        if self.refreshing.swap(true, Ordering::AcqRel) {
            return;
        }

        let app = self.clone();
        if let Err(error) = self
            .db()
            .and_then(|db| store::setting(&db, "refreshing", &json!(true)))
        {
            self.refreshing.store(false, Ordering::Release);
            let _ = writeln!(std::io::stderr(), "朝報の更新を開始できません: {error}");
            return;
        }

        thread::spawn(move || {
            let result = app.refresh_items(initial);
            let reset = app
                .db()
                .and_then(|db| store::setting(&db, "refreshing", &json!(false)));

            app.refreshing.store(false, Ordering::Release);
            if let Err(error) = result.and(reset) {
                let _ = writeln!(std::io::stderr(), "朝報を更新できません: {error}");
            }
        });
    }

    fn refresh_items(&self, initial: bool) -> Result<()> {
        let report = self.report()?;
        let items = report["items"].as_array().context("items")?;
        let mut merged = vec![];
        let mut recent = vec![];
        let queue = std::sync::Mutex::new(items.iter());

        thread::scope(|scope| -> Result<()> {
            let workers = (0..4.min(items.len()))
                .map(|_| {
                    scope.spawn(|| -> Result<Vec<_>> {
                        let mut results = vec![];
                        loop {
                            let Some(item) = queue
                                .lock()
                                .map_err(|_| anyhow::anyhow!("更新キューを取得できません"))?
                                .next()
                            else {
                                break;
                            };
                            let key = string(item, "key")?;
                            match self.refresh_item(item) {
                                Ok((is_merged, labels)) => results.push((key, is_merged, labels)),
                                Err(_) => store::snapshot_error(
                                    &self.db()?,
                                    key,
                                    "台帳または担当を取得できません",
                                )?,
                            }
                        }

                        Ok(results)
                    })
                })
                .collect::<Vec<_>>();

            for worker in workers {
                for (key, is_merged, labels) in worker
                    .join()
                    .map_err(|_| anyhow::anyhow!("更新処理が停止しました"))??
                {
                    if is_merged {
                        merged.push(key);
                    }
                    if !labels.is_empty() {
                        recent.push(json!({"key":key,"labels":labels}));
                    }
                }
            }

            Ok(())
        })?;

        self.refresh_graph(&report, items)?;
        store::setting(&self.db()?, "recentMerged", &json!(merged))?;
        store::setting(&self.db()?, "recentChanges", &json!(recent))?;
        self.reconcile(items, !initial)?;
        self.dispatch_questions()
    }

    fn refresh_item(&self, item: &Value) -> Result<(bool, Vec<&'static str>)> {
        let key = string(item, "key")?;
        let mut db = self.db()?;
        let old = rows(&db, "SELECT data FROM snapshots WHERE item=?", [key])?
            .first()
            .map(|row| serde_json::from_str::<Value>(row["data"].as_str().unwrap_or_default()))
            .transpose()?
            .unwrap_or_default();
        let read_assessments = |db: &rusqlite::Connection| {
            rows(
                db,
                "SELECT worker,turn,data FROM assessments WHERE item=? ORDER BY worker,turn",
                [key],
            )
        };

        let new = loop {
            let assessments = read_assessments(&db)?;
            let new = prstate::observe(&self.desk, item, &old, &assessments)?;
            let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            // 外部照会中に登録された判定を上書きしないよう、変更があれば照会し直す。
            if read_assessments(&tx)? != assessments {
                continue;
            }

            store::save_snapshot(&tx, key, &new, string(&new, "checked")?)?;
            tx.commit()?;
            break new;
        };

        Ok((
            old["pr"]["state"].is_string()
                && old["pr"]["state"] != "MERGED"
                && new["pr"]["state"] == "MERGED",
            changes(&old, &new),
        ))
    }

    fn refresh_graph(&self, report: &Value, items: &[Value]) -> Result<()> {
        let db = self.db()?;
        let previous: Vec<Value> = db
            .query_row(
                "SELECT COALESCE((SELECT value FROM settings WHERE key='prGraph'),'[]')",
                [],
                |row| row.get::<_, String>(0),
            )
            .map(|s| serde_json::from_str(&s))??;

        let mut urls = HashMap::new();
        let mut snapshots = HashMap::new();
        for row in rows(&db, "SELECT * FROM snapshots", [])? {
            let key = string(&row, "item")?;
            if !items.iter().any(|i| i["key"] == key) {
                continue;
            }

            let obs: Value = serde_json::from_str(string(&row, "data")?)?;
            if let Some(url) = obs["prUrl"].as_str() {
                urls.insert(key.to_owned(), url.to_owned());
                let snapshot = if row["error"].is_null() && obs["prError"].is_null() {
                    obs["pr"].clone()
                } else {
                    Value::Null
                };

                snapshots.insert(url.to_ascii_lowercase(), snapshot);
            }
        }

        let mut entries = graph_entries(report, items, &urls);
        if entries.len() > 1 {
            for entry in &mut entries {
                update_entry(entry, &snapshots, &previous, prstate::graph_branches)?;
            }
        }
        store::setting(&db, "prGraph", &json!(entries))
    }
}

fn graph_entries(report: &Value, items: &[Value], urls: &HashMap<String, String>) -> Vec<Value> {
    if let Some(entries) = report["prGraph"].as_array() {
        return entries
            .iter()
            .map(|entry| {
                let mut value = json!({"url":entry["url"],"dependsOn":entry["dependsOn"]});
                if let Some(stage) = entry.get("stage") {
                    value["stage"] = stage.clone();
                }

                value
            })
            .collect();
    }

    let mut entries: Vec<(&str, Vec<&str>)> = Vec::new();
    for item in items {
        let Some(url) = item["key"].as_str().and_then(|key| urls.get(key)) else {
            continue;
        };
        let idx = entries
            .iter()
            .position(|(other, _)| other.eq_ignore_ascii_case(url))
            .unwrap_or_else(|| {
                entries.push((url, Vec::new()));
                entries.len() - 1
            });

        let deps = &mut entries[idx].1;
        for dep in item["dependencies"].as_array().into_iter().flatten() {
            if let Some(target) = dep.as_str().and_then(|k| urls.get(k))
                && !target.eq_ignore_ascii_case(url)
                && !deps.iter().any(|d| d.eq_ignore_ascii_case(target))
            {
                deps.push(target);
            }
        }
    }

    entries
        .into_iter()
        .map(|(url, deps)| json!({"url":url,"dependsOn":deps}))
        .collect()
}

fn update_entry(
    entry: &mut Value,
    snapshots: &HashMap<String, Value>,
    previous: &[Value],
    branches: impl FnOnce(&str, &Value) -> Result<Value>,
) -> Result<()> {
    let url = string(entry, "url")?.to_owned();
    let old = previous.iter().find(|v| {
        v["url"]
            .as_str()
            .is_some_and(|s| s.eq_ignore_ascii_case(&url))
    });
    let merged = old.filter(|v| v["snapshot"]["state"] == "MERGED");

    let snapshot = snapshots
        .get(&url.to_ascii_lowercase())
        .cloned()
        .unwrap_or_else(|| prstate::pr_snapshot(&url).unwrap_or_default());
    if snapshot.is_null() {
        entry["error"] = json!("PRの状態を更新できません");
        if let Some(prior) = merged {
            entry["snapshot"] = prior["snapshot"].clone();
        }
    } else if let Ok(info) = branches(&url, &snapshot) {
        entry["snapshot"] = snapshot;
        entry["title"] = info["title"].clone();
        entry["branches"] = info;

        return Ok(());
    } else {
        entry["error"] = json!("PRの現在の対象版を確認できません");
        if snapshot["state"] == "MERGED" {
            entry["snapshot"] = snapshot;
        }
    }
    if entry["snapshot"]["state"] == "MERGED" {
        entry["stale"] = json!(true);
        if let Some(prior) = merged
            && prior["title"].is_string()
        {
            entry["title"] = prior["title"].clone();
            entry["titleStale"] = json!(true);
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn graph_uses_only_registered_links_and_verified_versions() -> Result<()> {
        let report = json!({"prGraph":[{"url":"one","dependsOn":["two"],"snapshot":{"state":"MERGED"},"title":"untrusted"}]});

        let mut entries = graph_entries(&report, &[], &HashMap::new());

        assert_eq!(entries[0], json!({"url":"one","dependsOn":["two"]}));

        let live = HashMap::from([("one".to_owned(), json!({"state":"OPEN"}))]);

        update_entry(&mut entries[0], &live, &[], |_, _| {
            anyhow::bail!("head changed")
        })?;

        assert!(entries[0].get("snapshot").is_none());

        let prior = json!({"url":"one","snapshot":{"state":"MERGED"},"title":"previous"});
        let unavailable = HashMap::from([("one".to_owned(), Value::Null)]);

        update_entry(&mut entries[0], &unavailable, &[prior], |_, _| {
            panic!("no snapshot")
        })?;

        assert_eq!(entries[0]["title"], "previous");
        assert_eq!(entries[0]["stale"], true);

        Ok(())
    }

    #[test]
    fn graph_combines_dependencies_without_self_edges() {
        let items = [
            json!({"key":"a","dependencies":["b","c"]}),
            json!({"key":"b","dependencies":["c","d"]}),
            json!({"key":"c"}),
            json!({"key":"d"}),
        ];
        let urls = HashMap::from([
            ("a".into(), "one".into()),
            ("b".into(), "One".into()),
            ("c".into(), "two".into()),
            ("d".into(), "three".into()),
        ]);
        let entries = graph_entries(&json!({}), &items, &urls);

        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0]["dependsOn"], json!(["two", "three"]));
    }
}
