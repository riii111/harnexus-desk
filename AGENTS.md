# Harnexus Desk の開発

## 画面の変更

作業報告と夕方の予定画面は `frontend/src` で編集する。
変更後は `frontend` で `npm run generate:live` を実行し、生成した `server/static/report.html` と `server/static/picker.html` の変更もコミットする。
CI でビルド結果と配布用 HTML の一致を検査する。

## 検証

リポジトリのルートで `nix develop` を実行する。
direnv を使う場合は初回に `direnv allow` を実行する。

```sh
lefthook install
cargo fmt --check
git ls-files -z '*.rs' | xargs -0 cargo run --locked --quiet --example spacing -- --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
cargo build --locked
python3 -m unittest discover -s tests
cd frontend
npm ci --ignore-scripts
npm run check
npx --no-install playwright install chromium
npm test
```

テストでは一時ディレクトリと模擬の Crew を使う。

## 依存関係の更新

- Cargo、npm と GitHub Actions は Dependabot の更新 PR を確認する。
  依存関係の更新で画面のビルド結果が変わった場合も配布用 HTML を再生成して検証する。
- 開発ツールは `nix flake update nixpkgs` で更新する。
  `nix develop` で検証してから `flake.lock` をコミットする。
