# Harnexus Desk

Harnexus Desk は複数の AI に任せた仕事をまとめて確認できる画面です。
担当ごとのチャットを一つずつ開かずに自分の判断が必要な案件を見つけられます。

## 夕方に翌朝の仕事を選ぶ

案件ごとにおすすめの理由や前回の進捗を見ながら調査や実装を任せたい Issue を選びます。
画面を開いたまま元のチャットに「選んだ」と送ると翌朝の予定が決まります。

## 翌朝は自分の判断が必要な仕事から

作業報告を開いたらまずカンバンの「対応待ち」を見ます。
カードで担当からの質問と次の担当を確認し、親のチャットで回答します。

どの PR から確認するか迷ったら、関係図で依存関係をたどります。
図の中で PR を選ぶとそのまま詳細を開けます。

## 使い始める

[dotfiles の task-dispatch](https://github.com/riii111/dotfiles/tree/main/dot_codex/skills/task-dispatch) から利用します。
初回の導入時と更新時に `~/bin/dotctl sync-agent-tools` を実行してください。
導入後は `~/.local/bin` を PATH に追加してください。
予定画面は `harnexus-desk-dispatch-picker PLAN` で開きます。

作業報告は次のどちらかを実行し、表示された URL を開きます。

- Crew から取得する場合は `harnexus-desk report --parent PARENT --generation GENERATION` を使います。停止後も元の親 ID と世代を指定できます。
- [共通報告の JSON](docs/common-report.md) を読む場合は `harnexus-desk report --input REPORT` を使います。

## 導入環境と更新

同期時に Rust 1.100.0 と Cargo、C コンパイラを使ってサーバーをビルドします。
Python 3 は導入と起動に使います。Rust のバージョンは rustup またはこのリポジトリの `nix develop` で合わせられます。
ビルドに失敗した場合は以前の版を引き続き利用できます。
開いている作業報告には次の起動時に更新が反映されます。
