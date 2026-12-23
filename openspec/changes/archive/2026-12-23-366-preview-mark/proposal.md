# Proposal: Preview 環境だと、アイコンと画面で見分けられるようにする

Issue: [#366](https://github.com/amasok/shopping-memos/issues/366)

## Why

Preview（develop のデプロイ）は、アイコン・ホーム画面の名前・画面のどれも本番と同じで、開いているのがどちらか見分けられない。取り違えると、試すつもりの操作を本番でしてしまう。

## What Changes

Preview のデプロイだけで、次の 3 つを変える。本番・手元の開発・E2E の見た目は変えない。

1. アイコン（ホーム画面・iOS のホーム画面・タブ）を、紫の地に「DEV」の帯を付けたものにする
2. ホーム画面の名前とタブの題名を「買い物メモ DEV」にする
3. 全画面の上の中央に「DEV」の小さな札を重ねて出す。タップを受けず、画面の配置も変えない

## Capabilities

### New Capabilities

なし

### Modified Capabilities

- `app-shell`: Preview の見分けの Requirement を足す

## Impact

- ゲスト・ログイン中のどちらも同じ。端末の DB・同期・API は変えない
- 判定は Vercel が入れる `VERCEL_ENV` が `preview` かどうか。ビルドのときに固定する。新しい環境変数の登録は要らない
- 追加済みのホーム画面のアイコンは、端末によっては追加し直すまで変わらない
