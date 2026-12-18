import { Navigate, Route, Routes } from 'react-router';
import { JobPage } from './features/jobs/JobPage.tsx';
import { JobsPage } from './features/jobs/JobsPage.tsx';
import { NewJobPage } from './features/new-job/NewJobPage.tsx';
import { Shell } from './shell/Shell.tsx';

export function App() {
  return (
    <Routes>
      <Route element={<Shell />}>
        <Route path="/" element={<Navigate to="/nova" replace />} />
        <Route path="/nova" element={<NewJobPage />} />
        <Route path="/jobs" element={<JobsPage />} />
        <Route path="/jobs/:id" element={<JobPage />} />
        <Route
          path="*"
          element={<p className="muted">Página não encontrada.</p>}
        />
      </Route>
    </Routes>
  );
}
