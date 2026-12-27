-- #462 の段階 1（expand）。ログイン用のメールアドレスを変えた記録の表を足すだけ。
-- 前の版のコードはこの表に触らない。前の版が退会を実行しても、その人の行は外部キーで一緒に消えるだけで、退会は失敗しない。
-- users への外部キーが、長いトランザクションに当たったら、後ろのクエリを待たせ続けず失敗させる（流し直せばよい）
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "email_changes" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text,
	"email_hash" text,
	"previous_email_hash" text NOT NULL,
	"ip" text NOT NULL,
	"created_at" timestamp NOT NULL,
	CONSTRAINT "email_changes_subject_check" CHECK (("email_changes"."user_id" is null) <> ("email_changes"."email_hash" is null))
);
--> statement-breakpoint
ALTER TABLE "email_changes" ADD CONSTRAINT "email_changes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "email_changes_previous_idx" ON "email_changes" USING btree ("previous_email_hash");--> statement-breakpoint
CREATE INDEX "email_changes_user_idx" ON "email_changes" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "email_changes_email_hash_idx" ON "email_changes" USING btree ("email_hash");--> statement-breakpoint
CREATE INDEX "email_changes_created_idx" ON "email_changes" USING btree ("created_at");