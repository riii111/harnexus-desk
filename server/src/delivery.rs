use anyhow::{Result, bail};
use regex::Regex;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::sync::LazyLock;

fn call(tool: &str, arguments: Value) -> Value {
    #[cfg(test)]
    if let Some(value) = TEST_RESPONSES.with(|responses| {
        responses
            .borrow_mut()
            .as_mut()
            .map(|queue| queue.pop_front().expect("unexpected call"))
    }) {
        return value;
    }

    let mut request = json!({"tool": tool});
    request["arguments"] = arguments;
    let input = request.to_string();
    crate::command("harnexus", &["call"], Some(&input), 65)
        .ok()
        .and_then(|output| serde_json::from_str(&output).ok())
        .unwrap_or_else(|| json!({"outcome": "unknown"}))
}

fn contents(data: &Value) -> Option<Value> {
    if data["outcome"] != "done" || data["result"]["isError"] == true {
        return None;
    }

    data["result"]["content"]
        .as_array()?
        .iter()
        .find_map(|block| {
            if block["type"] != "text" {
                return None;
            }

            let value: Value = serde_json::from_str(block["text"].as_str()?).ok()?;
            value.is_object().then_some(value)
        })
}

pub(crate) fn read(args: Value) -> Option<Value> {
    contents(&call("read_thread", args))
}

fn thread_matches(value: &Value, worker: &str) -> bool {
    value["thread"]["id"] == worker
}

pub(crate) fn send(worker: &str, prompt: &str) -> (String, Option<String>) {
    let response = call(
        "send_to_ordinary_thread",
        json!({"threadId":worker,"prompt":prompt}),
    );
    send_result(&response, worker)
}

fn send_result(response: &Value, worker: &str) -> (String, Option<String>) {
    if matches!(
        response["outcome"].as_str(),
        Some("not_sent" | "invalid" | "unsupported")
    ) {
        return ("not_sent".into(), None);
    }
    if let Some(value) = contents(response)
        && value["threadId"] == worker
        && let Some(turn) = value["turnId"].as_str().filter(|s| !s.is_empty())
    {
        return ("sent".into(), Some(turn.into()));
    }

    ("unknown".into(), None)
}

pub(crate) fn prompt(
    ident: &str,
    item: &str,
    head: Option<&str>,
    body: &str,
    mode: &str,
    pr: Option<&str>,
    base: Option<&str>,
) -> String {
    let mut result = format!("[朝報の相談 {ident}]\n対象: {item}");
    for (label, value) in [("PR", pr), ("比較元", base), ("対象版", head)] {
        if let Some(value) = value.filter(|s| !s.is_empty()) {
            result.push('\n');
            result.push_str(label);
            result.push_str(": ");
            result.push_str(value);
        }
    }

    result.push_str("\n種類: ");
    result.push_str(mode);
    result.push_str("\n\n");
    result.push_str(body);
    result.push_str("\n\nこの相談からGitHubへの投稿やマージの許可を推測しないでください。");
    result.push_str("方針が変わった場合や合意が他のPRに影響する場合は、対象PR・決定・影響を元の正規の統括役に報告し、会話全文は転送しないでください。");
    result.push_str("報告を届けられなかった場合は最終回答で明示してください。");
    if mode == "相談" {
        result.push_str("\n質問には回答し、明確な修正依頼は許可範囲で実施してください。変更意図が曖昧な場合は着手前に確認してください。本人の判断が必要なら「朝報の確認事項（判断）: 」、操作が必要なら「朝報の確認事項（操作）: 」で1行にしてください。いずれもなければ「朝報の確認事項（なし）」と1行で書いてください。");
    } else {
        result.push_str("\n\n本人が決める具体的な問いが残る場合は、最終回答に「朝報の確認事項: 」から始まる1行で示してください。");
    }

    result.push_str("\n最後に次の1行をそのまま添えてください。\n朝報の依頼番号: ");
    result.push_str(ident);

    result
}

static QUESTION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?m)^朝報の確認事項(?:（(判断|操作|なし)）)?(?:[:：][ \t]*(\S[^\r\n]{0,159})[ \t]*)?$",
    )
    .expect("valid question pattern")
});
static RECEIPT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"朝報の依頼番号\s*[:：]").expect("valid receipt pattern"));

