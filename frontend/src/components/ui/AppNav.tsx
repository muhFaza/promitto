import { NavLink } from 'react-router-dom';
import { cn } from '../../lib/cn';
import { useAuthStore } from '../../stores/auth';

type Item = { to: string; label: string; end?: boolean; icon: string };

// Inlined 24px stroke paths, same reasoning as the pin in ContactQuickPick.
const ITEMS: Item[] = [
  { to: '/app', end: true, label: 'New', icon: 'M12 5v14M5 12h14' },
  { to: '/app/schedule', label: 'Scheduled', icon: 'M12 7v5l3 2M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z' },
  { to: '/app/contacts', label: 'Contacts', icon: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 20c1-4 4-5.500 8-5.500s7 1.500 8 5.500' },
  { to: '/app/settings', label: 'Settings', icon: 'M4 8h9M17 8h3M4 16h3M11 16h9M15 10a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM9 18a2 2 0 1 0 0-4 2 2 0 0 0 0 4z' },
];
const USERS: Item = {
  to: '/app/admin',
  label: 'Users',
  icon: 'M9 11a3.500 3.500 0 1 0 0-7 3.500 3.500 0 0 0 0 7zM2.500 19c.8-3.500 3.200-5 6.500-5s5.700 1.500 6.500 5M16 4.500a3.500 3.500 0 0 1 0 6.500M18 14.500c1.900.6 3 2 3.500 4.500',
};

function useItems(): Item[] {
  const role = useAuthStore((s) => s.user?.role);
  return role === 'superuser' ? [...ITEMS, USERS] : ITEMS;
}

/** Bottom tab bar on phones, where the thumb is. */
export function BottomNav() {
  const items = useItems();
  return (
    <nav
      aria-label="Main"
      // Sticky rather than fixed: with large text the items wrap, and the page
      // still ends above them.
      className="sticky bottom-0 z-30 border-t border-rule bg-paper-raised pb-[env(safe-area-inset-bottom)] md:hidden"
    >
      <ul className="flex flex-wrap">
        {items.map((i) => (
          <li key={i.to} className="min-w-max flex-1">
            <NavLink
              to={i.to}
              end={i.end}
              className={({ isActive }) =>
                cn(
                  'flex min-h-[56px] flex-col items-center justify-center gap-1 px-1 text-[12px]',
                  isActive ? 'font-medium text-ink' : 'text-ink-muted',
                )
              }
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.75"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
                className="h-5 w-5"
              >
                <path d={i.icon} />
              </svg>
              {i.label}
            </NavLink>
          </li>
        ))}
      </ul>
    </nav>
  );
}

/** The same links in the header from `md` up. */
export function HeaderNav() {
  const items = useItems();
  return (
    <nav aria-label="Main" className="hidden md:block">
      <ul className="flex gap-1">
        {items.map((i) => (
          <li key={i.to}>
            <NavLink
              to={i.to}
              end={i.end}
              className={({ isActive }) =>
                cn(
                  'flex min-h-[44px] items-center border-b-2 px-3 text-sm transition-colors hover:text-ink',
                  isActive
                    ? 'border-ink font-medium text-ink'
                    : 'border-transparent text-ink-soft',
                )
              }
            >
              {i.label}
            </NavLink>
          </li>
        ))}
      </ul>
    </nav>
  );
}
