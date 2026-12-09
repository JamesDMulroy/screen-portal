'use strict';

// Prints a bcrypt hash for PORTAL_PASS_HASH. The password is read from the
// terminal without echo, or from standard input when piped, so it never
// appears in the shell history or the process list.

const bcrypt = require('bcryptjs');

function readHidden(prompt) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    if (!stdin.isTTY) {
      let data = '';
      stdin.setEncoding('utf8');
      stdin.on('data', (chunk) => { data += chunk; });
      stdin.on('end', () => resolve(data.replace(/\r?\n$/, '')));
      return;
    }
    process.stderr.write(prompt);
    let text = '';
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.resume();
    stdin.on('data', (key) => {
      for (const ch of key) {
        if (ch === '\r' || ch === '\n') {
          stdin.setRawMode(false); stdin.pause(); process.stderr.write('\n');
          return resolve(text);
        }
        if (ch === '\u0003') { stdin.setRawMode(false); return reject(new Error('Cancelled.')); }
        if (ch === '\u007f' || ch === '\b') text = text.slice(0, -1);
        else text += ch;
      }
    });
  });
}

readHidden('Password: ').then(async (password) => {
  if (password.length < 12) throw new Error('Use at least 12 characters.');
  if (Buffer.byteLength(password) > 72) throw new Error('bcrypt reads only the first 72 bytes; use a shorter password.');
  console.log(await bcrypt.hash(password, 12));
}).catch((e) => { console.error(e.message); process.exit(1); });
