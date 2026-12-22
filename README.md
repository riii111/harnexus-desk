# Harnexus Desk

Harnexus Desk は複数の AI に任せた仕事をまとめて確認できる画面です。
担当ごとのチャットを一つずつ開かずに自分の判断が必要な案件を見つけられます。

## 夕方に翌朝の仕事を選ぶ

案件ごとにおすすめの理由や前回の進捗を見ながら調査や実装を任せたい Issue を選びます。
画面を開いたまま元のチャットに「選んだ」と送ると翌朝の予定が決まります。

## 翌朝は自分の判断が必要な仕事から

朝報を開いたらまずカンバンの「対応待ち」を見ます。
カードを開くと担当からの質問に答えたり、その場で追加の相談をしたりできます。

どの PR から確認するか迷ったら、関係図で依存関係をたどります。
図の中で PR を選ぶとそのまま詳細を開けます。

## 使い始める

[dotfiles の task-dispatch](https://github.com/riii111/dotfiles/tree/main/dot_codex/skills/task-dispatch) から利用します。
初回の導入時と更新時に `~/bin/dotctl sync-agent-tools` を実行してください。
導入後は `~/.local/bin` を PATH に追加してください。
朝報と予定画面の起動コマンドはそれぞれ `harnexus-desk-morning-report` と `harnexus-desk-dispatch-picker` です。
必要な引数は task-dispatch の手順を参照してください。

[朝報のプレビュー](frontend/README.md)では架空の案件で担当への相談や回答を試せます。

## 導入環境と更新

同期時に Rust 1.100.0 と Cargo、C コンパイラを使ってサーバーをビルドします。
Python 3 は導入と起動に使います。Rust のバージョンは rustup またはこのリポジトリの `nix develop` で合わせられます。
ビルドに失敗した場合は以前の版を引き続き利用できます。
開いている朝報には次の起動時に更新が反映されます。

## 独立レビューの判定を表示する

Crew のローカル監視を利用している場合、朝報を起動する環境に次の2つを設定します。

| 環境変数 | 値 |
|---|---|
| `HARNEXUS_CREW_MANIFEST` | 監視対象を定義したファイルの絶対パス |
| `HARNEXUS_CREW_STATE` | 同じ監視対象に対応する状態ファイルの絶対パス |

朝報は `harnexus-crew monitor list --all` から現行のPRに対応する判定を取得します。
未設定の場合は `harnexus-crew state` で依頼状況を確認します。判定を取得できない案件は独立レビュー未確認となり、Draft PRへの到達を自動で確認できません。
