import { Navigate, Route, Routes } from 'react-router';
import { Header } from './Header.tsx';
import { JobPage } from './JobPage.tsx';
import { NewJobPage } from './NewJobPage.tsx';
import { Shell } from './Shell.tsx';

export function App() {
  return (
    <Routes>
      <Route element={<Shell />}>
        <Route path="/" element={<Navigate to="/nova" replace />} />
        <Route path="/nova" element={<NewJobPage />} />
        <Route
          path="/jobs"
          element={<Header title="Todas as conciliações" />}
        />
        <Route path="/jobs/:id" element={<JobPage />} />
        <Route
          path="*"
          element={<p className="muted">Página não encontrada.</p>}
        />
      </Route>
    </Routes>
  );
}
