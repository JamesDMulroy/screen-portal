'use strict';

const crypto = require('crypto');
const bcrypt = require('bcryptjs');

// Session cookie: base64url(JSON payload) + "." + HMAC-SHA256 of that text.
// "__Host-" makes browsers refuse the cookie unless it is Secure, host-only and Path=/.
function cookieName(config) {
  return config.cookieSecure ? '__Host-sp_session' : 'sp_session';
}

function sign(secret, text) {
  return crypto.createHmac('sha256', secret).update(text).digest('base64url');
}

function issueSession(config, remember, now = Date.now()) {
  const life = remember ? config.rememberDays * 24 * 3600 * 1000 : config.sessionHours * 3600 * 1000;
  const body = Buffer.from(JSON.stringify({ sub: config.user, exp: now + life })).toString('base64url');
  return { token: body + '.' + sign(config.sessionSecret, body), maxAge: remember ? life : null };
}

function verifySession(config, token, now = Date.now()) {
  if (typeof token !== 'string' || token.length > 512) return null;
  const dot = token.indexOf('.');
  if (dot < 1) return null;
  const body = token.slice(0, dot);
  const given = Buffer.from(token.slice(dot + 1));
  const expected = Buffer.from(sign(config.sessionSecret, body));
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  let data;
  try { data = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch (e) { return null; }
  if (!data || data.sub !== config.user || typeof data.exp !== 'number' || data.exp <= now) return null;
  return data;
}

function readCookie(header, name) {
  if (typeof header !== 'string') return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

function sessionFromHeaders(config, headers) {
  return verifySession(config, readCookie(headers.cookie, cookieName(config)));
}

// A state-changing request must come from this site's own pages. Browsers send
// Origin on every cross-site POST and on WebSocket handshakes; Sec-Fetch-Site
// covers the same-origin cases where Origin is left out.
function sameOrigin(headers) {
  const origin = headers.origin;
  // "null" is what a browser sends when a referrer policy or sandbox hides the origin.
  if (origin && origin !== 'null') {
    try { return new URL(origin).host === headers.host; } catch (e) { return false; }
  }
  return headers['sec-fetch-site'] === 'same-origin';
}

// Both checks always run, so a wrong user name costs the same time as a wrong password.
async function checkLogin(config, username, password) {
  const a = Buffer.from(String(username));
  const b = Buffer.from(config.user);
  const userOk = a.length === b.length && crypto.timingSafeEqual(a, b);
  const passOk = await bcrypt.compare(String(password).slice(0, 1024), config.passHash);
  return userOk && passOk;
}

// Failed sign-ins per client address in a fixed window. The table is bounded so
// a flood of addresses cannot grow memory without limit.
class Throttle {
  constructor(maxAttempts, windowMs, maxEntries = 10000) {
    this.maxAttempts = maxAttempts;
    this.windowMs = windowMs;
    this.maxEntries = maxEntries;
    this.table = new Map();
  }

  blocked(key, now = Date.now()) {
    const rec = this.table.get(key);
    if (!rec) return false;
    if (now - rec.start >= this.windowMs) { this.table.delete(key); return false; }
    return rec.count >= this.maxAttempts;
  }

  fail(key, now = Date.now()) {
    let rec = this.table.get(key);
    if (!rec || now - rec.start >= this.windowMs) {
      if (this.table.size >= this.maxEntries) this.prune(now);
      rec = { count: 0, start: now };
      this.table.set(key, rec);
    }
    rec.count++;
  }

  clear(key) { this.table.delete(key); }

  prune(now) {
    for (const [key, rec] of this.table) {
      if (now - rec.start >= this.windowMs) this.table.delete(key);
    }
    // Still full of live entries: drop the oldest tenth (Map keeps insertion order).
    let drop = this.table.size >= this.maxEntries ? Math.ceil(this.maxEntries / 10) : 0;
    for (const key of this.table.keys()) {
      if (drop-- <= 0) break;
      this.table.delete(key);
    }
  }
}

module.exports = {
  cookieName, issueSession, verifySession, readCookie, sessionFromHeaders, sameOrigin, checkLogin, Throttle,
};
