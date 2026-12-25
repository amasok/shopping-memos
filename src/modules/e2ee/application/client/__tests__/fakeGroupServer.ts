import { vi } from "vitest"
import type { TestDevice } from "@/test/groupKeyDevice"
import { serverError } from "@/test/trpcErrors"
import { E2EE_ERRORS } from "@/shared/schemas/e2ee"
import type { SyncGroupState } from "@/shared/schemas/sync"
import { sealGroupKey, wrapForSelf, wrapPreviousKey, type GroupKey } from "../../../domain/crypto"
import { NO_GROUP_KEYS, type GroupKeyCopies, type GroupKeyStore } from "../../../domain/groupKeyCopy"
import type { ServerChainLink } from "../groupChain"
import type { GroupKeyApi, MyWraps } from "../groupKeyring"
import type { IdentityApi } from "../identityRegistration"

/** グループの鍵のサーバーの役（1 人の利用者から見た分。#300）。包みは本物の暗号の部品で作る */

interface FakeGroup {
  state: SyncGroupState["state"]
  currentKeyId: string | null
  rotationNeeded: boolean
  isMember: boolean
  chain: ServerChainLink[]
}

export function createFakeGroupServer(device: Pick<TestDevice, "userId" | "dataKey" | "identity" | "generation">) {
  const groups = new Map<string, FakeGroup>()
  const state = {
    identity: {
      generation: device.generation,
      publicKey: device.identity.publicKey,
      wrappedPrivateKey: device.identity.wrappedPrivateKey,
    } as MyWraps["identity"],
    /** 自分に届いている招待の ID */
    invites: [] as string[],
    /** 自分が承認できる申し込みの件数（グループごと） */
    requests: {} as Record<string, number>,
  }

  const copyChain = (chain: ServerChainLink[]) =>
    chain.map((link) => ({ ...link })).sort((a, b) => a.version - b.version)

  const api = {
    getState: vi.fn<GroupKeyApi["getState"]>(async ({ groupId }) => {
      const group = groups.get(groupId)
      if (!group?.isMember) throw serverError(E2EE_ERRORS.groupNotMember, "FORBIDDEN")
      return { ...group, chain: copyChain(group.chain) }
    }),
    listMyWraps: vi.fn<GroupKeyApi["listMyWraps"]>(async () => ({
      identity: state.identity && { ...state.identity },
      groups: [...groups].map(([groupId, { chain }]) => ({ groupId, chain: copyChain(chain) })),
    })),
    saveSelfWrap: vi.fn<GroupKeyApi["saveSelfWrap"]>(async ({ groupId, keyId, selfWrapped }) => {
      const link = groups.get(groupId)?.chain.find((own) => own.keyId === keyId)
      if (!link) throw serverError(E2EE_ERRORS.groupKeyOutdated)
      Object.assign(link, { selfWrapped, sealed: null })
    }),
    listReceivedInvites: vi.fn<GroupKeyApi["listReceivedInvites"]>(async () => state.invites.map((id) => ({ id }))),
    registerIdentity: vi.fn<IdentityApi["registerIdentity"]>(async (input) => {
      if ((state.identity?.publicKey ?? null) !== input.previousPublicKey) throw serverError(E2EE_ERRORS.identityChanged)
      const { generation, publicKey, wrappedPrivateKey } = input
      state.identity = { generation, publicKey, wrappedPrivateKey }
    }),
  }

  return {
    state,
    groups,
    api,

    addPlain(groupId: string): void {
      groups.set(groupId, { state: "plain", currentKeyId: null, rotationNeeded: false, isMember: true, chain: [] })
    },

    /**
     * グループの鍵を置く。previous があれば鎖でつなぐ。
     * by が self なら本人の DK で、sealed なら公開鍵で包む（none なら鍵待ち）
     */
    async putKey(
      key: GroupKey,
      by: "self" | "sealed" | "none",
      previous?: GroupKey,
      groupState: SyncGroupState["state"] = "encrypted"
    ): Promise<void> {
      const { userId, dataKey, identity } = device
      const link: ServerChainLink = {
        keyId: key.keyId,
        version: key.version,
        previousWrapped: previous ? await wrapPreviousKey(key, previous) : null,
        selfWrapped: by === "self" ? await wrapForSelf(dataKey, userId, key) : null,
        sealed: by === "sealed" ? await sealGroupKey(key, { userId, publicKey: identity.publicKey }) : null,
      }
      const before = groups.get(key.groupId)
      groups.set(key.groupId, {
        state: groupState,
        currentKeyId: key.keyId,
        rotationNeeded: false,
        isMember: before?.isMember ?? true,
        chain: [...(before?.chain ?? []), link],
      })
    },

    /** sync.pull の応答の、所属グループと状態 */
    pulled(): [string[], SyncGroupState[]] {
      const own = [...groups].filter(([, { isMember }]) => isMember)
      return [
        own.map(([id]) => id),
        own.map(([id, { state: groupState, currentKeyId, rotationNeeded }]) => ({
          id,
          state: groupState,
          currentKeyId,
          rotationNeeded,
          approvableRequests: state.requests[id] ?? 0,
        })),
      ]
    },
  }
}

/** メモリに置く、端末の写し */
export function createMemoryStore(initial: GroupKeyCopies = NO_GROUP_KEYS) {
  const state = { copies: initial }
  const store: GroupKeyStore = {
    read: async () => state.copies,
    update: async (change) => (state.copies = change(state.copies)),
  }
  return { state, store }
}
