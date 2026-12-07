# Design: レート制限を Upstash Redis で数える

Issue: #239。振る舞いは `specs/rate-limit/spec.md`。

## 置き場所と依存の向き

業務の規則ではなく、外のサービスへの接続なので、infrastructure の層に置く。domain からは使わない。

| ファイル | 中身 |
|---------|------|
| `src/infrastructure/redis/client.ts` | `getRedis(): Redis \| null`（環境変数が両方あるときだけ `@upstash/redis` のクライアントを 1 つ作って使い回す）と `redisKeyPrefix(): string`（`sm:<VERCEL_ENV か local>:`）。#61 の Better Auth の `secondaryStorage` もここを使う |
| `src/infrastructure/rate-limit/memory.ts` | 今の `src/app/api/ogp/rate-limit.ts` の `createRateLimiter`（メモリの固定窓）をそのまま移す |
| `src/infrastructure/rate-limit/limiter.ts` | `createLimiter({ name, limit, windowSec })` → `check(id): Promise<{ ok: boolean; retryAfterSec: number }>`。Redis があれば `@upstash/ratelimit` で数え、無いとき・失敗したときはメモリで数える |
| `src/infrastructure/rate-limit/policies.ts` | 4 つの対象の上限の表（`ogp`・`joinByInviteCode`・`syncMerge`・`syncPush`）。値を変えるときはここだけを直す |
| `src/infrastructure/rate-limit/client-ip.ts` | `getClientIp(headers)`（今の `src/app/api/ogp/rate-limit.ts` から移す） |
| `src/infrastructure/trpc/middleware/rateLimit.ts` | `rateLimit(policy, by: "user" \| "ip")` の tRPC ミドルウェア。超えたら `TRPCError({ code: "TOO_MANY_REQUESTS" })` |

- `src/app/api/ogp/rate-limit.ts` は消し、`route.ts` は `policies.ts` の `ogp` を使う
- `src/infrastructure/trpc/server.ts` の `createContext` は、tRPC の fetch アダプタが渡す `{ req }` を受け取り、`Context` に `clientIp: string` を足す（`getClientIp(req.headers)`）。今の `createContext()` を引数なしで呼んでいるテストは、`clientIp` を `"unknown"` にして動くようにする
- ルーターでは `protectedProcedure.use(rateLimit(...))` の順にする（ログインの確認のあとに数える。ログインしていない呼び出しで Redis のコマンドを使わない）
  - `identity.joinByInviteCode`: `rateLimit(policies.joinByInviteCode, "ip")`。今の `recordInviteCodeAttempt`（DB、ユーザー単位）はその後ろに残す
  - `sync.merge`: `rateLimit(policies.syncMerge, "user")`
  - `sync.push`: `rateLimit(policies.syncPush, "user")`
- コンテキストをまたぐ依存は増やさない（identity・sync のルーターが infrastructure のミドルウェアを使うだけ）

## D1: 数え方（固定窓）

`@upstash/ratelimit` の `Ratelimit.fixedWindow` を使う。メモリの制限も固定窓なので、Redis とメモリで同じ数え方になる。

- 1 回の `limit()` で使うコマンドは、固定窓が 2（`EVAL` の中の `INCR`、窓の最初だけ `PEXPIRE` が足されて 3）。スライディング窓は 4〜5、トークンバケットは 4 なので、無料枠のために固定窓にする（数え方は Upstash の ratelimit-ts の costs のページによる）
- 固定窓は、窓の境目をまたぐと短い間に上限の 2 倍まで通る。今回の目的（総当たり・大量の書き込みを止める、インスタンス数に比例して上限が増えるのをやめる）には十分
- `analytics` は使わない（既定で無効。有効にすると 1 回ごとに 1 コマンド増える）
- `ephemeralCache` は既定のまま有効にする。上限に達したキーは、同じインスタンスの中では窓が明けるまで Redis を呼ばずに断る（コマンドを使わない）
- `timeout` は 1000 ms にする（既定の 5000 ms は、OGP の 8 秒の上限と sync の応答に対して長い）
- `prefix` は `redisKeyPrefix() + "rl:" + name`（例: `sm:production:rl:syncPush`）。キーはこの後ろに `:<ユーザー ID か IP>:<窓の番号>` が付く（ライブラリの形）

## D2: キーと環境の分け方

