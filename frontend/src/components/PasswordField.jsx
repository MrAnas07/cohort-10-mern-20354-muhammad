import { useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';

// Labeled password input with an icon show/hide toggle. Error text is wired
// to the input through aria-describedby for screen readers, and the toggle
// carries its own aria-label so it never reads as an unnamed button.
export default function PasswordField({ id, label, value, onChange, error, autoComplete }) {
  const [revealed, setRevealed] = useState(false);

  return (
    <div className="field">
      <label className="label" htmlFor={id}>
        {label}
      </label>
      <div className="input-with-action">
        <input
          className="input"
          id={id}
          name={id}
          type={revealed ? 'text' : 'password'}
          autoComplete={autoComplete}
          value={value}
          onChange={onChange}
          aria-invalid={error ? 'true' : undefined}
          aria-describedby={error ? `${id}-error` : undefined}
        />
        <button
          className="btn btn-quiet btn-inline password-toggle"
          type="button"
          aria-label={revealed ? 'Hide password' : 'Show password'}
          onClick={() => setRevealed((current) => !current)}
        >
          {revealed ? (
            <EyeOff size={16} aria-hidden="true" />
          ) : (
            <Eye size={16} aria-hidden="true" />
          )}
        </button>
      </div>
      {error && (
        <p className="field-error" id={`${id}-error`}>
          {error}
        </p>
      )}
    </div>
  );
}
