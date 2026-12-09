'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadConfig, ConfigError } = require('../lib/config');
const { confine, safeFileName } = require('../lib/paths');
const auth = require('../lib/auth');
const { loginPage } = require('../lib/pages');
const { connectionSettings } = require('../lib/app');
const { connectOptions } = require('../lib/files');
const { baseEnv, filesEnv, PASSWORD } = require('./helpers');

test('config: a complete environment loads', () => {
  const c = loadConfig(baseEnv());
  assert.equal(c.user, 'operator');
  assert.equal(c.remote.protocol, 'vnc');
  assert.equal(c.files, null);
  assert.equal(c.cookieSecure, false);
});

test('config: bad or missing values are refused with the variable named', () => {
  const bad = [
    [{ PORTAL_USER: '' }, /PORTAL_USER/],
    [{ SESSION_SECRET: 'short' }, /SESSION_SECRET/],
    [{ GUAC_CRYPT_KEY: 'k'.repeat(31) }, /GUAC_CRYPT_KEY/],
    [{ PORTAL_PASS_HASH: 'plain-password' }, /PORTAL_PASS_HASH/],
    [{ REMOTE_PROTOCOL: 'telnet' }, /REMOTE_PROTOCOL/],
    [{ REMOTE_PASSWORD: '' }, /REMOTE_PASSWORD/],
    [{ REMOTE_EXTRA_JSON: '[1]' }, /REMOTE_EXTRA_JSON/],
    [{ PORT: '99999' }, /PORT/],
    [{ COOKIE_SECURE: 'maybe' }, /COOKIE_SECURE/],
  ];
  for (const [extra, pattern] of bad) {
    assert.throws(() => loadConfig(baseEnv(extra)), (e) => e instanceof ConfigError && pattern.test(e.message));
  }
});

test('config: VNC without a password needs the explicit override', () => {
  const c = loadConfig(baseEnv({ REMOTE_PASSWORD: '', REMOTE_ALLOW_NO_PASSWORD: 'true' }));
  assert.ok(!c.remote.password);
});

test('config: file transfer settings', () => {
  const c = loadConfig(filesEnv());
  assert.equal(c.files.root, '/home/u');
  assert.equal(c.files.uploadDir, '/home/u/Uploads');
  assert.equal(c.files.maxUploadBytes, 1024 * 1024);
  assert.throws(() => loadConfig(filesEnv({ SFTP_UPLOAD_DIR: '/etc' })), /SFTP_UPLOAD_DIR/);
  assert.throws(() => loadConfig(filesEnv({ SFTP_ROOT: '/home/u/../..' })), /SFTP_ROOT/);
  assert.throws(() => loadConfig(filesEnv({ SFTP_KEY_PATH: '/no/such/key' })), /SFTP_KEY_PATH/);
});

test('paths: requests stay inside the root', () => {
  assert.equal(confine('/home/u', undefined, '/home/u'), '/home/u');
  assert.equal(confine('/home/u', '/home/u/docs/', null), '/home/u/docs');
  assert.equal(confine('/home/u', '/home/u/a/../b', null), '/home/u/b');
  assert.equal(confine('/home/u', '/home/u/../../etc/passwd', null), null);
  assert.equal(confine('/home/u', '/home/user2', null), null);
  assert.equal(confine('/home/u', '..\\..\\etc', null), null);
  assert.equal(confine('/home/u', '/home/u/a\0b', null), null);
  assert.equal(confine('/home/u', ['/home/u'], null), null);
  assert.equal(confine('/', '/etc/../var', null), '/var');
});

test('paths: uploaded file names', () => {
  assert.equal(safeFileName('report.pdf'), 'report.pdf');
  assert.equal(safeFileName('C:\\Users\\me\\report.pdf'), 'report.pdf');
  assert.equal(safeFileName('../../etc/passwd'), 'passwd');
  assert.equal(safeFileName('..'), null);
  assert.equal(safeFileName('a\nb'), null);
  assert.equal(safeFileName(''), null);
  assert.equal(safeFileName('x'.repeat(256)), null);
});

