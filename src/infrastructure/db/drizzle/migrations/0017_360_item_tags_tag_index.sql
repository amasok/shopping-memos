-- #360 の段階 4（expand）。タグを消すときの cascade が item_tags 全体を読まないように、tag_id の索引を足す。
-- 索引を作る間、item_tags への書き込みを待たせる。長いトランザクションに当たったら、後ろの書き込みを
-- 待たせ続けず失敗させる（流し直せばよい）
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE INDEX "item_tags_tag_id_idx" ON "item_tags" USING btree ("tag_id");
