-- FactoryGuard AI (TCS Inventory) — Dedicated PostgreSQL Schema
-- Target DB: factoryguard_tcs_db (completely isolated from existing databases)

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS factories (
  factory_code VARCHAR(32) PRIMARY KEY,
  name VARCHAR(160) NOT NULL,
  location VARCHAR(160) NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  role VARCHAR(24) NOT NULL CHECK (role IN ('manager', 'supervisor', 'worker')),
  factory_code VARCHAR(32) NOT NULL REFERENCES factories(factory_code),
  employee_id VARCHAR(64) UNIQUE,
  email VARCHAR(255) UNIQUE,
  full_name VARCHAR(160) NOT NULL,
  sector VARCHAR(120),
  skills JSONB NOT NULL DEFAULT '[]'::jsonb,
  shift VARCHAR(32) DEFAULT 'Day',
  availability VARCHAR(32) DEFAULT 'Available',
  password_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_login_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS user_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS customers (
  customer_id VARCHAR(32) PRIMARY KEY,
  company_name VARCHAR(160) NOT NULL,
  tier VARCHAR(32) NOT NULL,
  region VARCHAR(80) NOT NULL,
  contract_value_usd NUMERIC(14,2) NOT NULL DEFAULT 0,
  sla_priority VARCHAR(24) NOT NULL,
  historical_on_time_pct NUMERIC(5,2) NOT NULL DEFAULT 95.0,
  factory_code VARCHAR(32) NOT NULL REFERENCES factories(factory_code)
);

CREATE TABLE IF NOT EXISTS operational_state (
  factory_code VARCHAR(32) PRIMARY KEY REFERENCES factories(factory_code),
  state_json JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id SERIAL PRIMARY KEY,
  factory_code VARCHAR(32),
  actor_id INTEGER,
  actor_role VARCHAR(24),
  actor_label VARCHAR(120),
  event_type VARCHAR(80) NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
