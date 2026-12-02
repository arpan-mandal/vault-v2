'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');

const INTERNAL_TEMP_DIR_NAME = '.vault-tmp';
const TEMP_FILE_PREFIX = '.upload-';
const TEMP_FILE_SUFFIX = '.part';

function isInternalEntry(name) {
  return name === INTERNAL_TEMP_DIR_NAME;
}

function resolveSafePath(uploadDir, rawPath) {
  if (rawPath !== undefined && rawPath !== null && typeof rawPath !== 'string') {
    return null;
  }
  let cleaned;
  try {
    cleaned = decodeURIComponent(rawPath || '');
  } catch {
    return null;
  }
  if (cleaned.includes('\0')) return null;

  const normalizedSlashes = cleaned.replace(/\\/g, '/').replace(/^\/+/, '');
  const segments = normalizedSlashes.split('/').filter(Boolean);
  for (const seg of segments) {
    if (seg === '.' || seg === '..' || isInternalEntry(seg)) {
      return null;
    }
  }

  const rootResolved = path.resolve(uploadDir);
  const fullPath = segments.length > 0 ? path.resolve(rootResolved, ...segments) : rootResolved;
  const normalizedRoot = rootResolved.endsWith(path.sep) ? rootResolved : rootResolved + path.sep;
  if (fullPath !== rootResolved && !fullPath.startsWith(normalizedRoot)) {
    return null;
  }
  return fullPath;
}

async function assertNoSymlinkEscape(uploadDir, targetPath, { mustExist = false } = {}) {
  const rootResolved = path.resolve(uploadDir);
  let realRoot;
  try {
    realRoot = await fs.promises.realpath(rootResolved);
  } catch (err) {
    return { ok: false, reason: 'root_error', error: err };
  }
  const realRootWithSep = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;

  const rel = path.relative(rootResolved, targetPath);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return { ok: false, reason: 'traversal' };
  }

  const segments = rel ? rel.split(path.sep).filter(Boolean) : [];
  let current = rootResolved;
  let lastExisting = rootResolved;
  let lastStat = await fs.promises.lstat(rootResolved);
  if (lastStat.isSymbolicLink()) {
    return { ok: false, reason: 'symlink' };
  }

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (isInternalEntry(seg)) {
      return { ok: false, reason: 'forbidden' };
    }
    current = path.join(current, seg);
    let st;
    try {
      st = await fs.promises.lstat(current);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        if (mustExist) {
          return { ok: false, reason: 'not_found' };
        }
        try {
          const realExisting = await fs.promises.realpath(lastExisting);
          if (realExisting !== realRoot && !realExisting.startsWith(realRootWithSep)) {
            return { ok: false, reason: 'symlink' };
          }
        } catch (realErr) {
          return { ok: false, reason: 'error', error: realErr };
        }
        return { ok: true, exists: false, fullPath: targetPath };
      }
      return { ok: false, reason: 'error', error: err };
    }

    if (st.isSymbolicLink()) {
      return { ok: false, reason: 'symlink' };
    }
    lastExisting = current;
    lastStat = st;
  }

  try {
    const realTarget = await fs.promises.realpath(targetPath);
    if (realTarget !== realRoot && !realTarget.startsWith(realRootWithSep)) {
      return { ok: false, reason: 'symlink' };
    }
  } catch (err) {
    if (err && err.code === 'ENOENT' && !mustExist) {
      return { ok: true, exists: false, fullPath: targetPath };
    }
    return { ok: false, reason: 'error', error: err };
  }

  return { ok: true, exists: true, stat: lastStat, fullPath: targetPath };
}

function sanitizeFilename(rawName) {
  const input = typeof rawName === 'string' ? rawName : '';
  const base = input.split(/[\\/]/).pop() || '';
  let sanitized = base.replace(/[^a-zA-Z0-9.-]/g, '_');
  if (!sanitized || sanitized === '.' || sanitized === '..' || /^\.+$/.test(sanitized)) {
    sanitized = 'file';
  }
  if (sanitized.length > 240) {
    const ext = path.extname(sanitized).slice(0, 32);
    const stem = path.basename(sanitized, ext).slice(0, 240 - ext.length) || 'file';
    sanitized = `${stem}${ext}`;
  }
  if (isInternalEntry(sanitized)) {
    sanitized = '_vault-tmp';
  }
  return sanitized;
}

function isValidEntryName(name) {
  if (!name || typeof name !== 'string') return false;
  if (name === '.' || name === '..' || isInternalEntry(name)) return false;
  if (name.includes('/') || name.includes('\\') || name.includes('..') || name.includes('\0')) {
    return false;
  }
  return true;
}

function getStagingDir(uploadDir, tempDir) {
  if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
  }
  if (!fs.existsSync(tempDir)) {
    fs.mkdirSync(tempDir, { recursive: true });
  }
  try {
    const upStat = fs.statSync(uploadDir);
    const tmpStat = fs.statSync(tempDir);
    if (upStat.dev === tmpStat.dev) {
      return tempDir;
    }
  } catch {
    // Fall back to internal staging dir inside uploadDir
  }
  const internalDir = path.join(uploadDir, INTERNAL_TEMP_DIR_NAME);
  if (!fs.existsSync(internalDir)) {
    fs.mkdirSync(internalDir, { recursive: true, mode: 0o700 });
  }
  return internalDir;
}

