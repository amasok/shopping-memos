# AGENTS.md

AI コーディングエージェント向けのプロジェクトガイド。`CLAUDE.md`（`@AGENTS.md`）と `GEMINI.md`（`@AGENTS.md`）から読み込まれる。

## プロジェクト概要

家族と共有できるお買い物メモ帳アプリ。Next.js 製の PWA として、スマホのホーム画面に追加して使う。

### 主な機能
- アイテム（買いたいもの）とタグの管理、タグでの絞り込み
- 買い物リストの作成・チェック・完了、購入履歴
- まとめて追加: 貼り付けた文か、ほかのアプリの「共有」（Android の Chrome など）で受け取った文を、1 行を 1 つの商品としてリストに入れる（#493）
- グループ（家族）の作成・招待（メールか QR コード）・グループ内でのデータ共有
- 個人とグループのデータの端末での暗号化（E2EE。#299・#300）、アプリの中のお知らせとプッシュ通知（#376）、退会（#360）、ログイン用のメールアドレスの変更（#462）
- URL の OGP プレビュー（`/api/ogp`）
- 外部のエージェント（MCP。#304・#428）: 設定で発行したトークンで、`/api/mcp` から商品の一覧・追加・変更・削除と、買い物リストの作成（許可はトークンごと。「削除」と「グループの商品も」は最初はオフ）。グループは、オーナーがオンにし、今のメンバー全員が許可したものだけ（削除は、オーナーが別に許したときだけ）。書くことは、本人（グループの商品の追加・変更・削除はメンバー全員）のお知らせとプッシュで知らせる（#433・#428）
- ゲストモード: ログインなしでグループ以外の機能を端末内（IndexedDB）だけで利用でき、ログイン時にサーバーへマージ

## 技術スタック

- **フレームワーク**: Next.js 16 (App Router) / React 19 / TypeScript
- **API**: tRPC v11 + TanStack Query v5（superjson）
- **認証**: Better Auth（メールのコード + パスキー。セッションは DB）。Google ログイン・Auth.js は使っていない
- **サーバー DB**: Drizzle ORM + drizzle-kit / PostgreSQL 16（ローカルは Docker、本番は Neon）
- **ローカル DB**: Dexie (IndexedDB) + dexie-react-hooks
- **バリデーション**: Zod v4
- **スタイリング**: Tailwind CSS v4、lucide-react
- **PWA**: `src/app/manifest.ts` + Serwist の Service Worker（`src/app/sw.ts` を `@serwist/turbopack` で `/serwist/sw.js` として配る。アプリシェルのプリキャッシュ、`/api/**` はキャッシュしない。kill switch あり）
- **テスト**: Vitest + Testing Library（jsdom）/ Playwright
- **ランタイム**: Node.js 22.22.0（`.tool-versions`、asdf）。CI・Vercel も Node 22（`.nvmrc`・`engines`）
- **ホスティング**: Vercel

## 開発コマンド

```bash
# 初回セットアップ
docker compose up -d          # PostgreSQL（:5432）と Adminer（:8080）を起動
npm install
cp .env.example .env          # 環境変数を設定
npm run db:migrate            # マイグレーション適用

# 開発
npm run dev                   # 開発サーバー (http://localhost:3000)
npm run build                 # プロダクションビルド
npm run start                 # プロダクションサーバー
npm run lint                  # ESLint

# DB（Drizzle）
npm run db:generate           # schema.ts からマイグレーション SQL を生成
npm run db:migrate            # マイグレーション適用
npm run db:push               # スキーマを直接反映（ローカル DB 専用。開発用・本番の DB には使わない。記録が残らず migrate が失敗する）
npm run db:studio             # Drizzle Studio
npm run db:reset              # ローカル DB の public スキーマを作り直して db:push
# migration は _journal.json の when の順に当たる。ブランチ間で migration が衝突したら、
# 手で解消せず main を取り込んでから db:generate で作り直す（古い when が残ると本番で飛ばされる。#122）

# テスト
npm test                      # Vitest（watch）
npm run test:run              # Vitest 1回実行
npm run test:coverage         # カバレッジ付き
npm run test:e2e              # Playwright（E2E_BUILD=true E2E_TEST=true で dev サーバーを自動起動。E2E_SEED_TOKEN は自動生成）
npm run test:e2e:ui           # Playwright UI モード
npm run test:e2e:local        # CI と同じ E2E（chromium・chromium-auth・Mobile Chrome・offline・group-e2ee）を全部ローカルで流す。Docker の postgres に worktree ごとの DB、空いているポート（#142）
# ポートは E2E_PORT / E2E_OFFLINE_PORT / E2E_GROUP_E2EE_PORT（既定 3000 / 3100 / 3200）。別の worktree のサーバーに当たらないよう、並行するときは変える
# 自分で起動したサーバーを使い回す場合は、サーバーを E2E_BUILD=true E2E_TEST=true E2E_SEED_TOKEN=<32文字以上> で起動し、テストにも同じ E2E_SEED_TOKEN を渡す

# Docker
docker compose down           # 停止
```

