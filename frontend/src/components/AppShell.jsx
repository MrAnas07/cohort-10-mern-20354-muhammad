import { useEffect, useState } from 'react';
import { Link, NavLink, Outlet, useNavigate } from 'react-router-dom';
import { FileText, LogOut, Moon, NotebookPen, Sun, User } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import initials from '../lib/initials';
import { applyTheme, resolveTheme, readStoredTheme, toggleTheme } from '../lib/theme';

// Application chrome: brand and primary nav on the left, theme and session
// controls on the right. NavLink marks the active destination with
// aria-current, which the header styles pick up. The theme button flips
// light/dark, persists the choice in localStorage and is labelled with the
// theme it would switch to.
export default function AppShell() {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const [theme, setTheme] = useState(() => resolveTheme(readStoredTheme()));

  // Keep <html data-theme> in sync on mount (covers a stored choice made on
  // another page of the session, e.g. before login).
  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  async function handleSignOut() {
    await logout();
    navigate('/login', { replace: true });
  }

  function handleThemeToggle() {
    setTheme((current) => toggleTheme(current));
  }

  const nextThemeLabel = theme === 'dark' ? 'light' : 'dark';

  return (
    <div className="app">
      <header className="app-header">
        <div className="header-left">
          <Link className="brand" to="/">
            <span className="brand-mark" aria-hidden="true">
              <NotebookPen size={16} />
            </span>
            <span className="brand-name">Notes</span>
          </Link>
          {user && (
            <nav className="main-nav" aria-label="Main">
              <NavLink className="nav-link" to="/notes">
                <FileText size={15} aria-hidden="true" />
                Notes
              </NavLink>
              <NavLink className="nav-link" to="/profile">
                <User size={15} aria-hidden="true" />
                Profile
              </NavLink>
            </nav>
          )}
        </div>
        <div className="session">
          <button
            className="btn btn-quiet theme-toggle"
            type="button"
            onClick={handleThemeToggle}
            aria-label={`Switch to ${nextThemeLabel} theme`}
            title={`Switch to ${nextThemeLabel} theme`}
          >
            {theme === 'dark' ? (
              <Sun size={15} aria-hidden="true" />
            ) : (
              <Moon size={15} aria-hidden="true" />
            )}
          </button>
          {user && (
            <>
              <Link className="user-chip" to="/profile">
                <span className="user-avatar" aria-hidden="true">
                  {initials(user.fullName)}
                </span>
                <span className="session-user">{user.fullName}</span>
              </Link>
              <button className="btn btn-quiet" type="button" onClick={handleSignOut}>
                <LogOut size={15} aria-hidden="true" />
                Sign out
              </button>
            </>
          )}
        </div>
      </header>
      <main className="app-main">
        <Outlet />
      </main>
    </div>
  );
}
