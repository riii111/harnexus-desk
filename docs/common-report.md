# 共通作業報告の入力

`harnexus-desk report --input REPORT --desk DESK` は JSON ファイルを読み、ローカルの閲覧画面を開く。標準出力の URL を開く。画面から他のスレッドへ送信はできない。既読操作はローカルにだけ保存する。ファイルを更新すると画面は次の取得時に読み直す。取得失敗と空の `tasks` は区別する。

入力例は [report.json](../tests/fixtures/common-report/report.json) を参照する。`version` は `1`。各タスクは `parentThreadId`、`generation`、`taskId` の組で識別する。Issue と PR は任意であり、親だけのタスクも表現できる。

- `goal`、`progress`、`artifacts`、`validation`、`blocker`、`nextActor`、`updatedAt`: 目標、進捗、成果物、検証、停止理由、次の担当と情報の時刻。`updatedAt` は必須とし、既知なら RFC 3339、不明なら `null` を指定する。取得時刻を代入しない。
- `completion`: `target` は `research`、`implementation`、`draft_pr`、`merge`、`unknown` のいずれか。`claimed` は担当の申告、`verified` は照合結果。`unknown` では `verified` に `false` を指定する。申告から確認済みを推測しない。
- `researchResult`: 調査結果の `conclusion` と根拠の文字列配列 `evidence`。`completion.reason` と `completion.evidence` は生成側の照合理由と根拠を表す。これらは省略または `null` にできる。照合は最終受理や操作権限を意味しない。
- `questions`: 質問 ID、宛先、種別、本文、選択肢。ID はタスク内で一意にする。
- `pullRequests`: GitHub PR の URL と任意の状態・依存先。依存先も入力に含める。同じ URL の情報は全タスクで一致させる。

カンバンの「目標達成」は `completion.verified` が真の作業を数える。達成後に競合した作業は「要対応」に移っても達成件数に含む。

PR の `runChecks` には、検査したコミットの `head` と全検査の結果を並べた `states` を指定できる。例は `{"head":"abc123","states":["SUCCESS","SUCCESS"]}`。表示中の `snapshot.head` と一致し、全件の成功を確認できたときに「CI成功」と表示する。集計だけではスキップを区別できない。ファイル入力では GitHub へ問い合わせない。

生成側は確認できない情報を確認済みとして出力しない。`nextActor` は `person`、`coordinator`、`worker`、`none`、`unknown` のいずれか。空文字ではなく不明を表す値を使う。情報取得に失敗したときは空の報告を出さず、生成元の失敗として扱う。

`merge` は到達目標を表す。マージの許可は別に確認する。

Desk は各タスクから `revision` を生成し、表示時刻とは別に既読の照合に使う。タスク直下の入力 `revision` と、各 `fixedChecks` 直下の照会時刻 `observedAt` を除外する。残る JSON のオブジェクトのキーを再帰的に並べ替えたコンパクトな UTF-8 表現を SHA-256 で計算する。結果は `sha256:` に 64 桁の小文字の十六進数を続ける。配列の順序は維持する。入力のキー順や別タスクの変更では版が変わらず、同じ時刻でもタスクの内容が変われば版が変わる。

## Crew から照会する

`harnexus-desk report --parent PARENT --generation GENERATION --desk DESK` は `harnexus-crew reports` の結果を表示する。
Crew が報告した未マージの PR で全検査が集計上成功している場合、Desk は `gh-loupe pr checks` で対象コミットの個別結果を照会する。取得できない場合も報告は表示し、CI は未確認とする。
停止後も親 ID と元の世代を指定する。回答や追加相談は親のチャットで行う。

同じ画面の取得結果は最大10秒間共有し、取得中の重複照会をまとめる。既読の保存時は最新の報告を取得し、表示した版と照合する。
取得失敗はエラーとして表示する。対象が空でも、`coverage.parentTasks` で全体を確認できない場合はその旨を表示する。

どちらの入力でも既読は `DESK/runs/report.sqlite3` に保存する。`--desk` の既定値は `~/agent-desk`。
旧朝報の記録や保存済みの下書きは取り込まず、元の保存先に残す。
