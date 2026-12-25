import { BookOpen } from 'lucide-react';
import { lazy, Suspense } from 'react';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';

const FrameworksView = lazy(() =>
  import('@/views/frameworks/FrameworksView').then((module) => ({ default: module.FrameworksView }))
);

export function FrameworkReferenceDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[90dvh] w-[calc(100vw-2rem)] max-w-6xl flex-col gap-4 overflow-hidden p-4 sm:p-6">
        <DialogHeader className="shrink-0 border-b border-border pb-3">
          <DialogTitle className="flex items-center gap-2 text-lg">
            <BookOpen className="h-5 w-5 text-primary" />
            平台参考
          </DialogTitle>
        </DialogHeader>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <Suspense fallback={<p className="p-4 text-sm text-muted-foreground">正在加载平台参考…</p>}>
            <FrameworksView />
          </Suspense>
        </div>
      </DialogContent>
    </Dialog>
  );
}
