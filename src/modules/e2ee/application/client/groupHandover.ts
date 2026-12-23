import { TEXT_LIMITS } from "@/shared/schemas/limits"
import type { GroupEncryptionState } from "@/shared/schemas/sync"
import type { E2eeCell } from "../../domain/encryptedColumns"
import {
  decryptValue,
  deriveGroupAccessValue,
  E2eeCryptoError,
  encryptValue,
  importPublicKey,
  type GroupValueKey,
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

export class GroupNameTooLongError extends Error {
  constructor() {
    super(`名前は${TEXT_LIMITS.groupName}文字以内です`)
    this.name = "GroupNameTooLongError"
  }
}

/** 包んだ鍵や値が元に戻らない。サーバーには送らない（message に鍵や値を入れない） */
export class GroupKeyWrapError extends Error {
  /** 通信はできているので、オフラインとは数えない（SyncEngine の httpStatusOf） */
  readonly data = { httpStatus: 500 }
  constructor() {
    super("グループの鍵を包めませんでした")
    this.name = "GroupKeyWrapError"
  }
}

/** 値を包み、解いて元に戻ることを確かめる（対になっていないサロゲートは、UTF-8 にするときに置き換わる） */
export async function sealChecked(key: ValueKey | GroupValueKey, cell: E2eeCell, plain: string): Promise<string> {
  const sealed = await encryptValue(key, cell, plain)
  const asUtf8 = new TextDecoder("utf-8", { ignoreBOM: true }).decode(new TextEncoder().encode(plain))
  if ((await decryptValue(key, cell, sealed)) !== asUtf8) throw new GroupKeyWrapError()
  return sealed
}

/** グループの名前を包む。包むとサーバーは文字数を数えられないので、平文と同じ上限をここで確かめる */
export async function sealNameOf(groupId: string, key: GroupValueKey, name: string): Promise<string> {
  if (name.length > TEXT_LIMITS.groupName) throw new GroupNameTooLongError()
  return sealChecked(key, { table: "groups", column: "name", rowId: groupId }, name)
}

/** 包める公開鍵か（形の違うものがあっても、ほかの人やほかのグループを止めない） */
export async function isUsablePublicKey(publicKey: string): Promise<boolean> {
  try {
    await importPublicKey(publicKey)
    return true
  } catch (error) {
    if (error instanceof E2eeCryptoError) return false
    throw error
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
