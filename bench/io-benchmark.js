'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const crypto = require('crypto');
const { Readable } = require('stream');
const { fork } = require('child_process');
const { performance } = require('perf_hooks');

function formatMB(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

if (process.argv[2] === '--server-worker') {
  const { monitorEventLoopDelay } = require('perf_hooks');
  const express = require('express');
  const { createVaultApp } = require('../server');
  const { loadStreamingConfig } = require('../lib/config');

  const workDir = process.argv[3];
  const mode = process.argv[4] || 'streaming';
  const uploadDir = path.join(workDir, 'uploads');
  const tempDir = path.join(workDir, 'temp');
  fs.mkdirSync(uploadDir, { recursive: true });
  fs.mkdirSync(tempDir, { recursive: true });

  const settings = {};
  const mockDb = {
    async getSetting(k, fb = null) { return Object.prototype.hasOwnProperty.call(settings, k) ? settings[k] : fb; },
    async setSetting(k, v) { settings[k] = String(v); },
    async getAllSettings() { return { ...settings }; },
    async createUser() {},
    async getUser() { return null; },
    async listUsers() { return []; },
    async deleteUser() {},
  };

  let app;
  let closeCleanup = () => {};

  if (mode === 'streaming') {
    const config = loadStreamingConfig({
      MAX_FILE_SIZE: String(2 * 1024 * 1024 * 1024),
      STREAM_HIGH_WATER_MARK: '65536',
      X_ACCEL_REDIRECT: 'false',
    });
    const vault = createVaultApp({
      db: mockDb,
      uploadDir,
      tempDir,
      config,
      adminUsername: 'admin',
      adminPassword: 'bench-password',
      sessionSecret: 'bench-secret-0123456789abcdef',
    });
    app = vault.app;
    closeCleanup = vault.closeCleanup;
  } else {
    // Buffered comparison baseline (simulating complete-file RAM buffering)
    app = express();
    app.post('/login', express.json(), (req, res) => res.json({ success: true }));
    app.post('/upload', (req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', async () => {
        const buf = Buffer.concat(chunks);
        const dest = path.join(uploadDir, `buf-${Date.now()}.bin`);
        await fs.promises.writeFile(dest, buf);
        res.json({ success: true, file: { name: path.basename(dest), size: buf.length } });
      });
    });
    app.get('/download/:name', async (req, res) => {
      const target = path.join(uploadDir, path.basename(req.params.name));
      const buf = await fs.promises.readFile(target);
      res.setHeader('Content-Length', String(buf.length));
      res.end(buf);
    });
  }

  const server = http.createServer(app);
  server.requestTimeout = 0;

  let peakRss = 0;
  let peakHeapUsed = 0;
  let peakExternal = 0;
  let peakArrayBuffers = 0;
  let sampleTimer = null;
  let elMonitor = null;
  let startCpu = null;

  function sampleMem() {
    const m = process.memoryUsage();
    if (m.rss > peakRss) peakRss = m.rss;
    if (m.heapUsed > peakHeapUsed) peakHeapUsed = m.heapUsed;
    if (m.external > peakExternal) peakExternal = m.external;
    if (m.arrayBuffers > peakArrayBuffers) peakArrayBuffers = m.arrayBuffers;
  }

  process.on('message', (msg) => {
    if (msg.type === 'start_measure') {
      const m = process.memoryUsage();
      peakRss = m.rss;
      peakHeapUsed = m.heapUsed;
      peakExternal = m.external;
      peakArrayBuffers = m.arrayBuffers;
      startCpu = process.cpuUsage();
      elMonitor = monitorEventLoopDelay({ resolution: 10 });
      elMonitor.enable();
      sampleTimer = setInterval(sampleMem, 25);
      process.send({ type: 'measure_started' });
    } else if (msg.type === 'stop_measure') {
      if (sampleTimer) clearInterval(sampleTimer);
      sampleMem();
      const cpu = process.cpuUsage(startCpu);
      let elStats = { p50Ms: 0, p99Ms: 0, maxMs: 0 };
      if (elMonitor) {
        elMonitor.disable();
        elStats = {
          p50Ms: Number((elMonitor.percentile(50) / 1e6).toFixed(2)),
          p99Ms: Number((elMonitor.percentile(99) / 1e6).toFixed(2)),
          maxMs: Number((elMonitor.max / 1e6).toFixed(2)),
        };
      }
      process.send({
        type: 'measure_result',
        metrics: {
          peakRss,
          peakHeapUsed,
          peakExternal,
          peakArrayBuffers,
          cpuUserMs: Number((cpu.user / 1000).toFixed(1)),
          cpuSystemMs: Number((cpu.system / 1000).toFixed(1)),
          eventLoopDelay: elStats,
        },
      });
    } else if (msg.type === 'shutdown') {
      closeCleanup();
      server.close(() => process.exit(0));
    }
  });

  server.listen(0, '127.0.0.1', () => {
    process.send({ type: 'ready', port: server.address().port });
  });
} else {
  // Benchmark driver
  function spawnWorker(workDir, mode) {
    return new Promise((resolve, reject) => {
      const child = fork(__filename, ['--server-worker', workDir, mode], {
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      });
      child.once('message', (msg) => {
        if (msg.type === 'ready') resolve({ child, port: msg.port });
      });
      child.once('error', reject);
    });
  }

  function workerRpc(child, type, expectedType) {
    return new Promise((resolve) => {
      const onMsg = (msg) => {
        if (msg.type === expectedType) {
          child.removeListener('message', onMsg);
          resolve(msg);
        }
      };
      child.on('message', onMsg);
      child.send({ type });
    });
  }

  function login(port) {
    return new Promise((resolve, reject) => {
      const body = JSON.stringify({ username: 'admin', password: 'bench-password' });
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: '/login',
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
        },
        (res) => {
          res.resume();
          res.on('end', () => {
            const cookie = res.headers['set-cookie'] ? res.headers['set-cookie'][0].split(';')[0] : '';
            resolve(cookie);
          });
        }
      );
      req.on('error', reject);
      req.end(body);
    });
  }

  function uploadStream(port, cookie, filename, sizeBytes, multipart = true) {
    return new Promise((resolve, reject) => {
      const chunk = Buffer.alloc(65536, 0x5a);
      if (!multipart) {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            path: `/upload?filename=${encodeURIComponent(filename)}`,
            method: 'POST',
            headers: {
              Cookie: cookie,
              'Content-Type': 'application/octet-stream',
              'Content-Length': String(sizeBytes),
            },
          },
          (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
          }
        );
        req.on('error', reject);
        async function* gen() {
          let left = sizeBytes;
          while (left > 0) {
            const n = Math.min(left, chunk.length);
            yield n === chunk.length ? chunk : chunk.subarray(0, n);
            left -= n;
          }
        }
        Readable.from(gen()).pipe(req);
        return;
      }

      const boundary = '----BenchBoundary' + crypto.randomBytes(6).toString('hex');
      const head = Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`
      );
      const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
      const totalLen = head.length + sizeBytes + tail.length;

      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: '/upload',
          method: 'POST',
          headers: {
            Cookie: cookie,
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
            'Content-Length': String(totalLen),
          },
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
        }
      );
      req.on('error', reject);
      async function* gen() {
        yield head;
        let left = sizeBytes;
        while (left > 0) {
          const n = Math.min(left, chunk.length);
          yield n === chunk.length ? chunk : chunk.subarray(0, n);
          left -= n;
        }
        yield tail;
      }
      Readable.from(gen()).pipe(req);
    });
  }

  function downloadStream(port, cookie, filename) {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: `/download/${encodeURIComponent(filename)}`,
          method: 'GET',
          headers: { Cookie: cookie },
        },
        (res) => {
          let bytes = 0;
          res.on('data', (c) => { bytes += c.length; });
          res.on('end', () => resolve({ status: res.statusCode, bytes }));
        }
      );
      req.on('error', reject);
      req.end();
    });
  }

  async function measureCase(child, label, totalBytes, fn) {
    await workerRpc(child, 'start_measure', 'measure_started');
    const t0 = performance.now();
    await fn();
    const elapsedMs = performance.now() - t0;
    const { metrics } = await workerRpc(child, 'stop_measure', 'measure_result');
    const throughputMBs = (totalBytes / (1024 * 1024)) / (elapsedMs / 1000);
    return {
      label,
      totalMB: Number((totalBytes / (1024 * 1024)).toFixed(1)),
      elapsedMs: Number(elapsedMs.toFixed(1)),
      throughputMBs: Number(throughputMBs.toFixed(1)),
      peakRssMB: Number((metrics.peakRss / (1024 * 1024)).toFixed(2)),
      peakHeapMB: Number((metrics.peakHeapUsed / (1024 * 1024)).toFixed(2)),
      peakExternalMB: Number((metrics.peakExternal / (1024 * 1024)).toFixed(2)),
      peakArrayBuffersMB: Number((metrics.peakArrayBuffers / (1024 * 1024)).toFixed(2)),
      cpuUserMs: metrics.cpuUserMs,
      cpuSystemMs: metrics.cpuSystemMs,
      elP50Ms: metrics.eventLoopDelay.p50Ms,
      elP99Ms: metrics.eventLoopDelay.p99Ms,
      elMaxMs: metrics.eventLoopDelay.maxMs,
    };
  }

  async function main() {
    const quick = process.argv.includes('--quick');
    const sizesMB = quick ? [100] : [100, 500, 1024];
    const results = [];

    // 1. Buffered baseline (100 MB) for comparison
    const bufWorkDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'vault-bench-buf-'));
    try {
      const { child, port } = await spawnWorker(bufWorkDir, 'buffered');
      const cookie = await login(port);
      const size100 = 100 * 1024 * 1024;
      results.push(await measureCase(child, 'Buffered Baseline Upload (100 MB)', size100, async () => {
        const res = await uploadStream(port, cookie, 'buf100.bin', size100, false);
        if (res.status !== 200) throw new Error(`Buffered upload failed: ${res.status}`);
      }));
      const files = await fs.promises.readdir(path.join(bufWorkDir, 'uploads'));
      results.push(await measureCase(child, 'Buffered Baseline Download (100 MB)', size100, async () => {
        const res = await downloadStream(port, cookie, files[0]);
        if (res.status !== 200) throw new Error(`Buffered download failed: ${res.status}`);
      }));
      child.send({ type: 'shutdown' });
      await new Promise((r) => child.once('exit', r));
    } finally {
      await fs.promises.rm(bufWorkDir, { recursive: true, force: true });
    }

    // 2. Streaming Vault v2 across 100 MB, 500 MB, 1 GB + concurrent transfers
    const streamWorkDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'vault-bench-stream-'));
    try {
      const { child, port } = await spawnWorker(streamWorkDir, 'streaming');
      const cookie = await login(port);

      for (const mb of sizesMB) {
        const sizeBytes = mb * 1024 * 1024;
        const filename = `bench-${mb}mb.bin`;
        results.push(await measureCase(child, `Streaming Upload (${mb} MB)`, sizeBytes, async () => {
          const res = await uploadStream(port, cookie, filename, sizeBytes, true);
          if (res.status !== 200) throw new Error(`Streaming upload failed: ${res.status} ${res.body}`);
        }));
        results.push(await measureCase(child, `Streaming Download (${mb} MB)`, sizeBytes, async () => {
          const res = await downloadStream(port, cookie, filename);
          if (res.status !== 200 || res.bytes !== sizeBytes) {
            throw new Error(`Streaming download failed: ${res.status} bytes=${res.bytes}`);
          }
        }));
        // Remove file before next larger test to conserve disk space
        await fs.promises.unlink(path.join(streamWorkDir, 'uploads', filename));
      }

      // Concurrent 4x 250 MB uploads (1 GB total) and 4x 250 MB downloads
      const concCount = 4;
      const concEachMB = quick ? 50 : 250;
      const concEachBytes = concEachMB * 1024 * 1024;
      const concNames = Array.from({ length: concCount }, (_, i) => `conc-${i}.bin`);

      results.push(await measureCase(
        child,
        `Concurrent Uploads (${concCount}x ${concEachMB} MB)`,
        concCount * concEachBytes,
        async () => {
          const resList = await Promise.all(
            concNames.map((n) => uploadStream(port, cookie, n, concEachBytes, true))
          );
          for (const r of resList) {
            if (r.status !== 200) throw new Error(`Concurrent upload failed: ${r.status}`);
          }
        }
      ));

      results.push(await measureCase(
        child,
        `Concurrent Downloads (${concCount}x ${concEachMB} MB)`,
        concCount * concEachBytes,
        async () => {
          const resList = await Promise.all(
            concNames.map((n) => downloadStream(port, cookie, n))
          );
          for (const r of resList) {
            if (r.status !== 200 || r.bytes !== concEachBytes) {
              throw new Error(`Concurrent download failed: ${r.status}`);
            }
          }
        }
      ));

      child.send({ type: 'shutdown' });
      await new Promise((r) => child.once('exit', r));
    } finally {
      await fs.promises.rm(streamWorkDir, { recursive: true, force: true });
    }

    console.log('\n=== Vault v2 Streaming I/O Benchmark Results ===\n');
    console.table(results);
    console.log('\nJSON Summary:\n' + JSON.stringify(results, null, 2));
  }

  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
