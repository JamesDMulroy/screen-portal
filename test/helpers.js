'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const bcrypt = require('bcryptjs');
const { loadConfig } = require('../lib/config');
const { createPortal } = require('../lib/app');

const PASSWORD = 'correct horse battery';
const PASS_HASH = bcrypt.hashSync(PASSWORD, 4); // low cost: tests only

function baseEnv(extra = {}) {
  return {
    COOKIE_SECURE: 'false',
    PORTAL_USER: 'operator',
    PORTAL_PASS_HASH: PASS_HASH,
    SESSION_SECRET: 's'.repeat(40),
    GUAC_CRYPT_KEY: 'k'.repeat(32),
    REMOTE_PROTOCOL: 'vnc',
    REMOTE_HOST: '127.0.0.1',
    REMOTE_PORT: '5900',
    REMOTE_PASSWORD: 'device-secret',
    DEVICE_NAME: 'Test <device>',
    ...extra,
  };
}

function filesEnv(extra = {}) {
  const keyPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sp-test-')), 'key');
  fs.writeFileSync(keyPath, 'not a real key');
  return baseEnv({
    SFTP_HOST: '127.0.0.1', SFTP_USER: 'u', SFTP_KEY_PATH: keyPath,
    SFTP_ROOT: '/home/u', SFTP_UPLOAD_DIR: '/home/u/Uploads', MAX_UPLOAD_MB: '1', ...extra,
  });
}

// Starts a portal on a free loopback port. Returns { base, port, config, portal, logs, stop }.
async function startPortal(env = baseEnv(), options = {}) {
  const config = loadConfig(env);
  const logs = [];
  const portal = createPortal(config, { log: (line) => logs.push(line), ...options });
  await new Promise((resolve) => portal.server.listen(0, '127.0.0.1', resolve));
  const port = portal.server.address().port;
  return { base: `http://127.0.0.1:${port}`, port, config, portal, logs, stop: () => portal.close() };
}

// Signs in and returns the "name=value" cookie text.
async function signIn(base, password = PASSWORD, username = 'operator') {
  const res = await fetch(base + '/login', {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base },
    body: new URLSearchParams({ username, password }),
  });
  const set = res.headers.get('set-cookie');
  return { res, cookie: set ? set.split(';')[0] : null };
}

module.exports = { PASSWORD, PASS_HASH, baseEnv, filesEnv, startPortal, signIn };
