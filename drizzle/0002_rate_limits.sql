-- Migration: Shared PostgreSQL-backed rate limiting buckets across serverless instances

CREATE TABLE IF NOT EXISTS rate_limit_buckets (
  key TEXT PRIMARY KEY,
  hits INTEGER NOT NULL DEFAULT 0,
  timestamps JSONB NOT NULL DEFAULT '[]'::jsonb,
  window_start TIMESTAMP NOT NULL,
  last_hit_at TIMESTAMP NOT NULL,
  expires_at TIMESTAMP NOT NULL,
  CONSTRAINT chk_rate_limit_buckets_hits_non_negative CHECK (hits >= 0)
);

CREATE INDEX IF NOT EXISTS idx_rate_limit_buckets_expires_at
  ON rate_limit_buckets (expires_at);
