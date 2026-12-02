'use strict';

const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream/promises');
const archiver = require('archiver');

const {
  isInternalEntry,
  resolveSafePath,
  assertNoSymlinkEscape,
} = require('./storage');

function buildContentDisposition(disposition, filename) {
  const mode = disposition === 'inline' ? 'inline' : 'attachment';
  if (!filename) return mode;
  const cleaned = String(filename).replace(/[\r\n\0]/g, '_');
  const asciiFallback = cleaned.replace(/[^\x20-\x7E]|["\\]/g, '_');
  const utf8Encoded = encodeURIComponent(cleaned).replace(/['()*!]/g, (c) =>
    `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `${mode}; filename="${asciiFallback}"; filename*=UTF-8''${utf8Encoded}`;
}

function buildETag(stat) {
  const mtimeHex = Math.floor(stat.mtimeMs).toString(16);
  const sizeHex = stat.size.toString(16);
  const inoHex = Number(stat.ino || 0).toString(16);
  return `"${sizeHex}-${mtimeHex}-${inoHex}"`;
}

function etagMatches(headerValue, etag) {
  if (!headerValue) return false;
  const trimmed = String(headerValue).trim();
  if (trimmed === '*') return true;
  const bareTarget = etag.replace(/^W\//, '');
  const tags = trimmed.split(',').map((t) => t.trim());
  return tags.some((tag) => tag === etag || tag.replace(/^W\//, '') === bareTarget);
}

function isNotModified(req, stat, etag) {
  const ifNoneMatch = req.headers['if-none-match'];
  if (ifNoneMatch) {
    return etagMatches(ifNoneMatch, etag);
  }
  const ifModifiedSince = req.headers['if-modified-since'];
  if (ifModifiedSince) {
    const sinceMs = Date.parse(ifModifiedSince);
    if (!Number.isNaN(sinceMs)) {
      const fileSecMs = Math.floor(stat.mtimeMs / 1000) * 1000;
      return fileSecMs <= sinceMs;
    }
  }
  return false;
}

function shouldHonorRange(req, stat, etag) {
  const ifRange = req.headers['if-range'];
  if (!ifRange) return true;
  const trimmed = String(ifRange).trim();
  if (trimmed.startsWith('"') || trimmed.startsWith('W/')) {
    return etagMatches(trimmed, etag);
  }
  const sinceMs = Date.parse(trimmed);
  if (Number.isNaN(sinceMs)) return false;
  const fileSecMs = Math.floor(stat.mtimeMs / 1000) * 1000;
  return fileSecMs <= sinceMs;
}

function parseByteRange(rangeHeader, fileSize) {
  if (!rangeHeader || typeof rangeHeader !== 'string') {
    return { hasRange: false };
  }
  const trimmed = rangeHeader.trim();
  if (!trimmed.toLowerCase().startsWith('bytes=')) {
    return { hasRange: true, unsatisfiable: true };
  }
  const spec = trimmed.slice(6).trim();
  if (!spec || spec.includes(',')) {
    // Reject empty or multi-part range syntax cleanly or treat invalid syntax as unsatisfiable
    if (spec.includes(',')) {
      return { hasRange: false };
    }
    return { hasRange: true, unsatisfiable: true };
  }
  const dashIdx = spec.indexOf('-');
  if (dashIdx === -1) {
    return { hasRange: true, unsatisfiable: true };
  }
  const startStr = spec.slice(0, dashIdx).trim();
  const endStr = spec.slice(dashIdx + 1).trim();

  if (fileSize === 0) {
    return { hasRange: true, unsatisfiable: true };
  }

  if (startStr === '' && endStr === '') {
    return { hasRange: true, unsatisfiable: true };
  }

  if (startStr === '') {
    // Suffix byte range: bytes=-N
    if (!/^\d+$/.test(endStr)) return { hasRange: true, unsatisfiable: true };
    const suffixLen = Number(endStr);
    if (!Number.isSafeInteger(suffixLen) || suffixLen <= 0) {
      return { hasRange: true, unsatisfiable: true };
    }
    const start = Math.max(0, fileSize - suffixLen);
    const end = fileSize - 1;
    return { hasRange: true, unsatisfiable: false, start, end };
  }

  if (!/^\d+$/.test(startStr)) {
    return { hasRange: true, unsatisfiable: true };
  }
  const start = Number(startStr);
  if (!Number.isSafeInteger(start) || start < 0 || start >= fileSize) {
    return { hasRange: true, unsatisfiable: true };
  }

  if (endStr === '') {
    return { hasRange: true, unsatisfiable: false, start, end: fileSize - 1 };
  }

  if (!/^\d+$/.test(endStr)) {
    return { hasRange: true, unsatisfiable: true };
  }
  const rawEnd = Number(endStr);
  if (!Number.isSafeInteger(rawEnd) || rawEnd < start) {
    return { hasRange: true, unsatisfiable: true };
  }
  const end = Math.min(rawEnd, fileSize - 1);
  return { hasRange: true, unsatisfiable: false, start, end };
}

function buildXAccelRedirectPath(prefix, uploadDir, fullPath) {
  const rel = path.relative(path.resolve(uploadDir), fullPath);
  const encodedSegments = rel
    .split(path.sep)
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg));
  const cleanPrefix = prefix.replace(/\/+$/, '');
  return `${cleanPrefix}/${encodedSegments.join('/')}`;
}

function isPrematureDisconnectError(err) {
  if (!err) return false;
  return (
    err.code === 'ERR_STREAM_PREMATURE_CLOSE' ||
    err.code === 'ECONNRESET' ||
    err.code === 'EPIPE' ||
    err.code === 'ERR_STREAM_DESTROYED'
  );
}

async function serveFile(req, res, {
  uploadDir,
  rawPath,
  disposition = 'attachment',
  config,
  getMimeType,
  isPublicShare = false,
}) {
  const fullPath = resolveSafePath(uploadDir, rawPath);
  if (!fullPath) {
    res.status(403).send('Forbidden');
    return { status: 'forbidden' };
  }

  const safety = await assertNoSymlinkEscape(uploadDir, fullPath, { mustExist: true });
  if (!safety.ok) {
    if (safety.reason === 'not_found') {
      return { status: 'not_found', fullPath };
    }
    if (safety.reason === 'symlink' || safety.reason === 'traversal' || safety.reason === 'forbidden') {
      res.status(403).send('Forbidden');
      return { status: 'forbidden' };
    }
    res.status(500).send('Failed to access file');
    return { status: 'error' };
  }

  if (safety.stat.isDirectory()) {
    return { status: 'directory', fullPath, stat: safety.stat };
  }

  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  let handle = null;
  let handleOwnedByStream = false;

  try {
    handle = await fs.promises.open(fullPath, openFlags);
    const stat = await handle.stat();
    if (!stat.isFile()) {
      res.status(404).send('File not found');
      return { status: 'not_found', fullPath };
    }

    const filename = path.basename(fullPath);
    const mimeType = getMimeType(filename);
    const contentDisposition = buildContentDisposition(disposition, filename);
    const etag = buildETag(stat);
    const lastModified = stat.mtime.toUTCString();
    const cacheControl = isPublicShare
      ? 'public, max-age=0, must-revalidate'
      : 'private, max-age=0, must-revalidate';

    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Disposition', contentDisposition);
    res.setHeader('ETag', etag);
    res.setHeader('Last-Modified', lastModified);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', cacheControl);

    if ((req.method === 'GET' || req.method === 'HEAD') && isNotModified(req, stat, etag)) {
      res.status(304).end();
      return { status: 'not_modified' };
    }

    // Preferred path: Native Nginx X-Accel-Redirect zero-copy delivery
    if (config.xAccelEnabled) {
      const internalUri = buildXAccelRedirectPath(config.xAccelPrefix, uploadDir, fullPath);
      await handle.close();
      handle = null;
      res.setHeader('X-Accel-Redirect', internalUri);
      res.status(200).end();
      return { status: 'served', mode: 'x-accel-redirect', internalUri };
    }

    // Fallback path: Bounded-memory Node.js streaming with Range, HEAD, and backpressure
    let rangeResult = { hasRange: false };
    if (req.headers.range && shouldHonorRange(req, stat, etag)) {
      rangeResult = parseByteRange(req.headers.range, stat.size);
    }

    if (rangeResult.hasRange && rangeResult.unsatisfiable) {
      res.setHeader('Content-Range', `bytes */${stat.size}`);
      res.status(416).end();
      return { status: 'range_not_satisfiable' };
    }

    let statusCode = 200;
    let start = 0;
    let end = stat.size > 0 ? stat.size - 1 : 0;
    let contentLength = stat.size;

    if (rangeResult.hasRange && !rangeResult.unsatisfiable) {
      statusCode = 206;
      start = rangeResult.start;
      end = rangeResult.end;
      contentLength = end - start + 1;
      res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
    }

    res.setHeader('Content-Length', String(contentLength));

    if (req.method === 'HEAD') {
      res.status(statusCode).end();
      return { status: 'served', mode: 'head' };
    }

    if (stat.size === 0 || contentLength === 0) {
      res.status(statusCode).end();
      return { status: 'served', mode: 'empty' };
    }

    const readStream = handle.createReadStream({
      start,
      end,
      highWaterMark: config.streamHighWaterMark,
      autoClose: true,
    });
    handleOwnedByStream = true;

    const onResClose = () => {
      if (!res.writableEnded && !readStream.destroyed) {
        readStream.destroy();
      }
    };
    res.on('close', onResClose);

    res.status(statusCode);
    try {
      await pipeline(readStream, res);
    } finally {
      res.removeListener('close', onResClose);
    }
    return { status: 'served', mode: 'stream' };
  } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'EACCES' || err.code === 'EPERM')) {
      if (!res.headersSent) {
        res.status(403).send('Forbidden');
      }
      return { status: 'forbidden' };
    }
    if (err && err.code === 'ENOENT') {
      return { status: 'not_found', fullPath };
    }
    if (isPrematureDisconnectError(err)) {
      return { status: 'aborted' };
    }
    console.error('File delivery error:', err);
    if (!res.headersSent) {
      res.status(500).send('Failed to deliver file');
    } else if (!res.destroyed) {
      res.destroy(err);
    }
    return { status: 'error' };
  } finally {
    if (handle && !handleOwnedByStream) {
      await handle.close().catch(() => {});
    }
  }
}

async function addDirectoryEntriesSafely(archive, rootDir, prefixInZip) {
  const stack = [{ dir: rootDir, zipDir: prefixInZip }];
  while (stack.length > 0) {
    const { dir, zipDir } = stack.pop();
    const opened = await fs.promises.opendir(dir);
    for await (const dirent of opened) {
      if (isInternalEntry(dirent.name) || dirent.isSymbolicLink()) {
        continue;
      }
      const absPath = path.join(dir, dirent.name);
      const entryZipPath = path.posix.join(zipDir, dirent.name);
      if (dirent.isDirectory()) {
        stack.push({ dir: absPath, zipDir: entryZipPath });
      } else if (dirent.isFile()) {
        archive.file(absPath, { name: entryZipPath });
      }
    }
  }
}

async function streamZipOfDirectory(req, res, dirPath, zipName, config) {
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', buildContentDisposition('attachment', zipName));
  res.setHeader('X-Accel-Buffering', 'no');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'HEAD') {
    res.status(200).end();
    return;
  }

  const archive = archiver('zip', {
    zlib: { level: config.zipCompressionLevel },
    highWaterMark: config.streamHighWaterMark,
  });

  const onResClose = () => {
    if (!res.writableEnded) {
      archive.abort();
      archive.destroy();
    }
  };
  res.on('close', onResClose);

  try {
    const pipePromise = pipeline(archive, res);
    await addDirectoryEntriesSafely(archive, dirPath, path.basename(dirPath));
    await archive.finalize();
    await pipePromise;
  } catch (err) {
    if (!isPrematureDisconnectError(err)) {
      console.error('Zip stream error:', err);
      if (!res.headersSent) {
        res.status(500).send('Failed to generate archive');
      } else if (!res.destroyed) {
        res.destroy(err);
      }
    }
  } finally {
    res.removeListener('close', onResClose);
  }
}

module.exports = {
  buildContentDisposition,
  buildETag,
  parseByteRange,
  buildXAccelRedirectPath,
  serveFile,
  streamZipOfDirectory,
};
