'use strict';

const { expect } = require('chai');
const request = require('supertest');
const bcrypt = require('bcryptjs');

const app = require('../../src/app');
const { knex } = require('../../src/config/db');
const userRepository = require('../../src/repositories/user.repository');
const tokenService = require('../../src/services/token.service');

const API = '/api/v1/notes';
const CSRF = { 'X-Requested-With': 'notes-app' };

// Same harness as notes.test.js: every user is tracked so afterEach can
// cascade-delete exactly what a test created (user deletion removes that
// user's notes and tags).
const createdUserIds = [];
let sequence = 0;

async function createUser() {
  sequence += 1;
  const user = await userRepository.create({
    fullName: `Export Tester ${sequence}`,
    email: `export-test-${Date.now()}-${sequence}@example.com`,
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

async function createNote(user, overrides = {}) {
  const title = overrides.title || 'Untitled note';
  const res = await request(app)
    .post(API)
    .set(authHeader(user))
    .set(CSRF)
    .send({
      title,
      content: overrides.content || docWith(overrides.text || `body of ${title}`),
      ...(overrides.tags ? { tags: overrides.tags } : {}),
      ...(overrides.isPinned !== undefined ? { isPinned: overrides.isPinned } : {}),
    })
    .expect(201);
  return res.body.data.note;
}

afterEach(async () => {
  if (createdUserIds.length > 0) {
    await knex('users').whereIn('id', createdUserIds).del();
    createdUserIds.length = 0;
  }
});

// Remote test DB (Supabase pooler): multi-request tests exceed the 5s
// default, so each suite gets the same headroom the notes suite uses.
describe('integration: GET /notes/export', function () {
  this.timeout(30000);

  it("exports only the caller's notes with full content as a JSON file", async () => {
    const alice = await createUser();
    const bob = await createUser();
    await createNote(alice, {
      title: 'Alice journal',
      text: 'private words',
      tags: ['journal', 'private'],
      isPinned: true,
    });
    await createNote(bob, { title: 'Bob draft', text: 'not yours' });

    const res = await request(app).get(`${API}/export`).set(authHeader(alice)).expect(200);

    // The download headers name the file the frontend saves.
    expect(res.headers['content-disposition']).to.include('notes-export.json');
    expect(res.headers['content-type']).to.include('application/json');

    const doc = res.body;
    expect(doc.type).to.equal('notes-export');
    expect(doc.version).to.equal(1);
    expect(doc.count).to.equal(1);
    expect(doc.exportedAt).to.be.a('string');

    // The spec fields only - no id (imports create new rows), no contentText.
    const [note] = doc.notes;
    expect(Object.keys(note).sort()).to.deep.equal([
      'content',
      'createdAt',
      'isPinned',
      'tags',
      'title',
      'updatedAt',
    ]);
    expect(note.title).to.equal('Alice journal');
    expect(note.content).to.deep.equal(docWith('private words'));
    expect(note.isPinned).to.equal(true);
    expect(note.tags).to.deep.equal(['journal', 'private']);
    expect(JSON.stringify(doc)).to.not.include('Bob draft');
    expect(JSON.stringify(doc)).to.not.include('not yours');

    // Bob's export stays Bob's.
    const bobExport = await request(app).get(`${API}/export`).set(authHeader(bob)).expect(200);
    expect(bobExport.body.count).to.equal(1);
    expect(bobExport.body.notes[0].title).to.equal('Bob draft');
    expect(JSON.stringify(bobExport.body)).to.not.include('Alice journal');
  });

  it('answers 401 UNAUTHENTICATED without a token', async () => {
    const res = await request(app).get(`${API}/export`).expect(401);
    expect(res.body.error.code).to.equal('UNAUTHENTICATED');
  });
});

describe('integration: POST /notes/import', function () {
  this.timeout(30000);

  it('creates the batch as the caller: content, tags and pinned state', async () => {
    const user = await createUser();
    const first = {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 2 }, content: [textNode('Imported')] },
        { type: 'paragraph', content: [textNode('Brought back from a file.')] },
      ],
    };

    const res = await request(app)
      .post(`${API}/import`)
      .set(authHeader(user))
      .set(CSRF)
      .send({
        notes: [
          { title: 'Imported one', content: first, isPinned: true, tags: ['backup', 'BACKUP'] },
          { title: 'Imported two', content: docWith('second note body') },
        ],
      })
      .expect(200);

    expect(res.body.success).to.be.true;
    expect(res.body.data).to.deep.equal({ imported: 2, skipped: 0, errors: [] });

    const list = await request(app).get(API).set(authHeader(user)).expect(200);
    expect(list.body.meta.total).to.equal(2);
    const byTitle = Object.fromEntries(list.body.data.map((note) => [note.title, note]));
    expect(byTitle['Imported one'].isPinned).to.equal(true);
    // Case-insensitive dedupe kept the first spelling of the tag pair.
    expect(byTitle['Imported one'].tags).to.deep.equal(['backup']);
    expect(byTitle['Imported two'].excerpt).to.equal('second note body');

    // Rows belong to the caller and carry the derived search text.
    const rows = await knex('notes').where('user_id', user.id);
    expect(rows).to.have.length(2);
    const firstRow = rows.find((row) => row.title === 'Imported one');
    expect(firstRow.content).to.deep.equal(first);
    expect(firstRow.content_text).to.equal('Imported\nBrought back from a file.');
    expect(firstRow.is_pinned).to.equal(true);
  });

  it('imports the valid notes of a batch and reports the rest per index', async () => {
    const user = await createUser();

    const res = await request(app)
      .post(`${API}/import`)
      .set(authHeader(user))
      .set(CSRF)
      .send({
        notes: [
          { title: 'Good note', content: docWith('fine') },
          { title: '   ', content: docWith('blank title') },
          { content: docWith('missing title') },
          { title: 'Bad content', content: { type: 'doc', content: [{ type: 'script' }] } },
        ],
      })
      .expect(200);

    expect(res.body.data.imported).to.equal(1);
    expect(res.body.data.skipped).to.equal(3);
    expect(res.body.data.errors.map((error) => error.index)).to.deep.equal([1, 2, 3]);
    for (const error of res.body.data.errors) {
      expect(error.message).to.be.a('string').that.is.not.empty;
    }

    const list = await request(app).get(API).set(authHeader(user)).expect(200);
    expect(list.body.data.map((note) => note.title)).to.deep.equal(['Good note']);
  });

  it('rejects invalid payloads with 400 VALIDATION_ERROR and creates nothing', async () => {
    const user = await createUser();

    const invalid = [
      { case: 'notes not an array', body: { notes: 'nope' } },
      { case: 'notes empty', body: { notes: [] } },
      {
        case: 'notes over the 50 cap',
        body: {
          notes: Array.from({ length: 51 }, (_, index) => ({
            title: `note ${index}`,
            content: docWith('x'),
          })),
        },
      },
      {
        case: 'unknown root field',
        body: { notes: [{ title: 'x', content: docWith('x') }], extra: true },
      },
    ];

    for (const { case: name, body } of invalid) {
      const res = await request(app)
        .post(`${API}/import`)
        .set(authHeader(user))
        .set(CSRF)
        .send(body)
        .expect(400);
      expect(res.body.error.code, name).to.equal('VALIDATION_ERROR');
      expect(res.body.error.details, name).to.be.an('array').that.is.not.empty;
    }

    const list = await request(app).get(API).set(authHeader(user)).expect(200);
    expect(list.body.data).to.deep.equal([]);
    expect(list.body.meta.total).to.equal(0);
  });

  it('answers 401 without a token and 403 without the CSRF header', async () => {
    const user = await createUser();
    const batch = { notes: [{ title: 'x', content: docWith('x') }] };

    const noAuth = await request(app).post(`${API}/import`).set(CSRF).send(batch).expect(401);
    expect(noAuth.body.error.code).to.equal('UNAUTHENTICATED');

    const noCsrf = await request(app)
      .post(`${API}/import`)
      .set(authHeader(user))
      .send(batch)
      .expect(403);
    expect(noCsrf.body.error.code).to.equal('CSRF_REJECTED');

    const list = await request(app).get(API).set(authHeader(user)).expect(200);
    expect(list.body.meta.total).to.equal(0);
  });
});
