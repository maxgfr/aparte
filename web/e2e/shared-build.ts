/**
 * Where the end-to-end runs serve the app (playwright.config.ts starts both servers): the build under test at the
 * root of an origin, as the published site is, and a second build in a folder, for the specs that put another site on
 * the same origin (e2e/shared-origin.spec.ts). The folder build cannot be the root one: at `/` the service worker's
 * scope is the whole origin, so there is no other site to play.
 */

/** E2E_PORT: another port when 4173 is taken by something else; the folder build is served 100 above it. */
export const PORT = Number(process.env.E2E_PORT ?? 4173)
export const SHARED_PORT = PORT + 100

/** The path of the folder build. */
export const SHARED_BASE = '/aparte/'
export const SHARED_ORIGIN = `http://localhost:${SHARED_PORT}`
export const SHARED_URL = `${SHARED_ORIGIN}${SHARED_BASE}`
