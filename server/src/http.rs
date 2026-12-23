use std::collections::HashSet;
use std::fs;
use std::io::{self, Write};

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use crate::RUNTIME;
use anyhow::{Context, Result, ensure};
use axum::{
    Router,
    extract::Request,
    http::{HeaderMap, HeaderValue, Method, StatusCode, header},
    response::{Html, IntoResponse, Response},
};
use regex::Regex;
use serde_json::Value;
use tokio::{net::TcpListener, sync::Notify};
use uuid::Uuid;

pub(crate) fn token() -> String {
    format!("/{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
}

pub(crate) fn announce(url: &str) -> Result<()> {
    let mut output = io::stdout().lock();
    writeln!(output, "{url}")?;
    output.flush()?;

    Ok(())
}

fn render(mut plan: Value) -> Result<String> {
    let items = plan.as_array_mut().context("invalid plan")?;
    ensure!(!items.is_empty(), "empty plan");
    let key =
        Regex::new(r"^(?:gh:[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+#[1-9][0-9]*|manual:[a-z0-9-]+)$")?;

    let mut seen = HashSet::new();
    for item in items.iter() {
        let id = item["key"].as_str().context("invalid key")?;
        ensure!(
            key.is_match(id) && seen.insert(id),
            "invalid or duplicate key"
        );
        ensure!(
            matches!(
                item["status"].as_str(),
                Some(
                    "OK待ち"
                        | "追加候補"
                        | "未割当・追加候補"
                        | "承認済み"
                        | "判断待ち"
                        | "続行見込み"
                )
            ),
            "invalid status"
        );
        ensure!(
            matches!(item["kind"].as_str(), Some("research" | "implementation")),
            "invalid kind"
        );
        ensure!(item["rank"].is_u64(), "invalid priority");
        for field in ["group", "task", "reason"] {
            ensure!(
                item[field].as_str().is_some_and(|s| !s.trim().is_empty()),
                "invalid {field}"
            );
        }
    }

    items.sort_by_key(|item| item["rank"].as_u64());

    Ok(include_str!("../static/picker.html")
        .replace("/*PLAN*/", &plan.to_string().replace('<', r"\u003c")))
}

pub(crate) fn secure(mut response: Response) -> Response {
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(header::CONTENT_SECURITY_POLICY,HeaderValue::from_static("default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"));

    response
}

pub(crate) fn exactly(headers: &HeaderMap, name: header::HeaderName, value: &str) -> bool {
    headers
        .get_all(name)
        .iter()
        .map(axum::http::HeaderValue::as_bytes)
        .eq([value.as_bytes()])
}

pub(crate) fn picker(path: &Path) -> Result<()> {
    let page = Arc::new(std::sync::Mutex::new(Some(render(
        serde_json::from_slice(&fs::read(path)?)?,
    )?)));
    RUNTIME.block_on(async {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
        let host = listener.local_addr()?.to_string();
        let path = token();
        let done = Arc::new(Notify::new());
        let stop = done.clone();
        let url = format!("http://{host}{path}");

        let router = Router::new().fallback(move |req: Request| {
            let page = page.clone();
            let valid = req.method() == Method::GET
                && req.uri().to_string() == path
                && exactly(req.headers(), header::HOST, &host);
            let done = done.clone();
            async move {
                if valid && let Some(page) = page.lock().ok().and_then(|mut page| page.take()) {
                    done.notify_one();

                    return secure(Html(page).into_response());
                }

                StatusCode::NOT_FOUND.into_response()
            }
        });

        announce(&url)?;
        let server = axum::serve(listener, router)
            .with_graceful_shutdown(async move { stop.notified().await });
        if let Ok(result) = tokio::time::timeout(Duration::from_secs(60), server).await {
            result?;
        }

        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn picker_orders_and_escapes_plan() -> Result<()> {
        let item = json!({"key":"gh:a/b#1","kind":"research","group":"group","task":"</script><script>alert(1)</script>","rank":2,"reason":"test","status":"追加候補"});
        let mut first = item.clone();
        first["rank"] = json!(1);
        first["key"] = json!("manual:first");
        let page = render(json!([item, first]))?;

        assert!(!page.contains("</script><script>alert(1)"));
        assert!(
            page.find("manual:first").expect("manual item")
                < page.find("gh:a/b#1").expect("issue item")
        );
        assert!(render(json!([item, item])).is_err());

        for (field, invalid) in [
            ("key", json!("#1")),
            ("status", json!("不明")),
            ("rank", json!(true)),
        ] {
            let mut row = item.clone();
            row[field] = invalid;

            assert!(render(json!([row])).is_err());
        }

        Ok(())
    }
}
