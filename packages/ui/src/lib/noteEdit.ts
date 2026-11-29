// SPDX-License-Identifier: GPL-3.0-or-later
/** A hand edit in progress (#185). `fromTitle`/`fromBody` are what the note held when it began. */
export interface NoteEdit {
  title: string;
  body: string;
  fromTitle: string;
  fromBody: string;
}

export type NoteEditResult =
  | { kind: 'unchanged' }
  | { kind: 'invalid'; reason: string }
  | { kind: 'save'; patch: { title?: string; body?: string } };

const firstLine = (text: string) => text.trim().split(/\r?\n/)[0]?.trim() ?? '';

/** The title the daemon derives from a typed note: its first line, shortened. */
function derivedTitle(body: string): string {
  const line = firstLine(body);
  return line.length <= 96 ? line : `${line.slice(0, 93).trim()}...`;
}

/** Sends only what the user changed, so other fields are not overwritten. */
export function noteEditPatch(
  note: { title: string; body: string },
  edit: NoteEdit,
): NoteEditResult {
  const bodyChanged = edit.body !== edit.fromBody;
  let title = edit.title.trim();
  // A title that was just the first line keeps following it unless it was edited itself.
  const followsBody = edit.fromTitle === derivedTitle(edit.fromBody);
  if (bodyChanged && followsBody && edit.title === edit.fromTitle) {
    title = derivedTitle(edit.body) || title;
  }
  if (!title) title = derivedTitle(edit.body);
  if (!title) return { kind: 'invalid', reason: 'A note needs a title or some text.' };

  const patch: { title?: string; body?: string } = {};
  if (title.slice(0, 200) !== edit.fromTitle) patch.title = title.slice(0, 200);
  if (bodyChanged) patch.body = edit.body;
  if (patch.title === note.title) delete patch.title;
  if (patch.body === note.body) delete patch.body;
  return Object.keys(patch).length === 0 ? { kind: 'unchanged' } : { kind: 'save', patch };
}
