-- 模特性别 female / male；空字符串表示未识别或未设置，生成搭配建议时不做性别筛选。
ALTER TABLE models ADD COLUMN gender TEXT NOT NULL DEFAULT '';