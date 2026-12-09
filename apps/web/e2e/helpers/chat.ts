import type { Page } from 'playwright'

const COMPOSER = '[data-slot="composer-rich-input"][contenteditable="true"]:visible'

/** Fresh Portal installs show a welcome page that keeps the chat underneath inert. */
export async function dismissPortalWelcome(page: Page): Promise<void> {
  const welcome = page.locator('[data-splash="first-time"]')
  await welcome.waitFor({ state: 'visible', timeout: 30_000 })
  await welcome.press('Escape')
  await welcome.waitFor({ state: 'hidden' })
  await page.locator(COMPOSER).first().waitFor({ state: 'visible' })
}

/** Type in the chat editor, not another visible contenteditable in the shell. */
export async function sendChat(page: Page, text: string): Promise<void> {
  const editor = page.locator(COMPOSER).first()
  await editor.fill(text, { timeout: 30_000 })
  await editor.press('Enter')
}
