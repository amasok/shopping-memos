# Shopping Memos 設計書（Design Doc）

最終更新: 2026-12-24（develop の 9ed393b）

## 1. この文書について

- システム全体の今の構成と、これから目指す構造・リファクタの段取りをまとめる。新しく入った人（人もエージェントも）が全体を掴むための文書
- 機能ごとの振る舞いの正は `openspec/specs/`、進行中の変更は `openspec/changes/`（`.claude/rules/feature-design.md`）。タスクの正は GitHub Issues
- 同期（#62）の設計の経緯と `sync.push`・`sync.pull` の細部は `docs/features/offline-support.md`、ADR（`docs/adr/`）とのずれは「9. ADR との関係」
- コードと食い違ったらコードが正。気づいたらこの文書を直す

## 2. システムの全体像

家族と共有できるお買い物メモ帳の PWA。ログインなし（ゲスト）でもグループ以外の機能を端末内だけで使え、ログインするとグループ（家族）でデータを共有できる。

```mermaid
flowchart LR
  subgraph Browser["ブラウザ（PWA）"]
    UI["Next.js App Router の画面<br/>（クライアントコンポーネント中心）"]
    Hooks["hooks/data/*<br/>useCatalogSource で切り替え"]
    Guest[("Dexie: ShoppingMemosDB<br/>ゲスト用")]
    UserDb[("Dexie: ShoppingMemosDB-u-{id}<br/>ユーザー用・syncQueue")]
    Engine["SyncEngine<br/>（SyncProvider）"]
    SW["Serwist SW<br/>アプリシェルのキャッシュ"]
  end
  subgraph Vercel["Vercel（sin1）"]
    TRPC["tRPC v11<br/>/api/trpc"]
    Auth["Better Auth<br/>/api/auth"]
    OGP["/api/ogp"]
    Mods["modules/*<br/>catalog・shopping・identity・sync・e2ee・notifications"]
  end
  PG[("PostgreSQL 16<br/>Neon（本番）/ Docker（ローカル）")]

  UI --> Hooks
  Hooks -->|ゲスト| Guest
  Hooks -->|ログイン中| UserDb
  Hooks -->|グループ・鍵・お知らせなど| TRPC
  Engine -->|sync.push / sync.pull| TRPC
  Engine --- UserDb
  TRPC --> Mods --> PG
  Auth --> PG
```

### 技術スタック（package.json）

| 分類 | 採用 |
|------|------|
| フレームワーク | Next.js 16（App Router）、React 19、TypeScript |
| API | tRPC v11 + TanStack Query v5（superjson） |
| 認証 | Better Auth（`src/infrastructure/auth/server.ts`）。メールのコード（OTP）とパスキー。セッションは DB（`auth_sessions`、30 日）で、cookieCache は使わない |
| 暗号化 | サーバーの列の暗号化（#297。`src/infrastructure/crypto/`）と、端末での暗号化（E2EE。#299・#300。`src/modules/e2ee/`） |
| サーバー DB | Drizzle ORM / drizzle-kit、PostgreSQL 16（ローカルは Docker、本番・Preview は Neon） |
| ローカル DB | Dexie 4（IndexedDB）+ dexie-react-hooks |
| バリデーション | Zod v4（`src/shared/schemas/`。tRPC の入力とクライアントで共有） |
| PWA | Serwist 9（`src/app/sw.ts`）、`src/app/manifest.ts` |
| テスト | Vitest + Testing Library、Playwright（E2E）、実 DB のテスト（`npm run test:db`） |

### Service Worker（Serwist）

- ビルド時のマニフェストとアプリシェル（`src/lib/sw/config.ts` の URL）をプリキャッシュ。document の取得に失敗したら `/~offline`
- `/api/**` は NetworkOnly（Cache Storage に残さない）。RSC・document は NetworkFirst（3 秒）、画像は SWR、フォントは CacheFirst（`src/lib/sw/runtime-caching.ts`）
- 新しい SW は waiting で待ち、利用者が［更新］を選ぶと `SKIP_WAITING` で入れ替わる
- kill switch: `NEXT_PUBLIC_SW_ENABLED=false`（段階 1: 登録解除とキャッシュ削除）、`SW_KILL_SWITCH=true`（段階 2）。手順は offline-support.md「kill switch」

### 環境とデプロイ

