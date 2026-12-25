# Design: 送信元 IP の取り方を 1 つにする

## D1: 認証の決まりにそろえる

`x-vercel-forwarded-for` へ落ちる道をなくす。Vercel は `x-real-ip` を必ず付けるので、この道は本番で使われない。使われない道のために、信用するヘッダを増やさない。

採らなかった案: 認証の側を `x-vercel-forwarded-for` も見る形にそろえる。ログインの上限とロックのキーに関わり、得るものがない。

## D2: 置き場所

`src/infrastructure/http/clientIp.ts` に、`auth/ip.ts` の中身（`CLIENT_IP_HEADERS`・`IPV6_SUBNET`・`UNKNOWN_IP`・`clientIpKey`・`clientIpForTurnstile`）を移す。`auth/ip.ts` と `rate-limit/client-ip.ts` は消し、使う側の import を直す。サーバーだけで使う。

## D3: tRPC の context

`ctx.clientIp` には、`clientIpKey` の結果（そろえた後のキー）を入れる。使う側（`middleware/rateLimit.ts`・`groupInvites.ts`・`e2ee.ts`）の `toRateLimitKey` は要らなくなる。context を作らずに呼んだときの `unknown` は残す。

生の IP が要るのは Turnstile だけで、これまでどおり `clientIpForTurnstile` を使う。

## 出すときの注意

IPv6 のキーの書き方が変わる。古い版と新しい版が並ぶ短い間は、同じ IPv6 の利用者を別々に数える。戻すときも同じで、データの後始末は要らない。
