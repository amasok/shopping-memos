## MODIFIED Requirements

### Requirement: 回数を数える場所

`GET /api/ogp` のほかの対象の回数は、環境変数 `UPSTASH_REDIS_REST_URL` と `UPSTASH_REDIS_REST_TOKEN` の両方があるときは Upstash Redis で数え、どちらかが無いときはプロセスのメモリで数える SHALL。`GET /api/ogp` は環境変数に関わらずメモリで数え、Redis を使わない SHALL。Redis のキーは、環境の前置き（`VERCEL_ENV` の値。無ければ `local`）と対象の名前を含み、本番と Preview の回数が混ざらない SHALL。

#### Scenario: 環境変数が無いときはメモリで数える
- **WHEN** `UPSTASH_REDIS_REST_URL` か `UPSTASH_REDIS_REST_TOKEN` が無い状態で、上限を超えて呼ぶ
- **THEN** Redis に接続せず、メモリで数えて上限を超えた分を断る

#### Scenario: 環境変数があるときは Redis の判定で応答が決まる
- **WHEN** 両方の環境変数がある状態で、Redis の判定が「上限を超えた」を返す
- **THEN** メモリの回数がまだ上限に届いていなくても、呼び出しは断られる
- **AND** Redis の判定が「通す」なら、メモリの回数は増えない

#### Scenario: 同じ Redis を使う 2 つのインスタンスは合わせて数える
- **WHEN** 同じ Redis（テストでは同じ偽の Redis）を使う 2 つの limiter に、同じキーで合わせて上限を超えるまで呼ぶ
- **THEN** 合わせた回数が上限を超えた呼び出しが断られる

#### Scenario: OGP は環境変数があっても Redis を使わない
- **WHEN** 両方の環境変数がある状態で `GET /api/ogp` を呼ぶ
- **THEN** Redis に問い合わせず、メモリで数える

#### Scenario: 本番と Preview のキーは分かれる
- **WHEN** `VERCEL_ENV=production` と `VERCEL_ENV=preview` で同じユーザー・同じ対象のキーを作る
- **THEN** 2 つのキーは違う文字列になり、どちらにも対象の名前が入る

## ADDED Requirements

### Requirement: 端末での暗号化の操作の回数の上限

サーバーは次の呼び出しの回数を、決めた単位と窓（固定の時間の区切り）ごとに数え、上限を超えた呼び出しを断る SHALL。

| 対象（1 行の中は合わせて数える） | 単位 | 上限 |
|------|------|------|
| `e2ee.setup` | ユーザー | 20 回 / 1 時間 |
| `e2ee.addWrap`・`e2ee.replaceRecovery` | ユーザーと送信元 IP のそれぞれ | 10 回 / 24 時間 |
| `e2ee.pendingRows`・`e2ee.reencrypt`・`e2ee.completeMigration` | ユーザー | 120 回 / 1 分 |
| `e2ee.requestReset`・`e2ee.executeReset` | ユーザー | 20 回 / 1 時間 |

`e2ee.deleteWrap` と `e2ee.cancelReset` は数えない。

#### Scenario: 作り直しの申し込みは 1 時間に 20 回を超えると断り、取り消しは断らない
- **WHEN** 1 人のユーザーが 1 時間の窓の中で `e2ee.requestReset` を 21 回呼んだ後、正しい `authKey` で `e2ee.cancelReset` を呼ぶ
- **THEN** 21 回目の申し込みは `TOO_MANY_REQUESTS` で断られ、取り消しは通る

#### Scenario: 違う authKey の包みの変更は回数に数えない
- **WHEN** 違う `authKey` で `e2ee.addWrap` を 10 回呼んだ後、正しい `authKey` で呼ぶ
- **THEN** 最後の呼び出しは回数の上限では断られない（セッションだけを持つ他人が、鍵を持つ本人の回数を使い切れない）
