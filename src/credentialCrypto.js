'use strict';

// Authenticated encryption for the credential table only. API keys and other
// app settings deliberately do not pass through this module.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const VERSION = 1;
const MAGIC = Buffer.from('MCR1');
const KEY_FILE = 'credentials.key';
const HEADER_LENGTH = MAGIC.length + 1 + 32 + 12;
const TAG_LENGTH = 16;
const contexts = new WeakMap();

function storageError(cause) {
  return Object.assign(new Error('Could not access encrypted credentials. Check the app database and its credential key.'), {
    code: 'ECREDENTIALS', cause
  });
}

function fingerprint(key) {
  return crypto.createHash('sha256').update(key).digest();
}

function aad(service, account, keyId) {
  return Buffer.from(JSON.stringify(['mouaif-credential', VERSION, keyId.toString('base64'), service, account]));
}

function inspectKeyFile(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Credential key must be a regular file');
  if (process.platform !== 'win32' && (stat.mode & 0o077)) throw new Error('Credential key permissions must be owner-only');
  const key = fs.readFileSync(file);
  if (key.length !== 32) throw new Error('Credential key has an invalid length');
  return key;
}

function loadKey(home) {
  const file = path.join(home, KEY_FILE);
  try {
    return inspectKeyFile(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  // Publish only a complete key. link() is atomic and, unlike rename(), never
  // replaces a key another process may have created at the same time.
  const temporary = path.join(home, '.' + KEY_FILE + '.' + process.pid + '.' + crypto.randomBytes(8).toString('hex') + '.tmp');
  let fd;
  try {
    fd = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(fd, crypto.randomBytes(32));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.linkSync(temporary, file);
    try {
      const dirFd = fs.openSync(home, 'r');
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    } catch (error) {
      if (!['EINVAL', 'ENOTSUP', 'EISDIR', 'EPERM'].includes(error.code)) throw error;
    }
    return inspectKeyFile(file);
  } catch (error) {
    if (error.code === 'EEXIST') return inspectKeyFile(file);
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(temporary); } catch {}
  }
}

function encode(service, account, value, key) {
  if (typeof value !== 'string') throw new TypeError('Credential value must be a string');
  const keyId = fingerprint(key);
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aad(service, account, keyId));
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return Buffer.concat([MAGIC, Buffer.from([VERSION]), keyId, nonce, cipher.getAuthTag(), encrypted]);
}

function decode(service, account, envelope, key) {
  try {
    if (!Buffer.isBuffer(envelope) || envelope.length < HEADER_LENGTH + TAG_LENGTH
      || !envelope.subarray(0, MAGIC.length).equals(MAGIC) || envelope[MAGIC.length] !== VERSION) {
      throw new Error('Unsupported credential envelope');
    }
    const keyId = fingerprint(key);
    if (!envelope.subarray(MAGIC.length + 1, MAGIC.length + 33).equals(keyId)) throw new Error('Wrong credential key');
    const nonce = envelope.subarray(MAGIC.length + 33, HEADER_LENGTH);
    const tag = envelope.subarray(HEADER_LENGTH, HEADER_LENGTH + TAG_LENGTH);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAAD(aad(service, account, keyId));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(envelope.subarray(HEADER_LENGTH + TAG_LENGTH)), decipher.final()]).toString('utf8');
  } catch (error) {
    throw storageError(error);
  }
}

// The key is cached per DB handle, so closing and reopening settings also
// revalidates the key file. A missing key is never replaced when ciphertext
// already exists: doing so could destroy access to a restored database.
function context(db, home) {
  let entry = contexts.get(db);
  if (entry) return entry;
  try {
    const encrypted = !!db.prepare("SELECT 1 FROM credentials WHERE typeof(value) = 'blob' LIMIT 1").get();
    const keyPath = path.join(home, KEY_FILE);
    if (encrypted && !fs.existsSync(keyPath)) throw new Error('Encrypted credentials exist but the credential key is missing');
    const key = loadKey(home);
    entry = { key };
    contexts.set(db, entry);
    return entry;
  } catch (error) {
    throw storageError(error);
  }
}

function encrypt(db, home, service, account, value) {
  return encode(service, account, value, context(db, home).key);
}

function decrypt(db, home, service, account, value) {
  if (value === null) return null;
  if (Buffer.isBuffer(value)) return decode(service, account, value, context(db, home).key);
  // Plaintext is accepted only by migrate() while holding the startup write
  // lock. Serving it here would hide a concurrent/older plaintext writer.
  throw storageError(new Error('Unencrypted credential row; restart with the current version to migrate it'));
}

function migrate(db, home) {
  const { key } = context(db, home);
  const select = db.prepare('SELECT service, account, value, typeof(value) AS kind FROM credentials WHERE value IS NOT NULL');
  const update = db.prepare('UPDATE credentials SET value = ? WHERE service = ? AND account = ? AND value = ?');
  const transaction = db.transaction(() => {
    // SELECT must be inside IMMEDIATE: a row written after an earlier snapshot
    // would otherwise remain plaintext after the migration commits.
    const rows = select.all();
    for (const row of rows) {
      if (row.kind === 'text' && typeof row.value === 'string') {
        const result = update.run(encode(row.service, row.account, row.value, key), row.service, row.account, row.value);
        if (result.changes !== 1) throw new Error('Credential changed during encryption migration');
      } else if (row.kind === 'blob') {
        decode(row.service, row.account, row.value, key); // Validate before serving the DB.
      } else {
        throw new Error('Unsupported credential storage type');
      }
    }
  });
  try {
    // Do not VACUUM here: the app DB can be several GB and the host may not
    // have enough free space for a second copy. Logical encryption must not
    // make startup depend on a costly physical rewrite.
    transaction.immediate();
  } catch (error) {
    throw storageError(error);
  }
}

module.exports = { encrypt, decrypt, migrate, storageError, KEY_FILE };
