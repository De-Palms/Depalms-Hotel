-- Staff password reset tokens (single-use, SHA-256 hashed, 15-minute expiry)
CREATE TABLE IF NOT EXISTS dpb_staff_password_resets (
  id TEXT PRIMARY KEY,
  staff_user_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (staff_user_id) REFERENCES dpb_staff_users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_dpb_staff_pw_resets_user
  ON dpb_staff_password_resets(staff_user_id, expires_at);
