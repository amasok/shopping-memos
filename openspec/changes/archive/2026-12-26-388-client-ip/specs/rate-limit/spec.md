# rate-limit Specification Delta

## REMOVED Requirements

### Requirement: 送信元 IP の取り方

**Reason**: 認証と回数の制限で取り方が違っていたため、下の「送信元 IP は x-real-ip だけから取る」に置き換える。

**Migration**: データの移行は要らない。IPv6 のキーの書き方が変わり、IP ごとの回数が 1 回だけ 0 に戻る。

## ADDED Requirements

### Requirement: 送信元 IP は x-real-ip だけから取る

送信元 IP は、Vercel が設定する `x-real-ip` だけから取る SHALL。無いとき、または 1 つの IP として読めないときは `unknown` とし、制限を外さない SHALL。クライアントが送れる `x-forwarded-for` と、`x-vercel-forwarded-for` は使わない SHALL。回数のキーにするときは、IPv4 はそのまま、IPv6 は先頭の 64 ビット（/64）にそろえる SHALL。認証の上限と記録も、同じ取り方を使う SHALL。

#### Scenario: x-forwarded-for を偽っても数え先は変わらない
- **WHEN** `x-real-ip` が同じで、`x-forwarded-for` だけが違う 2 つのリクエストから IP を取る
- **THEN** 2 つは同じ IP として数えられる

#### Scenario: x-real-ip が無ければ unknown として数える
- **WHEN** `x-real-ip` が無く、`x-vercel-forwarded-for` が `203.0.113.5, 10.0.0.1` のリクエストから IP を取る
- **THEN** IP は `unknown` になり、回数の制限はかかる

#### Scenario: IP として読めない値は unknown として数える
- **WHEN** `x-real-ip` が `203.0.113.5, 10.0.0.1` のリクエストと、`abc` のリクエストから IP を取る
- **THEN** どちらも `unknown` になり、同じ 1 つの枠で数えられる

#### Scenario: 同じ /64 の IPv6 アドレスは同じ回数として数える
- **WHEN** `2001:db8:1:2::1` と `2001:db8:1:2:ffff::9` から、それぞれ `identity.joinByInviteCode` を呼ぶ
- **THEN** 2 つは同じキーで数えられる
- **AND** `2001:db8:1:3::1` は別のキーで数えられる

