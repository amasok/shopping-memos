import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { expect, type APIRequestContext, type BrowserContext } from "@playwright/test"
import { createKeySet, openWithRecoveryKey, type KeySetWraps } from "@/modules/e2ee/application/client/keyOperations"
import { openRecord, sealRecord } from "@/modules/e2ee/application/client/recordCipher"
import { generateRecoveryKey, parseRecoveryKey, type ValueKey } from "@/modules/e2ee/domain/crypto"
import type { E2eeTable } from "@/modules/e2ee/domain/encryptedColumns"
import { E2E_ORIGIN } from "../../ports"

/**
 * E2E のユーザーの、個人のデータの暗号化の鍵（#299）
 *
 * 個人のデータは暗号化されるので、サーバーのデータを直接読み書きするテストも鍵が要る。復旧キーをユーザーごとに
 * e2e/.auth（git に入れない）へ書いておき、worker やテストをまたいで使う。DB も復旧キーも E2E の実行のためだけのもの
 */
const DIR = "e2e/.auth"
const recoveryFile = (userId: string) => `${DIR}/recovery-${userId.replace(/[^\w-]/g, "")}.txt`

function loadRecoveryKey(userId: string): string | null {
  try {
    return readFileSync(recoveryFile(userId), "utf8")
  } catch {
    return null
  }
}

function saveRecoveryKey(userId: string, text: string): void {
  mkdirSync(DIR, { recursive: true })
  writeFileSync(recoveryFile(userId), text)
}

async function trpc<T>(request: APIRequestContext, origin: string, path: string, input?: unknown): Promise<T> {
  const url = `${origin}/api/trpc/${path}`
  const res =
    input === undefined
      ? await request.get(`${url}?input=${encodeURIComponent(JSON.stringify({ json: null, meta: { values: ["undefined"] } }))}`)
      : await request.post(url, { data: { json: input }, headers: { Origin: origin } })
  if (!res.ok()) throw new Error(`trpc ${path} failed: ${res.status()} ${await res.text()}`)
  return ((await res.json()) as { result: { data: { json: T } } }).result.data.json
}

const fetchKeySet = (request: APIRequestContext, origin: string) =>
  trpc<KeySetWraps | null>(request, origin, "e2ee.getKeySet")

const keySetFile = (userId: string) => recoveryFile(userId).replace(/\.txt$/, ".json")

/** 暗号化の鍵を準備する（画面を通さない）。もう準備してあれば何もしない */
export async function prepareKeys(request: APIRequestContext, userId: string, origin = E2E_ORIGIN): Promise<void> {
  if (await fetchKeySet(request, origin)) return
  const recovery = await generateRecoveryKey()
  const { input } = await createKeySet({ userId, generation: 1, recoverySecret: recovery.secret, passkeys: [] })
  saveRecoveryKey(userId, recovery.text)
  await trpc(request, origin, "e2ee.setup", input)
  writeFileSync(keySetFile(userId), JSON.stringify(await fetchKeySet(request, origin)))
}

/** 個人のデータの移行が済む（前からある平文もすべて暗号化される）まで待つ */
export async function waitForEncryption(request: APIRequestContext): Promise<void> {
  await expect
    .poll(
      async () => {
        const keySet = await trpc<{ migratedAt: unknown } | null>(request, E2E_ORIGIN, "e2ee.getKeySet")
        return Boolean(keySet?.migratedAt)
      },
      { timeout: 30_000, message: "個人のデータの暗号化が終わらない" }
    )
    .toBe(true)
}

const openedKeys = new Map<string, ValueKey>()

/** ユーザーの個人のデータの鍵。鍵を準備していなければ null */
async function openKey(userId: string, readKeySet: () => Promise<KeySetWraps | null>): Promise<ValueKey | null> {
  const cached = openedKeys.get(userId)
  if (cached) return cached
  const text = loadRecoveryKey(userId)
  const keySet = text ? await readKeySet() : null
  if (!text || !keySet) return null
  const opened = await openWithRecoveryKey(userId, keySet, (await parseRecoveryKey(text))!)
  if (!opened) throw new Error("E2E の復旧キーで鍵が開かない")
  const key = { version: opened.generation, key: opened.dataKey }
  openedKeys.set(userId, key)
  return key
}

