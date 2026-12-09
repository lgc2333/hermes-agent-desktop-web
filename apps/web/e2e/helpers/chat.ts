import type { Page } from 'playwright'

const COMPOSER = '[data-slot="composer-rich-input"][contenteditable="true"]:visible'

/** Type in the chat editor, not another visible contenteditable in the shell. */
export async function sendChat(page: Page, text: string): Promise<void> {
  const editor = page.locator(COMPOSER).first()
  await editor.fill(text, { timeout: 30_000 })
  await editor.press('Enter')
}
