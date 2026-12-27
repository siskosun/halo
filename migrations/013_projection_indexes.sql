-- 在 Store 迁移事务内普通建索引会阻塞 record 写入直到提交，大表需安排停写窗口。
-- 两棵 B-tree 增加磁盘占用及相关写入维护成本。升级前预检所有非空游标：
-- SELECT max((body->>'cursor')::bigint) FROM record WHERE kind='notices';
-- 转换失败应停止升级，迁移报错会回滚整个事务，不自动修复历史数据。
-- 如需在线预建，在事务外逐条使用 CREATE INDEX CONCURRENTLY，再核对
-- pg_get_indexdef 和 pg_index.indisvalid，IF NOT EXISTS 只检查同名对象。
CREATE INDEX IF NOT EXISTS claim_series_all
  ON record (tenant, (body->>'series')) WHERE kind='claims';
CREATE INDEX IF NOT EXISTS notice_cursor
  ON record (tenant, (body->>'owner'), (coalesce((body->>'cursor')::bigint, 0)) DESC)
  WHERE kind='notices';
INSERT INTO version_log(version) VALUES (13) ON CONFLICT DO NOTHING;
