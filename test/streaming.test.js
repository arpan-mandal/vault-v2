'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const { Readable } = require('stream');

const bcrypt = require('bcryptjs');
const { createVaultApp } = require('../server');
const { loadStreamingConfig } = require('../lib/config');
const { QuotaManager, INTERNAL_TEMP_DIR_NAME } = require('../lib/storage');

function createMockDb(initialSettings = {}, initialUsers = {}) {
  const settings = { ...initialSettings };
  const users = { ...initialUsers };
  return {
    async getSetting(key, fallback = null) {
      return Object.prototype.hasOwnProperty.call(settings, key) ? settings[key] : fallback;
    },
    async setSetting(key, value) {
      settings[key] = String(value);
    },
    async getAllSettings() {
      return { ...settings };
    },
    async createUser(username, passwordHash, permissions) {
      users[username] = { passwordHash, permissions, createdAt: new Date().toISOString() };
    },
    async getUser(username) {
      const u = users[username];
      return u ? { username, ...u } : null;
    },
    async listUsers() {
      return Object.keys(users).map((username) => ({
        username,
        permissions: users[username].permissions,
        createdAt: users[username].createdAt,
      }));
    },
    async deleteUser(username) {
      delete users[username];
    },
  };
}

async function startTestVault(opts = {}) {
  const rootDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'vault-v2-test-'));
  const uploadDir = path.join(rootDir, 'uploads');
  const tempDir = path.join(rootDir, 'temp');
  await fs.promises.mkdir(uploadDir, { recursive: true });
  await fs.promises.mkdir(tempDir, { recursive: true });

  if (typeof opts.beforeStart === 'function') {
    await opts.beforeStart({ rootDir, uploadDir, tempDir });
  }

  const db = opts.db || createMockDb(opts.settings || {});
  const config = loadStreamingConfig({
    MAX_FILE_SIZE: String(opts.maxFileSize || 200 * 1024 * 1024),
    STREAM_HIGH_WATER_MARK: String(opts.highWaterMark || 16384),
    X_ACCEL_REDIRECT: opts.xAccelEnabled ? 'true' : 'false',
    X_ACCEL_PREFIX: opts.xAccelPrefix || '/_vault_internal',
    TRUST_PROXY: opts.trustProxy || 'false',
  });

  const vault = createVaultApp({
    db,
    uploadDir,
    tempDir,
    config,
    adminUsername: 'admin',
    adminPassword: 'secret-password',
    sessionSecret: 'test-session-secret-0123456789abcdef',
  });

  const server = http.createServer(vault.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    rootDir,
    uploadDir,
    tempDir,
    stagingDir: vault.stagingDir,
    db,
    vault,
    server,
    baseUrl,
    port,
    async close() {
      vault.closeCleanup();
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
      await new Promise((resolve) => server.close(resolve));
      await fs.promises.rm(rootDir, { recursive: true, force: true });
    },
  };
}

function httpRequest(baseUrl, method, reqPath, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(reqPath, baseUrl);
    const finalHeaders = { ...headers };
    if (body !== null && (typeof body === 'string' || Buffer.isBuffer(body)) && finalHeaders['Content-Length'] === undefined) {
      finalHeaders['Content-Length'] = String(Buffer.byteLength(body));
    }
    const req = http.request(url, { method, headers: finalHeaders }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
    });
    req.on('error', reject);
    if (body !== null) {
      if (typeof body.pipe === 'function') {
        body.pipe(req);
      } else {
        req.end(body);
      }
    } else {
      req.end();
    }
  });
}

async function loginAs(baseUrl, username, password) {
  const payload = JSON.stringify({ username, password });
  const res = await httpRequest(baseUrl, 'POST', '/login', {
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload),
    },
    body: payload,
  });
  assert.equal(res.status, 200);
  const setCookie = res.headers['set-cookie'];
  assert.ok(setCookie && setCookie.length > 0);
  return setCookie[0].split(';')[0];
}