| 環境 | ブランチ | Vercel | DB | migrate |
|------|---------|--------|----|---------|
| 本番 | production（Actions が進める） | Production | Neon の本番ブランチ | `v*` のタグ（release.yml `migrate`。承認の後、デプロイの前） |
| Preview | develop（Actions が進める） | Preview | Neon の develop ブランチ | main への push（preview.yml `migrate-develop`。デプロイの前） |
| ローカル | 作業ブランチ | — | Docker の postgres | `npm run db:migrate`。E2E は実行ごとの DB（`npm run test:e2e:local`） |

- 作業は main に集め、本番には `v*` のタグで出す（`docs/operations/release.md`）。Vercel は production と develop だけデプロイする（`vercel.json`）
- 列の暗号化の鍵（`FIELD_ENCRYPTION_KEYS`・`EMAIL_LOOKUP_KEY` など。#297）は Vercel の Sensitive の環境変数に置き、Production と Preview は同じ値にする（Preview がつながる Neon の develop ブランチは本番から作られ、`DATABASE_URL` の項目も共通のため）。ローカル・テストは固定のテスト用の鍵。既存の値の書き戻しと鍵の入れ替えは保守用の API（`/api/maintenance/encryption`。`MAINTENANCE_TOKEN` が無ければ 404）と `scripts/encryption-maintenance.sh` で行う。手順は `docs/operations/encryption-keys.md`
- CI: main 向けの PR と `v*` のタグで lint・typecheck・unit test（カバレッジ付き）・build・E2E（分けて同時に流す）
- 運用の細かい規則は `.claude/rules/team-operation.md`

## 3. 境界づけられたコンテキストと層

### コンテキスト

```mermaid
flowchart TB
  identity["identity<br/>グループ・メンバー・退会・アドレスの変更"]
  catalog["catalog<br/>商品（items）・タグ・item_tags"]
  shopping["shopping<br/>買い物リスト・リストの商品・購入履歴"]
  sync["sync<br/>push / pull / merge・操作の記録"]
  notifications["notifications<br/>お知らせ"]
  e2ee["e2ee<br/>鍵・暗号化したグループ"]
  shopping -->|商品のスナップショット・購入済みにする| catalog
  catalog -->|所有・グループの範囲| identity
  shopping -->|所有・グループの範囲| identity
  sync -->|各コンテキストの表に適用| catalog
  sync --> shopping
  sync -->|鍵とグループの状態で受け付けを決める| e2ee
  identity -->|鍵と、暗号化したグループの操作| e2ee
  identity -->|出来事と一緒に記録する| notifications
  e2ee -->|出来事と一緒に記録する| notifications
```

| コンテキスト | 持つもの | 主なコード |
|-------------|---------|-----------|
| catalog | 商品（名前・数量・メモ・購入日時。URL の列はなく、メモの中の最初の URL から OGP を表示する）、タグ | `src/modules/catalog/`、`routers/catalog.ts` |
| shopping | 買い物リスト（status: in_progress / completed）、リストの商品（カタログのスナップショット）、購入履歴（`purchasedAt` が入ったリスト） | `src/modules/shopping/`（サーバーでは `sync.push` から呼ぶ。専用の router はない） |
| identity | グループ、メンバー（owner / member）、退会（#360）、ログイン用のメールアドレスの変更（#462）、認証の記録（#306） | `src/modules/identity/`、`routers/identity.ts`・`routers/accountDeletion.ts`・`routers/emailChange.ts` |
| sync | 同期操作の記録（`sync_operations`）、push・pull・ゲストのデータの merge | `src/modules/sync/`、`routers/sync.ts`、`src/infrastructure/sync/` |
| e2ee | 個人の鍵の組と包み（#299）、グループの鍵と入れ替え、グループの招待（メール・QR コード。#300）。鍵を扱う処理は端末（`application/client/`・`domain/crypto/`）にあり、サーバーは鍵の包みだけを持つ（外部のエージェントをつないだ人の要求の間だけ、個人のデータの鍵と、許可されたグループの鍵を開く。#304・#428）。グループを外部のエージェントに使わせる設定と、メンバーの許可（#428） | `src/modules/e2ee/`、`routers/{e2ee,groupKeys,groupInvites,groupAgents}.ts` |
| mcp | 外部のエージェントのトークン（発行・取り消し）と、エージェントが使う道具（#304・#428。個人と、許可されたグループの商品の一覧・追加・更新・削除と、買い物リストの作成。書くには「追加と変更」、消すには「削除」の許可が要る。書く前に、種類と件数をお知らせに残す。進行中のリストに入っている商品は消さない。#433）。要求の間だけ、トークンから導いた鍵で個人のデータの鍵を開く。グループの鍵は、使えるグループを選んだときだけ開く。`MCP_SERVER` が on のときだけ動く | `src/modules/mcp/`、`src/app/api/mcp/`、`routers/mcpTokens.ts` |
| notifications | お知らせ（#376）。identity と e2ee と mcp の出来事を、出来事と同じトランザクションで記録する（`runWithNotices.ts`）。ほかのコンテキストは呼ばない。「対応が済んだか」は router が e2ee と identity の読み取りを組み合わせて調べる。コミットの後に、応答と切り離してプッシュを送る（`dispatchPush.ts`） | `src/modules/notifications/`、`routers/notifications.ts` |

