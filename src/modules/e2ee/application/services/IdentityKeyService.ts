import { E2EE_ERRORS } from "@/shared/schemas/e2ee"
import type { RegisterIdentityInput } from "@/shared/schemas/groupKeys"
import { importPublicKey } from "../../domain/crypto"
import type { GroupKeyRepository, MyGroupWraps } from "../../domain/repositories/GroupKeyRepository"
import { E2eeError, requireAuthKey } from "./keySetGuards"

async function assertPublicKey(publicKey: string): Promise<void> {
  try {
    await importPublicKey(publicKey)
  } catch {
    throw new E2eeError(E2EE_ERRORS.publicKeyInvalid)
  }
}

/** 利用者の公開鍵の組の登録と、本人の包みの読み出し（#300。design.md の D1）。userId はログイン中の本人のもの */
export class IdentityKeyService {
  constructor(private readonly deps: { repository: GroupKeyRepository }) {}

  /** 本人の公開鍵の組・包み・鎖。消えたグループの分も返す（残った行を、新しい端末でも読むため） */
  listMyWraps(userId: string): Promise<MyGroupWraps> {
    return this.deps.repository.readMyWraps(userId)
  }

  /**
   * 公開鍵の組を登録する。登録済みの公開鍵を替えると、前の公開鍵で包んで届いていた鍵（sealed）は開けなくなるので外す。
   * そのため、端末が見た登録（previousPublicKey）と今の登録が違えば断る（2 台が同時に登録しても、先の 1 つを使う）
   */
  async registerIdentity(userId: string, input: RegisterIdentityInput): Promise<{ publicKey: string }> {
    const { authKey, generation, publicKey, wrappedPrivateKey, proofHash, previousPublicKey, memberProofs } = input
    await assertPublicKey(publicKey)
    return this.deps.repository.withIdentityLock(userId, async (locked) => {
      const keySet = requireAuthKey(locked, authKey)
      if (keySet.generation !== generation) throw new E2eeError(E2EE_ERRORS.keyOutdated)
      const stored = await locked.identity()
      const current = stored?.generation === generation ? stored.publicKey : null
      // 応答を受け取れなかった端末の送り直し
      if (current === publicKey) return { publicKey }
      if (current !== previousPublicKey) throw new E2eeError(E2EE_ERRORS.identityChanged)
      await locked.saveIdentity({ generation, publicKey, wrappedPrivateKey, proofHash })
      await locked.dropSealedWraps(memberProofs)
      return { publicKey }
    })
  }
}
