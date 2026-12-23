# 共通作業報告の入力

`harnexus-desk report --input REPORT --desk DESK` は JSON ファイルを読み、ローカルの閲覧画面を開く。標準出力の URL を開く。画面から他のスレッドへ送信はできない。既読操作はローカルにだけ保存する。ファイルを更新すると画面は次の取得時に読み直す。取得失敗と空の `tasks` は区別する。

入力例は [report.json](../tests/fixtures/common-report/report.json) を参照する。`version` は `1`。各タスクは `parentThreadId`、`generation`、`taskId` の組で識別する。Issue と PR は任意であり、親だけのタスクも表現できる。

- `goal`、`progress`、`artifacts`、`validation`、`blocker`、`nextActor`、`updatedAt`: 目標、進捗、成果物、検証、停止理由、次の担当と情報の時刻。`updatedAt` は必須とし、既知なら RFC 3339、不明なら `null` を指定する。取得時刻を代入しない。
- `completion`: `target` は `research`、`implementation`、`draft_pr`、`merge`、`unknown` のいずれか。`claimed` は担当の申告、`verified` は照合結果。`unknown` では `verified` に `false` を指定する。申告から確認済みを推測しない。
- `researchResult`: 調査結果の `conclusion` と根拠の文字列配列 `evidence`。`completion.reason` と `completion.evidence` は生成側の照合理由と根拠を表す。これらは省略または `null` にできる。照合は最終受理や操作権限を意味しない。
- `questions`: 質問 ID、宛先、種別、本文、選択肢。ID はタスク内で一意にする。
- `pullRequests`: GitHub PR の URL と任意の状態・依存先。依存先も入力に含める。同じ URL の情報は全タスクで一致させる。

生成側は確認できない情報を確認済みとして出力しない。`nextActor` は `person`、`coordinator`、`worker`、`none`、`unknown` のいずれか。空文字ではなく不明を表す値を使う。情報取得に失敗したときは空の報告を出さず、生成元の失敗として扱う。

`merge` は到達目標を表す。マージの許可は別に確認する。

Desk は各タスクから `revision` を生成し、表示時刻とは別に既読の照合に使う。タスク直下の入力 `revision` は除外し、残る JSON のオブジェクトのキーを再帰的に並べ替えたコンパクトな UTF-8 表現を SHA-256 で計算する。結果は `sha256:` に 64 桁の小文字の十六進数を続ける。配列の順序は維持する。入力のキー順や別タスクの変更では版が変わらず、同じ時刻でもタスクの内容が変われば版が変わる。将来の下書き照合にもこの版を使う。

## 旧記録との対応

`legacyMappings` は、信頼できる起動・引渡し記録から生成側が確定した旧 `reportThread` と `item`、新しい `identity` の配列。表示名や Issue の一致から推測しない。旧 DB の場所は `DESK/runs/morning/REPORT_THREAD.sqlite3` から導出し、任意の DB パスは受け付けない。

旧報告と項目の存在、一対一の対応、過去の取り込みとの整合を確認できる記録だけを取り込む。旧 DB は残し、旧相談の配送状態や再送処理は移さない。既読状態と下書きは元のスレッド・表・主キーとともに新しい保存先に一度だけ記録する。対応不明または競合するものは旧画面で参照する。取り込んだ下書きは閲覧専用で、宛先が変わっても自動送信しない。

## Crew から照会する

`harnexus-desk report --parent PARENT --generation GENERATION --desk DESK` は `harnexus-crew reports` の読み取り結果を表示する。`--selection FILE` を指定すると、本人が旧朝報から選んだ範囲だけを照会する。選択ファイルの形式は Crew の [work-reports.md](https://github.com/riii111/harnexus-crew/blob/main/docs/work-reports.md) を参照する。起動時に選択内容を固定し、画面から照会先や範囲は変更できない。

同じ画面の取得結果は最大10秒間共有し、取得中の重複照会をまとめる。既読の保存時は最新の報告を取得し、表示した版と照合する。

Crew の取得失敗はエラーとして表示する。対象が空でも、網羅性を確認できない場合や旧項目との対応が不明な場合はその旨を表示する。対応不明の旧記録は従来の朝報画面で参照する。Crew の記録が不足する場合、空の質問や成果物を存在しないと判断せず、申告を確認済みと扱わない。旧朝報との到達判定・本人待ち・次の担当の一致は、記録元の整備後に結合試験で確認する。

旧朝報は担当が申告したテスト結果とローカルのコミットを実装完了の根拠にできる。共通報告の実装判定は対象コミットに結び付く必須 CI の照合を求めるため、同じ申告でも未確認となる場合がある。旧運用の切替は行わない。
