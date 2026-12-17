CREATE TABLE users (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  api_token_hash text NOT NULL UNIQUE
);

CREATE TABLE jobs (
  id uuid PRIMARY KEY,
  owner_id uuid NOT NULL REFERENCES users (id),
  status text NOT NULL CHECK (status IN ('awaiting_upload', 'queued')),
  contract jsonb NOT NULL,
  sales_key text,
  bank_key text,
  created_at timestamptz NOT NULL DEFAULT now(),
  queued_at timestamptz
);

-- Demo users with fixed dev tokens (see README). Only the SHA-256 is stored.
INSERT INTO users (id, name, api_token_hash) VALUES
  ('00000000-0000-4000-8000-00000000a11c', 'alice', encode(sha256('alice-dev-token'::bytea), 'hex')),
  ('00000000-0000-4000-8000-0000000000b0', 'bob', encode(sha256('bob-dev-token'::bytea), 'hex'));
