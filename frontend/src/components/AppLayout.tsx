import { Outlet, useLocation } from 'react-router-dom';
import { useCatchUp } from '../hooks/useCatchUp';
import { useOfflineForAWhile } from '../hooks/useOnline';
import { ErrorBoundary } from './ErrorBoundary';
import { AppHeader } from './ui/AppHeader';
import { BottomNav } from './ui/AppNav';

// AppHeader owns the WhatsApp event stream, so it has to outlive navigation.
// Rendered inside each page it was unmounted and remounted on every route
// change, tearing down and reopening the stream each time — a fresh long-lived
// handler on the backend per navigation, on a 384MB container. As a layout route
// it mounts once and the <Outlet/> swaps underneath it.
//
// The error boundary lives here rather than around one route element so the
// navigation stays put while a page fails.
export function AppLayout() {
  const location = useLocation();
  useCatchUp();
  return (
    <div className="flex min-h-screen flex-col supports-[height:100dvh]:min-h-dvh">
      <AppHeader />
      <OfflineNotice />
      <div className="flex-1">
        <ErrorBoundary resetKey={location.key}>
          <Outlet />
        </ErrorBoundary>
      </div>
      <BottomNav />
    </div>
  );
}

function OfflineNotice() {
  const offline = useOfflineForAWhile();
  return (
    <div role="status" className="sticky top-0 z-20">
      {offline && (
        <p className="border-b border-rule bg-amber-soft-bg px-4 py-2 text-center text-[13px] text-ink">
          You're offline. You can't schedule or change anything now. This does not stop messages you
          already scheduled.
        </p>
      )}
    </div>
  );
}
