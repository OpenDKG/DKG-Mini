import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export class LocalSecretVault {
  private readonly key: Buffer;

  constructor(dataDir: string) {
    if (dataDir === ':memory:') {
      this.key = crypto.randomBytes(32);
      return;
    }

    fs.mkdirSync(dataDir, { recursive: true });
    const keyPath = path.join(dataDir, 'local-vault.key');
    if (fs.existsSync(keyPath)) {
      const raw = fs.readFileSync(keyPath);
      if (raw.length === 32) {
        this.key = raw;
      } else {
        const asHex = raw.toString('utf8').trim();
        if (/^[0-9a-fA-F]{64}$/.test(asHex)) {
          this.key = Buffer.from(asHex, 'hex');
        } else {
          throw new Error(`Invalid local-vault.key length at ${keyPath}`);
        }
      }
    } else {
      this.key = crypto.randomBytes(32);
      fs.writeFileSync(keyPath, this.key, { mode: 0o600 });
      try {
        fs.chmodSync(keyPath, 0o600);
      } catch {
        // Best-effort permission setting on non-POSIX filesystems
      }
    }
  }

  public encrypt(plaintext: string): string {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${ciphertext.toString('base64')}`;
  }

  public decrypt(encoded: string): string {
    const parts = encoded.split(':');
    if (parts.length !== 4 || parts[0] !== 'v1') {
      throw new Error('Invalid encrypted secret envelope');
    }
    const iv = Buffer.from(parts[1], 'base64');
    const tag = Buffer.from(parts[2], 'base64');
    const ciphertext = Buffer.from(parts[3], 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  }
}
