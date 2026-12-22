# Harnexus Desk

夕方に翌朝の案件を選び、朝はカンバンとPR関係図で進捗を確認します。担当への相談、回答の確認、判断や操作の記録も朝報から行えます。

## 利用方法

[dotfiles の task-dispatch](https://github.com/riii111/dotfiles/tree/main/dot_codex/skills/task-dispatch) から利用します。Python 3、Git、Harnexus、Harnexus Crew、gh-loupe と GitHub の認証が必要です。画面は 127.0.0.1 で開きます。配布する HTML はビルド済みなので利用時に Node.js は不要です。

初回の導入と更新には `~/bin/dotctl sync-agent-tools` を使います。Desk の main を取得し、更新があれば `python3 scripts/install.py` が朝夕の画面と Python をまとめて切り替えます。インストール先は `$XDG_DATA_HOME/harnexus-desk`（既定は `~/.local/share/harnexus-desk`）です。再インストールには `--force` を付けます。開いている朝報は起動時の版を使い続けます。

手元のチェックアウトを直接使う場合は、task-dispatch が作成した予定の JSON または朝報の JSON を指定します。

```sh
python3 app/dispatch-picker.py "$PLAN_JSON"
python3 app/morning-report.py --report "$REPORT_JSON" start
```

予定画面の URL は1回の取得で失効します。朝報は既定で `~/agent-desk` の台帳を読み、相談履歴や下書きを同じ場所の `runs/morning` に保存します。実案件の朝報を起動すると担当の状態照会や統括役への通知が行われることがあります。架空データで試す場合は [プレビュー](web/README.md) を使ってください。

## 開発

Python 3.12 以降、Git と Node.js 24 を使います。朝報を変更したら `web` で `npm run generate:live` を実行し、生成した `app/morning.html` もコミットします。夕方の画面は `app/picker.html` を直接編集します。

```sh
python3 -m unittest discover -s tests
cd web
npm ci --ignore-scripts
npm run check
npx --no-install playwright install chromium
npm test
```

テストでは一時台帳と模擬の送信先を使います。CI で React をビルドし直し、生成結果と配布用 HTML の一致を確認します。
