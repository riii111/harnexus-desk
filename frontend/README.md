# 作業報告と予定画面

このディレクトリで `npm ci --ignore-scripts` を実行します。

- `npm run generate:live` で作業報告と夕方の予定画面を生成します。
- `npm run check` で整形、静的解析、単体試験、配布用 HTML と生成結果の一致を確認します。
- リポジトリのルートで `cargo build --locked` を実行してから、このディレクトリで `npm test` を実行するとブラウザーで操作を検証できます。
