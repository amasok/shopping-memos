---
name: testing-patterns
description: Vitest のユニット・統合テスト、Playwright の E2E テスト、Drizzle のモック、テストファイル配置の例。テストを書くとき・失敗したテストを調べるときに使う。
---

# テストパターン

ルール（必須事項）は `.claude/rules/testing.md`。ここはコード例集。

## テストの種類

### 1. ユニットテスト

個々の関数・コンポーネントをテスト。

```typescript
// src/lib/__tests__/utils.test.ts
describe('formatPrice', () => {
  it('数値を日本円形式でフォーマットする', () => {
    expect(formatPrice(1000)).toBe('¥1,000')
  })

  it('0を正しく処理する', () => {
    expect(formatPrice(0)).toBe('¥0')
  })

  it('負の数を処理する', () => {
    expect(formatPrice(-100)).toBe('-¥100')
  })
})
```

### 2. 統合テスト

Route Handler や Zod スキーマ、リポジトリ（Drizzle をモック）をテスト。

```typescript
// src/app/api/ogp/__tests__/route.test.ts
import { NextRequest } from 'next/server'
import { GET } from '../route'

it('url パラメータがない場合は 400 を返す', async () => {
  const res = await GET(new NextRequest('http://localhost/api/ogp'))
  expect(res.status).toBe(400)
})
```

```typescript
// src/shared/schemas/__tests__/tag.test.ts
import { getTagsQuerySchema } from '../tag'

it('UUID でないグループの ID を拒否する', () => {
  expect(getTagsQuerySchema.safeParse({ groupId: 'abc' }).success).toBe(false)
})
```

### 3. E2Eテスト

重要なユーザーフローをPlaywrightでテスト。データは `e2e/fixtures/test-helpers.ts` の IndexedDB ヘルパーで用意し、要素は `data-testid` で取得する。

```typescript
// e2e/shopping-list.spec.ts
test('買い物リストにアイテムを追加できる', async ({ page }) => {
  await page.goto('/lists/1')
  await page.fill('[data-testid="item-input"]', '牛乳')
  await page.click('[data-testid="add-button"]')

  await expect(page.locator('[data-testid="item-list"]')).toContainText('牛乳')
})
```

時間ではなく出来事を待つ（#386。`waitForTimeout`・`networkidle`・Promise で包んだ `setTimeout` は ESLint が止める。残すときは理由を書いて行ごとに外す）。

- 長押し: 押したまま、選ばれた（`aria-pressed`）のを見てから離す
- アプリのタイマー（知らせの 5 秒など）: 画面を開いた後、タイマーが始まる操作の前に `page.clock.install()` を入れ、`page.clock.fastForward(ミリ秒)` で進める。時計は止まらないので、ほかのタイマーは動き続ける。`page.goto` の前に入れると、Dexie が偽の `Date` を日時と見分けられず、後から書いた行が一覧に出ない（入れた後に開き直した画面も同じ）
- 「起きないこと」: 起きるなら必ず先に終わっている、後の操作の結果を待ってから確かめる
- ログインの後: `waitForKeyOpened`・`waitForFirstSync`（`e2e/auth/fixtures/db-helpers.ts`）
- サーバーの時計で数えるもの: `passResendInterval`（コードの再送の間隔）のように、サーバーの記録を古くする

## テストファイル構成

```
src/
├── modules/<context>/__tests__/        # ドメイン・アプリケーション層
├── shared/schemas/__tests__/           # Zod スキーマ
├── hooks/data/__tests__/               # データフック（useDataSource など）
├── components/<dir>/__tests__/         # コンポーネント
└── app/api/<route>/__tests__/          # Route Handler

e2e/
├── *.spec.ts                           # ゲストモード（IndexedDB を page.evaluate で操作）
├── auth/                               # ログインが必要なテスト（auth.setup.ts で storageState 保存）
└── fixtures/{test-helpers,test-data}.ts
```

## Drizzle のモック

`vi.mock` はファイル先頭に巻き上げられるため、モックオブジェクトは `vi.hoisted` で定義する。

```typescript
import { vi } from 'vitest'

const dbMock = vi.hoisted(() => ({
  select: vi.fn().mockReturnThis(),
  from: vi.fn().mockReturnThis(),
  where: vi.fn(),
  insert: vi.fn().mockReturnThis(),
  values: vi.fn().mockReturnThis(),
  returning: vi.fn(),
}))

vi.mock('@/infrastructure/db/drizzle/client', () => ({ db: dbMock }))

beforeEach(() => {
  vi.clearAllMocks()
})

it('存在しない ID の場合は null を返す', async () => {
  dbMock.where.mockResolvedValue([])
  const { itemRepository } = await import(
    '@/modules/catalog/infrastructure/repositories/DrizzleItemRepository'
  )
  expect(await itemRepository.findById('missing')).toBeNull()
})
```

## 単体・画面のテストの待ち方（#386）

決まった時間だけ待たない。`src/**/*.test.{ts,tsx}` の `setTimeout`・`setInterval`・`timers` は ESLint が止める（`vi.useFakeTimers` は使ってよい）。残すときは、理由を書いて行ごとに外す。

- 起きるのを待つ: `vi.waitFor`・`findBy…` か、その処理の Promise
- 「起きないこと」を見る: `src/test/settle.ts` の `flushPromises`・`trackWork` で、起きうる処理を全部終わらせてから確かめる
- アプリのタイマー: `vi.useFakeTimers` で進める

## 実 DB のテスト（`*.db.test.ts`。#386）

`npm run test:db` で流す。DB の作り方と環境変数は `scripts/test-db.sh`。

- **DB はファイルごと**。`src/test/dbFileSetup.ts` が、migration 済みの DB を写した専用の DB を作り、`DB_TEST_URL`・`DATABASE_URL` をそこに向け、終わったら消す。ファイルに同じコードを書かない。ほかのファイルの行や掃除は気にしなくてよい（同じファイルのテストどうしは、今までどおり行を共有する）
- **時間ではなく出来事を待つ**。`setTimeout`・`pg_sleep` などは ESLint が止める。どうしても要る所（固まったときの期限など）は、理由を書いて行ごとに外す
  - 相手がロックを待つのを待つ: `waitUntilBlocked(処理の Promise)`（`src/test/dbRace.ts`）。待たずに終わったら、すぐ失敗する
  - 途中で止める: トリガーや別のトランザクションで advisory lock を待たせ、確かめてから放す（`pg_sleep` で遅らせない）
  - 「起きないこと」を見る: 起きるなら先に終わっているはずの処理（`runInBackground` に渡った Promise など）を全部待ってから確かめる
  - 重なり方をずらす: `afterRoundTrips(db, 回数)`

```typescript
const done = db.transaction(async (tx) => {
  await tx.select().from(groups).where(eq(groups.id, id)).for('update')
  pushed = pushService.push(userId, [operation], 4)
  await waitUntilBlocked(pushed) // 固定の 200 ミリ秒ではなく、本当に待っていることを確かめる
})
```

## テストが失敗したときの確認

1. **テストの独立性を確認**
   - 他のテストに依存していないか
   - beforeEach で初期化されているか

2. **モックの正確性を確認**
   - 期待値が正しいか
   - モックの戻り値が適切か

3. **非同期処理の確認**
   - await が適切に使われているか
   - タイムアウトが十分か

