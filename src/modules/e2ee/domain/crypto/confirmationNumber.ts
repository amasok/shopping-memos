import { confirmationMessage } from "./aad"
import { sha256 } from "./bytes"
import { importPublicKey } from "./identityKey"

const DIGITS = 20

/**
 * 確認番号（#300。design-invite.md）: 利用者 ID と公開鍵の SHA-256 から作る 20 桁（4 桁ずつ空白で区切る）。
 * 申し込んだ人の画面と承認する人の画面で同じなら、公開鍵はすり替えられていない
 */
export async function confirmationNumber(userId: string, publicKey: string): Promise<string> {
  await importPublicKey(publicKey)
  const hash = await sha256(confirmationMessage(userId, publicKey))
  const hex = Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("")
  const digits = (BigInt(`0x${hex}`) % BigInt(10) ** BigInt(DIGITS)).toString().padStart(DIGITS, "0")
  return digits.match(/.{4}/g)!.join(" ")
}
