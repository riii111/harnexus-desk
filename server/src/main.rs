mod common;
mod common_store;
mod http;

use anyhow::{Result, bail};
use std::env;
use std::path::Path;
use std::sync::LazyLock;
use tokio::runtime::Runtime;

fn main() -> Result<()> {
    let args = env::args().skip(1).collect::<Vec<_>>();
    match args.split_first() {
        Some((mode, args)) if mode == "report" => common::run(args),
        Some((mode, [path])) if mode == "picker" => http::picker(Path::new(path)),
        _ => bail!("usage: harnexus-desk report --help | picker PLAN"),
    }
}

static RUNTIME: LazyLock<Runtime> = LazyLock::new(|| Runtime::new().expect("Tokio runtime"));
