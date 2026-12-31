import { vi } from "vitest"
import { queryItems } from "@/hooks/data/catalogQueries"
import { createClock } from "@/infrastructure/local/clock"
import type { LocalStore } from "@/infrastructure/local/repository"
import type { ShoppingMemosDB } from "@/lib/db"
import { createFakeKeys, createFakeServer } from "@/modules/e2ee/application/client/__tests__/fakeE2eeServer"
import { createFakeGroupServer } from "@/modules/e2ee/application/client/__tests__/fakeGroupServer"
import { createE2eeSession } from "@/modules/e2ee/application/client/e2eeSession"
import { createGroupKeyring } from "@/modules/e2ee/application/client/groupKeyring"
import type { ValueKey } from "@/modules/e2ee/domain/crypto"
import { createGroupKeyStore } from "@/modules/e2ee/infrastructure/groupKeyStore"
import type { SyncPullInput, SyncPullOutput, SyncPushInput, SyncPushOutput } from "@/shared/schemas/sync"
import { createDeviceKeys } from "@/test/groupKeyDevice"
import { SyncEngine, type SyncGroupWork, type SyncTransport } from "../SyncEngine"

const USER = "11111111-1111-4111-8111-111111111111"
export const TIME = "2026-12-23T10:00:00.000Z"
export const at = new Date(TIME)

/** 個人の鍵を開いた端末（本物のエンジンと鍵束）と、グループの鍵のサーバーの役（#300） */
export async function createGroupDevice(
  db: ShoppingMemosDB,
  { groupWork, getGroups }: { groupWork?: SyncGroupWork; getGroups?: SyncTransport["getGroups"] } = {}
) {
  const device = await createDeviceKeys(USER)
  const personal: ValueKey = { version: 1, key: device.dataKey }
  const keys = await createFakeKeys()
  keys.state.key = personal
  keys.state.started = true
  const session = createE2eeSession({ userId: USER, api: createFakeServer().api, keys: keys.keys })
  await session.load()
  const server = createFakeGroupServer(device)
  const keyring = createGroupKeyring({
    userId: USER, api: server.api, keys: keys.keys, store: createGroupKeyStore(async () => db),
  })
  let changes: Record<string, unknown[]> = {}
  const pull = vi.fn(async (input: SyncPullInput) => {
    void input
    const [groupIds, groupStates] = server.pulled()
    return {
      changes: { tags: [], items: [], lists: [], listItems: [], ...changes },
      nextCursor: "c1", hasMore: false, serverTime: TIME, memberships: { groupIds }, groupStates,
    } as SyncPullOutput
  })
  const push = vi.fn(async (input: SyncPushInput): Promise<SyncPushOutput> => ({
    serverTime: TIME,
    results: input.operations.map(({ opId }) => ({ opId, status: "applied" as const })),
  }))
  const engine = new SyncEngine({
    db, transport: { push, pull, getGroups }, e2ee: session, groupKeys: keyring, groupWork, lockName: "group-device", locks: null,
    setTimer: () => 0, clearTimer: () => {},
  })
  const store: LocalStore = {
    db, clock: createClock(0, () => at.getTime()), queue: true,
    sealingKey: session.sealingKey, openKey: session.currentKey, groupKeys: keyring.getView,
  }
  return {
    personal, server, keyring, push, pull, store, engine,
    /** サーバーの行を届けて同期する */
    receive: async (next: Record<string, unknown[]> = {}) => {
      changes = next
      await engine.sync()
    },
    names: async (groupId?: string) => (await queryItems(store, { groupId })).map(({ name }) => name),
    close: () => void (keys.state.key = null),
    open: () => void (keys.state.key = personal),
  }
}
