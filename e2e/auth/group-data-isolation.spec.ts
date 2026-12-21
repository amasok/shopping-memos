import { test, expect } from "@playwright/test"
import {
  seedGroup,
  seedItems,
  getUser,
  skipDataMerge,
  testUUID,
} from "./fixtures/db-helpers"
import { USER_A_EMAIL, USER_B_EMAIL, USER_B_STORAGE } from "./fixtures/auth-helpers"
import { pullAll, syncPush } from "./fixtures/trpc-helpers"
import type { APIRequestContext, Browser, BrowserContext } from "@playwright/test"

test.describe("データ分離 (G-16〜G-18)", () => {
  test.describe.configure({ mode: "serial" })

  let userA: { id: string; name: string; email: string }

  test.beforeAll(async () => {
    userA = await getUser(USER_A_EMAIL)
  })

  test.beforeEach(async ({ page }) => {
    await page.goto("/")
    await skipDataMerge(page, userA.id)
  })

  test("G-16: グループのアイテムは個人モードで非表示", async ({ page }) => {
    const groupId = testUUID()
    // グループとグループアイテムを作成
    await seedGroup({
      groupId,
      groupName: "分離テスト16",
      ownerUserId: userA.id,
      inviteCode: "G16ISO",
    })
    await seedItems({
      userId: userA.id,
      groupId,
      items: [{ id: testUUID(), name: "グループアイテムG16" }],
    })

    // 個人アイテムも作成
    await seedItems({
      userId: userA.id,
      items: [{ id: testUUID(), name: "個人アイテムG16" }],
    })

    // 個人モードでホームにアクセス（selectedGroupId を undefined にする）
    await page.evaluate(() => {
      localStorage.setItem("selectedGroupId", "undefined")
    })
    await page.goto("/")

    // 個人アイテムは表示される
    await expect(page.getByText("個人アイテムG16")).toBeVisible({ timeout: 15000 })

    // グループアイテムは非表示
    await expect(page.getByText("グループアイテムG16")).not.toBeVisible()
  })

  test("G-17: 個人アイテムはグループモードで非表示", async ({ page }) => {
    const groupId = testUUID()
    // グループとグループアイテムを作成
    await seedGroup({
      groupId,
      groupName: "分離テスト17",
      ownerUserId: userA.id,
      inviteCode: "G17ISO",
    })
    await seedItems({
      userId: userA.id,
      groupId,
      items: [{ id: testUUID(), name: "グループアイテムG17" }],
    })

    // 個人アイテムも作成
    await seedItems({
      userId: userA.id,
      items: [{ id: testUUID(), name: "個人アイテムG17" }],
    })

    // グループモードに切り替え
    await page.evaluate((gid) => {
      localStorage.setItem("selectedGroupId", gid)
    }, groupId)
    await page.goto("/")

    // グループアイテムは表示される
    await expect(page.getByText("グループアイテムG17")).toBeVisible({ timeout: 15000 })

    // 個人アイテムは非表示
    await expect(page.getByText("個人アイテムG17")).not.toBeVisible()
  })

  test("G-18: 異なるグループのアイテムは表示されない", async ({ page }) => {
    const groupIdA = testUUID()
    const groupIdB = testUUID()

    // グループAを作成
    await seedGroup({
      groupId: groupIdA,
      groupName: "分離グループA",
      ownerUserId: userA.id,
      inviteCode: "G18GA",
    })
    await seedItems({
      userId: userA.id,
      groupId: groupIdA,
      items: [{ id: testUUID(), name: "グループAアイテム" }],
    })

    // グループBを作成
    await seedGroup({
      groupId: groupIdB,
      groupName: "分離グループB",
      ownerUserId: userA.id,
      inviteCode: "G18GB",
    })
    await seedItems({
      userId: userA.id,
      groupId: groupIdB,
      items: [{ id: testUUID(), name: "グループBアイテム" }],
    })

    // グループAモードに切替
    await page.evaluate((gid) => {
      localStorage.setItem("selectedGroupId", gid)
    }, groupIdA)
    await page.goto("/")

    // グループAのアイテムは表示される
    await expect(page.getByText("グループAアイテム")).toBeVisible({ timeout: 15000 })

    // グループBのアイテムは非表示
    await expect(page.getByText("グループBアイテム")).not.toBeVisible()
  })
})

/**
 * #64 回帰: 買い物完了・履歴の差し戻し/削除が、同名の他ユーザー（他グループ）の
 * カタログアイテムに影響しないこと（実DB・実tRPC）
 */
