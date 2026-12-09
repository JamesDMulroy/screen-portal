'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('net');
const { PassThrough } = require('stream');
const WebSocket = require('ws');
const { baseEnv, filesEnv, startPortal, signIn, PASSWORD } = require('./helpers');

test('pages and headers', async (t) => {
  const p = await startPortal();
  t.after(p.stop);

  const health = await fetch(p.base + '/healthz');
  assert.equal(await health.text(), 'ok');

  const root = await fetch(p.base + '/', { redirect: 'manual' });
  assert.equal(root.status, 302);
  assert.equal(root.headers.get('location'), '/login');

  const login = await fetch(p.base + '/login');
  assert.equal(login.status, 200);
  const html = await login.text();
  assert.ok(html.includes('Test &lt;device&gt;'));
  assert.ok(!/<script(?![^>]*\bsrc=)/i.test(html), 'no inline script');
  assert.match(login.headers.get('content-security-policy'), /default-src 'none'/);
  assert.equal(login.headers.get('x-frame-options'), 'DENY');
  assert.equal(login.headers.get('referrer-policy'), 'same-origin');
  assert.equal(login.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(login.headers.get('x-powered-by'), null);
  assert.equal(login.headers.get('strict-transport-security'), null); // COOKIE_SECURE=false in tests

  const api = await fetch(p.base + '/api/session');
  assert.equal(api.status, 401);
  const noFiles = await fetch(p.base + '/api/files');
  assert.equal(noFiles.status, 404);

  for (const asset of ['portal.css', 'desktop.js', 'guacamole-common.js']) {
    const res = await fetch(p.base + '/assets/' + asset);
    assert.equal(res.status, 200, asset);
    assert.equal(res.headers.get('cache-control'), 'no-cache');
    await res.arrayBuffer();
  }
  const traversal = await fetch(p.base + '/assets/..%2f..%2fpackage.json');
  assert.notEqual(traversal.status, 200);
});

test('HTTPS mode sets HSTS and a __Host- cookie', async (t) => {
  const p = await startPortal(baseEnv({ COOKIE_SECURE: 'true' }));
  t.after(p.stop);
  const { res, cookie } = await signIn(p.base);
  assert.equal(res.status, 302);
  assert.match(res.headers.get('strict-transport-security'), /max-age=31536000/);
  assert.match(cookie, /^__Host-sp_session=/);
  assert.match(res.headers.get('set-cookie'), /Secure/);
  assert.match(res.headers.get('set-cookie'), /HttpOnly/);
  assert.match(res.headers.get('set-cookie'), /SameSite=Lax/);
});

test('sign-in, session and sign-out', async (t) => {
  const p = await startPortal();
  t.after(p.stop);

  const wrong = await signIn(p.base, 'wrong password');
  assert.equal(wrong.res.status, 401);
  assert.equal(wrong.cookie, null);

  const foreign = await fetch(p.base + '/login', {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'https://evil.example' },
    body: new URLSearchParams({ username: 'operator', password: PASSWORD }),
  });
  assert.equal(foreign.status, 403);

  const { res, cookie } = await signIn(p.base);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/');
  assert.ok(cookie);

  const page = await fetch(p.base + '/', { headers: { Cookie: cookie } });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.ok(html.includes('id="display"'));
  assert.ok(!/<script(?![^>]*\bsrc=)/i.test(html), 'no inline script');
  assert.ok(!/\sstyle=|<style/i.test(html), 'no inline style');

  const api = await fetch(p.base + '/api/session', { headers: { Cookie: cookie } });
  assert.equal(api.status, 200);
  const data = await api.json();
  assert.equal(data.name, 'Test <device>');
  assert.equal(data.protocol, 'vnc');
  assert.equal(data.files, null);
  assert.ok(data.token.length > 40);
  assert.ok(!JSON.stringify(data).includes('device-secret'), 'the device password never reaches the browser in clear');
  assert.ok(!Buffer.from(data.token, 'base64').toString().includes('device-secret'));

  const forged = await fetch(p.base + '/api/session', { headers: { Cookie: cookie + 'x' } });
  assert.equal(forged.status, 401);

  const out = await fetch(p.base + '/logout', { method: 'POST', redirect: 'manual', headers: { Origin: p.base, Cookie: cookie } });
  assert.equal(out.status, 302);
  assert.match(out.headers.get('set-cookie'), /sp_session=;/);
  const outForeign = await fetch(p.base + '/logout', { method: 'POST', redirect: 'manual', headers: { Origin: 'https://evil.example' } });
  assert.equal(outForeign.status, 403);
});

