import type { GroupEncryptionState } from "@/shared/schemas/sync"
import {
  deriveGroupAccessValue,
  hashSecretValue,
  memberProof,
  openSelfWrap,
  sealGroupKey,
  wrapForSelf,
  type GroupKey,
  type IdentityKey,
  type ValueKey,
} from "../../domain/crypto"

/** グループの鍵を作って渡すときの、共通の部分（切り替え・入れ替え・グループの作成。#300 の D1・D5） */

/** getState の応答のうち、鍵を渡す相手を決めるのに使う分 */
export interface GroupMembersState {
  state: GroupEncryptionState
  currentKeyId: string | null
  rotationNeeded: boolean
  startAllowed: boolean
  members: {
    userId: string
    publicKey: string | null
    memberProof: string | null
    ready: boolean
    hasWrap: boolean
  }[]
}

export interface Recipient {
  userId: string
  publicKey: string
}

export const codeOf = (error: unknown): string | null => (error instanceof Error ? error.message : null)

/** 包んだ鍵が元に戻らない。サーバーには送らない（message に鍵や値を入れない） */
export class GroupKeyWrapError extends Error {
  /** 通信はできているので、オフラインとは数えない（SyncEngine の httpStatusOf） */
  readonly data = { httpStatus: 500 }
  constructor() {
    super("グループの鍵を包めませんでした")
    this.name = "GroupKeyWrapError"
  }
}

export function assertSameKey(opened: GroupKey, key: GroupKey): void {
  const isSame = opened.raw.length === key.raw.length && opened.raw.every((byte, i) => byte === key.raw[i])
  opened.raw.fill(0)
  if (!isSame) throw new GroupKeyWrapError()
}

/** 自分の分（通行の値のハッシュ・本人の DK で包んだ鍵・公開鍵の証し）。開けて元に戻ることを確かめてから返す */
export async function ownHandover(
  key: GroupKey,
  own: ValueKey,
  userId: string,
  { publicKey }: Pick<IdentityKey, "publicKey">
) {
  const selfWrapped = await wrapForSelf(own.key, userId, key)
  assertSameKey(await openSelfWrap(own.key, userId, key, selfWrapped), key)
  return {
    accessHash: await hashSecretValue(await deriveGroupAccessValue(key)),
    self: { publicKey, selfWrapped, memberProof: await memberProof(key, userId, publicKey) },
  }
}

/** 相手の公開鍵で包んだ鍵と、その公開鍵の証し */
export function sealForOthers(key: GroupKey, others: readonly Recipient[]) {
  return Promise.all(
    others.map(async ({ userId, publicKey }) => ({
      userId,
      publicKey,
      sealed: await sealGroupKey(key, { userId, publicKey }),
      memberProof: await memberProof(key, userId, publicKey),
    }))
  )
}
