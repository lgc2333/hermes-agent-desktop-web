import { test, expect } from './fixtures'
import { waitForReady } from './helpers/bridge'
import { setRegistry, tokenRegistry } from './helpers/registry'

for (const shell of ['default', 'classic']) {
  test(`boot failure keeps remote recovery available (${shell})`, async ({
    page,
    stack,
  }) => {
    const url = new URL(stack.appUrl)
    if (shell === 'classic') url.searchParams.set('shell', 'classic')
    await page.goto(url.href)
    await waitForReady(page)
    await setRegistry(page, tokenRegistry('http://127.0.0.1:9'))
    await page.reload()

    await expect(page.locator('[data-boot-action="retry"]')).toBeVisible({
      timeout: 45_000,
    })
    await expect(page.locator('[data-boot-action="local"]')).toBeHidden()
    await expect(page.locator('[data-boot-action="repair"]')).toBeHidden()
    await expect(page.locator('[data-boot-action="logs"]')).toBeHidden()
    await page.locator('[data-boot-action="settings"]').click()

    const cards = page.locator(
      ':is(.gateway-mode-cards, .grid.auto-rows-fr.grid-cols-1) > button[data-mode]',
    )
    await expect(cards).toHaveCount(4)
    await expect(cards.filter({ visible: true })).toHaveCount(1)
    await expect(cards.filter({ visible: true })).toHaveAttribute('data-mode', 'remote')
  })
}
