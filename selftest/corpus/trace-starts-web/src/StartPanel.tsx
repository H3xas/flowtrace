import { Suspense } from 'react';
import { LazyDetailsPanel } from './lazy-panels';

export function StartPanel() {
  return (
    <Suspense fallback={null}>
      <LazyDetailsPanel />
    </Suspense>
  );
}
