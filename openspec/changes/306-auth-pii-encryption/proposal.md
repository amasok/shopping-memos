# Proposal: 認証まわりのメールと IP を暗号化し、ログイン履歴を残す（#306）

Issue: #306（https://github.com/amasok/shopping-memos/issues/306）

**状態: ユーザーの承認の前。**

## Why

#297 で商品名やメールアドレスは暗号化したが、認証まわりの表には、メールアドレス・IP アドレス・ブラウザの情報（User-Agent）が平文で残っている。DB やバックアップが漏れると、だれがどこから使っているかが読める。

一方で、不正ログインを調べるには、IP と端末の情報が要る。今はセッションの行にしかなく、ログアウトすると消えるので、調べたいときに残っていない。

## What Changes

### 列ごとの扱い

| 列 | 今 | これから |
|---|---|---|
| `auth_sessions.ip_address`・`user_agent` | 平文 | サーバーの鍵で暗号化（#297 の `encryptedText`） |
| `otp_events.ip` | 平文 | 暗号化。同じ IP の回数を数えるため、鍵付きハッシュ（HMAC）の列 `ip_hash` を足す |
| `auth_verifications.identifier` | `sign-in-otp-<メール>` の平文 | HMAC に置き換える（元には戻せない。調査には使わない） |
| `auth_verifications.value` | パスキーの登録の途中の値に、メールアドレスの平文が入る | 暗号化。**Issue の一覧にないが、同じ表のメールなので入れる** |
| `rate_limits.key` | `<IP>\|<パス>` の平文 | HMAC に置き換える。**これも一覧にないが、IP の平文なので入れる** |
| `users.image` | 以前の Google ログインで入った画像の URL | 使うのをやめ、値を消す（列は残す） |
| `users.email` | #297 で暗号化済み | 変えない。サーバーは今までどおり復号できる |

### 足すもの

- **ログイン履歴**（`login_events`）: ログインに成功するたびに、日時・方法（メールのコード / パスキー）・IP・User-Agent を残す。IP と User-Agent は暗号化する。90 日で消す
- **期限を過ぎた記録の掃除**: ログイン履歴（90 日）・`otp_events`（30 日）・期限の切れたセッションと検証の行を、ログインと同期のついでに 1 日 1 回消す。今は、期限の切れたセッションの行が残り続けることがある
- **調査用の API**: 運営者が、メールアドレスを 1 つ指定して、その利用者の記録を復号して見る。専用のトークンを、調べる間だけ置く。見たことも記録に残す
- **プライバシーポリシー**: 残す情報・目的・期間を書く（文は design の D8）

既存の平文は、今ある保守用の API の `encrypt` で暗号化し直す。2 回のリリース（A: 足す・両方読める、B: 平文を受け付けない）に分ける。

## 影響するモード

- **ログイン中（ローカルファースト）**: 画面と使い方は変わらない。ただし、設定画面のプロフィール画像（以前 Google でログインしていた人だけ）は、共通の人のアイコンになる
- **ゲスト**: 変わらない（サーバーに認証の記録がない）

## ユーザーが決めたこと（2026-12-22）

- IP とブラウザの情報は、不正ログインの調査のために残し、暗号化する
- セッションの 2 列は `encryptedText`、`otp_events.ip` は HMAC と暗号文の両方（30 日は変えない）
- ログイン履歴を足し、90 日で消す
- `users.image` は、使っていなければ消す

## ユーザーに決めてほしいこと

design と specs は、おすすめの案で書いた。

1. **ログイン履歴に、失敗したログインも入れるか**
   - **A（おすすめ）: 成功だけ。** コードの照合・ロックは、今も `otp_events` に日時と IP が 30 日残るので、調査ではそれを一緒に見る
   - B: 失敗も入れる。失敗の User-Agent も 90 日残る。ログインしていない他人が行を増やせるので、別の上限が要る
2. **`users.image` を消してよいか。** 新しい値は入らないが、以前の Google の画像があれば設定画面に出るので、「使っていない」とは言い切れない
   - **A（おすすめ）: 消す。** 画像を変える手段がもうなく、出るのは本人の設定画面だけ
   - B: 残して暗号化する
3. **調査のときの見かた**
   - **A（おすすめ）: Vercel の上の調査用 API。** 本番の鍵を手元に置かずに済む。専用のトークンは、調べる間だけ置く
   - B: 手元のスクリプト。API は増えないが、本番の DB の接続先と鍵を手元に置く

## 対象外（Non-goals）

- 利用者が自分のログイン履歴を見る画面、見慣れない端末からのログインの知らせ
- IP から利用者を探すこと、IP からの地域の推定、不正の自動判定
- Auth.js の古い表（`accounts`・`sessions`・`verification_tokens`）。#61 A6 で表ごと消す
- `users.image` の列そのものの削除（Better Auth の標準の項目のため）
- DB の外に渡る IP（Turnstile の確認、Upstash Redis の回数のキー、Vercel のログ）
- アプリのサーバーが乗っ取られたときの守り（鍵はサーバーにある）
- アカウントの削除の機能（今はない）

## Impact

- コード: `src/infrastructure/crypto/`、`src/infrastructure/db/drizzle/{schema,encryptedText}.ts`、`src/infrastructure/auth/{server,encryptingAdapter}.ts`、`src/modules/identity/`、`src/infrastructure/trpc/routers/sync.ts`、`src/app/api/maintenance/auth-records/`（新規）、`src/app/privacy/`、`src/app/settings/`、`src/contexts/AuthContext.tsx`
- DB: A で表 2 つ・列 1 つ・インデックスを足す。B で `otp_events.ip_hash` を NOT NULL にし、残った平文と `users.image` の値を消す（列・表・インデックスの削除はない）
- 環境変数: 新しい鍵は要らない。調べるときだけ `AUTH_INVESTIGATION_TOKEN` を置く
- #299: 段階 6 の知らせのメールは `users.email` の復号に頼る。この change は `users.email` を変えないので、設計どおり送れる
