import { db, generateId } from "./index"

/** ゲストの初期タグの名前（DB が空のときに作る） */
export const DEFAULT_TAG_NAMES = ["食品", "日用品", "エンタメ"] as const

// デフォルトタグを初期化
export async function initializeDefaultTags(): Promise<void> {
  const count = await db.tags.count()
  if (count === 0) {
    const now = new Date()
    await db.tags.bulkAdd(
      DEFAULT_TAG_NAMES.map((name) => ({
        id: generateId(),
        name,
        createdAt: now,
        updatedAt: now,
      }))
    )
  }
}
