#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
//
// `dkg-mini-pair`: create a one-time pairing code for a phone or another browser (#6).
// Reads the local daemon's URL and install token from its connection file, so it only works
// for the OS user who runs the daemon. Usage:
//   dkg-mini-pair            create a code (valid 5 minutes, single use)
//   dkg-mini-pair --list     list paired devices
//   dkg-mini-pair --revoke <deviceId>

import { findConnection } from './device-auth.js';

async function main(argv: string[]): Promise<number> {
  const connection = findConnection();
  if (!connection) {
    console.error('dkg-mini-pair: no running DKG Mini daemon found (no connection file).');
    return 1;
  }
  const headers = { Authorization: `Bearer ${connection.token}`, 'Content-Type': 'application/json' };
  const base = connection.url.replace(/\/+$/, '');

  if (argv[0] === '--list') {
    const res = await fetch(`${base}/api/pairing/devices`, { headers });
    if (!res.ok) throw new Error(`daemon answered HTTP ${res.status}`);
    const { devices } = (await res.json()) as {
      devices: Array<{ id: string; name: string; origin: string | null; host: string | null; createdAt: string }>;
    };
    if (devices.length === 0) console.log('No paired devices.');
    for (const d of devices) {
      console.log(`${d.id}  ${d.name}  origin=${d.origin ?? '-'}  host=${d.host ?? '-'}  paired=${d.createdAt}`);
    }
    return 0;
  }

  if (argv[0] === '--revoke') {
    const id = argv[1];
    if (!id) {
      console.error('usage: dkg-mini-pair --revoke <deviceId>');
      return 2;
    }
    const res = await fetch(`${base}/api/pairing/devices/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers,
    });
    console.log(res.ok ? `Revoked ${id}.` : `Daemon answered HTTP ${res.status}.`);
    return res.ok ? 0 : 1;
  }

  const res = await fetch(`${base}/api/pairing/start`, { method: 'POST', headers, body: '{}' });
  if (!res.ok) throw new Error(`daemon answered HTTP ${res.status}`);
  const { code, expiresAt } = (await res.json()) as { code: string; expiresAt: string };
  console.log(`Pairing code: ${code}`);
  console.log(`Valid until ${expiresAt}, single use.`);
  console.log('On the other device open DKG Mini Settings, enter the daemon URL and this code as the token.');
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err) => {
    console.error(`dkg-mini-pair: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  },
);
