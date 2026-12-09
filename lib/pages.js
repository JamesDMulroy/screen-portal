'use strict';

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

// `error` is always one of the fixed messages chosen in app.js, never request text.
function loginPage(config, error) {
  const name = escapeHtml(config.deviceName);
  const note = config.deviceNote ? `<div class="foot">${escapeHtml(config.deviceNote)}</div>` : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${name}: sign in</title>
<link rel="stylesheet" href="/assets/portal.css">
</head>
<body class="login">
<form class="card" method="post" action="/login" autocomplete="off">
<h1>${name}</h1>
<p class="sub">Live screen and control. Sign in to continue.</p>
${error ? `<div class="err" role="alert">${escapeHtml(error)}</div>` : ''}
<label for="u">Username</label>
<input id="u" name="username" type="text" autofocus autocapitalize="none" spellcheck="false" required>
<label for="p">Password</label>
<input id="p" name="password" type="password" required>
<div class="remember"><input id="r" name="remember" type="checkbox" value="on">
<label for="r">Stay signed in for ${config.rememberDays} days</label></div>
<button type="submit">Sign in</button>
${note}
</form>
</body>
</html>`;
}

module.exports = { loginPage, escapeHtml };
