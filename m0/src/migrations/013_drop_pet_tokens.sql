-- 桌宠功能已下线：清理历史库中的个人令牌表。
-- 保留 012_pet_tokens.sql 以维持既有迁移编号不变，新库先建表再由本迁移删除。
DROP TABLE IF EXISTS pet_tokens;
