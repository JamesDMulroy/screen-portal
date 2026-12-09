'use strict';

const path = require('path');
const http = require('http');
const express = require('express');
const GuacamoleLite = require('guacamole-lite');
const Crypt = require('guacamole-lite/lib/Crypt'); // the library's own format for connection tokens

const auth = require('./auth');
const { loginPage } = require('./pages');
const { createFileRoutes } = require('./files');

const STATIC_DIR = path.join(__dirname, '..', 'static');

const CSP = [
  "default-src 'none'", "script-src 'self'", "style-src 'self'", "img-src 'self' data: blob:",
  "media-src 'self' blob:", "connect-src 'self'", "form-action 'self'", "base-uri 'none'", "frame-ancestors 'none'",
].join('; ');

// What guacd is told about the remote device. Everything comes from the configuration.
function connectionSettings(remote) {
  const base = { hostname: remote.host, port: remote.port };
  if (remote.username) base.username = remote.username;
  if (remote.password) base.password = remote.password;
  const byProtocol = {
    vnc: { 'color-depth': 24, cursor: 'local', autoretry: 5, 'clipboard-encoding': 'UTF-8' },
    rdp: { security: 'any', 'resize-method': 'display-update' },
    ssh: {},
  };
  return { ...base, ...byProtocol[remote.protocol], ...remote.extra };
}

function createPortal(config, options = {}) {
  const log = options.log || ((line) => console.error(line));
  const crypt = new Crypt('AES-256-CBC', config.guacKey);
  const cookie = auth.cookieName(config);
  const throttle = new auth.Throttle(config.loginMaxAttempts, config.loginWindowMinutes * 60 * 1000);

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);

  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': CSP,
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      // Not "no-referrer": that makes browsers send "Origin: null" on the sign-in form itself.
      'Referrer-Policy': 'same-origin',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Permissions-Policy': 'clipboard-read=(self), clipboard-write=(self), fullscreen=(self), camera=(), microphone=(), geolocation=()',
    });
    if (config.cookieSecure) res.set('Strict-Transport-Security', 'max-age=31536000');
    next();
  });

  const signedIn = (req) => auth.sessionFromHeaders(config, req.headers);
  // Pages send the visitor to the sign-in form; API calls get a plain 401.
  function requireAuth(req, res, next) {
    if (signedIn(req)) return next();
    if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Sign in again.' });
    res.redirect('/login');
  }
  function requireSameOrigin(req, res, next) {
    if (auth.sameOrigin(req.headers)) return next();
    res.status(403).type('text').send('This request did not come from the portal page.');
  }
  const cookieOptions = { httpOnly: true, secure: config.cookieSecure, sameSite: 'lax', path: '/' };

  app.get('/healthz', (req, res) => res.type('text').send('ok'));

  app.get('/login', (req, res) => {
    if (signedIn(req)) return res.redirect('/');
    res.set('Cache-Control', 'no-store').type('html').send(loginPage(config, null));
  });

  app.post('/login', requireSameOrigin, express.urlencoded({ extended: false, limit: '4kb' }), async (req, res) => {
    const ip = req.ip || 'unknown';
    const body = req.body || {};
    res.set('Cache-Control', 'no-store');
    if (throttle.blocked(ip)) {
      return res.status(429).type('html')
        .send(loginPage(config, `Too many attempts. Wait ${config.loginWindowMinutes} minutes.`));
    }
    let ok = false;
    try { ok = await auth.checkLogin(config, body.username || '', body.password || ''); } catch (e) { log('login: ' + e.message); }
    if (!ok) {
      throttle.fail(ip);
      return res.status(401).type('html').send(loginPage(config, 'Wrong user name or password.'));
    }
    throttle.clear(ip);
    const session = auth.issueSession(config, body.remember === 'on');
    res.cookie(cookie, session.token, session.maxAge ? { ...cookieOptions, maxAge: session.maxAge } : cookieOptions);
    res.redirect('/');
  });

  app.post('/logout', requireSameOrigin, (req, res) => {
    res.clearCookie(cookie, cookieOptions);
    res.redirect('/login');
  });

  // What the page needs to start: the encrypted connection description for guacd
  // (it holds the device password, which the browser cannot read) and display names.
  app.get('/api/session', requireAuth, (req, res) => {
    const token = crypt.encrypt({ connection: { type: config.remote.protocol, settings: connectionSettings(config.remote) } });
    res.set('Cache-Control', 'no-store').json({
      token,
      name: config.deviceName,
      protocol: config.remote.protocol,
      files: config.files ? { home: config.files.root, upload: config.files.uploadDir } : null,
    });
  });

  const fileRoutes = config.files
    ? createFileRoutes(config.files, { requireAuth, requireSameOrigin, log, connect: options.sftpConnect })
    : null;
  if (fileRoutes) fileRoutes.mount(app);

  // Scripts and styles hold no secrets. "no-cache" makes browsers revalidate, so an update always takes effect.
  app.use('/assets', express.static(path.join(STATIC_DIR, 'assets'), {
    etag: true, index: false, setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache'),
  }));

  app.get('/', requireAuth, (req, res) => {
    res.set('Cache-Control', 'no-store').sendFile(path.join(STATIC_DIR, 'desktop.html'));
  });

  const server = http.createServer(app);

  // The screen stream. A connection is accepted only from this site's own page
  // and only with a live session; a copied connection token is not enough.
  const screenSize = ['width', 'height', 'dpi'];
  const guac = new GuacamoleLite(
    {
      server,
      path: '/guac',
      verifyClient: (info, done) => {
        if (!auth.sameOrigin(info.req.headers)) return done(false, 403, 'Forbidden');
        if (!auth.sessionFromHeaders(config, info.req.headers)) return done(false, 401, 'Unauthorized');
        done(true);
      },
    },
    { host: config.guacdHost, port: config.guacdPort },
    {
      crypt: { cypher: 'AES-256-CBC', key: config.guacKey },
      log: { level: 'ERRORS' },
      // The library default of 10 s drops slow or briefly stalled browsers.
      maxInactivityTime: 300000,
      connectionDefaultSettings: {
        vnc: { width: 1920, height: 1080, dpi: 96 },
        rdp: { width: 1920, height: 1080, dpi: 96 },
        ssh: { width: 1280, height: 800, dpi: 96 },
      },
      allowedUnencryptedConnectionSettings: { vnc: screenSize, rdp: screenSize, ssh: screenSize },
    },
  );
  guac.on('error', (connection, error) => log('guac: ' + (error && error.message ? error.message : error)));

  async function close() {
    try { guac.close(); } catch (e) { /* not started */ }
    if (fileRoutes) await fileRoutes.close();
    await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
  }

  return { app, server, close, throttle };
}

module.exports = { createPortal, connectionSettings, CSP };