function streamMultipartUpload(baseUrl, cookie, {
  filename,
  sizeBytes,
  currentPath = '',
  fieldOrder = 'file-first',
  fillByte = 0x61,
  chunkSize = 16384,
}) {
  return new Promise((resolve, reject) => {
    const boundary = '----VaultBoundary' + crypto.randomBytes(8).toString('hex');
    const url = new URL('/upload', baseUrl);

    const fileHeader = Buffer.from(
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `Content-Type: application/octet-stream\r\n\r\n`
    );
    const pathPart = Buffer.from(
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="currentPath"\r\n\r\n` +
      `${currentPath}\r\n`
    );
    const crlf = Buffer.from('\r\n');
    const closing = Buffer.from(`--${boundary}--\r\n`);

    const totalLen =
      fieldOrder === 'path-first'
        ? pathPart.length + fileHeader.length + sizeBytes + crlf.length + closing.length
        : fileHeader.length + sizeBytes + crlf.length + pathPart.length + closing.length;

    let bodyStream = null;
    let gotResponse = false;

    const req = http.request(url, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Content-Length': String(totalLen),
      },
    }, (res) => {
      gotResponse = true;
      if (bodyStream && !bodyStream.destroyed) bodyStream.destroy();
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* ignore */ }
        resolve({ status: res.statusCode, headers: res.headers, body: text, json });
      });
    });
    req.on('error', (err) => {
      if (gotResponse && (err.code === 'EPIPE' || err.code === 'ECONNRESET')) {
        return;
      }
      reject(err);
    });

    async function* generateMultipartBody() {
      if (fieldOrder === 'path-first') {
        yield pathPart;
      }
      yield fileHeader;
      let remaining = sizeBytes;
      const pattern = Buffer.alloc(Math.min(chunkSize, Math.max(1, sizeBytes)), fillByte);
      while (remaining > 0) {
        const toSend = Math.min(remaining, pattern.length);
        yield toSend === pattern.length ? pattern : pattern.subarray(0, toSend);
        remaining -= toSend;
      }
      yield crlf;
      if (fieldOrder !== 'path-first') {
        yield pathPart;
      }
      yield closing;
    }

    bodyStream = Readable.from(generateMultipartBody());
    bodyStream.pipe(req);
  });
}

function streamDownloadToHash(baseUrl, reqPath, { cookie = null, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(reqPath, baseUrl);
    const reqHeaders = { ...headers };
    if (cookie) reqHeaders.Cookie = cookie;
    const req = http.request(url, { method: 'GET', headers: reqHeaders }, (res) => {
      const hash = crypto.createHash('sha256');
      let totalBytes = 0;
      res.on('data', (chunk) => {
        hash.update(chunk);
        totalBytes += chunk.length;
      });
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          totalBytes,
          sha256: hash.digest('hex'),
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

test('small and nested-folder multipart uploads match frontend field ordering (file before currentPath)', async () => {
  const ctx = await startTestVault();
  try {
    const cookie = await loginAs(ctx.baseUrl, 'admin', 'secret-password');

    const folderRes = await httpRequest(ctx.baseUrl, 'POST', '/create-folder', {
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPath: '', folderName: 'docs' }),
    });
    assert.equal(folderRes.status, 200);

    const up = await streamMultipartUpload(ctx.baseUrl, cookie, {
      filename: 'hello world.txt',
      sizeBytes: 4096,
      currentPath: 'docs',
      fieldOrder: 'file-first',
      fillByte: 0x42,
    });
    assert.equal(up.status, 200);
    assert.equal(up.json.success, true);
    assert.equal(up.json.file.name, 'hello_world.txt');
    assert.equal(up.json.file.path, 'docs/hello_world.txt');

    const stored = await fs.promises.readFile(path.join(ctx.uploadDir, 'docs', 'hello_world.txt'));
    assert.equal(stored.length, 4096);
    assert.ok(stored.every((b) => b === 0x42));

    // Verify no leftover temp files
    const tmpFiles = await fs.promises.readdir(ctx.stagingDir);
    assert.equal(tmpFiles.length, 0);
  } finally {
    await ctx.close();
  }
});

test('large streaming upload and download preserve exact SHA-256 without buffering', async () => {
  const ctx = await startTestVault({ highWaterMark: 16384 });
  try {
    const cookie = await loginAs(ctx.baseUrl, 'admin', 'secret-password');
    const sizeBytes = 40 * 1024 * 1024; // 40 MiB streaming test
    const fillByte = 0x7a;

    const expectedHash = crypto.createHash('sha256');
    const block = Buffer.alloc(65536, fillByte);
    for (let left = sizeBytes; left > 0; left -= block.length) {
      expectedHash.update(left >= block.length ? block : block.subarray(0, left));
    }
    const expectedSha = expectedHash.digest('hex');

    const up = await streamMultipartUpload(ctx.baseUrl, cookie, {
      filename: 'large-40mb.bin',
      sizeBytes,
      fillByte,
      chunkSize: 32768,
    });
    assert.equal(up.status, 200);
    assert.equal(up.json.file.size, sizeBytes);

    const dl = await streamDownloadToHash(ctx.baseUrl, '/download/large-40mb.bin', { cookie });
    assert.equal(dl.status, 200);
    assert.equal(dl.headers['content-length'], String(sizeBytes));
    assert.equal(dl.headers['accept-ranges'], 'bytes');
    assert.ok(dl.headers.etag);
    assert.ok(dl.headers['last-modified']);
    assert.equal(dl.totalBytes, sizeBytes);
    assert.equal(dl.sha256, expectedSha);
  } finally {
    await ctx.close();
  }
});

test('concurrent uploads with identical filenames never overwrite each other', async () => {
  const ctx = await startTestVault();
  try {
    const cookie = await loginAs(ctx.baseUrl, 'admin', 'secret-password');
    const count = 6;
    const sizeBytes = 256 * 1024;

    const results = await Promise.all(
      Array.from({ length: count }, (_, idx) =>
        streamMultipartUpload(ctx.baseUrl, cookie, {
          filename: 'duplicate.bin',
          sizeBytes,
          fillByte: 0x30 + idx,
        })
      )
    );

    for (const r of results) {
      assert.equal(r.status, 200);
      assert.equal(r.json.success, true);
    }

    const names = new Set(results.map((r) => r.json.file.name));
    assert.equal(names.size, count);

    const dirEntries = await fs.promises.readdir(ctx.uploadDir);
    assert.equal(dirEntries.length, count);

    // Every file must have uniform bytes from a single upload (no interleaving or overwriting)
    for (const entry of dirEntries) {
      const buf = await fs.promises.readFile(path.join(ctx.uploadDir, entry));
      assert.equal(buf.length, sizeBytes);
      assert.ok(buf.every((b) => b === buf[0]));
    }
  } finally {
    await ctx.close();
  }
});

test('concurrent downloads succeed with exact content integrity', async () => {
  const ctx = await startTestVault();
  try {
    const cookie = await loginAs(ctx.baseUrl, 'admin', 'secret-password');
    const fileSize = 2 * 1024 * 1024;
    const fileBuf = crypto.randomBytes(fileSize);
    const expectedSha = crypto.createHash('sha256').update(fileBuf).digest('hex');
    await fs.promises.writeFile(path.join(ctx.uploadDir, 'concurrent-dl.bin'), fileBuf);

    const downloads = await Promise.all(
      Array.from({ length: 8 }, () =>
        streamDownloadToHash(ctx.baseUrl, '/download/concurrent-dl.bin', { cookie })
      )
    );

    for (const dl of downloads) {
      assert.equal(dl.status, 200);
      assert.equal(dl.totalBytes, fileSize);
      assert.equal(dl.sha256, expectedSha);
    }
  } finally {
    await ctx.close();
  }
});

test('interrupted upload cleans up temp file, prevents partial destination, and releases quota', async () => {
  const ctx = await startTestVault({ settings: { total_space_mb: '5' } });
  try {
    const cookie = await loginAs(ctx.baseUrl, 'admin', 'secret-password');

    await new Promise((resolve) => {
      const boundary = '----AbortBoundary1234';
      const socket = net.connect(ctx.port, '127.0.0.1', () => {
        const headerPart =
          `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="file"; filename="aborted.bin"\r\n` +
          `Content-Type: application/octet-stream\r\n\r\n`;
        const reqHead =
          `POST /upload HTTP/1.1\r\n` +
          `Host: 127.0.0.1:${ctx.port}\r\n` +
          `Cookie: ${cookie}\r\n` +
          `Content-Type: multipart/form-data; boundary=${boundary}\r\n` +
          `Content-Length: 2000000\r\n\r\n` +
          headerPart;
        socket.write(reqHead);
        socket.write(Buffer.alloc(128 * 1024, 0x55));
        setTimeout(() => {
          socket.destroy();
        }, 40);
      });
      socket.on('close', resolve);
    });

    // Allow server cleanup tick to settle
    await new Promise((r) => setTimeout(r, 100));

    const uploadsEntries = await fs.promises.readdir(ctx.uploadDir);
    assert.equal(uploadsEntries.length, 0);
    const stagingEntries = await fs.promises.readdir(ctx.stagingDir);
    assert.equal(stagingEntries.length, 0);
    assert.equal(ctx.vault.quotaManager.totalReservedBytes, 0);

    // Subsequent upload up to quota must still succeed
    const okUp = await streamMultipartUpload(ctx.baseUrl, cookie, {
      filename: 'after-abort.bin',
      sizeBytes: 4 * 1024 * 1024,
    });
    assert.equal(okUp.status, 200);
  } finally {
    await ctx.close();
  }
});

test('interrupted download destroys read stream cleanly without crashing server', async () => {
  const ctx = await startTestVault({ highWaterMark: 8192 });
  try {
    const cookie = await loginAs(ctx.baseUrl, 'admin', 'secret-password');
    await fs.promises.writeFile(path.join(ctx.uploadDir, 'big-abort-dl.bin'), Buffer.alloc(8 * 1024 * 1024, 0x11));

    await new Promise((resolve, reject) => {
      const req = http.request(new URL('/download/big-abort-dl.bin', ctx.baseUrl), {
        method: 'GET',
        headers: { Cookie: cookie },
      }, (res) => {
        assert.equal(res.statusCode, 200);
        res.once('data', () => {
          req.destroy();
          resolve();
        });
      });
      req.on('error', (err) => {
        if (err.code === 'ECONNRESET') resolve();
        else reject(err);
      });
      req.end();
    });

    await new Promise((r) => setTimeout(r, 60));

    // Server must still serve subsequent requests normally
    const check = await httpRequest(ctx.baseUrl, 'GET', '/storage', { headers: { Cookie: cookie } });
    assert.equal(check.status, 200);
  } finally {
    await ctx.close();
  }
});

test('HTTP Range (206), 416 invalid range, HEAD, ETag/304, and Content-Disposition', async () => {
  const ctx = await startTestVault();
  try {
    const cookie = await loginAs(ctx.baseUrl, 'admin', 'secret-password');
    const content = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz');
    await fs.promises.writeFile(path.join(ctx.uploadDir, 'range sample.txt'), content);

    // HEAD request
    const headRes = await httpRequest(ctx.baseUrl, 'HEAD', '/download/range%20sample.txt', {
      headers: { Cookie: cookie },
    });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers['content-length'], String(content.length));
    assert.equal(headRes.headers['accept-ranges'], 'bytes');
    assert.match(headRes.headers['content-disposition'], /attachment; filename="range sample\.txt"/);
    assert.equal(headRes.body.length, 0);

    // Explicit byte range: 10-19
    const r1 = await httpRequest(ctx.baseUrl, 'GET', '/download/range%20sample.txt', {
      headers: { Cookie: cookie, Range: 'bytes=10-19' },
    });
    assert.equal(r1.status, 206);
    assert.equal(r1.headers['content-range'], `bytes 10-19/${content.length}`);
    assert.equal(r1.headers['content-length'], '10');
    assert.equal(r1.body.toString(), 'ABCDEFGHIJ');

    // Open-ended range: 52-
    const r2 = await httpRequest(ctx.baseUrl, 'GET', '/download/range%20sample.txt', {
      headers: { Cookie: cookie, Range: 'bytes=52-' },
    });
    assert.equal(r2.status, 206);
    assert.equal(r2.body.toString(), 'qrstuvwxyz');

    // Suffix range: -6
    const r3 = await httpRequest(ctx.baseUrl, 'GET', '/download/range%20sample.txt', {
      headers: { Cookie: cookie, Range: 'bytes=-6' },
    });
    assert.equal(r3.status, 206);
    assert.equal(r3.body.toString(), 'uvwxyz');

    // Out-of-bounds range -> 416
    const r416 = await httpRequest(ctx.baseUrl, 'GET', '/download/range%20sample.txt', {
      headers: { Cookie: cookie, Range: 'bytes=9999-10005' },
    });
    assert.equal(r416.status, 416);
    assert.equal(r416.headers['content-range'], `bytes */${content.length}`);

    // Conditional ETag -> 304
    const etag = headRes.headers.etag;
    const r304 = await httpRequest(ctx.baseUrl, 'GET', '/download/range%20sample.txt', {
      headers: { Cookie: cookie, 'If-None-Match': etag },
    });
    assert.equal(r304.status, 304);
    assert.equal(r304.body.length, 0);
  } finally {
    await ctx.close();
  }
});

test('quota enforcement blocks oversized uploads and concurrent quota exhaustion', async () => {
  const ctx = await startTestVault({ settings: { total_space_mb: '2' } }); // 2 MiB quota
  try {
    const cookie = await loginAs(ctx.baseUrl, 'admin', 'secret-password');

    // Single upload exceeding 2 MiB
    const over = await streamMultipartUpload(ctx.baseUrl, cookie, {
      filename: 'too-big.bin',
      sizeBytes: 3 * 1024 * 1024,
    });
    assert.equal(over.status, 400);
    assert.match(over.json.error, /storage space/i);

    // Ensure no file or temp file remained
    assert.equal((await fs.promises.readdir(ctx.uploadDir)).length, 0);
    assert.equal((await fs.promises.readdir(ctx.stagingDir)).length, 0);
    assert.equal(ctx.vault.quotaManager.totalReservedBytes, 0);

    // Two concurrent 1.5 MiB uploads (total 3 MiB > 2 MiB quota): at most 1 may succeed!
    const [u1, u2] = await Promise.all([
      streamMultipartUpload(ctx.baseUrl, cookie, { filename: 'c1.bin', sizeBytes: 1536 * 1024 }),
      streamMultipartUpload(ctx.baseUrl, cookie, { filename: 'c2.bin', sizeBytes: 1536 * 1024 }),
    ]);

    const statuses = [u1.status, u2.status];
    assert.ok(statuses.every((s) => s === 200 || s === 400));
    assert.ok(statuses.filter((s) => s === 200).length <= 1);

    const storage = await ctx.vault.quotaManager.getStorageInfo({ refresh: true });
    assert.ok(storage.used <= 2 * 1024 * 1024);
  } finally {
    await ctx.close();
  }
});

test('disk-full (ENOSPC) simulation cleans up temp files and releases quota', async () => {
  const ctx = await startTestVault();
  const origOpen = fs.promises.open;
  try {
    const cookie = await loginAs(ctx.baseUrl, 'admin', 'secret-password');

    fs.promises.open = async function patchedOpen(targetPath, flags, mode) {
      const handle = await origOpen.call(this, targetPath, flags, mode);
      if (String(targetPath).includes('.upload-')) {
        const origCreateWriteStream = handle.createWriteStream.bind(handle);
        handle.createWriteStream = function patchedCreateWriteStream(opts) {
          const ws = origCreateWriteStream(opts);
          ws._write = (_chunk, _enc, cb) => {
            const err = new Error('ENOSPC: no space left on device');
            err.code = 'ENOSPC';
            cb(err);
          };
          ws._writev = (_chunks, cb) => {
            const err = new Error('ENOSPC: no space left on device');
            err.code = 'ENOSPC';
            cb(err);
          };
          return ws;
        };
      }
      return handle;
    };

    const res = await streamMultipartUpload(ctx.baseUrl, cookie, {
      filename: 'diskfull.bin',
      sizeBytes: 128 * 1024,
    });
    assert.equal(res.status, 507);
    assert.match(res.json.error, /disk space/i);

    assert.equal((await fs.promises.readdir(ctx.uploadDir)).length, 0);
    assert.equal((await fs.promises.readdir(ctx.stagingDir)).length, 0);
    assert.equal(ctx.vault.quotaManager.totalReservedBytes, 0);
  } finally {
    fs.promises.open = origOpen;
    await ctx.close();
  }
});

test('authorization, subusers, public sharing, and pre-existing files work properly', async () => {
  const subHash = bcrypt.hashSync('subpass', 4);
  const db = createMockDb({}, {
    viewer: { passwordHash: subHash, permissions: ['view'], createdAt: new Date().toISOString() },
    downloader: { passwordHash: subHash, permissions: ['view', 'download'], createdAt: new Date().toISOString() },
  });

  const ctx = await startTestVault({
    db,
    beforeStart: async ({ uploadDir }) => {
      await fs.promises.writeFile(path.join(uploadDir, 'legacy.txt'), 'pre-existing-content');
    },
  });

  try {
    // Unauthenticated access rejected
    assert.equal((await httpRequest(ctx.baseUrl, 'GET', '/files/')).status, 401);
    assert.equal((await httpRequest(ctx.baseUrl, 'GET', '/download/legacy.txt')).status, 401);
    assert.equal((await httpRequest(ctx.baseUrl, 'POST', '/upload')).status, 401);

    // Public share works unauthenticated
    const shareRes = await httpRequest(ctx.baseUrl, 'GET', '/share/legacy.txt');
    assert.equal(shareRes.status, 200);
    assert.equal(shareRes.body.toString(), 'pre-existing-content');

    // Viewer subuser can list & view, cannot download or upload
    const viewerCookie = await loginAs(ctx.baseUrl, 'viewer', 'subpass');
    const listRes = await httpRequest(ctx.baseUrl, 'GET', '/files/', { headers: { Cookie: viewerCookie } });
    assert.equal(listRes.status, 200);
    const listJson = JSON.parse(listRes.body.toString());
    assert.equal(listJson.items.length, 1);
    assert.equal(listJson.items[0].name, 'legacy.txt');
    assert.equal(listJson.storage.used, 20);

    assert.equal((await httpRequest(ctx.baseUrl, 'GET', '/view/legacy.txt', { headers: { Cookie: viewerCookie } })).status, 200);
    assert.equal((await httpRequest(ctx.baseUrl, 'GET', '/download/legacy.txt', { headers: { Cookie: viewerCookie } })).status, 403);
    assert.equal((await httpRequest(ctx.baseUrl, 'POST', '/upload', { headers: { Cookie: viewerCookie } })).status, 403);

    // Downloader subuser can download
    const dlCookie = await loginAs(ctx.baseUrl, 'downloader', 'subpass');
    const dlRes = await httpRequest(ctx.baseUrl, 'GET', '/download/legacy.txt', { headers: { Cookie: dlCookie } });
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.body.toString(), 'pre-existing-content');
  } finally {
    await ctx.close();
  }
});

test('security: path traversal, symlink escape, and X-Accel-Redirect headers', async () => {
  const ctx = await startTestVault({
    xAccelEnabled: true,
    xAccelPrefix: '/_vault_internal',
  });
  try {
    const cookie = await loginAs(ctx.baseUrl, 'admin', 'secret-password');
    const outsideFile = path.join(ctx.rootDir, 'secret-outside.txt');
    await fs.promises.writeFile(outsideFile, 'TOP_SECRET');
    await fs.promises.mkdir(path.join(ctx.uploadDir, 'sub'), { recursive: true });
    await fs.promises.writeFile(path.join(ctx.uploadDir, 'sub', 'my file #1.txt'), 'hello accel');
    await fs.promises.symlink(outsideFile, path.join(ctx.uploadDir, 'evil-link.txt'));

    // Traversal attempts rejected
    assert.equal((await httpRequest(ctx.baseUrl, 'GET', '/download/..%2Fsecret-outside.txt', { headers: { Cookie: cookie } })).status, 403);
    assert.equal((await httpRequest(ctx.baseUrl, 'GET', '/files/..%2F..%2Fetc', { headers: { Cookie: cookie } })).status, 403);

    // Symlink escape rejected and omitted from /files/
    assert.equal((await httpRequest(ctx.baseUrl, 'GET', '/download/evil-link.txt', { headers: { Cookie: cookie } })).status, 403);
    assert.equal((await httpRequest(ctx.baseUrl, 'GET', '/view/evil-link.txt', { headers: { Cookie: cookie } })).status, 403);
    assert.equal((await httpRequest(ctx.baseUrl, 'GET', '/share/evil-link.txt', {})).status, 403);

    const filesRes = await httpRequest(ctx.baseUrl, 'GET', '/files/', { headers: { Cookie: cookie } });
    const filesJson = JSON.parse(filesRes.body.toString());
    assert.ok(!filesJson.items.some((i) => i.name === 'evil-link.txt'));
    assert.ok(!filesJson.items.some((i) => i.name === INTERNAL_TEMP_DIR_NAME));

    // X-Accel-Redirect issued only after auth, with URI-encoded relative path and empty body
    const accelRes = await httpRequest(ctx.baseUrl, 'GET', '/download/sub/my%20file%20%231.txt', {
      headers: { Cookie: cookie },
    });
    assert.equal(accelRes.status, 200);
    assert.equal(accelRes.headers['x-accel-redirect'], '/_vault_internal/sub/my%20file%20%231.txt');
    assert.ok(!accelRes.headers['x-accel-redirect'].includes(ctx.uploadDir));
    assert.equal(accelRes.body.length, 0);
  } finally {
    await ctx.close();
  }
});

test('chunked upload enforces MAX_FILE_SIZE without Content-Length and raw stream upload works', async () => {
  const ctx = await startTestVault({ maxFileSize: 512 * 1024 }); // 512 KiB limit
  try {
    const cookie = await loginAs(ctx.baseUrl, 'admin', 'secret-password');

    // Raw binary upload within limit
    const rawPayload = crypto.randomBytes(64 * 1024);
    const rawSha = crypto.createHash('sha256').update(rawPayload).digest('hex');
    const rawRes = await httpRequest(ctx.baseUrl, 'POST', '/upload?filename=raw-stream.bin', {
      headers: {
        Cookie: cookie,
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(rawPayload.length),
      },
      body: rawPayload,
    });
    assert.equal(rawRes.status, 200);
    const rawJson = JSON.parse(rawRes.body.toString());
    assert.equal(rawJson.file.name, 'raw-stream.bin');

    const dl = await streamDownloadToHash(ctx.baseUrl, '/download/raw-stream.bin', { cookie });
    assert.equal(dl.sha256, rawSha);

    // Chunked transfer encoding (no Content-Length) exceeding MAX_FILE_SIZE (768 KiB > 512 KiB)
    const overRes = await new Promise((resolve, reject) => {
      const url = new URL('/upload?filename=chunked-over.bin', ctx.baseUrl);
      const req = http.request(url, {
        method: 'POST',
        headers: {
          Cookie: cookie,
          'Content-Type': 'application/octet-stream',
        },
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
      });
      let gotResp = false;
      req.on('response', () => { gotResp = true; });
      req.on('error', (err) => {
        if (gotResp && (err.code === 'EPIPE' || err.code === 'ECONNRESET')) return;
        reject(err);
      });
      async function* gen() {
        for (let i = 0; i < 12; i++) {
          yield Buffer.alloc(64 * 1024, 0x33);
        }
      }
      Readable.from(gen()).pipe(req);
    });
    assert.equal(overRes.status, 400);
    assert.match(overRes.body, /too large/i);
    assert.equal((await fs.promises.readdir(ctx.stagingDir)).length, 0);
  } finally {
    await ctx.close();
  }
});

test('folder zip streaming, rename, delete, and storage accounting remain compatible', async () => {
  const ctx = await startTestVault();
  try {
    const cookie = await loginAs(ctx.baseUrl, 'admin', 'secret-password');
    await httpRequest(ctx.baseUrl, 'POST', '/create-folder', {
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPath: '', folderName: 'bundle' }),
    });
    await streamMultipartUpload(ctx.baseUrl, cookie, {
      filename: 'a.txt',
      sizeBytes: 2048,
      currentPath: 'bundle',
    });

    const zipRes = await httpRequest(ctx.baseUrl, 'GET', '/download/bundle', { headers: { Cookie: cookie } });
    assert.equal(zipRes.status, 200);
    assert.equal(zipRes.headers['content-type'], 'application/zip');
    assert.equal(zipRes.body.subarray(0, 2).toString(), 'PK');

    const renRes = await httpRequest(ctx.baseUrl, 'PUT', '/rename', {
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ oldPath: 'bundle/a.txt', newName: 'b.txt' }),
    });
    assert.equal(renRes.status, 200);

    const delRes = await httpRequest(ctx.baseUrl, 'DELETE', '/delete', {
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'bundle' }),
    });
    assert.equal(delRes.status, 200);

    const stRes = await httpRequest(ctx.baseUrl, 'GET', '/storage', { headers: { Cookie: cookie } });
    assert.equal(JSON.parse(stRes.body.toString()).used, 0);
  } finally {
    await ctx.close();
  }
});
