-- Simple monthly payments (one-time Razorpay orders, no auto-pay) and AI credits per plan.

-- How many AI replies a plan includes each month (-1 = unlimited, 0 = AI not included),
-- and how many days one payment buys.
ALTER TABLE plan ADD COLUMN ai_credits INTEGER NOT NULL DEFAULT 0;
ALTER TABLE plan ADD COLUMN period_days INTEGER NOT NULL DEFAULT 30;

-- Extra AI replies per month the admin grants one client on top of the plan.
ALTER TABLE account ADD COLUMN ai_bonus_credits INTEGER NOT NULL DEFAULT 0;

ALTER TABLE payment ADD COLUMN rz_order_id TEXT;
ALTER TABLE payment ADD COLUMN plan_id TEXT;

-- One row per Checkout opened. Paying it moves paid_until forward by period_days, once.
CREATE TABLE IF NOT EXISTS billing_order (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  plan_id TEXT NOT NULL,
  amount_paise INTEGER NOT NULL,
  period_days INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'created' CHECK (status IN ('created', 'paid')),
  rz_payment_id TEXT,
  created_at INTEGER NOT NULL,
  paid_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_billing_order_account ON billing_order(account_id, created_at);

-- The AI provider the platform pays for and every client desk uses (set in the admin console).
CREATE TABLE IF NOT EXISTS ai_provider (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  provider_base_url TEXT NOT NULL DEFAULT 'https://api.x.ai/v1',
  model TEXT NOT NULL DEFAULT 'grok-4.7',
  api_key_ciphertext TEXT,
  api_key_nonce TEXT,
  api_key_last4 TEXT,
  max_completion_tokens INTEGER NOT NULL DEFAULT 400,
  updated_at INTEGER NOT NULL
);

-- AI replies used, per client and local day. One credit = one AI reply drafted.
CREATE TABLE IF NOT EXISTS ai_usage (
  account_id TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  replies INTEGER NOT NULL DEFAULT 0,
  platform_replies INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, day)
);
