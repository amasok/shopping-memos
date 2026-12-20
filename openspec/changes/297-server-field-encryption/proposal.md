# Proposal: 個人情報が入りうる値を、サーバーで暗号化して DB に保存する（#297）

Issue: #297（https://github.com/amasok/shopping-memos/issues/297）

**状態: ユーザーの確認待ち。**

## Why

アイテム名・メモ・タグ名・リスト名・購入場所・グループ名・表示名・パスキーの名前・メールアドレス・同期の操作の記録（`sync_operations.payload`）が、DB に平文で入っている。DB のディスクと通信は暗号化されている（Neon の保存時の暗号化と TLS）が、DB の中身やバックアップ（PITR を含む）が漏れると、そのまま読める。

アプリのサーバーで暗号化してから書き、読むときに復号すれば、DB とバックアップだけが漏れても値は読めない。アプリのサーバーが乗っ取られたときは守れない（それは E2EE の #299・#300 で扱う）。

## What Changes

- 次の列の値を、アプリのサーバーで AES-256-GCM で暗号化して書き、読むときに復号する。**列は増やさず、同じ列の値を暗号文に置き換える**（design の D1）
  - `items.name`・`memo`、`tags.name`、`shopping_lists.name`・`location`、`list_items.name`・`memo`、`groups.name`、`users.name`、`passkeys.name`、`sync_operations.payload`、`users.email`
- 暗号文は、方式と鍵の版を先頭に持つ文字列（`s1.<鍵の版>.<本体>`）にする。鍵は Vercel の秘密の値に置き、版を上げて入れ替えられるようにする
- メールアドレスは、ログインの検索と一意性のために、正規化した値の HMAC の列 `users.email_hash` を足す（`otp_events.email_hash` と同じやり方。鍵は別）。ログインでのユーザーの検索は、この列で引く
- SQL で値の中身を使っているところを、アプリ側に移す
  - 商品の名前での検索（`like(items.name, …)`）→ スコープの商品を読んで、アプリで部分一致を見る
  - タグの一覧の並び（`orderBy(tags.name)`）→ アプリで名前の文字コードの順（UTF-16 の比較）に並べる。端末の DB の並びと同じになる
  - 名前での突き合わせ（`catalogItemScope.ts` の `findScopedCandidatesByNames`・`deleteScopedItemsByName`、`DataMergeService.ts` の `findOwnTagIdByName`）→ スコープの行を読んで復号し、アプリで比べる。名前の HMAC の列は作らない（#298 で端末に移すため）
- 既存の平文は、書き戻しのバッチで暗号文に置き換える。読み出しは、移行の間だけ平文も受け付け、移行が済んだら暗号文だけを受け付ける
- 書き戻しのバッチと鍵の入れ替えは、Vercel の上で動く保守用の API（秘密のトークンで守る）から流す（design の D6）

段階に分けて実装する（tasks.md）。段階 1〜3 を 1 つのリリース（A）で出し、本番で書き戻しを済ませてから、段階 4 をもう 1 つのリリース（B）で出す。

## 影響するモード

- **サーバーファースト・ローカルファースト（ログイン中）**: サーバーの DB に入る値が暗号文になる。画面の表示・同期の結果は変わらない（タグの一覧のサーバーの並びだけ、DB の照合順序の順から文字コードの順に変わる）
- **ゲスト**: 変わらない。端末の IndexedDB は平文のまま（#299 の決定、2026-12-20）

## 対象外（Non-goals）

- E2EE（#299・#300）。#299 のための列や鍵の仕組みは入れない。暗号文の先頭の方式（`s1`）で、あとから別の方式の値を同じ列に入れられる形にだけしておく
- アプリのサーバーが乗っ取られたときの守り、DB に書き込める攻撃者による値の入れ替え（同じ列の別の行への付け替え）
- Issue に挙げていない列: `auth_verifications.identifier`（`sign-in-otp-<メール>`。数分で消える）、`auth_sessions.ip_address`・`user_agent`、`otp_events.ip`、Auth.js の古いテーブル（#61 A6 の contract で消す）。扱うなら別の Issue にする
- 端末の IndexedDB の暗号化（#299 で平文のままと決めた）
- 名前の HMAC での突き合わせ（#298 で突き合わせを端末に移す）
- `sync_operations` の結果を SQL で数えること（payload が暗号文になるので、数えるときはアプリの関数で復号する。いまは作らない）

## ユーザーが決めたこと

- サーバー側の暗号化を E2EE より先に進める（Issue の本文）
- #299 の方針（2026-12-20）: 端末の IndexedDB は平文のまま。サーバーに残る古い平文は移行のあとで消し、バックアップは保存期間が過ぎるのを待つ

## ユーザーに決めてほしいこと

1. **列の持ち方**（design の D1）: 同じ列の値を暗号文に置き換える（推奨。列の追加・平文の列の削除・二重書きが要らない）か、Issue の案どおり暗号文の列を足して平文の列をあとで消すか
2. **書き戻しのバッチを流す場所**（design の D6）: Vercel の上の保守用 API（推奨。鍵が Vercel の外に出ない）か、GitHub Actions の手動のワークフロー（鍵を GitHub の本番の環境の secret にも置く）か
3. **Issue にない列のメール・IP**（`auth_verifications.identifier` など）: 別の Issue にする（推奨）か、#297 に入れるか

## Impact

- コード: `src/infrastructure/crypto/`（新規）、`src/infrastructure/db/drizzle/schema.ts`（列の型）、`src/infrastructure/auth/server.ts`（adapter を包む）、`DrizzleItemRepository.ts`・`DrizzleTagRepository.ts`・`catalogItemScope.ts`・`DataMergeService.ts`・`OtpEventRepository.ts`、`src/app/api/maintenance/`（新規）、`src/app/api/e2e/seed/route.e2e.ts`
- DB: expand（`users.email_hash` と一意のインデックス）をリリース A、contract（`users.email` の一意の制約を外し、`email_hash` を NOT NULL）をリリース B
- 運用: Vercel の秘密の値（`FIELD_ENCRYPTION_KEYS`・`FIELD_ENCRYPTION_ACTIVE_KEY`・`EMAIL_LOOKUP_KEY`・`MAINTENANCE_TOKEN`、書き込みの切り替えの `FIELD_ENCRYPTION_WRITE`）を、Production・Preview・Development に別々の値で置く。リリース A のあとに書き戻しを流す
- 文書: `docs/design-doc.md` の「6. データモデル」と「環境とデプロイ」、`.env.example`
