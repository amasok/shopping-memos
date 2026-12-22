import { expect, type Page } from "@playwright/test"
import { randomUUID } from "crypto"
import { E2E_ORIGIN } from "../../ports"
import { sealForUser } from "./e2ee-helpers"

const SEED_API_URL = `${E2E_ORIGIN}/api/e2e/seed`

/**
 * E2Eテスト用DB操作ヘルパー
 * /api/e2e/seed エンドポイント経由でサーバーDBを操作
 */

/**
 * seed API・テスト用ログインに付けるヘッダ（#70）。
 * トークンは playwright.config.ts が生成し、環境変数で worker に渡される
 */
export function e2eHeaders(): Record<string, string> {
  const token = process.env.E2E_SEED_TOKEN
  if (!token) throw new Error("E2E_SEED_TOKEN が設定されていません（playwright.config.ts を経由して実行する）")
  return { "x-e2e-token": token }
}

/** テスト用UUID生成 */
export function testUUID(): string {
  return randomUUID()
}

/** @e2e-test.local ユーザーの関連データをすべて削除 */
export async function cleanupE2EData(): Promise<void> {
  const res = await fetch(SEED_API_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...e2eHeaders() },
    body: JSON.stringify({ action: "cleanup" }),
  })
  if (!res.ok) {
    const body = await res.text()
    throw new Error(`cleanup failed: ${res.status} ${body}`)
  }
}

/** グループと関連データのみ削除（ユーザーは残す） */
export async function cleanupGroups(): Promise<void> {
  const res = await fetch(SEED_API_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...e2eHeaders() },
    body: JSON.stringify({ action: "cleanup-groups" }),
  })
  if (!res.ok) {
    const body = await res.text()
    throw new Error(`cleanup-groups failed: ${res.status} ${body}`)
  }
}

/** グループを作成（オーナー付き） */
export async function seedGroup(data: {
  groupId: string
  groupName: string
  ownerUserId: string
  inviteCode: string
  inviteEnabled?: boolean
  /** ISO 文字列。省略時は DB の既定値（7 日後） */
  inviteCodeExpiresAt?: string
}): Promise<void> {
  const res = await fetch(SEED_API_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...e2eHeaders() },
    body: JSON.stringify({ action: "seed-group", data }),
  })
  if (!res.ok) {
    const body = await res.text()
    throw new Error(`seed-group failed: ${res.status} ${body}`)
  }
}

/** グループにメンバーを追加 */
export async function addGroupMember(data: {
  groupId: string
  userId: string
}): Promise<void> {
  const res = await fetch(SEED_API_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...e2eHeaders() },
    body: JSON.stringify({ action: "add-group-member", data }),
  })
  if (!res.ok) {
    const body = await res.text()
    throw new Error(`add-group-member failed: ${res.status} ${body}`)
  }
}

/** アイテムを作成。個人のアイテムは、サーバーにあるのと同じ暗号化した値で入れる（#299） */
export async function seedItems(data: {
  userId: string
  groupId?: string
  items: Array<{ id: string; name: string; quantity?: number; memo?: string }>
}): Promise<void> {
  const items = data.groupId
    ? data.items
    : await Promise.all(data.items.map((item) => sealForUser(data.userId, "items", item.id, item)))
  const res = await fetch(SEED_API_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...e2eHeaders() },
    body: JSON.stringify({ action: "seed-items", data: { ...data, items } }),
  })
  if (!res.ok) {
    const body = await res.text()
    throw new Error(`seed-items failed: ${res.status} ${body}`)
  }
}

/** 作り直しの申し込み（#299）を days 日前にしたことにする */
export async function ageKeyReset(data: { userId: string; days: number }): Promise<void> {
  const res = await fetch(SEED_API_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...e2eHeaders() },
    body: JSON.stringify({ action: "age-key-reset", data }),
  })
  if (!res.ok) throw new Error(`age-key-reset failed: ${res.status} ${await res.text()}`)
}

/** メールアドレスからユーザー情報を取得 */
export async function getUser(email: string): Promise<{ id: string; name: string; email: string }> {
  const res = await fetch(SEED_API_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...e2eHeaders() },
    body: JSON.stringify({ action: "get-user", data: { email } }),
  })
  if (!res.ok) {
    const body = await res.text()
    throw new Error(`get-user failed: ${res.status} ${body}`)
  }
  const json = await res.json()
  return json.user
}

/** DataMergeをスキップするためのlocalStorage設定 */
export async function skipDataMerge(page: Page, userId: string): Promise<void> {
  await page.evaluate((uid) => {
    localStorage.setItem(`data-merge-completed-${uid}`, "true")
  }, userId)
}

/**
 * ローカルファースト（#62 O9）で、そのユーザーの端末の変更がサーバーに送り終わるまで待つ。
 * ユーザー DB（ShoppingMemosDB-u-<userId>）の syncQueue が空になるのを見る（ほかの端末・ユーザーから見えることを確かめる前に使う）
 */
export async function waitForSyncQueueEmpty(page: Page, userId: string, timeout = 15_000): Promise<void> {
  await expect
    .poll(
      () =>
        page.evaluate(
          (name) =>
            new Promise<number>((resolve, reject) => {
              const open = indexedDB.open(name)
              open.onerror = () => reject(open.error)
              open.onsuccess = () => {
                const db = open.result
                if (!db.objectStoreNames.contains("syncQueue")) {
                  db.close()
                  resolve(-1)
                  return
                }
                const req = db.transaction("syncQueue", "readonly").objectStore("syncQueue").count()
                req.onsuccess = () => {
                  db.close()
                  resolve(req.result)
                }
                req.onerror = () => {
                  db.close()
                  reject(req.error)
                }
              }
            }),
          `ShoppingMemosDB-u-${userId}`
        ),
      { timeout }
    )
    .toBe(0)
}