- 共有カーネル: `src/shared/schemas/`（Zod・`limits.ts` の上限）、`src/infrastructure/db/ownership.ts`（自分のデータか所属グループのデータか）
- データの範囲（スコープ）: 個人のデータは `userId` で、グループのデータは `groupId` で持つ。tRPC では `middleware/groupAuth.ts` がメンバーかを確かめる

### 層の構成（今）

```
src/modules/<context>/
├── domain/
│   ├── entities/        # interface と入力の型（振る舞いはほぼない）
│   ├── value-objects/   # shopping/ListStatus.ts だけ中身がある（他は .gitkeep）
│   ├── services/        # 純粋な規則（shopping: finishShopping, revertHistory, catalogMatch, snapshot, activeListExclusion など）
│   └── repositories/    # リポジトリの interface（一部が DbExecutor を import）
├── application/
│   ├── commands/ queries/   # .gitkeep だけ（ADR-003 の形は使っていない）
│   ├── services/        # catalog: ownership / shopping: shoppingCompletion, catalogItemScope /
│   │                    # sync: SyncPushService, SyncPullService, DataMergeService（Drizzle を直接使う）/
│   │                    # identity: EncryptedGroupService / e2ee: KeySetService, GroupKeyService など / notifications
│   └── pushPatches.ts   # sync だけ（push のパッチの検証）
└── infrastructure/
    ├── repositories/    # Drizzle の実装
    └── entityAccess.ts  # sync だけ（エンティティごとの表と所有の判定）
src/infrastructure/trpc/routers/*.ts   # 入力の検証・認可・サービスの呼び出し（一部はリポジトリを直接）
```

- identity の application のサービスは暗号化したグループの分だけで、ほかは router がリポジトリを直接呼ぶ
- 純粋なドメイン規則の例: `shopping/domain/value-objects/ListStatus.ts`（`canTransition` / `isInProgress`）

### クライアントの構成

```
src/app/*            画面（page.tsx）
src/hooks/data/*     useItems / useTags / useLists / useHistory / useGroups と各 Mutation
                     useCatalogSource() で ゲスト DB / ユーザー DB を切り替える
src/lib/db/*         Dexie の定義（ShoppingMemosDB）・ゲストのデータ
src/infrastructure/local/   端末の DB のリポジトリ（ゲストもユーザー DB も通る。ログイン中は syncQueue と同じトランザクションで書く）・キューの圧縮
src/infrastructure/sync/    SyncEngine・サーバーの行の反映（applyServerRows）
src/contexts/*       Auth → DataMerge → Sync → Group の Provider（src/app/providers.tsx）
                     その内側に AccountDeletion・Notifications（サーバーだけにある、画面をまたぐ状態）
```

## 4. データの流れ

### 2 つのモード

| モード | 条件 | 読み書き先 |
|--------|------|-----------|
| ゲスト | 未ログイン、またはログイン直後で merge が終わる前 | ゲスト DB `ShoppingMemosDB`（Dexie）。`syncQueue` には積まない |
| ローカルファースト（#62） | ログイン中で merge 済み（`resolveCatalogMode`、`useCatalogSource.ts`） | ユーザー DB `ShoppingMemosDB-u-<id>` に書いて `syncQueue` に積み、SyncEngine が push / pull |

