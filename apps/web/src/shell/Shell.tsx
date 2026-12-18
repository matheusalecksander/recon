import { ChevronsUpDown, GitCompareArrows, List, Plus } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { NavLink, Outlet, useLocation } from 'react-router';
import { api, getUser, type Job, switchUser, USERS } from '../lib/api.ts';
import { jobLabel, jobState } from '../lib/job-view.ts';

// Passed to the pages through the outlet: `refreshJobs` reloads the sidebar list.
export interface ShellContext {
  refreshJobs: () => void;
}

export function Shell() {
  const { pathname } = useLocation();
  const [jobs, setJobs] = useState<Job[]>([]);
  const [tick, setTick] = useState(0);

  // Refetched on navigation so a job created on /nova shows up in the list.
  // biome-ignore lint/correctness/useExhaustiveDependencies: pathname and tick are the refetch triggers
  useEffect(() => {
    api<{ items: Job[] }>('/jobs?limit=100').then(
      (r) => setJobs(r.items),
      () => setJobs([]),
    );
  }, [pathname, tick]);
  const refreshJobs = useCallback(() => setTick((n) => n + 1), []);

  return (
    <div className="shell">
      <Sidebar jobs={jobs} />
      <main className="main">
        <Outlet context={{ refreshJobs } satisfies ShellContext} />
      </main>
    </div>
  );
}

const navClass = ({ isActive }: { isActive: boolean }) =>
  `nav-item${isActive ? ' active' : ''}`;

function Sidebar({ jobs }: { jobs: Job[] }) {
  return (
    <aside className="sidebar">
      <div className="brand">
        <div className="brand-mark">
          <GitCompareArrows size={18} />
        </div>
        <div>
          <div className="brand-name">recon</div>
          <div className="brand-sub">conciliação de cartões</div>
        </div>
      </div>
      <div className="divider" />
      <nav className="nav">
        <NavLink to="/nova" className={navClass}>
          <Plus size={16} />
          <span className="grow">Nova conciliação</span>
        </NavLink>
        <NavLink to="/jobs" end className={navClass}>
          <List size={16} />
          <span className="grow">Todas as conciliações</span>
          <span className="badge">{jobs.length}</span>
        </NavLink>
      </nav>
      <div className="divider" />
      <div className="recent">
        <div className="recent-title">Recentes</div>
        {jobs.slice(0, 8).map((job) => {
          const state = jobState(job);
          return (
            <NavLink
              key={job.id}
              to={`/jobs/${job.id}`}
              className={({ isActive }) =>
                `job-item${isActive ? ' active' : ''}`
              }
            >
              <span
                className={`dot ${state.tone === 'muted' ? '' : state.tone}`}
              />
              <span>
                <span className="job-label">{jobLabel(job)}</span>
                <span className="job-state">{state.text}</span>
              </span>
            </NavLink>
          );
        })}
      </div>
      <Account />
    </aside>
  );
}

function Account() {
  const [open, setOpen] = useState(false);
  const user = getUser();
  return (
    <div className="account">
      {open && (
        <div className="account-menu">
          {USERS.map((u) => (
            <button
              key={u.id}
              type="button"
              className={u.id === user.id ? 'active' : ''}
              onClick={() =>
                u.id === user.id ? setOpen(false) : switchUser(u.id)
              }
            >
              <span className="avatar">{u.initials}</span>
              {u.store}
            </button>
          ))}
        </div>
      )}
      <button
        type="button"
        className="account-card"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <span className="avatar">{user.initials}</span>
        <span className="account-text">
          <span className="account-store">{user.store}</span>
          <span className="account-cnpj">{user.cnpj}</span>
        </span>
        <ChevronsUpDown size={14} />
      </button>
    </div>
  );
}
