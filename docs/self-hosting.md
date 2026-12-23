# Self-hosting

The deployed app at `https://aparte.maxgfr.fr/` has an origin of its own. A copy served from a folder of an address with
other sites (a GitHub Pages project page, for one) shares its origin with them, and
[docs/security-model.md](security-model.md#shared-origin) lists what another site of that origin can still do. Serving
the app from an origin of its own removes all of it: no other page can read its storage, unregister its service worker,
open or frame it, or share its permissions.

## Choose an origin

Use a host name that serves nothing else, for example `chat.example.dev`. A domain under `.app` or `.dev` is on the
HSTS preload list as a whole, so browsers never reach it over plain HTTP; on another domain, send
`Strict-Transport-Security` and consider preloading it. `github.io` is not preloaded.

The origin and the path are compiled into the build's Content-Security-Policy, so the build must be made for the exact
origin it will be served from. The app may live under a path (`/aparte/`) or at the root (`/`).

## Build

With Bun 1.4.3 (the version CI uses):

```sh
cd web
bun install --frozen-lockfile
VITE_ORIGIN=https://chat.example.dev VITE_BASE=/ DEDICATED_ORIGIN=1 bun run build
bun run scan            # the security scan of the source and of the build
```

| Variable | Default | |
|---|---|---|
| `VITE_ORIGIN` | `https://aparte.maxgfr.fr` | the origin, without a trailing slash |
| `VITE_BASE` | `/` | the path, starting and ending with `/` |
| `DEDICATED_ORIGIN` | `1` for the default origin, else unset | `1` marks the build as served from an origin of its own |
| `APP_VERSION` | the latest tag | the version the About screen shows |

The site is `web/dist`: upload it as is. Routing uses the URL fragment (`#/chat/...`), so the server needs no rewrite
rule; it must serve `index.html` at the base path.

`DEDICATED_ORIGIN=1` makes the About screen say the copy runs on an origin of its own. Passkey (WebAuthn PRF) unlock
and "stay unlocked on this device" are reserved to such builds, as they are unsafe on a shared origin; the vault
format defines the passkey keyslot, but the web app does not offer either feature yet.

## Headers

Static hosts that cannot set headers (GitHub Pages with a custom domain, for one) still work: the `<meta>` policy
protects the first load, the page refuses to run framed or opened by another page, and once the service worker
controls the app it adds the headers below to every navigation and worker script it answers. A host that can set them
should, so the first visit and a Shift+Reload, which bypass the service worker, are covered too.

On `index.html` (and the base path itself), print the exact values for your origin from `web/`:

```sh
bun -e "import { securityHeaders } from './src/security/policy.ts'; console.log(securityHeaders({ origin: 'https://chat.example.dev', base: '/' }))"
```

which prints these headers (as an object):

```text
Content-Security-Policy: default-src 'none'; script-src https://chat.example.dev/ 'wasm-unsafe-eval'; style-src https://chat.example.dev/; font-src https://chat.example.dev/; manifest-src https://chat.example.dev/; worker-src https://chat.example.dev/ blob:; img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self' https: http://localhost:* http://127.0.0.1:*; frame-src https://chat.example.dev/sandbox/; object-src 'none'; base-uri 'none'; form-action 'none'; require-trusted-types-for 'script'; trusted-types aparte dompurify; frame-ancestors 'none'
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Resource-Policy: same-origin
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
Permissions-Policy: camera=(self), microphone=(self), geolocation=(), payment=(), usb=(), serial=(), bluetooth=(), interest-cohort=()
```

- On the worker scripts (`assets/*.worker-*.js`), the worker policy: `workerHeaders()` in the same file prints it.
- **Not** on `sandbox/runner.html`, `sandbox/artifact.html`, `oauth-callback.html` or `move.html`: each carries its own
  policy in its markup, and the app's policy would stop them (the sandbox pages run `blob:` workers, the callback an
  inline script allowed by its hash; `move.html`, which only serves the published app, needs the window it opens).
  `X-Content-Type-Options`, `Referrer-Policy` and HSTS suit them too. The pages under `about/` carry their own policy as
  well; they, `robots.txt`, `sitemap.xml` and the tags of `index.html` name the published app, so a copy that should
  be found under its own address has to change them.