tRPC にあるのは、同期（`sync.*`）・グループ（`identity.*`）・鍵と招待（`e2ee.*`・`groupKeys.*`・`groupInvites.*`）・退会・ログイン用のアドレスの変更（`emailChange.*`）・お知らせと、個人のタグの一覧（`catalog.getTags`。ゲストの取り込みの直前に読む）。カタログと買い物を tRPC で直に読み書きする経路はない。

```mermaid
sequenceDiagram
  participant G as ゲスト DB
  participant M as DataMergeContext
  participant S as サーバー
  participant U as ユーザー DB
  Note over G: 未ログインの間はここだけを使う
  M->>S: 自分の個人のタグを読む（catalog.getTags）
  M->>M: 同じ名前のタグは送らず、自分のタグの ID に付け替える（planGuestTagMerge）
  M->>S: ログイン後に一度 sync.merge（分割して送る。サーバーはタグを名前でまとめない）
  S-->>M: 取り込めた ID
  M->>G: 取り込めた分を消す・残りは pendingMerge へ
  M->>M: data-merge-completed-{userId} を記録してリロード
  Note over S,U: 以後は SyncEngine が U と S を同期（sync.push / sync.pull）
```

- ログアウトすると merge 済みの印を消し、空のゲストに戻る（offline-support.md「4b」）
- グループの選択は `GroupContext`（`selectedGroupId`）。グループの一覧は、merge の前は `identity.getGroups`、merge の後はユーザー DB のキャッシュ（pull のたびに上書き）から読む（ゲストはグループなし）
- お知らせは `NotificationsContext` が 1 つだけ持ち、ホーム・ヘッダーのベル・`/notifications` が同じものを見る。取り直すのは起動・画面に戻ったとき（前から 30 秒以上）・プッシュの合図が来たときだけ。端末の DB には置かず、利用者が替わったらメモリからも消す。グループの名前はサーバーに尋ねず、端末が持つ名前を ID で引く（#376）
- まとめて追加（`/lists/paste`。#493）は、貼り付けた文か、ほかのアプリの「共有」で受け取った文を並べ、選んだ行を 1 つのトランザクションでリストに入れる（`addNamesToList`）。共有の POST（manifest の `share_target` → `/share`）は Service Worker がメモリで受け（`src/lib/sw/shareInbox.ts`）、画面が 1 回だけ尋ねて受け取る。平文を端末に置かないため、Cache Storage・IndexedDB・URL は通さない。Service Worker がないとサーバーの `src/app/share/route.ts` に届くが、本文を読まずに同じ画面へ移すだけにする
- プッシュ通知は端末ごと。`PushContext` が、起動とセッションの入れ替わりのたびに購読と登録を確かめ直す。だれがオンにしたかを localStorage の `pushOwner` に置き、ログアウト・違う人のログインでは `releaseDevicePush`（`src/lib/push/pushSubscription.ts`）が前の人の購読を解く（#376）

## 5. 同期の仕組み（要約）

詳細は `docs/features/offline-support.md`「実装方針」。契約は `src/shared/schemas/sync.ts`。

### sync.push

- 入力: `{ protocolVersion, operations[≤100], expectedUserId }`。1 操作は `{ opId(uuid), entity: item|tag|list|listItem, entityId, type: create|update|delete|finishShopping|revertHistory, patch?, fieldTimes?, clientTime }`。複合操作（finishShopping / revertHistory）は list だけ
- 完了・取り消しのカタログの商品は、端末が名前で突き合わせて選び、書き換えた商品の ID を patch の `itemIds` で送る（完了は、照合に使ったチェック済みのリストの商品の ID `checkedEntryIds` も）。サーバーは名前を読まず、`itemIds` のうちリストと同じスコープの商品だけを書き換える。`checkedEntryIds` がサーバーのチェック済みと違えば conflict（`stale`）（#298）
- 出力: `{ serverTime, results[{ opId, status, reason?, serverRow? }], e2eeGeneration }`。status は `applied` / `partial`（一部のフィールドが LWW で負けた）/ `duplicate` / `conflict`（削除済みなど。serverRow を返す）/ `rejected`
- サーバーの処理（`SyncPushService.ts`）: 1 操作 = 1 トランザクション。先に `sync_operations` に opId を記録して冪等にする（既にあれば duplicate、reason に最初の結果）。フィールド単位の LWW（`field_modified_at`）、削除は常に勝つ、未来の時刻は serverTime に丸める。他人の行への update・delete・複合操作は not_found、他人の行と同じ ID の create は `rejected:id_conflict`、他人の opId は `rejected:op_conflict`。protocolVersion は 3 と 4 を受け付け、ほかは `CLIENT_TOO_OLD`（#299。sync.merge で省略したら版 2 とみなして断る）。暗号化したグループに一度でも入った利用者は 4 だけ（#300。`e2eeRules.ts`）