pub(crate) fn question_state(text: &str) -> (bool, Option<String>, Option<String>) {
    let mut matches = QUESTION.captures_iter(text);
    let Some(capture) = matches.next() else {
        return (false, None, None);
    };
    if matches.next().is_some() {
        return (false, None, None);
    }

    let kind = capture.get(1).map(|v| v.as_str());
    let body = capture.get(2).map(|v| v.as_str().trim().to_owned());
    if kind == Some("なし") && body.is_none() {
        return (true, None, None);
    }
    if kind == Some("なし") || body.is_none() {
        return (false, None, None);
    }

    let kind = match kind {
        Some("判断") => Some("decision".into()),
        Some("操作") => Some("action".into()),
        _ => None,
    };
    (true, body, kind)
}

pub(crate) fn decision_data(text: &str) -> (Option<String>, Option<String>) {
    let (_, body, kind) = question_state(text);
    (body, kind)
}

pub(crate) fn decision(text: &str) -> Option<String> {
    decision_data(text).0
}

pub(crate) fn receipt_state(text: &str, ident: &str) -> &'static str {
    let lines: Vec<_> = text.trim_end().lines().collect();
    let count = lines.iter().filter(|line| RECEIPT.is_match(line)).count();
    if count == 0 {
        return "absent";
    }

    if count == 1
        && lines
            .last()
            .is_some_and(|line| line.trim() == format!("朝報の依頼番号: {ident}"))
    {
        "matching"
    } else {
        "conflict"
    }
}

pub(crate) fn has_receipt(text: &str, ident: &str) -> bool {
    receipt_state(text, ident) == "matching"
}

pub(crate) fn clean_receipt(text: &str, ident: &str) -> String {
    if !has_receipt(text, ident) {
        return text.into();
    }

    let lines: Vec<_> = text.trim_end().lines().collect();

    let cleaned = lines[..lines.len() - 1].join("\n");
    if cleaned.trim_end().is_empty() {
        text.into()
    } else {
        cleaned.trim_end().into()
    }
}

