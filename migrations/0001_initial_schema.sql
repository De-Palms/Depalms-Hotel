PRAGMA foreign_keys = ON;

-- All De Palms Hotel Booking System tables are prefixed with `dpb_`
-- so this schema can safely coexist with other apps in a shared D1 database.

-- 1. Staff Users & Sessions (Front Desk PWA Auth & RBAC)
CREATE TABLE IF NOT EXISTS dpb_staff_users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'front_desk')),
  password_hash TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS dpb_staff_sessions (
  id TEXT PRIMARY KEY,
  staff_user_id TEXT NOT NULL REFERENCES dpb_staff_users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_dpb_staff_sessions_token_hash ON dpb_staff_sessions(token_hash);
CREATE INDEX IF NOT EXISTS idx_dpb_staff_sessions_expires_at ON dpb_staff_sessions(expires_at);

-- 2. Room Categories & Normal/Discount Pricing (with optional shared-pool parent)
CREATE TABLE IF NOT EXISTS dpb_room_categories (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  bed_details TEXT NOT NULL DEFAULT '',
  breakfast_included INTEGER NOT NULL DEFAULT 1 CHECK (breakfast_included IN (0, 1)),
  total_inventory INTEGER NOT NULL DEFAULT 0 CHECK (total_inventory >= 0),
  parent_category_id TEXT REFERENCES dpb_room_categories(id) ON DELETE SET NULL,
  allocation_cap INTEGER CHECK (allocation_cap IS NULL OR allocation_cap >= 0),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  sort_order INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_dpb_room_categories_parent ON dpb_room_categories(parent_category_id);

CREATE TABLE IF NOT EXISTS dpb_room_prices (
  id TEXT PRIMARY KEY,
  room_category_id TEXT NOT NULL REFERENCES dpb_room_categories(id) ON DELETE CASCADE,
  normal_rate INTEGER NOT NULL CHECK (normal_rate > 0),
  discount_rate INTEGER CHECK (discount_rate IS NULL OR discount_rate > 0),
  active_rate_type TEXT NOT NULL DEFAULT 'normal' CHECK (active_rate_type IN ('normal', 'discount')),
  currency TEXT NOT NULL DEFAULT 'NGN',
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  effective_from TEXT NOT NULL DEFAULT (datetime('now')),
  updated_by TEXT REFERENCES dpb_staff_users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_dpb_room_prices_category_active ON dpb_room_prices(room_category_id, is_active);

-- 3. Guest Chat Sessions & Messages
CREATE TABLE IF NOT EXISTS dpb_chat_sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'abandoned', 'expired')),
  booking_stage TEXT NOT NULL DEFAULT 'browsing',
  draft_json TEXT NOT NULL DEFAULT '{}',
  reservation_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_activity_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_dpb_chat_sessions_token_hash ON dpb_chat_sessions(token_hash);
CREATE INDEX IF NOT EXISTS idx_dpb_chat_sessions_status_expires ON dpb_chat_sessions(status, expires_at);

CREATE TABLE IF NOT EXISTS dpb_chat_messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES dpb_chat_sessions(id) ON DELETE CASCADE,
  sender TEXT NOT NULL CHECK (sender IN ('guest', 'assistant', 'system')),
  content TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_dpb_chat_messages_session_created ON dpb_chat_messages(session_id, created_at);

-- 4. Reservations & Room Allocations (Online + Front Desk Manual)
CREATE TABLE IF NOT EXISTS dpb_reservations (
  id TEXT PRIMARY KEY,
  booking_reference TEXT NOT NULL UNIQUE,
  session_id TEXT REFERENCES dpb_chat_sessions(id) ON DELETE SET NULL,
  source TEXT NOT NULL DEFAULT 'online' CHECK (source IN ('online', 'front_desk')),
  assigned_room_number TEXT,
  guest_name TEXT NOT NULL,
  guest_email TEXT NOT NULL,
  guest_phone TEXT NOT NULL,
  special_requests TEXT NOT NULL DEFAULT '',
  check_in_date TEXT NOT NULL,
  check_out_date TEXT NOT NULL,
  nights INTEGER NOT NULL CHECK (nights > 0),
  num_guests INTEGER NOT NULL DEFAULT 1 CHECK (num_guests > 0),
  total_rooms INTEGER NOT NULL DEFAULT 1 CHECK (total_rooms > 0),
  currency TEXT NOT NULL DEFAULT 'NGN',
  total_amount INTEGER NOT NULL CHECK (total_amount >= 0),
  status TEXT NOT NULL DEFAULT 'pending_payment' CHECK (
    status IN ('pending_payment', 'confirmed', 'cancelled', 'expired', 'modified', 'manual_review')
  ),
  payment_status TEXT NOT NULL DEFAULT 'not_started' CHECK (
    payment_status IN ('not_started', 'pending', 'processing', 'successful', 'failed', 'refunded', 'manual_review')
  ),
  hold_expires_at TEXT,
  created_by_staff_id TEXT REFERENCES dpb_staff_users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_dpb_reservations_reference ON dpb_reservations(booking_reference);
CREATE INDEX IF NOT EXISTS idx_dpb_reservations_status_dates ON dpb_reservations(status, check_in_date, check_out_date);
CREATE INDEX IF NOT EXISTS idx_dpb_reservations_session ON dpb_reservations(session_id);
CREATE INDEX IF NOT EXISTS idx_dpb_reservations_hold_expires ON dpb_reservations(status, hold_expires_at);

CREATE TABLE IF NOT EXISTS dpb_reservation_rooms (
  id TEXT PRIMARY KEY,
  reservation_id TEXT NOT NULL REFERENCES dpb_reservations(id) ON DELETE CASCADE,
  room_category_id TEXT NOT NULL REFERENCES dpb_room_categories(id),
  room_name_snapshot TEXT NOT NULL,
  rate_type_snapshot TEXT NOT NULL DEFAULT 'normal' CHECK (rate_type_snapshot IN ('normal', 'discount')),
  nightly_rate_snapshot INTEGER NOT NULL CHECK (nightly_rate_snapshot > 0),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  nights INTEGER NOT NULL CHECK (nights > 0),
  subtotal INTEGER NOT NULL CHECK (subtotal >= 0)
);

CREATE INDEX IF NOT EXISTS idx_dpb_reservation_rooms_res_id ON dpb_reservation_rooms(reservation_id);
CREATE INDEX IF NOT EXISTS idx_dpb_reservation_rooms_cat_id ON dpb_reservation_rooms(room_category_id);

-- 5. GlobalPay Payments
CREATE TABLE IF NOT EXISTS dpb_payments (
  id TEXT PRIMARY KEY,
  reservation_id TEXT NOT NULL REFERENCES dpb_reservations(id) ON DELETE CASCADE,
  merchant_txn_ref TEXT NOT NULL UNIQUE,
  globalpay_txn_ref TEXT UNIQUE,
  checkout_url TEXT,
  expected_amount INTEGER NOT NULL CHECK (expected_amount > 0),
  amount_paid REAL,
  currency TEXT NOT NULL DEFAULT 'NGN',
  charge_bearer TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (
    status IN ('pending', 'processing', 'successful', 'failed', 'refunded', 'manual_review')
  ),
  payment_channel TEXT,
  raw_verify_json TEXT,
  verified_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_dpb_payments_reservation ON dpb_payments(reservation_id);
CREATE INDEX IF NOT EXISTS idx_dpb_payments_merchant_ref ON dpb_payments(merchant_txn_ref);
CREATE INDEX IF NOT EXISTS idx_dpb_payments_globalpay_ref ON dpb_payments(globalpay_txn_ref);
CREATE INDEX IF NOT EXISTS idx_dpb_payments_status ON dpb_payments(status);

-- 6. Automated Email Logs (Resend)
CREATE TABLE IF NOT EXISTS dpb_email_logs (
  id TEXT PRIMARY KEY,
  reservation_id TEXT NOT NULL REFERENCES dpb_reservations(id) ON DELETE CASCADE,
  template_key TEXT NOT NULL,
  recipient_email TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  resend_id TEXT,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  sent_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_dpb_email_logs_reservation ON dpb_email_logs(reservation_id);

-- 7. Front Desk Notification Logs & Push Subscriptions
CREATE TABLE IF NOT EXISTS dpb_notification_logs (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  reservation_id TEXT REFERENCES dpb_reservations(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  is_read INTEGER NOT NULL DEFAULT 0 CHECK (is_read IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_dpb_notification_logs_created ON dpb_notification_logs(created_at DESC);

CREATE TABLE IF NOT EXISTS dpb_push_subscriptions (
  id TEXT PRIMARY KEY,
  staff_user_id TEXT NOT NULL REFERENCES dpb_staff_users(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 8. Audit Logs
CREATE TABLE IF NOT EXISTS dpb_audit_logs (
  id TEXT PRIMARY KEY,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('staff', 'system', 'webhook')),
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  reason TEXT,
  before_json TEXT,
  after_json TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_dpb_audit_logs_entity ON dpb_audit_logs(entity_type, entity_id);
CREATE INDEX IF NOT EXISTS idx_dpb_audit_logs_created ON dpb_audit_logs(created_at DESC);
