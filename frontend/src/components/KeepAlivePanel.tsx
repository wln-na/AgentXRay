import { type ReactNode, useEffect, useState } from 'react';

/** Mount on first visit, then hide without discarding filters, forms or pending work. */
export function KeepAlivePanel({ active, children }: { active: boolean; children: ReactNode }) {
  const [visited, setVisited] = useState(active);
  useEffect(() => {
    if (active) setVisited(true);
  }, [active]);
  if (!active && !visited) return null;
  return <div hidden={!active}>{children}</div>;
}