test.describe("同名アイテムの影響範囲 (#64)", () => {
  test.describe.configure({ mode: "serial" })

  let userA: { id: string; name: string; email: string }
  let userB: { id: string; name: string; email: string }

  test.beforeAll(async () => {
    userA = await getUser(USER_A_EMAIL)
    userB = await getUser(USER_B_EMAIL)
  })

  // B 用コンテキスト。assertion 失敗時も必ず閉じる
  const bContexts: BrowserContext[] = []
  const newBContext = async (browser: Browser): Promise<BrowserContext> => {
    const context = await browser.newContext({ storageState: USER_B_STORAGE })
    bContexts.push(context)
    return context
  }

  test.afterEach(async () => {
    await Promise.all(bContexts.splice(0).map((c) => c.close()))
  })

  /** sync.pull で読んだ商品（削除済みも含む。見つからなければ undefined） */
  const findItem = async (request: APIRequestContext, id: string) =>
    (await pullAll(request)).items.find((i) => i.id === id) as
      | { id: string; purchasedAt: string | null; deletedAt: string | null }
      | undefined

  /**
   * sync.push でリストを作り、商品をチェックして買い物を完了する。リスト（履歴）の ID を返す。
   * 版 1 はサーバーが名前で照合する（#298 の段階 3 まで残る）。版 2 は itemIds の商品だけを購入済みにする
   */
  const completeShopping = async (
    request: APIRequestContext,
    name: string,
    protocolVersion: 1 | 2,
    itemIds: string[]
  ): Promise<string> => {
    const listId = testUUID()
    const entryId = testUUID()
    const statuses = await syncPush(
      request,
      [
        { entity: "list", entityId: listId, type: "create", patch: { name: "回帰テスト" } },
        { entity: "listItem", entityId: entryId, type: "create", patch: { listId, name, checked: true } },
        {
          entity: "list",
          entityId: listId,
          type: "finishShopping",
          patch: protocolVersion === 2 ? { itemIds, checkedEntryIds: [entryId] } : {},
        },
      ],
      protocolVersion
    )
    expect(statuses).toEqual(["applied", "applied", "applied"])
    return listId
  }

  /** sync.push で履歴を取り消す */
  const revertHistory = async (request: APIRequestContext, listId: string, protocolVersion: 1 | 2, itemIds: string[]) => {
    const statuses = await syncPush(
      request,
      [{ entity: "list", entityId: listId, type: "revertHistory", patch: protocolVersion === 2 ? { itemIds } : {} }],
      protocolVersion
    )
    expect(statuses).toEqual(["applied"])
  }

  /** 同名の個人アイテムを A と B に作成する */
  const seedSameNameItems = async (name: string) => {
    const aItem = testUUID()
    const bItem = testUUID()
    await seedItems({ userId: userA.id, items: [{ id: aItem, name }] })
    await seedItems({ userId: userB.id, items: [{ id: bItem, name }] })
    return { aItem, bItem }
  }

  test("ISO-1: A が買い物を完了しても、B の同名アイテムは購入済みにならない（同期の版 1。名前で照合）", async ({ page, browser }) => {
    const name = `共通牛乳1-${testUUID().slice(0, 8)}`
    const { aItem, bItem } = await seedSameNameItems(name)
    const bContext = await newBContext(browser)

    await completeShopping(page.request, name, 1, [])

    expect((await findItem(page.request, aItem))?.purchasedAt).not.toBeNull()
    const b = await findItem(bContext.request, bItem)
    expect(b).toBeDefined()
    expect(b?.purchasedAt).toBeNull()
  })

  test("ISO-1b: A が B の商品の ID を送って買い物を完了しても、B の商品は購入済みにならない（同期の版 2）", async ({ page, browser }) => {
    const name = `共通牛乳1b-${testUUID().slice(0, 8)}`
    const { aItem, bItem } = await seedSameNameItems(name)
    const bContext = await newBContext(browser)

    await completeShopping(page.request, name, 2, [aItem, bItem])

    expect((await findItem(page.request, aItem))?.purchasedAt).not.toBeNull()
    expect(await findItem(page.request, bItem)).toBeUndefined()
    expect((await findItem(bContext.request, bItem))?.purchasedAt).toBeNull()
  })

  test("ISO-2: A が履歴を差し戻しても、B の購入済み同名アイテムは未購入に戻らない（同期の版 1・版 2）", async ({ page, browser }) => {
    for (const version of [1, 2] as const) {
      const name = `共通牛乳2-${version}-${testUUID().slice(0, 8)}`
      const { aItem, bItem } = await seedSameNameItems(name)
      const bContext = await newBContext(browser)
      // B 側も購入済みにしておく（差し戻しで巻き込まれないことを確認するため）
      expect(await syncPush(bContext.request, [
        { entity: "item", entityId: bItem, type: "update", patch: { purchasedAt: new Date().toISOString() } },
      ])).toEqual(["applied"])

      const historyId = await completeShopping(page.request, name, version, [aItem])
      await revertHistory(page.request, historyId, version, [aItem, bItem])

      expect((await findItem(page.request, aItem))?.purchasedAt).toBeNull()
      const b = await findItem(bContext.request, bItem)
      expect(b).toBeDefined()
      expect(b?.purchasedAt).not.toBeNull()
    }
  })
})
