## MODIFIED Requirements

### Requirement: 読み込み中の表示

システムは、画面のデータを読み込んでいる間、スピナーではなく、内容の形に似た灰色の帯（スケルトン）を出す SHALL（`LoadingPage`）。帯は `role="status"`・`aria-label="読み込み中"` を持つ 1 つの要素の中に置き、帯そのものは支援技術から隠す（`aria-hidden`）。帯の点滅（`animate-pulse`）は、`prefers-reduced-motion: reduce` のとき止める（`motion-reduce:animate-none`）。端末の DB を開けないときの案内（sync「端末の DB を開けないときの案内」）が出ている間は、帯を出さない。

#### Scenario: 読み込み中は読み込み中と伝わるスケルトンが出る
- **WHEN** `LoadingPage` を出す
- **THEN** 名前「読み込み中」の `status` があり、その中に `aria-hidden` の帯が 1 つ以上あり、回るスピナー（`animate-spin`）はない

#### Scenario: 視差効果を減らす設定では帯が点滅しない
- **WHEN** `LoadingPage` を出す
- **THEN** 点滅する帯には `motion-reduce:animate-none` が付いている

#### Scenario: 端末の DB を開けない案内が出ている間は帯を出さない
- **WHEN** 案内が出ている間に `LoadingPage` を出す
- **THEN** 灰色の帯はなく、案内が消えると帯が出る
