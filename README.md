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

朝報を使う前に、Crew を `harnexus-crew review-status` に対応した版に更新してください。
監視設定は不要です。朝報は案件、担当、対象コミットを指定して Crew に判定を問い合わせます。
判定を取得できない場合は独立レビューを未確認とし、Draft PR への到達を自動で確定しません。

## 別経路で解決した相談を記録する

同じ朝報の起動時に指定した `--desk` と `--report` を付けて `harnexus-desk-morning-report` を実行します。
`consultation-list` は未解決の相談、`question-list` は未解決の確認事項を表示します。
対象と解決の根拠を確認してから、各項目を個別に記録してください。

```sh
printf '%s' '回答と反映の根拠' | harnexus-desk-morning-report --desk DESK --report REPORT consultation-resolve ID
printf '%s' '回答と反映の根拠' | harnexus-desk-morning-report --desk DESK --report REPORT question-resolve KEY WORKER TURN ID
```

相談の解決を記録しても未読の回答は履歴に残ります。ほかの確認事項はそれぞれ対応してください。
