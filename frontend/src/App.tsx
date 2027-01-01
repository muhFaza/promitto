import { lazy, useState } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { AppLayout } from './components/AppLayout';
import { PageSpinner } from './components/PageSpinner';
import { RequireAuth } from './components/RequireAuth';
import { SessionCheck } from './components/SessionCheck';
import { ToastContainer } from './components/ui/ToastContainer';
import { loadPage } from './lib/load-page';
import { Admin } from './pages/Admin';
import { Contacts } from './pages/Contacts';
import { Dashboard } from './pages/Dashboard';
import { Invite } from './pages/Invite';
import { Login } from './pages/Login';
import { Privacy } from './pages/Privacy';
import { Schedule } from './pages/Schedule';
import { Settings } from './pages/Settings';

// The sole import site of `qrcode` (~10 kB gzipped), which otherwise parsed on
// first paint for everyone, /login included. Deliberately the only split route:
// splitting the other six measured at 3.5 kB gzip, not worth six more chunks to
// wait on mid-navigation.
const loadWhatsApp = () =>
  lazy(() =>
    loadPage(() => import('./pages/WhatsApp')).then(
      (m) => ({ default: m.WhatsApp }),
      (err: unknown) => {
        // React would remember the failure for good. The next visit tries again.
        whatsApp = loadWhatsApp();
        throw err;
      },
    ),
  );
let whatsApp = loadWhatsApp();

function WhatsApp() {
  const [Page] = useState(() => whatsApp);
  return (
    <PageSpinner>
      <Page />
    </PageSpinner>
  );
}

export function App() {
  return (
    <>
      <Routes>
        <Route path="/" element={<Navigate to="/app" replace />} />
        <Route path="/login" element={<Login />} />
        <Route path="/invite/:token" element={<Invite />} />
        <Route path="/privacy" element={<Privacy />} />
        <Route
          element={
            <SessionCheck>
              <RequireAuth>
                <AppLayout />
              </RequireAuth>
            </SessionCheck>
          }
        >
          <Route path="/app" element={<Dashboard />} />
          <Route path="/app/wa" element={<WhatsApp />} />
          <Route path="/app/contacts" element={<Contacts />} />
          <Route path="/app/schedule" element={<Schedule />} />
          <Route path="/app/settings" element={<Settings />} />
          {/* Gated from inside the shared layout instead of getting its own
              superuser-gated layout route: a second <AppLayout/> element would
              remount AppHeader — and its event stream — on every trip in and out
              of /app/admin. The outer guard has already settled the session, so
              this one effectively only adds the role check. */}
          <Route
            path="/app/admin"
            element={
              <RequireAuth requireSuperuser>
                <Admin />
              </RequireAuth>
            }
          />
        </Route>
        <Route path="*" element={<Navigate to="/app" replace />} />
      </Routes>
      <ToastContainer />
    </>
  );
}