### sync.pull

- 入力: `{ cursor?, protocolVersion, expectedUserId }`。出力: `{ serverTime, changes{tags,items,lists,listItems}, memberships{groupIds}, groupStates, e2eeGeneration, nextCursor, hasMore }`
- カーソル: エンティティごとの `(updated_at, id)` の位置（base64url の JSON。不透明として扱う）。1 回 500 行まで。各エンティティの最初のページだけ 60 秒さかのぼる
- 対象は自分のデータと所属グループのデータ。削除は `deletedAt` の入った行（tombstone）で返す。items には tagIds を埋め込む

### クライアント（`SyncEngine.ts`・`syncQueue.ts`）

- キューの状態: `pending` → `inflight` → 消える / `failed` / `pending`（再送）。グループの鍵が合わない操作は、鍵がそろうまで `waitingForKey` で待つ（#300）
- 圧縮: まだ送っていない pending の操作だけをまとめる（create+update → create、update+update → update、create+delete → 両方消す、update+delete → delete）。複合操作はまとめない
- 結果の扱い: applied / partial / conflict は消す（partial・conflict は未送信の操作がなければ serverRow を反映）。rejected は failed。duplicate は reason で分ける
- pull の反映では、未送信（pending / inflight / waitingForKey）の操作があるエンティティは上書きしない
- きっかけ: 起動・online・前面に戻ったとき（30 秒以上たっていれば）・手動の `sync()`・書き込み後の `requestSync()`（2 秒のデバウンス）・鍵が開いたとき。タブ間は Web Locks（`shopping-memos-sync-<userId>`）で 1 つだけ動く
- エラー: 401 は止める（sessionExpired）、CLIENT_TOO_OLD は止める（キューは残し、更新した後のアプリが送る）、400 / 413 は半分に分けて送り直す、それ以外は指数バックオフ（2 秒〜5 分）

### 端末での暗号化の鍵（E2EE）

個人とグループのリスト・商品・タグの名前とメモ・購入場所は、端末が暗号化してから送り、サーバーは鍵を持たない（#299・#300）。設計は `openspec/changes/archive/2026-12-26-299-personal-e2ee/design.md`・`openspec/changes/archive/2026-12-26-300-group-e2ee/design.md`、運用は `docs/operations/encryption-keys.md` の 9 と 12。

- **個人の鍵**: 値はデータの鍵 DK で暗号化し、DK はアカウントの鍵 AK から導いた鍵で包む。AK は、パスキーの PRF の出力から導いた鍵と、復旧キーから導いた鍵で、それぞれ包む。サーバーが持つのは包み（`w1.`。`e2ee_key_wraps`）だけ。復旧キーは端末にもサーバーにも残らない
- **値の形**: 個人は `e1.p<世代>.…`、グループは `e1.g<鍵の ID>.…`（AES-256-GCM。AAD にテーブル・列・行の ID を入れ、別の行への付け替えを見つける）。サーバーはこの値をさらに `s1.` で包んで保存する（#297）
- **鍵を持つことの証し**: 包みの変更は、AK から導いた `authKey` を示した要求だけを受け付ける。サーバーはそのハッシュだけを持つ
- **端末の中**: ユーザー DB にも `e1.` のまま入れる。鍵は `keyStore` に置き、パスキーで開いた端末では、最後に使ってから 24 時間で消す。PRF の使えない端末では期限なしで置く
- **利用者の状態**: 鍵なし → 鍵あり → 暗号化中 → 移行済み（`e2ee_key_sets`）。移行済みの利用者の個人の行には、平文を書けない
- **例外**: 外部のエージェントをつないだ人の要求の間だけ、サーバーが DK と、許可されたグループの鍵を開く（#304・#428）

## 6. データモデル

サーバー（`src/infrastructure/db/drizzle/schema.ts`）:

