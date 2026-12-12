CREATE TABLE IF NOT EXISTS admin_bootstrap_tokens (
  id SERIAL PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  approved_email TEXT,
  source TEXT NOT NULL DEFAULT 'ENV_BOOTSTRAP',
  created_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  used_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  used_at TIMESTAMP,
  revoked_at TIMESTAMP,
  expires_at TIMESTAMP NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_admin_bootstrap_tokens_used_at
  ON admin_bootstrap_tokens (used_at);

CREATE INDEX IF NOT EXISTS idx_admin_bootstrap_tokens_approved_email
  ON admin_bootstrap_tokens (approved_email);

CREATE TABLE IF NOT EXISTS admin_audit_logs (
  id SERIAL PRIMARY KEY,
  event_type TEXT NOT NULL,
  outcome TEXT NOT NULL,
  actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  actor_email TEXT,
  target_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  target_email TEXT,
  token_fingerprint TEXT,
  reason TEXT NOT NULL,
  ip_address TEXT,
  user_agent TEXT,
  metadata JSONB,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_event_created
  ON admin_audit_logs (event_type, created_at);

CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_actor
  ON admin_audit_logs (actor_user_id, created_at);
