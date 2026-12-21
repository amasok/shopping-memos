import "@testing-library/jest-dom/vitest"

// 列の暗号化（#297）。テスト用の鍵（"test-only-field-key-v1-000000000" の base64。Vercel では断られる）。
// 書き込みはいつも暗号化する（段階 4）
process.env.FIELD_ENCRYPTION_KEYS ??= "1:dGVzdC1vbmx5LWZpZWxkLWtleS12MS0wMDAwMDAwMDA="
process.env.FIELD_ENCRYPTION_ACTIVE_KEY ??= "1"
// メールの照合の鍵（#297 の D5b）。"test-only-email-lookup-key-00000" の base64（Vercel では断られる）
process.env.EMAIL_LOOKUP_KEY ??= "dGVzdC1vbmx5LWVtYWlsLWxvb2t1cC1rZXktMDAwMDA="

// グローバルなモック設定
// 必要に応じて追加
