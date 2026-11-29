'use strict';

const { knex } = require('../config/db');
const { logger } = require('../config/logger');
const { NotFoundError } = require('../errors/AppError');
const noteRepository = require('../repositories/note.repository');
const tagRepository = require('../repositories/tag.repository');
const { createNoteSchema, importNotesSchema } = require('../validators/note.schemas');
const { extractPlainText } = require('../utils/editorContent');
const { buildMeta } = require('../utils/pagination');

const EXCERPT_LENGTH = 200;

// Case-insensitive dedupe where the first spelling wins, so ["Work", "work"]
// becomes one tag and the owner's original casing is kept (5.3 #7).
function dedupeTags(tags) {
  const seen = new Set();
  const unique = [];
  for (const raw of tags) {
    const key = raw.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(raw);
  }
  return unique;
}

function toExcerpt(contentText) {
  return (contentText || '').slice(0, EXCERPT_LENGTH);
}

// List item (5.3 #6): no full content, excerpt instead - responses stay small.
function toListItem(row, tagsByNote) {
  return {
    id: row.id,
    title: row.title,
    excerpt: toExcerpt(row.contentText),
    isPinned: row.isPinned,
    tags: tagsByNote.get(row.id) || [],
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

// Full note (5.3 #7-#9): content as stored, content_text never leaves the API.
function toFullNote(note) {
  return {
    id: note.id,
    title: note.title,
    content: note.content,
    isPinned: note.isPinned,
    tags: note.tags,
    createdAt: note.createdAt,
    updatedAt: note.updatedAt,
  };
}

async function list(userId, query) {
  const { rows, total } = await noteRepository.list(userId, query);
  const tagsByNote = await noteRepository.findTagsForNotes(
    rows.map((row) => row.id),
    userId,
  );
  return {
    data: rows.map((row) => toListItem(row, tagsByNote)),
    meta: buildMeta({ page: query.page, limit: query.limit, total }),
  };
}

async function get(userId, id) {
  const note = await noteRepository.findByIdForUser(id, userId);
  if (!note) throw new NotFoundError('Note not found');
  const tagsByNote = await noteRepository.findTagsForNotes([id], userId);
  return toFullNote({ ...note, tags: tagsByNote.get(id) || [] });
}

async function create(userId, input) {
  const contentText = extractPlainText(input.content);
  const tagNames = dedupeTags(input.tags || []);

  // One transaction for note + tags (Phase 06 acceptance: partial failures
  // roll back): if any tag write fails, the note insert disappears with it.
  const note = await knex.transaction(async (trx) => {
    const created = await noteRepository.create(
      userId,
      {
        title: input.title,
        content: input.content,
        contentText,
        isPinned: input.isPinned === true,
      },
      trx,
    );
    if (tagNames.length > 0) {
      await tagRepository.replaceTagsForNote(userId, created.id, tagNames, trx);
    }
    const tagsByNote = await noteRepository.findTagsForNotes([created.id], userId, trx);
    return toFullNote({ ...created, tags: tagsByNote.get(created.id) || [] });
  });

  // Logs carry ids only - never title or content, which are user data.
  logger.info({ event: 'note.created', userId, noteId: note.id }, 'Note created');
  return note;
}

async function update(userId, id, patch) {
  const note = await knex.transaction(async (trx) => {
    const hasNoteFields =
      patch.title !== undefined || patch.content !== undefined || patch.isPinned !== undefined;

    let noteRow;
    if (hasNoteFields) {
      const row = {};
      if (patch.title !== undefined) row.title = patch.title;
      if (patch.content !== undefined) {
        row.content = patch.content;
        row.content_text = extractPlainText(patch.content);
      }
      if (patch.isPinned !== undefined) row.is_pinned = patch.isPinned;
      noteRow = await noteRepository.update(id, userId, row, trx);
      // update() already scoped by user_id: an empty result means "missing or
      // someone else's", both answering 404 (5.1: 404 leaks nothing).
      if (!noteRow) throw new NotFoundError('Note not found');
    } else {
      noteRow = await noteRepository.findByIdForUser(id, userId, trx);
      if (!noteRow) throw new NotFoundError('Note not found');
    }

    // tags present (even an empty array) replaces the whole tag set (5.3 #9).
    if (patch.tags !== undefined) {
      await tagRepository.replaceTagsForNote(userId, id, dedupeTags(patch.tags), trx);
    }

    const tagsByNote = await noteRepository.findTagsForNotes([id], userId, trx);
    return toFullNote({ ...noteRow, tags: tagsByNote.get(id) || [] });
  });

  // Field names only in the log - values stay out of the logs.
  logger.info(
    { event: 'note.updated', userId, noteId: id, fields: Object.keys(patch) },
    'Note updated',
  );
  return note;
}

async function remove(userId, id) {
  const deleted = await noteRepository.remove(id, userId);
  if (!deleted) throw new NotFoundError('Note not found');
  logger.info({ event: 'note.deleted', userId, noteId: id }, 'Note deleted');
}

// Export slice: the whole notebook with full content and tags, shaped for
// the download file. Ids are dropped - an import creates new rows - and the
// list endpoint stays paginated and excerpt-only, so this is the only
// full-content read outside GET /notes/:id.
async function exportNotes(userId) {
  const rows = await noteRepository.findAllForUser(userId);
  const tagsByNote = await noteRepository.findTagsForNotes(
    rows.map((row) => row.id),
    userId,
  );
  const notes = rows.map((row) => {
    const note = toFullNote({ ...row, tags: tagsByNote.get(row.id) || [] });
    return {
      title: note.title,
      content: note.content,
      isPinned: note.isPinned,
      tags: note.tags,
      createdAt: note.createdAt,
      updatedAt: note.updatedAt,
    };
  });

  // Counts and ids only - titles and content are user data and stay out.
  logger.info({ event: 'notes.exported', userId, count: notes.length }, 'Notes exported');
  return notes;
}

// Import slice: validate the envelope once, then every note against the same
// create rules POST / uses. Bad notes are reported with their index and
// skipped; the rest insert in one transaction, so a mid-batch failure rolls
// the whole import back instead of leaving half a file behind.
async function importNotes(userId, input) {
  const parsed = importNotesSchema.parse(input);
  const errors = [];
  const valid = [];

  parsed.notes.forEach((note, index) => {
    const result = createNoteSchema.safeParse(note);
    if (result.success) {
      valid.push(result.data);
      return;
    }
    const issue = result.error.issues[0];
    const field = issue.path.length > 0 ? issue.path.join('.') : 'note';
    errors.push({ index, message: `${field}: ${issue.message}` });
  });

  if (valid.length === 0) {
    return { imported: 0, skipped: parsed.notes.length, errors };
  }

  const importedIds = await knex.transaction(async (trx) => {
    const ids = [];
    for (const note of valid) {
      const created = await noteRepository.create(
        userId,
        {
          title: note.title,
          content: note.content,
          contentText: extractPlainText(note.content),
          isPinned: note.isPinned === true,
        },
        trx,
      );
      const tagNames = dedupeTags(note.tags || []);
      if (tagNames.length > 0) {
        await tagRepository.replaceTagsForNote(userId, created.id, tagNames, trx);
      }
      ids.push(created.id);
    }
    return ids;
  });

  logger.info(
    { event: 'notes.imported', userId, imported: importedIds.length, skipped: errors.length },
    'Notes imported',
  );
  return { imported: importedIds.length, skipped: parsed.notes.length - valid.length, errors };
}

module.exports = { list, get, create, update, remove, exportNotes, importNotes };
