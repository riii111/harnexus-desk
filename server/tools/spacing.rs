use anyhow::{Context, Result, ensure};
use std::{collections::BTreeSet, env, fs};
use syn::{
    Block, Expr, Stmt,
    spanned::Spanned,
    visit::{self, Visit},
};

fn exits(stmt: &Stmt) -> bool {
    match stmt {
        Stmt::Expr(Expr::Return(_) | Expr::Continue(_) | Expr::Break(_), _) => true,
        Stmt::Macro(m) => m.mac.path.is_ident("bail"),
        _ => false,
    }
}

fn guard(stmt: &Stmt) -> bool {
    matches!(stmt, Stmt::Expr(Expr::If(branch), _)
        if branch.else_branch.is_none() && branch.then_branch.stmts.last().is_some_and(exits))
}

fn assertion(stmt: &Stmt) -> bool {
    matches!(stmt, Stmt::Macro(m) if ["assert", "assert_eq", "assert_ne"].iter().any(|name| m.mac.path.is_ident(name)))
}

fn action(expr: &Expr, local: &syn::Local) -> bool {
    match expr {
        Expr::Try(expr) => action(&expr.expr, local),
        Expr::Await(expr) => action(&expr.base, local),
        Expr::Call(_) => true,
        Expr::MethodCall(call) => !matches!((&local.pat, &*call.receiver),
            (syn::Pat::Ident(binding), Expr::Path(receiver)) if receiver.path.is_ident(&binding.ident)),
        _ => false,
    }
}

fn separate(before: &Stmt, after: &Stmt) -> bool {
    if assertion(before) || assertion(after) {
        return assertion(before) != assertion(after);
    }

    if guard(before) {
        return !guard(after);
    }

    match after {
        Stmt::Expr(Expr::Return(ret), _) => ret.expr.is_some(),
        Stmt::Expr(Expr::Path(_), None) => true,
        Stmt::Expr(Expr::Call(call), None) => matches!(&*call.func, Expr::Path(p)
            if ["Ok", "Err", "Some"].iter().any(|name| p.path.is_ident(name))),
        Stmt::Expr(expr, Some(_)) => matches!(before, Stmt::Local(local) if action(expr, local)),
        _ => false,
    }
}

struct Spacing<'a> {
    lines: Vec<&'a str>,
    insertions: BTreeSet<usize>,
}

impl Visit<'_> for Spacing<'_> {
    fn visit_block(&mut self, block: &Block) {
        for pair in block.stmts.windows(2) {
            let [before, after] = pair else { continue };
            if !separate(before, after) {
                continue;
            }

            let start = before.span().end().line;
            let end = after.span().start().line - 1;
            // 次の文に付く行コメントを切り離さないため、コメントの前に空行を置く。
            if start <= end
                && self.lines[start..end]
                    .iter()
                    .all(|line| line.trim_start().starts_with("//"))
            {
                self.insertions.insert(start);
            }
        }
        visit::visit_block(self, block);
    }
}

fn format_source(source: &str) -> Result<String> {
    let mut spacing = Spacing {
        lines: source.lines().collect(),
        insertions: BTreeSet::new(),
    };

    spacing.visit_file(&syn::parse_file(source)?);
    let newline = if source.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    let mut output = String::with_capacity(source.len());
    for (index, line) in source.split_inclusive('\n').enumerate() {
        if spacing.insertions.contains(&index) {
            output.push_str(newline);
        }
        output.push_str(line);
    }

    Ok(output)
}

fn main() -> Result<()> {
    let mut args = env::args().skip(1);
    let mode = args.next();
    ensure!(
        matches!(mode.as_deref(), Some("--check" | "--fix")) && args.len() > 0,
        "usage: spacing (--check|--fix) FILE..."
    );
    for path in args {
        let source = fs::read_to_string(&path)?;
        let formatted = format_source(&source).with_context(|| path.clone())?;
        if source != formatted {
            ensure!(
                mode.as_deref() == Some("--fix"),
                "{path}: cargo run --example spacing -- --fix {path}"
            );
            fs::write(path, formatted)?;
        }
    }

    Ok(())
}

#[test]
fn separates_phases_once() -> Result<()> {
    let expected = r#"fn run() {
    if invalid { return; }
    if missing { bail!("missing"); }

    let mut data = vec![];
    data.push(1);
    let input = prepare(data); // 準備

    // 実行
    save(input)?;

    assert!(ready());
    assert_eq!(count(), 1);

    Ok(())
}"#;
    let input = expected.replace("\n\n", "\n");

    assert_eq!(format_source(&input)?, expected);
    assert_eq!(format_source(expected)?, expected);

    Ok(())
}

#[test]
fn preserves_layout_and_literals() -> Result<()> {
    let source = "fn f() { let x = 1; return x; }\r\n\r\nfn g() {\r\n    let a = \"a\r\nb\";\r\n\r\n    let b = a;\r\n    b\r\n}";
    let expected = source.replace("    b\r", "\r\n    b\r");

    assert_eq!(format_source(source)?, expected);

    Ok(())
}
