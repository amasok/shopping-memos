## 1. 依存と土台

- [ ] 1.1 `@upstash/ratelimit`（2.2 系）と `@upstash/redis`（1.41 系）を dependencies に足す。`.env.example` に `UPSTASH_REDIS_REST_URL=`・`UPSTASH_REDIS_REST_TOKEN=` を空で足す
- [ ] 1.2 RED: `src/infrastructure/redis/__tests__/client.test.ts` に、環境変数が片方でも無ければ `getRedis()` が `null`、`redisKeyPrefix()` が `VERCEL_ENV` ごとに違う（Scenario「本番と Preview のキーは分かれる」）テストを書く
- [ ] 1.3 GREEN: `src/infrastructure/redis/client.ts` を作る
- [ ] 1.4 `src/app/api/ogp/rate-limit.ts` の `createRateLimiter` を `src/infrastructure/rate-limit/memory.ts` に、`getClientIp` を `client-ip.ts` に移す（振る舞いは変えない。今のテストも移す）

## 2. 数える仕組み

- [ ] 2.1 RED: `src/infrastructure/rate-limit/__tests__/limiter.test.ts` に、Scenario「環境変数が無いときはメモリで数える」「環境変数があるときは Redis で数える」「Redis がエラーのときはメモリで数えて判定する」「Redis が時間内に答えないときはメモリで数えて判定する」のテストを書く（`Ratelimit` は差し替え。警告のログが 1 分に 1 回までになることも）
- [ ] 2.2 GREEN: `src/infrastructure/rate-limit/limiter.ts`（固定窓、`timeout: 1000`、`analytics` なし、`prefix` は `redisKeyPrefix() + "rl:" + name`）と `policies.ts`（4 つの上限）を作る

## 3. /api/ogp

- [ ] 3.1 RED: `src/app/api/ogp/__tests__/` に Scenario「OGP の取得は同じ IP から 1 分に 60 回まで通し、61 回目を 429 で断る」（`Retry-After` が 1 以上の整数、外に接続しない）と「OGP の制限は IP ごとに別に数える」のテストを書く
- [ ] 3.2 GREEN: `route.ts` を `policies.ogp` の limiter に替え、`src/app/api/ogp/rate-limit.ts` を消す

## 4. tRPC

- [ ] 4.1 RED: `src/infrastructure/trpc/__tests__/` に、`createContext({ req })` が `clientIp` を入れるテストと、Scenario「ログインしていない呼び出しは数えない」「断る応答の文言」のテストを書く
- [ ] 4.2 GREEN: `createContext` に `clientIp` を足し、`src/infrastructure/trpc/middleware/rateLimit.ts` を作る
- [ ] 4.3 RED: `src/infrastructure/trpc/routers/__tests__/` に Scenario「招待コードでの参加は同じ IP から 1 時間に 30 回を超えると断る」「招待コードのユーザー単位の制限は今どおり残る」「マージはユーザーごとに 1 時間 20 回を超えると断る」「push はユーザーごとに 1 分 60 回を超えると断る」のテストを書く
- [ ] 4.4 GREEN: `identity.joinByInviteCode`・`sync.merge`・`sync.push` にミドルウェアを付ける（`protectedProcedure` のあと。`joinByInviteCode` は `recordInviteCodeAttempt` の前）
- [ ] 4.5 Scenario「バッチの中の呼び出しは 1 つずつ数える」のテストを、`src/app/api/trpc/[trpc]/` のハンドラにバッチのリクエストを渡して書き、通す

## 5. クライアント

- [ ] 5.1 Scenario「push が回数の上限で断られても未送信の操作は消えず、あとで送り直す」のテストを `src/infrastructure/sync/__tests__/` に書く（今の分け方で通るはず。通らなければ直す）
- [ ] 5.2 Scenario「マージが回数の上限で断られてもゲストのデータは残る」のテストを `src/contexts/__tests__/` に書く（同上）

## 6. 確認

- [ ] 6.1 `docs/features/passkey-email-auth.md` の「#72」の行に、Redis の接続は `src/infrastructure/redis/client.ts`、前置きは `sm:<env>:ba:` と 1 行足す
- [ ] 6.2 `npm run lint`・`npm run typecheck`・`npm run test:run`・`npm run build`・`npm run test:e2e:local` を通す
