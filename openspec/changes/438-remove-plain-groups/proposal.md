# Proposal: 平文のグループの仕組みと 8 文字の招待コードを消す（#438）

Issue: #438（https://github.com/amasok/shopping-memos/issues/438）

**状態: 承認待ち。** 実装は、#428（グループの商品を外部のエージェントから使う）が本番に出て、archive された後に始める。同じファイルを触るため。

## Why

本番のグループは、2026-12-26 に全部、端末での暗号化（#300）に切り替わった。平文のグループの仕組みと 8 文字のコードは、もう要らない。残すと、鍵の準備がまだの人がグループを作ったときに、今でも平文のグループができる。

## What Changes

- **平文のグループを作れなくする。** 準備がまだの人が「作成」を押したら、そのシートの中で準備（「グループの暗号化の準備をする」）を求め、済んだらそのまま作れる。入れた名前は残る
- **8 文字のコードをなくす。** グループの画面のコード・再発行・受け付けの切り替えと、参加のシートの「招待コードをお持ちの方」を消す。招待はメールと QR コードだけになる
- **参加は今のまま。** 準備がまだの人には、QR コードの読み取りと届いた招待の画面が、すでに先に準備を求めている
- **平文のグループの読み書き・切り替えの処理と、環境変数 `E2EE_GROUP_ENCRYPTION` を消す**
- **DB から消す（contract）**: 表 `invite_links`・`invite_code_attempts`、列 `groups.invite_code`・`invite_enabled`・`invite_code_expires_at`
- **戻し方が変わる。** 「スイッチを切って、新しいグループを平文で作らせる」戻し方はなくなる（design.md の D6）

リリースは 2 回に分ける。A で平文のグループとコードを新しく作れなくし、平文のグループが 0 のままなのを確かめてから、B で残りの処理と DB の列・表を消す。

## 影響するモード

- **ログイン中**: グループの作成・招待・参加の画面。今あるグループの使い方と商品は変わらない
- **ゲスト**: 変わらない（グループを使えない）

## 対象外（Non-goals）

- 端末に残った平文の変更と行を、グループの鍵で包み直す処理。しばらく開いていない端末に残っているかもしれないので、残す（design.md の D4）
- `groups` の暗号化の状態の列（`encryption_started_at`・`migrated_at` など）。#428 と、平文のグループが 0 なのを確かめるのに使う
- 個人のデータの移行と、そのスイッチ `E2EE_START_ENCRYPTION`
- 同期の版 3 を全員に断ること
- E2E の速さなど、招待のしかたを置き換えるほかの直し

## Impact

- コード: `src/app/groups/`、`src/components/features/groups/`、`src/hooks/data/`、`src/modules/identity/`、`src/modules/e2ee/`、`src/modules/sync/`、`src/infrastructure/sync/`、`src/infrastructure/trpc/routers/`、`src/infrastructure/env/switches.ts`、`src/infrastructure/rate-limit/policies.ts`、`src/app/privacy/page.tsx`
- DB: リリース A で `groups.invite_code` の NOT NULL を外す（expand）。リリース B で表 2 つと列 3 つを消す（contract）
- API: `identity.createGroup` は鍵が必須になる。`identity.joinByInviteCode`・`regenerateInviteCode`・`setInviteEnabled`、`groupKeys.start`・`pendingRows`・`reencrypt`・`complete` を消す
- E2E: 8 文字のコードと平文のグループを前提にした spec を、メールの招待と暗号化したグループに置き換える
- 運用の文書: `rollback.md` の 1.7、`encryption-keys.md` の 9

## 決めてほしいこと

| 決めること | 選択肢 | 勧める案 |
|---|---|---|
| 1. リリース A と B の間 | ア: 1 週間以上あける / イ: A を確かめたらすぐ | **ア**。B を出すと A より前には戻せなくなる。A で作成と招待に問題がないのを、実際の利用で確かめてからにする |
| 2. グループの暗号化を止めるスイッチ | ア: なくす / イ: 「新しいグループの作成を止める」スイッチとして残す | **ア**。平文で作る道がなくなるので、切ると作成が全部止まるだけになる。問題が出たら、直前のデプロイに戻すか、直して出す |
| 3. リリース A より古いアプリ | ア: B と一緒に `MIN_CLIENT_RELEASE` を上げて、更新させる / イ: 何もしない（更新の知らせだけ） | **ア**。B では古い画面のコードの入力や平文での作成が、分かりにくいエラーになる。未送信の変更は失われない。本番の環境変数なので、入れる前にもう一度確認を取る |
