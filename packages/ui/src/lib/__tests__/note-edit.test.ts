// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { noteEditPatch } from '../noteEdit';

describe('editing a note by hand (#185)', () => {
  const edit = (title: string, body: string, fromTitle: string, fromBody: string) => ({
    title,
    body,
    fromTitle,
    fromBody,
  });

  it('keeps a first-line title following the text when only the text is edited', () => {
    const note = { title: 'Buy mlik', body: 'Buy mlik\nand bread' };
    expect(noteEditPatch(note, edit('Buy mlik', 'Buy milk\nand bread', note.title, note.body))).toEqual({
      kind: 'save',
      patch: { title: 'Buy milk', body: 'Buy milk\nand bread' },
    });
  });

  it('leaves a title of its own alone, and sends only what changed', () => {
    const note = { title: 'Shopping', body: 'mlik' };
    expect(noteEditPatch(note, edit('Shopping', 'milk', 'Shopping', 'mlik'))).toEqual({
      kind: 'save',
      patch: { body: 'milk' },
    });
    expect(noteEditPatch(note, edit('Groceries', 'mlik', 'Shopping', 'mlik'))).toEqual({
      kind: 'save',
      patch: { title: 'Groceries' },
    });
  });

  it('reports no change, and refuses an empty note', () => {
    const note = { title: 'a', body: 'a' };
    expect(noteEditPatch(note, edit('a', 'a', 'a', 'a'))).toEqual({ kind: 'unchanged' });
    // A cleared title is taken from the text; a blank note is refused.
    expect(noteEditPatch(note, edit('', 'new text', 'a', 'a'))).toEqual({
      kind: 'save',
      patch: { title: 'new text', body: 'new text' },
    });
    expect(noteEditPatch(note, edit('  ', '  ', 'a', 'a'))).toMatchObject({ kind: 'invalid' });
    expect(noteEditPatch({ title: 'x', body: '' }, edit('', '', 'x', ''))).toMatchObject({ kind: 'invalid' });
  });
});
