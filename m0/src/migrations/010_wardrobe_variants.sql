-- 同一件单品的多个配色/图案；NULL 表示旧数据，读取时由顶层颜色和图片合成唯一的 main 变体。
ALTER TABLE wardrobe_items ADD COLUMN variants_json TEXT;
