import { vi } from "vitest"
import { queryItems } from "@/hooks/data/catalogQueries"
import { createClock } from "@/infrastructure/local/clock"
import type { LocalStore } from "@/infrastructure/local/repository"
import { openGroupNames } from "@/infrastructure/local/rowCipher"
import { createGroupMigration, START_RECHECK_MS, type GroupMigrationApi } from "@/infrastructure/sync/groupMigration"
import { createGroupRotation, type GroupRotationApi } from "@/infrastructure/sync/groupRotation"
import { SyncEngine } from "@/infrastructure/sync/SyncEngine"
import type { appRouter } from "@/infrastructure/trpc/routers"
import { ShoppingMemosDB } from "@/lib/db"
import { createFakeKeys, createFakeServer } from "@/modules/e2ee/application/client/__tests__/fakeE2eeServer"
import { createE2eeSession } from "@/modules/e2ee/application/client/e2eeSession"
import { createGroupKeyring } from "@/modules/e2ee/application/client/groupKeyring"
import { createGroupKeyStore } from "@/modules/e2ee/infrastructure/groupKeyStore"
import type { SyncPullInput, SyncPushInput } from "@/shared/schemas/sync"
import type { TestDevice } from "./groupKeyDevice"
import { asClient } from "./trpcErrors"

type Caller = ReturnType<typeof appRouter.createCaller>
type GroupWorkApi = Omit<GroupRotationApi & GroupMigrationApi, "getState">

/** 本物のルーターにつないだ、アプリを開いた端末（#300 の実 DB のテスト） */
export function createGroupApps(callerOf: (userId: string) => Caller) {
  const opened: { engine: SyncEngine; local: ShoppingMemosDB }[] = []
  // サーバーが切り替えの開始を許すか。平文のまま同期した端末を用意するときに false にする
  const server = { startAllowed: true }

  return {
    server,
    /** 端末を開いて 1 回同期する。api で、グループの鍵の API の一部を差し替えられる */
    async open(device: TestDevice, { api: over = {} }: { api?: Partial<GroupWorkApi> } = {}) {
      const { userId } = device
      const local = new ShoppingMemosDB(`group-app-${crypto.randomUUID()}`)
      const caller = asClient(callerOf(userId))
      const fake = await createFakeKeys()
      const key = { version: device.generation, key: device.dataKey }
      fake.state.key = key
      fake.state.started = true
      const session = createE2eeSession({ userId, api: createFakeServer().api, keys: fake.keys })
      await session.load()
      const { groupKeys } = caller
      const api = {
        listMyWraps: vi.fn(() => groupKeys.listMyWraps()),
        saveSelfWrap: vi.fn((input: Parameters<typeof groupKeys.saveSelfWrap>[0]) => groupKeys.saveSelfWrap(input)),
        getState: vi.fn(async (input: { groupId: string }) => {
          const state = await groupKeys.getState(input)
          return { ...state, startAllowed: state.startAllowed && server.startAllowed }
        }),
        start: vi.fn<GroupWorkApi["start"]>((input) => groupKeys.start(input)),
        rotate: vi.fn<GroupWorkApi["rotate"]>((input) => groupKeys.rotate(input)),
        pendingRows: vi.fn<GroupWorkApi["pendingRows"]>((input) => groupKeys.pendingRows(input)),
        reencrypt: vi.fn<GroupWorkApi["reencrypt"]>((input) => groupKeys.reencrypt(input)),
        complete: vi.fn<GroupWorkApi["complete"]>((input) => groupKeys.complete(input)),
        listReceivedInvites: vi.fn(() => caller.groupInvites.listReceived()),
        ...over,
      }
      const keyring = createGroupKeyring({ userId, api, keys: fake.keys, store: createGroupKeyStore(async () => local) })
      const clock = { offset: 0 }
      const getGroups = vi.fn(() => caller.identity.getGroups())
      const engine = new SyncEngine({
        db: local,
        transport: {
          push: (input: SyncPushInput) => caller.sync.push(input),
          pull: (input: SyncPullInput) => caller.sync.pull(input),
          getGroups,
        },
        e2ee: session,
        groupKeys: keyring,
        groupWork: {
          rotate: createGroupRotation({ userId, api, keyring }),
          ...createGroupMigration({ userId, api, keyring, keys: fake.keys, now: () => Date.now() + clock.offset }),
        },
        lockName: `group-app-${userId}`,
        locks: null,
        setTimer: () => 0,
        clearTimer: () => {},
      })
      opened.push({ engine, local })
      const store: LocalStore = {
        db: local, clock: createClock(0), queue: true,
        sealingKey: session.sealingKey, openKey: session.currentKey, groupKeys: keyring.getView,
      }
      await engine.sync()
      return {
        local, engine, store, api, getGroups, keyring, caller, keys: fake.keys,
        /** 商品の名前（画面に出る形） */
        names: async (groupId?: string) =>
          (await queryItems(store, { groupId, includeInActiveLists: true })).map(({ name }) => name),
        /** グループの名前（画面に出る形） */
        groupNames: async () =>
          (await openGroupNames(keyring.getView(), await local.groups.toArray())).map(({ name }) => name),
        close: () => void (fake.state.key = null),
        reopen: () => void (fake.state.key = key),
        /** 始められるかを、次の同期で確かめ直させる */
        recheck: () => void (clock.offset += START_RECHECK_MS),
      }
    },
    async closeAll(): Promise<void> {
      for (const { engine, local } of opened.splice(0)) {
        await engine.stop()
        await local.delete()
      }
    },
  }
}
