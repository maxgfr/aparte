import { fileURLToPath } from 'node:url'
import type { Plugin } from 'vite'

/**
 * llm-connect lazily imports `webslm/ai-sdk`, an optional peer Aparte does not install (in-page models run on WebLLM
 * and transformers.js). Left unresolved, the bundler stubs it with no exports and the build fails on the missing
 * names; the alias points it at a module that throws if the provider is ever used.
 */
export const WEBSLM_ALIAS = {
  find: /^webslm\/ai-sdk$/,
  replacement: fileURLToPath(new URL('./webslm-stub.ts', import.meta.url)),
}

export function webslmPlugin(): Plugin {
  return {
    name: 'aparte:webslm',
    config: () => ({ resolve: { alias: [WEBSLM_ALIAS] } }),
  }
}
