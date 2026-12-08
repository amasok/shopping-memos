---
name: issue
description: shopping-memos の GitHub Issue を決まった形で作る。作業中に見つけた「今回は扱わない」問題や、ユーザーに頼まれた残タスクを登録するときに使う。重複を確かめてから作る。
---

# issue

タスク管理の正は GitHub Issues です (`.claude/rules/task-management.md`)。

1. 重複を確かめます: `gh issue list --state all --search "<キーワード>" --limit 5`。開いている同じものがあれば、`gh issue comment <番号> --body-file <ファイル>` で追記して終わります。閉じたものがあれば、本文からその番号に触れます。
2. 作ります。タイトルは日本語で、症状 (やりたいこと) が分かる一文にします。本文は日本語で、ヒアドキュメントで渡します。ラベルは `gh label list` にあるものだけを付けます (例: `bug`・`enhancement`・`security`・`priority:high`)。

```sh
gh issue create --title "<症状が分かる一文>" --label "<ラベル>" --body "$(cat <<'EOF'
## 依存関係
<Depends on #n。無ければ「なし」>

---

## 何が起きるか
<どういう入力・操作で、何が起きるか。develop でも起きるかどうか。ゲスト・ログイン中のどちらで起きるか>

## 影響
<データが消えるか / ほかの人のデータに届くか / 見た目だけか>

## 直し方の案
<分かっていれば。場所は `src/...` の関数名で書く。振る舞いが変わるなら OpenSpec の change が要る>

## 見つけた経緯
<どの作業・どのテストで見つけたか (1 行)>

🤖 Generated with [Claude Code](https://claude.com/claude-code)
EOF
)"
```

3. 複数あるときは、関係の近いものは 1 つにまとめます。ユーザーには、番号とタイトルだけを返します。
4. **公開リポジトリです。** 個人の名前・メールアドレス・`/Users/` で始まるパス・セッション URL・`.env` の中身・トークン・DB の URL を本文に書きません。安全性の穴は、詳しい再現手順を公開の Issue に書かず、まずユーザーに知らせます。
5. いま要るものだけを書きます。先の作業のための表・列・仕組みを Issue に入れません。
