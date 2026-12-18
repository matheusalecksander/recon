ALTER TABLE jobs DROP CONSTRAINT jobs_status_check;
ALTER TABLE jobs ADD CONSTRAINT jobs_status_check
  CHECK (status IN ('awaiting_upload', 'queued', 'splitting', 'processing', 'ingested', 'matching', 'reconciled', 'failed'));

-- summary: counts and cents per discrepancy type, plus the pending total (see ADR 7).
ALTER TABLE jobs
  ADD COLUMN summary jsonb,
  ADD COLUMN reconciled_at timestamptz;

-- Matching joins on (nsu, installment); `line` in the bank index serves "first credit wins".
CREATE INDEX sales_key_idx ON sales (job_id, nsu, installment);
CREATE INDEX bank_credits_key_idx ON bank_credits (job_id, nsu, installment, line);

-- id orders the pages of the API; the unique index makes a repeated run unable to duplicate rows.
CREATE TABLE discrepancies (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  job_id uuid NOT NULL REFERENCES jobs (id),
  type text NOT NULL CHECK (type IN
    ('missing_credit', 'amount_mismatch', 'fee_above_contract', 'duplicate_credit', 'unexpected_credit')),
  nsu text NOT NULL,
  installment integer NOT NULL,
  sales_line integer,
  bank_line integer,
  expected_cents bigint,
  actual_cents bigint
);
CREATE UNIQUE INDEX discrepancies_natural_key
  ON discrepancies (job_id, type, COALESCE(sales_line, 0), COALESCE(bank_line, 0));
CREATE INDEX discrepancies_page_idx ON discrepancies (job_id, type, id);
