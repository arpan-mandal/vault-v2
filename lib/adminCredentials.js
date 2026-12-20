'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const readline = require('node:readline');
const { Writable } = require('node:stream');
const dotenv = require('dotenv');

const fingerprintKey = 'VAULT_GENERATED_ADMIN';
const legacyPassword = 'changeme';

function randomPassword() {
  return crypto.randomBytes(24).toString('base64url');
}

function fingerprint(username, password) {
  return crypto.createHash('sha256').update(JSON.stringify([username, password])).digest('hex');
}

function encodeEnvValue(value) {
  for (const quote of ["'", '`', '"']) {
    if (!value.includes(quote) && (quote !== '"' || !/\\[nr]/.test(value)) && !value.endsWith('\\')) {
      return quote + value + quote;
    }
  }
  throw new Error('Use a value representable in .env without changing its meaning.');
}

function updateEnvFile(filename, updates) {
  const text = fs.existsSync(filename) ? fs.readFileSync(filename, 'utf8') : '';
  // Match whole dotenv assignments, including quoted multiline values.
  const assignment = /(?:^|(?<=\n))([ \t]*(?:export[ \t]+)?([\w.-]+)(?:[ \t]*=[ \t]*?|:[ \t]+)(?:[ \t]*'(?:\\'|[^'])*'|[ \t]*"(?:\\"|[^"])*"|[ \t]*`(?:\\`|[^`])*`|[^\r\n]*)[ \t]*(?:#[^\r\n]*)?(?:\r?\n|$))/gm;
  const otherSettings = text.replace(assignment, (line, _, key) => Object.hasOwn(updates, key) ? '' : line);
  const entries = Object.entries(updates).map(([key, value]) => `${key}=${encodeEnvValue(value)}\n`).join('');
  const contents = otherSettings && !otherSettings.endsWith('\n') ? otherSettings + '\n' + entries : otherSettings + entries;

  const parsed = dotenv.parse(contents);
  if (Object.entries(updates).some(([key, value]) => parsed[key] !== value) ||
      Object.entries(dotenv.parse(text)).some(([key, value]) => !Object.hasOwn(updates, key) && parsed[key] !== value)) {
    throw new Error('The update could not preserve the .env values.');
  }

  const temporary = fs.mkdtempSync(path.join(path.dirname(filename), '.vault-env-'));
  try {
    const next = path.join(temporary, 'env');
    fs.writeFileSync(next, contents, { mode: 0o600, flag: 'wx' });
    fs.renameSync(next, filename);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

function initializeAdminCredentials(filename, env = process.env) {
  const firstRun = !fs.existsSync(filename);
  const file = firstRun ? {} : dotenv.parse(fs.readFileSync(filename));
  const legacyConfig = !Object.hasOwn(file, fingerprintKey);
  let username = (legacyConfig ? env.ADMIN_USERNAME : undefined) || file.ADMIN_USERNAME || 'admin';
  let password = (legacyConfig ? env.ADMIN_PASSWORD : undefined) || file.ADMIN_PASSWORD;
  if (firstRun && !env.ADMIN_USERNAME) username = 'admin-' + crypto.randomBytes(3).toString('hex');
  let generated = file[fingerprintKey] || '';
  if (!password || password === legacyPassword) {
    password = randomPassword();
    generated = fingerprint(username, password);
  }

  const sessionSecret = env.SESSION_SECRET || file.SESSION_SECRET || crypto.randomBytes(48).toString('hex');
  const updates = firstRun ? { PORT: '3000', MAX_FILE_SIZE: '5368709120' } : {};
  if (file.ADMIN_USERNAME !== username) updates.ADMIN_USERNAME = username;
  if (file.ADMIN_PASSWORD !== password) updates.ADMIN_PASSWORD = password;
  if (file.SESSION_SECRET !== sessionSecret && (!env.SESSION_SECRET || !file.SESSION_SECRET)) updates.SESSION_SECRET = sessionSecret;
  if (file[fingerprintKey] !== generated) updates[fingerprintKey] = generated;
  if (Object.keys(updates).length) updateEnvFile(filename, updates);

  const credentials = {
    username,
    password,
    revision: 0,
    showGenerated: generated === fingerprint(username, password),
    set(key, value) {
      if (value === credentials[key]) return false;
      const setting = key === 'username' ? 'ADMIN_USERNAME' : 'ADMIN_PASSWORD';
      updateEnvFile(filename, { [setting]: value, [fingerprintKey]: '' });
      credentials[key] = value;
      credentials.revision++;
      credentials.showGenerated = false;
      return true;
    },
  };
  return { credentials, firstRun, sessionSecret };
}

function startAdminConsole(credentials, options = {}) {
  const input = options.input || process.stdin;
  const output = options.output || process.stdout;
  const usernameInUse = options.usernameInUse || (async () => false);
  const log = message => output.write(message + '\n');
  const terminalOutput = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const terminal = readline.createInterface({ input, output: terminalOutput, terminal: Boolean(input.isTTY), historySize: 0 });
  if (options.onInterrupt) terminal.on('SIGINT', options.onInterrupt);
  let pending = Promise.resolve();
  terminal.on('line', line => {
    pending = pending.then(async () => {
      if (!line.trim()) return;
      const command = line.trim().match(/^SET(password|username)\s+("(?:[^"\\]|\\.)*")$/i);
      if (!command) {
        log('Usage: SETpassword "new password" or SETusername "new-username"');
        return;
      }
      const key = command[1].toLowerCase();
      let value;
      try {
        value = JSON.parse(command[2]);
      } catch {
        log('Invalid quoted value. Use a quoted string.');
        return;
      }
      if (key === 'username' && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value)) {
        log('Username must contain 1–64 letters, numbers, dots, underscores or hyphens, and start with a letter or number.');
        return;
      }
      if (key === 'password' && (value.length < 12 || value.length > 128 || /[\x00-\x1f\x7f]/.test(value) || !value.trim())) {
        log('Password must contain 12–128 characters and no control characters.');
        return;
      }
      if (key === 'username' && value !== credentials.username && await usernameInUse(value)) {
        log('That username belongs to an existing Vault user.');
        return;
      }
      log(credentials.set(key, value) ? `Admin ${key} updated. Sign in again with the new credentials.` : `Admin ${key} already has that value.`);
    }).catch(() => log('Could not update the admin credentials. Check that the .env file is writable and the value can be represented in it.'));
  });
  return terminal;
}

module.exports = { initializeAdminCredentials, startAdminConsole };
