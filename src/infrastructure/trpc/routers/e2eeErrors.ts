import { TRPCError } from "@trpc/server"
import { E2eeError } from "@/modules/e2ee/application/services/keySetGuards"
import { E2EE_ERRORS, type E2eeErrorCode } from "@/shared/schemas/e2ee"

const TRPC_CODES: Record<E2eeErrorCode, TRPCError["code"]> = {
  [E2EE_ERRORS.keysExist]: "CONFLICT",
  [E2EE_ERRORS.noKeys]: "PRECONDITION_FAILED",
  [E2EE_ERRORS.keyOutdated]: "CONFLICT",
  [E2EE_ERRORS.authKeyInvalid]: "FORBIDDEN",
  [E2EE_ERRORS.wrapExists]: "CONFLICT",
  [E2EE_ERRORS.wrapNotFound]: "NOT_FOUND",
  [E2EE_ERRORS.passkeyNotFound]: "NOT_FOUND",
  [E2EE_ERRORS.startEncryptionOff]: "PRECONDITION_FAILED",
  [E2EE_ERRORS.notStarted]: "PRECONDITION_FAILED",
  [E2EE_ERRORS.migrationIncomplete]: "CONFLICT",
  [E2EE_ERRORS.resetNotRequested]: "PRECONDITION_FAILED",
  [E2EE_ERRORS.resetTooEarly]: "PRECONDITION_FAILED",
  [E2EE_ERRORS.resetExpired]: "PRECONDITION_FAILED",
  [E2EE_ERRORS.resetCooldown]: "PRECONDITION_FAILED",
  [E2EE_ERRORS.publicKeyInvalid]: "BAD_REQUEST",
  [E2EE_ERRORS.identityMissing]: "PRECONDITION_FAILED",
  [E2EE_ERRORS.identityChanged]: "CONFLICT",
  [E2EE_ERRORS.identityProofInvalid]: "FORBIDDEN",
  [E2EE_ERRORS.groupNotMember]: "FORBIDDEN",
  [E2EE_ERRORS.groupEncryptionOff]: "PRECONDITION_FAILED",
  [E2EE_ERRORS.groupNotReady]: "PRECONDITION_FAILED",
  [E2EE_ERRORS.groupAlreadyStarted]: "CONFLICT",
  [E2EE_ERRORS.groupNotStarted]: "PRECONDITION_FAILED",
  [E2EE_ERRORS.groupMembersChanged]: "CONFLICT",
  [E2EE_ERRORS.groupKeyOutdated]: "CONFLICT",
  [E2EE_ERRORS.groupAccessInvalid]: "FORBIDDEN",
  [E2EE_ERRORS.groupKeyWaiting]: "PRECONDITION_FAILED",
  [E2EE_ERRORS.groupKeyExists]: "CONFLICT",
  [E2EE_ERRORS.groupNotOwner]: "FORBIDDEN",
  [E2EE_ERRORS.groupAlreadyMember]: "CONFLICT",
  [E2EE_ERRORS.groupInviteLimit]: "PRECONDITION_FAILED",
  [E2EE_ERRORS.groupInviteInvalid]: "BAD_REQUEST",
  [E2EE_ERRORS.groupRequestNotFound]: "NOT_FOUND",
  [E2EE_ERRORS.groupQrInvalid]: "BAD_REQUEST",
  [E2EE_ERRORS.groupLastKeyHolder]: "PRECONDITION_FAILED",
  [E2EE_ERRORS.groupDeleteLosesData]: "PRECONDITION_FAILED",
}

/** E2eeError を、符号だけを message に持つ TRPCError にする */
export async function withClientErrors<T>(work: Promise<T>): Promise<T> {
  try {
    return await work
  } catch (error) {
    if (error instanceof E2eeError) throw new TRPCError({ code: TRPC_CODES[error.code], message: error.code })
    throw error
  }
}
