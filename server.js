'use strict';

const { loadConfig, ConfigError } = require('./lib/config');
const { createPortal } = require('./lib/app');

let config;
try {
  config = loadConfig();
} catch (e) {
  if (!(e instanceof ConfigError)) throw e;
  console.error('Configuration error: ' + e.message);
  process.exit(1);
}

if (config.files && !config.files.hostKeySha256) {
  console.error('Warning: SFTP_HOST_KEY_SHA256 is not set, so the SFTP host key is not checked.');
}

const portal = createPortal(config);
portal.server.listen(config.port, config.bind, () => {
  console.log(`screen-portal for "${config.deviceName}" (${config.remote.protocol}) on ${config.bind}:${config.port}`);
});

// Open WebSockets would otherwise hold the process until the service manager kills it.
function shutdown() {
  portal.close().finally(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
