-- 平台訂單（蝦皮／酷澎／之後其他通路）。唯一鍵：platform + platform_order_no
-- 預設不存買家姓名、電話、地址、Email。之後若申請個資權限，需另做加密欄與 90 天刪除。

CREATE TABLE IF NOT EXISTS platform_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  platform TEXT NOT NULL,
  shop_id TEXT NOT NULL DEFAULT '',
  shop_name TEXT,
  platform_order_no TEXT NOT NULL,
  source TEXT,
  source_order_no TEXT,
  order_time TEXT,
  import_time TEXT,
  pay_time TEXT,
  ship_by TEXT,
  status TEXT,
  pay_type TEXT,
  freight REAL,
  tracking_no TEXT,
  ship_status TEXT,
  amount REAL,
  discount REAL,
  currency TEXT DEFAULT 'TWD',
  buyer_note TEXT,
  unmatched_count INTEGER NOT NULL DEFAULT 0,
  item_count INTEGER NOT NULL DEFAULT 0,
  synced_at TEXT NOT NULL,
  extra_json TEXT,
  UNIQUE (platform, platform_order_no)
);

CREATE INDEX IF NOT EXISTS idx_platform_orders_platform ON platform_orders (platform);
CREATE INDEX IF NOT EXISTS idx_platform_orders_shop ON platform_orders (shop_id);
CREATE INDEX IF NOT EXISTS idx_platform_orders_status ON platform_orders (status);
CREATE INDEX IF NOT EXISTS idx_platform_orders_order_time ON platform_orders (order_time);
CREATE INDEX IF NOT EXISTS idx_platform_orders_unmatched ON platform_orders (unmatched_count);

CREATE TABLE IF NOT EXISTS platform_order_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL,
  platform TEXT NOT NULL,
  platform_order_no TEXT NOT NULL,
  line_no INTEGER,
  source_line_no TEXT,
  product_code TEXT,
  barcode TEXT,
  name TEXT,
  style TEXT,
  size TEXT,
  qty INTEGER,
  price REAL,
  platform_item_id TEXT,
  platform_model_id TEXT,
  matched_code TEXT,
  matched_barcode TEXT,
  matched_style TEXT,
  matched_size TEXT,
  match_via TEXT,
  match_status TEXT,
  match_reason TEXT,
  FOREIGN KEY (order_id) REFERENCES platform_orders(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_platform_order_items_order ON platform_order_items (order_id);
CREATE INDEX IF NOT EXISTS idx_platform_order_items_match ON platform_order_items (match_status);
CREATE INDEX IF NOT EXISTS idx_platform_order_items_platform_no ON platform_order_items (platform, platform_order_no);

CREATE TABLE IF NOT EXISTS platform_order_sync_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  platform TEXT,
  source TEXT,
  started_at TEXT,
  finished_at TEXT,
  order_count INTEGER,
  upserted INTEGER,
  failed INTEGER,
  unmatched_items INTEGER,
  error TEXT,
  actor TEXT
);

CREATE INDEX IF NOT EXISTS idx_platform_order_sync_log_finished ON platform_order_sync_log (finished_at);
