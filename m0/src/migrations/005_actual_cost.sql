-- 中转返回的实际扣费（元）；NULL 表示该次调用没有拿到实际值（gemini 协议、失败无响应、历史记录），统计时回退 estimated_cost_cny。
ALTER TABLE runs ADD COLUMN actual_cost_cny REAL;
