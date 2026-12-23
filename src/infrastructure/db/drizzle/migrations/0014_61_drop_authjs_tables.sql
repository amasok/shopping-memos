-- #61 A6。使っていない Auth.js の表を消す（contract）。前の Google ログインのトークンなどが、平文のまま残っているため。
-- Better Auth に切り替えた後（#61 A3a）のコードは、この 3 つの表を読み書きしないので、動いたままで当てられる。
-- auth_sessions・auth_accounts・users・passkeys には触らない。
-- CASCADE は付けない（知らない依存があれば、失敗して何も消えない）。users への外部キーは表と一緒に消える
DROP TABLE "accounts";--> statement-breakpoint
DROP TABLE "sessions";--> statement-breakpoint
DROP TABLE "verification_tokens";
