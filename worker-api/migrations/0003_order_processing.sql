-- 內部處理狀態，與平台自己的 status 分開存放。

CREATE TABLE IF NOT EXISTS order_processing (
  order_id INTEGER PRIMARY KEY,
  platform TEXT NOT NULL,
  platform_order_no TEXT NOT NULL,
  process_status TEXT NOT NULL,
  held_from TEXT,
  sequence INTEGER,
  shortages_json TEXT,
  lines_json TEXT,
  updated_at TEXT,
  updated_by TEXT,
  UNIQUE (platform, platform_order_no)
);

CREATE INDEX IF NOT EXISTS idx_order_processing_status ON order_processing (process_status);

CREATE TABLE IF NOT EXISTS order_reservations (
  order_id INTEGER NOT NULL,
  sku_key TEXT NOT NULL,
  barcode TEXT,
  code TEXT,
  name TEXT,
  style TEXT,
  size TEXT,
  qty INTEGER NOT NULL,
  PRIMARY KEY (order_id, sku_key)
);

CREATE TABLE IF NOT EXISTS order_processing_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER,
  platform TEXT,
  platform_order_no TEXT,
  from_status TEXT,
  to_status TEXT,
  actor TEXT,
  note TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_order_processing_log_order ON order_processing_log (order_id, id);
