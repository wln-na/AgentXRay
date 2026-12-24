import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';

type PageIntroProps = {
  Icon: LucideIcon;
  eyebrow: string;
  title: string;
  description: ReactNode;
  meta?: ReactNode;
};

export function PageIntro({ Icon, eyebrow, title, description, meta }: PageIntroProps) {
  return (
    <header className="app-page-header work-page-header flex min-w-0 flex-wrap items-start justify-between gap-4">
      <div className="work-page-title min-w-0">
        <span className="work-page-icon">
          <Icon className="h-5 w-5" />
        </span>
        <div className="min-w-0 space-y-1.5">
          <span className="work-page-eyebrow">{eyebrow}</span>
          <h2 className="truncate text-xl font-semibold tracking-tight" title={title}>
            {title}
          </h2>
          <p className="max-w-3xl text-sm leading-6 text-muted-foreground">{description}</p>
        </div>
      </div>
      {meta ? <div className="min-w-0 max-w-full text-xs text-muted-foreground">{meta}</div> : null}
    </header>
  );
}
