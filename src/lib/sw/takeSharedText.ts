import type { ClippedText } from "@/shared/schemas/pasteLimits"
import { ask } from "./ask"
import { TAKE_SHARED_TEXT_MESSAGE } from "./shareInbox"

/** Service Worker の答えを待つ時間 */
export const SHARED_TEXT_WAIT_MS = 3_000

function isClippedText(answer: unknown): answer is ClippedText {
  return typeof answer === "object" && answer !== null && typeof (answer as Partial<ClippedText>).text === "string"
}

/**
 * 「共有」で受け取った文を Service Worker からもらう（#493）。渡してもらえるのは 1 回だけ。
 * Service Worker がない・持っていない・答えがない（前の版など）ときは null
 */
export async function takeSharedText(): Promise<ClippedText | null> {
  const worker = navigator.serviceWorker?.controller
  if (!worker) return null
  const answer = await ask(worker, { type: TAKE_SHARED_TEXT_MESSAGE }, SHARED_TEXT_WAIT_MS)
  return isClippedText(answer) ? answer : null
}
