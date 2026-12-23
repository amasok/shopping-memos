import { E2EE_ERRORS } from "@/shared/schemas/e2ee"
import type { GroupAccess } from "@/shared/schemas/groupKeys"
import type {
  GroupKeyRepository,
  GroupLockOptions,
  LockedGroup,
  StoredGroupKey,
  StoredIdentity,
} from "../../domain/repositories/GroupKeyRepository"
import { E2eeError, matchesHash } from "./keySetGuards"

/** グループをロックして work を流す。グループがないか、メンバーでなければ、区別せずに断る */
export async function withMemberLock<T>(
  repository: GroupKeyRepository,
  userId: string,
  groupId: string,
  options: GroupLockOptions,
  work: (locked: LockedGroup) => Promise<T>
): Promise<T> {
  const outcome = await repository.withGroupLock(userId, groupId, options, work)
  if (!outcome) throw new E2eeError(E2EE_ERRORS.groupNotMember)
  return outcome.result
}

/** 今の世代の公開鍵が登録してあり、その秘密鍵を持つこと（本人の値）を確かめる */
export function requireIdentityProof(identity: StoredIdentity | undefined, proof: string): StoredIdentity {
  if (!identity) throw new E2eeError(E2EE_ERRORS.identityMissing)
  if (!matchesHash(proof, identity.proofHash)) throw new E2eeError(E2EE_ERRORS.identityProofInvalid)
  return identity
}

/** 今のグループの鍵を持つことの証し（通行の値）を、ロックの中で確かめる */
export async function requireGroupAccess(
  locked: LockedGroup,
  { keyId, accessValue }: Pick<GroupAccess, "keyId" | "accessValue">
): Promise<StoredGroupKey> {
  if (!locked.group.encryptionStartedAt) throw new E2eeError(E2EE_ERRORS.groupNotStarted)
  // 鍵が替わっただけの端末は、読み直してやり直せるように分けて返す
  if (locked.group.currentKeyId !== keyId) throw new E2eeError(E2EE_ERRORS.groupKeyOutdated)
  const key = await locked.key(keyId)
  if (!key || !matchesHash(accessValue, key.accessHash)) throw new E2eeError(E2EE_ERRORS.groupAccessInvalid)
  return key
}
