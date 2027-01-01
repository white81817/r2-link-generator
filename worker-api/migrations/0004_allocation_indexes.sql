-- 配貨讀寫用的索引。正式庫若已套用 0002／0003，合併後再手動套用本檔。

CREATE INDEX IF NOT EXISTS idx_order_processing_sequence ON order_processing (sequence);
CREATE INDEX IF NOT EXISTS idx_order_processing_status_seq ON order_processing (process_status, sequence);
CREATE INDEX IF NOT EXISTS idx_platform_orders_platform_time ON platform_orders (platform, order_time);
CREATE INDEX IF NOT EXISTS idx_order_reservations_sku ON order_reservations (sku_key);
