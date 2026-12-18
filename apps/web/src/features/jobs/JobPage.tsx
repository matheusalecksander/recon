import { useCallback, useEffect, useState } from 'react';
import { Link, useOutletContext, useParams } from 'react-router';
import { ApiError, api, type Job } from '../../lib/api.ts';
import { jobGroup, jobLabel, jobState } from '../../lib/job-view.ts';
import { Header } from '../../shell/Header.tsx';
import type { ShellContext } from '../../shell/Shell.tsx';
import { LiveProgress } from '../progress/LiveProgress.tsx';
import { ResultPage } from '../result/ResultPage.tsx';

export function JobPage() {
  const { id } = useParams();
  const [job, setJob] = useState<Job | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { refreshJobs } = useOutletContext<ShellContext>();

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

  // The live view calls this once the job ends: reload it (now the result or the failure) and the sidebar.
  const finished = useCallback(() => {
    api<Job>(`/jobs/${id}`).then(setJob, () =>
      setError('Não foi possível carregar a conciliação.'),
    );
    refreshJobs();
  }, [id, refreshJobs]);

  if (error) return <p className="muted">{error}</p>;
  if (!job) return null;
  const group = jobGroup(job);
  if (group === 'running')
    return <LiveProgress key={job.id} initial={job} onFinished={finished} />;
  if (group === 'reconciled' && job.summary)
    return <ResultPage key={job.id} job={job} summary={job.summary} />;
  const label = jobLabel(job);
  return (
    <>
      <Header title={label} crumb={label} pill={jobState(job)} />
      {group === 'failed' ? (
        <div className="card fail">
          <h2 className="card-title">A conciliação falhou</h2>
          {job.failureReason && <p>Motivo: {job.failureReason}</p>}
          <p>
            Confira se os dois arquivos têm as colunas esperadas e comece uma
            nova conciliação.
          </p>
          <Link to="/nova" className="btn">
            Nova conciliação
          </Link>
        </div>
      ) : (
        <div className="card muted">
          Esta conciliação ainda espera os arquivos.
        </div>
      )}
    </>
  );
}
