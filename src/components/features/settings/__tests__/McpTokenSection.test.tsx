import "fake-indexeddb/auto"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react"
import {
  click,
  openByRecoveryKey,
  polyfillDialog,
  server,
  serverError,
  type,
} from "@/components/features/e2ee/__tests__/fakeE2ee"
import { deleteUserDb } from "@/lib/db/userDb"
import { keyVault } from "@/modules/e2ee/application/client/keyVault"
import { deriveMcpProof, hashSecretValue } from "@/modules/e2ee/domain/crypto"
import { parseMcpToken } from "@/modules/mcp/domain/token"
import { issueMcpTokenInputSchema, type IssueMcpTokenInput } from "@/shared/schemas/mcpTokens"
import { setDeviceTimeZone } from "@/test/timeZone"

/** 設定画面の「外部のエージェント」の欄（#304 の 1.7） */
const USER_ID = "11111111-1111-4111-8111-111111111111"
const DAY = 24 * 60 * 60 * 1000

interface Row {
  id: string
  name: string | null
  scopes: string[]
  createdAt: Date
  expiresAt: Date
  lastUsedAt: Date | null
}

const state = vi.hoisted(() => ({
  disabled: false,
  client: {} as Record<string, unknown>,
  keySetFails: false,
  /** null なら本物の片づけ */
  retireStatus: null as "pending" | "failed" | null,
  retry: vi.fn(),
}))
vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: { id: "11111111-1111-4111-8111-111111111111", name: "太郎" }, status: "authenticated" }),
}))
vi.mock("@/hooks/useOnlineOnly", () => ({
  useOnlineOnly: () => ({ disabled: state.disabled, hint: state.disabled ? "オンラインのときに使えます" : null }),
}))
vi.mock("@/infrastructure/auth/client", () => ({ authClient: { useListPasskeys: () => ({ data: [] }) } }))
vi.mock("@/lib/featureFlags", () => ({ isPasskeyEnabled: () => false }))
vi.mock("@/lib/auth/webauthnSupport", () => ({ supportsWebAuthn: () => false }))
vi.mock("@/infrastructure/trpc/client", () => ({ trpc: { useUtils: () => ({ client: state.client }) } }))
vi.mock("@/components/features/e2ee/useE2eeApi", async (importOriginal) => {
  const fake = await import("@/components/features/e2ee/__tests__/fakeE2ee")
  return {
    ...(await importOriginal<typeof import("@/components/features/e2ee/useE2eeApi")>()),
    useE2eeApi: () => fake.server.api,
    useKeySet: (userId: string | null) =>
      state.keySetFails ? { data: undefined, isError: true } : fake.useFakeKeySet(userId),
  }
})
vi.mock("@/components/features/e2ee/useResetCopy", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/components/features/e2ee/useResetCopy")>()
  return {
    ...original,
    useRetiredData: (...args: Parameters<typeof original.useRetiredData>) => {
      const actual = original.useRetiredData(...args)
      return state.retireStatus === null ? actual : { status: state.retireStatus, retry: state.retry }
    },
  }
})

import { EncryptionSection } from "../EncryptionSection"
import { McpProtectionNote, McpTokenSection } from "../McpTokenSection"

let serverOn: boolean
let rows: Row[]
const issue = vi.fn<(input: IssueMcpTokenInput) => Promise<unknown>>()
const revoke = vi.fn<(input: { id: string }) => Promise<void>>()
const revokeAll = vi.fn<() => Promise<void>>()
const list = vi.fn<() => Promise<{ serverOn: boolean; tokens: Row[] }>>()
let queryClient: QueryClient

const row = (name: string | null, extra: Partial<Row> = {}): Row => ({
  id: crypto.randomUUID(),
  name,
  scopes: ["read"],
  createdAt: new Date("2026-12-01T09:00:00+09:00"),
  expiresAt: new Date(Date.now() + 90 * DAY),
  lastUsedAt: null,
  ...extra,
})

/** 本物と同じ検証で受け取り、一覧に足す */
async function store(input: IssueMcpTokenInput) {
  const { id, name, scopes, days } = issueMcpTokenInputSchema.parse(input)
  rows = [row(name, { id, scopes, expiresAt: new Date(Date.now() + days * DAY) }), ...rows]
  return { expiresAt: rows[0].expiresAt }
}

