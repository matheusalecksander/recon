import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { api, type Job } from '../../lib/api.ts';
import { formatBRL, formatDateTime, formatInt } from '../../lib/format.ts';
import { jobLabel, jobState, missCount } from '../../lib/job-view.ts';
import { Header } from '../../shell/Header.tsx';

export function JobsPage() {
  const [jobs, setJobs] = useState<Job[] | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    api<{ items: Job[] }>('/jobs?limit=100').then(
      (r) => setJobs(r.items),
      () => setError(true),
    );
  }, []);
  return (
    <>
      <Header title="Todas as conciliações" />
      <section className="card table-card">
        {error ? (
          <p className="empty-note">
            Não foi possível carregar as conciliações.
          </p>
        ) : !jobs ? null : jobs.length === 0 ? (
          <p className="empty-note">
            Nenhuma conciliação ainda.{' '}
            <Link to="/nova" className="link">
              Nova conciliação
            </Link>
          </p>
        ) : (
          <div className="table-scroll">
            <table className="grid-table">
              <thead>
                <tr>
                  <th>Conciliação</th>
                  <th>Criada em</th>
                  <th>Situação</th>
                  <th className="num">Não bateram</th>
                  <th className="num">A receber</th>
                </tr>
              </thead>
              <tbody>
                {jobs.map((job) => {
                  const state = jobState(job);
                  const done = job.status === 'reconciled' && job.summary;
                  return (
                    <tr key={job.id}>
                      <td>
                        <Link to={`/jobs/${job.id}`} className="row-link">
                          {jobLabel(job)}
                        </Link>
                      </td>
                      <td className="muted">{formatDateTime(job.createdAt)}</td>
                      <td>
                        <span className="type-cell">
                          <i
                            className={`dot ${state.tone === 'muted' ? '' : state.tone}`}
                          />
                          {state.text}
                        </span>
                      </td>
                      <td className="num">
                        {done ? formatInt(missCount(job)) : '-'}
                      </td>
                      <td className="num">
                        {done && job.summary
                          ? formatBRL(job.summary.pending.cents)
                          : '-'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}
