CREATE TABLE "e2ee_key_sets" (
	"user_id" text PRIMARY KEY NOT NULL,
	"generation" integer DEFAULT 1 NOT NULL,
	"auth_key_hash" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"encryption_started_at" timestamp,
	"migrated_at" timestamp,
	"reset_requested_at" timestamp,
	"reset_execute_after" timestamp,
	"reset_cancelled_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "e2ee_key_wraps" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"kind" text NOT NULL,
	"ref" text NOT NULL,
	"target" text NOT NULL,
	"target_version" integer NOT NULL,
	"wrapped" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"deleted_at" timestamp
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "last_seen_at" timestamp DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "e2ee_key_sets" ADD CONSTRAINT "e2ee_key_sets_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "e2ee_key_wraps" ADD CONSTRAINT "e2ee_key_wraps_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "e2ee_key_wraps_user_idx" ON "e2ee_key_wraps" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "e2ee_key_wraps_active_idx" ON "e2ee_key_wraps" USING btree ("user_id","kind","ref","target","target_version") WHERE "e2ee_key_wraps"."deleted_at" is null;