| 表 | 役割 |
|----|------|
| users | 利用者 |
| auth_sessions / auth_accounts / auth_verifications / passkeys / rate_limits | Better Auth（ログイン）。前の Auth.js の表 accounts / sessions / verification_tokens は migration 0014 で消した（#61） |
| groups / group_members | グループ・メンバー |
| e2ee_key_sets / e2ee_key_wraps | 個人の鍵の組の状態と、鍵の包み（#299） |
| e2ee_identity_keys / e2ee_group_keys / e2ee_group_key_wraps | グループの鍵を受け取る公開鍵の組・グループの鍵の版・メンバーごとの包み（#300） |
| group_qr_invites / group_email_invites / group_join_requests | グループの招待（QR コード 10 分・メール 7 日）と、参加・鍵の渡し直しの申し込み（#300） |
| items / tags / item_tags | カタログ。`groupId` が null なら個人用 |
| shopping_lists / list_items | 買い物リストとリストの商品（カタログのスナップショット）。`purchasedAt` の入ったリストが購入履歴 |
| account_deletions | 退会の申し込み（1 人に 1 行。期限・オーナーのグループの行き先・知らせ済みのグループ・受けた環境。取り消すと消え、実行すると利用者と一緒に消える。#360） |
| login_events | ログイン履歴（成功したログインの日時・方法・IP・User-Agent。90 日。#306）。`user_id` か `email_hash` のどちらか 1 つを持ち、退会すると `email_hash` に付け替わる（#360） |
| email_changes | ログイン用のアドレスを変えた記録（変える前のアドレスの照合用の値・IP・日時。90 日。平文のアドレスは持たない。#462）。`user_id` か `email_hash` のどちらか 1 つを持ち、退会すると `email_hash` に付け替わる |
| otp_events | コードの送信と照合・パスキーの登録の記録（30 日）。回数の上限とロックの判定に使う |
| auth_record_views | 運営者が認証の記録を見た記録（理由・要求元の IP。365 日。#306）。退会した人の分は、`user_id` の代わりに `email_hash` を持つ（#360） |
| notifications | お知らせ（受け取る人・種類・グループの ID・外部のエージェントの操作の件数・起きた日時・見た日時。90 日。名前やメールアドレスは入れない。見ていない行は、同じ人・種類・グループで 1 つだけで、件数は足す。グループの商品をエージェントが操作した行だけは、`details` に、操作した人の ID ごとの件数と、消した商品の名前をグループの鍵で暗号化したものを持つ。#376・#433・#428） |
| push_subscriptions | プッシュ通知の送り先（端末ごと。セッションに結び付き、一緒に消える。受けた環境と同じ環境からだけ送る。#376） |
| dormant_purge_notices | 来なくなった利用者の、暗号化されていない個人のデータを期限で消す前の知らせ（30 日前・7 日前）を送った時刻。使うと消える（#299 の段階 6） |
| sync_operations | 同期操作の記録。push（id = opId、結果を payload に）と merge が書く |

