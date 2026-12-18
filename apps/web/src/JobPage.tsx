import { useEffect, useState } from 'react';
import { useParams } from 'react-router';
import { ApiError, api, type Job } from './api.ts';
import { Header } from './Header.tsx';
import { jobGroup, jobLabel, jobState } from './job-view.ts';

const BODY = {
  waiting: 'Esta conciliação ainda espera os arquivos.',
  running: 'Andamento ao vivo (em breve).',
  reconciled: 'Resultado da conciliação (em breve).',
  failed: 'Esta conciliação falhou.',
};

export function JobPage() {
  const { id } = useParams();
  const [job, setJob] = useState<Job | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setJob(null);
    setError(null);
    api<Job>(`/jobs/${id}`).then(setJob, (e) =>
      setError(
        e instanceof ApiError && e.status === 404
          ? 'Conciliação não encontrada.'
          : 'Não foi possível carregar a conciliação.',
      ),
    );
  }, [id]);

  if (error) return <p className="muted">{error}</p>;
  if (!job) return null;
  const label = jobLabel(job);
  return (
    <>
      <Header title={label} crumb={label} pill={jobState(job)} />
      <div className="card muted">
        {BODY[jobGroup(job)]}
        {job.failureReason && ` Motivo: ${job.failureReason}`}
      </div>
    </>
  );
}
