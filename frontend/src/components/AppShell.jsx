import { Link, NavLink, Outlet, useNavigate } from 'react-router-dom';
import { FileText, LogOut, NotebookPen, User } from 'lucide-react';
import { useAuth } from '../context/AuthContext';

// Two-letter monogram for the user chip: initials read better than a gravatar
// here, and the name stays visible next to it for the human confirmation.
function initials(fullName) {
  return String(fullName || '')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part.charAt(0).toUpperCase())
    .join('');
}

// Application chrome: brand and primary nav on the left, session controls on
// the right. NavLink marks the active destination with aria-current, which
// the header styles pick up.
export default function AppShell() {
  const { user, logout } = useAuth();
  const navigate = useNavigate();

  async function handleSignOut() {
    await logout();
    navigate('/login', { replace: true });
  }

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
        {user && (
          <div className="session">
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
          </div>
        )}
      </header>
      <main className="app-main">
        <Outlet />
      </main>
    </div>
  );
}
