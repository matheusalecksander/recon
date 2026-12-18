ALTER TABLE jobs DROP CONSTRAINT jobs_status_check;
ALTER TABLE jobs ADD CONSTRAINT jobs_status_check
  CHECK (status IN ('awaiting_upload', 'queued', 'splitting', 'processing', 'ingested', 'failed'));

-- Totals are data lines (header excluded), known only when the splitter finishes.
-- processed_* counts rows stored, invalid_* rows rejected; both only from rows actually inserted.
ALTER TABLE jobs
  ADD COLUMN total_sales integer,
  ADD COLUMN total_bank integer,
  ADD COLUMN processed_sales integer NOT NULL DEFAULT 0,
  ADD COLUMN invalid_sales integer NOT NULL DEFAULT 0,
  ADD COLUMN processed_bank integer NOT NULL DEFAULT 0,
  ADD COLUMN invalid_bank integer NOT NULL DEFAULT 0,
  ADD COLUMN failure_reason text,
  ADD COLUMN ingested_at timestamptz;

-- (job_id, line) is the natural key: line is the 1-based file line, header included.
-- Cents are bigint: an account balance can pass the 21 million that integer holds.
CREATE TABLE sales (
  job_id uuid NOT NULL REFERENCES jobs (id),
  line integer NOT NULL,
  sale_date date NOT NULL,
  nsu text NOT NULL,
  authorization_code text NOT NULL,
  brand text NOT NULL,
  modality text NOT NULL,
  gross_cents bigint NOT NULL,
  fee_cents bigint NOT NULL,
  net_cents bigint NOT NULL,
  installment integer NOT NULL,
  installments integer NOT NULL,
  expected_payment_date date NOT NULL,
  merchant_cnpj text NOT NULL,
  PRIMARY KEY (job_id, line)
);

CREATE TABLE bank_credits (
  job_id uuid NOT NULL REFERENCES jobs (id),
  line integer NOT NULL,
  date date NOT NULL,
  description text NOT NULL,
  nsu text NOT NULL,
  installment integer NOT NULL,
  amount_cents bigint NOT NULL,
  balance_cents bigint NOT NULL,
  PRIMARY KEY (job_id, line)
);

CREATE TABLE row_errors (
  job_id uuid NOT NULL REFERENCES jobs (id),
  file text NOT NULL CHECK (file IN ('sales', 'bank')),
  line integer NOT NULL,
  reason text NOT NULL,
  raw text NOT NULL,
  PRIMARY KEY (job_id, file, line)
);
