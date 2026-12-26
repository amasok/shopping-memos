import { eq } from "drizzle-orm"
import type { DrizzleDB } from "@/infrastructure/db/drizzle/client"
import * as schema from "@/infrastructure/db/drizzle/schema"
import {
  deriveGroupAccessValue,
  encryptValue,
  generateDataKey,
  generateGroupKey,
  generateIdentityKey,
  hashSecretValue,
  importAesKey,
  importGroupValueKey,
  memberProof,
  sealGroupKey,
  toBase64Url,
  wrapForSelf,
  wrapPreviousKey,
  type DataKey,
  type GroupKey,
  type IdentityKey,
} from "@/modules/e2ee/domain/crypto"
import type { E2eeCell } from "@/modules/e2ee/domain/encryptedColumns"
import { KeyResetService } from "@/modules/e2ee/application/services/KeyResetService"
import { DrizzleKeySetRepository } from "@/modules/e2ee/infrastructure/DrizzleKeySetRepository"
import type { RegisterIdentityInput } from "@/shared/schemas/groupKeys"

const DAY_MS = 24 * 60 * 60 * 1000

/** グループの鍵（#300）の実 DB のテストで使う、端末の役。鍵と包みは本物の暗号の部品で作る */
export interface TestDevice {
  userId: string
  authKey: string
  dataKey: DataKey
  generation: number
  identity: IdentityKey & { wrappedPrivateKey: string }
}

/** 端末の鍵だけを作る（DB には何も置かない） */
export async function createDeviceKeys(userId: string, generation = 1): Promise<TestDevice> {
  const authKey = toBase64Url(crypto.getRandomValues(new Uint8Array(32)))
  const dataKey = await importAesKey(generateDataKey())
  return { userId, authKey, dataKey, generation, identity: await generateIdentityKey(dataKey, userId, generation) }
}

/** 鍵の組のある利用者の端末を作り、authKey をサーバーに置く（公開鍵はまだ登録しない） */
export async function createDevice(db: DrizzleDB, userId: string, generation = 1): Promise<TestDevice> {
  const device = await createDeviceKeys(userId, generation)
  await db
    .update(schema.e2eeKeySets)
    .set({ authKeyHash: await hashSecretValue(device.authKey) })
    .where(eq(schema.e2eeKeySets.userId, userId))
  return device
}

export async function identityInput(
  { authKey, generation, identity }: TestDevice,
  over: Partial<RegisterIdentityInput> = {}
): Promise<RegisterIdentityInput> {
  return {
    authKey,
    generation,
    publicKey: identity.publicKey,
    wrappedPrivateKey: identity.wrappedPrivateKey,
    proofHash: await hashSecretValue(identity.proof),
    previousPublicKey: null,
    memberProofs: [],
    ...over,
  }
}

type Recipient = Pick<TestDevice, "userId"> & { identity: Pick<IdentityKey, "publicKey"> }

/** 鍵の受け渡しの共通の部分（self と、相手ごとの sealed） */
export async function distribution(key: GroupKey, by: TestDevice, others: readonly Recipient[]) {
  return {
    accessHash: await hashSecretValue(await deriveGroupAccessValue(key)),
    self: {
      publicKey: by.identity.publicKey,
      selfWrapped: await wrapForSelf(by.dataKey, by.userId, key),
      memberProof: await memberProof(key, by.userId, by.identity.publicKey),
    },
    others: await Promise.all(
      others.map(async ({ userId, identity: { publicKey } }) => ({
        userId,
        publicKey,
        sealed: await sealGroupKey(key, { userId, publicKey }),
        memberProof: await memberProof(key, userId, publicKey),
      }))
    ),
  }
}

export async function startInput(key: GroupKey, by: TestDevice, others: readonly Recipient[]) {
  return {
    groupId: key.groupId,
    identityProof: by.identity.proof,
    keyId: key.keyId,
    ...(await distribution(key, by, others)),
  }
}

/** 今の鍵を持つことの証し */
export async function accessOf(key: GroupKey) {
  return { groupId: key.groupId, keyId: key.keyId, accessValue: await deriveGroupAccessValue(key) }
}

/** 登録した公開鍵の持ち主だと示す入力（参加・渡し直しの申し込み） */
export function applicant({ identity }: TestDevice) {
  return { identityProof: identity.proof, publicKey: identity.publicKey }
}

/** 作り直しを、猶予が過ぎた申し込みがあるものとして実行する（本物の service を通す） */
export async function runReset(db: DrizzleDB, userId: string): Promise<{ generation: number }> {
  const now = Date.now()
  await db
    .update(schema.e2eeKeySets)
    .set({ resetRequestedAt: new Date(now - 8 * DAY_MS), resetExecuteAfter: new Date(now - DAY_MS / 24) })
    .where(eq(schema.e2eeKeySets.userId, userId))
  return new KeyResetService({ repository: new DrizzleKeySetRepository(db) }).execute(userId)
}

/** current の次の版の鍵と、入れ替えの入力 */
export async function rotation(
  current: GroupKey,
  by: TestDevice,
  others: readonly Recipient[],
  excluded: string[] = []
) {
  const next = generateGroupKey(current.groupId, current.version + 1)
  const input = {
    ...(await accessOf(current)),
    newKeyId: next.keyId,
    version: next.version,
    previousWrapped: await wrapPreviousKey(next, current),
    ...(await distribution(next, by, others)),
    excluded,
  }
  return { next, input }
}

/** グループの鍵で値を暗号化する */
export async function groupValue(key: GroupKey, cell: E2eeCell, plain: string): Promise<string> {
  return encryptValue(await importGroupValueKey(key), cell, plain)
}

/** pendingRows の行を、端末がするように全部 `e1.g` にする */
export async function encryptRows(
  key: GroupKey,
  rows: readonly { table: string; id: string; updatedAt: string; values: Record<string, string> }[]
) {
  return Promise.all(
    rows.map(async ({ table, id, updatedAt, values }) => ({
      table,
      id,
      baseUpdatedAt: updatedAt,
      values: Object.fromEntries(
        await Promise.all(
          Object.entries(values).map(async ([column, value]) => [
            column,
            await groupValue(key, { table, column, rowId: id } as E2eeCell, value),
          ])
        )
      ),
    }))
  )
}
