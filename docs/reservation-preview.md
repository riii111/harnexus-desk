# 予約条件の隔離試験

この画面は架空の固定候補とメモリ上の模擬ホストを使う。予約の承認、親の確保、通知、作業の開始は行わない。既存の夕方画面とは別の経路で、選択結果を旧起動へ渡さない。

```sh
cargo build --locked
./target/debug/harnexus-desk reservation-preview tests/fixtures/reservation-preview.json
```

表示されたローカル URL を開く。プロセスを終了すると選択と模擬結果は消える。複数回の起動は別々の試験であり、再起動後の重複防止を保証しない。

## 固定入力

[入力例](../tests/fixtures/reservation-preview.json)は一つの枠と二つの架空の候補を表す。予定を作る側は、候補の正規キー、対応するタスク ID、確認済みの別名、対象と許可可能な範囲を固定して渡す。ブラウザは候補・別名・対象リポジトリ・枠 ID を追加できない。`running` は稼働中の件数、`usedNotRunning` は枠使用済みのうち稼働中と重複しない件数で、残枠は `limit - running - usedNotRunning` とする。未確認の別名や上限は入力しない。

サーバーは一度確定した候補だけを受け付け、時刻、枠の総上限、続行上限、到達点と操作の候補、版を確認する。承認の正本はホストにあり、この検査はホストによる独立した照合の代わりにはならない。表示された時刻はブラウザの現地時刻として入力し、送信時にタイムゾーン付き時刻へ変換する。

## ホストとの形式照合

模擬結果の `request` に保存する提出 JSON は、`operationId`、`reservationId`、`expectedRevision`、`proposal` を持つ。提案内の `taskId`、`identities`、`slotId`、`grant` の目的・範囲・リポジトリ・Issue は固定入力から作る。操作は固定入力に含まれる選択肢に限る。版の変更時は全条件を再表示する。

操作結果が不明な場合、画面は同じ操作 ID で照会し、未確認のまま別の操作を始めない。取消は現在の予約版を指定する。古い版の結果は `unknown` として扱う。模擬ホストはメモリ内にしか記録を持たないため、実際の接続には再起動後も残る操作記録と照会が必要である。

Harnexus の開発中の `reservation-propose`、`reservation-status`、`reservation-cancel` との結合は、架空の JSON と隔離された `HARNEXUS_STATE_PATH` に限定する。実運用には、ホスト側の固定候補と上限の照合、本人確認、親の確保、最新状況の観測、権限確認、旧起動経路との排他が揃う必要がある。

## ホストとの隔離結合

`reservation-connect` は同じ画面を使い、架空の予定と隔離したホストを結合する試験用の経路である。既存の夕方画面や実予約とは接続しない。[入力例](../tests/fixtures/reservation-connected.json)には `mode: "reservation"`、予定を識別する `planId`、固定版の `planRevision` を追加する。同じ予定IDで異なる入力や版を開く操作は拒否する。

```sh
mkdir -m 700 /tmp/desk-reservation-example
harnexus-desk reservation-connect tests/fixtures/reservation-connected.json /tmp/desk-reservation-example
```

この例を実行するには、架空の固定候補を返す `harnexus-crew reservation-observe` と `reservation-get` に対応した `harnexus` を試験用の実行環境に用意する。プロセスは指定した一時ディレクトリを `HOME` とホスト保存先に使う。実運用の候補生成や承認画面には接続しない。

選択の確定時と提案・取消時に、固定された候補と枠を Crew に照会する。予定、選択、予約ID、操作IDと送信内容を保存してからホストへ提出する。応答不明の場合は保存した操作IDだけを照会し、別の操作や旧経路への再投入は行わない。ホストが操作の記録を見つけられない場合も未確認として残す。

同じ固定予定と保存先は `harnexus-desk reservation-list PLAN STATE_DIR` で照会できる。選択済みの各案件について `taskId`、`reservationId`、`revision`、`status` を返す。予約未作成・操作未確定・照会不能は `unknown` とし、未取得のIDや版は `null` とする。予定の版や内容が一致しない場合と選択が未確定の場合はエラーを返す。この一覧は読取専用で、旧起動の許可には使えない。

消費済み、停止済みまたは期限切れの予約は、ホストの予約IDから親・世代・タスクIDを取得し、一致する Crew の報告だけを表示する。照会不能や報告の不一致は未確認と表示する。承認はホスト専用画面の責務である。

本人が保存版を拒否したとホストが確定した場合は「本人が拒否済み」と表示する。条件の明示的な変更は新しい版を作り、取消は現在の版に対して行う。確認結果が不明な場合は変更せず、拒否済みとも扱わない。

旧起動側との排他、固定候補の本番供給、本人確認と親確保、権限照会は未接続であり、この試験経路を実運用に使わない。
