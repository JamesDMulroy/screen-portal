'use strict';

// File transfer over SFTP, done here in Node rather than through guacd, so the
// screen stream and file transfer are independent of each other.
// Directory browsing reuses ONE connection (requests queue behind each other);
// each upload or download opens its own, so a long transfer never blocks browsing.

const crypto = require('crypto');
const Busboy = require('busboy');
const { confine, safeFileName } = require('./paths');

function connectOptions(files) {
  const opts = {
    host: files.host, port: files.port, username: files.username, privateKey: files.privateKey,
    readyTimeout: 20000, keepaliveInterval: 15000, keepaliveCountMax: 4,
  };
  if (files.hostKeySha256) {
    const want = files.hostKeySha256.replace(/^SHA256:/, '').replace(/=+$/, '');
    opts.hostVerifier = (key) => crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '') === want;
  }
  return opts;
}

function createFileRoutes(files, { requireAuth, requireSameOrigin, log, connect }) {
  const open = connect || (async () => {
    // ssh2-sftp-client is an ES module, so it is loaded on first use.
    const { default: SftpClient } = await import('ssh2-sftp-client');
    const client = new SftpClient();
    await client.connect(connectOptions(files));
    return client;
  });

  async function once(fn) {
    const client = await open();
    try { return await fn(client); } finally { try { await client.end(); } catch (e) { /* already closed */ } }
  }

  let shared = null;
  let queue = Promise.resolve();
  function withShared(fn) {
    const run = queue.then(async () => {
      if (!shared) shared = await open();
      try { return await fn(shared); } catch (e) {
        // Any failure may mean a dead connection: drop it so the next request reconnects.
        const dead = shared; shared = null;
        try { await dead.end(); } catch (x) { /* already closed */ }
        throw e;
      }
    });
    queue = run.then(() => {}, () => {});
    return run;
  }

  // The browser gets a short fixed message; the real cause goes to the log.
  function fail(res, status, message, err) {
    if (err) log('files: ' + message + ': ' + (err.message || err));
    if (!res.headersSent) res.status(status).json({ error: message });
    else res.destroy();
  }

  function list(req, res) {
    const dir = confine(files.root, req.query.path, files.root);
    if (!dir) return fail(res, 400, 'That folder is outside the shared area.');
    withShared((s) => s.list(dir)).then((items) => {
      const entries = items
        .filter((i) => i.name !== '.' && i.name !== '..')
        .map((i) => ({ name: i.name, dir: i.type === 'd', link: i.type === 'l', size: i.size, mtime: i.modifyTime }))
        .sort((a, b) => (a.dir !== b.dir ? (a.dir ? -1 : 1) : a.name.toLowerCase() < b.name.toLowerCase() ? -1 : 1));
      res.set('Cache-Control', 'no-store').json({ path: dir, entries });
    }).catch((e) => fail(res, 502, 'Could not open that folder.', e));
  }

  function download(req, res) {
    const p = confine(files.root, req.query.path, null);
    if (!p) return fail(res, 400, 'A file path inside the shared area is required.');
    const name = safeFileName(p) || 'file';
    once(async (s) => {
      let st;
      try { st = await s.stat(p); } catch (e) { return fail(res, 404, 'File not found.'); }
      if (st.isDirectory) return fail(res, 400, 'That is a folder, not a file.');
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (st.size != null) res.setHeader('Content-Length', st.size);
      res.setHeader('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(name));
      await s.get(p, res);
    }).catch((e) => fail(res, 502, 'The download failed.', e));
  }

  function upload(req, res) {
    const dir = confine(files.root, req.query.dir, files.uploadDir);
    if (!dir) return fail(res, 400, 'That folder is outside the shared area.');
    let bb;
    try {
      bb = Busboy({ headers: req.headers, limits: { files: 20, fileSize: files.maxUploadBytes } });
    } catch (e) { return fail(res, 400, 'Not a valid upload request.'); }

    const uploaded = [];
    let pending = 0, finished = false, problem = null, replied = false;
    function reply() {
      if (replied || !finished || pending > 0) return;
      replied = true;
      if (problem) res.status(problem.status).json({ error: problem.message, uploaded });
      else res.json({ ok: true, uploaded, dir });
    }
    function note(status, message, err) {
      if (err) log('files: ' + message + ': ' + (err.message || err));
      problem = problem || { status, message };
    }

    bb.on('file', (field, stream, info) => {
      const name = safeFileName(info && info.filename);
      if (!name) { note(400, 'A file name was not usable.'); stream.resume(); return; }
      pending++;
      const remote = (dir === '/' ? '' : dir) + '/' + name;
      let tooBig = false;
      stream.on('limit', () => { tooBig = true; });
      // Mode 0644: without it the SFTP server makes the file writable by everyone on the device.
      once((s) => s.put(stream, remote, { writeStreamOptions: { mode: 0o644 } }).then(async () => {
        if (!tooBig) { uploaded.push(name); return; }
        note(413, 'A file was larger than the upload limit.');
        try { await s.delete(remote); } catch (e) { /* nothing to remove */ }
      })).catch((e) => { note(502, 'The upload failed.', e); stream.resume(); })
        .then(() => { pending--; reply(); });
    });
    bb.on('close', () => { finished = true; reply(); });
    bb.on('error', (e) => { note(400, 'Not a valid upload request.', e); finished = true; reply(); });
    req.pipe(bb);
  }

  return {
    mount(app) {
      app.get('/api/files', requireAuth, list);
      app.get('/api/download', requireAuth, download);
      app.post('/api/upload', requireSameOrigin, requireAuth, upload);
    },
    async close() {
      const dead = shared; shared = null;
      if (dead) { try { await dead.end(); } catch (e) { /* already closed */ } }
    },
  };
}

module.exports = { createFileRoutes, connectOptions };
