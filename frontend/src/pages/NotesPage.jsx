import { useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { ChevronLeft, ChevronRight, FileText, Pin, Plus, Search, X } from 'lucide-react';
import api, { ApiError } from '../lib/api';
import useNoteEvents from '../hooks/useNoteEvents';

// Notes list (architecture 5.3 #6): one page of excerpts per request, with
// debounced search, tag and pinned filters, and a sort control. Rows never
// carry full content - the server sends a 200-character excerpt only.

const SORT_OPTIONS = [
  { value: 'updated_desc', label: 'Newest first' },
  { value: 'updated_asc', label: 'Oldest first' },
  { value: 'created_desc', label: 'Recently created' },
  { value: 'title_asc', label: 'Title A-Z' },
];

const SEARCH_DEBOUNCE_MS = 300;

// Coalescing window for bursts of socket events (an import, a fast sequence
// of edits from another tab) so a burst costs one refetch, not one per event.
const REALTIME_REFRESH_MS = 400;

function formatDate(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

// "2 hours ago" reads faster than a date on a list you scan often; notes
// older than a week fall back to the absolute date so context is kept.
function formatRelative(iso) {
  if (!iso) return '';
  const time = new Date(iso).getTime();
  if (Number.isNaN(time)) return formatDate(iso);
  const minutes = Math.floor((Date.now() - time) / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} day${days === 1 ? '' : 's'} ago`;
  return formatDate(iso);
}

export default function NotesPage() {
  const [searchInput, setSearchInput] = useState('');
  const [query, setQuery] = useState('');
  const [tag, setTag] = useState('');
  const [pinnedOnly, setPinnedOnly] = useState(false);
  const [sort, setSort] = useState('updated_desc');
  const [page, setPage] = useState(1);
  const [tagOptions, setTagOptions] = useState([]);

  const [notes, setNotes] = useState([]);
  const [meta, setMeta] = useState(null);
  const [status, setStatus] = useState('loading');
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);

  // Out-of-order responses: only the newest request may touch state, so a
  // slow page-1 reply cannot overwrite the page-2 reply that followed it.
  const requestSeq = useRef(0);

  // A note deleted in another session lands here from the editor with a
  // one-shot notice in the router state; it clears on the next navigation.
  const location = useLocation();
  const notice = location.state && location.state.notice;

  // Realtime refresh: any note event can change this page (new row, edited
  // row, removal, or filter/sort/page movement), so refetch through the
  // same API call the page already makes instead of patching rows locally
  // - filters and pagination stay server-true. Events are coalesced into
  // one request, and the silent flag keeps the current rows on screen so a
  // socket event never flashes "Loading notes..." over live content.
  const silentRefresh = useRef(false);
  const realtimeTimer = useRef(null);

  useNoteEvents(() => {
    silentRefresh.current = true;
    if (realtimeTimer.current) clearTimeout(realtimeTimer.current);
    realtimeTimer.current = setTimeout(() => {
      realtimeTimer.current = null;
      setReload((count) => count + 1);
    }, REALTIME_REFRESH_MS);
  });

  useEffect(() => () => clearTimeout(realtimeTimer.current), []);

  // Debounce the search box into the query the API actually receives.
  useEffect(() => {
    const timer = setTimeout(() => {
      const nextQuery = searchInput.trim();
      setQuery(nextQuery);
      setPage(1);
      setSort((current) => (current === 'relevance' && !nextQuery ? 'updated_desc' : current));
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [searchInput]);

  useEffect(() => {
    const seq = ++requestSeq.current;
    const params = new URLSearchParams();
    if (query) params.set('q', query);
    if (tag) params.set('tag', tag);
    if (pinnedOnly) params.set('pinned', 'true');
    params.set('sort', sort);
    params.set('page', String(page));

    if (!silentRefresh.current) setStatus('loading');
    silentRefresh.current = false;
    setError('');
    api
      .get(`/notes?${params.toString()}`, { full: true })
      .then((payload) => {
        if (seq !== requestSeq.current) return;
        setNotes(Array.isArray(payload.data) ? payload.data : []);
        setMeta(payload.meta || null);
        setStatus('ready');
      })
      .catch((err) => {
        if (seq !== requestSeq.current) return;
        setError(
          err instanceof ApiError
            ? err.message
            : 'Could not reach the server. Check your connection and try again.',
        );
        setStatus('error');
      });
  }, [query, tag, pinnedOnly, sort, page, reload]);

  // Tag filter options come from their own endpoint; if that call fails the
  // filter simply stays hidden rather than breaking the whole page.
  useEffect(() => {
    let active = true;
    api
      .get('/tags')
      .then((data) => {
        if (active && Array.isArray(data)) setTagOptions(data);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const hasFilters = Boolean(query || tag || pinnedOnly);

  function resetPage() {
    setPage(1);
  }

  function clearFilters() {
    setSearchInput('');
    setQuery('');
    setTag('');
    setPinnedOnly(false);
    setSort('updated_desc');
    setPage(1);
  }

  const sortOptions =
    sort === 'relevance' || query
      ? [...SORT_OPTIONS, { value: 'relevance', label: 'Best match' }]
      : SORT_OPTIONS;

  return (
    <section className="page">
      <div className="page-head">
        <div>
          <h1 className="page-title">Your notes</h1>
          <p className="page-lede">Search, open and update the notes in your workspace.</p>
        </div>
        <Link className="btn btn-primary" to="/notes/new">
          <Plus size={15} aria-hidden="true" />
          New note
        </Link>
      </div>

      {notice && (
        <div className="banner banner-info" role="status">
          <p>{notice}</p>
        </div>
      )}

      <div className="note-controls">
        <div className="field control-search">
          <label className="label" htmlFor="notes-search">
            Search notes
          </label>
          <div className="input-icon">
            <Search className="input-icon-glyph" size={15} aria-hidden="true" />
            <input
              className="input"
              id="notes-search"
              type="search"
              placeholder="Title and content"
              value={searchInput}
              onChange={(event) => setSearchInput(event.target.value)}
            />
          </div>
        </div>

        {tagOptions.length > 0 && (
          <div className="field">
            <label className="label" htmlFor="notes-tag">
              Tag
            </label>
            <select
              className="input"
              id="notes-tag"
              value={tag}
              onChange={(event) => {
                setTag(event.target.value);
                resetPage();
              }}
            >
              <option value="">All tags</option>
              {tagOptions.map((option) => (
                <option key={option.name} value={option.name}>
                  {option.name} ({option.noteCount})
                </option>
              ))}
            </select>
          </div>
        )}

        <div className="field">
          <label className="label" htmlFor="notes-sort">
            Sort
          </label>
          <select
            className="input"
            id="notes-sort"
            value={sort}
            onChange={(event) => {
              setSort(event.target.value);
              resetPage();
            }}
          >
            {sortOptions.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>

        <label className="checkbox-inline" htmlFor="notes-pinned">
          <input
            id="notes-pinned"
            type="checkbox"
            checked={pinnedOnly}
            onChange={(event) => {
              setPinnedOnly(event.target.checked);
              resetPage();
            }}
          />
          Pinned only
        </label>
      </div>

      {hasFilters && (
        <button className="btn btn-quiet btn-inline" type="button" onClick={clearFilters}>
          <X size={14} aria-hidden="true" />
          Clear filters
        </button>
      )}

      {status === 'loading' && (
        <div className="skeleton-list" role="status">
          <span className="sr-only">Loading notes</span>
          {[0, 1, 2].map((row) => (
            <div className="skeleton-card" key={row} aria-hidden="true">
              <span className="skeleton-line" style={{ width: '42%' }} />
              <span className="skeleton-line" style={{ width: '86%' }} />
              <span className="skeleton-line" style={{ width: '64%' }} />
            </div>
          ))}
        </div>
      )}

      {status === 'error' && (
        <div className="banner banner-error" role="alert">
          <p>{error}</p>
          <button
            className="btn btn-inline"
            type="button"
            onClick={() => setReload((count) => count + 1)}
          >
            Try again
          </button>
        </div>
      )}

      {status === 'ready' && notes.length === 0 && (
        <div className="empty-state">
          <FileText className="empty-icon" size={28} aria-hidden="true" />
          <h2 className="empty-title">
            {hasFilters ? 'No notes match your filters' : 'No notes yet'}
          </h2>
          <p className="empty-copy">
            {hasFilters
              ? 'Try a different search term or clear the filters.'
              : 'Create your first note to get started.'}
          </p>
          {hasFilters ? (
            <p className="empty-copy">
              <button className="btn btn-inline" type="button" onClick={clearFilters}>
                <X size={14} aria-hidden="true" />
                Clear filters
              </button>
            </p>
          ) : (
            <p className="empty-copy">
              <Link className="btn btn-primary btn-inline" to="/notes/new">
                <Plus size={15} aria-hidden="true" />
                New note
              </Link>
            </p>
          )}
        </div>
      )}

      {status === 'ready' && notes.length > 0 && (
        <ul className="note-list">
          {notes.map((note, index) => (
            <li className="note-item" key={note.id} style={{ '--stagger': Math.min(index, 8) }}>
              <Link className="note-item-link" to={`/notes/${note.id}`}>
                <span className="note-item-head">
                  <span className="note-item-title">{note.title}</span>
                  {note.isPinned && (
                    <span className="pin-badge">
                      <Pin size={11} aria-hidden="true" />
                      Pinned
                    </span>
                  )}
                </span>
                <span className="note-item-excerpt">
                  {note.excerpt ? note.excerpt : 'No content yet.'}
                </span>
                <span className="note-item-meta">
                  <span className="note-tags">
                    {(note.tags || []).map((name) => (
                      <span className="tag-chip" key={name}>
                        {name}
                      </span>
                    ))}
                  </span>
                  <span className="note-date">Updated {formatRelative(note.updatedAt)}</span>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}

      {status === 'ready' && meta && meta.totalPages > 1 && (
        <nav className="pagination" aria-label="Notes pages">
          <button
            className="btn"
            type="button"
            disabled={page <= 1}
            onClick={() => setPage((current) => current - 1)}
          >
            <ChevronLeft size={15} aria-hidden="true" />
            Previous
          </button>
          <span className="page-status">
            Page {meta.page} of {meta.totalPages} · {meta.total} notes
          </span>
          <button
            className="btn"
            type="button"
            disabled={page >= meta.totalPages}
            onClick={() => setPage((current) => current + 1)}
          >
            Next
            <ChevronRight size={15} aria-hidden="true" />
          </button>
        </nav>
      )}
    </section>
  );
}
