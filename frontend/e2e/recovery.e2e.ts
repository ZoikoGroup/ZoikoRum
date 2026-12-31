import AxeBuilder from '@axe-core/playwright'
import { expect, test, type Page } from '@playwright/test'
import { buyerWithOrganisation, call, engagementAwaitingAcceptance, signIn, verifiedProfessional } from './api'

/* Closure addendum T7: recovering from a failed acceptance with the keyboard only, also at 400% zoom (320 px wide). */

async function openDelivery(page: Page, name: string) {
  const { account: pro, pro: profile } = await verifiedProfessional(`${name} Pro`)
  const { account: buyer, org } = await buyerWithOrganisation(`${name} Buyer`)
  const { contract } = await engagementAwaitingAcceptance(buyer, org, pro, profile.id)
  await signIn(page, buyer.email)
  await page.goto(`/app/engagements/${contract.id}`)
  await page.getByRole('tab', { name: /Milestones/ }).click()
  return { buyer, contract }
}

async function acceptWithKeyboard(page: Page) {
  await page.getByRole('button', { name: /^Accept all & release/ }).first().focus()
  await page.keyboard.press('Enter')
  await page.getByRole('dialog').getByRole('button', { name: 'Accept and release' }).focus()
  await page.keyboard.press('Enter')
}

/** The text of whatever has the focus. */
const focused = (page: Page) => page.evaluate(() => document.activeElement === document.body ? '' : document.activeElement?.textContent ?? '')

test('a failed acceptance moves focus to the error, and trying again works', async ({ page }) => {
  const { buyer, contract } = await openDelivery(page, 'Recover')
  await page.setViewportSize({ width: 320, height: 640 })
  await page.route('**/v1/milestones/*/review', (route) => route.abort(), { times: 1 })
  await acceptWithKeyboard(page)

  await expect(page.getByRole('alert')).toContainText('try again')
  await expect.poll(() => focused(page)).toContain('try again')
  await page.keyboard.press('Tab')  // the next stop is the way to get help, inside the error
  await expect.poll(() => focused(page)).toContain('Contact support')
  // Nothing outside its own scroll area may be wider than the screen (WCAG 1.4.10 Reflow).
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth ? [] : [...document.querySelectorAll('main *')]
    .filter((e) => e.getBoundingClientRect().right > innerWidth + 1).map((e) => `${e.tagName}.${e.className}`))).toEqual([])
  const scan = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze()
  expect(scan.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(', ')}`)).toEqual([])

  await acceptWithKeyboard(page)
  await expect.poll(() => focused(page)).toContain('Milestone accepted')
  const after = await call(buyer, 'GET', `/v1/contracts/${contract.id}`)
  expect(after.milestones[0].status).toBe('ACCEPTED')
})

test('when the acceptance was saved but the answer was lost, the page says so and offers no second acceptance', async ({ page }) => {
  await openDelivery(page, 'Lost')
  let sent = 0
  await page.route('**/v1/milestones/*/review', async (route) => { sent += 1; await route.fetch(); await route.abort() })
  await acceptWithKeyboard(page)

  await expect.poll(() => focused(page)).toContain('already accepted')
  await expect(page.getByRole('alert')).toHaveCount(0)
  await expect(page.getByRole('button', { name: /^Accept all & release/ })).toHaveCount(0)
  expect(sent).toBe(1)
})
