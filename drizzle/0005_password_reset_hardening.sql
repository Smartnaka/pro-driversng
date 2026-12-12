ALTER TABLE password_reset_tokens
  ADD COLUMN IF NOT EXISTS attempt_count INTEGER NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'chk_password_reset_tokens_attempt_count_non_negative'
  ) THEN
    ALTER TABLE password_reset_tokens
      ADD CONSTRAINT chk_password_reset_tokens_attempt_count_non_negative
      CHECK (attempt_count >= 0);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_user_created
  ON password_reset_tokens (user_id, created_at);

CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_user_hash
  ON password_reset_tokens (user_id, token_hash);

CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_expires_at
  ON password_reset_tokens (expires_at);