- 個人情報が入りうる列（`users.name`・`users.email`・`groups.name`・`items.name`・`items.memo`・`tags.name`・`shopping_lists.name`・`shopping_lists.location`・`list_items.name`・`list_items.memo`・`passkeys.name`・`group_email_invites.email`・`sync_operations.payload`）と、認証の記録（`auth_sessions.ip_address`・`auth_sessions.user_agent`・`auth_verifications.value`・`otp_events.ip`・`login_events.ip`・`login_events.user_agent`・`email_changes.ip`・`auth_record_views.ip`・`auth_record_views.reason`。#306）と、プッシュの送り先（`push_subscriptions.endpoint`・`p256dh`・`auth`。#376）は `encryptedText` の列で、アプリが AES-256-GCM で暗号化した `s1.<鍵の版>.<base64url>` を入れる（AAD は `<テーブル>.<列>`。#297）。暗号文は毎回違うので、これらの列を SQL の比較・並び・生の `sql` に使わない（`encryptedColumns.test.ts` で確かめる）。書き込みはいつも暗号化し、読み出しは平文・知らない方式・復号できない値をエラーにする（値は返さず、ログには列の名前だけを出す）
- `otp_events` の回数の計算は `ip_hash` だけで行い、`ip` は調査用の API だけが読む。`ip_hash` が `legacy` の行は、暗号化の切り替えの前の記録（30 日で消える。#306）
- 認証の記録の照合は、`OTP_EVENT_HMAC_KEY` から用途ごとに導いた鍵の HMAC で行う（`auth_verifications.identifier`・`otp_events.ip_hash`・`rate_limits.key`・`push_subscriptions.endpoint_hash`。`keyedHash.ts`）。`otp_events.email_hash` は `OTP_EVENT_HMAC_KEY` をそのまま鍵にした HMAC
- 期限を過ぎた認証の記録と、期限の切れたセッション・検証の行は、ログインと `sync.pull` のついでに消す（`authRecordPurge.ts`。プロセスごとに 1 日 1 回まで）。運営者が中身を見るのは調査用の API（`/api/maintenance/auth-records`。`AUTH_INVESTIGATION_TOKEN` が無ければ 404）で、手順は `docs/operations/auth-investigation.md`
- メールでユーザーを探すときは `users.email_hash`（正規化したアドレスの HMAC-SHA256、NOT NULL・一意のインデックス）だけで引く（`findUserIdByEmail`）。`users.email` は暗号文なので一意の制約を持たない。鍵の入れ替えと状態の確かめは、保守用の API（`src/infrastructure/crypto/backfill.ts` の rekey・status）で流す
- items・tags・shopping_lists・list_items には同期用の列 `updated_at`（pull のカーソル）・`field_modified_at`（LWW）・`deleted_at`（論理削除・tombstone）がある
- migration は expand（足すだけ）を先に出し、contract は別のリリースにする（`docs/operations/release.md`「DB の変更」）

ローカル（`src/lib/db/index.ts`、Dexie）: `tags`, `items`, `lists`, `listItems`, `groups`, `groupMembers`, `syncQueue`, `pendingMerge`, `meta`（cursor・serverTimeOffset・lastSyncAt・groupIds など）, `keyStore`（この端末の暗号化の鍵。ユーザー DB だけで使う）。同じスキーマをゲスト DB とユーザー DB の両方に使う。スキーマの変更は `this.version(n)` を足す（既存は書き換えない）。

## 7. 現状の課題（DDD の点検）

番号はほかから参照しているので、解消した項目（7.1・7.2・7.9）は欠番にする。

### 7.3 application 層が Drizzle に直結している

- サービスが `db` と `schema` を直接使う（`SyncPushService.ts`・`SyncPullService.ts`・`DataMergeService.ts`・`shoppingCompletion.ts`、`catalog/application/services/ownership.ts` など）
- shopping の `catalogItemScope.ts` が catalog の `items` を更新する

### 7.4 domain が infrastructure に依存している

- `src/modules/{catalog,shopping,sync}/domain/repositories/` の interface が `DbExecutor`（Drizzle の型）を import

### 7.5 コンテキストをまたいで具体実装を直接 import している

- `SyncPushService.ts` が shopping の `shoppingCompletion`・catalog の `ownership`・catalog と shopping の Drizzle のリポジトリ・e2ee の infrastructure を import し、各コンテキストの表に直接書く
- router も他コンテキストのリポジトリ（Drizzle 実装）を直接使う（`routers/sync.ts`・`routers/notifications.ts`）。`routers/identity.ts` は、自分のコンテキストのリポジトリをサービスを通さずに呼ぶ
- ADR-002 の腐敗防止層（ACL）・ポートはない

### 7.6 エンティティが貧血で、不変条件が散らばっている

- エンティティは interface だけ（`Tag.ts`、`ShoppingList.ts` など）。不変条件が Zod・サービス・router・hooks に分かれている

### 7.7 クライアントに独自のモデルがある

- `src/lib/db/index.ts` の型がサーバーのエンティティと別に定義されている

### 7.8 ADR-002 / 003 と実装がずれている（「9. ADR との関係」）

## 8. 目指す構造

### 方針

