import { Suspense, type ReactNode } from 'react';
import { Spinner } from './ui/Spinner';

/** While the code of a page is on its way. */
export function PageSpinner({ children }: { children: ReactNode }) {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-[50vh] items-center justify-center text-ink-muted">
          <Spinner size={24} />
        </div>
      }
    >
      {children}
    </Suspense>
  );
}
