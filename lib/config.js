'use strict';

function parseBool(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on') {
    return true;
  }
  if (normalized === '0' || normalized === 'false' || normalized === 'no' || normalized === 'off') {
    return false;
  }
  return fallback;
}

function parseBoundedInt(value, fallback, min, max) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isFinite(parsed) || Number.isNaN(parsed)) return fallback;
  if (min !== undefined && parsed < min) return min;
  if (max !== undefined && parsed > max) return max;
  return parsed;
}

function parseTrustProxy(value) {
  if (value === undefined || value === null || value === '') return false;
  const trimmed = String(value).trim();
  const lower = trimmed.toLowerCase();
  if (lower === 'false' || lower === '0' || lower === 'no' || lower === 'off') return false;
  if (lower === 'true') return true;
  if (/^\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10);
  return trimmed;
}

function normalizeAccelPrefix(prefix) {
  const raw = String(prefix || '/_vault_internal').trim();
  const withLeading = raw.startsWith('/') ? raw : `/${raw}`;
  const cleaned = withLeading.replace(/\/+$/, '');
  return cleaned || '/_vault_internal';
}

function loadStreamingConfig(env = process.env) {
  return {
    maxFileSize: parseBoundedInt(env.MAX_FILE_SIZE, 104857600, 1),
    streamHighWaterMark: parseBoundedInt(env.STREAM_HIGH_WATER_MARK, 65536, 4096, 1048576),
    xAccelEnabled: parseBool(env.X_ACCEL_REDIRECT, false),
    xAccelPrefix: normalizeAccelPrefix(env.X_ACCEL_PREFIX),
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    requestTimeoutMs: parseBoundedInt(env.REQUEST_TIMEOUT_MS, 0, 0),
    uploadTimeoutMs: parseBoundedInt(env.UPLOAD_TIMEOUT_MS, 0, 0),
    zipCompressionLevel: parseBoundedInt(env.ZIP_COMPRESSION_LEVEL, 6, 0, 9),
  };
}

module.exports = {
  parseBool,
  parseBoundedInt,
  parseTrustProxy,
  normalizeAccelPrefix,
  loadStreamingConfig,
};
