# Tasks

- [ ] 1.1 `src/infrastructure/http/clientIp.ts` に移し、`auth/ip.ts`・`rate-limit/client-ip.ts` を消す。2 つのテストを 1 つにまとめる（偽の `x-forwarded-for`・`x-vercel-forwarded-for`、読めない値、とても長い値、IPv4 射影、/64 の境目）
- [ ] 1.2 `trpc/server.ts` の `ctx.clientIp` をそろえた後のキーにし、`middleware/rateLimit.ts`・`groupInvites.ts`・`e2ee.ts`・`api/ogp/route.ts`・`api/mcp/endpoint.ts`・`api/maintenance/auth-records/route.ts` を直す
- [ ] 1.3 lint・型・関係するテスト・`npm run spec:validate`。全体のテストは CI
- [ ] 1.4 Preview で、ログイン・同期・招待が今までどおり動くことを確かめる