### Push 前の必須チェック

```bash
npm run lint && npm run test:run && npm run build
```

CI（`.github/workflows/ci.yml`）は、main 向けの PR と `v*` のタグで、lint・typecheck・unit test（カバレッジ付き）・build・E2E（分けて同時に流す）を実行する。docs だけの変更でも動く（ブランチ保護の必須チェックを付けるため）。main に入ると `preview.yml` が開発用 DB に migrate して `develop` を進め（Preview に出る）、`v*` のタグで `release.yml` が CI・承認・本番の migrate・`production` を進めるところまで行う（本番に出る）。流れと決まりは `docs/operations/release.md`。

### CI が使う DB の接続先（GitHub Actions の secret）

| secret | 中身 | 使う job |
|--------|------|----------|
| `NEON_DATABASE_URL` | 本番の DB（Neon の本番ブランチ）。production 環境の secret にだけ置く（リポジトリの secret には置かない） | `release.yml` の `migrate`（`v*` のタグ。承認つき） |
| `DEVELOP_DATABASE_URL` | Neon の console で develop ブランチを選び、Connect から取った接続文字列（pooling オフ） | `preview.yml` の `migrate-develop`（main への push） |

- Preview（develop のデプロイ）は、Neon の develop ブランチにつながっている（実測。develop ブランチに migrate すると Preview のエラーが消えた）
- Vercel の画面の `DATABASE_URL` は Production と Preview で共通の 1 つで、値は本番なので、`DEVELOP_DATABASE_URL` には使わない（コピーすると、main に入った migration が、承認なしで本番に当たる）
- Preview が develop ブランチにつながる仕組みは未確認。Neon の Vercel 連携が、git ブランチ develop 向けの値を別に入れていると推測している
- `migrate-develop` は、`DEVELOP_DATABASE_URL` が本番と同じ DB（host と DB 名）を指していたら止まる（#139）。本番の URL は読まず、リポジトリの変数 `PRODUCTION_DB_FINGERPRINT`（本番の「host/DB 名」の SHA-256。秘密ではない）と比べる。値は `pbpaste | bash scripts/db_fingerprint.sh` で求め、Settings → Secrets and variables → Actions → Variables に登録する（変数の値は公開のログに出るので、URL ではなくスクリプトが出した 64 文字だけを入れる）。未登録でも、形が違っても止まる

## アーキテクチャ

