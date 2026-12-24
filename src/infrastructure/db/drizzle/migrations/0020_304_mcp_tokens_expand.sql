-- #304 の段階 1（expand）。外部のエージェントのトークンの表を足す。今ある表の行は変わらない。
-- 外部キーを足す間、users への書き込みを待たせる。長いトランザクションに当たったら、後ろのクエリを
-- 待たせ続けず失敗させる（流し直せばよい）
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "mcp_tokens" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"name" text NOT NULL,
	"proof_hash" text NOT NULL,
	"wrapped_data_key" text,
	"key_generation" integer NOT NULL,
	"scopes" text[] NOT NULL,
	"environment" text NOT NULL,
	"created_at" timestamp NOT NULL,
	"expires_at" timestamp NOT NULL,
	"last_used_at" timestamp
);
--> statement-breakpoint
ALTER TABLE "mcp_tokens" ADD CONSTRAINT "mcp_tokens_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mcp_tokens_user_idx" ON "mcp_tokens" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "mcp_tokens_expires_idx" ON "mcp_tokens" USING btree ("expires_at");