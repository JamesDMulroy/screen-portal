'use strict';

// Reads the whole configuration from environment variables and checks it.
// Nothing about the remote device is hard-coded anywhere else.

const fs = require('fs');

const PROTOCOLS = ['vnc', 'rdp', 'ssh'];
const DEFAULT_PORTS = { vnc: '5900', rdp: '3389', ssh: '22' };

class ConfigError extends Error {}

function int(env, name, fallback, min, max) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new ConfigError(`${name} must be a whole number from ${min} to ${max}`);
  }
  return n;
}

function bool(env, name, fallback) {
  const raw = (env[name] || '').toLowerCase();
  if (raw === '') return fallback;
  if (['1', 'true', 'yes', 'on'].includes(raw)) return true;
  if (['0', 'false', 'no', 'off'].includes(raw)) return false;
  throw new ConfigError(`${name} must be true or false`);
}

function required(env, name) {
  if (!env[name]) throw new ConfigError(`${name} is required`);
  return env[name];
}

// A remote path as SFTP sees it: forward slashes, leading slash, no trailing slash.
function remoteDir(value, name) {
  let p = String(value).replace(/\\/g, '/');
  if (p[0] !== '/') p = '/' + p;
  if (p.length > 1) p = p.replace(/\/+$/, '');
  if (p.split('/').includes('..')) throw new ConfigError(`${name} must not contain ".."`);
  return p || '/';
}

function loadConfig(env = process.env) {
  const protocol = (env.REMOTE_PROTOCOL || 'vnc').toLowerCase();
  if (!PROTOCOLS.includes(protocol)) {
    throw new ConfigError(`REMOTE_PROTOCOL must be one of ${PROTOCOLS.join(', ')}`);
  }

  const sessionSecret = required(env, 'SESSION_SECRET');
  if (Buffer.byteLength(sessionSecret) < 32) {
    throw new ConfigError('SESSION_SECRET must be at least 32 bytes');
  }
  const guacKey = required(env, 'GUAC_CRYPT_KEY');
  if (Buffer.byteLength(guacKey) !== 32) {
    throw new ConfigError('GUAC_CRYPT_KEY must be exactly 32 bytes');
  }
  const passHash = required(env, 'PORTAL_PASS_HASH');
  if (!/^\$2[aby]\$\d\d\$.{53}$/.test(passHash)) {
    throw new ConfigError('PORTAL_PASS_HASH must be a bcrypt hash (see scripts/hash-password.js)');
  }

  let extra = {};
  if (env.REMOTE_EXTRA_JSON) {
    try { extra = JSON.parse(env.REMOTE_EXTRA_JSON); } catch (e) {
      throw new ConfigError('REMOTE_EXTRA_JSON must be a JSON object');
    }
    if (!extra || typeof extra !== 'object' || Array.isArray(extra)) {
      throw new ConfigError('REMOTE_EXTRA_JSON must be a JSON object');
    }
  }

  const config = {
    port: int(env, 'PORT', 8090, 1, 65535),
    bind: env.BIND || '127.0.0.1',
    trustProxy: env.TRUST_PROXY || 'loopback',
    cookieSecure: bool(env, 'COOKIE_SECURE', true),
    sessionSecret,
    sessionHours: int(env, 'SESSION_HOURS', 12, 1, 24 * 30),
    rememberDays: int(env, 'REMEMBER_DAYS', 30, 1, 365),
    loginMaxAttempts: int(env, 'LOGIN_MAX_ATTEMPTS', 10, 1, 1000),
    loginWindowMinutes: int(env, 'LOGIN_WINDOW_MINUTES', 15, 1, 24 * 60),

    deviceName: (env.DEVICE_NAME || 'Remote device').slice(0, 60),
    deviceNote: (env.DEVICE_NOTE || '').slice(0, 80),

    user: required(env, 'PORTAL_USER'),
    passHash,

    guacKey,
    guacdHost: env.GUACD_HOST || '127.0.0.1',
    guacdPort: int(env, 'GUACD_PORT', 4822, 1, 65535),

    remote: {
      protocol,
      host: env.REMOTE_HOST || '127.0.0.1',
      port: String(int(env, 'REMOTE_PORT', Number(DEFAULT_PORTS[protocol]), 1, 65535)),
      username: env.REMOTE_USER || '',
      password: env.REMOTE_PASSWORD || '',
      extra,
    },

    files: null,
  };

  if (protocol === 'vnc' && !config.remote.password && !bool(env, 'REMOTE_ALLOW_NO_PASSWORD', false)) {
    throw new ConfigError('REMOTE_PASSWORD is required for VNC (set REMOTE_ALLOW_NO_PASSWORD=true to override)');
  }

  // File transfer is optional: it is on only when an SFTP host is named.
  if (env.SFTP_HOST) {
    const keyPath = required(env, 'SFTP_KEY_PATH');
    let privateKey;
    try { privateKey = fs.readFileSync(keyPath, 'utf8'); } catch (e) {
      throw new ConfigError(`SFTP_KEY_PATH is not readable: ${keyPath}`);
    }
    const root = remoteDir(required(env, 'SFTP_ROOT'), 'SFTP_ROOT');
    const uploadDir = remoteDir(env.SFTP_UPLOAD_DIR || root, 'SFTP_UPLOAD_DIR');
    if (root !== '/' && uploadDir !== root && !uploadDir.startsWith(root + '/')) {
      throw new ConfigError('SFTP_UPLOAD_DIR must be inside SFTP_ROOT');
    }
    config.files = {
      host: env.SFTP_HOST,
      port: int(env, 'SFTP_PORT', 22, 1, 65535),
      username: required(env, 'SFTP_USER'),
      privateKey,
      hostKeySha256: env.SFTP_HOST_KEY_SHA256 || '',
      root,
      uploadDir,
      maxUploadBytes: int(env, 'MAX_UPLOAD_MB', 2048, 1, 1024 * 1024) * 1024 * 1024,
    };
  }

  return config;
}

module.exports = { loadConfig, ConfigError, PROTOCOLS };