- 本番と Preview（develop）は同じ Upstash の DB を使う（無料枠は DB 1 つ）。前置きの `VERCEL_ENV` は `production` / `preview` / `development`。Vercel の外（ローカル・CI・E2E）は `local`。ローカルで環境変数を入れて試しても、本番のキーには当たらない
- Preview は Vercel の Deployment Protection の内側にあり、develop と main 以外はデプロイしない（`vercel.json`）ので、`preview` の前置きは develop の 1 つだけになる
- ユーザー ID はそのまま、IP もそのままキーに入れる。固定窓のキーは窓の長さで消える（`PEXPIRE`）ので、Redis に残るのは最長でも 1 時間。値は回数だけで、ほかの個人の情報は入れない
- #61 の Better Auth は `sm:<env>:ba:` を前置きにする（下の D6）

## D3: 上限の決め方

ふつうの使い方の最大の 2 倍以上にし、そのうえで悪用されたときの損を小さくする値にする。

| 対象 | ふつうの使い方 | 上限 | 決めた理由 |
|------|---------------|------|-----------|
| `GET /api/ogp` | 商品の URL を貼るたびに 1 回。1 分に数回 | 60 / 分 / IP | 今のメモリの値をそのまま使う（振る舞いを変えない）。WAF（#104）が 30 / 分 / IP で先に止めるので、アプリ側は WAF のカウンタがリージョンごとに分かれたときの歯止め |
| `joinByInviteCode` | 家族が招待のたびに 1 回。同じ家の IP から 1 日に数回 | 30 / 時間 / IP | ユーザー単位（10 / 時間、DB）だけだと、アカウントを増やせば試行が増える。同じ IP から 1 時間に 30 回は、家族の数人の参加と打ち間違いでは届かない |
| `sync.merge` | ログインのたびにゲストのデータがあれば 1 回、大きければ分けて数回（`splitMergeData`）。失敗したら「もう一度」 | 20 / 時間 / ユーザー | 1 回で最大 4MB を書けるので、いちばん高くつく。分けて送る数回と送り直しを足しても 20 には届かない |
| `sync.push` | 編集のたびに 2 秒待ってまとめて 1 回（`PUSH_DEBOUNCE_MS`）、続けて編集しても 1 分に 30 回まで。オフラインから戻ったときは、100 件ずつ続けて送る（1000 件でも 10 回） | 60 / 分 / ユーザー | 続けて編集したとき（30）とオフラインからの送り直し（10）を足しても 60 に届かない。断られても送り直すだけで、操作は消えない |

## D4: Redis が使えないとき（fail-open / fail-closed の決め方）

決め方: **Redis が使えないことを理由に、正しい使い方を止めない。代わりに、制限をなくさず、そのインスタンスのメモリで数える**（今の `/api/ogp` と同じ強さに戻る）。fail-closed（すべて断る）にするのは、「正しい使い方が止まっても困らない」か「ほかに守りがなく、通すと取り返しがつかない」ときだけで、今回の 4 つはどちらにも当たらない。

| 対象 | Redis が使えないとき | 理由 |
|------|---------------------|------|
| `GET /api/ogp` | メモリで数える | WAF（#104）が主な守り。止めると URL のカードが出なくなるだけだが、止める理由もない |
| `joinByInviteCode` | メモリで数える | ユーザー単位の制限（DB）がそのまま効く。家族の参加を止めない |
| `sync.merge` | メモリで数える | 断ると、ログインしたばかりの人のゲストのデータが送れない。1 回あたりの大きさは入力の上限（#72・#86）で決まっていて、ユーザーごとの回数はメモリでも 1 インスタンスあたり 20 回に抑えられる |
| `sync.push` | メモリで数える | 断ると同期が止まる（未送信がたまる）。1 回あたりは 100 件・16KB の上限がある |

- 「Redis が使えない」は、`limit()` が例外を投げたとき（ネットワークの断・認証の失敗・無料枠を超えたときのエラー）と、`reason: "timeout"` で返ったとき（ライブラリはタイムアウトを `success: true` で返すので、そのまま信じずにメモリで判定し直す）
- そのときは `console.warn` を出す。同じインスタンスで続けて失敗したときに、1 分に 1 回までにする（ログを埋めない）
- `sync.merge` だけ fail-closed にする案は、ユーザーに決めてもらう（proposal の「ユーザーに決めてほしいこと」）

## D5: コマンド数の見積もりと無料枠

無料枠は月 50 万コマンド（約 16,600 / 日）。この change の目標は、ふつうの使い方で **月 5 万（10%）以下**、#61 の Better Auth の分を足しても半分以下にすること。

1 回の判定は 2 コマンド（窓の最初は 3）。上限を超えてからは、同じインスタンスでは `ephemeralCache` で 0。

