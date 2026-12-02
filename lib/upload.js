'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const busboy = require('busboy');

const {
  resolveSafePath,
  assertNoSymlinkEscape,
  sanitizeFilename,
  createExclusiveTempFile,
  commitTempFileToDir,
} = require('./storage');

class UploadError extends Error {
  constructor(status, message, code = 'UPLOAD_ERROR') {
    super(message);
    this.name = 'UploadError';
    this.status = status;
    this.code = code;
  }
}

function formatBytes(bytes) {
  if (!bytes) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`;
}

function noop() {}

function pipeRequestToDestination(req, dest) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      req.removeListener('error', onReqError);
      req.removeListener('aborted', onReqAborted);
      dest.removeListener('error', onDestError);
      dest.removeListener('finish', onDestFinish);
      dest.on('error', noop);
    };
    const onReqError = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      req.unpipe(dest);
      if (!dest.destroyed) dest.destroy(err);
      reject(err);
    };
    const onReqAborted = () => {
      onReqError(new UploadError(499, 'Client disconnected during upload', 'CLIENT_DISCONNECTED'));
    };
    const onDestError = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      req.unpipe(dest);
      req.pause();
      reject(err);
    };
    const onDestFinish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    req.on('error', onReqError);
    req.on('aborted', onReqAborted);
    dest.on('error', onDestError);
    dest.on('finish', onDestFinish);
    req.pipe(dest);
  });
}

function drainBriefly(req, { maxBytes = 4 * 1024 * 1024, maxMs = 200 } = {}) {
  if (!req || req.destroyed || req.readableEnded || req.complete) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let drained = 0;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      req.removeListener('data', onData);
      req.removeListener('end', finish);
      req.removeListener('close', finish);
      req.removeListener('error', finish);
      resolve();
    };
    const onData = (chunk) => {
      drained += chunk.length;
      if (drained >= maxBytes) {
        req.pause();
        finish();
      }
    };
    const timer = setTimeout(() => {
      req.pause();
      finish();
    }, maxMs);
    if (typeof timer.unref === 'function') timer.unref();
    req.on('data', onData);
    req.once('end', finish);
    req.once('close', finish);
    req.once('error', finish);
    req.resume();
  });
}

function createUploadHandler({
  uploadDir,
  stagingDir,
  config,
  quotaManager,
  tempRegistry,
}) {
  return async function handleUpload(req, res) {
    const uploadId = crypto.randomUUID();
    const contentType = String(req.headers['content-type'] || '').toLowerCase();
    const isMultipart = contentType.includes('multipart/form-data');
    const rawHeaderFilename = req.headers['x-file-name'] || req.query.filename;

    if (!isMultipart && !rawHeaderFilename) {
      return res.status(400).json({ error: 'No file uploaded' });
    }

    await quotaManager.getCommittedBytes();
    const quotaLimit = await quotaManager.getQuotaLimitBytes();
    if (quotaLimit !== null && (quotaManager.committedBytes + quotaManager.totalReservedBytes) >= quotaLimit) {
      return res.status(400).json({ error: 'Not enough storage space available' });
    }

    const rawContentLength = req.headers['content-length'];
    const parsedContentLength = rawContentLength !== undefined ? Number(rawContentLength) : null;
    if (parsedContentLength !== null && (!Number.isFinite(parsedContentLength) || parsedContentLength < 0)) {
      return res.status(400).json({ error: 'Invalid Content-Length' });
    }

    if (parsedContentLength !== null) {
      const overheadAllowance = isMultipart ? 1024 * 1024 : 0;
      if (parsedContentLength > config.maxFileSize + overheadAllowance) {
        return res.status(400).json({
          error: `File is too large. Maximum size is ${formatBytes(config.maxFileSize)}.`,
        });
      }
      if (!isMultipart && quotaLimit !== null && (quotaManager.committedBytes + quotaManager.totalReservedBytes + parsedContentLength) > quotaLimit) {
        return res.status(400).json({ error: 'Not enough storage space available' });
      }
    }

    let tempFile = null;
    let completed = false;
    let bytesWritten = 0;
    let currentPathField = typeof req.query.currentPath === 'string'
      ? req.query.currentPath
      : (typeof req.headers['x-upload-path'] === 'string' ? req.headers['x-upload-path'] : '');
    let rawFilename = typeof rawHeaderFilename === 'string' ? rawHeaderFilename : null;
    let fileHandled = false;
    let fileTruncated = false;
    let abortedError = null;
    let inactivityTimer = null;
    let activeStreamToAbort = null;
    let filePipelinePromise = null;

    const resetInactivityTimer = () => {
      if (config.uploadTimeoutMs <= 0) return;
      if (inactivityTimer) clearTimeout(inactivityTimer);
      inactivityTimer = setTimeout(() => {
        const timeoutErr = new UploadError(408, 'Upload timed out due to inactivity', 'UPLOAD_TIMEOUT');
        if (!abortedError) abortedError = timeoutErr;
        if (activeStreamToAbort && !activeStreamToAbort.destroyed) {
          activeStreamToAbort.destroy(timeoutErr);
        }
      }, config.uploadTimeoutMs);
      if (typeof inactivityTimer.unref === 'function') {
        inactivityTimer.unref();
      }
    };

    const onDisconnect = () => {
      if (completed || abortedError) return;
      const err = new UploadError(499, 'Client disconnected during upload', 'CLIENT_DISCONNECTED');
      abortedError = err;
      if (activeStreamToAbort && !activeStreamToAbort.destroyed) {
        activeStreamToAbort.destroy(err);
      }
    };

    const onReqAborted = () => onDisconnect();
    const onReqClose = () => {
      if (!req.complete && !completed) {
        onDisconnect();
      }
    };
    const onResClose = () => {
      if (!res.writableEnded && !completed) {
        onDisconnect();
      }
    };

    req.on('aborted', onReqAborted);
    req.on('close', onReqClose);
    res.on('close', onResClose);

    const createMeterTransform = () => new Transform({
      highWaterMark: config.streamHighWaterMark,
      transform(chunk, _encoding, callback) {
        resetInactivityTimer();
        if (abortedError) {
          return callback(abortedError);
        }
        if (bytesWritten + chunk.length > config.maxFileSize) {
          return callback(new UploadError(
            400,
            `File is too large. Maximum size is ${formatBytes(config.maxFileSize)}.`,
            'LIMIT_FILE_SIZE'
          ));
        }
        const reservation = quotaManager.tryReserveChunk(uploadId, chunk.length, quotaLimit);
        if (!reservation.ok) {
          return callback(new UploadError(400, 'Not enough storage space available', 'QUOTA_EXCEEDED'));
        }
        bytesWritten += chunk.length;
        callback(null, chunk);
      },
    });

    try {
      resetInactivityTimer();

      if (isMultipart) {
        const bb = busboy({
          headers: req.headers,
          highWaterMark: config.streamHighWaterMark,
          fileHwm: config.streamHighWaterMark,
          limits: {
            files: 1,
            fileSize: config.maxFileSize,
            fields: 20,
            fieldSize: 64 * 1024,
          },
        });
        bb.on('error', noop);
        activeStreamToAbort = bb;

        bb.on('field', (fieldname, value) => {
          resetInactivityTimer();
          if (fieldname === 'currentPath' && typeof value === 'string') {
            currentPathField = value;
          }
        });

        bb.on('filesLimit', () => {
          const err = new UploadError(400, 'Only one file per upload request is supported', 'LIMIT_FILE_COUNT');
          if (!abortedError) abortedError = err;
          if (!bb.destroyed) bb.destroy(err);
        });

        bb.on('fieldsLimit', () => {
          const err = new UploadError(400, 'Too many form fields', 'LIMIT_FIELD_COUNT');
          if (!abortedError) abortedError = err;
          if (!bb.destroyed) bb.destroy(err);
        });

        bb.on('file', (fieldname, fileStream, info) => {
          if (fieldname !== 'file') {
            fileStream.resume();
            const err = new UploadError(400, 'Unexpected upload field', 'LIMIT_UNEXPECTED_FILE');
            if (!abortedError) abortedError = err;
            if (!bb.destroyed) bb.destroy(err);
            return;
          }
          if (fileHandled) {
            fileStream.resume();
            return;
          }
          fileHandled = true;
          rawFilename = info && info.filename ? info.filename : 'file';
          fileStream.pause();

          let earlyFileErr = null;
          const onEarlyFileErr = (err) => {
            if (!earlyFileErr) earlyFileErr = err;
          };
          fileStream.on('error', onEarlyFileErr);

          fileStream.on('limit', () => {
            fileTruncated = true;
            const err = new UploadError(
              400,
              `File is too large. Maximum size is ${formatBytes(config.maxFileSize)}.`,
              'LIMIT_FILE_SIZE'
            );
            if (!abortedError) abortedError = err;
            fileStream.destroy(err);
          });

          filePipelinePromise = (async () => {
            tempFile = await createExclusiveTempFile(
              stagingDir,
              config.streamHighWaterMark,
              tempRegistry
            );
            if (earlyFileErr) {
              throw earlyFileErr;
            }
            if (abortedError) {
              throw abortedError;
            }
            fileStream.removeListener('error', onEarlyFileErr);
            const meter = createMeterTransform();
            await pipeline(fileStream, meter, tempFile.writeStream);
          })();

          filePipelinePromise.catch((err) => {
            if (!abortedError) abortedError = err;
            if (!bb.destroyed) bb.destroy(err);
          });
        });

        await pipeRequestToDestination(req, bb);
        if (filePipelinePromise) {
          await filePipelinePromise;
        }
      } else {
        // Raw direct-to-disk streaming upload (non-multipart)
        const preTargetDir = resolveSafePath(uploadDir, currentPathField);
        if (!preTargetDir) {
          throw new UploadError(403, 'Forbidden', 'FORBIDDEN');
        }
        const preSafety = await assertNoSymlinkEscape(uploadDir, preTargetDir, { mustExist: false });
        if (!preSafety.ok) {
          throw new UploadError(403, 'Forbidden', 'FORBIDDEN');
        }

        fileHandled = true;
        tempFile = await createExclusiveTempFile(stagingDir, config.streamHighWaterMark, tempRegistry);
        const meter = createMeterTransform();
        activeStreamToAbort = meter;
        filePipelinePromise = pipeline(meter, tempFile.writeStream);
        filePipelinePromise.catch((err) => {
          if (!abortedError) abortedError = err;
          if (!meter.destroyed) meter.destroy(err);
        });
        await pipeRequestToDestination(req, meter);
        await filePipelinePromise;

        if (parsedContentLength !== null && bytesWritten !== parsedContentLength) {
          throw new UploadError(400, 'Incomplete upload: received byte count mismatch', 'INCOMPLETE_UPLOAD');
        }
      }

      if (abortedError) {
        throw abortedError;
      }
      if (!fileHandled || !tempFile) {
        throw new UploadError(400, 'No file uploaded', 'NO_FILE');
      }
      if (fileTruncated) {
        throw new UploadError(
          400,
          `File is too large. Maximum size is ${formatBytes(config.maxFileSize)}.`,
          'LIMIT_FILE_SIZE'
        );
      }

      const targetDir = resolveSafePath(uploadDir, currentPathField);
      if (!targetDir) {
        throw new UploadError(403, 'Forbidden', 'FORBIDDEN');
      }
      const safety = await assertNoSymlinkEscape(uploadDir, targetDir, { mustExist: false });
      if (!safety.ok) {
        throw new UploadError(403, 'Forbidden', 'FORBIDDEN');
      }

      const tempStat = await fs.promises.stat(tempFile.tempPath);
      if (tempStat.size !== bytesWritten) {
        throw new UploadError(500, 'Uploaded file size verification failed', 'SIZE_MISMATCH');
      }

      const sanitizedName = sanitizeFilename(rawFilename);
      const { finalName } = await commitTempFileToDir(
        tempFile.tempPath,
        targetDir,
        sanitizedName,
        config.streamHighWaterMark
      );

      tempRegistry.untrack(tempFile.tempPath);
      quotaManager.commitUpload(uploadId, bytesWritten);
      completed = true;

      const cleanTargetPath = String(currentPathField || '')
        .replace(/\\/g, '/')
        .replace(/^\/+|\/+$/g, '');
      const relativeResultPath = cleanTargetPath ? `${cleanTargetPath}/${finalName}` : finalName;

      return res.json({
        success: true,
        file: {
          name: finalName,
          path: relativeResultPath,
          size: bytesWritten,
        },
      });
    } catch (err) {
      if (filePipelinePromise) {
        await filePipelinePromise.catch(() => {});
      }
      if (tempFile) {
        await tempFile.cleanup();
      }
      quotaManager.releaseUpload(uploadId);

      if (res.headersSent || res.writableEnded || res.destroyed) {
        return;
      }

      if (err instanceof UploadError && err.status === 499) {
        return;
      }

      await drainBriefly(req);
      if (res.headersSent || res.writableEnded || res.destroyed) {
        return;
      }
      res.setHeader('Connection', 'close');

      if (err instanceof UploadError) {
        return res.status(err.status).json({ error: err.message });
      }
      if (err && err.code === 'ENOSPC') {
        return res.status(507).json({ error: 'Not enough disk space available on server' });
      }
      if (err && (err.code === 'EACCES' || err.code === 'EPERM')) {
        return res.status(500).json({ error: 'Storage permission error' });
      }
      if (err && (err.code === 'ERR_STREAM_PREMATURE_CLOSE' || err.message === 'Unexpected end of form' || err.message === 'Multipart: Boundary not found')) {
        return res.status(400).json({ error: 'Upload stream interrupted or malformed' });
      }
      console.error('Upload streaming error:', err);
      return res.status(500).json({ error: 'Failed to save file' });
    } finally {
      if (inactivityTimer) clearTimeout(inactivityTimer);
      req.removeListener('aborted', onReqAborted);
      req.removeListener('close', onReqClose);
      res.removeListener('close', onResClose);
      if (!completed) {
        if (tempFile) {
          await tempFile.cleanup();
        }
        quotaManager.releaseUpload(uploadId);
      }
    }
  };
}

module.exports = {
  UploadError,
  createUploadHandler,
  formatBytes,
};
