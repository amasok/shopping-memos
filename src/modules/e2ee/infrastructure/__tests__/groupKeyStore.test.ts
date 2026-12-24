// @vitest-environment node
import "fake-indexeddb/auto"
import Dexie from "dexie"
import { afterEach, describe, expect, it } from "vitest"
import { deleteUserDb, getUserDb, userDbName } from "@/lib/db/userDb"
import { NO_GROUP_KEYS, type GroupKeyCopy } from "../../domain/groupKeyCopy"
import { deviceKeyStore } from "../deviceKeyStore"
import { userGroupKeyStore } from "../groupKeyStore"

const USER = "user-group-keys"
const copyOf = (groupId: string): GroupKeyCopy => ({
  groupId,
  isMember: true,
  state: "encrypted",
  plainSynced: false,
  knownVersion: 1,
  currentKeyId: "k1",
  rotationNeeded: false,
  chain: [],
  hasUnsavedWrap: false,
})
const adding = (groupId: string) => (current: typeof NO_GROUP_KEYS) => ({
  ...current,
  groups: [...current.groups, copyOf(groupId)],
})

afterEach(() => deleteUserDb(USER))

describe("userGroupKeyStore", () => {
  it("同時に変えても、どちらの変更も残る", async () => {
    await getUserDb(USER).open()
    const store = userGroupKeyStore(USER)
    await Promise.all([store.update(adding("g1")), store.update(adding("g2"))])
    expect((await store.read()).groups.map(({ groupId }) => groupId).sort()).toEqual(["g1", "g2"])
  })

  it("参加と渡し直しの申し込みの記録も、書いたとおりに読める", async () => {
    await getUserDb(USER).open()
    const store = userGroupKeyStore(USER)
    const copies = {
      groups: [copyOf("g1")],
      isStale: false,
      joinRequests: [{ inviteId: "i1", memberOf: [], isSettled: false }],
      rekeyRequests: [{ groupId: "g1", publicKey: "pk", seenSealed: ["s"], requestedAt: 1, isSent: true }],
    }
    await store.update(() => copies)
    expect(await store.read()).toEqual(copies)
  })

  it("端末の DB がなければ、読み書きのために作らない", async () => {
    const store = userGroupKeyStore(USER)
    expect(await store.update(adding("g1"))).toEqual(NO_GROUP_KEYS)
    expect(await store.read()).toEqual(NO_GROUP_KEYS)
    expect(await Dexie.getDatabaseNames()).not.toContain(userDbName(USER))
  })

  it("鍵を閉じただけでは残り、端末の後始末では消える", async () => {
    await getUserDb(USER).open()
    const store = userGroupKeyStore(USER)
    await store.update(adding("g1"))
    await deviceKeyStore.remove(USER)
    expect((await store.read()).groups).toHaveLength(1)
    await deviceKeyStore.clear(USER)
    expect((await store.read()).groups).toEqual([])
  })
})
