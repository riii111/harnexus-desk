# 朝報で必須 CI の結果を待つ場合

担当が作業を止めた理由が必須 CI の結果待ちだけなら、朝報結果に `"waitFor":"ci"` を指定する。
`reason` には人に伝える状況を書く。

```text
朝報結果: {"outcome":"stopped","waitFor":"ci","reason":"必須チェックを集計中","questions":[],"commit":"0123456789abcdef0123456789abcdef01234567","tests":{"status":"passed","evidence":"cargo test 成功"}}
```

ほかにも停止理由がある場合は `waitFor` を省き、残る問題を `reason` に記録する。
旧形式で CI 待ちと特定できない停止は、統括役が確認して判定を登録する。

Draft PR までの依頼では、対象コミットのテストと独立レビューが合格し、必須 CI が通過して未解決の指摘がなければ完了になる。
マージまでの依頼では、同じ条件でマージ待ちになる。
