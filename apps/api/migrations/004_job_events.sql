-- Real-time progress (see ADR 8): every change to a job's status or progress counters is
-- announced on the `job_events` channel. NOTIFY is delivered on COMMIT, so listeners only
-- ever see committed state. The payload stays tiny (no `summary`); the limit is 8000 bytes.
CREATE FUNCTION notify_job_event() RETURNS trigger AS $$
BEGIN
  PERFORM pg_notify('job_events', json_build_object(
    'id', NEW.id,
    'ownerId', NEW.owner_id,
    'status', NEW.status,
    'totals', json_build_object('sales', NEW.total_sales, 'bank', NEW.total_bank),
    'processed', json_build_object(
      'sales', NEW.processed_sales,
      'bank', NEW.processed_bank,
      'invalid', json_build_object('sales', NEW.invalid_sales, 'bank', NEW.invalid_bank)),
    'failureReason', NEW.failure_reason
  )::text);
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER jobs_notify_event
  AFTER UPDATE ON jobs
  FOR EACH ROW
  WHEN ((OLD.status, OLD.total_sales, OLD.total_bank, OLD.processed_sales, OLD.invalid_sales,
         OLD.processed_bank, OLD.invalid_bank, OLD.failure_reason)
        IS DISTINCT FROM
        (NEW.status, NEW.total_sales, NEW.total_bank, NEW.processed_sales, NEW.invalid_sales,
         NEW.processed_bank, NEW.invalid_bank, NEW.failure_reason))
  EXECUTE FUNCTION notify_job_event();
