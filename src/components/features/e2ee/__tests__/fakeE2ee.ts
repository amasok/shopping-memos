import { useSyncExternalStore } from "react"
import { vi } from "vitest"
import { act, fireEvent, screen } from "@testing-library/react"
import { createKeySet, type PasskeyPrf } from "@/modules/e2ee/application/client/keyOperations"
import { generateRecoveryKey, hashAuthKey } from "@/modules/e2ee/domain/crypto"
import { ACCOUNT_SLOT, passkeySlot, RECOVERY_SLOT } from "@/modules/e2ee/domain/repositories/KeySetRepository"
import type { E2eeSetupInput } from "@/shared/schemas/e2ee"
import { serverError } from "@/test/trpcErrors"
import type { E2eeApi, KeySet } from "../useE2eeApi"

/** e2ee ルーターの代わり（鍵の画面のテスト用）。鍵の計算は本物で、包みの出し入れだけをまねる */
export const USER = "11111111-1111-4111-8111-111111111111"
export const PASSKEY_A = "AAAAAAAAAAAAAAAAAAAAAA"
export const PASSKEY_B = "BBBBBBBBBBBBBBBBBBBBBA"

/** そのたびに新しい値を作る（使った側が 0 で消すため） */
export const prfOf = (credentialId: string, fill: number): PasskeyPrf => ({
  credentialId,
  output: new Uint8Array(32).fill(fill),
})

export { serverError }

let current: KeySet | null = null
let authKeyHash = ""
type GroupKeysApi = E2eeApi["groupKeys"]
type GroupInvitesApi = E2eeApi["groupInvites"]
let identity: Awaited<ReturnType<GroupKeysApi["listMyWraps"]>>["identity"] = null
let seq = 0
const listeners = new Set<() => void>()

function set(next: KeySet | null) {
  current = next
  for (const listener of listeners) listener()
}

function wrapsOf(input: E2eeSetupInput) {
  return [
    { id: `w${++seq}`, ...RECOVERY_SLOT, targetVersion: input.generation, wrapped: input.recoveryWrap },
    { id: `w${++seq}`, ...ACCOUNT_SLOT, targetVersion: input.generation, wrapped: input.accountWrap },
    ...input.passkeyWraps.map((wrap) => ({
      id: `w${++seq}`,
      ...passkeySlot(wrap.credentialId),
      targetVersion: input.generation,
      wrapped: wrap.wrapped,
    })),
  ]
}

function store(input: E2eeSetupInput) {
  authKeyHash = input.authKeyHash
  set({
    generation: input.generation,
    ready: true,
    createdAt: new Date(),
    encryptionStartedAt: null,
    migratedAt: null,
    resetRequestedAt: null,
    resetExecuteAfter: null,
    resetExpiresAt: null,
    wraps: wrapsOf(input),
  } as unknown as KeySet)
}

async function checkAuth(authKey: string): Promise<KeySet> {
  if (!current || (await hashAuthKey(authKey)) !== authKeyHash) throw serverError("E2EE_AUTH_FAILED", "FORBIDDEN")
  return current
}

