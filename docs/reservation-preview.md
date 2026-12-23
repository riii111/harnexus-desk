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