/** そのログインのユーザーの鍵 */
async function dataKeyOf(request: APIRequestContext): Promise<ValueKey | null> {
  const session = (await request.get(`${E2E_ORIGIN}/api/auth/get-session`).then((r) => r.json())) as {
    user: { id: string }
  } | null
  return session ? openKey(session.user.id, () => fetchKeySet(request, E2E_ORIGIN)) : null
}

/** DB に直接入れる個人の行の値を暗号化する（ログインを通さない。prepareKeys で鍵を準備したユーザーだけ） */
export async function sealForUser<T extends Record<string, unknown>>(
  userId: string,
  table: E2eeTable,
  id: string,
  values: T
): Promise<T> {
  const key = await openKey(userId, async () =>
    existsSync(keySetFile(userId)) ? (JSON.parse(readFileSync(keySetFile(userId), "utf8")) as KeySetWraps) : null
  )
  return key ? sealRecord(key, table, id, values) : values
}

/** 個人の行の値を、送る前に暗号化する関数を作る（鍵を読むのは 1 回だけ） */
export async function sealerFor(request: APIRequestContext) {
  const key = await dataKeyOf(request)
  return async <T extends Record<string, unknown>>(table: E2eeTable, id: string, values: T): Promise<T> =>
    key ? sealRecord(key, table, id, values) : values
}

/** サーバーの行の値を解く（グループの行の平文はそのまま） */
export async function openRows<T extends { id: string }>(
  request: APIRequestContext,
  table: E2eeTable,
  rows: T[]
): Promise<T[]> {
  const key = await dataKeyOf(request)
  if (!key) return rows
  return Promise.all(rows.map((row) => openRecord(key, table, row.id, row as T & Record<string, unknown>, false)))
}

/**
 * ページの中で動く。鍵の準備と解除の画面が出たら、人の代わりに進める。
 * どちらの画面も閉じられないので、暗号化を確かめるのではないテストは、これで通り抜ける
 */
function pilot() {
  const w = window as unknown as {
    __e2eLoadRecoveryKey: (userId: string) => Promise<string | null>
    __e2eSaveRecoveryKey: (userId: string, text: string) => Promise<void>
  }
  const find = <T extends HTMLElement>(id: string) => document.querySelector<T>(`dialog[open] [data-testid="${id}"]`)
  const type = (input: HTMLInputElement, value: string) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value)
    input.dispatchEvent(new Event("input", { bubbles: true }))
  }
  const userId = async (): Promise<string> => (await (await fetch("/api/auth/get-session")).json()).user.id
  let recoveryKey = ""

  async function step() {
    const next = ["key-setup-done-close", "key-setup-passkey-skip", "unlock-offer-skip", "key-setup-start"]
      .map((id) => find<HTMLButtonElement>(id))
      .find((button) => button && !button.disabled)
    if (next) return next.click()

    const shown = find("recovery-key")
    if (shown) {
      recoveryKey = shown.textContent ?? ""
      await w.__e2eSaveRecoveryKey(await userId(), recoveryKey)
      return find("recovery-key-next")?.click()
    }
    const end = find<HTMLInputElement>("recovery-key-end")
    if (end && !end.value) {
      type(end, recoveryKey.replaceAll("-", "").slice(-4))
      return void setTimeout(() => find("recovery-key-confirm")?.click(), 0)
    }
    const input = find<HTMLInputElement>("recovery-key-input")
    if (input && !input.value) {
      const key = await w.__e2eLoadRecoveryKey(await userId())
      if (!key) return
      type(input, key)
      return void setTimeout(() => find("unlock-recovery-submit")?.click(), 0)
    }
    if (!input) find("unlock-use-recovery")?.click()
  }

  let busy = false
  setInterval(() => {
    if (busy) return
    busy = true
    step()
      .catch(() => {})
      .finally(() => (busy = false))
  }, 50)
}

const piloted = new WeakSet<BrowserContext>()

/** このコンテキストで開く画面では、鍵の準備と解除を自動で済ませる */
export async function autoUnlock(context: BrowserContext): Promise<void> {
  if (piloted.has(context)) return
  piloted.add(context)
  await context.exposeFunction("__e2eLoadRecoveryKey", loadRecoveryKey)
  await context.exposeFunction("__e2eSaveRecoveryKey", saveRecoveryKey)
  await context.addInitScript(pilot)
}