const renderSection = () =>
  act(
    async () =>
      void render(
        <QueryClientProvider client={queryClient}>
          <McpTokenSection />
        </QueryClientProvider>
      )
  )

async function preparedUser() {
  const key = await server.prepare()
  act(() => server.patch({ encryptionStartedAt: new Date(), migratedAt: new Date() }))
  return key
}

/** 端末に残った前のデータの片づけが終わると押せる */
async function openIssue() {
  await waitFor(() => expect(screen.getByTestId("mcp-issue-open")).toBeEnabled())
  await click("mcp-issue-open")
}

/** 説明と入力を済ませ、鍵を開き直す所まで進む */
async function fillForm(name = "Muse", days?: 30 | 90 | 180) {
  await openIssue()
  await click("mcp-issue-next")
  type("mcp-token-name", name)
  if (days) await click(`mcp-token-days-${days}`)
  await click("mcp-issue-to-unlock")
}

/** 端末の DB の全部の中身 */
async function deviceStorage(): Promise<string> {
  const { default: Dexie } = await import("dexie")
  const contents: unknown[] = [{ ...localStorage }, { ...sessionStorage }]
  for (const name of await Dexie.getDatabaseNames()) {
    const db = await new Dexie(name).open()
    for (const table of db.tables) contents.push(await table.toArray())
    db.close()
  }
  return JSON.stringify(contents)
}

beforeAll(polyfillDialog)
beforeEach(() => {
  server.reset()
  localStorage.clear()
  state.disabled = false
  state.keySetFails = false
  state.retireStatus = null
  state.retry.mockReset()
  serverOn = true
  rows = []
  issue.mockReset().mockImplementation(store)
  revoke.mockReset().mockImplementation(async ({ id }) => void (rows = rows.filter((token) => token.id !== id)))
  revokeAll.mockReset().mockImplementation(async () => void (rows = []))
  list.mockReset().mockImplementation(async () => ({ serverOn, tokens: rows }))
  state.client = {
    mcpTokens: {
      list: { query: list },
      issue: { mutate: issue },
      revoke: { mutate: revoke },
      revokeAll: { mutate: revokeAll },
    },
  }
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
})
afterEach(async () => {
  cleanup()
  queryClient.clear()
  keyVault.clear()
  await deleteUserDb(USER_ID)
  vi.restoreAllMocks()
})

