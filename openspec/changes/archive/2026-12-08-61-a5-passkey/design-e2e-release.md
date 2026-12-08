# Design（D9）: E2E とリリース

`design.md` の続き。

- E2E は `e2e/auth/passkey.spec.ts`（chromium-auth だけ）。CDP の `WebAuthn.enable` と `WebAuthn.addVirtualAuthenticator`（`protocol: "ctap2"`・`transport: "internal"`・`hasResidentKey: true`・`hasUserVerification: true`・`isUserVerified: true`・`automaticPresenceSimulation: true`）を使う。`isUserVerified: false` の認証器では、UV が required なのでブラウザが登録・ログインを断る（サーバーの UV の確認には届かない）。サーバーの UV の確認は、`@simplewebauthn/server` のテスト用の鍵で UV のフラグのない応答を組み立てた実 DB のテストで確かめる。E2E のパスキーのリクエストには `x-real-ip` をテストごとに変えて付け、IP ごとの rateLimit に当たらないようにする。パスキーの登録はログインの直後（fresh）に行う
- 10 分を過ぎたセッションでのパスキーでの確かめ直しも E2E にせず、実 DB のテスト（本人のパスキーの応答で新しいセッションになり登録・削除できる、別のユーザーのパスキーの応答は 403 でセッションが作られない）とコンポーネントのテスト（ダイアログ → `signIn.passkey` → 操作を続ける、取り消しで再ログインの案内、0 件・非対応では案内だけ）に分ける
- 10 分を過ぎたセッションは、実 DB のテスト（`*.db.test.ts`）で `auth_sessions.created_at` を 11 分前に書き換えて確かめる。「ログインし直す」の流れは E2E にせず、コンポーネントのテスト（`SESSION_NOT_FRESH` で案内が出る、押すと `/login?reauth=1&callbackUrl=/settings` に移る、再ログインのモードでアドレスが固定される）と、実 DB のテスト（古いセッションのユーザーが新しくログインしたセッションなら登録できる）に分ける
- 段階: **A5a**（D1〜D6。サーバー・環境変数・設定画面・通知）→ **A5b**（D7・D8）。どちらも develop の Preview ではパスキーが無効なので、Preview では UI が出ないこと・`/api/auth/passkey/*` が 404 なことを確かめる。本番の `NEXT_PUBLIC_PASSKEY_ENABLED` は A5b が main に出るまで入れない（ログインできないパスキーを登録させないため）。入れていない間は UI が出ず API も 404 なので、A5a だけを含む develop を main へ出してもよい（2026-12-08 ユーザー承認）
- マイグレーション（0007。D2）は、main への push の migrate（承認つき）で当てる。#164 の「main へのマージの前の手動の migrate」は使わない。新しい kind を書くのはパスキーが有効なとき（`NEXT_PUBLIC_PASSKEY_ENABLED=true`）だけで、本番ではフラグを A5b まで入れないので、コードが migrate より先に出ても新しい値は書かれない（無効なときはパスキーの API が route で 404 になり、hooks に届かない。route のテストの「無効なときはパスキーの API が 404 になる」）。また、手動の migrate の `Check request` は制約の削除（DROP CONSTRAINT）で止まる
- 本番でフラグを入れるのは、0007 の migrate が成功した後にする
- 本番（R2）: 0007 の migrate の成功を確かめてから、main へのマージの前に、Vercel の Production に `PASSKEY_RP_ID=list.kounoco.net` と `NEXT_PUBLIC_PASSKEY_ENABLED=true` を入れる（`NEXT_PUBLIC_` はビルド時に埋め込まれるので、先に入れてからデプロイする。入れずにマージしても、パスキーが無効のまま動く）。デプロイの後、自分の端末で「登録 → 通知のメール → ログアウト → パスキーでログイン → 設定で削除 → 通知のメール」を確かめる
- 戻し方: Vercel の Instant Rollback か、`NEXT_PUBLIC_PASSKEY_ENABLED` を消して再デプロイ。`passkeys` の行は残っても害はない
