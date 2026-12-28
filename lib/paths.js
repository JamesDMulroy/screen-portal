'use strict';

const path = require('path');

// Turns a path sent by the browser into a remote SFTP path that is guaranteed
// to stay inside `root`. Returns null when the path is unusable or leaves it.
// Symbolic links on the remote device are not resolved here: point SFTP_ROOT
// at a folder whose links you trust, or restrict the SFTP account itself.
function confine(root, requested, fallback) {
  if (requested === undefined || requested === null || requested === '') return fallback;
  if (typeof requested !== 'string' || requested.includes('\0')) return null;
  let p = requested.replace(/\\/g, '/');
  if (p[0] !== '/') p = '/' + p;
  p = path.posix.normalize(p);
  while (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  if (root === '/') return p;
  if (p === root || p.startsWith(root + '/')) return p;
  return null;
}

// The last segment of an uploaded file's name, or null if it is not a usable name.
function safeFileName(name) {
  if (typeof name !== 'string') return null;
  const base = path.posix.basename(name.replace(/\\/g, '/'));
  if (!base || base === '.' || base === '..' || base.length > 255) return null;
  if (/[\0-\x1f<>:"|?*]/.test(base)) return null;
  return base;
}

module.exports = { confine, safeFileName };
