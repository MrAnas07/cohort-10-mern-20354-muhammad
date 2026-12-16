import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode } from 'react';
import { io } from 'socket.io-client';
import { AuthProvider, useAuth } from '../context/AuthContext';
import useNoteEvents from './useNoteEvents';

// Socket contract: one shared socket opens only for a signed-in user on the
// path-scoped engine URL, events reach the live handler, logout tears the
// socket down, and a StrictMode double-mount never leaves duplicate
// listeners behind. socket.io-client is mocked; fetch is stubbed per case.

jest.mock('socket.io-client', () => ({ io: jest.fn() }));

const user = {
  id: 'u1',
  fullName: 'Ada Lovelace',
  email: 'ada@example.com',
  createdAt: '2026-01-01T00:00:00.000Z',
};

const unauthorized = {
  success: false,
  error: { code: 'UNAUTHENTICATED', message: 'Authentication required' },
};

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: () => Promise.resolve(JSON.stringify(body)),
  };
}

function makeFetch({ authed }) {
  return jest.fn((url) => {
    const target = String(url);
    if (target.includes('/auth/me')) {
      return authed
        ? Promise.resolve(jsonResponse(200, { success: true, data: { user } }))
        : Promise.resolve(jsonResponse(401, unauthorized));
    }
    if (target.includes('/auth/logout')) {
      return Promise.resolve(jsonResponse(204, null));
    }
    return Promise.reject(new Error(`unexpected fetch: ${target}`));
  });
}

function makeFakeSocket() {
  const listeners = new Map();
  return {
    on: jest.fn((event, listener) => {
      listeners.set(event, [...(listeners.get(event) || []), listener]);
    }),
    off: jest.fn((event, listener) => {
      listeners.set(
        event,
        (listeners.get(event) || []).filter((fn) => fn !== listener),
      );
    }),
    disconnect: jest.fn(),
    fire(event, payload) {
      for (const listener of listeners.get(event) || []) listener(payload);
    },
    listenerCount(event) {
      return (listeners.get(event) || []).length;
    },
  };
}

function lastSocket() {
  return io.mock.results[io.mock.results.length - 1].value;
}

function Harness({ onEvent }) {
  const { user: session, status, logout } = useAuth();
  useNoteEvents(onEvent);
  if (status === 'loading') return <p>Checking session…</p>;
  return (
    <div>
      <p>{session ? `Signed in as ${session.fullName}` : 'Signed out'}</p>
      <button type="button" onClick={() => logout()}>
        Sign out
      </button>
    </div>
  );
}

afterEach(() => {
  delete globalThis.fetch;
  io.mockReset();
});

describe('useNoteEvents', () => {
  it('opens one socket on the path-scoped engine URL for a signed-in user', async () => {
    io.mockImplementation(() => makeFakeSocket());
    globalThis.fetch = makeFetch({ authed: true });

    render(
      <AuthProvider>
        <Harness onEvent={jest.fn()} />
      </AuthProvider>,
    );

    await screen.findByText('Signed in as Ada Lovelace');
    await waitFor(() => expect(io).toHaveBeenCalledTimes(1));

    const [origin, options] = io.mock.calls[0];
    // Same origin by default: the Vite proxy carries /api/v1/socket.io.
    expect(origin).toBeUndefined();
    // The access_token cookie is path-scoped to /api/v1, so the handshake
    // must live under it or the browser would never send the cookie.
    expect(options.path).toBe('/api/v1/socket.io');
    expect(options.withCredentials).toBe(true);
  });

  it('never opens a socket without a session', async () => {
    io.mockImplementation(() => makeFakeSocket());
    globalThis.fetch = makeFetch({ authed: false });

    render(
      <AuthProvider>
        <Harness onEvent={jest.fn()} />
      </AuthProvider>,
    );

    await screen.findByText('Signed out');
    expect(io).not.toHaveBeenCalled();
  });

  it('delivers server events to the live handler', async () => {
    io.mockImplementation(() => makeFakeSocket());
    globalThis.fetch = makeFetch({ authed: true });
    const onEvent = jest.fn();

    render(
      <AuthProvider>
        <Harness onEvent={onEvent} />
      </AuthProvider>,
    );

    await screen.findByText('Signed in as Ada Lovelace');
    await waitFor(() => expect(io).toHaveBeenCalled());

    lastSocket().fire('note:created', { id: 'n1' });
    expect(onEvent).toHaveBeenCalledWith({ event: 'note:created', payload: { id: 'n1' } });

    lastSocket().fire('note:deleted', { id: 'n1' });
    expect(onEvent).toHaveBeenCalledWith({ event: 'note:deleted', payload: { id: 'n1' } });
  });

  it('disconnects and stops listening on logout', async () => {
    io.mockImplementation(() => makeFakeSocket());
    globalThis.fetch = makeFetch({ authed: true });
    const onEvent = jest.fn();

    render(
      <AuthProvider>
        <Harness onEvent={onEvent} />
      </AuthProvider>,
    );

    await screen.findByText('Signed in as Ada Lovelace');
    await waitFor(() => expect(io).toHaveBeenCalled());
    const socket = lastSocket();

    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await screen.findByText('Signed out');
    await waitFor(() => expect(socket.disconnect).toHaveBeenCalled());

    socket.fire('note:updated', { id: 'n1' });
    expect(onEvent).not.toHaveBeenCalled();
  });

  it('keeps exactly one listener per event through a StrictMode double-mount', async () => {
    io.mockImplementation(() => makeFakeSocket());
    globalThis.fetch = makeFetch({ authed: true });

    render(
      <StrictMode>
        <AuthProvider>
          <Harness onEvent={jest.fn()} />
        </AuthProvider>
      </StrictMode>,
    );

    await screen.findByText('Signed in as Ada Lovelace');
    await waitFor(() => expect(io).toHaveBeenCalled());

    const sockets = io.mock.results.map((result) => result.value);
    const live = sockets[sockets.length - 1];
    for (const event of ['note:created', 'note:updated', 'note:deleted']) {
      expect(live.listenerCount(event)).toBe(1);
    }
    // Any socket from the discarded first mount was torn down, not left
    // listening in the background.
    for (const stale of sockets.slice(0, -1)) {
      expect(stale.disconnect).toHaveBeenCalled();
      expect(stale.listenerCount('note:created')).toBe(0);
    }
  });
});
