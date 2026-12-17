import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { io } from 'socket.io-client';
import { AuthProvider } from '../context/AuthContext';
import NoteEditorPage from './NoteEditorPage.jsx';

// Editor contract (architecture 5.3 #7-#10): create posts title + doc-shaped
// content + tags, an edit loads GET /notes/:id and PATCHes changed fields,
// and a missing/foreign id lands on the friendly 404 state. The socket is
// mocked so realtime events can be fired without a server.

jest.mock('socket.io-client', () => ({ io: jest.fn() }));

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
  };
}

function lastSocket() {
  return io.mock.results[io.mock.results.length - 1].value;
}

const sessionUser = {
  id: 'u1',
  fullName: 'Ada Lovelace',
  email: 'ada@example.com',
  createdAt: '2026-01-01T00:00:00.000Z',
};

// TipTap itself is replaced by a textarea stand-in that speaks the same
// { getJSON, isDirty, markClean } contract, so these tests exercise the page
// without booting ProseMirror. The real serialization helpers live in
// src/lib/editorDoc.test.js.
jest.mock('../components/RichTextEditor', () => {
  const React = jest.requireActual('react');

  function docToText(doc) {
    if (!doc || typeof doc !== 'object') return '';
    const chunks = [];
    const visit = (node) => {
      if (!node || typeof node !== 'object') return;
      if (node.type === 'text' && typeof node.text === 'string') {
        chunks.push(node.text);
        return;
      }
      for (const child of node.content || []) visit(child);
      if (node.type === 'paragraph' || node.type === 'heading') chunks.push('\n');
    };
    visit(doc);
    return chunks
      .join('')
      .replace(/\n{2,}/g, '\n')
      .trim();
  }

  function textToDoc(text) {
    return {
      type: 'doc',
      content: String(text)
        .split(/\r?\n/)
        .map((line) =>
          line
            ? { type: 'paragraph', content: [{ type: 'text', text: line }] }
            : { type: 'paragraph' },
        ),
    };
  }

  function MockRichTextEditor({ initialContent, control }) {
    const [text, setText] = React.useState(() => docToText(initialContent));
    const textRef = React.useRef(text);
    textRef.current = text;
    const initialJsonRef = React.useRef(null);

    React.useEffect(() => {
      const currentJson = () => JSON.stringify(textToDoc(textRef.current));
      if (initialJsonRef.current === null) initialJsonRef.current = currentJson();
      control.current = {
        getJSON: () => textToDoc(textRef.current),
        isDirty: () => JSON.stringify(textToDoc(textRef.current)) !== initialJsonRef.current,
        markClean: () => {
          initialJsonRef.current = currentJson();
        },
      };
    }, [control]);

    return React.createElement('textarea', {
      id: 'note-content',
      className: 'input',
      value: text,
      onChange: (event) => setText(event.target.value),
    });
  }

  return { __esModule: true, default: MockRichTextEditor };
});

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: () => Promise.resolve(JSON.stringify(body)),
  };
}

const unauthorized = {
  success: false,
  error: { code: 'UNAUTHENTICATED', message: 'Authentication required' },
};

const storedNote = {
  id: 'n1',
  title: 'Grocery list',
  content: {
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Weekly shop' }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'Pantry restock' }] },
    ],
  },
  isPinned: true,
  tags: ['home'],
  createdAt: '2026-11-01T09:00:00.000Z',
  updatedAt: '2026-11-02T10:30:00.000Z',
};

function makeFetch(extraRoutes) {
  return jest.fn((url) => {
    const target = String(url);
    // Explicit routes win, so a test can opt into an authenticated session
    // via an /auth/me entry; everyone else keeps the signed-out default.
    for (const [needle, response] of extraRoutes) {
      if (target.includes(needle)) return Promise.resolve(response);
    }
    if (target.includes('/auth/me') || target.includes('/auth/refresh')) {
      return Promise.resolve(jsonResponse(401, unauthorized));
    }
    return Promise.reject(new Error(`unexpected fetch: ${target}`));
  });
}