```
src/
├── app/                    # Next.js App Router（ページはクライアントコンポーネント中心）
│   ├── page.tsx            # ホーム（アイテム一覧）
│   ├── lists/, lists/new, lists/paste（まとめて追加。#493）, lists/detail（lists/[id] は前の URL の転送だけ）, history/, tags/, groups/, groups/[id],
│   │   notifications/, settings/, settings/delete-account, settings/change-email, login/, onboarding/, privacy/, terms/
│   ├── share/              # 共有（share_target）の POST が Service Worker を通らずに届いたときの入口（読まずに lists/paste へ移す。#493）
│   ├── manifest.ts         # Web App Manifest
│   ├── providers.tsx       # Theme → TRPC → Auth → DataMerge → Toast → Sync → Group → DB → AccountDeletion → Notifications → Push の Provider 構成
│   └── api/
│       ├── auth/[...all]/       # Better Auth
│       ├── trpc/[trpc]/         # tRPC エンドポイント
│       ├── ogp/                 # OGP 取得
│       ├── mcp/                 # 外部のエージェントの入口（#304。MCP_SERVER が on のときだけ）
│       ├── maintenance/         # 運営者用（暗号化の保守・認証の記録の調査。docs/operations/）
│       ├── version/             # アプリの版
│       ├── test/otp/            # E2E 用（route.e2e.ts）
│       └── e2e/seed/            # E2E 用シード（route.e2e.ts。E2E_BUILD のビルドだけに含まれ、E2E_TEST・VERCEL_ENV・x-e2e-token で守る）
├── modules/                # 境界づけられたコンテキスト（ADR 002）。DDD の層構成
│   ├── catalog/            # アイテム・タグ
│   ├── identity/           # グループ・メンバー・退会・ログイン用のアドレスの変更・認証の記録
│   ├── shopping/           # 買い物リスト・リストアイテム
│   ├── sync/               # 同期操作
│   ├── e2ee/               # 端末での暗号化の鍵・グループの鍵・グループの招待
│   ├── mcp/                # 外部のエージェントのトークンと道具（#304・#428）
│   └── notifications/      # お知らせ
│       # 主な層（モジュールによって一部ない）: domain/{entities,value-objects,repositories,services} /
│       #   application/services（e2ee は application/client も） / infrastructure（Drizzle 実装）
│       # commands/ queries/ は空（.gitkeep のみ）。tRPC routers が repositories・services を直接使う
├── infrastructure/
│   ├── auth/               # Better Auth の設定（server.ts）・環境変数の確認（env.ts）・メール送信（email/）・client.ts
│   ├── crypto/             # サーバーの列の暗号化（#297）
│   ├── db/drizzle/         # client.ts, schema.ts, migrations/
│   ├── trpc/               # server.ts（protectedProcedure / freshSessionProcedure など）, client.ts, provider.tsx,
│   │                       # routers/{identity,catalog,sync,e2ee,groupKeys,groupInvites,groupAgents,accountDeletion,emailChange,notifications,mcpTokens}.ts, middleware/
│   ├── local/              # 端末の DB のリポジトリ（書き込みと syncQueue への記録）
│   ├── rate-limit/, redis/ # 回数の制限（Upstash。なければメモリ）
│   └── sync/               # クライアント側同期エンジン（SyncEngine.ts）
├── lib/
│   ├── db/                 # Dexie（ShoppingMemosDB）定義・CRUD・DBProvider（初期タグ投入）
│   ├── url.ts, utils.ts
├── hooks/
│   ├── data/               # useItems, useLists, useTags, useGroups, useHistory と各 Mutation フック
│   │                       # useCatalogSource でゲスト DB / ユーザー DB を切り替える
│   └── useInstallPrompt.ts
├── contexts/               # AuthContext, GroupContext, DataMergeContext, SyncContext, NotificationsContext など
├── components/
│   ├── ui/                 # 汎用 UI（Button, Input, BottomSheet など）
│   ├── layouts/
│   ├── auth/               # ログイン・初回の設定の画面
│   ├── features/{account,auth,e2ee,groups,items,notifications,settings,sync,tags}/
│   └── pwa/                # InstallPrompt、SW の登録と更新
├── shared/
│   ├── domain/             # 所有スコープの型と判定（ownerScope.ts）
│   └── schemas/            # Zod スキーマ（sync, tag, group, e2ee, common など）。tRPC 入力と共有
└── test/                   # Vitest のセットアップ（setup.ts）と、テスト用の部品

e2e/                        # Playwright（直下はゲストモード、auth/ はログイン必須、group-e2ee/ はグループ（MCP_SERVER を on にした別のサーバー）、offline/ は SW・オフライン、fixtures/ は共通の部品）
docs/design-doc.md          # 全体の設計書（構成・コンテキスト・同期・現状の課題と目指す構造）
docs/adr/                   # ADR 001〜005（実装とのずれは design-doc.md に記載）
docs/operations/            # 運用の手順: release.md（リリース）・rollback.md（本番の戻し方）・encryption-keys.md（暗号化の鍵）・auth-investigation.md（不正ログインの調査）
docs/features/              # 以前の機能設計書（新しくは作らない。参照用。sync.push / pull の細部は offline-support.md）
openspec/                   # OpenSpec。specs/ は今の振る舞いの正、changes/ は進行中の変更（feature-design.md）
.agents/skills/openspec-*   # OpenSpec のスキル（.claude/skills/openspec-* はそこへのリンク）
```

パスエイリアス: `@/*` → `src/*`

### データの流れ（ローカルファースト。#62）

- `useCatalogSource()` が読み書き先を決める（`mode` は `"guest"` か `"local"`）。
  - 未ログイン: ゲスト DB（Dexie の `ShoppingMemosDB`）を読み書きする。
  - ログイン中かつマージ完了: ユーザー DB（`ShoppingMemosDB-u-<id>`）を読み書きし、書き込みを `syncQueue` に積む。
  - ログイン直後: `DataMergeContext` がゲストのデータをサーバーへマージし、完了まではゲスト DB を使う。ログインのたびにゲストのデータがあれば送り、全部取り込めたらゲスト DB を空にする。ログアウトすると空のゲストに戻る（docs/features/offline-support.md「4b」）。
- `src/hooks/data/*` のフックは `src/infrastructure/local/*Repository.ts` を通して読み書きするので、ページ・コンポーネントはフック経由でデータにアクセスする。
- tRPC の `protectedProcedure` が、ログイン・画面の利用者の照合（入力の `expectedUserId`）・domain のエラーの変換（`error-format.ts` の表）をまとめて行う。手続きを足したら `routers/__tests__/guards.test.ts` の守りの一覧にも足す。
- グループ選択は `GroupContext`（`selectedGroupId`）。tRPC 側は `middleware/groupAuth.ts` でメンバーシップを検証する。
- ログイン中でマージが終わると `SyncProvider` が `SyncEngine` を動かし、`sync.push` と `sync.pull` でサーバー（PostgreSQL）と同期する。サーバーファースト（tRPC で直に読み書きする経路）とフラグ `NEXT_PUBLIC_LOCAL_FIRST` は #62 O11 で消した。詳しくは `docs/design-doc.md`。

