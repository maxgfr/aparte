/**
 * What `webslm/ai-sdk` resolves to in Aparte's bundles (see build/webslm.ts). llm-connect imports it only when its
 * in-page "webslm" provider is picked; Aparte never offers that provider and does not install webslm, so using it
 * fails loudly here instead of downloading a model.
 */
function unavailable(): never {
  throw new Error('The webslm provider is not part of Aparte')
}

export const webslm = unavailable
export const createWebslm = unavailable
