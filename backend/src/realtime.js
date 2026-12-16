'use strict';

const { Server } = require('socket.io');

const env = require('./config/env');
const { logger } = require('./config/logger');
const tokenService = require('./services/token.service');

// Realtime layer (Socket.IO, single node): authenticated sockets join one
// room, `user:<id>`, and notes.service fans committed writes out to that
// room only - never globally, never across users.
//
// The handshake reuses the HTTP access_token cookie (architecture 6.3/6.4),
// so the engine path deliberately lives under /api/v1: the cookie is set
// with path=/api/v1 and browsers only attach a cookie to matching request
// paths - a default /socket.io handshake would never carry the token.
const SOCKET_PATH = '/api/v1/socket.io';
const USER_ROOM_PREFIX = 'user:';

// Module-level so notes.service can emit without holding a server
// reference; null before initRealtime() (unit tests) and after
// closeRealtime() (shutdown), where every emit is a no-op.
let io = null;

// Minimal cookie-header parser: socket handshakes never pass through
// cookie-parser, and this keeps the raw header out of any dependency.
// Values are percent-encoded by res.cookie(), so decode like cookie-parser
// does; a malformed value falls back to the raw text instead of throwing.
function readCookie(header, name) {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    const value = part.slice(eq + 1).trim();
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }
  return undefined;
}

function initRealtime(httpServer) {
  if (io) return io;

  io = new Server(httpServer, {
    path: SOCKET_PATH,
    // Same origin rules as the Express CORS config (app.js): an explicit
    // CLIENT_ORIGIN with credentials, so the httpOnly cookie is accepted
    // and other origins are refused. Without CLIENT_ORIGIN the engine
    // keeps its same-origin default, mirroring app.use(cors({})).
    ...(env.CLIENT_ORIGIN ? { cors: { origin: env.CLIENT_ORIGIN, credentials: true } } : {}),
  });

  // Handshake auth: verify the same cookie with the same verifier HTTP
  // uses. Failure never joins a room, and the log line carries the socket
  // id only - never the token or the raw Cookie header.
  io.use((socket, next) => {
    const token = readCookie(socket.handshake.headers.cookie, 'access_token');
    if (!token) {
      logger.warn({ socketId: socket.id }, 'socket.auth_failed');
      next(new Error('unauthenticated'));
      return;
    }
    try {
      const payload = tokenService.verifyAccessToken(token);
      if (!payload || !payload.sub) throw new Error('missing subject');
      socket.data.userId = payload.sub;
      next();
    } catch {
      logger.warn({ socketId: socket.id }, 'socket.auth_failed');
      next(new Error('unauthenticated'));
    }
  });

  io.on('connection', (socket) => {
    const userId = socket.data.userId;
    socket.join(`${USER_ROOM_PREFIX}${userId}`);
    logger.info({ socketId: socket.id, userId }, 'socket.connected');
    socket.on('disconnect', (reason) => {
      logger.info({ socketId: socket.id, userId, reason }, 'socket.disconnected');
    });
  });

  return io;
}

// Fan-out helpers for notes.service, called only after a commit succeeds.
function emitNoteCreated(userId, note) {
  if (!io) return;
  io.to(`${USER_ROOM_PREFIX}${userId}`).emit('note:created', note);
}

function emitNoteUpdated(userId, note) {
  if (!io) return;
  io.to(`${USER_ROOM_PREFIX}${userId}`).emit('note:updated', note);
}

function emitNoteDeleted(userId, id) {
  if (!io) return;
  io.to(`${USER_ROOM_PREFIX}${userId}`).emit('note:deleted', { id });
}

// Closes every live socket and the engine; returns a promise so shutdown
// can await it before draining the HTTP server. Clears the module handle
// first, so any late emit during teardown is a no-op.
function closeRealtime() {
  if (!io) return Promise.resolve();
  const active = io;
  io = null;
  return new Promise((resolve) => active.close(() => resolve()));
}

module.exports = {
  SOCKET_PATH,
  USER_ROOM_PREFIX,
  initRealtime,
  closeRealtime,
  emitNoteCreated,
  emitNoteUpdated,
  emitNoteDeleted,
};
