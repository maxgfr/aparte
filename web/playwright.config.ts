import { defineConfig, devices } from '@playwright/test'
import { PORT, SHARED_BASE, SHARED_ORIGIN, SHARED_PORT, SHARED_URL } from './e2e/shared-build.ts'

const base = process.env.VITE_BASE ?? '/'
const origin = `http://localhost:${PORT}`
// Firefox runs Web Audio only through a sound server (PulseAudio on Linux). On a machine without one, such as CI,
// E2E_PULSE_SERVER names a null-sink server for Firefox alone: Chromium's headless audio service stalls on PulseAudio
// and WebKit needs none.
const pulse = process.env.E2E_PULSE_SERVER

// The production build bakes its origin into the Content-Security-Policy (scripts load from `<origin><base>` only),
// so the build under test is made for the preview origin. E2E_NO_BUILD=1 serves a `dist` built beforehand, which must
// then have been built with the same VITE_ORIGIN (and `dist-shared` for the second server, with its own).
// --bypass-lock: Vite allows one preview server per project, and these two are wanted at the same time.
const serve = (port: number, outDir: string) => {
  const preview = `bunx vite preview --outDir ${outDir} --port ${port} --strictPort --bypass-lock`
  return process.env.E2E_NO_BUILD === '1' ? preview : `bunx vite build --outDir ${outDir} && ${preview}`
}

export default defineConfig({
  testDir: 'e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  reporter: process.env.CI ? [['html', { open: 'never' }], ['list']] : 'list',
  use: {
    baseURL: `${origin}${base}`,
    // The shell is a PWA: the offline and header specs need the service worker to install and take control.
    serviceWorkers: 'allow',
    trace: 'retain-on-failure',
  },
  webServer: [
    {
      command: serve(PORT, 'dist'),
      url: `${origin}${base}`,
      env: { VITE_ORIGIN: origin, VITE_BASE: base },
      reuseExistingServer: !process.env.CI,
      timeout: 180_000,
    },
    // The app in a folder of an origin it shares, for e2e/shared-origin.spec.ts.
    {
      command: serve(SHARED_PORT, 'dist-shared'),
      url: SHARED_URL,
      env: { VITE_ORIGIN: SHARED_ORIGIN, VITE_BASE: SHARED_BASE },
      reuseExistingServer: !process.env.CI,
      timeout: 180_000,
    },
  ],
  projects: [
    { name: 'chromium-desktop', use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 860 } } },
    { name: 'chromium-phone', use: { ...devices['Pixel 7'] } },
    { name: 'webkit-desktop', use: { ...devices['Desktop Safari'] } },
    { name: 'webkit-iphone', use: { ...devices['iPhone 15'] } },
    {
      name: 'firefox-desktop',
      use: {
        ...devices['Desktop Firefox'],
        ...(pulse ? { launchOptions: { env: { ...process.env, PULSE_SERVER: pulse } } } : {}),
      },
    },
  ],
})
