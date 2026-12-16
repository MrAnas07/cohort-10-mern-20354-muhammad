import { useRef, useState } from 'react';
import { EditorContent, useEditor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import {
  Bold,
  Heading1,
  Heading2,
  Heading3,
  Italic,
  Link,
  List,
  ListOrdered,
  RemoveFormatting,
} from 'lucide-react';
import { isSafeLinkHref } from '../lib/editorDoc';

// Rich text surface for note content. The schema is pinned to the backend
// whitelist (utils/editorContent.js): StarterKit ships strike, code marks,
// hard breaks and horizontal rules by default, and the API rejects all four,
// so they are disabled here rather than filtered on save. Headings stop at
// level 3 for the same reason.

const STARTER_KIT = StarterKit.configure({
  heading: { levels: [1, 2, 3] },
  strike: false,
  code: false,
  hardBreak: false,
  horizontalRule: false,
  link: {
    openOnClick: false,
    protocols: ['http', 'https', 'mailto'],
  },
});

function ToolbarButton({ label, active, disabled, onClick, children }) {
  return (
    <button
      className="editor-btn"
      type="button"
      aria-label={label}
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
    >
      <span aria-hidden="true">{children}</span>
    </button>
  );
}

function ToolbarSeparator() {
  return <span className="toolbar-separator" aria-hidden="true" />;
}

export default function RichTextEditor({
  initialContent,
  labelId,
  control,
  invalid,
  describedBy,
  onDirtyChange,
}) {
  const [linkError, setLinkError] = useState('');
  // Post-load document as a ref so both the parent's isDirty() check and the
  // toolbar's live dirty signal compare against the same snapshot.
  const initialJsonRef = useRef(null);

  const editor = useEditor({
    // Created in an effect rather than during render: onCreate then runs
    // outside the render phase, and the parent only ever touches a ref.
    immediatelyRender: false,
    extensions: [STARTER_KIT],
    content: initialContent || '',
    onCreate: ({ editor: created }) => {
      // Capture the post-load (normalized) JSON once, so an untouched editor
      // compares equal at save time and PATCH skips the content field.
      initialJsonRef.current = JSON.stringify(created.getJSON());
      control.current = {
        getJSON: () => created.getJSON(),
        isDirty: () => JSON.stringify(created.getJSON()) !== initialJsonRef.current,
        markClean: () => {
          initialJsonRef.current = JSON.stringify(created.getJSON());
        },
      };
    },
    onUpdate: ({ editor: updated }) => {
      // Live "unsaved changes" signal for the action bar; undoing back to the
      // loaded document reports clean again.
      if (typeof onDirtyChange === 'function') {
        onDirtyChange(JSON.stringify(updated.getJSON()) !== initialJsonRef.current);
      }
    },
    editorProps: {
      attributes: {
        id: 'note-content',
        role: 'textbox',
        'aria-multiline': 'true',
        'aria-labelledby': labelId,
        ...(invalid ? { 'aria-invalid': 'true' } : {}),
        ...(describedBy ? { 'aria-describedby': describedBy } : {}),
      },
    },
  });

  function handleLink() {
    if (!editor) return;
    setLinkError('');

    if (editor.isActive('link')) {
      editor.chain().focus().extendMarkRange('link').unsetLink().run();
      return;
    }

    const answer = window.prompt('Link URL', 'https://');
    if (answer === null) return;
    const href = answer.trim();
    if (!href) return;
    if (!isSafeLinkHref(href)) {
      setLinkError('Links must start with http://, https:// or mailto:.');
      return;
    }

    const { from, to } = editor.state.selection;
    if (from === to) {
      // Nothing selected: insert the URL as the link text.
      editor
        .chain()
        .focus()
        .insertContent([{ type: 'text', text: href, marks: [{ type: 'link', attrs: { href } }] }])
        .run();
    } else {
      editor.chain().focus().extendMarkRange('link').setLink({ href }).run();
    }
  }

  return (
    <div className="editor-shell">
      <div className="editor-toolbar" role="group" aria-label="Formatting">
        <ToolbarButton
          label="Bold"
          active={editor?.isActive('bold')}
          disabled={!editor}
          onClick={() => editor.chain().focus().toggleBold().run()}
        >
          <Bold size={15} />
        </ToolbarButton>
        <ToolbarButton
          label="Italic"
          active={editor?.isActive('italic')}
          disabled={!editor}
          onClick={() => editor.chain().focus().toggleItalic().run()}
        >
          <Italic size={15} />
        </ToolbarButton>

        <ToolbarSeparator />

        <ToolbarButton
          label="Heading 1"
          active={editor?.isActive('heading', { level: 1 })}
          disabled={!editor}
          onClick={() => editor.chain().focus().toggleHeading({ level: 1 }).run()}
        >
          <Heading1 size={15} />
        </ToolbarButton>
        <ToolbarButton
          label="Heading 2"
          active={editor?.isActive('heading', { level: 2 })}
          disabled={!editor}
          onClick={() => editor.chain().focus().toggleHeading({ level: 2 }).run()}
        >
          <Heading2 size={15} />
        </ToolbarButton>
        <ToolbarButton
          label="Heading 3"
          active={editor?.isActive('heading', { level: 3 })}
          disabled={!editor}
          onClick={() => editor.chain().focus().toggleHeading({ level: 3 }).run()}
        >
          <Heading3 size={15} />
        </ToolbarButton>

        <ToolbarSeparator />

        <ToolbarButton
          label="Bulleted list"
          active={editor?.isActive('bulletList')}
          disabled={!editor}
          onClick={() => editor.chain().focus().toggleBulletList().run()}
        >
          <List size={15} />
        </ToolbarButton>
        <ToolbarButton
          label="Numbered list"
          active={editor?.isActive('orderedList')}
          disabled={!editor}
          onClick={() => editor.chain().focus().toggleOrderedList().run()}
        >
          <ListOrdered size={15} />
        </ToolbarButton>

        <ToolbarSeparator />

        <ToolbarButton
          label={editor?.isActive('link') ? 'Remove link' : 'Add link'}
          active={editor?.isActive('link')}
          disabled={!editor}
          onClick={handleLink}
        >
          <Link size={15} />
        </ToolbarButton>
        <ToolbarButton
          label="Clear formatting"
          disabled={!editor}
          onClick={() => editor.chain().focus().unsetAllMarks().clearNodes().run()}
        >
          <RemoveFormatting size={15} />
        </ToolbarButton>
      </div>

      {linkError && (
        <p className="field-error editor-link-error" role="alert">
          {linkError}
        </p>
      )}

      <EditorContent editor={editor} />
    </div>
  );
}
