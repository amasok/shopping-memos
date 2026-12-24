import { expect, type Page } from "@playwright/test"
import { createHmac, randomUUID } from "crypto"
import postgres from "postgres"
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

/**
 * このアドレスの認証コードの記録（otp_events）を、すべて ms だけ古くする。順番は変わらない。
 * サーバーと同じ DB と鍵が環境変数にあるとき（CI と scripts/e2e-local.sh）だけ動き、手元の DB にしかつながない。
 * 古くした記録がなければ false
 */
export async function ageOtpEvents(email: string, ms: number): Promise<boolean> {
  const { DATABASE_URL: url, OTP_EVENT_HMAC_KEY: key } = process.env
  if (!url || !key || !email.endsWith("@e2e-test.local")) return false
  if (!["localhost", "127.0.0.1"].includes(new URL(url).hostname)) return false
  // OtpEventRepository.hashEmail と同じ値
  const emailHash = createHmac("sha256", key).update(email).digest("hex")
  const sql = postgres(url, { max: 1 })
  try {
    const aged = await sql`
      update otp_events set created_at = created_at - make_interval(secs => ${ms / 1000}::int)
      where email_hash = ${emailHash}`
    return aged.count > 0
  } finally {
    await sql.end()
  }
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

/** ユーザー DB（ShoppingMemosDB-u-<userId>）のテーブルの全部の行。DB やテーブルがまだなければ null（空の DB は作らない） */
async function readUserDb(page: Page, userId: string, table: string): Promise<Array<Record<string, unknown>> | null> {
  return page.evaluate(
    async ({ name, table }) => {
      if (!(await indexedDB.databases()).some((db) => db.name === name)) return null
      return new Promise<Array<Record<string, unknown>> | null>((resolve, reject) => {
        const open = indexedDB.open(name)
        open.onupgradeneeded = () => open.transaction?.abort()
        open.onerror = () => resolve(null)
        open.onsuccess = () => {
          const db = open.result
          if (!db.objectStoreNames.contains(table)) {
            db.close()
            resolve(null)
            return
          }
          const req = db.transaction(table, "readonly").objectStore(table).getAll()
          req.onsuccess = () => {
            db.close()
            resolve(req.result)
          }
          req.onerror = () => {
            db.close()
            reject(req.error)
          }
        }
      })
    },
    { name: `ShoppingMemosDB-u-${userId}`, table }
  )
}

/** ユーザー DB のテーブルの、値が一致する行の数。DB やテーブルがまだなければ -1 */
export async function countUserDbRows(
  page: Page,
  userId: string,
  table: string,
  match: Record<string, unknown>
): Promise<number> {
  const rows = await readUserDb(page, userId, table)
  return rows?.filter((row) => Object.entries(match).every(([key, value]) => row[key] === value)).length ?? -1
}

async function waitForUserDbRow(
  page: Page,
  userId: string,
  table: string,
  match: Record<string, unknown>,
  message: string
): Promise<void> {
  await expect
    // 画面が読み込み直される途中の失敗は「まだ」として待ち続ける
    .poll(() => countUserDbRows(page, userId, table, match).catch(() => -1), { timeout: 30_000, message })
    .toBe(1)
}

/** この端末で、個人のデータの暗号化の鍵（#299）が開くまで待つ。ログインの後の案内は、鍵の解除より先に片づいている */
export const waitForKeyOpened = (page: Page, userId: string) =>
  waitForUserDbRow(page, userId, "keyStore", { id: "key" }, "暗号化の鍵が開かない")

/** この端末で、ログインの後の最初の同期が終わるまで待つ */
export const waitForFirstSync = (page: Page, userId: string) =>
  waitForUserDbRow(page, userId, "meta", { key: "lastSyncAt" }, "最初の同期が終わらない")
