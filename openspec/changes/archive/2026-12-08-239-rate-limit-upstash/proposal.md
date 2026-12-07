# Proposal: レート制限を Upstash Redis で数え、インスタンスをまたいで効かせる

Issue: #239（https://github.com/amasok/shopping-memos/issues/239）。#72 の残り

**状態: 承認待ち**

## Why

`/api/ogp` のレート制限（`src/app/api/ogp/rate-limit.ts`）はプロセスのメモリで数えている。Vercel ではインスタンスごとに数がばらけるので、上限は「上限 × インスタンス数」になり目安にしかならない。tRPC の `sync.merge`・`sync.push` には回数の制限がなく、`identity.joinByInviteCode` はユーザー単位（DB の `recordInviteCodeAttempt`、1 時間 10 回）だけで、送信元 IP 単位の制限がない。

#72 では入力の大きさの上限（PR #118）と Vercel WAF（#104。Hobby は 1 ルールまでで `/api/ogp` に使っている）で対応し、アプリ側で共有して数える仕組みは見送った。#61 の認証の作り替えでも、Upstash を入れたら Better Auth の rateLimit を同じ Redis（`secondaryStorage`）に向ける予定になっている（`docs/features/passkey-email-auth.md` の「#72」の行）。

## What Changes

- Upstash Redis（無料枠）と `@upstash/ratelimit`・`@upstash/redis` を入れ、ログイン中の tRPC の 3 つの回数をインスタンスをまたいで数える。`/api/ogp` は今どおりメモリで数える（ログインしなくても呼べるので、Redis で数えると外から無料枠を使い切れる。design の「D6」）

  | 対象 | 単位 | 上限 | 数える場所 | 超えたとき |
  |------|------|------|-----------|-----------|
  | `GET /api/ogp` | 送信元 IP | 60 回 / 1 分（今と同じ） | メモリ（今と同じ） | 429、`Retry-After` は窓が明けるまでの秒数 |
  | `identity.joinByInviteCode` | 送信元 IP | 30 回 / 1 時間（新規） | Redis | `TOO_MANY_REQUESTS` |
  | `sync.merge` | ユーザー | 20 回 / 1 時間（新規） | Redis | `TOO_MANY_REQUESTS` |
  | `sync.push` | ユーザー | 60 回 / 1 分（新規） | Redis | `TOO_MANY_REQUESTS` |

- `joinByInviteCode` のユーザー単位の制限（DB、1 時間 10 回）はそのまま残す。IP 単位の制限はその前に確かめる
- tRPC の制限は、ログインの確認（`protectedProcedure`）を通ったあとに数える。ログインしていない呼び出しは今どおり `UNAUTHORIZED` で、Redis を使わない
- 送信元 IP は `x-real-ip`（無ければ `x-vercel-forwarded-for`）から取り、クライアントが送れる `x-forwarded-for` は使わない。IPv6 は /64 にそろえて数える
- 環境変数 `UPSTASH_REDIS_REST_URL`・`UPSTASH_REDIS_REST_TOKEN` が無いとき（ローカル・E2E・CI）は、メモリで数える（今の `/api/ogp` と同じ仕組み）
- Redis がエラーを返したとき・決めた時間内に答えないときは、そのリクエストをメモリで数え、そのあと 30 秒は Redis を飛ばす（3 つとも。理由は design の「D5」）
- 本番と Preview は同じ Redis の DB を使い、キーの前置き（`VERCEL_ENV`）で分ける
- Redis の接続とキーの前置きを 1 か所にまとめ、#61 の Better Auth の `secondaryStorage` があとで同じものを使えるようにする（認証のエンドポイントには、この change では触らない）

## 影響するモード

- **ゲスト**: `/api/ogp` だけ（URL のカードの取得）。ほかはゲストでは呼ばない
- **サーバーファースト（ログイン中）**: `/api/ogp`・`joinByInviteCode`、初回ログインの `sync.merge`。サーバーファーストでも未送信の操作を送り切るときに `sync.push` を呼ぶ（drain）
- **ローカルファースト**: 上に加えて、同期のたびの `sync.push`。`TOO_MANY_REQUESTS` は今の同期の仕組みで「あとで送り直す」（2 秒〜5 分の待ち）に入るので、未送信の操作は消えない

ふつうの使い方（家族の数人が手で操作する）では、どの上限にも届かない値にしている（design の「D4」）。

## Non-goals

- 認証のエンドポイント（#61 の Better Auth の rateLimit・OTP の送信上限）。#61 で、この change の Redis の接続を `secondaryStorage` に使う
- `sync.pull` や一覧の取得など、ほかの tRPC の呼び出しへの制限（必要になったら、同じ仕組みで足せる）
- ページング（#72 で挙がったが別の話）
- WAF のルール（#104）の変更
- `/api/ogp` を Redis で数えること（上の理由）
- `joinByInviteCode` のユーザー単位の制限を DB から Redis に移すこと
- 上限の値を環境変数で変えられるようにすること

## ユーザーに決めてほしいこと

1. 上の表の上限の値（とくに `sync.push` 60 回 / 1 分、`sync.merge` 20 回 / 1 時間）
2. Redis が使えないときに 3 つとも「メモリで数える」でよいか（design の「D5」。`sync.merge` だけ断る案もある）
3. `/api/ogp` を Redis にせず、今どおりメモリ＋ WAF にすること（design の「D6」。Redis にすると、ログインしていない人が無料枠を使い切れる）
4. Upstash のアカウントにクレジットカードを登録しないこと（無料枠を超えたときに従量課金にならないように。design の「D6」）。DB のリージョンは ap-southeast-1（Vercel の関数が sin1 のため）