describe("発行", () => {
  // Scenario: 発行の前に弱くなる点を知らせる
  it("名前を入れる前に、弱くなる点がすべて出る", async () => {
    await preparedUser()
    await renderSection()
    await openIssue()
    const warnings = screen.getByTestId("mcp-warnings")
    for (const text of [
      "エージェントを動かす会社に渡ります",
      "その間だけサーバーが暗号化の鍵を開き、個人のデータを読める状態になります",
      "頼んでいない変更をすることもあります",
      "頼んでいない商品を消すこともあり、消した商品は元に戻せません",
      "メンバー全員がグループの画面で許可し、トークンにも「グループの商品も」を付けたときだけです",
      "後から使えるようになったグループの商品も含みます",
      "預ける鍵の仕組みでは、許していないグループのデータも開けてしまいます",
      "グループの商品を消せるのは、オーナーが削除も許したグループだけです",
      "トークンをチャットに貼らないでください",
      "ログアウトしても、パスキーを消しても、トークンは使えるままです",
    ]) {
      expect(warnings).toHaveTextContent(text)
    }
    expect(screen.queryByTestId("mcp-token-name")).toBeNull()
    expect(issue).not.toHaveBeenCalled()
  })

  // Scenario: 発行の要求にトークンは入らない
  it("トークンと接続先が 1 回だけ出て、要求・キャッシュ・端末の保存先・URL・ログのどこにも残らない", async () => {
    const logs = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => {})
    )
    const key = await preparedUser()
    await renderSection()
    await fillForm("  Muse  ")
    await openByRecoveryKey(key)
    const token = (await screen.findByTestId("mcp-token")).textContent!
    const { id, secret } = parseMcpToken(token)!
    expect(screen.getByTestId("mcp-endpoint")).toHaveTextContent(`${window.location.origin}/api/mcp`)
    // 翻訳の機能に渡さない
    expect(screen.getByTestId("mcp-token")).toHaveAttribute("translate", "no")

    expect(issue).toHaveBeenCalledTimes(1)
    const [input] = issue.mock.calls[0]
    expect(input).toMatchObject({ id, days: 90, scopes: ["read", "write"], expectedUserId: USER_ID })
    expect(input.proofHash).toBe(await hashSecretValue(await deriveMcpProof(secret, id)))
    expect(rows[0].name).toBe("Muse")

    const secretText = token.split(".")[2]
    const cached = () =>
      JSON.stringify([
        queryClient.getQueryCache().getAll().map(({ state: { data } }) => data),
        queryClient.getMutationCache().getAll(),
      ])
    const traces = async () =>
      [
        JSON.stringify(issue.mock.calls),
        cached(),
        await deviceStorage(),
        window.location.href,
        JSON.stringify(window.history.state),
        JSON.stringify(logs.map((log) => log.mock.calls)),
      ].join("\n")
    expect(await traces()).not.toContain(secretText)
    expect(cached()).not.toContain(input.authKey)

    await click("mcp-issue-done")
    expect(screen.queryByTestId("mcp-issue")).toBeNull()
    expect(document.documentElement.outerHTML).not.toContain(secretText)
    expect(await traces()).not.toContain(secretText)
    // 一覧には、値のないトークンが出る
    expect(await screen.findByTestId("mcp-token-item")).toHaveTextContent("Muse")
    expect(screen.getByTestId("mcp-token-item")).toHaveTextContent("できること: 見る・追加と変更")
  })

  it("「追加と変更」は最初はオンで、外すと見るだけのトークンになる", async () => {
    const key = await preparedUser()
    await renderSection()
    await openIssue()
    await click("mcp-issue-next")
    const write = screen.getByRole("checkbox", { name: "追加と変更" })
    expect(write).toBeChecked()
    expect(write).toHaveAccessibleDescription(expect.stringContaining("買い物リストの作成を許します"))
    await click("mcp-scope-write")
    expect(write).not.toBeChecked()
    type("mcp-token-name", "Muse")
    await click("mcp-issue-to-unlock")
    await openByRecoveryKey(key)
    await screen.findByTestId("mcp-token")
    expect(issue.mock.calls[0][0].scopes).toEqual(["read"])
  })

  it("「削除」は最初はオフで、元に戻せないことを示し、選ぶと削除も許すトークンになる", async () => {
    const key = await preparedUser()
    await renderSection()
    await openIssue()
    await click("mcp-issue-next")
    const remove = screen.getByRole("checkbox", { name: "削除" })
    expect(remove).not.toBeChecked()
    expect(remove).toHaveAccessibleDescription(expect.stringContaining("元に戻せません"))
    await click("mcp-scope-delete")
    expect(remove).toBeChecked()
    type("mcp-token-name", "Muse")
    await click("mcp-issue-to-unlock")
    await openByRecoveryKey(key)
    await screen.findByTestId("mcp-token")
    expect(issue.mock.calls[0][0].scopes).toEqual(["read", "write", "delete"])
    await click("mcp-issue-done")
    expect(await screen.findByTestId("mcp-token-item")).toHaveTextContent("できること: 見る・追加と変更・削除")
  })

  it("「グループの商品も」は最初はオフで、後から使えるグループも含むと示し、選ぶとグループも許すトークンになる", async () => {
    const key = await preparedUser()
    await renderSection()
    await openIssue()
    await click("mcp-issue-next")
    const groups = screen.getByRole("checkbox", { name: "グループの商品も" })
    expect(groups).not.toBeChecked()
    expect(groups).toHaveAccessibleDescription(expect.stringContaining("後から使えるようになったグループも含みます"))
    await click("mcp-scope-groups")
    expect(groups).toBeChecked()
    type("mcp-token-name", "Muse")
    await click("mcp-issue-to-unlock")
    await openByRecoveryKey(key)
    await screen.findByTestId("mcp-token")
    expect(issue.mock.calls[0][0].scopes).toEqual(["read", "write", "groups"])
    await click("mcp-issue-done")
    expect(await screen.findByTestId("mcp-token-item")).toHaveTextContent("できること: 見る・追加と変更・グループの商品も")
  })

  it("知らない許可のあるトークンがあっても、一覧は壊れない", async () => {
    rows = [row("Muse", { scopes: ["read", "future"] })]
    await renderSection()
    expect(await screen.findByTestId("mcp-token-item")).toHaveTextContent("できること: 見る")
    expect(screen.getByTestId("mcp-token-item")).not.toHaveTextContent("future")
  })

  it("期限を選べ、トークンを出した画面は Esc と右上では閉じない", async () => {
    const key = await preparedUser()
    await renderSection()
    await fillForm("Muse", 30)
    await openByRecoveryKey(key)
    await screen.findByTestId("mcp-token")
    expect(issue.mock.calls[0][0].days).toBe(30)
    expect(screen.queryByTestId("key-dialog-close")).toBeNull()
    const cancel = new Event("cancel", { cancelable: true })
    act(() => void screen.getByTestId("mcp-issue").dispatchEvent(cancel))
    expect(screen.getByTestId("mcp-token")).toBeInTheDocument()
  })

  it("鍵を置いてある端末では、その鍵で続けて、2 つ目も発行できる", async () => {
    const key = await preparedUser()
    await renderSection()
    await fillForm("Muse")
    await openByRecoveryKey(key)
    const first = (await screen.findByTestId("mcp-token")).textContent
    await click("mcp-issue-done")
    await fillForm("Claude")
    await click("unlock-stored")
    const second = (await screen.findByTestId("mcp-token")).textContent
    expect(second).not.toBe(first)
    expect(rows.map(({ name }) => name)).toEqual(["Claude", "Muse"])
  })

  it("コピーの結果を読み上げに伝え、できなければ手で写すよう出す", async () => {
    const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("denied"))
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText } }))
    const key = await preparedUser()
    await renderSection()
    await fillForm()
    await openByRecoveryKey(key)
    const token = (await screen.findByTestId("mcp-token")).textContent
    await click("mcp-token-copy")
    expect(writeText).toHaveBeenCalledExactlyOnceWith(token)
    const status = screen.getByTestId("mcp-copy-status")
    expect(status).toHaveAttribute("role", "status")
    expect(status).toHaveTextContent("トークンをコピーしました")
    await click("mcp-endpoint-copy")
    expect(status).toHaveTextContent("接続先の URLをコピーできませんでした")
    vi.unstubAllGlobals()
  })

  it("名前が空なら進めない", async () => {
    await preparedUser()
    await renderSection()
    await openIssue()
    await click("mcp-issue-next")
    type("mcp-token-name", "   ")
    expect(screen.getByTestId("mcp-issue-to-unlock")).toBeDisabled()
  })

  it("鍵を開く前にやめれば、何も送らない", async () => {
    await preparedUser()
    await renderSection()
    await fillForm()
    await click("key-dialog-close")
    expect(screen.queryByTestId("mcp-issue")).toBeNull()
    expect(issue).not.toHaveBeenCalled()
  })

  it.each([
    ["MCP_TOKEN_LIMIT", "使えるトークンは 5 つまでです"],
    ["MCP_SERVER_OFF", "今は新しくつなげません"],
    ["E2EE_MIGRATION_INCOMPLETE", "先に個人のデータの暗号化を済ませてください"],
    ["E2EE_KEY_OUTDATED", "ほかの端末で変わりました"],
  ])("サーバーに断られたら（%s）、理由を出し、トークンは出さない", async (code, message) => {
    issue.mockRejectedValue(serverError(code, "PRECONDITION_FAILED"))
    const key = await preparedUser()
    await renderSection()
    await fillForm()
    await openByRecoveryKey(key)
    expect(await screen.findByTestId("e2ee-error")).toHaveTextContent(message)
    expect(screen.queryByTestId("mcp-token")).toBeNull()
    expect(screen.queryByTestId("mcp-issue-retry")).toBeNull()
  })

  it("応答だけが届かなかったら、発行できているかを確かめてからトークンを出す", async () => {
    issue.mockImplementationOnce(async (input) => {
      await store(input)
      throw new TypeError("Failed to fetch")
    })
    const key = await preparedUser()
    await renderSection()
    await fillForm()
    await openByRecoveryKey(key)
    expect(parseMcpToken((await screen.findByTestId("mcp-token")).textContent!)!.id).toBe(rows[0].id)
    expect(issue).toHaveBeenCalledTimes(1)
  })

  it("届かなかったら、トークンを出さずに同じ内容で送り直せる", async () => {
    issue.mockRejectedValueOnce(new TypeError("Failed to fetch"))
    const key = await preparedUser()
    await renderSection()
    await fillForm()
    await openByRecoveryKey(key)
    expect(await screen.findByTestId("e2ee-error")).toHaveTextContent("発行できたか確かめられませんでした")
    expect(screen.queryByTestId("mcp-token")).toBeNull()
    await click("mcp-issue-retry")
    const token = (await screen.findByTestId("mcp-token")).textContent!
    expect(issue.mock.calls[1][0]).toEqual(issue.mock.calls[0][0])
    expect(rows.map(({ id }) => id)).toEqual([parseMcpToken(token)!.id])
  })

  // Scenario: 移行の済んでいない人は発行できない
  it("暗号化が済んでいなければ押せず、先に済ませるよう案内する", async () => {
    await server.prepare()
    await renderSection()
    const button = await screen.findByTestId("mcp-issue-open")
    expect(button).toBeDisabled()
    expect(button).toHaveAccessibleDescription(expect.stringContaining("先に個人のデータの暗号化を済ませてください"))
  })

  it("使えるトークンが 5 つあれば押せない。期限の切れたものは数えない", async () => {
    await preparedUser()
    rows = Array.from({ length: 5 }, (_, i) => row(`t${i}`))
    await renderSection()
    expect(await screen.findByTestId("mcp-issue-hint")).toHaveTextContent("使えるトークンは 5 つまでです")
    expect(screen.getByTestId("mcp-issue-open")).toBeDisabled()
    rows[0] = { ...rows[0], expiresAt: new Date(Date.now() - 1000) }
    await act(() => queryClient.invalidateQueries())
    await waitFor(() => expect(screen.getByTestId("mcp-issue-open")).toBeEnabled())
  })
})

