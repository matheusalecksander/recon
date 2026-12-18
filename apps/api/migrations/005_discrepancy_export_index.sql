-- The CSV export pages through one job's discrepancies by id without a type filter;
-- (job_id, type, id) cannot serve that order.
CREATE INDEX discrepancies_job_id_idx ON discrepancies (job_id, id);
