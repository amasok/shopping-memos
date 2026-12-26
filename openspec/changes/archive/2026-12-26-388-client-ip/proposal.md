# Proposal: 送信元 IP の取り方を 1 つにする

Issue: [#388](https://github.com/amasok/shopping-memos/issues/388)

## Why

送信元 IP を取ってキーにそろえる処理が 2 つある。認証（`src/infrastructure/auth/ip.ts`）と、回数の制限（`src/infrastructure/rate-limit/client-ip.ts`）で、次の 2 点が食い違っている。

| | 認証 | 回数の制限 |
|---|---|---|
| `x-real-ip` がないとき | `unknown` | `x-vercel-forwarded-for` の先頭 |
| IP として読めない値 | `unknown` | 小文字にしてそのままキーにする |

同じ「送信元 IP」が場所によって違う値になり、片方だけを直す誤りも起きやすい。IPv6 を /64 にそろえる処理も、自前のものとライブラリのものの 2 つを保っている。

## What Changes

- 認証の決まり（`x-real-ip` だけを使い、読めなければ `unknown`）に、回数の制限をそろえる
- 自前の IPv6 の処理をなくし、Better Auth と同じ関数で丸める
- 上限の回数・数える場所・断るときの応答は変えない

## Capabilities

### New Capabilities

なし

### Modified Capabilities

- `rate-limit`: 「送信元 IP の取り方」を「送信元 IP は x-real-ip だけから取る」に置き換える

## Impact

- 本番と Preview では Vercel が `x-real-ip` を必ず付けるので、ふだんの利用者に見える変化はない
- `x-real-ip` がない・読めない要求は、すべて `unknown` の 1 つの枠で数える。制限は外れず、今より厳しくなる側に倒れる
- IPv6 のキーの書き方が変わるので、出した時に IPv6 の利用者の IP ごとの回数が 1 回だけ 0 に戻る（長いもので 24 時間の枠）
- DB の変更・環境変数の追加はない。認証の記録の IP の形も変わらない