describe("一覧と取り消し", () => {
  // Scenario: 最後に使った日時が分かる・期限が切れた包みは消える（設定には「期限切れ」と出る）
  it("名前・できること・作った日・最後に使った日時・期限が出て、期限切れがわかる", async () => {
    setDeviceTimeZone()
    rows = [
      row("Muse", { lastUsedAt: new Date("2026-12-24T08:05:00+09:00") }),
      row(null, { expiresAt: new Date("2026-12-02T09:00:00+09:00") }),
    ]
    vi.spyOn(Date, "now").mockReturnValue(new Date("2026-12-25T00:00:00+09:00").getTime())
    await renderSection()
    const [used, expired] = await screen.findAllByTestId("mcp-token-item")
    expect(used).toHaveTextContent("Muse")
    expect(used).toHaveTextContent("できること: 見る")
    expect(used).toHaveTextContent("作った日: 2026年12月1日 09:00")
    expect(used).toHaveTextContent("最後に使った日時: 2026年12月24日 08:05 ごろ")
    expect(used).not.toHaveTextContent("期限切れ")
    expect(expired).toHaveTextContent("名前を読めないトークン")
    expect(expired).toHaveTextContent("期限切れ")
    expect(expired).toHaveTextContent("期限: 2026年12月2日 09:00")
    expect(expired).toHaveTextContent("まだ使われていません")
  })

  it("確かめてから 1 つを取り消す。鍵を開き直さない", async () => {
    rows = [row("Muse"), row("Claude")]
    const [muse, claude] = rows
    await renderSection()
    const button = await screen.findByRole("button", { name: "Museを取り消す" })
    await act(async () => button.click())
    expect(revoke).not.toHaveBeenCalled()
    expect(screen.getByTestId("mcp-revoke-sheet")).toHaveTextContent("「Muse」を取り消しますか？")
    await click("mcp-revoke-confirm")
    expect(revoke).toHaveBeenCalledExactlyOnceWith({ id: muse.id, expectedUserId: USER_ID })
    expect(await screen.findByTestId("mcp-notice")).toHaveTextContent("トークンを取り消しました")
    await waitFor(() => expect(screen.getAllByTestId("mcp-token-item")).toHaveLength(1))
    expect(rows).toEqual([claude])
    expect(screen.queryByTestId("unlock-panel")).toBeNull()
  })

  it("すべて取り消せる", async () => {
    rows = [row("Muse"), row("Claude")]
    await renderSection()
    await click("mcp-token-revoke-all")
    expect(screen.getByTestId("mcp-revoke-sheet")).toHaveTextContent("2 つのトークンをすべて取り消しますか？")
    await click("mcp-revoke-confirm")
    expect(revokeAll).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.queryByTestId("mcp-token-list")).toBeNull())
  })

  it("取り消しが届かなければ、シートを開いたまま知らせ、もう一度押せる", async () => {
    rows = [row("Muse")]
    revoke.mockRejectedValueOnce(new TypeError("Failed to fetch"))
    await renderSection()
    await click("mcp-token-revoke")
    await click("mcp-revoke-confirm")
    expect(await screen.findByTestId("mcp-revoke-error")).toHaveTextContent("取り消せたか確かめられませんでした")
    await click("mcp-revoke-confirm")
    expect(await screen.findByTestId("mcp-notice")).toBeInTheDocument()
  })

  // Scenario: 機能を止めていても取り消せる
  it("止めていても、残ったトークンの一覧と取り消しは出て、発行は出ない", async () => {
    serverOn = false
    rows = [row("Muse")]
    await preparedUser()
    await renderSection()
    const section = await screen.findByTestId("mcp-section")
    expect(within(section).queryByTestId("mcp-issue-open")).toBeNull()
    expect(section).toHaveTextContent("今は新しくつなげません")
    await click("mcp-token-revoke")
    await click("mcp-revoke-confirm")
    await waitFor(() => expect(screen.queryByTestId("mcp-section")).toBeNull())
    expect(rows).toEqual([])
  })

  it("止めていて、トークンもなければ、欄を出さない", async () => {
    serverOn = false
    await renderSection()
    await waitFor(() => expect(list).toHaveBeenCalled())
    expect(screen.queryByTestId("mcp-section")).toBeNull()
  })

  it("オフラインでは、発行も取り消しも押せない", async () => {
    state.disabled = true
    rows = [row("Muse"), row("Claude")]
    await preparedUser()
    await renderSection()
    await screen.findByTestId("mcp-token-list")
    for (const id of ["mcp-issue-open", "mcp-token-revoke-all"]) expect(screen.getByTestId(id)).toBeDisabled()
    for (const button of screen.getAllByTestId("mcp-token-revoke")) expect(button).toBeDisabled()
  })

  const listState = () => queryClient.getQueryCache().getAll()[0]?.state

  /** 画面を閉じ、読み込んだものを捨てて開き直す */
  async function reopen() {
    cleanup()
    queryClient.clear()
    await renderSection()
  }

  it("止めているときの最初の読み込みに失敗しても、失敗を知らせ、やり直すと取り消せる", async () => {
    serverOn = false
    rows = [row("Muse")]
    list.mockRejectedValueOnce(new TypeError("Failed to fetch"))
    await renderSection()
    expect(await screen.findByTestId("mcp-load-error")).toHaveTextContent("状態を読み込めませんでした")
    expect(screen.queryByTestId("mcp-issue-open")).toBeNull()
    await click("mcp-load-retry")
    await click("mcp-token-revoke")
    expect(screen.queryByTestId("mcp-load-error")).toBeNull()
    await click("mcp-revoke-confirm")
    expect(revoke).toHaveBeenCalledTimes(1)
  })

  it("やり直しの間は欄を消さずに押せなくし、また失敗したらもう一度押せる", async () => {
    let fail!: () => void
    list
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockImplementationOnce(() => new Promise((_, reject) => (fail = () => reject(new TypeError("Failed to fetch")))))
    await renderSection()
    await click("mcp-load-retry")
    await waitFor(() => expect(screen.getByTestId("mcp-load-retry")).toBeDisabled())
    expect(screen.getByTestId("mcp-load-error")).toBeInTheDocument()
    await act(async () => fail())
    await waitFor(() => expect(screen.getByTestId("mcp-load-retry")).toBeEnabled())
  })

  it("オフラインでは、やり直しも押せない", async () => {
    list.mockRejectedValueOnce(new TypeError("Failed to fetch"))
    state.disabled = true
    await renderSection()
    const retry = await screen.findByTestId("mcp-load-retry")
    expect(retry).toBeDisabled()
    expect(retry).toHaveAccessibleDescription("オンラインのときに使えます")
  })

  it("前に読めたときに出すものがなかった端末では、読み込みに失敗しても何も出さない", async () => {
    serverOn = false
    await renderSection()
    await waitFor(() => expect(listState()?.status).toBe("success"))
    list.mockRejectedValueOnce(new TypeError("Failed to fetch"))
    await reopen()
    await waitFor(() => expect(listState()?.status).toBe("error"))
    expect(document.body).toHaveTextContent(/^$/)

    // 機能が始まって一度読めたら、次の失敗からは知らせる
    serverOn = true
    await reopen()
    await screen.findByTestId("mcp-section")
    list.mockRejectedValueOnce(new TypeError("Failed to fetch"))
    await reopen()
    expect(await screen.findByTestId("mcp-load-error")).toBeInTheDocument()
  })

  it("止めているときに読み直しが失敗しても、前に読めたトークンは取り消せる", async () => {
    serverOn = false
    rows = [row("Muse")]
    await renderSection()
    await screen.findByTestId("mcp-token-item")
    list.mockRejectedValueOnce(new TypeError("Failed to fetch"))
    await act(() => queryClient.invalidateQueries())
    await waitFor(() => expect(listState()?.status).toBe("error"))
    await click("mcp-token-revoke")
    await click("mcp-revoke-confirm")
    expect(revoke).toHaveBeenCalledTimes(1)
  })
})

