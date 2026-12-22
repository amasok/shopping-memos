# Proposal: 固定のドメインの Preview でパスキーを使えるようにする

Issue: #347（https://github.com/amasok/shopping-memos/issues/347）

## Why

Preview（develop のデプロイ）ではパスキーを使えない。ホストがデプロイごとに変わる前提で、有効にすると起動で止めているため。その結果、パスキーで暗号化の鍵を開く動き（#299）を、本番に出す前に実機で試せない。次の段階 4（端末の DB の暗号化）はパスキーで開く動きが中心になる。

## What Changes

- Preview に固定のドメイン `list-dev.kounoco.net` を付け、develop ブランチに割り当てる（2026-12-22 にユーザーが決めた）
- Preview でも、次の 2 つがそろえばパスキーを有効にできるようにする。そろわなければ、今までどおり起動で止める
  - `BETTER_AUTH_URL` のホストが `vercel.app` とその下の名前ではない（自分の固定のドメイン）
  - `PASSKEY_RP_ID` が `BETTER_AUTH_URL` のホストと同じ（本番と同じ決まり）
- Preview の `BETTER_AUTH_URL` を新しいドメインに替える。Preview のログインは新しいドメインだけでできるようになり、これまでの `*.vercel.app` の URL ではログインできなくなる

本番の振る舞いと設定は変わらない。

## Capabilities

### New Capabilities

なし

### Modified Capabilities

- `auth`: 「パスキーの RP ID とオリジンの固定」を「パスキーを有効にできる環境と、RP ID・オリジンの固定」に置き換え、Preview で有効にできる条件を変える

## 影響するモード

Preview のログイン中（ローカルファースト）だけ。ゲストの動きは変わらない。Preview の端末のデータとログインはドメインごとなので、新しいドメインではログインし直しになり、前の URL で登録した端末のデータは引き継がれない（サーバーのデータは同じ）。

## Non-goals

- デプロイごとの URL（`*.vercel.app`）でパスキーを使うこと
- PR ごとの Preview（今も作っていない）
- 前の Preview の URL から新しいドメインへの転送