1. **業務規則は純粋関数（domain）に 1 つだけ置き**、サーバー（sync.push）とクライアント（ゲスト・ローカルファースト）が同じ関数を呼ぶ。I/O（Drizzle・Dexie）はその外側。買い物の規則は `src/modules/shopping/domain/services/` にある
2. **依存の向きは infrastructure → application → domain**。domain は Drizzle・Dexie・tRPC などの外部や infrastructure に依存しない（入力の Zod スキーマは共有カーネルの `src/shared/schemas/` に置く）
3. **router は薄く**: 入力の検証・認可・application のユースケースの呼び出しだけ。トランザクションの境界は application のユースケースが持つ
4. **コンテキストをまたぐのはポート経由**: たとえば shopping は「カタログの商品を購入済みにする」ポート（interface）を domain / application に持ち、catalog がそれを実装する。sync はコンテキストごとの「操作を適用する」ユースケースを呼ぶだけにする
5. **クライアントもリポジトリ経由**: hooks は `src/infrastructure/local/` の `catalogRepository`・`shoppingRepository` を呼び、画面から Dexie を直接触らない

```mermaid
flowchart LR
  subgraph Server
    R[routers] --> A[application<br/>ユースケース・トランザクション]
    P[sync.push の適用] --> A
    A --> D[domain<br/>純粋な規則]
    A --> Port[(リポジトリ / ポート<br/>interface)]
    I[infrastructure<br/>Drizzle] -.実装.-> Port
  end
  subgraph Client
    H[hooks] --> LR[Local*Repository<br/>Dexie + syncQueue]
    H --> D2[domain<br/>同じ純粋関数]
    LR --> D2
  end
```

## 9. ADR との関係

ADR はその時点の決定の記録として残す（直しは下の段取りの (5)）。今の実装とのずれ:

| ADR | 書いてあること | 実装 |
|-----|--------------|------|
| 002 | コンテキストは Identity / Catalog / Shopping の 3 つ | sync・e2ee・notifications もある。sync は他コンテキストの表に直接書く |
| 002 | commands / queries のファイル（CreateGroup、FinishShopping、RevertHistory など） | .gitkeep だけ。application の `*Service` などが代わり |
| 002 | 値オブジェクト Quantity・Role、エンティティ User・PurchaseHistory | ない。数量は number、役割は `GroupRole` 型、履歴は `purchasedAt` の入ったリスト |
| 002 | domain/services/ShoppingService | ない。規則は `domain/services/` の純粋関数、書き込みは application の `shoppingCompletion.ts` |
| 002 | ACL が必要 | ない。端末が送った ID で他コンテキストの表を直接更新 |
| 002 | in_progress → completed の一方通行 | revertHistory で戻せる |
| 002 | 未チェックの商品はそのまま残る | 削除する（サーバーは論理削除、端末の DB は物理削除） |
| 002 | スナップショットの groupId は item.groupId | リストの groupId（`snapshot.ts`） |
| 003 | Command / Query の Handler、Item クラスと Item.create、Quantity | Handler はない。エンティティは interface |
| 003 | FinishShopping で PurchaseHistory を作り、ID で購入済みにする | 履歴の行は作らない。端末が名前で照合し、サーバーは ID で購入済みにする（#298） |
| 003 | 「現状」は Dexie で直接 CRUD | 端末の DB のリポジトリを通す。ログイン中は `sync.push` / `sync.pull` で同期 |
| 005 | PWA | 今の構成は「2. システムの全体像」の Service Worker の節 |

## 10. リファクタの段取り（ユーザー承認済み）

(1)〜(3)（OpenSpec の導入・買い物の規則の共用・クライアントのリポジトリ）は済み。残り:

- (4) サーバー側: router を薄く、ポートで依存の向きを直し、lint（import の制限）で禁止する（`domain/repositories/` 以外の domain は、もう lint で禁止している）
- (5) ADR-002 / 003 を今の構造に合わせて更新する

## 11. 関連文書

| 文書 | 内容 |
|------|------|
| `AGENTS.md` | エージェント向けのプロジェクトガイド（コマンド・ディレクトリ） |
| `.claude/rules/*.md` | 運用ルール（Issues・OpenSpec・テスト・Git・チーム） |
| `openspec/config.yaml` | OpenSpec の成果物を書くときの前提と規則 |
| `docs/features/offline-support.md` | #62 オフライン対応の設計の経緯と、同期の細部 |
| `docs/features/passkey-email-auth.md` | #61 認証の変更の設計（経緯の資料） |
| `docs/adr/001〜005` | 決定の記録 |
| `docs/ARCHITECTURE.md`・`docs/BACKEND_TASKS.md`・`docs/LEARNING_GUIDE.md`・`docs/sync-implementation-status.md` | 以前の設計・タスク・学習ガイド・同期の調査。今の実装と違う箇所があるので、この文書を優先する |
