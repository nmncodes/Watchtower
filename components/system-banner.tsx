'use client';

import { useEffect, useState } from 'react';
import { TriangleAlert } from 'lucide-react';

/** Speaks up when Watchtower itself is not doing its job. Silent otherwise. */
export function SystemBanner() {
  const [problems, setProblems] = useState<string[]>([]);

  useEffect(() => {
    let live = true;
    const look = () => {
      if (document.hidden) return;
      fetch('/api/system')
        .then((r) => (r.ok ? r.json() : null))
        .then((health) => live && health && setProblems(health.problems))
        .catch(() => undefined);
    };
    look();
    const timer = setInterval(look, 60_000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, []);

  if (!problems.length) return null;
  return (
    <div role="alert" className="flex items-start gap-3 border-b border-border bg-muted px-4 py-3 text-sm sm:px-8">
      <TriangleAlert className="mt-0.5 size-4 shrink-0" style={{ color: 'var(--signal-down)' }} aria-hidden="true" />
      <div>{problems.map((p) => <p key={p}>{p}</p>)}</div>
    </div>
  );
}
