-- 正面单品图对应的版型描述文本；NULL 表示旧数据/未知（不提示过期），空串表示无版型属性。
ALTER TABLE wardrobe_items ADD COLUMN front_shape_text TEXT;
