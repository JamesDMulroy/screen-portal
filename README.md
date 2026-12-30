# screen-portal

See and control one remote device from a web browser, behind a sign-in page.

The portal is a small Node.js server. It serves a sign-in page and a live-screen
page, and it connects the browser to [Apache Guacamole](https://guacamole.apache.org/)'s
`guacd` daemon, which speaks VNC, RDP or SSH to the device. File transfer is
optional and runs over SFTP.

    browser ──HTTPS──> reverse proxy ──> screen-portal ──> guacd ──VNC/RDP/SSH──> device
                                              └────────────SFTP (optional)──────> device

Everything about the device comes from environment variables. Nothing is
hard-coded, so the same code serves a Windows PC, a Linux box, a Raspberry Pi or
anything else that offers VNC, RDP or SSH.

## What it does

- Live screen with keyboard, mouse and touch input, scaled to the browser window.
- Two-way text clipboard (the browser asks for clipboard permission).
- Ctrl+Alt+Del button and full-screen button.
- File panel: browse a folder on the device, download files, upload by button or
  by dragging files onto the page. Confined to one folder you choose. Uploads go
  to the folder open in the panel, or to the upload folder when it is closed.
- One account, bcrypt password hash, signed session cookie, sign-in throttling.
- Works from a 320 px phone to a 4K monitor.

## What has been tested, and what has not

- **VNC** ran in production with guacd 1.5.5 against a Windows PC (TightVNC).
- **SSH and SFTP file transfer** ran against a Linux device (OpenSSH) with
  guacd 1.6.0: terminal session, folder listing, download and upload.
- **RDP** uses the same mechanism, and the automated tests prove the settings
  reach guacd. It has **not** been run against a real RDP device yet.
- The guacd command in `deploy/systemd` (image `guacamole/guacd:1.6.0`, the
  hardening flags and `--entrypoint`) ran under Podman. The unit file itself,
  which calls Docker, has **not** been run. After starting it, check that guacd
  listens on 127.0.0.1 only: `ss -ltnp | grep 4822`.
- The automated tests (`npm test`) use a stand-in guacd and a stand-in SFTP
  server. They cover sign-in, sessions, headers, the WebSocket checks and the
  file-transfer rules. They do not draw a real screen.

## Requirements

- Node.js 20 or newer.
- `guacd` 1.5 or newer, reachable only from the portal (it has no sign-in of its own).
- A reverse proxy that provides HTTPS (an example for Caddy is included).
- On the device: a VNC, RDP or SSH server. For file transfer, an SFTP server
  and a key for it.

## Set up

```sh
git clone https://git.summitflux.com/summitflux-engineering/screen-portal.git /opt/screen-portal
cd /opt/screen-portal
npm ci --omit=dev
cp .env.example /etc/screen-portal/env     # then chmod 600 and fill it in
npm run hash-password                      # prints the value for PORTAL_PASS_HASH
```

Then install the units from `deploy/systemd` (read the comments in each first)
and put the portal behind HTTPS, for example with `deploy/caddy/Caddyfile.example`.

If the device is not directly reachable from the server, let the device open an
outbound SSH tunnel to the server, or use `screen-portal-tunnel.service` to open
one from the server. Point `REMOTE_HOST`/`REMOTE_PORT` at the tunnel's local end.

## Configuration

All settings are in [`.env.example`](.env.example), with a comment on each. The
ones you must set:

| Variable | Meaning |
| --- | --- |
| `PORTAL_USER`, `PORTAL_PASS_HASH` | The one sign-in account |
| `SESSION_SECRET` | At least 32 bytes; signs the session cookie |
| `GUAC_CRYPT_KEY` | Exactly 32 characters; encrypts the connection token |
| `REMOTE_PROTOCOL` | `vnc`, `rdp` or `ssh` |
| `REMOTE_HOST`, `REMOTE_PORT` | The device, as guacd reaches it |
| `REMOTE_USER`, `REMOTE_PASSWORD` | Device credentials (VNC needs only the password) |

Any other guacd connection parameter goes in `REMOTE_EXTRA_JSON`, for example
`{"ignore-cert":"true"}` for RDP with a self-signed certificate.

File transfer switches on when `SFTP_HOST` is set. Set `SFTP_HOST_KEY_SHA256`
as well: without it the portal accepts any host key.

The portal refuses to start if a value is missing or malformed, and names the
variable.

## Security notes

- The device address and credentials stay on the server. The browser gets an
  encrypted token and can change only the screen size.
- The WebSocket and every form post are accepted only from the portal's own
  origin and only with a valid session.
- Keep `BIND=127.0.0.1` and `COOKIE_SECURE=true`, and serve only over HTTPS.
- guacd must listen on loopback (or a private network) only.
- There is one account and no second factor. Use a long password. For stronger
  protection put the portal behind your proxy's own access control as well.
- File paths are checked as text against `SFTP_ROOT`. A symbolic link inside
  that folder that points outside it **is followed**. Use an SFTP account that
  is itself restricted (for example `ChrootDirectory`) if that matters.
- Anyone who signs in controls the device with the rights of the configured
  device account.

## Development

```sh
npm ci
npm test
```

To try it on your own computer without HTTPS, set `COOKIE_SECURE=false`.

## Licence

MIT, see [LICENSE](LICENSE). One included file, `static/assets/guacamole-common.js`,
comes unmodified from Apache Guacamole 1.5.0 and keeps its Apache-2.0 licence;
see [NOTICE](NOTICE) and [LICENSES/Apache-2.0.txt](LICENSES/Apache-2.0.txt).