class TempRegistry {
  constructor() {
    this.activeTempFiles = new Set();
    this._hooksRegistered = false;
  }

  track(filePath) {
    this.activeTempFiles.add(filePath);
  }

  untrack(filePath) {
    this.activeTempFiles.delete(filePath);
  }

  cleanupSync() {
    for (const filePath of this.activeTempFiles) {
      try {
        fs.unlinkSync(filePath);
      } catch {
        // Ignore already-deleted or inaccessible temp files during shutdown
      }
    }
    this.activeTempFiles.clear();
  }

  registerShutdownHooks() {
    if (this._hooksRegistered) return;
    this._hooksRegistered = true;
    this._onExit = () => {
      this.cleanupSync();
    };
    process.on('exit', this._onExit);
  }

  unregisterShutdownHooks() {
    if (!this._hooksRegistered) return;
    this._hooksRegistered = false;
    if (this._onExit) {
      process.removeListener('exit', this._onExit);
      this._onExit = null;
    }
  }
}

async function createExclusiveTempFile(stagingDir, highWaterMark, tempRegistry) {
  await fs.promises.mkdir(stagingDir, { recursive: true });
  const tempName = `${TEMP_FILE_PREFIX}${crypto.randomUUID()}${TEMP_FILE_SUFFIX}`;
  const tempPath = path.join(stagingDir, tempName);
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL;
  const handle = await fs.promises.open(tempPath, flags, 0o600);
  if (tempRegistry) tempRegistry.track(tempPath);

  const writeStream = handle.createWriteStream({
    highWaterMark,
    autoClose: true,
  });

  const cleanup = async () => {
    try {
      if (!writeStream.destroyed) {
        writeStream.destroy();
      }
    } catch {
      // Ignore
    }
    try {
      await handle.close();
    } catch {
      // Handle may already be auto-closed
    }
    try {
      await fs.promises.unlink(tempPath);
    } catch (err) {
      if (!err || err.code !== 'ENOENT') {
        // Ignore missing file
      }
    } finally {
      if (tempRegistry) tempRegistry.untrack(tempPath);
    }
  };

  return { tempPath, handle, writeStream, cleanup };
}

const dirLocks = new Map();

async function withDirLock(dirPath, fn) {
  const prev = dirLocks.get(dirPath) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => current);
  dirLocks.set(dirPath, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (dirLocks.get(dirPath) === chained) {
      dirLocks.delete(dirPath);
    }
  }
}

function candidateFilename(sanitizedFilename, counter) {
  if (counter === 0) return sanitizedFilename;
  const ext = path.extname(sanitizedFilename);
  const base = path.basename(sanitizedFilename, ext);
  return `${base} (${counter})${ext}`;
}

async function commitTempFileToDir(tempPath, targetDir, sanitizedFilename, highWaterMark = 65536) {
  await fs.promises.mkdir(targetDir, { recursive: true });

  // First try lock-free atomic hard-link + unlink on same filesystem
  let counter = 0;
  while (counter < 100000) {
    const finalName = candidateFilename(sanitizedFilename, counter);
    const finalPath = path.join(targetDir, finalName);
    try {
      await fs.promises.link(tempPath, finalPath);
      try {
        await fs.promises.unlink(tempPath);
      } catch (unlinkErr) {
        if (!unlinkErr || unlinkErr.code !== 'ENOENT') {
          // Best-effort temp cleanup
        }
      }
      return { finalPath, finalName };
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        counter++;
        continue;
      }
      if (err && (err.code === 'EPERM' || err.code === 'ENOTSUP' || err.code === 'EXDEV')) {
        break;
      }
      throw err;
    }
  }

  // Fallback for filesystems without hard-link support: per-dir mutex + exclusive placeholder
  return withDirLock(targetDir, async () => {
    let idx = counter;
    while (idx < 100000) {
      const finalName = candidateFilename(sanitizedFilename, idx);
      const finalPath = path.join(targetDir, finalName);
      let placeholder = null;
      try {
        placeholder = await fs.promises.open(finalPath, 'wx', 0o644);
        await placeholder.close();
        placeholder = null;
      } catch (err) {
        if (err && err.code === 'EEXIST') {
          idx++;
          continue;
        }
        throw err;
      }

      try {
        await fs.promises.rename(tempPath, finalPath);
        return { finalPath, finalName };
      } catch (renameErr) {
        if (renameErr && renameErr.code === 'EXDEV') {
          try {
            await pipeline(
              fs.createReadStream(tempPath, { highWaterMark }),
              fs.createWriteStream(finalPath, { flags: 'w', highWaterMark })
            );
            await fs.promises.unlink(tempPath).catch(() => {});
            return { finalPath, finalName };
          } catch (copyErr) {
            await fs.promises.unlink(finalPath).catch(() => {});
            throw copyErr;
          }
        }
        await fs.promises.unlink(finalPath).catch(() => {});
        throw renameErr;
      }
    }
    throw new Error('Could not allocate unique destination filename');
  });
}

