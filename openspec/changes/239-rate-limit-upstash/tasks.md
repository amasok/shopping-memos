## 1. 依存と土台

- [ ] 1.1 `@upstash/ratelimit`（2.2 系）と `@upstash/redis`（1.41 系）を dependencies に足す。`.env.example` に `UPSTASH_REDIS_REST_URL=`・`UPSTASH_REDIS_REST_TOKEN=` を空で足す
- [ ] 1.2 RED: `src/infrastructure/redis/__tests__/client.test.ts` に、環境変数が片方でも無ければ `getRedis()` が `null`、`redisKeyPrefix()` が `VERCEL_ENV` ごとに違う（Scenario「本番と Preview のキーは分かれる」）テストを書く
- [ ] 1.3 GREEN: `src/infrastructure/redis/client.ts` を作る
- [ ] 1.4 `src/app/api/ogp/rate-limit.ts` の `createRateLimiter` を `src/infrastructure/rate-limit/memory.ts` に移し、`consume` が `{ ok, resetAt }` を返す形にする（今のテストも移して直す）
- [ ] 1.5 RED: `src/infrastructure/rate-limit/__tests__/client-ip.test.ts` に Scenario「x-forwarded-for を偽っても数え先は変わらない」「x-real-ip が無ければ x-vercel-forwarded-for の先頭を使う」「同じ /64 の IPv6 アドレスは同じ回数として数える」（`toRateLimitKey`）のテストを書く
- [ ] 1.6 GREEN: `src/infrastructure/rate-limit/client-ip.ts` に `getClientIp`（`x-forwarded-for` を使わない）と `toRateLimitKey` を作る

## 2. 数える仕組み

- [ ] 2.1 RED: `src/infrastructure/rate-limit/__tests__/limiter.test.ts` に、Scenario「環境変数が無いときはメモリで数える」「環境変数があるときは Redis の判定で応答が決まる」「同じ Redis を使う 2 つのインスタンスは合わせて数える」「Redis がエラーのときはメモリで数えて判定する」「Redis が時間内に答えないときはメモリで数えて判定する」「Redis が使えなかったあと 30 秒は Redis に問い合わせない」のテストを書く（`Ratelimit` は偽物を渡す。警告のログが 1 分に 1 回まで、中身がエラーの名前とメッセージだけになることも）
- [ ] 2.2 GREEN: `src/infrastructure/rate-limit/limiter.ts`（固定窓、`timeout: 1000`、`analytics` なし、`prefix` は `redisKeyPrefix() + "rl:" + name`、30 秒の飛ばし）と `policies.ts`（4 つの上限と、全部を `reset()` する関数）を作る

## 3. /api/ogp

- [ ] 3.1 RED: `src/app/api/ogp/__tests__/` に Scenario「OGP の取得は同じ IP から 1 分に 60 回まで通し、61 回目を 429 で断る」（`Retry-After` が 1 以上の整数、外に接続しない）、「OGP の制限は IP ごとに別に数える」「OGP は環境変数があっても Redis を使わない」のテストを書く
- [ ] 3.2 GREEN: `route.ts` を `policies.ogp`（`store: "memory"`）の limiter に替え、`src/app/api/ogp/rate-limit.ts` を消す

## 4. tRPC

- [ ] 4.1 RED: `src/infrastructure/trpc/__tests__/` に、`createContext({ req })` が `clientIp` を入れるテストと、Scenario「ログインしていない呼び出しは数えない」「断る応答の文言」のテストを書く
- [ ] 4.2 GREEN: `createContext` に `clientIp` を足し（無いときミドルウェアは `unknown` として数える）、`src/infrastructure/trpc/middleware/rateLimit.ts` を作る
- [ ] 4.3 RED: `src/infrastructure/trpc/routers/__tests__/` に Scenario「招待コードでの参加は同じ IP から 1 時間に 30 回を超えると断る」「招待コードのユーザー単位の制限は今どおり残る」「マージはユーザーごとに 1 時間 20 回を超えると断る」「push はユーザーごとに 1 分 60 回を超えると断る」のテストを書く
- [ ] 4.4 GREEN: `identity.joinByInviteCode`・`sync.merge`・`sync.push` にミドルウェアを付ける（`protectedProcedure` のあと。`joinByInviteCode` は `recordInviteCodeAttempt` の前）
- [ ] 4.5 Scenario「バッチの中の呼び出しは 1 つずつ数える」のテストを、`src/app/api/trpc/[trpc]/` のハンドラにバッチのリクエストを渡して書き、通す

## 5. クライアント

- [ ] 5.1 Scenario「push が回数の上限で断られても未送信の操作は消えず、あとで送り直す」のテストを `src/infrastructure/sync/__tests__/` に書く（今の分け方で通るはず。通らなければ直す）
- [ ] 5.2 Scenario「マージが回数の上限で断られてもゲストのデータは残る」のテストを `src/contexts/__tests__/` に書く（同上）

## 6. 確認

- [ ] 6.1 `docs/features/passkey-email-auth.md` の「#72」の行に、Redis の接続は `src/infrastructure/redis/client.ts`、前置きは `sm:<env>:ba:`、送信元 IP は `src/infrastructure/rate-limit/client-ip.ts` と 1 行足す
- [ ] 6.2 `npm run lint`・`npm run typecheck`・`npm run test:run`・`npm run build`・`npm run test:e2e:local` を通す
