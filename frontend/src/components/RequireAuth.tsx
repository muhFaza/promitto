import type { ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useAuthStore } from '../stores/auth';
import { Spinner } from './ui/Spinner';

type Props = {
  children: ReactNode;
  requireSuperuser?: boolean;
};

export function RequireAuth({ children, requireSuperuser = false }: Props) {
  const status = useAuthStore((s) => s.status);
  const user = useAuthStore((s) => s.user);
  const location = useLocation();

  // SessionCheck around this one has already found out who it is.
  if (status === 'loading') {
    return (
      <div className="flex min-h-screen items-center justify-center text-ink-muted">
        <Spinner size={24} />
      </div>
    );
  }

  if (status === 'unauthorized' || !user) {
    return <Navigate to="/login" replace state={{ from: location.pathname + location.search }} />;
  }

  if (user.mustChangePassword && location.pathname !== '/app/settings') {
    return <Navigate to="/app/settings" replace />;
  }

  if (requireSuperuser && user.role !== 'superuser') {
    return <Navigate to="/app" replace />;
  }

  return <>{children}</>;
}