- Everywhere: `X-Content-Type-Options: nosniff`, and HSTS.
- Types: `.js` as `text/javascript`, `.webmanifest` as `application/manifest+json`, `.wasm` as `application/wasm`.
- Caching: `assets/` files are named by their content and may be cached for a year (`immutable`); `index.html`,
  `sw.js` and `manifest.webmanifest` should be revalidated (`Cache-Control: no-cache`). The app checks for a new
  service worker every hour and when it returns to the foreground, and offers the update without interrupting an
  answer.

The share target (photos and text shared from another app to the installed PWA) is a `POST` to `<base>share`, answered
by the service worker; the server never sees it.

## What changes with the origin

- **S3 sync:** the bucket's CORS rule must allow the new origin; the Sync screen shows the rule with it filled in
  ([docs/sync.md](sync.md#s3-compatible-bucket)).
- **Local model servers:** allow the new origin (`OLLAMA_ORIGINS=https://chat.example.dev ollama serve`), see
  [docs/local-models.md](local-models.md). Chrome's local network permission then belongs to this origin alone.
- **MCP servers with OAuth:** the redirect address is `<origin><base>oauth-callback.html`.
- **The CLI's MCP bridge** accepts requests from `https://aparte.maxgfr.fr`, `https://maxgfr.github.io` and
  `localhost` or `127.0.0.1` pages only; a copy on another origin cannot use it.
- **Data:** a new origin has its own, empty storage. Join the vault from its sync destination or an archive, with the
  passphrase and the Secret Key.

## Checking a build

From `web/`, `bun run check` runs the type check, the lint, the unit tests, the build, the security scan and the size
budget. The end-to-end suite runs the production build in Chromium, WebKit and Firefox:

```sh
bunx playwright install chromium firefox webkit
E2E_PORT=4530 bunx playwright test        # builds for http://localhost:4530/ and serves it
```

The shared-origin tests need the app in a folder of an origin another site is on: the run also builds one into
`dist-shared` and serves it at `http://localhost:4630/aparte/` (100 above `E2E_PORT`).

Firefox runs Web Audio only through a sound server. On a Linux machine without one, the dictation spec needs a
PulseAudio null sink: start it as the `web-e2e` job of `.github/workflows/ci.yml` does and name its socket in
`E2E_PULSE_SERVER` (for example `unix:/tmp/aparte-e2e-pulse/native`), which the Playwright config hands to Firefox.

## Verifying a deployment

`scripts/verify-deploy.sh` checks that a live copy is exactly a build of this repository. From the repository root:

```sh
scripts/verify-deploy.sh                                          # https://aparte.maxgfr.fr/
scripts/verify-deploy.sh --site https://chat.example.dev/ --no-attestation --rebuild <commit> --version <x.y.z>
```

1. It downloads `index.html` and `sw.js`, then every file the service worker precaches, and checks each against the
   SHA-256 compiled into `sw.js`: what the worker itself checks before serving it.
2. Unless `--no-attestation` is given, it verifies `sw.js` with `gh attestation verify --repo <repo>
   --signer-workflow <repo>/.github/workflows/deploy.yml`, where `<repo>` is `maxgfr/aparte` or the one `--repo`
   names (a fork that deploys with the same workflow). The deploy workflow attests every file of the site in one build
   provenance attestation; the script reads the digest of each file from it and checks every one as the site serves
   it, including the sandbox pages, the OAuth callback and the chunks the worker does not precache. It prints the
   commit the attestation was made from.
3. With `--rebuild <commit> --version <x.y.z>` (the version and commit the About screen shows), it builds that commit
   in a temporary worktree for the site's origin and path and compares every file with the live copy byte for byte.
   Run it where the deploy workflow builds: Linux on x86-64, with the Bun version of CI (1.4.3). The PWA icons are
   generated at build time by an image library whose output differs between platforms, so a rebuild on macOS differs
   in three icons and in `sw.js`, which carries their digests. For a build made with `DEDICATED_ORIGIN=1`, run the
   script with `DEDICATED_ORIGIN=1` in its environment. Builds made before the precache list was sorted (the
   `sortedManifest` step of `web/build/integrity.ts`) wrote it in an order that is not stable from one build to the
   next, so a rebuild of such a commit can differ in `sw.js` alone.

It exits with 0 when every check passed, 1 when a file differs or the attestation does not verify, and 2 on a usage
or tooling error. It needs `curl`, `jq` and `openssl`, `gh` (logged in) for the attestation, and `git` and `bun` for a
rebuild. Attestations exist for deployments made after the deploy workflow started publishing them.