function renderCreate() {
  return render(
    <AuthProvider>
      <MemoryRouter initialEntries={['/notes/new']}>
        <Routes>
          <Route path="/notes/new" element={<NoteEditorPage />} />
          <Route path="/notes" element={<p>Notes list</p>} />
        </Routes>
      </MemoryRouter>
    </AuthProvider>,
  );
}

function renderDetail(path = '/notes/n1') {
  return render(
    <AuthProvider>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/notes/new" element={<NoteEditorPage />} />
          <Route path="/notes/:id" element={<NoteEditorPage />} />
          <Route path="/notes" element={<p>Notes list</p>} />
        </Routes>
      </MemoryRouter>
    </AuthProvider>,
  );
}

afterEach(() => {
  delete globalThis.fetch;
  io.mockReset();
});

describe('note editor - create', () => {
  it('blocks an empty title without calling the API', async () => {
    globalThis.fetch = makeFetch([]);

    renderCreate();
    expect(await screen.findByRole('heading', { name: 'New note' })).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Create note' }));

    expect(await screen.findByText('Title must be at least 1 character')).toBeInTheDocument();
    // Bootstrap posts to /auth/refresh, so scope the check to note creation.
    const posted = globalThis.fetch.mock.calls.some(
      ([url, init]) => init && init.method === 'POST' && String(url).includes('/notes'),
    );
    expect(posted).toBe(false);
  });

  it('posts the note with doc-shaped content and tags, then returns to the list', async () => {
    globalThis.fetch = makeFetch([
      [
        '/notes',
        Promise.resolve(
          jsonResponse(201, {
            success: true,
            data: { note: { id: 'n9', title: 'Meeting notes' } },
          }),
        ),
      ],
    ]);

    renderCreate();
    await userEvent.type(screen.getByLabelText('Title'), 'Meeting notes');
    await userEvent.type(screen.getByLabelText('Content'), 'Discuss roadmap');
    await userEvent.type(screen.getByLabelText('Tags'), 'work, planning, Work');
    await userEvent.click(screen.getByRole('button', { name: 'Create note' }));

    // Create lands on the dashboard, not back on the editor.
    expect(await screen.findByText('Notes list')).toBeInTheDocument();

    const call = globalThis.fetch.mock.calls.find(
      ([url, init]) => init && init.method === 'POST' && String(url).includes('/notes'),
    );
    expect(call).toBeTruthy();
    const [url, init] = call;
    expect(String(url)).toBe('/api/v1/notes');
    expect(init.credentials).toBe('include');
    expect(init.headers['X-Requested-With']).toBe('notes-app');

    const body = JSON.parse(init.body);
    expect(body.title).toBe('Meeting notes');
    expect(body.content).toEqual({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Discuss roadmap' }] }],
    });
    // Case-insensitive dedupe keeps the first spelling.
    expect(body.tags).toEqual(['work', 'planning']);
    expect(body.isPinned).toBe(false);
  });
});