test('repeated wrong passwords are throttled', async (t) => {
  const p = await startPortal(baseEnv({ LOGIN_MAX_ATTEMPTS: '3' }));
  t.after(p.stop);
  for (let i = 0; i < 3; i++) assert.equal((await signIn(p.base, 'wrong password')).res.status, 401);
  const blocked = await signIn(p.base); // even the right password waits out the window
  assert.equal(blocked.res.status, 429);
  assert.equal(blocked.cookie, null);
});

// ---- screen stream ----

function wsStatus(url, headers) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, 'guacamole', { headers });
    ws.on('unexpected-response', (req, res) => { resolve(res.statusCode); req.destroy(); });
    ws.on('open', () => { resolve('open'); ws.close(); });
    ws.on('error', () => resolve('error'));
  });
}

test('screen stream refuses visitors without a session or from another site', async (t) => {
  const p = await startPortal();
  t.after(p.stop);
  const { cookie } = await signIn(p.base);
  const url = `ws://127.0.0.1:${p.port}/guac?token=x`;
  assert.equal(await wsStatus(url, { Origin: p.base }), 401);
  assert.equal(await wsStatus(url, { Origin: 'https://evil.example', Cookie: cookie }), 403);
  assert.equal(await wsStatus(url, { Cookie: cookie }), 403); // no Origin at all
  assert.notEqual(await wsStatus(`ws://127.0.0.1:${p.port}/other`, { Origin: p.base, Cookie: cookie }), 'open');
});

test('a signed-in page reaches guacd with the configured device settings', async (t) => {
  // A stand-in guacd: records the handshake and answers the way guacd does.
  let received = '';
  const gotConnect = new Promise((resolve) => {
    const guacd = net.createServer((sock) => {
      sock.on('error', () => {});
      sock.on('data', (chunk) => {
        const first = received === '';
        received += chunk.toString();
        if (first) sock.write('4.args,13.VERSION_1_5_0,8.hostname,4.port,8.password;');
        if (/\d+\.connect,/.test(received)) resolve();
      });
    });
    t.after(() => new Promise((r) => guacd.close(r)));
    guacd.listen(0, '127.0.0.1', async () => {
      const p = await startPortal(baseEnv({ GUACD_PORT: String(guacd.address().port) }));
      t.after(p.stop);
      const { cookie } = await signIn(p.base);
      const data = await (await fetch(p.base + '/api/session', { headers: { Cookie: cookie } })).json();
      const ws = new WebSocket(
        `ws://127.0.0.1:${p.port}/guac?token=${encodeURIComponent(data.token)}&width=800&height=600&dpi=96&hostname=evil`,
        'guacamole', { headers: { Origin: p.base, Cookie: cookie } },
      );
      ws.on('error', () => {});
      t.after(() => ws.terminate());
    });
  });
  await gotConnect;
  assert.match(received, /^6\.select,3\.vnc;/);
  assert.match(received, /4\.size,3\.800,3\.600,2\.96;/);
  assert.match(received, /9\.127\.0\.0\.1,4\.5900,13\.device-secret;/); // hostname, port, password from the config
  assert.ok(!received.includes('evil'), 'the browser cannot override the device address');
});

// ---- file transfer ----

function fakeSftp(store, calls) {
  return async () => ({
    async list(dir) {
      calls.push(['list', dir]);
      if (dir === '/home/u/broken') throw new Error('secret internal detail');
      return [
        { name: 'b.txt', type: '-', size: 3, modifyTime: 2 },
        { name: 'Docs', type: 'd', size: 0, modifyTime: 1 },
        { name: 'a.txt', type: '-', size: 5, modifyTime: 3 },
      ];
    },
    async stat(p) {
      if (p === '/home/u/Docs') return { isDirectory: true };
      if (!(p in store)) throw new Error('No such file');
      return { isDirectory: false, size: store[p].length };
    },
    async get(p, out) { out.end(store[p]); },
    put(stream, remote, options) {
      calls.push(['put', remote, options && options.writeStreamOptions && options.writeStreamOptions.mode]);
      return new Promise((resolve, reject) => {
        const chunks = [];
        stream.pipe(new PassThrough()).on('data', (c) => chunks.push(c))
          .on('end', () => { store[remote] = Buffer.concat(chunks); resolve(); }).on('error', reject);
      });
    },
    async delete(remote) { calls.push(['delete', remote]); delete store[remote]; },
    async end() { calls.push(['end']); },
  });
}

