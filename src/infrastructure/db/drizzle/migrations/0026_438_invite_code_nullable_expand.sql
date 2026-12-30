-- #438 のリリース A（expand）。8 文字の招待コードを書かないコードでもグループを作れるように、NOT NULL だけを外す。
-- 前の版のコードはコードを書き続けるので、そのまま動く。
-- schema.ts と snapshot からは、招待コードの列 3 つ（groups.invite_code・invite_enabled・invite_code_expires_at）と
-- 表 2 つ（invite_links・invite_code_attempts）を外してある。DB にはまだ残っていて、リリース B の migration で消す。
-- 前の版のコードがまだ読み書きするので、ここで DROP を足さない。
-- 長いトランザクションに当たったら、後ろのクエリを待たせ続けず失敗させる（流し直せばよい）
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
-- リリース A の退会は、cascade のない invite_links.used_by を NULL にしない。行が残っていると、その人の退会が失敗する。
-- 書くコードはもうないので 0 行のはず。残っていれば、デプロイの前にここで止める
DO $$
DECLARE
  remaining integer;
BEGIN
  SELECT count(*) INTO remaining FROM "invite_links" WHERE "used_by" IS NOT NULL;
  IF remaining > 0 THEN
    RAISE EXCEPTION 'invite_links.used_by の入った行が % 件あります。中身を確かめ、扱いを決めてから流し直してください（#438）', remaining;
  END IF;
END $$;--> statement-breakpoint
ALTER TABLE "groups" ALTER COLUMN "invite_code" DROP NOT NULL;
