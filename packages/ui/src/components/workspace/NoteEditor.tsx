// SPDX-License-Identifier: GPL-3.0-or-later
import type { KeyboardEvent } from 'react';
import type { NoteEdit } from '../../lib/noteEdit';

interface NoteEditorProps {
  edit: NoteEdit;
  saving: boolean;
  error: string | null;
  accentHex: string;
  onChange: (next: NoteEdit) => void;
  onSave: () => void;
  onCancel: () => void;
}

export function NoteEditor({ edit, saving, error, accentHex, onChange, onSave, onCancel }: NoteEditorProps) {
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      onSave();
    } else if (e.key === 'Escape') {
      // Escape would otherwise collapse the whole panel.
      e.preventDefault();
      e.stopPropagation();
      onCancel();
    }
  };
  const field =
    'w-full rounded-lg bg-[#111216] px-2.5 py-1.5 text-xs text-white transition-colors duration-150 focus:outline-none focus:ring-1';
  return (
    <div
      className="mt-2 flex flex-col gap-1.5 motion-safe:animate-[fade-in_140ms_ease-out]"
      data-testid="note-editor"
      onKeyDown={onKeyDown}
    >
      <input
        type="text"
        aria-label="Note title"
        value={edit.title}
        maxLength={200}
        readOnly={saving}
        onChange={(e) => onChange({ ...edit, title: e.target.value })}
        className={`${field} font-semibold`}
        style={{ border: `1px solid ${accentHex}45` }}
      />
      <textarea
        aria-label="Note text"
        autoFocus
        rows={Math.min(12, Math.max(3, edit.body.split('\n').length + 1))}
        value={edit.body}
        readOnly={saving}
        onChange={(e) => onChange({ ...edit, body: e.target.value })}
        className={`${field} resize-y leading-relaxed`}
        style={{ border: `1px solid ${accentHex}45` }}
      />
      {error && (
        <p
          role="alert"
          className="rounded-lg border border-amber-400/45 bg-amber-400/12 px-2 py-1.5 text-[11px] text-amber-200"
        >
          {error}
        </p>
      )}
      <div className="flex items-center justify-between gap-2">
        <span className="font-mono-axiom text-[9px] text-slate-400">
          Not saved until you press Save (Ctrl+Enter)
        </span>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={onCancel}
            disabled={saving}
            className="cursor-pointer rounded-lg bg-white/[0.08] px-2.5 py-1 text-[10px] font-semibold text-slate-200 transition-colors duration-150 hover:bg-white/[0.14] disabled:opacity-45"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onSave}
            disabled={saving}
            className="cursor-pointer rounded-lg px-2.5 py-1 text-[10px] font-bold text-slate-950 transition-[opacity,transform] duration-150 hover:brightness-105 active:scale-[0.98] disabled:cursor-wait disabled:opacity-60"
            style={{ background: accentHex }}
          >
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>
    </div>
  );
}