describe('note editor - detail and edit', () => {
  it('loads the note into the form and PATCHes only what changed', async () => {
    // One handler serves both GET and PATCH: the response is a valid note
    // envelope either way, and the assertions inspect the request itself.
    globalThis.fetch = makeFetch([
      [
        '/notes/n1',
        Promise.resolve(jsonResponse(200, { success: true, data: { note: storedNote } })),
      ],
    ]);

    renderDetail();

    const titleInput = await screen.findByLabelText('Title');
    await waitFor(() => expect(titleInput).toHaveValue('Grocery list'));
    expect(screen.getByLabelText('Content')).toHaveValue('Weekly shop\nPantry restock');
    expect(screen.getByLabelText('Tags')).toHaveValue('home');
    expect(screen.getByLabelText(/Pin this note/)).toBeChecked();

    await userEvent.clear(titleInput);
    await userEvent.type(titleInput, 'Grocery list v2');
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => {
      const call = globalThis.fetch.mock.calls.find(([, init]) => init && init.method === 'PATCH');
      expect(call).toBeTruthy();
      const [url, init] = call;
      expect(String(url)).toBe('/api/v1/notes/n1');
      expect(init.headers['X-Requested-With']).toBe('notes-app');
      const body = JSON.parse(init.body);
      expect(body.title).toBe('Grocery list v2');
      expect(body.tags).toEqual(['home']);
      expect(body.isPinned).toBe(true);
      // Untouched content is not resent, so the stored doc survives.
      expect(body).not.toHaveProperty('content');
    });

    // A successful PATCH returns to the dashboard.
    expect(await screen.findByText('Notes list')).toBeInTheDocument();
  });

  it('includes content in PATCH only when the editor changed', async () => {
    globalThis.fetch = makeFetch([
      [
        '/notes/n1',
        Promise.resolve(jsonResponse(200, { success: true, data: { note: storedNote } })),
      ],
    ]);

    renderDetail();
    const content = await screen.findByLabelText('Content');
    await waitFor(() => expect(content).toHaveValue('Weekly shop\nPantry restock'));

    await userEvent.clear(content);
    await userEvent.type(content, 'Weekly shop and more');
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => {
      const call = globalThis.fetch.mock.calls.find(([, init]) => init && init.method === 'PATCH');
      expect(call).toBeTruthy();
      const body = JSON.parse(call[1].body);
      expect(body.title).toBe('Grocery list');
      expect(body.content).toEqual({
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Weekly shop and more' }] }],
      });
    });
    expect(await screen.findByText('Notes list')).toBeInTheDocument();
  });

  it('shows the friendly 404 state for a missing or foreign note', async () => {
    globalThis.fetch = makeFetch([
      [
        '/notes/nope',
        Promise.resolve(
          jsonResponse(404, {
            success: false,
            error: { code: 'NOT_FOUND', message: 'Note not found' },
          }),
        ),
      ],
    ]);

    renderDetail('/notes/nope');

    expect(await screen.findByRole('heading', { name: 'Note not found' })).toBeInTheDocument();
    expect(screen.getByText(/belongs to another account/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to notes' })).toHaveAttribute('href', '/notes');
  });
});

