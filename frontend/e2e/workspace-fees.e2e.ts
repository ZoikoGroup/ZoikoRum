import AxeBuilder from '@axe-core/playwright'
import { expect, test, type Page } from '@playwright/test'
import { approvePending, buyerWithOrganisation, engagementAwaitingAcceptance, signIn, staffMember, verifiedProfessional } from './api'

/* Closure addendum R3 and R5 in the browser. Runs last (file name): a published fee applies to every later proposal. */

const scan = async (page: Page) => {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze()
  expect(r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(', ')}`)).toEqual([])
}

test('Legal asks to close a market and a second person approves', async ({ page }) => {
  const lena = await staffMember('Lena Legal', ['LEGAL'])
  const lou = await staffMember('Lou Legal', ['LEGAL'])
  await signIn(page, lena.email, { staff: true })
  await page.goto('/platform-admin/markets')
  await page.getByRole('button', { name: 'Add a market rule' }).click()
  await page.getByLabel('Buyer country (2 letters)').fill('NZ')
  await page.getByLabel('Buyer type').selectOption('INDIVIDUAL')
  await page.getByLabel('Work done in (2 letters)').fill('NZ')
  await page.getByLabel('Legal authority (decision or memo)').fill('Legal memo 12')
  await page.getByLabel('Reason (recorded in the audit trail)').fill('Permission withdrawn by counsel')
  await scan(page)
  await page.getByRole('button', { name: 'Request change' }).click()
  await expect(page.getByText(/^Request submitted/)).toBeVisible()
  await expect(page.getByText('No market rules yet.')).toBeVisible()  // nothing changes before approval
  await approvePending(lou, 'Close market')
  await page.reload()
  await expect(page.getByRole('row', { name: /NZ.*Individual buyers · Work done in NZ.*Closed/ })).toBeVisible()
})

test('Finance publishes a 5% buyer-paid fee and the buyer sees it before paying', async ({ page }) => {
  const fay = await staffMember('Fay Finance', ['FINANCIAL_OPS'])
  const fin = await staffMember('Fin Finance', ['FINANCIAL_OPS'])
  await signIn(page, fay.email, { staff: true })
  await page.goto('/platform-admin/platform-fees')
  await expect(page.getByText('No fee schedule published yet')).toBeVisible()
  await page.getByRole('button', { name: 'New fee schedule' }).click()
  await page.getByLabel('Rate (%)').fill('5')
  await expect(page.getByText('For 1,000 of work: the buyer pays 1,050, the professional receives 1,000, the fee is 50.')).toBeVisible()
  await page.getByLabel('Signed fee decision (document and date)').fill('Finance decision FD-7')
  await page.getByLabel('Reason (recorded in the audit trail)').fill('New price list from Finance')
  await scan(page)
  await page.getByRole('button', { name: 'Request change' }).click()
  await expect(page.getByText('No fee schedules yet.')).toBeVisible()
  await approvePending(fin, 'Platform fee: 5%')
  await page.reload()
  await expect(page.getByRole('row', { name: /1 5% Buyer, on top.*In force/ })).toBeVisible()

  const { account: pro, pro: profile } = await verifiedProfessional('Fee Pro')
  const { account: buyer, org } = await buyerWithOrganisation('Fee Buyer')
  const { contract } = await engagementAwaitingAcceptance(buyer, org, pro, profile.id)  // M1 is funded, M2 is not
  await page.context().clearCookies()
  await page.evaluate(() => { localStorage.clear(); sessionStorage.clear() })
  await signIn(page, buyer.email)
  await page.goto(`/app/engagements/${contract.id}`)
  await page.getByRole('tab', { name: /Payments/ }).click()
  await expect(page.getByText('Platform fee 5%, paid by the buyer')).toBeVisible()
  await page.getByRole('button', { name: 'Fund remaining' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByText('$5,000, the full price')).toBeVisible()
  await dialog.getByRole('button', { name: 'Pay $5,250 into escrow' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByText('incl. $250 platform fee')).toBeVisible()
  await page.goto('/app/payments')
  await page.getByRole('tab', { name: /^Payments/ }).click()
  await expect(page.getByText(/^Fee reference ZK-FEE-[0-9A-F]{8}$/).first()).toBeVisible()
})
