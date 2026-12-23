import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { chat } from '../src/i18n/en/chat.ts'
import { common } from '../src/i18n/en/common.ts'
import { mcp } from '../src/i18n/en/mcp.ts'
import { roleplay } from '../src/i18n/en/roleplay.ts'
import {
  act,
  addProvider,
  composer,
  content,
  createVault,
  lock,
  messageBox,
  navigate,
  newChat,
  openConversation,
  send,
  settled,
  startChat,
  stopButton,
  unlock,
  userMessages,
} from './fixtures/chat-ui.ts'
import { connected, McpMock, openMcp, SERVER_ORIGIN, SERVER_URL } from './fixtures/mcp.ts'
import { CUSTOM_BASE_URL, CUSTOM_ORIGIN } from './fixtures/providers.ts'
import { anthropicText, openAIChunks, openAIText } from './fixtures/sse.ts'
import { dumpStorage, plaintextHits } from './fixtures/storage.ts'
import { admitCustomEndpoint, expect, test } from './fixtures/test.ts'
import { accessible } from './gates.ts'

/*
 * Nothing the user typed or chose goes without a word: what is written and not sent, the answer cut by a closed tab,
 * the message a Stop left unsent, the edit that failed, the form left for another screen, and the API key a changed
 * address would have taken along.
 */

test.use({ netPurposes: ['provider'] })

const CLAUDE = { kind: 'anthropic', model: 'claude-opus-5-5' } as const
const CUSTOM = { kind: 'openai-compatible', model: 'llama-3.3-70b-versatile' } as const
const PHONE = 360

/** Whether the browser would ask before it closes the page. */
const asksBeforeClosing = (page: Page) =>
  page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })))

/** Goes to a screen of the unlocked app by its hash path, as a link would. */
async function go(page: Page, hash: string): Promise<void> {
  await page.evaluate((to) => {
    location.hash = to
  }, hash)
}

/** The page is no wider than a small phone's screen. */
async function fitsPhone(page: Page): Promise<void> {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(PHONE)
}

test('what is typed and not sent is there after another screen, a lock and a reload, and never in plaintext', async ({
  page,
  providers,
}) => {
  test.setTimeout(240_000)
  const passphrase = await startChat(page, providers, { ...CLAUDE, key: `test-key-${randomUUID()}` })
  const draft = `A long question ${randomUUID()}`
  await messageBox(page).fill(draft)
  await navigate(page, chat.navChats)
  await expect(page.getByRole('heading', { level: 1, name: chat.navChats })).toBeVisible()
  await navigate(page, chat.navNewChat)
  await expect(messageBox(page)).toHaveValue(draft)

  await lock(page)
  expect(plaintextHits(await dumpStorage(page), [draft])).toEqual([])
  await unlock(page, passphrase)
  await navigate(page, chat.navNewChat)
  await expect(messageBox(page)).toHaveValue(draft)

  await page.reload()
  await unlock(page, passphrase)
  await navigate(page, chat.navNewChat)
  await expect(messageBox(page)).toHaveValue(draft)

  // Emptied by hand, it stays empty.
  await messageBox(page).fill('')
  await navigate(page, chat.navChats)
  await expect(page.getByRole('heading', { level: 1, name: chat.navChats })).toBeVisible()
  await navigate(page, chat.navNewChat)
  await expect(composer(page)).toBeVisible()
  await expect(messageBox(page)).toHaveValue('')
})

test('closing the page during an answer asks first, and its question can be answered afterwards', async ({
  page,
  providers,
  gates,
}) => {
  test.setTimeout(240_000)
  admitCustomEndpoint(gates)
  const passphrase = await startChat(page, providers, { ...CUSTOM, key: `test-key-${randomUUID()}` })
  await expect.poll(() => asksBeforeClosing(page)).toBe(false)
  providers.serve('openai-compatible', { chunks: openAIChunks(['Half ', 'an answer']).slice(0, 2), hold: true })
  await send(page, 'Why is the sky blue?')
  await expect(stopButton(page)).toBeVisible()
  expect(await asksBeforeClosing(page)).toBe(true)

  await page.setViewportSize({ width: PHONE, height: 740 })
  await page.reload()
  await unlock(page, passphrase)
  await openConversation(page, /Why is the sky blue/)
  await expect(page.getByText(chat.unanswered, { exact: true })).toBeVisible()
  await fitsPhone(page)
  await accessible(page, 'a question without an answer')
  providers.serve('openai-compatible', openAIText('The air scatters blue light.'))
  await page.getByRole('button', { name: chat.answerNow, exact: true }).click()
  await expect(content(await settled(page))).toContainText('The air scatters blue light.')
  await expect(page.getByText(chat.unanswered, { exact: true })).toHaveCount(0)
  await expect(userMessages(page)).toHaveCount(1)
  await expect.poll(() => asksBeforeClosing(page)).toBe(false)
})