export const server = {
  api: {
    getKeySet: vi.fn<E2eeApi["getKeySet"]>(),
    setup: vi.fn<E2eeApi["setup"]>(),
    addWrap: vi.fn<E2eeApi["addWrap"]>(),
    deleteWrap: vi.fn<E2eeApi["deleteWrap"]>(),
    replaceRecovery: vi.fn<E2eeApi["replaceRecovery"]>(),
    requestReset: vi.fn<E2eeApi["requestReset"]>(),
    cancelReset: vi.fn<E2eeApi["cancelReset"]>(),
    executeReset: vi.fn<E2eeApi["executeReset"]>(),
    startEncryption: vi.fn<E2eeApi["startEncryption"]>(),
    pendingRows: vi.fn<E2eeApi["pendingRows"]>(),
    reencrypt: vi.fn<E2eeApi["reencrypt"]>(),
    completeMigration: vi.fn<E2eeApi["completeMigration"]>(),
    groupKeys: {
      getState: vi.fn<GroupKeysApi["getState"]>(),
      listMyWraps: vi.fn<GroupKeysApi["listMyWraps"]>(),
      registerIdentity: vi.fn<GroupKeysApi["registerIdentity"]>(),
      saveSelfWrap: vi.fn<GroupKeysApi["saveSelfWrap"]>(),
      rewrapAfterReset: vi.fn<GroupKeysApi["rewrapAfterReset"]>(),
      start: vi.fn<GroupKeysApi["start"]>(),
      rotate: vi.fn<GroupKeysApi["rotate"]>(),
      pendingRows: vi.fn<GroupKeysApi["pendingRows"]>(),
      reencrypt: vi.fn<GroupKeysApi["reencrypt"]>(),
      complete: vi.fn<GroupKeysApi["complete"]>(),
      listReceivedInvites: vi.fn<GroupKeysApi["listReceivedInvites"]>(),
    },
    groupInvites: {
      invite: vi.fn<GroupInvitesApi["invite"]>(),
      list: vi.fn<GroupInvitesApi["list"]>(),
      cancel: vi.fn<GroupInvitesApi["cancel"]>(),
      requestJoin: vi.fn<GroupInvitesApi["requestJoin"]>(),
      requestRekey: vi.fn<GroupInvitesApi["requestRekey"]>(),
      decline: vi.fn<GroupInvitesApi["decline"]>(),
      listRequests: vi.fn<GroupInvitesApi["listRequests"]>(),
      approve: vi.fn<GroupInvitesApi["approve"]>(),
      reject: vi.fn<GroupInvitesApi["reject"]>(),
      createQr: vi.fn<GroupInvitesApi["createQr"]>(),
      closeQr: vi.fn<GroupInvitesApi["closeQr"]>(),
      openQr: vi.fn<GroupInvitesApi["openQr"]>(),
      joinByQr: vi.fn<GroupInvitesApi["joinByQr"]>(),
    },
    groupAgents: {
      get: vi.fn<E2eeApi["groupAgents"]["get"]>(),
      enable: vi.fn<E2eeApi["groupAgents"]["enable"]>(),
      allow: vi.fn<E2eeApi["groupAgents"]["allow"]>(),
      disable: vi.fn<E2eeApi["groupAgents"]["disable"]>(),
      setDelete: vi.fn<E2eeApi["groupAgents"]["setDelete"]>(),
    },
  },
  /** 登録してある公開鍵の組 */
  get identity() {
    return identity
  },
  get keySet() {
    return current
  },
  patch(next: Partial<KeySet>) {
    if (current) set({ ...current, ...next })
  },
  reset() {
    set(null)
    identity = null
    const { api } = server
    api.groupKeys.getState.mockReset().mockRejectedValue(serverError("E2EE_GROUP_NOT_MEMBER", "FORBIDDEN"))
    api.groupKeys.listMyWraps.mockReset().mockImplementation((async () => ({ identity, groups: [] })) as never)
    const register = async (input: Parameters<GroupKeysApi["registerIdentity"]>[0]) => {
      await checkAuth(input.authKey)
      if ((identity?.publicKey ?? null) !== input.previousPublicKey) throw serverError("E2EE_IDENTITY_CHANGED")
      const { generation, publicKey, wrappedPrivateKey } = input
      identity = { generation, publicKey, wrappedPrivateKey }
    }
    api.groupKeys.registerIdentity.mockReset().mockImplementation(register as never)
    api.getKeySet.mockReset().mockImplementation(async () => current)
    api.setup.mockReset().mockImplementation(async (input) => {
      if (current) throw serverError("E2EE_KEYS_EXIST")
      store({ ...input, passkeyWraps: input.passkeyWraps ?? [] })
      return { generation: input.generation }
    })
    api.addWrap.mockReset().mockImplementation(async ({ authKey, credentialId, wrapped }) => {
      const keySet = await checkAuth(authKey)
      const slot = passkeySlot(credentialId)
      if (keySet.wraps.some((w) => w.kind === "passkey" && w.ref === credentialId)) throw serverError("E2EE_WRAP_EXISTS")
      const wrap = { id: `w${++seq}`, ...slot, targetVersion: keySet.generation, wrapped }
      server.patch({ wraps: [...keySet.wraps, wrap] as KeySet["wraps"] })
    })
    api.deleteWrap.mockReset().mockImplementation(async ({ authKey, wrapId }) => {
      const keySet = await checkAuth(authKey)
      server.patch({ wraps: keySet.wraps.filter((w) => w.id !== wrapId) })
    })
    api.replaceRecovery.mockReset().mockImplementation(async ({ authKey, wrapped }) => {
      const keySet = await checkAuth(authKey)
      server.patch({ wraps: keySet.wraps.map((w) => (w.kind === "recovery" ? { ...w, wrapped } : w)) })
    })
    api.requestReset.mockReset().mockImplementation(async () => undefined as never)
    api.cancelReset.mockReset().mockImplementation(async ({ authKey }) => {
      await checkAuth(authKey)
      server.patch({ resetRequestedAt: null, resetExecuteAfter: null, resetExpiresAt: null })
      return undefined as never
    })
    api.executeReset.mockReset().mockImplementation(async () => ({ generation: (current?.generation ?? 0) + 1 }))
  },
  /** 準備の済んだ利用者にする。復旧キーを返す */
  async prepare(passkeys: PasskeyPrf[] = [], generation = 1): Promise<string> {
    const { secret, text } = await generateRecoveryKey()
    const { input } = await createKeySet({ userId: USER, generation, recoverySecret: secret, passkeys })
    act(() => store(input))
    return text
  },
}

/** useKeySet の代わり */
export function useFakeKeySet(userId: string | null) {
  const data = useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    () => current
  )
  return userId !== null ? { data, isSuccess: true, isError: false } : { data: undefined, isSuccess: false, isError: false }
}

export async function click(testId: string) {
  const element = await screen.findByTestId(testId)
  await act(async () => {
    fireEvent.click(element)
  })
}

export function type(testId: string, value: string) {
  fireEvent.change(screen.getByTestId(testId), { target: { value } })
}

/** 復旧キーを控えて最後の 4 文字を打つ。見せられた復旧キーを返す */
export async function confirmRecoveryKey(): Promise<string> {
  const key = (await screen.findByTestId("recovery-key")).textContent ?? ""
  await click("recovery-key-next")
  type("recovery-key-end", key.replaceAll("-", "").slice(-4))
  await click("recovery-key-confirm")
  return key
}

export async function openByRecoveryKey(key: string) {
  type("recovery-key-input", key)
  await click("unlock-recovery-submit")
}

/** jsdom の <dialog> は showModal / close を持たないことがある */
export function polyfillDialog() {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal?: () => void }
  proto.showModal ??= function (this: HTMLDialogElement) {
    this.setAttribute("open", "")
  }
  proto.close ??= function (this: HTMLDialogElement) {
    this.removeAttribute("open")
  }
}
