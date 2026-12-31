-- #438 のリリース B（contract）。使わなくなった 8 文字の招待コードの表 2 つと、groups の列 3 つを消す。
-- リリース A からのコードは、この表と列を読み書きしない（schema.ts にもない）ので、動いたままで当てられる。
-- A より前のコードは、当てた後はグループの読み書きと同期が失敗する。本番で動いているのが A 以降なのを確かめてから当てる。
-- snapshot からは 0026 で外してあるので、手で書いている（drizzle-kit generate --custom）。
-- CASCADE も IF EXISTS も付けない（知らない依存や、想定と違う DB なら、失敗して何も消えない）。
-- 外部キー・一意の制約・インデックスは、表や列と一緒に消える
-- 外部キーを消す間、users と groups も強くロックする。長いトランザクションに当たったら、後ろのクエリを待たせ続けず失敗させる（流し直せばよい）
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
DROP TABLE "invite_links";--> statement-breakpoint
DROP TABLE "invite_code_attempts";--> statement-breakpoint
ALTER TABLE "groups" DROP COLUMN "invite_code";--> statement-breakpoint
ALTER TABLE "groups" DROP COLUMN "invite_enabled";--> statement-breakpoint
ALTER TABLE "groups" DROP COLUMN "invite_code_expires_at";