test('Stop gives back the message that was waiting behind the answer', async ({ page, providers, gates }) => {
  test.setTimeout(180_000)
  admitCustomEndpoint(gates)
  await startChat(page, providers, { ...CUSTOM, key: `test-key-${randomUUID()}` })
  providers.serve('openai-compatible', { chunks: openAIChunks(['One ', 'moment']).slice(0, 2), hold: true })
  await send(page, 'First question')
  await expect(stopButton(page)).toBeVisible()
  await send(page, 'Second question')
  await messageBox(page).fill('and a third')
  await stopButton(page).click()
  await expect(messageBox(page)).toHaveValue('Second question\n\nand a third')
  await expect(userMessages(page)).toHaveCount(1)
  expect(providers.generations('openai-compatible')).toHaveLength(1)
})

test('a message waiting behind the answer is back in the field after the page closed, before what was typed since', async ({
  page,
  providers,
  gates,
}) => {
  test.setTimeout(240_000)
  admitCustomEndpoint(gates)
  const passphrase = await startChat(page, providers, { ...CUSTOM, key: `test-key-${randomUUID()}` })
  providers.serve('openai-compatible', { chunks: openAIChunks(['One ', 'moment']).slice(0, 2), hold: true })
  await send(page, 'First question')
  await expect(stopButton(page)).toBeVisible()
  const waiting = `Second question ${randomUUID()}`
  await send(page, waiting)
  await messageBox(page).fill('and a third')
  // On another screen and back, it still waits: the field has only what was typed since.
  await openConversation(page, /First question/)
  await expect(messageBox(page)).toHaveValue('and a third')
  expect(plaintextHits(await dumpStorage(page), [waiting])).toEqual([])

  await page.reload()
  await unlock(page, passphrase)
  await openConversation(page, /First question/)
  await expect(messageBox(page)).toHaveValue(`${waiting}\n\nand a third`)
  await expect(userMessages(page)).toHaveCount(1)
  expect(providers.generations('openai-compatible')).toHaveLength(1)
})

test('an edit that cannot be sent stays in its field', async ({ page, providers }) => {
  test.setTimeout(180_000)
  await createVault(page)
  await addProvider(page, providers, { ...CLAUDE, key: `test-key-${randomUUID()}` })
  const provider = new URL(page.url()).hash
  await newChat(page, CLAUDE.model)
  providers.serve('anthropic', anthropicText(['Noted.']))
  await send(page, 'The first version')
  await settled(page)

  // Without its key, the provider refuses the edit.
  await go(page, provider)
  await page.getByRole('button', { name: chat.providerKeyRemove, exact: true }).click()
  await expect(page.getByText(chat.providerKeyRemoved)).toBeVisible()
  await openConversation(page, /The first version/)
  const message = userMessages(page).last()
  const field = message.getByRole('textbox', { name: chat.editLabel, exact: true })
  await act(message, chat.edit)
  await field.fill('A much longer second version')
  await message.getByRole('button', { name: chat.editSend, exact: true }).click()
  await expect(page.getByText(chat.sendFailed)).toBeVisible()
  await expect(field).toHaveValue('A much longer second version')

  // Escape closes the editor without dropping the text; Cancel drops it.
  await field.press('Escape')
  await expect(field).toHaveCount(0)
  await act(message, chat.edit)
  await expect(field).toHaveValue('A much longer second version')
  await message.getByRole('button', { name: chat.cancel, exact: true }).click()
  await act(message, chat.edit)
  await expect(field).toHaveValue('The first version')
})

