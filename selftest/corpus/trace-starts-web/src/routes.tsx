import { Route, Routes } from 'react-router-dom';
import { LazyDetailsPanel } from './lazy-panels';
import { StartPanel } from './StartPanel';

export function AppRoutes() {
  return (
    <Routes>
      <Route path="/start" element={<StartPanel />} />
      <Route path="/details" element={<LazyDetailsPanel />} />
    </Routes>
  );
}
