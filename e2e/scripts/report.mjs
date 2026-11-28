// SPDX-License-Identifier: GPL-3.0-or-later
// Writes artifacts/summary.md and returns the number of problems the test runner cannot see.
import fs from 'node:fs';
import path from 'node:path';

export function summarize({ e2eDir, artifacts, realNode, full, suites, seconds }) {
  const rowDir = path.join(artifacts, 'rows');
  const rows = fs.existsSync(rowDir)
    ? fs.readdirSync(rowDir).flatMap((f) => fs.readFileSync(path.join(rowDir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)))
    : [];
  const registry = JSON.parse(fs.readFileSync(path.join(e2eDir, 'known-failures.json'), 'utf8'));
  let vitest = {};
  try {
    vitest = JSON.parse(fs.readFileSync(path.join(artifacts, 'vitest.json'), 'utf8'));
  } catch {
    // the runner failed before writing its report; its exit code already fails the run
  }

  const problems = [];
  if (!rows.length && suites.some((s) => s !== 'meta')) problems.push('no rows were recorded');
  const seen = new Map();
  for (const r of rows) seen.set(r.id, (seen.get(r.id) ?? 0) + 1);
  for (const [id, n] of seen) if (n > 1) problems.push(`row id used ${n} times: ${id}`);
  if (full) {
    // In a real-node run the api and ui suites do not run, so their entries cannot be checked.
    const inScope = (id) => !realNode || /^(delivery|transport)\./.test(id);
    for (const id of Object.keys(registry.rows)) {
      if (inScope(id) && !seen.has(id)) problems.push(`known-failures.json lists a row that did not run: ${id} (renamed or removed? delete the entry)`);
    }
  }

  const by = (outcome) => rows.filter((r) => r.outcome === outcome).sort((a, b) => a.id.localeCompare(b.id));
  const counts = Object.fromEntries(['pass', 'expected-fail', 'skipped', 'failed', 'now-passing'].map((o) => [o, by(o).length]));
  const markerTests = (vitest.testResults ?? []).filter((f) => /[\\/]tests[\\/]meta[\\/]/.test(f.name)).flatMap((f) => f.assertionResults);
  const transport = realNode ? 'REAL DKG node' : 'STAND-IN RELAY (not a DKG node: delivery rows prove daemon logic only)';
  const cell = (text) => String(text ?? '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').slice(0, 220);
  const issues = (list) => (list ?? []).map((n) => `#${n}`).join(' ');

  const lines = [
    '# DKG Mini end-to-end run',
    '',
    `- Transport: **${transport}**`,
    `- Suites: ${suites.join(', ')}${full ? ' (full run)' : ' (partial run: stale-entry check off)'}`,
    `- Time: ${seconds} s`,
    '',
    '| Passing | Expected to fail | Skipped | Failed | Now passing (remove marker) |',
    '|---|---|---|---|---|',
    `| ${counts.pass} | ${counts['expected-fail']} | ${counts.skipped} | ${counts.failed} | ${counts['now-passing']} |`,
    '',
    `Plus ${markerTests.filter((t) => t.status === 'passed').length}/${markerTests.length} tests of the expected-failure marker itself. Runner totals: ${vitest.numPassedTests ?? '?'} passed, ${vitest.numFailedTests ?? '?'} failed, ${vitest.numPendingTests ?? '?'} skipped.`,
  ];
  const head = lines.length;
  const table = (title, list, columns, render) => {
    if (list.length) lines.push('', `## ${title}`, '', `| ${columns.join(' | ')} |`, `|${columns.map(() => '---').join('|')}|`, ...list.map((r) => `| ${render(r).join(' | ')} |`));
  };
  table('Failed', [...by('failed'), ...by('now-passing')], ['Row', 'What happened'], (r) => [r.id, cell(r.why)]);
  table('Expected to fail', by('expected-fail'), ['Row', 'Waits on', 'Failed on'], (r) => [r.id, issues(r.waitsOn), cell(r.why)]);
  table('Skipped', by('skipped'), ['Row', 'Why'], (r) => [r.id, cell(r.why)]);
  if (problems.length) lines.push('', '## Suite problems', '', ...problems.map((p) => `- ${p}`));

  const text = `${lines.join('\n')}\n`;
  fs.writeFileSync(path.join(artifacts, 'summary.md'), text);
  fs.writeFileSync(path.join(artifacts, 'rows.json'), JSON.stringify(rows.sort((a, b) => a.id.localeCompare(b.id)), null, 1));
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
  console.log(`\n${lines.slice(0, head).join('\n')}`);
  for (const p of problems) console.error(`SUITE PROBLEM: ${p}`);
  console.log(`\nFull summary: ${path.join(artifacts, 'summary.md')}`);
  return problems.length;
}
