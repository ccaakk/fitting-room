-- 临时衣柜单品在此刻到期；NULL 表示长期单品。
ALTER TABLE wardrobe_items ADD COLUMN expires_at TEXT;

-- 每日清理只关心有到期时间的记录。
CREATE INDEX idx_wardrobe_expires_at ON wardrobe_items(expires_at) WHERE expires_at IS NOT NULL;