describe('note editor - realtime events', () => {
  it('offers a calm reload when the open note changes in another session', async () => {
    io.mockImplementation(() => makeFakeSocket());
    const remoteNote = {
      ...storedNote,
      title: 'Grocery list v3',
      updatedAt: '2026-11-03T11:00:00.000Z',
    };
    let noteGets = 0;
    globalThis.fetch = jest.fn((url) => {
      const target = String(url);
      if (target.includes('/auth/me')) {
        return Promise.resolve(jsonResponse(200, { success: true, data: { user: sessionUser } }));
      }
      if (target.includes('/notes/n1')) {
        noteGets += 1;
        const note = noteGets === 1 ? storedNote : remoteNote;
        return Promise.resolve(jsonResponse(200, { success: true, data: { note } }));
      }
      return Promise.reject(new Error(`unexpected fetch: ${target}`));
    });

    renderDetail();

    const titleInput = await screen.findByLabelText('Title');
    await waitFor(() => expect(titleInput).toHaveValue('Grocery list'));
    await waitFor(() => expect(io).toHaveBeenCalledTimes(1));

    // Someone else's write: a different updatedAt than the loaded note.
    lastSocket().fire('note:updated', remoteNote);

    expect(
      await screen.findByText('This note was changed in another session.'),
    ).toBeInTheDocument();
    // The form is left exactly as it was until the reader chooses to reload.
    expect(screen.getByLabelText('Title')).toHaveValue('Grocery list');

    await userEvent.click(screen.getByRole('button', { name: 'Reload note' }));

    expect(await screen.findByDisplayValue('Grocery list v3')).toBeInTheDocument();
    expect(screen.queryByText('This note was changed in another session.')).not.toBeInTheDocument();
    expect(noteGets).toBe(2);
  });

  it('stays quiet when the user’s own save echoes back over the socket', async () => {
    io.mockImplementation(() => makeFakeSocket());
    // Hold the PATCH open so the echo can arrive while the save is in flight
    // - that is exactly when savingRef has to suppress the banner.
    let resolvePatch;
    const patchGate = new Promise((resolve) => {
      resolvePatch = resolve;
    });
    globalThis.fetch = jest.fn((url, init) => {
      const target = String(url);
      if (init && init.method === 'PATCH') return patchGate;
      if (target.includes('/auth/me')) {
        return Promise.resolve(jsonResponse(200, { success: true, data: { user: sessionUser } }));
      }
      if (target.includes('/notes/n1')) {
        return Promise.resolve(jsonResponse(200, { success: true, data: { note: storedNote } }));
      }
      return Promise.reject(new Error(`unexpected fetch: ${target}`));
    });

    renderDetail();

    const titleInput = await screen.findByLabelText('Title');
    await waitFor(() => expect(titleInput).toHaveValue('Grocery list'));
    await waitFor(() => expect(io).toHaveBeenCalledTimes(1));

    await userEvent.clear(titleInput);
    await userEvent.type(titleInput, 'Grocery list v2');
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() =>
      expect(globalThis.fetch.mock.calls.some(([, init]) => init && init.method === 'PATCH')).toBe(
        true,
      ),
    );

    // The server echoes the write to the author's own room with a fresh
    // updatedAt while the PATCH is still in flight: no banner, no reload.
    lastSocket().fire('note:updated', {
      ...storedNote,
      title: 'Grocery list v2',
      updatedAt: '2026-11-09T10:00:00.000Z',
    });
    expect(screen.queryByText('This note was changed in another session.')).not.toBeInTheDocument();

    resolvePatch(
      jsonResponse(200, {
        success: true,
        data: { note: { ...storedNote, title: 'Grocery list v2' } },
      }),
    );
    // Save succeeded: straight back to the dashboard, still no banner.
    expect(await screen.findByText('Notes list')).toBeInTheDocument();
    expect(screen.queryByText('This note was changed in another session.')).not.toBeInTheDocument();
  });

  it('leaves for the list with a notice when the note is deleted elsewhere', async () => {
    io.mockImplementation(() => makeFakeSocket());
    globalThis.fetch = makeFetch([
      ['/auth/me', jsonResponse(200, { success: true, data: { user: sessionUser } })],
      ['/notes/n1', jsonResponse(200, { success: true, data: { note: storedNote } })],
    ]);

    function NoticeProbe() {
      const location = useLocation();
      const notice = location.state && location.state.notice;
      return <p>{notice ? `List notice: ${notice}` : 'Notes list'}</p>;
    }

    render(
      <AuthProvider>
        <MemoryRouter initialEntries={['/notes/n1']}>
          <Routes>
            <Route path="/notes/:id" element={<NoteEditorPage />} />
            <Route path="/notes" element={<NoticeProbe />} />
          </Routes>
        </MemoryRouter>
      </AuthProvider>,
    );

    const titleInput = await screen.findByLabelText('Title');
    await waitFor(() => expect(titleInput).toHaveValue('Grocery list'));
    await waitFor(() => expect(io).toHaveBeenCalledTimes(1));

    lastSocket().fire('note:deleted', { id: 'n1' });

    expect(
      await screen.findByText(/List notice: That note was deleted in another session\./),
    ).toBeInTheDocument();
    // The editor is gone: no dead form left behind.
    expect(screen.queryByLabelText('Title')).not.toBeInTheDocument();
  });
});
