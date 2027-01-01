-- 訂單配貨：設定與最近一次配貨結果。只做內部規劃，不改平台訂單狀態。

CREATE TABLE IF NOT EXISTS allocation_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  platform_priority_json TEXT NOT NULL,
  global_safety_stock INTEGER NOT NULL DEFAULT 0,
  sku_safety_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT,
  updated_by TEXT
);

CREATE TABLE IF NOT EXISTS allocation_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL UNIQUE,
  ran_at TEXT NOT NULL,
  actor TEXT,
  stock_source TEXT,
  settings_json TEXT,
  summary_json TEXT,
  stock_meta_json TEXT
);

CREATE TABLE IF NOT EXISTS allocation_order_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  order_id INTEGER,
  platform TEXT,
  shop_id TEXT,
  shop_name TEXT,
  platform_order_no TEXT,
  order_time TEXT,
  status TEXT,
  ship_status TEXT,
  result TEXT NOT NULL,
  sequence INTEGER,
  skip_reason TEXT,
  shortages_json TEXT,
  lines_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_allocation_order_results_run ON allocation_order_results (run_id);
CREATE INDEX IF NOT EXISTS idx_allocation_order_results_result ON allocation_order_results (run_id, result);

CREATE TABLE IF NOT EXISTS allocation_reserved (
  run_id TEXT NOT NULL,
  sku_key TEXT NOT NULL,
  barcode TEXT,
  code TEXT,
  name TEXT,
  style TEXT,
  size TEXT,
  stock_qty INTEGER,
  safety_qty INTEGER,
  available_qty INTEGER,
  reserved_qty INTEGER,
  remaining_qty INTEGER,
  PRIMARY KEY (run_id, sku_key)
);
