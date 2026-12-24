-- #376 の段階 1（expand）。アプリの中のお知らせの表を足す。今ある表の行は変わらない。
-- 外部キーを足す間、users への書き込みを待たせる。長いトランザクションに当たったら、後ろのクエリを
-- 待たせ続けず失敗させる（流し直せばよい）
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "notifications" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"kind" text NOT NULL,
	"group_id" text DEFAULT '' NOT NULL,
	"created_at" timestamp (3) NOT NULL,
	"read_at" timestamp (3)
);
--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "notifications_user_created_idx" ON "notifications" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "notifications_created_idx" ON "notifications" USING btree ("created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "notifications_unread_unique" ON "notifications" USING btree ("user_id","kind","group_id") WHERE "notifications"."read_at" is null;