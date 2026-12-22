# Harnexus Desk の開発

## 画面の変更

- 朝報は `web` で編集する。
  変更後は同じディレクトリで `npm run generate:live` を実行し、生成した `app/morning.html` もコミットする。
  CI でビルド結果と配布用 HTML の一致を検査する。
- 夕方の予定画面は `app/picker.html` を直接編集する。

## 検証

Python 3.12 以降と Git、Node.js 24 を使う。
リポジトリのルートから実行する。

```sh
python3 -m unittest discover -s tests
cd web
npm ci --ignore-scripts
npm run check
npx --no-install playwright install chromium
npm test
```

実案件の朝報を起動すると担当の状態照会や統括役への通知が発生することがある。
テストでは一時台帳と模擬の送信先を使う。