| 対象 | 1 日の回数の見積もり（家族 5 人） | コマンド / 日 |
|------|------------------------------|--------------|
| `sync.push` | 1 人 100 回（編集とオフラインからの送り直し） × 5 = 500 | 約 1,000 |
| `GET /api/ogp` | 20 | 約 40 |
| `sync.merge` | 5 | 約 15 |
| `joinByInviteCode` | ほぼ 0 | 0 |
| 合計 | | 約 1,100 / 日 = **約 3.3 万 / 月（7%）** |

- ローカルファースト（`NEXT_PUBLIC_LOCAL_FIRST=true`）では同期ごとに push が走るので、`sync.push` の 100 回 / 人 / 日は多めに見ている。サーバーファーストでは drain のときだけ
- `sync.pull` や一覧の取得を数えないのは、呼ぶ回数が多く（画面を開くたび）、コマンドが 1 桁増えるため（Non-goals）

悪用されたとき:

- ログインしていない呼び出しは tRPC ではコマンドを使わない。`/api/ogp` は WAF が 30 / 分 / IP で先に止める
- ログイン中の 1 人が上限ぎりぎりで `sync.push` を呼び続けると、最大 60 × 2 × 60 × 24 ≒ 17 万コマンド / 日で、数日で無料枠を超える。上限を超えた分は `ephemeralCache` で止まるが、上限までの分は数える
- 無料枠を超えたときの Upstash の振る舞い（止まる・エラーを返す）は、公式の文書に書かれていない。クレジットカードを登録していなければ従量課金にはならない、と読める。**エラーを返すなら D4 のとおりメモリに戻るだけで、アプリは止まらない**。ログインできるのは Google のアカウントの持ち主（#61 のあとはメールで確かめた人）だけで、家族向けのアプリなので、この損は受け入れる
- 気づくために、Upstash の管理画面の使用量を、リリースのあとしばらく見る（コードには入れない）。D4 の警告のログが出ていたら、枠を超えたか Redis が落ちている

## D6: #61（Better Auth）があとで乗る形

- #61 は `getRedis()` と `redisKeyPrefix()` を使い、`secondaryStorage` を作る（`get`・`set(key, value, ttl)`・`delete`。Better Auth の文書に Upstash の例がある）。前置きは `sm:<env>:ba:`
- `rateLimit.storage` を `"database"` から `"secondary-storage"` に変える。そうすれば DB の `rate_limits` テーブルは要らなくなる（#61 の A2 で作るかどうかは #61 で決める）
- **セッションを `secondaryStorage` に置くと、リクエストごとにコマンドが増える**（セッションの読み出し）。#61 では rateLimit だけに使い、セッションは DB と `cookieCache` のままにするのがよい。決めるのは #61
- `getRedis()` が `null`（環境変数が無い）のときは、#61 は `storage: "database"` か `"memory"` に戻す。この change は認証のエンドポイントに触らない

## 環境変数とリリース

- `.env.example` に `UPSTASH_REDIS_REST_URL=` と `UPSTASH_REDIS_REST_TOKEN=` を空で足す（空ならメモリ）
- Vercel の Production と Preview に同じ値を入れる（ユーザーが行う。Upstash の DB はリージョンを Vercel の関数と同じ近く（東京か US East）にする）。トークンは Vercel の環境変数にだけ置き、コード・CI には入れない
- CI・E2E は環境変数を入れない（メモリで数える）。E2E の中で上限に届くテストは無い（いちばん低い `joinByInviteCode` の 30 / 時間にも届かない）ので、E2E は変えない
- DB（Postgres）の変更は無い。migration は無い
- リリースの順: コードを先に出し（環境変数が無いのでメモリのまま）、そのあとで環境変数を入れて再デプロイする。戻すときは環境変数を消すだけ

## テストの方針

- `limiter.ts` は、`@upstash/ratelimit` の `Ratelimit` を差し替えられるようにして（引数で渡す）、Redis の成功・上限・例外・タイムアウトの 4 通りと、環境変数が無いときをユニットテストで確かめる。本物の Upstash にはつながない
- tRPC のミドルウェアは、`createCaller` で上限の数だけ呼んで次が `TOO_MANY_REQUESTS` になること、`protectedProcedure` の前に数えないことを確かめる
- バッチで 2 つ数えるのは、`fetchRequestHandler` にバッチのリクエストを渡すテストで確かめる
- `SyncEngine` は、429 / `TOO_MANY_REQUESTS` を `retry` に分け、キューを残すことを確かめる（今の分け方のテストに 1 件足す）
- `DataMergeContext` は、`sync.merge` が `TOO_MANY_REQUESTS` で失敗したときにエラーを出し、ゲストのデータが残ることを確かめる
