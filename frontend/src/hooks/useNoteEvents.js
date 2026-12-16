import { useEffect, useRef } from 'react';
import { io } from 'socket.io-client';
import { useAuth } from '../context/AuthContext';

// Realtime note events (backend branch feature/backend/realtime-notes):
// after a committed write the server emits note:created / note:updated /
// note:deleted to the caller's own user:<id> room - never globally, never
// to anyone else. This module owns the one shared socket; pages subscribe
// through the hook and get deliveries as { event, payload }.
//
// Transport notes:
// - The engine path is /api/v1/socket.io, not the Socket.IO default. The
//   access_token cookie is set with path=/api/v1 (backend token.service),
//   and a browser only attaches a cookie to matching request paths, so the
//   handshake must live under /api/v1 to carry the httpOnly cookie the
//   backend verifies. The same verifier as HTTP; no token in JavaScript.
// - Same origin by default: the Vite dev proxy forwards /api to the
//   backend, websockets included (ws: true in vite.config.js), so cookies
//   flow without CORS. When VITE_API_BASE_URL is an absolute URL the socket
//   targets that origin instead with withCredentials: true, which the
//   backend's CLIENT_ORIGIN CORS config accepts.

const SOCKET_PATH = '/api/v1/socket.io';
const NOTE_EVENTS = ['note:created', 'note:updated', 'note:deleted'];

// Mirrors api.js resolveBaseUrl: same-origin unless the injected API base
// is an absolute URL, in which case connect to that server's origin.
function apiOrigin() {
  const injected = globalThis.__NOTES_API_BASE_URL__;
  if (typeof injected === 'string' && /^https?:\/\//i.test(injected)) {
    try {
      return new URL(injected).origin;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

// One socket for the whole app: pages mount and unmount as routes change,
// and a fresh handshake per navigation would only churn reconnects.
let socket = null;
const subscribers = new Set();

function ensureSocket() {
  if (!socket) {
    socket = io(apiOrigin(), { path: SOCKET_PATH, withCredentials: true });
  }
  return socket;
}

function teardown() {
  if (!socket) return;
  socket.disconnect();
  socket = null;
}

export function subscribeNoteEvents(onEvent) {
  const instance = ensureSocket();
  const bound = NOTE_EVENTS.map((event) => {
    const listener = (payload) => onEvent({ event, payload });
    instance.on(event, listener);
    return { event, listener };
  });
  const entry = { instance, bound };
  subscribers.add(entry);

  return () => {
    for (const { event, listener } of entry.bound) {
      entry.instance.off(event, listener);
    }
    subscribers.delete(entry);
    // Last subscriber gone (logout, guard redirect, StrictMode unmount):
    // drop the socket so nothing reconnects behind the app's back. Each
    // subscription removes exactly its own listeners, so a StrictMode
    // double-mount always ends with one listener per event per socket.
    if (subscribers.size === 0) teardown();
  };
}

export default function useNoteEvents(onEvent) {
  const { user } = useAuth();
  const handlerRef = useRef(onEvent);

  // The subscription must survive a callback that changes every render:
  // pages read fresh state (saving, updatedAt) inside their handlers, and
  // re-subscribing per render would defeat the point of the singleton.
  useEffect(() => {
    handlerRef.current = onEvent;
  });

  useEffect(() => {
    if (!user) return undefined;
    return subscribeNoteEvents((delivery) => handlerRef.current(delivery));
  }, [user]);
}
