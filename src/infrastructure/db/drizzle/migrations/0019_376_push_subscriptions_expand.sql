-- #376 の段階 3（expand）。プッシュ通知の送り先の表を足す。今ある表の行は変わらない。
-- 外部キーを足す間、auth_sessions への書き込み（ログインとログアウト）を待たせる。長いトランザクションに当たったら、
-- 後ろのクエリを待たせ続けず失敗させる（流し直せばよい）
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "push_subscriptions" (
	"id" text PRIMARY KEY NOT NULL,
	"session_id" text NOT NULL,
	"endpoint" text NOT NULL,
	"p256dh" text NOT NULL,
	"auth" text NOT NULL,
	"endpoint_hash" text NOT NULL,
	"environment" text NOT NULL,
	"registered_at" timestamp NOT NULL
);
--> statement-breakpoint
ALTER TABLE "push_subscriptions" ADD CONSTRAINT "push_subscriptions_session_id_auth_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."auth_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "push_subscriptions_session_idx" ON "push_subscriptions" USING btree ("session_id");--> statement-breakpoint
CREATE UNIQUE INDEX "push_subscriptions_endpoint_hash_idx" ON "push_subscriptions" USING btree ("endpoint_hash");