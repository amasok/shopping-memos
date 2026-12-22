# auth

## ADDED Requirements

### Requirement: パスキーを有効にできる環境と、RP ID・オリジンの固定

システムは、パスキーが有効なとき、WebAuthn の RP ID を環境変数 `PASSKEY_RP_ID` の値に固定し、リクエストの Host ヘッダからは決めてはならない（MUST NOT）。受け付けるオリジンは `BETTER_AUTH_URL` だけとする（`BETTER_AUTH_TRUSTED_ORIGINS` の Preview のホストは含めない）。サーバーの起動時に、次のどれかに当たれば止める: 本番・Vercel・本番のビルド（`NODE_ENV=production`。E2E を含む）で有効なのに `PASSKEY_RP_ID` がない、ホスト名の形でない、`BETTER_AUTH_URL` のホストと一致しない、Vercel の Preview で有効なのに `BETTER_AUTH_URL` のホストが `vercel.app` かその下の名前である（デプロイごとに変わる URL で登録したパスキーは使えなくなるため）。固定のドメインを付けた Preview では、本番と同じ条件で有効にできる。

#### Scenario: vercel.app の Preview でパスキーを有効にすると起動で止まる
- **WHEN** `VERCEL_ENV=preview`・`NEXT_PUBLIC_PASSKEY_ENABLED=true` で、`BETTER_AUTH_URL` を `vercel.app` の下の URL にし、`PASSKEY_RP_ID` をそのホストにして、認証の環境変数を確かめる
- **THEN** 設定のエラーになり、エラーのメッセージには環境変数の名前だけが入る

#### Scenario: 固定のドメインの Preview ではパスキーを有効にできる
- **WHEN** `VERCEL_ENV=preview`・`BETTER_AUTH_URL=https://list-dev.kounoco.net`・`PASSKEY_RP_ID=list-dev.kounoco.net` で、パスキーを有効にして確かめる
- **THEN** エラーにならず、RP ID は `list-dev.kounoco.net` になる

#### Scenario: 固定のドメインの Preview でも RP ID が合わないと起動で止まる
- **WHEN** `VERCEL_ENV=preview`・`BETTER_AUTH_URL=https://list-dev.kounoco.net` で、`PASSKEY_RP_ID` を `list.kounoco.net`・`kounoco.net`・未設定のそれぞれにして、パスキーを有効にして確かめる
- **THEN** どれも設定のエラーになる

#### Scenario: RP ID がアプリのホストと合わないと起動で止まる
- **WHEN** `VERCEL_ENV=production`・`BETTER_AUTH_URL=https://list.kounoco.net` で、`PASSKEY_RP_ID` を `shopping-memos.vercel.app`・`kounoco.net`・`https://list.kounoco.net`・未設定のそれぞれにして、パスキーを有効にして確かめる
- **THEN** どれも設定のエラーになる

#### Scenario: RP ID がアプリのホストと同じなら起動できる
- **WHEN** `VERCEL_ENV=production`・`BETTER_AUTH_URL=https://list.kounoco.net`・`PASSKEY_RP_ID=list.kounoco.net` で、パスキーを有効にして確かめる
- **THEN** エラーにならず、RP ID は `list.kounoco.net`、受け付けるオリジンは `https://list.kounoco.net` だけになる

#### Scenario: Preview のホストのオリジンからの応答ではパスキーを使えない
- **WHEN** `BETTER_AUTH_TRUSTED_ORIGINS` に別のホストを入れたサーバーで、clientData の origin がそのホストの登録の応答と認証の応答を、登録の確認とログインの確認の API に送る
- **THEN** どちらも断られ、パスキーは保存されず、セッションも作られない

#### Scenario: ローカルでは RP ID を省くとアプリのホストを使う
- **WHEN** Vercel の外の開発（`NODE_ENV=development`）で、`BETTER_AUTH_URL=http://localhost:3000`、`PASSKEY_RP_ID` を未設定にして、パスキーを有効にして確かめる
- **THEN** RP ID は `localhost` になる

## REMOVED Requirements

### Requirement: パスキーの RP ID とオリジンの固定

**Reason**: Preview で一律に止める決まりを、固定のドメインの Preview では有効にできる形に変えるため（#347）。

**Migration**: 「パスキーを有効にできる環境と、RP ID・オリジンの固定」に置き換える。Preview の条件のほかは同じ。
