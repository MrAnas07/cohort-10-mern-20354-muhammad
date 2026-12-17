import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, Plus, Save, Trash2 } from 'lucide-react';
import RichTextEditor from '../components/RichTextEditor';
import api, { ApiError, fieldErrorsFrom } from '../lib/api';
import { EMPTY_DOC } from '../lib/editorDoc';
import useNoteEvents from '../hooks/useNoteEvents';

// Note editor serving both /notes/new (create) and /notes/:id (read, edit,
// delete, pin). Content is TipTap doc JSON end to end (architecture 5.3 #7):
// the rich editor loads note.content as-is and getJSON() goes back on save,
// with the Phase 08 rule kept - untouched content is not PATCHed.

// "work, home" -> ["work", "home"], trimmed, blanks dropped, case-insensitive
// dedupe with the first spelling kept (the backend dedupes the same way).
function parseTags(raw) {
  const seen = new Set();
  const tags = [];
  for (const piece of String(raw).split(',')) {
    const name = piece.trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(name);
  }
  return tags;
}

function formatDate(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

function networkMessage(error) {
  if (error instanceof ApiError) return error.message;
  return 'Could not reach the server. Check your connection and try again.';
}

// One calm line in the action bar: whether the form still holds edits the
// server has not seen.
function saveStatusText(dirty, isCreate) {
  if (dirty) return 'Unsaved changes';
  return isCreate ? 'No changes yet' : 'All changes saved';
}

export default function NoteEditorPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const isCreate = !id;

  const [loadStatus, setLoadStatus] = useState(isCreate ? 'ready' : 'loading');
  const [loadError, setLoadError] = useState('');
  const [reload, setReload] = useState(0);

  const [title, setTitle] = useState('');
  const [initialContent, setInitialContent] = useState('');
  const [tagsRaw, setTagsRaw] = useState('');
  const [isPinned, setIsPinned] = useState(false);
  const [updatedAt, setUpdatedAt] = useState('');

  const [fieldErrors, setFieldErrors] = useState({});
  const [formError, setFormError] = useState('');
  const [saving, setSaving] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  // The open note changed in another session: a calm banner with an
  // explicit reload, so a remote write never silently discards the screen.
  const [remoteUpdate, setRemoteUpdate] = useState(false);
  // Last state the server confirmed, so the action bar can tell "Unsaved
  // changes" from "All changes saved" without guessing.
  const [baseline, setBaseline] = useState({ title: '', tagsRaw: '', isPinned: false });
  const [contentDirty, setContentDirty] = useState(false);
  const cancelDeleteRef = useRef(null);
  const modalRef = useRef(null);
  // Synchronous mirrors of saving / deleting for the socket handlers: an
  // event can land the same millisecond a save starts, before React has
  // committed the state change, and the echo guards must be accurate then.
  const savingRef = useRef(false);
  const deletingRef = useRef(false);
  // Filled by RichTextEditor's onCreate with { getJSON, isDirty, markClean };
  // a ref keeps the save path free of editor-state re-renders.
  const contentControl = useRef(null);

  // Move focus onto the safe choice when the confirm dialog opens, so keyboard
  // users land inside it instead of hunting for it (jsx-a11y keeps us off the
  // autoFocus prop). While it is open the page behind it stops scrolling and
  // Tab stays inside the dialog; Escape is the usual way back out.
  useEffect(() => {
    if (!confirmingDelete) return undefined;
    if (cancelDeleteRef.current) cancelDeleteRef.current.focus();
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    function handleKeyDown(event) {
      if (event.key === 'Escape') {
        setConfirmingDelete(false);
        return;
      }
      if (event.key !== 'Tab') return;
      const root = modalRef.current;
      if (!root) return;
      const focusables = Array.from(
        root.querySelectorAll(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      );
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      const outside = !root.contains(active);
      if (event.shiftKey) {
        if (outside || active === first) {
          event.preventDefault();
          last.focus();
        }
      } else if (outside || active === last) {
        event.preventDefault();
        first.focus();
      }
    }

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      document.body.style.overflow = previousOverflow;
    };
  }, [confirmingDelete]);

  useEffect(() => {
    if (isCreate) return undefined;
    let active = true;

    setLoadStatus('loading');
    setLoadError('');
    api
      .get(`/notes/${id}`)
      .then((payload) => {
        if (!active) return;
        const note = payload.note;
        const loadedTags = (note.tags || []).join(', ');
        const loadedTitle = note.title || '';
        const loadedPinned = Boolean(note.isPinned);
        setTitle(loadedTitle);
        setInitialContent(note.content || '');
        setTagsRaw(loadedTags);
        setIsPinned(loadedPinned);
        setUpdatedAt(note.updatedAt || '');
        setBaseline({ title: loadedTitle, tagsRaw: loadedTags, isPinned: loadedPinned });
        setContentDirty(false);
        setLoadStatus('ready');
      })
      .catch((error) => {
        if (!active) return;
        // Missing and foreign ids are the same 404 (architecture 6.5).
        if (error instanceof ApiError && error.status === 404) {
          setLoadStatus('notfound');
          return;
        }
        setLoadError(networkMessage(error));
        setLoadStatus('loaderror');
      });

    return () => {
      active = false;
    };
  }, [id, isCreate, reload]);

  // Realtime for the open note (backend feature/backend/realtime-notes).
  // The user's own writes echo back through the same socket: a save in
  // flight or an identical updatedAt marks that echo, so the banner only
  // ever announces someone else's change. A remote delete leaves for the
  // list instead of staring at a form whose row is gone.
  useNoteEvents(({ event, payload }) => {
    if (isCreate || !payload || payload.id !== id) return;
    if (event === 'note:deleted') {
      if (deletingRef.current) return;
      navigate('/notes', {
        replace: true,
        state: { notice: 'That note was deleted in another session.' },
      });
      return;
    }
    if (event !== 'note:updated') return;
    if (savingRef.current) return;
    if (payload.updatedAt === updatedAt) return;
    setRemoteUpdate(true);
  });

  // The action bar's honest status: anything typed here that the server has
  // not confirmed yet counts as unsaved, content included.
  const dirty =
    contentDirty ||
    title !== baseline.title ||
    tagsRaw !== baseline.tagsRaw ||
    isPinned !== baseline.isPinned;

  async function handleSubmit(event) {
    event.preventDefault();
    setFormError('');
    setFieldErrors({});

    // Cheap client-side checks mirroring note.schemas.js; the server stays
    // the source of truth and its field errors land in fieldErrors below.
    const errors = {};
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      errors.title = 'Title must be at least 1 character';
    } else if (trimmedTitle.length > 200) {
      errors.title = 'Title must be at most 200 characters';
    }
    const tags = parseTags(tagsRaw);
    if (tags.length > 10) {
      errors.tags = 'A note can have at most 10 tags';
    } else if (tags.some((name) => name.length > 30)) {
      errors.tags = 'Tags must be at most 30 characters';
    }
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      return;
    }

    savingRef.current = true;
    setSaving(true);
    try {
      const control = contentControl.current;
      if (isCreate) {
        const body = {
          title: trimmedTitle,
          content: control ? control.getJSON() : EMPTY_DOC,
          isPinned,
        };
        if (tags.length > 0) body.tags = tags;
        await api.post('/notes', body);
        // Create lands on the dashboard too: the list is where the note now
        // lives, and the router state carries a one-shot success notice.
        navigate('/notes', { replace: true, state: { notice: 'Note created.' } });
      } else {
        const body = { title: trimmedTitle, tags, isPinned };
        // Content travels only when it changed, so a title-only save keeps
        // the original rich document untouched (Phase 08 behaviour kept).
        if (control && control.isDirty()) body.content = control.getJSON();
        await api.patch(`/notes/${id}`, body);
        navigate('/notes', { replace: true, state: { notice: 'Changes saved.' } });
      }
    } catch (error) {
      if (error instanceof ApiError) {
        const details = fieldErrorsFrom(error);
        if (Object.keys(details).length > 0) {
          setFieldErrors(details);
        } else {
          setFormError(error.message);
        }
      } else {
        setFormError('Could not reach the server. Check your connection and try again.');
      }
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  async function handleDelete() {
    deletingRef.current = true;
    setDeleting(true);
    setFormError('');
    try {
      await api.del(`/notes/${id}`);
      navigate('/notes', { replace: true });
    } catch (error) {
      setFormError(networkMessage(error));
      setConfirmingDelete(false);
    } finally {
      deletingRef.current = false;
      setDeleting(false);
    }
  }

  if (!isCreate && loadStatus === 'loading') {
    return (
      <p className="route-loading" role="status">
        <span className="spinner" aria-hidden="true" />
        Loading note…
      </p>
    );
  }

  if (!isCreate && loadStatus === 'notfound') {
    return (
      <section className="page">
        <h1 className="page-title">Note not found</h1>
        <div className="empty-state">
          <h2 className="empty-title">This note is not available</h2>
          <p className="empty-copy">It may have been deleted, or it belongs to another account.</p>
          <p className="empty-copy">
            <Link className="btn btn-inline" to="/notes">
              <ArrowLeft size={15} aria-hidden="true" />
              Back to notes
            </Link>
          </p>
        </div>
      </section>
    );
  }

  if (!isCreate && loadStatus === 'loaderror') {
    return (
      <section className="page">
        <h1 className="page-title">Note unavailable</h1>
        <div className="banner banner-error" role="alert">
          <p>{loadError}</p>
          <button
            className="btn btn-inline"
            type="button"
            onClick={() => setReload((count) => count + 1)}
          >
            Try again
          </button>
        </div>
        <p className="empty-copy">
          <Link className="btn btn-inline" to="/notes">
            <ArrowLeft size={15} aria-hidden="true" />
            Back to notes
          </Link>
        </p>
      </section>
    );
  }

  return (
    <section className="page note-editor">
      <div className="page-head">
        <div>
          <h1 className="page-title">{isCreate ? 'New note' : 'Edit note'}</h1>
          {!isCreate && updatedAt && (
            <p className="page-lede">Last updated {formatDate(updatedAt)}</p>
          )}
        </div>
        <Link className="btn" to="/notes">
          <ArrowLeft size={15} aria-hidden="true" />
          Back to notes
        </Link>
      </div>

      {formError && (
        <p className="banner banner-error" role="alert">
          {formError}
        </p>
      )}
      {remoteUpdate && (
        <div className="banner banner-info" role="status">
          <p>This note was changed in another session.</p>
          <button
            className="btn btn-inline"
            type="button"
            onClick={() => {
              setRemoteUpdate(false);
              setReload((count) => count + 1);
            }}
          >
            Reload note
          </button>
        </div>
      )}

      <form className="form" noValidate onSubmit={handleSubmit}>
        <div className="field">
          <label className="label" htmlFor="note-title">
            Title
          </label>
          <input
            className="input title-input"
            id="note-title"
            name="title"
            type="text"
            maxLength={200}
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            aria-invalid={fieldErrors.title ? 'true' : undefined}
            aria-describedby={fieldErrors.title ? 'note-title-error' : undefined}
          />
          {fieldErrors.title && (
            <p className="field-error" id="note-title-error">
              {fieldErrors.title}
            </p>
          )}
        </div>

        <div className="field">
          <label className="label" htmlFor="note-content" id="note-content-label">
            Content
          </label>
          <RichTextEditor
            initialContent={initialContent}
            labelId="note-content-label"
            control={contentControl}
            invalid={Boolean(fieldErrors.content)}
            describedBy={fieldErrors.content ? 'note-content-error' : undefined}
            onDirtyChange={setContentDirty}
          />
          {fieldErrors.content && (
            <p className="field-error" id="note-content-error">
              {fieldErrors.content}
            </p>
          )}
        </div>

        <div className="field">
          <label className="label" htmlFor="note-tags">
            Tags
          </label>
          <input
            className="input"
            id="note-tags"
            name="tags"
            type="text"
            placeholder="work, ideas"
            value={tagsRaw}
            onChange={(event) => setTagsRaw(event.target.value)}
            aria-invalid={fieldErrors.tags ? 'true' : undefined}
            aria-describedby={fieldErrors.tags ? 'note-tags-error' : 'note-tags-hint'}
          />
          {fieldErrors.tags ? (
            <p className="field-error" id="note-tags-error">
              {fieldErrors.tags}
            </p>
          ) : (
            <p className="hint" id="note-tags-hint">
              Up to 10 tags, separated by commas.
            </p>
          )}
        </div>

        <label className="checkbox-inline" htmlFor="note-pinned">
          <input
            id="note-pinned"
            type="checkbox"
            checked={isPinned}
            onChange={(event) => setIsPinned(event.target.checked)}
          />
          Pin this note to the top of the list
        </label>

        <div className="editor-actions">
          <button className="btn btn-primary" type="submit" disabled={saving || deleting}>
            {isCreate ? (
              <Plus size={15} aria-hidden="true" />
            ) : (
              <Save size={15} aria-hidden="true" />
            )}
            {saving ? 'Saving…' : isCreate ? 'Create note' : 'Save changes'}
          </button>
          {!isCreate && !confirmingDelete && (
            <button
              className="btn btn-danger"
              type="button"
              onClick={() => setConfirmingDelete(true)}
              disabled={saving || deleting}
            >
              <Trash2 size={15} aria-hidden="true" />
              Delete note
            </button>
          )}
          <span className="save-status" data-dirty={dirty ? 'true' : 'false'}>
            {saveStatusText(dirty, isCreate)}
          </span>
        </div>
      </form>

      {confirmingDelete && (
        <div
          className="modal-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            // Only a press that starts on the backdrop itself dismisses.
            if (event.target === event.currentTarget) setConfirmingDelete(false);
          }}
        >
          <div
            className="modal"
            ref={modalRef}
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="confirm-delete-title"
            aria-describedby="confirm-delete-copy"
          >
            <h2 className="confirm-title" id="confirm-delete-title">
              Delete this note?
            </h2>
            <p className="confirm-copy" id="confirm-delete-copy">
              This permanently removes the note. It cannot be undone.
            </p>
            <div className="confirm-actions">
              <button
                className="btn btn-danger"
                type="button"
                onClick={handleDelete}
                disabled={deleting}
              >
                {deleting ? 'Deleting…' : 'Delete'}
              </button>
              <button
                className="btn"
                type="button"
                ref={cancelDeleteRef}
                onClick={() => setConfirmingDelete(false)}
                disabled={deleting}
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