test('file transfer: list, download, upload, limits and confinement', async (t) => {
  const store = { '/home/u/a.txt': Buffer.from('hello') };
  const calls = [];
  const p = await startPortal(filesEnv(), { sftpConnect: fakeSftp(store, calls) });
  t.after(p.stop);
  const { cookie } = await signIn(p.base);
  const auth = { Cookie: cookie };

  assert.equal((await fetch(p.base + '/api/files')).status, 401);
  assert.equal((await fetch(p.base + '/api/download?path=/home/u/a.txt')).status, 401);

  const session = await (await fetch(p.base + '/api/session', { headers: auth })).json();
  assert.deepEqual(session.files, { home: '/home/u', upload: '/home/u/Uploads' });

  const listing = await (await fetch(p.base + '/api/files', { headers: auth })).json();
  assert.equal(listing.path, '/home/u');
  assert.deepEqual(listing.entries.map((e) => e.name), ['Docs', 'a.txt', 'b.txt']);

  const outside = await fetch(p.base + '/api/files?path=' + encodeURIComponent('/home/u/../../etc'), { headers: auth });
  assert.equal(outside.status, 400);

  const broken = await fetch(p.base + '/api/files?path=/home/u/broken', { headers: auth });
  assert.equal(broken.status, 502);
  assert.ok(!(await broken.text()).includes('secret internal detail'));
  assert.ok(p.logs.some((l) => l.includes('secret internal detail')));

  const dl = await fetch(p.base + '/api/download?path=/home/u/a.txt', { headers: auth });
  assert.equal(dl.status, 200);
  assert.equal(await dl.text(), 'hello');
  assert.match(dl.headers.get('content-disposition'), /^attachment; filename\*=UTF-8''a\.txt$/);
  assert.equal(dl.headers.get('content-type'), 'application/octet-stream');
  assert.equal((await fetch(p.base + '/api/download?path=/home/u/none.txt', { headers: auth })).status, 404);
  assert.equal((await fetch(p.base + '/api/download?path=/home/u/Docs', { headers: auth })).status, 400);
  assert.equal((await fetch(p.base + '/api/download?path=/etc/passwd', { headers: auth })).status, 400);
  assert.equal((await fetch(p.base + '/api/download', { headers: auth })).status, 400);

  const form = () => { const f = new FormData(); f.append('file', new Blob(['data!']), '../../up.txt'); return f; };
  const noOrigin = await fetch(p.base + '/api/upload', { method: 'POST', headers: auth, body: form() });
  assert.equal(noOrigin.status, 403);
  const up = await fetch(p.base + '/api/upload', { method: 'POST', headers: { ...auth, Origin: p.base }, body: form() });
  assert.equal(up.status, 200);
  assert.deepEqual((await up.json()).uploaded, ['up.txt']);
  assert.equal(store['/home/u/Uploads/up.txt'].toString(), 'data!'); // the name's folders are dropped
  assert.deepEqual(calls.find((c) => c[0] === 'put'), ['put', '/home/u/Uploads/up.txt', 0o644]); // not world-writable

  const upOut = await fetch(p.base + '/api/upload?dir=/etc', { method: 'POST', headers: { ...auth, Origin: p.base }, body: form() });
  assert.equal(upOut.status, 400);

  const big = new FormData();
  big.append('file', new Blob([Buffer.alloc(1024 * 1024 + 10)]), 'big.bin');
  const tooBig = await fetch(p.base + '/api/upload', { method: 'POST', headers: { ...auth, Origin: p.base }, body: big });
  assert.equal(tooBig.status, 413);
  assert.equal('/home/u/Uploads/big.bin' in store, false, 'the cut-off file is removed from the device');
});