test('a changed address takes the stored key along only when the user says so; deleting a provider asks', async ({
  page,
  providers,
  gates,
}) => {
  test.setTimeout(180_000)
  admitCustomEndpoint(gates)
  await createVault(page)
  await addProvider(page, providers, { ...CUSTOM, key: `test-key-${randomUUID()}` })
  const provider = new URL(page.url()).hash
  await page.setViewportSize({ width: PHONE, height: 740 })
  const address = page.getByLabel(chat.providerBaseUrl, { exact: true })
  const save = page.getByRole('button', { name: chat.save, exact: true })
  const stored = page.getByText(chat.providerKeyStored)
  const question = page.getByRole('dialog', { name: chat.keyMoveTitle })
  const other = 'https://a-rather-long-host-name-for-a-small-screen.elsewhere.example'
  const reopen = async () => {
    await navigate(page, chat.navChats)
    await expect(address).toHaveCount(0)
    await go(page, provider)
  }

  // Another path of the same origin is no new recipient.
  await address.fill(`${CUSTOM_BASE_URL}/beta`)
  await save.click()
  await expect(save).toBeDisabled()
  await expect(question).toBeHidden()

  await address.fill(`${other}/v1`)
  await save.click()
  await expect(question).toContainText(CUSTOM_ORIGIN)
  await expect(question).toContainText(other)
  await fitsPhone(page)
  await accessible(page, 'the question about a stored key')
  // Closing the question changes nothing.
  await question.getByRole('button', { name: common.close, exact: true }).click()
  await reopen()
  await expect(address).toHaveValue(`${CUSTOM_BASE_URL}/beta`)
  await expect(stored).toBeVisible()

  await address.fill(`${other}/v1`)
  await save.click()
  await question.getByRole('button', { name: chat.keyMoveRemove, exact: true }).click()
  await expect(question).toBeHidden()
  await expect(stored).toHaveCount(0)
  await reopen()
  await expect(address).toHaveValue(`${other}/v1`)
  await expect(stored).toHaveCount(0)

  // With a key entered for the new address, the next change can keep it.
  await page.getByRole('textbox', { name: chat.providerKey, exact: true }).fill(`test-key-${randomUUID()}`)
  await page.getByRole('button', { name: chat.providerKeySave, exact: true }).click()
  await expect(stored).toBeVisible()
  await address.fill('https://third.example/v1')
  await save.click()
  await question.getByRole('button', { name: chat.keyMoveKeep, exact: true }).click()
  await reopen()
  await expect(address).toHaveValue('https://third.example/v1')
  await expect(stored).toBeVisible()

  // A provider cannot be brought back, so deleting it asks.
  const remove = page.getByRole('button', { name: chat.providerDelete, exact: true })
  await remove.first().click()
  const confirm = page.getByRole('dialog', { name: chat.providerDeleteTitle })
  await confirm.getByRole('button', { name: chat.cancel, exact: true }).click()
  await expect(address).toBeVisible()
  await remove.first().click()
  await confirm.getByRole('button', { name: chat.providerDelete, exact: true }).click()
  await expect(page.getByText(chat.providerDeleted)).toBeVisible()
})

test('a changed address of an MCP server takes its token along only when the user says so', async ({
  page,
  context,
  providers,
  gates,
}) => {
  test.setTimeout(180_000)
  void providers
  const token = `test-token-${randomUUID()}`
  const mock = await McpMock.install(context, gates)
  mock.server.staticToken = token
  await createVault(page)
  await openMcp(page)
  await page.getByRole('link', { name: new RegExp(`^${mcp.add}`) }).click()
  await page.getByLabel(mcp.url, { exact: true }).fill(SERVER_URL)
  await page.getByLabel(mcp.name, { exact: true }).fill('Notes')
  await page.getByRole('radio', { name: mcp.authBearer, exact: true }).check()
  await page.getByRole('textbox', { name: mcp.token, exact: true }).fill(token)
  await page.getByRole('button', { name: mcp.create, exact: true }).click()
  await connected(page)
  // Off, so that the other host is not called at all.
  await page.getByRole('switch', { name: mcp.enabled }).uncheck()

  const question = page.getByRole('dialog', { name: chat.keyMoveTitle })
  const save = page.getByRole('button', { name: mcp.save, exact: true })
  await page.getByLabel(mcp.url, { exact: true }).fill('https://elsewhere.example/mcp')
  await save.click()
  await expect(question).toContainText(SERVER_ORIGIN)
  await expect(question).toContainText('https://elsewhere.example')
  await question.getByRole('button', { name: chat.keyMoveRemove, exact: true }).click()
  await expect(page.getByText(mcp.saved, { exact: true })).toBeVisible()
  await expect(page.getByText(mcp.credentialMissing)).toBeVisible()
  await expect(save).toBeDisabled()
  expect(mock.problems()).toEqual([])
})

test('a key typed for one provider is not in the form of the next one', async ({ page, providers }) => {
  test.setTimeout(120_000)
  void providers
  await createVault(page)
  const key = page.getByRole('textbox', { name: chat.providerKey, exact: true })
  await go(page, '#/providers/new?catalog=anthropic')
  await expect(page.getByRole('heading', { level: 1, name: 'Anthropic' })).toBeVisible()
  await key.fill(`test-key-${randomUUID()}`)
  await go(page, '#/providers/new?catalog=openai')
  await expect(page.getByRole('heading', { level: 1, name: 'OpenAI' })).toBeVisible()
  await expect(key).toHaveValue('')
})