pub(crate) fn position(worker: &str) -> Result<String> {
    let value = read(json!({"threadId":worker,"turnLimit":1,"itemLimit":1,"includeOutputs":false}))
        .filter(|v| thread_matches(v, worker));
    let Some(turns) = value.as_ref().and_then(|v| v["turns"].as_array()) else {
        bail!("担当の送信前の位置を確認できません");
    };
    if turns.is_empty() {
        return Ok("__empty__".into());
    }

    turns[0]["id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| anyhow::anyhow!("担当の送信前の位置を確認できません"))
}

pub(crate) fn older_items(worker: &str, turn_id: &str, cursor: &str) -> Result<Value> {
    let value = read(
        json!({"threadId":worker,"itemCursor":cursor,"itemLimit":100,"includeOutputs":false,"maxOutputCharsPerItem":20000}),
    );
    let Some(value) = value else {
        bail!("会話の項目を取得できません")
    };
    if value["threadId"] != worker
        || value["turnId"] != turn_id
        || !value["items"].is_array()
        || !valid_items(&value)
        || value["nextItemCursor"] == cursor
    {
        bail!("会話の項目を取得できません");
    }

    Ok(value)
}

fn valid_items(value: &Value) -> bool {
    value.get("items").is_none()
        || value["items"]
            .as_array()
            .is_some_and(|items| items.iter().all(Value::is_object))
}

fn read_turns(worker: &str, cursor: Option<&str>, item_limit: u32) -> Option<Value> {
    let mut args = json!({"threadId":worker,"turnLimit":10,"itemLimit":item_limit,
        "includeOutputs":false,"maxOutputCharsPerItem":20000});
    if let Some(cursor) = cursor {
        args["cursor"] = json!(cursor);
    }
    read(args).filter(|v| thread_matches(v, worker))
}

fn next_page(value: &Value) -> Result<Option<String>> {
    match value["page"]["hasMore"].as_bool() {
        Some(false) => Ok(None),
        Some(true) => value["page"]["nextCursor"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(|s| Some(s.to_owned()))
            .ok_or_else(|| anyhow::anyhow!("会話のページを取得できません")),
        None => bail!("会話のページを取得できません"),
    }
}

pub(crate) fn find_delivery(
    worker: &str,
    baseline: Option<&str>,
    expected: &str,
) -> Result<Option<String>> {
    let Some(baseline) = baseline.filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let mut cursor = None;
    let mut seen = HashSet::new();
    let mut matches = Vec::new();
    let mut boundary = baseline == "__empty__";
    for _ in 0..50 {
        let Some(value) = read_turns(worker, cursor.as_deref(), 100) else {
            bail!("会話を取得できません")
        };
        let Some(turns) = value["turns"].as_array() else {
            bail!("会話のターンを取得できません")
        };
        for turn in turns {
            let Some(id) = turn["id"].as_str().filter(|s| !s.is_empty()) else {
                bail!("会話のターンを取得できません")
            };
            if id == baseline {
                boundary = true;
                break;
            }

            let mut page = turn.clone();
            let mut item_seen = HashSet::new();
            loop {
                if !valid_items(&page) {
                    bail!("会話の項目を取得できません");
                }

                if let Some(items) = page["items"].as_array() {
                    for item in items {
                        if item["type"] == "userMessage"
                            && item["content"].as_array().is_some_and(|parts| {
                                parts.iter().any(|part| {
                                    part["type"] == "text"
                                        && part["text"]
                                            .as_str()
                                            .is_some_and(|s| s.contains(expected))
                                })
                            })
                        {
                            matches.push(id.to_owned());
                        }
                    }
                }
                let Some(next) = page["nextItemCursor"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                else {
                    break;
                };
                if item_seen.len() >= 50 || !item_seen.insert(next.clone()) {
                    bail!("会話の項目を取得できません");
                }

                page = older_items(worker, id, &next)?;
            }
        }
        if boundary && baseline != "__empty__" {
            return Ok(if matches.len() == 1 {
                matches.pop()
            } else {
                None
            });
        }

        cursor = next_page(&value)?;
        let Some(next) = cursor.as_ref() else {
            return Ok(if boundary && matches.len() == 1 {
                matches.pop()
            } else {
                None
            });
        };
        if !seen.insert(next.clone()) {
            bail!("会話のページを取得できません");
        }
    }
    bail!("会話の履歴が長すぎます")
}

pub(crate) fn find_receipt(
    worker: &str,
    baseline: Option<&str>,
    ident: &str,
) -> Option<(String, String)> {
    let baseline = baseline.filter(|s| !s.is_empty())?;
    let mut cursor = None;
    let mut seen = HashSet::new();
    let mut boundary = baseline == "__empty__";
    let mut matches = Vec::new();
    for _ in 0..50 {
        let value = read_turns(worker, cursor.as_deref(), 100)?;
        for turn in value["turns"].as_array()? {
            let id = turn["id"].as_str().filter(|s| !s.is_empty())?;
            if turn["status"] == "completed" {
                let mut page = turn.clone();
                let mut item_seen = HashSet::new();
                loop {
                    if !valid_items(&page) {
                        return None;
                    }

                    if let Some(items) = page["items"].as_array() {
                        for item in items {
                            if item["type"] == "agentMessage"
                                && item["phase"] == "final_answer"
                                && let Some(text) =
                                    item["text"].as_str().filter(|s| has_receipt(s, ident))
                            {
                                matches.push((id.to_owned(), text.to_owned()));
                            }
                        }
                    }
                    let Some(next) = page["nextItemCursor"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                    else {
                        break;
                    };
                    if item_seen.len() >= 50 || !item_seen.insert(next.clone()) {
                        return None;
                    }

                    page = older_items(worker, id, &next).ok()?;
                }
            }
            if id == baseline {
                boundary = true;
                break;
            }
        }
        if boundary && baseline != "__empty__" {
            return if matches.len() == 1 {
                matches.pop()
            } else {
                None
            };
        }

        cursor = next_page(&value).ok()?;
        let Some(next) = cursor.as_ref() else {
            return if boundary && matches.len() == 1 {
                matches.pop()
            } else {
                None
            };
        };
        if !seen.insert(next.clone()) {
            return None;
        }
    }

    None
}

pub(crate) fn observe_turn(worker: &str, turn_id: &str) -> (String, Option<String>) {
    let unavailable = || ("unavailable".into(), None);
    let mut cursor = None;
    let mut seen = HashSet::new();
    for _ in 0..50 {
        let Some(value) = read_turns(worker, cursor.as_deref(), 100) else {
            return unavailable();
        };
        let Some(turns) = value["turns"].as_array() else {
            return unavailable();
        };
        for turn in turns {
            if !turn.is_object() {
                return unavailable();
            }
            if turn["id"] != turn_id {
                continue;
            }

            match turn["status"].as_str() {
                Some("failed" | "interrupted" | "cancelled") => {
                    return (
                        "stopped".into(),
                        Some(
                            "担当の応答が完了しませんでした。元のチャットを確認してください。"
                                .into(),
                        ),
                    );
                }
                Some("inProgress") => return ("pending".into(), None),
                Some("completed") => (),
                _ => return ("not_confirmed".into(), None),
            }
            let mut page = turn.clone();
            let mut item_seen = HashSet::new();
            loop {
                if !valid_items(&page) {
                    return unavailable();
                }
                if let Some(items) = page["items"].as_array()
                    && let Some(answer) = items.iter().rev().find(|item| {
                        item["type"] == "agentMessage" && item["phase"] == "final_answer"
                    })
                    && let Some(text) = answer["text"].as_str().filter(|s| !s.trim().is_empty())
                {
                    return ("answered".into(), Some(text.to_owned()));
                }

                let Some(next) = page["nextItemCursor"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                else {
                    return ("stopped".into(), Some("完了した応答に最終回答が見つかりません。元のチャットを確認してください。".into()));
                };
                if item_seen.len() >= 50 || !item_seen.insert(next.clone()) {
                    return unavailable();
                }

                let Ok(older) = older_items(worker, turn_id, &next) else {
                    return unavailable();
                };
                page = older;
            }
        }
        cursor = match next_page(&value) {
            Ok(next) => next,
            Err(_) => return unavailable(),
        };
        let Some(next) = cursor.as_ref() else {
            return ("not_found".into(), None);
        };
        if !seen.insert(next.clone()) {
            return unavailable();
        }
    }
    unavailable()
}

#[cfg(test)]
thread_local! {
    static TEST_RESPONSES: std::cell::RefCell<Option<std::collections::VecDeque<Value>>> = const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
mod tests {
    use super::*;

    fn response(value: &Value) -> Value {
        json!({"outcome":"done","result":{"content":[{"type":"text","text":value.to_string()}]}})
    }

    fn responses(values: Vec<Value>) {
        TEST_RESPONSES.with(|queue| *queue.borrow_mut() = Some(values.into()));
    }

    #[test]
    fn questions_and_receipts_are_unambiguous() {
        assert_eq!(
            decision_data("朝報の確認事項（判断）: 方針を選ぶ"),
            (Some("方針を選ぶ".into()), Some("decision".into()))
        );
        assert_eq!(
            decision_data("朝報の確認事項（操作）: 設定を変更する"),
            (Some("設定を変更する".into()), Some("action".into()))
        );
        assert_eq!(
            decision_data("朝報の確認事項: 旧形式"),
            (Some("旧形式".into()), None)
        );
        assert_eq!(question_state("朝報の確認事項（なし）"), (true, None, None));
        assert_eq!(question_state("最終回答"), (false, None, None));
        assert_eq!(
            decision_data("朝報の確認事項: 一つ目\n朝報の確認事項（操作）: 二つ目"),
            (None, None)
        );

        for text in [
            "朝報の依頼番号: other\n朝報の依頼番号: id",
            "answer\n朝報の依頼番号:",
            "answer\n- **朝報の依頼番号: other**",
        ] {
            assert_eq!(receipt_state(text, "id"), "conflict");
        }

        assert_eq!(clean_receipt("answer\n朝報の依頼番号: id", "id"), "answer");
    }

    #[test]
    fn ambiguous_send_is_not_confirmed() {
        assert_eq!(
            send_result(
                &response(&json!({"threadId":"other","turnId":"t"})),
                "worker"
            ),
            ("unknown".into(), None)
        );
        assert_eq!(
            send_result(&json!({"outcome":"not_sent"}), "worker"),
            ("not_sent".into(), None)
        );
        assert_eq!(
            send_result(
                &response(&json!({"threadId":"worker","turnId":"t"})),
                "worker"
            ),
            ("sent".into(), Some("t".into()))
        );
    }

    #[test]
    fn only_matching_completed_turn_is_an_answer() {
        let value = response(&json!({"thread":{"id":"worker"},"turns":[
            {"id":"other","status":"completed","items":[{"type":"agentMessage","phase":"final_answer","text":"wrong"}]},
            {"id":"t","status":"completed","items":[{"type":"agentMessage","phase":"final_answer","text":"answer"}]}
        ]}));

        responses(vec![value.clone(), value]);

        assert_eq!(
            observe_turn("worker", "t"),
            ("answered".into(), Some("answer".into()))
        );
        assert_eq!(
            observe_turn("worker", "missing"),
            ("unavailable".into(), None)
        );

        responses(vec![response(
            &json!({"thread":{"id":"worker"},"turns":[{"id":"t","status":"inProgress"}]}),
        )]);

        assert_eq!(observe_turn("worker", "t"), ("pending".into(), None));
    }

    #[test]
    fn delivery_requires_unique_match_after_saved_position() {
        let user = |id: &str| json!({"id":id,"items":[{"type":"userMessage","content":[{"type":"text","text":"request"}]}]});
        let value = response(
            &json!({"thread":{"id":"worker"},"turns":[user("new"),user("previous")],"page":{"hasMore":false}}),
        );

        responses(vec![value.clone(), value.clone(), value]);

        assert_eq!(
            find_delivery("worker", Some("previous"), "request").expect("delivery lookup"),
            Some("new".into())
        );
        assert!(find_delivery("other", Some("previous"), "request").is_err());
        assert_eq!(
            find_delivery("worker", Some("missing"), "request").expect("delivery lookup"),
            None
        );

        responses(vec![response(
            &json!({"thread":{"id":"worker"},"turns":[user("new"),user("duplicate"),user("previous")]}),
        )]);

        assert_eq!(
            find_delivery("worker", Some("previous"), "request").expect("delivery lookup"),
            None
        );
    }

    #[test]
    fn older_items_validate_thread_and_turn() {
        let first = response(
            &json!({"thread":{"id":"worker"},"turns":[{"id":"t","status":"completed","items":[],"nextItemCursor":"older"}]}),
        );
        let older = response(
            &json!({"threadId":"worker","turnId":"t","items":[{"type":"agentMessage","phase":"final_answer","text":"answer"}],"nextItemCursor":null}),
        );

        responses(vec![first.clone(), older]);

        assert_eq!(
            observe_turn("worker", "t"),
            ("answered".into(), Some("answer".into()))
        );

        responses(vec![
            first,
            response(&json!({"threadId":"worker","turnId":"other","items":[]})),
        ]);

        assert_eq!(observe_turn("worker", "t"), ("unavailable".into(), None));

        let first = response(
            &json!({"thread":{"id":"worker"},"turns":[{"id":"t","items":[],"nextItemCursor":"older"},{"id":"previous","items":[]}],"page":{"hasMore":false}}),
        );
        let older = response(
            &json!({"threadId":"worker","turnId":"t","items":[{"type":"userMessage","content":[{"type":"text","text":"request"}]}]}),
        );

        responses(vec![first.clone(), older]);

        assert_eq!(
            find_delivery("worker", Some("previous"), "request").expect("delivery lookup"),
            Some("t".into())
        );

        responses(vec![
            first,
            response(&json!({"threadId":"worker","turnId":"other","items":[]})),
        ]);

        assert!(find_delivery("worker", Some("previous"), "request").is_err());
    }

    #[test]
    fn receipt_requires_unique_answer_after_boundary() {
        let answer = "answer\n朝報の依頼番号: unique";
        let turn = |id: &str| json!({"id":id,"status":"completed","items":[{"type":"agentMessage","phase":"final_answer","text":answer}]});
        let value = response(
            &json!({"thread":{"id":"worker"},"turns":[turn("new"),{"id":"before","status":"completed","items":[]},turn("old")],"page":{"hasMore":false}}),
        );

        responses(vec![value.clone(), value]);

        assert_eq!(
            find_receipt("worker", Some("before"), "unique"),
            Some(("new".into(), answer.into()))
        );
        assert_eq!(find_receipt("worker", Some("missing"), "unique"), None);

        responses(vec![response(
            &json!({"thread":{"id":"worker"},"turns":[turn("new"),turn("duplicate"),{"id":"before","status":"completed","items":[]}]}),
        )]);

        assert_eq!(find_receipt("worker", Some("before"), "unique"), None);
    }
}