### データモデル

サーバー（`src/infrastructure/db/drizzle/schema.ts`）:

- **users / authSessions / authAccounts / authVerifications / passkeys / rateLimits**: 利用者と Better Auth 用（DB の表の名前は `auth_sessions` など）
- **otpEvents / loginEvents / authRecordViews / accountDeletions / emailChanges**: 認証の記録・その閲覧の記録・退会の申し込み・ログイン用のアドレスを変えた記録
- **groups / groupMembers**: グループ、メンバー
- **e2eeKeySets / e2eeKeyWraps / e2eeIdentityKeys / e2eeGroupKeys / e2eeGroupKeyWraps**: E2EE の鍵の状態と包み（鍵そのものは置かない）
- **groupQrInvites / groupEmailInvites / groupJoinRequests**: グループの招待と申し込み
- **dormantPurgeNotices**: 来なくなった利用者の平文の個人のデータを、期限で消す前の知らせの記録
- **notifications / pushSubscriptions**: お知らせ、プッシュ通知の送り先
- **mcpTokens**: 外部のエージェントのトークンの証しと、個人の鍵の包み（トークンそのものは置かない）
- **items / tags / itemTags**: アイテム、タグ、その多対多
- **shoppingLists / listItems**: 買い物リストとリスト内アイテム
- **syncOperations**: 同期操作の記録

ローカル（`src/lib/db/index.ts`、Dexie `ShoppingMemosDB`）:

- `tags`, `items`, `lists`, `listItems`, `groups`, `groupMembers`, `syncQueue`, `pendingMerge`, `meta`, `keyStore`
- スキーマ変更時は `this.version(n).stores(...)` を追加する（既存バージョンは書き換えない）。購入履歴は `lists.purchasedAt` が入ったリストとして扱う（旧 `history` テーブルは廃止）。

## 進行中の変更

未実装の内容を現状として扱わないこと。

進行中の change は `openspec/changes/`（`archive/` 以外）の tasks.md で確かめる。

## 開発ルール

詳細は `.claude/rules/` を参照。

- **タスク管理は GitHub Issues**（`gh issue ...`）。Claude Code の Task ツールやマークダウンでの管理はしない（`task-management.md`）
- **振る舞いを変える実装の前に OpenSpec の change（proposal・specs）を作り、ユーザーの承認を得てから実装**する。Issue は何を・なぜ・優先度、change は振る舞いの仕様・設計・手順（`feature-design.md`）
- **プロダクトコードの変更にはテストを付ける**。カバレッジ 80% 以上（`testing.md`）
- ブランチは main から `feature/` `fix/` `refactor/` `docs/` `chore/` を切り、main 向けに PR を作る（worktree は `git worktree add .worktrees/<branch> -b <branch> origin/main`）。`develop` と `production` は Actions が進める印なので触らない。コミットは Conventional Commits（`git-workflow.md`）
- **本番には `v*` のタグで出す**。手順と DB の変更の分け方は `docs/operations/release.md`。`.claude/` の古い記述（develop 向けの PR、develop → main のリリース、`migrate-production.yml` など）と食い違うときは、`docs/operations/release.md` が正
- **PR を作る前に、必ずセキュリティレビューを通す**（文書だけの PR も）。push と PR の作成は `scripts/pr.sh` だけで行う。手順は `CLAUDE.md` の「PR の前のセキュリティレビュー」
- **承認済みの OpenSpec の change が無いと、`src/` の `.ts`・`.tsx`（テストを除く）は書き換えられない**（`scripts/hooks/openspec-guard.sh`。`feature-design.md` の「承認の置き方」）
- 体制は、実装担当 `shopping-memos-coder` が、テスト担当 `shopping-memos-tester` とレビュー担当 `shopping-memos-reviewer` を名前なしのサブエージェントとして呼ぶ形（`.claude/agents/`、`team-operation.md`）。スキルは `/land`（PR と CI まで）・`/issue`・`/mutation`
- 開発の仕組みのテストは `npm run test:scripts`、OpenSpec の書式の確認は `npm run spec:validate`（どちらも CI で動く）
- E2E テストは IndexedDB を `page.evaluate()` で直接操作する。主要コンポーネントには `data-testid` を付ける

## Next.js ドキュメント

Next.js 16 の API は記憶に頼らず、`./.next-docs/`（gitignore 対象）を grep して確認すること。
無ければ `npx @next/codemod agents-md` で再生成する。その際 AGENTS.md に索引ブロック（約7KB）が再挿入された場合は削除して、この節だけを残す。
