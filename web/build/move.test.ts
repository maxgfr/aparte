/*
 * The page that copies the data of the app's first address (web/public/move.html). It is one file shared by every site
 * that moved, published as it is: what it may load and whom it talks to is fixed here, and so is that the service
 * worker neither precaches it nor answers for it, whose headers (script policy, COOP) would break it.
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { pwaOptions } from '../pwa.config.ts'
import { servesAppShell } from '../src/pwa/routes.ts'
import { parsePolicy } from '../src/security/policy.ts'

const page = readFileSync(fileURLToPath(new URL('../public/move.html', import.meta.url)), 'utf8')

describe('move.html', () => {
  test('its policy lets it load and contact nothing', () => {
    const policy = parsePolicy(/http-equiv="Content-Security-Policy"\s+content="([^"]*)"/.exec(page)?.[1] ?? '')
    expect(policy.get('default-src')).toEqual(["'none'"])
    expect(policy.get('script-src')).toEqual(["'unsafe-inline'"])
    expect(policy.get('style-src')).toEqual(["'unsafe-inline'"])
    expect(policy.get('base-uri')).toEqual(["'none'"])
    expect(policy.get('form-action')).toEqual(["'none'"])
    // Nothing gives back what default-src takes away: no connection, image, font, frame or worker.
    expect([...policy.keys()].sort()).toEqual(['base-uri', 'default-src', 'form-action', 'script-src', 'style-src'])
    expect(page).not.toMatch(/<(?:script|img|iframe|link)\b[^>]*\b(?:src|href)=/)
  })

  test('it exchanges messages with the first address only', () => {
    expect([...new Set(page.match(/https?:\/\/[^\s"'`/<>;)]+/g))]).toEqual(['https://maxgfr.github.io'])
    expect(page).toContain('if (event.origin !== OLD || event.source !== popup) return;')
    for (const sent of page.match(/postMessage\(.*\)/g) ?? []) expect(sent).toMatch(/, OLD\)$/)
  })

  test('the service worker leaves it to the network', () => {
    expect(pwaOptions('/').injectManifest?.globIgnores).toContain('move.html')
    const origin = 'https://aparte.maxgfr.fr'
    expect(servesAppShell(new URL('/move.html', origin), origin, '/')).toBe(false)
  })
})
