# Vault key placement (DKG Sidekick)

`packages/daemon/src/vault.ts` encrypts the DKG Sidekick daemon's saved secrets (AI API key, Wiki token, team passphrase, actor keys, recovery phrases in older databases) with AES-256-GCM. This page describes where its 256-bit key lives (#20) and why.

## Where the key is

| Platform | Store | How the daemon reaches it |
| :--- | :--- | :--- |
| Windows | DPAPI, CurrentUser scope, with fixed app entropy | `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand <fixed script>`. The secret is passed on stdin and returned on stdout. The protected blob is `%LOCALAPPDATA%\org.origintrail.dkgmini-keys\<storeId>.vault-key.dpapi` (outside both the `%LOCALAPPDATA%\DKG Mini` install folder and the `%LOCALAPPDATA%\org.origintrail.dkgmini` data folder). |
| macOS | Login Keychain, generic password, service `dkg-mini`, account `<storeId>/vault-key` | `/usr/bin/security find-generic-password -w` reads it. Writes use `security -i` with the command on stdin, so the secret is never in a process argument list. |
| Linux and other Unix | freedesktop Secret Service (GNOME Keyring, KWallet, KeePassXC), attributes `service=dkg-mini`, `username=<storeId>/vault-key` | A small D-Bus client with no dependencies (`keystore/secret-service.ts`). It runs in a child Node process (`process.execPath -e …`, synchronous), uses a DH-encrypted session like libsecret, and passes the secret over stdin and stdout. |
| Fallback | File `<storeId>.vault-key.key`, directory mode 0700, file mode 0600 | Used only when the OS store cannot be used in this session, for example on a headless server without a D-Bus session or a keyring without a default collection. The key directory is `$XDG_STATE_HOME/dkg-mini/keys`, `~/Library/Application Support/DKG Mini/keys` or `%LOCALAPPDATA%\org.origintrail.dkgmini-keys`, never the data directory (or, on Windows, the `%LOCALAPPDATA%\DKG Mini` install folder). |

Settings:
- `DKG_MINI_KEY_STORE=auto` (default): OS store, then the file.
- `DKG_MINI_KEY_STORE=os`: never fall back to a file.
- `DKG_MINI_KEY_STORE=file`: the file only, for servers and tests.
- `DKG_MINI_KEY_DIR`: moves the key directory.

The mode controls only where a **new** key goes. A key that already exists is always read from the store the marker names.

The data directory holds only `key-store.json`:

```json
{ "version": 1, "storeId": "<uuid>", "secrets": { "vault-key": { "backend": "secret-service", "check": "<22 chars>", "updatedAt": "…" } } }
```

- `storeId` names the key in the store. A data directory that is moved or copied to another place on the same account still finds its key.
- `check` is HMAC-SHA256(key, fixed label), truncated. It tells the right key from a wrong one without revealing the key.

`GET /api/health` returns `vaultKey: { state, backend, protectedByOs, outsideDataDir, summary }`. The daemon logs a warning at start when the key is in the fallback file, still in the legacy file, or locked.

## Threat model

Protected:
- **A copy of the data directory alone.** Backups, cloud-synced folders, a copied disk, or another OS account that can read the data folder (the Windows NTFS case of #20/#49) get ciphertext without a key. The test `vault-key-placement.test.ts` and the acceptance run try every file and every 32-byte window of every file in such a copy as the key, and none decrypts.
- **DPAPI blobs and Keychain or keyring items copied to another account or machine.** The OS refuses to unlock them there.

Not protected (no app vault can do this):
- Code that runs as the same user while that user is logged in. It can ask the store just like the daemon does. On Linux any process in the session can call the Secret Service, on Windows any process of the user can call DPAPI, and on macOS a process may get the item after a Keychain prompt.
- Administrators or root on the machine.
- The fallback file: anyone who can read both the data directory and the key directory as the user. The health state and the log say when this applies.

## Migration and crash safety

On the first start with this code, an existing `<dataDir>/local-vault.key` is handled in this order:
1. Write `key-store.json` naming the target store, the new `storeId` and the key's check value.
2. Store the key in the OS store.
3. Read it back. Check that it is byte-equal and that a value sealed with the old key opens with the stored one.
4. Overwrite `local-vault.key` with zeros, then delete it.

A stop at any point loses nothing:
- Stopped before step 2 finished: the next start finds the marker and a legacy file whose check matches, and redoes steps 2–4.
- Stopped after step 2 but before step 4: the next start reads the key from the store, sees the matching legacy file and finishes step 4.
- If no store works, the vault keeps using the legacy file for this run, says so in the health state, and tries again on the next start.

A new key is stored and read back first. The marker is written only after that, so a stop in between leaves an unused store item and no encrypted data under it.

A key first placed in the fallback file moves into the OS store on a later start where the store works. That move never shows an unlock prompt.

If the marker names a store that cannot be read now, or the store returns a key whose check does not match, the vault is `locked`:
- `encrypt` and `decrypt` throw `VaultLockedError`.
- Nothing is re-keyed or overwritten.

Unlock the keyring, or run on the right account, and restart. To give up the old secrets on purpose, delete `key-store.json` and enter them again. A new key is created on the next start.

## Reusing it for other secrets

`keystore/slot.ts` (`openSecretSlot`) is generic: one named secret per purpose, the same marker file, the same migration rules. The device token from PR #198 (`<dataDir>/device-token`, 0600, the same NTFS weakness) can use it as `purpose: 'device-token'` with `legacyFile: 'device-token'`. That follow-up also needs every reader of the token to get it from the store instead of the file:
- the desktop shell, which today reads `connection.json`;
- the Vite dev proxy;
- the MCP stdio bridge (`mcp/stdio.ts`).

`connection.json` must then stop carrying the token, or carry only a reference to it.