async function calculateDirSizeAsync(dirPath) {
  let totalSize = 0;
  const stack = [dirPath];
  while (stack.length > 0) {
    const currentDir = stack.pop();
    let dir;
    try {
      dir = await fs.promises.opendir(currentDir);
    } catch {
      continue;
    }
    try {
      for await (const dirent of dir) {
        if (isInternalEntry(dirent.name) || dirent.isSymbolicLink()) {
          continue;
        }
        const entryPath = path.join(currentDir, dirent.name);
        if (dirent.isDirectory()) {
          stack.push(entryPath);
        } else if (dirent.isFile()) {
          try {
            const st = await fs.promises.lstat(entryPath);
            if (st.isFile() && !st.isSymbolicLink()) {
              totalSize += st.size;
            }
          } catch {
            // Entry may have been deleted concurrently
          }
        }
      }
    } catch {
      // Ignore transient directory iteration errors
    }
  }
  return totalSize;
}

class QuotaManager {
  constructor(uploadDir, getQuotaLimitBytes) {
    this.uploadDir = uploadDir;
    this.getQuotaLimitBytes = getQuotaLimitBytes;
    this.committedBytes = null;
    this.activeReservations = new Map();
    this.totalReservedBytes = 0;
    this._refreshPromise = null;
  }

  async refreshCommittedBytes() {
    if (this._refreshPromise) {
      return this._refreshPromise;
    }
    this._refreshPromise = calculateDirSizeAsync(this.uploadDir)
      .then((size) => {
        this.committedBytes = size;
        return size;
      })
      .finally(() => {
        this._refreshPromise = null;
      });
    return this._refreshPromise;
  }

  async getCommittedBytes() {
    if (this.committedBytes === null) {
      return this.refreshCommittedBytes();
    }
    return this.committedBytes;
  }

  adjustCommittedBytes(delta) {
    if (this.committedBytes === null) return;
    this.committedBytes = Math.max(0, this.committedBytes + delta);
  }

  tryReserveChunk(uploadId, deltaBytes, limitBytes) {
    const currentCommitted = this.committedBytes || 0;
    if (limitBytes !== null && (currentCommitted + this.totalReservedBytes + deltaBytes) > limitBytes) {
      return {
        ok: false,
        used: currentCommitted + this.totalReservedBytes,
        limit: limitBytes,
      };
    }
    const prev = this.activeReservations.get(uploadId) || 0;
    this.activeReservations.set(uploadId, prev + deltaBytes);
    this.totalReservedBytes += deltaBytes;
    return { ok: true };
  }

  commitUpload(uploadId, finalSize) {
    const reserved = this.activeReservations.get(uploadId) || 0;
    if (this.activeReservations.has(uploadId)) {
      this.activeReservations.delete(uploadId);
      this.totalReservedBytes = Math.max(0, this.totalReservedBytes - reserved);
    }
    if (this.committedBytes !== null) {
      this.committedBytes += finalSize;
    }
  }

  releaseUpload(uploadId) {
    const reserved = this.activeReservations.get(uploadId) || 0;
    if (this.activeReservations.has(uploadId)) {
      this.activeReservations.delete(uploadId);
      this.totalReservedBytes = Math.max(0, this.totalReservedBytes - reserved);
    }
  }

  async getStorageInfo({ refresh = false } = {}) {
    const used = refresh ? await this.refreshCommittedBytes() : await this.getCommittedBytes();
    const total = await this.getQuotaLimitBytes();
    const free = total !== null ? Math.max(total - used, 0) : null;
    const percentUsed = total ? Math.min(100, (used / total) * 100) : null;
    return { used, total, free, percentUsed };
  }
}

async function cleanupStaleTempFiles(dirPath, { maxAgeMs = 3600000, onlyUploadParts = false } = {}) {
  let entries;
  try {
    entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
  } catch {
    return 0;
  }
  const now = Date.now();
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (onlyUploadParts && !(entry.name.startsWith(TEMP_FILE_PREFIX) && entry.name.endsWith(TEMP_FILE_SUFFIX))) {
      continue;
    }
    const full = path.join(dirPath, entry.name);
    try {
      const st = await fs.promises.lstat(full);
      if (st.isFile() && !st.isSymbolicLink() && (now - st.mtimeMs >= maxAgeMs)) {
        await fs.promises.unlink(full);
        removed++;
      }
    } catch {
      // Ignore concurrent removal
    }
  }
  return removed;
}

module.exports = {
  INTERNAL_TEMP_DIR_NAME,
  TEMP_FILE_PREFIX,
  TEMP_FILE_SUFFIX,
  isInternalEntry,
  resolveSafePath,
  assertNoSymlinkEscape,
  sanitizeFilename,
  isValidEntryName,
  getStagingDir,
  TempRegistry,
  createExclusiveTempFile,
  commitTempFileToDir,
  calculateDirSizeAsync,
  QuotaManager,
  cleanupStaleTempFiles,
};
