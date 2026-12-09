/* Live-screen client (guacamole-common-js over the portal's WebSocket).
   Screen, input and two-way text clipboard run through guacd.
   File transfer (browse, download, upload) uses the portal's own /api/*
   endpoints and does not depend on guacd. */
(function () {
  'use strict';

  var el = function (id) { return document.getElementById(id); };
  var dot = el('dot'), statusEl = el('status'), overlay = el('overlay'),
      ovmsg = el('ovmsg'), ovsub = el('ovsub'), spin = el('spin'), retry = el('retry'),
      stage = el('stage'), displayDiv = el('display'),
      drop = el('drop'), toastWrap = el('toasts'),
      filesPanel = el('files'), fileList = el('filelist'), pathEl = el('fpath'),
      fileInput = el('fileinput'), actions = el('actions'), menuBtn = el('btn-menu');

  var guac = null, keyboard = null, scale = 1, connected = false;
  var watchdog = null, attempt = 0;
  var deviceName = 'the device';
  var hasFiles = false, homePath = '/', uploadDir = '/', curPath = '/';
  var lastLocalClip = null, lastRemoteClip = null;

  function setStatus(txt, kind) {
    statusEl.textContent = txt;
    dot.className = kind === 'ok' ? 'ok' : kind === 'err' ? 'err' : '';
  }
  function showOverlay(msg, sub, showRetry, busy) {
    overlay.classList.remove('hidden');
    ovmsg.textContent = msg;
    ovsub.textContent = sub || '';
    spin.classList.toggle('hidden', !busy);
    retry.classList.toggle('hidden', !showRetry);
  }
  function hideOverlay() { overlay.classList.add('hidden'); }

  function toast(msg, kind) {
    var t = document.createElement('div');
    t.className = 'toast' + (kind === 'err' ? ' err' : '');
    t.textContent = msg;
    toastWrap.appendChild(t);
    setTimeout(function () { t.classList.add('show'); }, 10);
    setTimeout(function () { t.classList.remove('show'); setTimeout(function () { t.remove(); }, 300); }, 3800);
  }

  function rescale() {
    if (!guac) return;
    var disp = guac.getDisplay();
    var w = disp.getWidth(), h = disp.getHeight();
    if (!w || !h) return;
    scale = Math.min(stage.clientWidth / w, stage.clientHeight / h);
    if (!isFinite(scale) || scale <= 0) scale = 1;
    disp.scale(scale);
  }

  function cleanup() {
    if (watchdog) { clearTimeout(watchdog); watchdog = null; }
    try { if (keyboard) { keyboard.onkeydown = null; keyboard.onkeyup = null; } } catch (e) {}
    try { if (guac) guac.disconnect(); } catch (e) {}
    guac = null; connected = false;
  }

  function armWatchdog() {
    if (watchdog) clearTimeout(watchdog);
    watchdog = setTimeout(function () {
      if (connected) return;
      if (attempt < 5) {
        attempt++;
        setStatus('Retrying (' + attempt + ')…', 'warn');
        showOverlay('Reconnecting to ' + deviceName + '…', 'The screen stalled. Trying again.', false, true);
        connect();
      } else {
        setStatus('Stalled', 'err');
        showOverlay('The live screen did not start',
          'It connected but then stalled. Press Reconnect, or open this page in a private window: a browser extension may be blocking the stream.',
          true, false);
      }
    }, 30000);
  }

  function connect() {
    cleanup();
    showOverlay('Connecting to ' + deviceName + '…', 'Starting the session', false, true);
    setStatus('Connecting…', 'warn');

    fetch('/api/session', { credentials: 'same-origin', cache: 'no-store' })
      .then(function (r) {
        if (r.status === 401) { location.href = '/login'; throw new Error('auth'); }
        if (!r.ok) throw new Error('The portal answered ' + r.status + '.');
        return r.json();
      })
      .then(function (data) {
        deviceName = data.name || deviceName;
        document.title = deviceName + ': live screen';
        el('title').textContent = deviceName;
        el('drop').textContent = 'Drop to send to ' + deviceName;
        if (data.protocol === 'ssh') el('btn-cad').classList.add('hidden');
        hasFiles = !!data.files;
        if (hasFiles) {
          homePath = data.files.home || '/';
          uploadDir = data.files.upload || homePath;
          curPath = homePath;
        } else {
          el('btn-files').classList.add('hidden');
        }
        start(data.token);
      })
      .catch(function (err) {
        if (err && err.message === 'auth') return;
        setStatus('No session', 'err');
        showOverlay('The session could not start', String((err && err.message) || err), true, false);
      });
  }

  function start(token) {
    var wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    var tunnel = new Guacamole.WebSocketTunnel(wsProto + '//' + location.host + '/guac');
    guac = new Guacamole.Client(tunnel);

    displayDiv.textContent = '';
    var disp = guac.getDisplay();
    displayDiv.appendChild(disp.getElement());
    disp.onresize = function () { rescale(); };

    guac.onstatechange = function (state) {
      // 0 idle, 1 connecting, 2 waiting, 3 connected, 4 disconnecting, 5 disconnected
      if (state === 3) {
        connected = true;
        attempt = 0;
        if (watchdog) { clearTimeout(watchdog); watchdog = null; }
        hideOverlay();
        setStatus('Connected', 'ok');
        rescale();
        setTimeout(rescale, 300);
      } else if (state === 1 || state === 2) {
        setStatus('Connecting…', 'warn');
      } else if (state === 5) {
        if (connected) {
          setStatus('Disconnected', 'err');
          showOverlay('Session ended', 'The connection to ' + deviceName + ' was closed.', true, false);
        }
        connected = false;
      }
    };

    guac.onerror = function (status) {
      connected = false;
      setStatus('Error', 'err');
      showOverlay('Connection error', (status && status.message) ? status.message : 'The connection failed.', true, false);
      try { guac.disconnect(); } catch (e) {}
    };

    // Clipboard: device to this computer.
    guac.onclipboard = function (stream, mimetype) {
      if (mimetype.indexOf('text') !== 0) { try { stream.sendAck('ok', 0); } catch (e) {} return; }
      var reader = new Guacamole.StringReader(stream);
      var data = '';
      reader.ontext = function (t) { data += t; };
      reader.onend = function () {
        lastRemoteClip = data;
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(data).then(function () {
              toast('Copied from ' + deviceName + ' to your clipboard');
            }).catch(function () {});
          }
        } catch (e) {}
      };
    };

    var screenEl = disp.getElement();
    var mouse = new Guacamole.Mouse(screenEl);
    function sendMouse(s) {
      if (!guac) return;
      guac.sendMouseState(new Guacamole.Mouse.State(s.x / scale, s.y / scale, s.left, s.middle, s.right, s.up, s.down));
    }
    mouse.onmousedown = mouse.onmouseup = mouse.onmousemove = sendMouse;
    displayDiv.classList.add('nocursor');

    try {
      var touch = new Guacamole.Mouse.Touchscreen(screenEl);
      touch.onmousedown = touch.onmouseup = touch.onmousemove = sendMouse;
    } catch (e) {}

    keyboard = new Guacamole.Keyboard(document);
    keyboard.onkeydown = function (sym) { if (guac) guac.sendKeyEvent(1, sym); };
    keyboard.onkeyup = function (sym) { if (guac) guac.sendKeyEvent(0, sym); };

    var ratio = window.devicePixelRatio || 1;
    var w = Math.round(stage.clientWidth * ratio), h = Math.round(stage.clientHeight * ratio);
    guac.connect('token=' + encodeURIComponent(token) + '&width=' + w + '&height=' + h + '&dpi=96');
    armWatchdog();
  }

  // Clipboard: this computer to the device.
  function sendClipboardToRemote(text) {
    if (!guac || !connected || text == null) return;
    if (text === lastRemoteClip) return;
    try {
      var stream = guac.createClipboardStream('text/plain');
      var writer = new Guacamole.StringWriter(stream);
      writer.sendText(text);
      writer.sendEnd();
      lastLocalClip = text;
    } catch (e) {}
  }
  function pushLocalClipboard() {
    try {
      if (navigator.clipboard && navigator.clipboard.readText) {
        navigator.clipboard.readText().then(function (text) {
          if (text && text !== lastLocalClip) sendClipboardToRemote(text);
        }).catch(function () {});
      }
    } catch (e) {}
  }
  window.addEventListener('focus', pushLocalClipboard);
  document.addEventListener('copy', function () { setTimeout(pushLocalClipboard, 30); });
  document.addEventListener('cut', function () { setTimeout(pushLocalClipboard, 30); });
  document.addEventListener('paste', function (e) {
    try {
      var text = (e.clipboardData || window.clipboardData).getData('text');
      if (text) sendClipboardToRemote(text);
    } catch (err) {}
  });

  // File transfer.
  function joinPath(base, name) {
    if (base === '/' || base === '') return '/' + name;
    return base.replace(/\/+$/, '') + '/' + name;
  }
  function parentPath(p) {
    if (p === homePath || p === '/' || p === '') return homePath;
    var parts = p.replace(/\/+$/, '').split('/');
    parts.pop();
    return parts.length <= 1 ? '/' : parts.join('/');
  }
  function messageRow(text) {
    fileList.textContent = '';
    var li = document.createElement('li'); li.className = 'muted'; li.textContent = text;
    fileList.appendChild(li);
  }
  function readJson(r) {
    return r.json().catch(function () { return {}; }).then(function (j) {
      if (r.status === 401) { location.href = '/login'; throw new Error('Sign in again.'); }
      if (!r.ok) throw new Error(j.error || ('The portal answered ' + r.status + '.'));
      return j;
    });
  }

  function listDir(p) {
    curPath = p;
    pathEl.textContent = '‎' + p + '‎'; // marks keep the leading slash in place in the right-to-left box
    messageRow('Loading…');
    fetch('/api/files?path=' + encodeURIComponent(p), { credentials: 'same-origin', cache: 'no-store' })
      .then(readJson)
      .then(function (data) {
        curPath = data.path || p;
        pathEl.textContent = '‎' + curPath + '‎';
        renderDir(curPath, data.entries || []);
      })
      .catch(function (e) { messageRow(e.message); });
  }

  function cell(cls, text, title) {
    var s = document.createElement('span');
    s.className = cls; s.textContent = text;
    if (title) s.title = title;
    return s;
  }

  function renderDir(p, entries) {
    fileList.textContent = '';
    if (p !== homePath && p !== '/') {
      var up = document.createElement('li');
      up.className = 'row dir';
      up.appendChild(cell('ic', '↩')); up.appendChild(cell('nm', '..'));
      up.addEventListener('click', function () { listDir(parentPath(p)); });
      fileList.appendChild(up);
    }
    if (!entries.length) {
      var em = document.createElement('li'); em.className = 'muted'; em.textContent = 'This folder is empty.';
      fileList.appendChild(em);
    }
    entries.forEach(function (ent) {
      var li = document.createElement('li');
      li.className = 'row ' + (ent.dir ? 'dir' : 'file');
      li.appendChild(cell('ic', ent.dir ? '📁' : (ent.link ? '🔗' : '📄')));
      li.appendChild(cell('nm', ent.name));
      if (!ent.dir) li.appendChild(cell('dl', '⬇', 'Download'));
      var full = joinPath(p, ent.name);
      if (ent.dir) li.addEventListener('click', function () { listDir(full); });
      else li.addEventListener('click', function () { downloadFile(full, ent.name); });
      fileList.appendChild(li);
    });
  }

  function downloadFile(p, name) {
    var a = document.createElement('a');
    a.href = '/api/download?path=' + encodeURIComponent(p);
    a.download = name || '';
    document.body.appendChild(a); a.click();
    setTimeout(function () { a.remove(); }, 1500);
    toast('Downloading ' + (name || 'file') + '…');
  }

  function uploadFile(file) {
    if (!hasFiles) { toast('File transfer is not set up for this device.', 'err'); return; }
    var dir = (filesPanel.classList.contains('open') && curPath) ? curPath : uploadDir;
    var fd = new FormData();
    fd.append('file', file, file.name);
    toast('Sending ' + file.name + '…');
    fetch('/api/upload?dir=' + encodeURIComponent(dir), { method: 'POST', credentials: 'same-origin', body: fd })
      .then(readJson)
      .then(function () {
        toast('Sent to ' + deviceName + ': ' + file.name);
        if (filesPanel.classList.contains('open')) listDir(curPath);
      })
      .catch(function (e) { toast(file.name + ' was not sent. ' + e.message, 'err'); });
  }

  // Drag and drop upload.
  var dragDepth = 0;
  window.addEventListener('dragenter', function (e) {
    if (!hasFiles) return;
    if (!(e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types || [], 'Files') >= 0)) return;
    e.preventDefault(); dragDepth++; drop.classList.add('show');
  });
  window.addEventListener('dragover', function (e) {
    if (e.dataTransfer) { e.preventDefault(); e.dataTransfer.dropEffect = hasFiles ? 'copy' : 'none'; }
  });
  window.addEventListener('dragleave', function () {
    if (--dragDepth <= 0) { dragDepth = 0; drop.classList.remove('show'); }
  });
  window.addEventListener('drop', function (e) {
    e.preventDefault(); dragDepth = 0; drop.classList.remove('show');
    if (!e.dataTransfer || !e.dataTransfer.files || !e.dataTransfer.files.length) return;
    Array.prototype.forEach.call(e.dataTransfer.files, uploadFile);
  });

  // Toolbar.
  function closeMenu() { actions.classList.remove('open'); menuBtn.setAttribute('aria-expanded', 'false'); }
  menuBtn.addEventListener('click', function () {
    menuBtn.setAttribute('aria-expanded', actions.classList.toggle('open') ? 'true' : 'false');
  });
  actions.addEventListener('click', closeMenu);
  stage.addEventListener('pointerdown', closeMenu);

  el('btn-cad').addEventListener('click', function () {
    if (!guac) return;
    var CTRL = 0xFFE3, ALT = 0xFFE9, DEL = 0xFFFF;
    guac.sendKeyEvent(1, CTRL); guac.sendKeyEvent(1, ALT); guac.sendKeyEvent(1, DEL);
    setTimeout(function () {
      if (!guac) return;
      guac.sendKeyEvent(0, DEL); guac.sendKeyEvent(0, ALT); guac.sendKeyEvent(0, CTRL);
    }, 120);
  });
  el('btn-files').addEventListener('click', function () {
    if (filesPanel.classList.toggle('open')) listDir(curPath || homePath);
  });
  el('files-close').addEventListener('click', function () { filesPanel.classList.remove('open'); });
  el('files-home').addEventListener('click', function () { listDir(homePath); });
  el('files-up').addEventListener('click', function () { listDir(parentPath(curPath)); });
  el('files-refresh').addEventListener('click', function () { listDir(curPath); });
  el('btn-upload').addEventListener('click', function () { fileInput.click(); });
  fileInput.addEventListener('change', function () {
    Array.prototype.forEach.call(fileInput.files, uploadFile);
    fileInput.value = '';
  });
  el('btn-full').addEventListener('click', function () {
    if (!document.fullscreenElement) { document.documentElement.requestFullscreen().catch(function () {}); }
    else { document.exitFullscreen().catch(function () {}); }
  });
  el('logout').addEventListener('submit', cleanup);
  retry.addEventListener('click', function () { attempt = 0; connect(); });

  window.addEventListener('resize', rescale);
  window.addEventListener('beforeunload', cleanup);
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) { setTimeout(rescale, 100); pushLocalClipboard(); }
  });

  if (!window.Guacamole) {
    showOverlay('The viewer did not load', 'guacamole-common.js is missing.', false, false);
    return;
  }
  connect();
})();
