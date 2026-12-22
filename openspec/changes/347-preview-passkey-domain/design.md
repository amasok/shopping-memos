# Design: 固定のドメインの Preview でパスキーを使えるようにする（#347）

## D1: 有効にできる条件

`src/infrastructure/auth/env.ts` の `resolvePasskey`（infrastructure 層）だけを変える。`VERCEL_ENV=preview` なら一律に断るのをやめ、`BETTER_AUTH_URL` のホストが `vercel.app` か `.vercel.app` で終わるときだけ断る。その後は本番と同じ道（`PASSKEY_RP_ID` が必須で、ホストと完全に一致）を通す。

- ドメインの名前（`list-dev.kounoco.net`）はコードに書かない。環境変数だけで決まる形を保つ
- 受け付けるオリジンは、本番と同じく `BETTER_AUTH_URL` だけ。同じデプロイを `*.vercel.app` の URL で開くとパスキーのボタンは出るが、オリジンが違うのでログインはできない（コードのログインも、今と同じオリジンの確認で断られる）

## D2: ドメインの名前

本番の `list.kounoco.net` の下の名前（`dev.list.kounoco.net` など）にしない。WebAuthn では、下の名前のページから親のドメインの RP ID を指定できるので、本番のパスキーを Preview の画面から求められるため。横に並ぶ `list-dev.kounoco.net` なら指定できない。

セッションの Cookie はホストごと（`Domain` を付けない）なので、本番と Preview で混ざらない。

## D3: ドメインの割り当て

- `infra/domain.tf`: `vercel_project_domain` を足し、`git_branch = "develop"` にする。手元で plan・apply する（`infra/README.md`）
- DNS の CNAME は、非公開の infra のリポジトリで足す（プロキシ OFF。list.kounoco.net と同じ）
- 順番は Vercel → DNS。CNAME だけが先にあると、ほかの Vercel のアカウントがこのドメインを付けられる。外すときは逆の順
- Vercel Authentication（Standard Protection）は、本番のドメイン以外にかかる。新しいドメインにもかかっていることを、ログインしていない状態で開いて確かめる。かかっていなければ、環境変数を替える前に止めて直す（Preview の Turnstile はテスト用のキーで常に通るため）

## D4: 出す順番

環境変数を先に入れると、今のコードでは Preview が起動で止まる。

1. コードを develop に入れる（環境変数がないので、動きは変わらない）
2. ドメインを割り当て、DNS を足し、証明書と Vercel Authentication を確かめる
3. Preview の環境変数を入れる: `BETTER_AUTH_URL=https://list-dev.kounoco.net`・`PASSKEY_RP_ID=list-dev.kounoco.net`・`NEXT_PUBLIC_PASSKEY_ENABLED=true`
4. develop を再デプロイし（`NEXT_PUBLIC_` はビルドで埋め込まれる）、実機で確かめる

戻すときは、`NEXT_PUBLIC_PASSKEY_ENABLED` と `PASSKEY_RP_ID` を消し、`BETTER_AUTH_URL` を前の値に戻して再デプロイする。

DB の変更はない。

## リスク

- Vercel のカスタムドメインの割り当てが増えるので、証明書の発行を待つ時間がある（数分）
- `list-dev.kounoco.net` を外したり名前を変えたりすると、Preview で登録したパスキーは使えなくなる
