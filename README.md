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