test('auth: sessions verify, expire and resist tampering', () => {
  const config = loadConfig(baseEnv());
  const now = 1_000_000;
  const s = auth.issueSession(config, false, now);
  assert.equal(s.maxAge, null);
  assert.equal(auth.verifySession(config, s.token, now + 1000).sub, 'operator');
  assert.equal(auth.verifySession(config, s.token, now + 13 * 3600 * 1000), null);
  assert.equal(auth.verifySession(config, s.token + 'x', now), null);
  const forged = Buffer.from(JSON.stringify({ sub: 'operator', exp: now * 10 })).toString('base64url');
  assert.equal(auth.verifySession(config, forged + '.' + s.token.split('.')[1], now), null);
  const other = loadConfig(baseEnv({ SESSION_SECRET: 'z'.repeat(40) }));
  assert.equal(auth.verifySession(other, s.token, now), null);
  assert.equal(auth.verifySession(config, undefined, now), null);
  const kept = auth.issueSession(config, true, now);
  assert.equal(kept.maxAge, 30 * 24 * 3600 * 1000);
});

test('auth: cookie name and parsing', () => {
  assert.equal(auth.cookieName({ cookieSecure: true }), '__Host-sp_session');
  assert.equal(auth.readCookie('a=1; sp_session=abc.def; b=2', 'sp_session'), 'abc.def');
  assert.equal(auth.readCookie('xsp_session=1', 'sp_session'), null);
  assert.equal(auth.readCookie(undefined, 'sp_session'), null);
});

test('auth: same-origin check', () => {
  assert.equal(auth.sameOrigin({ origin: 'https://a.example', host: 'a.example' }), true);
  assert.equal(auth.sameOrigin({ origin: 'https://evil.example', host: 'a.example' }), false);
  assert.equal(auth.sameOrigin({ origin: 'null', host: 'a.example' }), false);
  assert.equal(auth.sameOrigin({ origin: 'null', host: 'a.example', 'sec-fetch-site': 'same-origin' }), true);
  assert.equal(auth.sameOrigin({ origin: 'null', host: 'a.example', 'sec-fetch-site': 'cross-site' }), false);
  assert.equal(auth.sameOrigin({ host: 'a.example', 'sec-fetch-site': 'same-origin' }), true);
  assert.equal(auth.sameOrigin({ host: 'a.example', 'sec-fetch-site': 'cross-site' }), false);
  assert.equal(auth.sameOrigin({ host: 'a.example' }), false);
});

test('auth: login check', async () => {
  const config = loadConfig(baseEnv());
  assert.equal(await auth.checkLogin(config, 'operator', PASSWORD), true);
  assert.equal(await auth.checkLogin(config, 'operator', 'wrong'), false);
  assert.equal(await auth.checkLogin(config, 'someone', PASSWORD), false);
});

test('auth: throttle blocks after the limit, resets after the window, stays bounded', () => {
  const t = new auth.Throttle(3, 1000, 10);
  for (let i = 0; i < 3; i++) { assert.equal(t.blocked('a', 0), false); t.fail('a', 0); }
  assert.equal(t.blocked('a', 500), true);
  assert.equal(t.blocked('b', 500), false);
  assert.equal(t.blocked('a', 1000), false);
  t.fail('a', 0); t.clear('a');
  assert.equal(t.blocked('a', 0), false);
  for (let i = 0; i < 50; i++) t.fail('k' + i, 0);
  assert.ok(t.table.size <= 10);
});

test('pages: device text is escaped', () => {
  const html = loginPage({ deviceName: '<img src=x>', deviceNote: '"note"' }, '<b>err</b>');
  assert.ok(!html.includes('<img src=x>'));
  assert.ok(!html.includes('<b>err</b>'));
  assert.ok(html.includes('&lt;img'));
});

test('connection settings come from the configuration', () => {
  const vnc = connectionSettings({ protocol: 'vnc', host: 'h', port: '5900', password: 'p', extra: { cursor: 'remote' } });
  assert.equal(vnc.hostname, 'h');
  assert.equal(vnc.password, 'p');
  assert.equal(vnc.cursor, 'remote');
  assert.equal('username' in vnc, false);
  const rdp = connectionSettings({ protocol: 'rdp', host: 'h', port: '3389', username: 'u', password: 'p', extra: {} });
  assert.equal(rdp.username, 'u');
  assert.equal(rdp.security, 'any');
});

test('files: host key pinning compares the SHA-256 fingerprint', () => {
  const crypto = require('crypto');
  const key = Buffer.from('host key bytes');
  const print = 'SHA256:' + crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
  const opts = connectOptions({ host: 'h', port: 22, username: 'u', privateKey: 'k', hostKeySha256: print });
  assert.equal(opts.hostVerifier(key), true);
  assert.equal(opts.hostVerifier(Buffer.from('another key')), false);
  assert.equal('hostVerifier' in connectOptions({ host: 'h', port: 22, username: 'u', privateKey: 'k' }), false);
});
