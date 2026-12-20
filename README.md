# Vault V2
> This is the upgraded version of [Self Hosted CDN](https://github.com/arpan-mandal/self-hosted-cdn).

A lightweight self-hosted cloud storage web app built with Node.js.

It is designed to be simple to deploy, especially on Pterodactyl. Clone or fork the repository, start the server, and the required runtime folders and configuration are created automatically.

## Features

* Upload and download files
* Folder support
* Public file sharing
* File deletion and management
* User authentication
* Sub-user support
* Storage quota handling
* Custom upload size limit
* Responsive web interface
* Custom 404 page
* Automatic first-run setup
* Pterodactyl-friendly port handling
* Persistent local storage
* No external database required

## Requirements

* Node.js
* npm

Node.js 20 or newer is recommended.

## Installation

Clone the repository:

```bash
git clone github.com/arpan-mandal/vault-v2
cd vault-v2
```

Install dependencies:

```bash
npm install
```

Start the server:

```bash
node server.js
```

On the first start, the application automatically creates its `.env` file and required runtime directories.

## First Login and Admin Credentials

On a fresh installation, Vault generates an administrator username and a unique random password. It displays them in the server console beneath the VAULT banner. Vault displays its generated login on subsequent startups until either credential changes. An older installation using the legacy shared password receives a new random password at startup.

Change the credentials while Vault is running by entering commands in the server console:

```text
SETpassword "a-long-unique-password"
SETusername "exampleusername"
```

Vault saves the changes in `.env` and signs out existing administrator sessions. Repeat the normal sign-in with the updated credentials. You can also set `ADMIN_USERNAME` and `ADMIN_PASSWORD` in `.env` and restart Vault. On a clean installation, Vault adopts administrator credentials supplied by provisioning if present.

Restrict access to the server console and its logs. Startup output includes the generated password while the generated login is active, and the hosting panel may log entered commands.

## Configuration

The generated `.env` contains the administrator login, a persistent random `SESSION_SECRET`, `MAX_FILE_SIZE=5368709120` and `PORT=3000`.

### Upload Size

`MAX_FILE_SIZE` is specified in bytes.

The default is 5 GiB:

```env
MAX_FILE_SIZE=5368709120
```

### Port

When running normally, the application uses:

```env
PORT=3000
```

When deployed through Pterodactyl, `SERVER_PORT` is detected automatically from the instance and takes priority.

### Streaming & Zero-Copy I/O Options

All streaming parameters have safe defaults and are optional in `.env`:

```env
# Stream buffer size per transfer in bytes (default: 65536 = 64 KiB, clamped 4 KiB..1 MiB)
STREAM_HIGH_WATER_MARK=65536

# Enable Nginx X-Accel-Redirect zero-copy file delivery (default: false)
X_ACCEL_REDIRECT=false
X_ACCEL_PREFIX=/_vault_internal

# Express trust proxy setting when behind Nginx / Caddy / Cloudflare (default: false)
TRUST_PROXY=false

# HTTP request timeout in ms; 0 disables fixed wall-clock cutoffs for slow multi-GB uploads
REQUEST_TIMEOUT_MS=0

# Optional per-upload inactivity timeout in ms (0 disables)
UPLOAD_TIMEOUT_MS=0

# Zip compression level for folder downloads (0..9, default: 6)
ZIP_COMPRESSION_LEVEL=6
```

## Streaming I/O Architecture

Vault v2 streams uploads and downloads with bounded application memory regardless of file size:

* **Direct-to-Disk Uploads**: Multipart (`busboy`) and raw binary (`application/octet-stream` with `?filename=...` or `X-File-Name`) uploads stream directly to exclusive (`O_EXCL`) temporary files on the same filesystem as `uploads/`. File contents are never buffered into RAM, backpressure is propagated from disk to the socket, quotas and `MAX_FILE_SIZE` are enforced incrementally mid-stream, and completed files are committed atomically without overwriting concurrent uploads.
* **Zero-Copy & Streaming Downloads**:
  * **Nginx `X-Accel-Redirect` (preferred when behind Nginx)**: After authenticating and authorizing the request, Vault returns `X-Accel-Redirect` pointing to an `internal;` Nginx location so the kernel serves the file via `sendfile` without passing file bytes through Node.js.
  * **Bounded-Memory Node.js Streaming (fallback)**: Streams files with `fs.createReadStream()` + `stream/promises.pipeline()` using a bounded `highWaterMark`, supporting `Range` (`206 Partial Content`), `416 Range Not Satisfiable`, `HEAD`, `ETag`/`304`, `Last-Modified`, and immediate stream cleanup on client disconnect.

## Pterodactyl

Set the main file to:

```text
server.js
```

A simple startup command is:

```bash
if [[ -d .git ]] && [[ "${AUTO_UPDATE}" == "1" ]]; then git pull; fi; if [[ -n "${NODE_PACKAGES}" ]]; then /usr/local/bin/npm install --loglevel=error ${NODE_PACKAGES}; fi; if [[ -n "${UNNODE_PACKAGES}" ]]; then /usr/local/bin/npm uninstall --loglevel=error ${UNNODE_PACKAGES}; fi; if [[ -f /home/container/package.json ]]; then /usr/local/bin/npm install --loglevel=error; fi; printf '\033[2J\033[H'; /usr/local/bin/node "/home/container/${MAIN_FILE}" ${NODE_ARGS}
```

The application automatically creates its runtime directories when they do not exist.

## Runtime Files

The application creates and uses directories such as:

```text
uploads/
temp/
data/
```

These contain user files and application state and should be treated as persistent data.

The `.env` file also contains private configuration and should not be made public.

## Reverse Proxy

The application can be used behind Nginx, Nginx Proxy Manager, Caddy, Cloudflare, or another reverse proxy.

If large uploads are enabled, make sure the proxy also allows the required request size. A proxy-side upload limit can reject a file before it reaches the Node.js application.

### Nginx (Zero-Copy & Streaming)

A complete production template is provided in [`deploy/nginx.conf.example`](deploy/nginx.conf.example). Key directives:

1. **`proxy_request_buffering off;`** on `location = /upload` (with `proxy_http_version 1.1;`) so Nginx streams incoming upload bytes directly to Vault instead of spooling multi-GB bodies to disk twice.
2. **`client_max_body_size 5G;`** (or `0` to let Vault's `MAX_FILE_SIZE` enforce the limit) and generous **`proxy_read_timeout 3600s;`** / **`proxy_send_timeout 3600s;`**.
3. **Internal `X-Accel-Redirect` location** with `internal;`, `alias /path/to/vault-v2/uploads/;`, `sendfile on;`, and `tcp_nopush on;` (plus `X_ACCEL_REDIRECT=true`, `X_ACCEL_PREFIX=/_vault_internal`, and `TRUST_PROXY=loopback` in Vault's `.env`). Direct requests to `/_vault_internal/...` are rejected by Nginx with `404`.

### Nginx Proxy Manager / Caddy / Cloudflare

* **Nginx Proxy Manager**: Add `proxy_request_buffering off; client_max_body_size 0;` in the proxy host's **Advanced** custom Nginx configuration tab.
* **Caddy**: Streams request and response bodies by default without buffering to disk (`reverse_proxy 127.0.0.1:3000`). Set `TRUST_PROXY=loopback` in `.env` and keep `X_ACCEL_REDIRECT=false`.
* **Cloudflare**: Note that Cloudflare's free/pro plans enforce a per-request upload body limit (typically 100 MB on Free/Pro) at the edge; bypass proxy buffering/orange-cloud for multi-GB uploads or use a direct DNS-only subdomain.

## Testing & Benchmarks

Run the automated test suite:

```bash
npm test
```

Run the streaming I/O memory, throughput, and event-loop benchmark (100 MB, 500 MB, 1 GB, and concurrent 4x 250 MB transfers):

```bash
npm run bench
```

For a quick 100 MB smoke benchmark:

```bash
node bench/io-benchmark.js --quick
```

## Updating

If the installation was cloned using Git:

```bash
git pull
npm install
```

Then restart the application.

For Pterodactyl installations, automatic Git updates can also be handled through the startup command using the `AUTO_UPDATE` variable.

## Data

The application uses local files for storage and application state.

Make backups of the following before reinstalling or moving the server:

```text
uploads/
data/
.env
```

## Security

After installation:

* Keep administrator credentials and server console history private.
* Keep `.env` private.
* Use HTTPS when exposing the application publicly.


## License

This project is distributed under the Vertos Attribution License 1.0.

See the `LICENSE` file for the full terms.

Vault branding and attribution included with the software must remain intact as described in the license.