describe("発行のボタンが押せない理由", () => {
  it.each([
    ["鍵の状態を読めない", () => (state.keySetFails = true), "暗号化の状態を読み込めないので、発行できません"],
    ["片づけの途中", () => (state.retireStatus = "pending"), "発行できるかを確かめています"],
    ["片づけに失敗した", () => (state.retireStatus = "failed"), "前のデータを片づけられないので、発行できません"],
  ])("%s", async (_, arrange, reason) => {
    await preparedUser()
    arrange()
    await renderSection()
    const button = await screen.findByTestId("mcp-issue-open")
    expect(button).toBeDisabled()
    expect(button).toHaveAccessibleDescription(expect.stringContaining(reason))
  })

  it("片づけに失敗したら、その場でやり直せる", async () => {
    await preparedUser()
    state.retireStatus = "failed"
    await renderSection()
    const retry = await screen.findByRole("button", { name: "もう一度試す" })
    await act(async () => retry.click())
    expect(state.retry).toHaveBeenCalledTimes(1)
  })
})

describe("「暗号化」の欄の「守られるもの」の例外", () => {
  const renderEncryption = () =>
    act(
      async () =>
        void render(
          <QueryClientProvider client={queryClient}>
            <EncryptionSection protectionNote={<McpProtectionNote />} />
          </QueryClientProvider>
        )
    )

  it("発行できるときは、つなぐとサーバーが読める間ができると出る", async () => {
    await renderEncryption()
    expect(await screen.findByTestId("mcp-protection-note")).toHaveTextContent(
      "エージェントが呼び出している間は例外で、サーバーが鍵を開き、中身を読める状態になります"
    )
  })

  it("止めていれば出ない", async () => {
    serverOn = false
    await renderEncryption()
    await waitFor(() => expect(queryClient.getQueryCache().getAll()[0]?.state.status).toBe("success"))
    expect(screen.getByTestId("encryption-section")).toBeInTheDocument()
    expect(screen.queryByTestId("mcp-protection-note")).toBeNull()
  })
})
