'use strict';

const { expect } = require('chai');
const http = require('http');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const { io: ioc } = require('socket.io-client');

const app = require('../../src/app');
const { knex } = require('../../src/config/db');
const userRepository = require('../../src/repositories/user.repository');
const tokenService = require('../../src/services/token.service');
const { initRealtime, closeRealtime, SOCKET_PATH } = require('../../src/realtime');

const API = '/api/v1/notes';
const CSRF = { 'X-Requested-With': 'notes-app' };

// Realtime contract: the handshake must present the access_token cookie,
// an authenticated socket joins only its own user:<id> room, and committed
// note writes are fanned out to that room - never to anyone else. One
// Socket.IO server serves the suite; supertest drives the same Express app
// through its own ephemeral listener, and both share the module-level io.
const createdUserIds = [];
const openClients = [];
let sequence = 0;
let server;
let baseUrl;

async function createUser() {
  sequence += 1;
  const user = await userRepository.create({
    fullName: `Realtime Tester ${sequence}`,
    email: `realtime-test-${Date.now()}-${sequence}@example.com`,
    passwordHash: bcrypt.hashSync('Str0ngPass1', 4),
  });
  createdUserIds.push(user.id);
  return { id: user.id, token: tokenService.issueAccessToken(user.id) };
}

function authHeader(user) {
  return { Cookie: `access_token=${user.token}` };
}

function textNode(text) {
  return { type: 'text', text };
}

function docWith(paragraphText) {
  return { type: 'doc', content: [{ type: 'paragraph', content: [textNode(paragraphText)] }] };
}

function connectClient(user, overrides = {}) {
  const client = ioc(baseUrl, {
    path: SOCKET_PATH,
    reconnection: false,
    timeout: 5000,
    ...(user ? { extraHeaders: { Cookie: `access_token=${user.token}` } } : {}),
    ...overrides,
  });
  openClients.push(client);
  return client;
}

function onceConnected(client) {
  return new Promise((resolve, reject) => {
    client.once('connect', resolve);
    client.once('connect_error', reject);
  });
}

function onceEvent(client, event, ms = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${event}`)), ms);
    client.once(event, (payload) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

function wait(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });
}

before(async () => {
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  baseUrl = `http://localhost:${server.address().port}`;
  initRealtime(server);
});

after(async () => {
  for (const client of openClients) client.close();
  await closeRealtime();
  // io.close() may or may not have closed the HTTP server depending on the
  // engine's ownership; only close it if it is still listening.
  if (server.listening) await new Promise((resolve) => server.close(resolve));
});

afterEach(async () => {
  if (createdUserIds.length > 0) {
    await knex('users').whereIn('id', createdUserIds).del();
    createdUserIds.length = 0;
  }
});

describe('integration: realtime - socket handshake', function () {
  this.timeout(30000);

  it('rejects a handshake without a cookie and with an invalid token', async () => {
    const anonymous = connectClient(null);
    const noCookie = await new Promise((resolve) => anonymous.once('connect_error', resolve));
    expect(noCookie.message).to.equal('unauthenticated');
    expect(anonymous.connected).to.be.false;
    anonymous.close();

    const forged = connectClient(null, {
      extraHeaders: { Cookie: 'access_token=not-a-jwt' },
    });
    const badToken = await new Promise((resolve) => forged.once('connect_error', resolve));
    expect(badToken.message).to.equal('unauthenticated');
    expect(forged.connected).to.be.false;
    forged.close();
  });

  it('accepts the same access_token cookie HTTP uses', async () => {
    const user = await createUser();
    const client = connectClient(user);
    await onceConnected(client);
    expect(client.connected).to.be.true;
    client.close();
  });
});

describe('integration: realtime - note events', function () {
  this.timeout(30000);

  it('delivers note:created to the author after a real HTTP create', async () => {
    const user = await createUser();
    const client = connectClient(user);
    await onceConnected(client);

    const content = docWith('broadcast me');
    const received = onceEvent(client, 'note:created');
    const res = await request(app)
      .post(API)
      .set(authHeader(user))
      .set(CSRF)
      .send({ title: 'realtime note', content, tags: ['live'], isPinned: true })
      .expect(201);

    const note = await received;
    expect(note.id).to.equal(res.body.data.note.id);
    expect(note.title).to.equal('realtime note');
    expect(note.content).to.deep.equal(content);
    expect(note.tags).to.deep.equal(['live']);
    expect(note.isPinned).to.equal(true);
    // Same safe shape as GET /notes/:id - no owner id, no content_text.
    expect(Object.keys(note).sort()).to.deep.equal([
      'content',
      'createdAt',
      'id',
      'isPinned',
      'tags',
      'title',
      'updatedAt',
    ]);
    expect(note).to.not.have.property('userId');
    expect(note).to.not.have.property('user_id');
    client.close();
  });

  it("does not deliver user B's events to user A", async () => {
    const alice = await createUser();
    const bob = await createUser();
    const aliceClient = connectClient(alice);
    const bobClient = connectClient(bob);
    await Promise.all([onceConnected(aliceClient), onceConnected(bobClient)]);

    let aliceSaw = false;
    aliceClient.on('note:created', () => {
      aliceSaw = true;
    });

    const bobReceived = onceEvent(bobClient, 'note:created');
    await request(app)
      .post(API)
      .set(authHeader(bob))
      .set(CSRF)
      .send({ title: 'bob only', content: docWith('bob body') })
      .expect(201);

    const note = await bobReceived;
    expect(note.title).to.equal('bob only');

    // Long enough for any mis-routed event to have arrived at Alice.
    await wait(300);
    expect(aliceSaw).to.be.false;
    aliceClient.close();
    bobClient.close();
  });

  it('delivers note:updated and note:deleted to the author', async () => {
    const user = await createUser();
    const created = await request(app)
      .post(API)
      .set(authHeader(user))
      .set(CSRF)
      .send({ title: 'before', content: docWith('keep me') })
      .expect(201);
    const { id } = created.body.data.note;

    const client = connectClient(user);
    await onceConnected(client);

    const updatedReceived = onceEvent(client, 'note:updated');
    await request(app)
      .patch(`${API}/${id}`)
      .set(authHeader(user))
      .set(CSRF)
      .send({ title: 'after' })
      .expect(200);
    const updated = await updatedReceived;
    expect(updated.id).to.equal(id);
    expect(updated.title).to.equal('after');
    expect(updated.content).to.deep.equal(docWith('keep me'));

    const deletedReceived = onceEvent(client, 'note:deleted');
    await request(app).delete(`${API}/${id}`).set(authHeader(user)).set(CSRF).expect(204);
    const deleted = await deletedReceived;
    expect(deleted).to.deep.equal({ id });
    client.close();
  });
});