test('edits of a character and a lorebook wait for their Save on another screen; a deleted character comes back', async ({
  page,
  providers,
}) => {
  test.setTimeout(180_000)
  void providers
  await createVault(page)
  const leave = async () => {
    await navigate(page, chat.navChats)
    await expect(page.getByRole('heading', { level: 1, name: chat.navChats })).toBeVisible()
  }

  await go(page, '#/characters')
  await page.getByRole('button', { name: roleplay.newCharacter, exact: true }).click()
  const name = page.getByLabel(roleplay.characterName, { exact: true })
  const description = page.getByLabel(roleplay.characterDescription, { exact: true })
  await description.fill('Keeps the lighthouse.')
  const character = new URL(page.url()).hash
  await expect(page.getByText(roleplay.notSaved)).toBeVisible()
  expect(await asksBeforeClosing(page)).toBe(true)
  await leave()
  await go(page, character)
  await expect(description).toHaveValue('Keeps the lighthouse.')
  await name.fill('Mira')
  await page.getByRole('button', { name: roleplay.characterSave, exact: true }).click()
  await expect(page.getByText(roleplay.characterSaved)).toBeVisible()
  await expect(page.getByText(roleplay.notSaved)).toHaveCount(0)
  await expect.poll(() => asksBeforeClosing(page)).toBe(false)

  await page.getByRole('button', { name: roleplay.characterDelete, exact: true }).click()
  await page.getByRole('button', { name: chat.undo, exact: true }).click()
  await go(page, character)
  await expect(name).toHaveValue('Mira')

  await go(page, '#/characters')
  await page.getByRole('button', { name: roleplay.newLorebook, exact: true }).click()
  await expect(page.getByLabel(roleplay.lorebookName, { exact: true })).toBeVisible()
  const lorebook = new URL(page.url()).hash
  const add = page.getByRole('button', { name: roleplay.entryAdd, exact: true })
  const contents = page.getByLabel(roleplay.entryContent, { exact: true })
  const orders = page.getByLabel(roleplay.entryOrder, { exact: true })
  for (const text of ['The first entry', 'The second entry']) {
    await add.click()
    await contents.last().fill(text)
  }
  // An erased order is not zero: the entry keeps its place.
  await orders.last().fill('')
  await leave()
  await go(page, lorebook)
  await expect(contents.last()).toHaveValue('The second entry')
  await page.getByRole('button', { name: roleplay.lorebookSave, exact: true }).click()
  await expect(page.getByText(roleplay.lorebookSaved)).toBeVisible()
  await leave()
  await go(page, lorebook)
  await expect(orders.last()).toHaveValue('1')

  // The character's lorebook is one of its edits too.
  await go(page, character)
  await expect(page.getByRole('radio', { name: roleplay.characterNoLorebook, exact: true })).toBeChecked()
  const book = page.getByRole('radio', { name: roleplay.untitledLorebook, exact: true })
  await book.check()
  await leave()
  await go(page, character)
  await expect(book).toBeChecked()
  await page.getByRole('button', { name: roleplay.characterSave, exact: true }).click()
  await expect(page.getByText(roleplay.notSaved)).toHaveCount(0)
})

test('undoing a delete brings back the edits that were not saved', async ({ page, providers }) => {
  test.setTimeout(120_000)
  void providers
  await createVault(page)
  for (const { create, label, save, remove, text } of [
    {
      create: roleplay.newCharacter,
      label: roleplay.characterDescription,
      save: roleplay.characterSave,
      remove: roleplay.characterDelete,
      text: 'Keeps the lighthouse.',
    },
    {
      create: roleplay.newLorebook,
      label: roleplay.lorebookScanDepth,
      save: roleplay.lorebookSave,
      remove: roleplay.lorebookDelete,
      text: '7',
    },
  ]) {
    await go(page, '#/characters')
    await page.getByRole('button', { name: create, exact: true }).click()
    const field = page.getByLabel(label, { exact: true })
    await field.fill(text)
    const screen = new URL(page.url()).hash
    await page.getByRole('button', { name: remove, exact: true }).click()
    await expect(field).toHaveCount(0)
    // Once the delete itself is written, nothing is left to lose.
    await expect.poll(() => asksBeforeClosing(page)).toBe(false)
    await page.getByRole('button', { name: chat.undo, exact: true }).last().click()
    await go(page, screen)
    await expect(field).toHaveValue(text)
    await expect(page.getByText(roleplay.notSaved)).toBeVisible()
    await page.getByRole('button', { name: save, exact: true }).click()
    await expect(page.getByText(roleplay.notSaved)).toHaveCount(0)
  }
})
