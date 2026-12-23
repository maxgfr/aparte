import { describe, expect, test } from 'bun:test'
import { installedDefault } from './endpoints.ts'

describe('installedDefault', () => {
  test("keeps the preset's model when the server has it, in any tag", () => {
    expect(installedDefault(['gemma3:4b', 'llama3.2'], 'llama3.2')).toBe('llama3.2')
    expect(installedDefault(['gemma3:4b', 'llama3.2-vision:11b', 'llama3.2:latest'], 'llama3.2')).toBe(
      'llama3.2:latest',
    )
  })

  test('starts with a model that can chat, not with one that only embeds', () => {
    expect(installedDefault(['all-minilm:latest', 'bge-m3', 'nomic-embed-text', 'qwen2.5:0.5b'], 'llama3.2')).toBe(
      'qwen2.5:0.5b',
    )
    expect(installedDefault(['nomic-embed-text'], undefined)).toBe('nomic-embed-text')
    expect(installedDefault([], 'llama3.2')).toBeUndefined()
  })
})
