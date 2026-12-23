-- 衣服的版型、层次、遮挡属性（JSON）；NULL 表示没有记录过，旧数据保持 NULL。
ALTER TABLE wardrobe_items ADD COLUMN garment_attributes_json TEXT;
