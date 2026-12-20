import "@testing-library/jest-dom/vitest"

// 列の暗号化（#297）。テスト用の鍵（"test-only-field-key-v1-000000000" の base64。Vercel では断られる）で、
// 書き込みの暗号化を有効にして流す。既存の照合・マージ・検索のテストも暗号化ありで同じ結果になることを確かめるため
process.env.FIELD_ENCRYPTION_KEYS ??= "1:dGVzdC1vbmx5LWZpZWxkLWtleS12MS0wMDAwMDAwMDA="
process.env.FIELD_ENCRYPTION_ACTIVE_KEY ??= "1"
process.env.FIELD_ENCRYPTION_WRITE ??= "on"
// メールの照合の鍵（#297 の D5b）。"test-only-email-lookup-key-00000" の base64（Vercel では断られる）
process.env.EMAIL_LOOKUP_KEY ??= "dGVzdC1vbmx5LWVtYWlsLWxvb2t1cC1rZXktMDAwMDA="

// グローバルなモック設定
// 必要に応じて追加
