import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { useTwoStepReady } from '../auth/useTwoStep'
import { Link } from 'react-router-dom'
import { contractApi, type Contract } from '../api/contracts'
import { escrowApi, paymentsApi, PAYOUT_STATUS, type Charge, type Earnings, type Escrow, type Invoice, type Refund } from '../api/escrow'
import { formatMoney, orgApi, type Money as Amount } from '../api/orgs'
import { releasedWork } from '../lib/fees'
import { fromMinor, minorDigits } from '../lib/currencies'
import { CURRENCIES } from '../api/professional'
import { useAuth } from '../auth/AuthContext'
import { Icon } from '../components/dashboard'
import { isNoProfile } from '../api/client'
import { EmptyTable, NoProfileYet, PortalHeader, SidePanel, StatCard, Tabs } from '../components/portal'
import { ErrorAlert, Field, useStepUp } from '../components/ui'
import { COUNTRIES } from './Join'
import { csv, downloadFile, saveBlob } from '../lib/exports'
import { formatCurrencies } from '../lib/money'
import { PaymentsOverview } from '../components/PaymentsOverview'
import { ApprovalCountdown } from '../components/EscrowPanels'

/* Money screens (Step 8): the professional's Earnings (payout account + payouts) and the customer's Payments
   & Protection (escrow across engagements, charges, invoices). Test mode: a fake payment provider, no real money. */

/** For the CSV: digits only, with the currency's own decimals. */
const plainAmount = (m: Amount) => fromMinor(m.amountMinor, m.currency).toFixed(minorDigits(m.currency))

export function EarningsPage() {
  const { user } = useAuth()
  const twoStepReady = useTwoStepReady()
  const [data, setData] = useState<Earnings | null>(null)
  const [contracts, setContracts] = useState<Contract[]>([])
  const [error, setError] = useState<unknown>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [editing, setEditing] = useState(false)
  const [f, setF] = useState({ holderName: user?.displayName ?? '', country: user?.country ?? 'US', currency: 'USD', accountNumber: '' })
  const { run, modal } = useStepUp(setError)
  const [configuration, setConfiguration] = useState<Awaited<ReturnType<typeof paymentsApi.configuration>> | null>(null)
  useEffect(() => { paymentsApi.configuration().then(setConfiguration).catch(setError) }, [])

  const load = useCallback(() => {
    paymentsApi.earnings().then(setData).catch(setError)
    contractApi.list('professional').then(setContracts).catch(() => {})
  }, [])
  useEffect(() => { load() }, [load])

  function save(e: FormEvent) {
    e.preventDefault()
    setError(null)
    run(async () => {
      await paymentsApi.setPayoutAccount(f)
      setEditing(false)
      setNotice('Payout account saved. Any waiting payouts have been sent.')
      setF({ ...f, accountNumber: '' })
      load()
    })
  }

  const title = (cid: string) => contracts.find((c) => c.id === cid)?.title ?? 'Engagement'
  const ms = (cid: string, mid: string | null) => contracts.find((c) => c.id === cid)?.milestones.find((m) => m.id === mid)
  const held = formatCurrencies(contracts.filter((c) => ['ACTIVE', 'DISPUTED'].includes(c.status)).flatMap((c) => c.milestones.filter((m) => ['IN_PROGRESS', 'SUBMITTED', 'REVISION_REQUESTED', 'ACCEPTANCE_PENDING_APPROVAL', 'DISPUTED'].includes(m.status)).map((m) => m.amount)))
  const total = (key: 'settled' | 'pending' | 'fees') => data ? formatCurrencies(Object.values(data.totalsByCurrency).map(t => t[key])) : '…'

  if (isNoProfile(error)) return (
    <>
      <PortalHeader eyebrow="Earnings" title="Your earnings" subtitle="Money released for accepted milestones, paid out to your bank account." />
      <NoProfileYet>Your payouts, platform fees and payout account appear here once you have a profile and buyers accept your work.</NoProfileYet>
    </>
  )

  return (
    <>
      {modal}
      <PortalHeader eyebrow="Earnings" title="Your earnings" subtitle="Money released for accepted milestones, paid out to your bank account." />
      {notice && <div className="alert alert-success" role="status">{notice}</div>}
      <ErrorAlert error={error} />
      <div className="stat-row four">
        <StatCard icon="check" tone="green" value={total('settled')} label="Paid out" sub="Settled to your bank, by currency" />
        <StatCard icon="clock" tone="amber" value={total('pending')} label="Waiting" sub={data?.payoutAccount ? 'Being sent' : 'Add a payout account'} />
        <StatCard icon="lock" tone="blue" value={held} label="Secured in escrow" sub="Funded, not yet accepted" />
        <StatCard icon="wallet" tone="violet" value={total('fees')} label="Platform fees" sub="Taken from your releases" />
      </div>
      <div className="home-grid wide">
        <section className="card panel">
          <div className="panel-head"><h2>Payouts</h2></div>
          {data && data.payouts.length === 0 ? (
            <EmptyTable columns={['Engagement', 'Milestone', 'Gross', 'Fee', 'Net', 'Status']}>
              <strong>No payouts yet.</strong> When a buyer accepts a funded milestone, the money is released and paid out here.
            </EmptyTable>
          ) : (
            <table className="data"><thead><tr><th>Engagement</th><th>Milestone</th><th>Gross</th><th>Fee</th><th>Net</th><th>Status</th><th>Expected</th><th><span className="sr-only">Statement</span></th></tr></thead>
              <tbody>{(data?.payouts ?? []).map((p) => {
                const m = ms(p.contractId, p.milestoneId)
                return (
                  <tr key={p.id}>
                    <td><Link to={`/app/professional/engagements/${p.contractId}`}>{title(p.contractId)}</Link></td>
                    <td className="small">{m ? `M${m.sequence} ${m.title}` : '—'}</td>
                    <td>{formatMoney(p.gross)}</td><td className="small">{p.fee.amountMinor > 0 ? `−${formatMoney(p.fee)}` : '—'}</td><td><strong>{formatMoney(p.net)}</strong></td>
                    <td><span className={`badge ${p.delayReason ? 'warn' : PAYOUT_STATUS[p.status].tone}`}>{p.delayReason && p.status !== 'QUEUED' ? 'Delayed' : PAYOUT_STATUS[p.status].label}</span>
                      {p.delayReason && <div className="muted small">{p.delayReason}</div>}</td>
                    <td className="small">{p.settledAt ? <>Arrived {new Date(p.settledAt).toLocaleDateString()}</>
                      : p.expectedAt ? <>By {new Date(p.expectedAt).toLocaleDateString()}</> : '—'}</td>
                    <td style={{ whiteSpace: 'nowrap' }}><Link className="btn btn-ghost btn-sm" to={`/app/professional/earnings/payouts/${p.id}`}
                      aria-label={`Payout statement ZK-PAY-${p.id.slice(0, 8).toUpperCase()}`}>View</Link>
                      <button className="btn btn-ghost btn-sm" title="Payout statement: what was paid to your bank, with the transfer reference"
                      onClick={() => paymentsApi.payoutPdf(p.id).then((b) => saveBlob(`ZK-PAY-${p.id.slice(0, 8).toUpperCase()}.pdf`, b)).catch(setError)}>
                      <Icon name="download" /> PDF</button></td>
                  </tr>
                )
              })}</tbody></table>
          )}
        </section>
        <aside>
          <SidePanel title="Payout account" action={!configuration?.hostedOnboarding && data?.payoutAccount && !editing && <button className="btn btn-ghost btn-sm" onClick={() => setEditing(true)}>Change</button>}>
            {!configuration ? <p>Loading payout options…</p> : !configuration.configured ? <p>Payout onboarding is unavailable. Please try again later.</p> : configuration.hostedOnboarding ? <div>
              <p>Identity and bank details are collected by the payment partner. Payouts start after its account checks are complete.</p>
              {data?.payoutAccount && <p>Account status: {data.payoutAccount.status.toLowerCase()}</p>}
              <button className="btn btn-primary" onClick={() => run(async () => { const result = await paymentsApi.onboarding(); window.location.assign(result.url) })}>Set up or review payouts</button>
            </div> : data?.payoutAccount && !editing ? (
              <dl className="facts">
                <dt>Account</dt><dd>{data.payoutAccount.label}</dd>
                <dt>Holder</dt><dd>{data.payoutAccount.holderName}</dd>
                <dt>Currency</dt><dd>{data.payoutAccount.currency} · {data.payoutAccount.country}</dd>
              </dl>
            ) : !twoStepReady ? (
              <div className="tip"><Icon name="lock" /><span>Adding a payout account needs two-step verification: an authenticator app or
                a passkey. <Link to="/app/security">Set one up</Link>, then come back.</span></div>
            ) : (
              <form onSubmit={save}>
                <Field label="Account holder name" id="pa-name"><input id="pa-name" className="input" value={f.holderName} onChange={(e) => setF({ ...f, holderName: e.target.value })} required /></Field>
                <div className="row">
                  <Field label="Country" id="pa-country"><select id="pa-country" className="input" value={f.country} onChange={(e) => setF({ ...f, country: e.target.value })}>
                    {COUNTRIES.map(([c, n]) => <option key={c} value={c}>{n}</option>)}</select></Field>
                  <Field label="Currency" id="pa-ccy"><select id="pa-ccy" className="input" value={f.currency} onChange={(e) => setF({ ...f, currency: e.target.value })}>
                    {CURRENCIES.map((c) => <option key={c}>{c}</option>)}</select></Field>
                </div>
                <Field label="Account number / IBAN" id="pa-acct" hint="Test mode. Sent to the payment provider; Zoikorum keeps only the last 4 digits.">
                  <input id="pa-acct" className="input" value={f.accountNumber} onChange={(e) => setF({ ...f, accountNumber: e.target.value.replace(/[^A-Za-z0-9 ]/g, '') })} required minLength={6} /></Field>
                <div className="row">
                  {editing && <button type="button" className="btn btn-ghost" onClick={() => setEditing(false)}>Cancel</button>}
                  <button className="btn btn-primary">Save payout account</button>
                </div>
                <p className="muted small" style={{ marginBottom: 0 }}>You'll confirm with your authenticator code. Payouts need an Amber trust light (identity verified).</p>
              </form>
            )}
          </SidePanel>
          <SidePanel title="How you get paid">
            <ol className="side-steps">{[['Buyer funds a milestone', 'The money is held in escrow; you see "Funds secured".'],
              ['You deliver and the buyer accepts', 'Acceptance releases the milestone amount.'],
              ['You are paid', 'The money goes to your payout account. Your agreement says who pays the platform fee.']].map(([t, d], i) => (
              <li key={t}><span className="n">{i + 1}</span><span><strong>{t}</strong><br /><span className="muted small">{d}</span></span></li>))}</ol>
          </SidePanel>
        </aside>
      </div>
    </>
  )
}

/** Payments & Protection (management design 7), now with real escrow data. */
export function CustomerPaymentsPage() {
  const [contracts, setContracts] = useState<Contract[] | null>(null)
  const [escrows, setEscrows] = useState<Escrow[]>([])
  const [charges, setCharges] = useState<Charge[]>([])
  const [invoices, setInvoices] = useState<Invoice[]>([])
  const [refunds, setRefunds] = useState<Refund[]>([])
  const [error, setError] = useState<unknown>(null)
  const [configuration, setConfiguration] = useState<Awaited<ReturnType<typeof paymentsApi.configuration>> | null>(null)
  useEffect(() => { paymentsApi.configuration().then(setConfiguration).catch(setError) }, [])
  const [tab, setTab] = useState<'escrow' | 'transactions' | 'invoices' | 'refunds'>('escrow')
  const [orgs, setOrgs] = useState<{ id: string; name: string }[]>([])
  const [orgId, setOrgId] = useState<string | null>(null)
  const [reloads, setReloads] = useState(0)
  useEffect(() => { orgApi.mine().then((o) => { setOrgs(o); setOrgId((cur) => cur ?? o[0]?.id ?? null) }).catch(() => {}) }, [])

  useEffect(() => {
    (async () => {
      try {
        const cs = await contractApi.list('buyer')
        setContracts(cs)
        setEscrows((await Promise.all(cs.filter((c) => c.status !== 'PENDING_SIGNATURE').map((c) => escrowApi.byContract(c.id).catch(() => null))))
          .filter((e): e is Escrow => e !== null))
        const orgIds = [...new Set([...cs.map((c) => c.organizationId), ...(await orgApi.mine()).map((o) => o.id)])]
        setCharges((await Promise.all(orgIds.map((o) => paymentsApi.charges(o).catch(() => [])))).flat())
        setInvoices((await Promise.all(orgIds.map((o) => paymentsApi.invoices(o).catch(() => [])))).flat())
        setRefunds((await Promise.all(orgIds.map((o) => paymentsApi.refunds(o).catch(() => [])))).flat())
      } catch (err) { setError(err) }
    })()
  }, [])

  const title = (cid: string) => contracts?.find((c) => c.id === cid)?.title ?? 'Engagement'
  const paid = formatCurrencies(charges.filter((c) => c.status === 'CAPTURED').map(c => c.amount))

  return (
    <>
      <PortalHeader eyebrow="Payments & protection" title="Secure payments. Protected work."
        subtitle="Money is held in escrow per milestone and released to the professional only when you accept the work."
        actions={<Link className="btn btn-secondary" to="/app/engagements"><Icon name="briefcase" /> Engagements</Link>} />
      <ErrorAlert error={error} />
      {configuration?.testMode && <div className="tip" style={{ marginBottom: 16 }}><Icon name="help" /><span>Test mode: no real money moves.</span></div>}
      {configuration && !configuration.configured && <p role="status">Online payments are unavailable. Please try again later.</p>}
      <div className="stat-row four">
        <StatCard icon="lock" tone="amber" value={formatCurrencies(escrows.map(e => e.held))} label="In escrow" sub="Held until you accept" />
        <StatCard icon="check" tone="green" value={formatCurrencies(escrows.map(releasedWork))} label="Released" sub="Paid for accepted work" />
        <StatCard icon="wallet" tone="blue" value={paid} label="Total paid" sub={`${charges.filter((c) => c.status === 'CAPTURED').length} payment(s)`} />
        <StatCard icon="download" tone="violet" value={formatCurrencies(escrows.map(e => e.refunded))} label="Refunded" sub="Returned to you" />
      </div>
      {orgs.length > 1 && <label className="filter-box" style={{ maxWidth: 320 }}><span>Organisation</span>
        <select value={orgId ?? ''} onChange={(e) => setOrgId(e.target.value)}>{orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select></label>}
      {orgId && <PaymentsOverview key={orgId} organizationId={orgId} hostedCheckout={!!configuration?.hostedCheckout}
        onFunded={() => setReloads((n) => n + 1)} />}{reloads > 0 && <p className="muted small">Refresh to see the new escrow balances below.</p>}
      <section className="card panel">
        <Tabs tabs={[{ key: 'escrow', label: 'Escrow by engagement', count: escrows.length }, { key: 'transactions', label: 'Payments', count: charges.length },
          { key: 'invoices', label: 'Invoices', count: invoices.length }, { key: 'refunds', label: 'Refunds', count: refunds.length }]}
          value={tab} onChange={setTab} />
        {tab === 'refunds' && (refunds.length === 0 ? (
          <EmptyTable columns={['Date', 'Engagement', 'Amount', 'Status']}><strong>No refunds.</strong> Money held in escrow comes back
            here if work is not accepted (a dispute decision, a cancelled milestone or an ended engagement).</EmptyTable>
        ) : (
          <table className="data"><thead><tr><th>Date</th><th>Engagement</th><th>Amount</th><th>Status</th></tr></thead>
            <tbody>{refunds.map((r) => <tr key={r.id}><td className="small">{new Date(r.createdAt).toLocaleDateString()}</td>
              <td className="small">{title(r.contractId)}{r.disputeId && <> · <Link to={`/app/disputes/${r.disputeId}`}>dispute</Link></>}</td>
              <td>{formatMoney(r.amount)}</td>
              <td><span className={`badge ${r.status === 'SETTLED' ? 'green' : r.status === 'FAILED' ? 'warn' : ''}`}>
                {r.status === 'SETTLED' ? `Returned to your card ${r.settledAt ? new Date(r.settledAt).toLocaleDateString() : ''}`
                  : r.status === 'FAILED' ? 'Delayed: our team is handling it' : 'On its way to your card'}</span>
                {r.status === 'FAILED' && r.failureMessage && <div className="muted small">{r.failureMessage}</div>}</td></tr>)}</tbody></table>
        ))}
        {tab === 'escrow' && (escrows.length === 0 ? (
          <EmptyTable columns={['Engagement', 'Total', 'In escrow', 'Released', 'Not funded', 'Status']}>
            <strong>Nothing in escrow yet.</strong> After both parties sign a contract, fund its milestones from the engagement.</EmptyTable>
        ) : (
          <table className="data"><thead><tr><th>Engagement</th><th>Total</th><th>In escrow</th><th>Released</th><th>Not funded</th><th>Status</th><th>Release receipts</th></tr></thead>
            <tbody>{escrows.map((e) => <tr key={e.id}><td><Link to={`/app/engagements/${e.contractId}`}><strong>{title(e.contractId)}</strong></Link></td>
              <td>{formatMoney(e.total)}</td><td>{formatMoney(e.held)}</td><td>{formatMoney(releasedWork(e))}</td>
              <td>{formatMoney(e.unfunded)}</td><td className="small">{e.status.replace(/_/g, ' ').toLowerCase()}
                {e.allocations.filter((x) => x.state === 'RELEASE_PENDING_APPROVAL' && x.releaseApprovalDueAt).map((x) => <div key={x.milestoneId}>
                  M{x.sequence}: <ApprovalCountdown due={x.releaseApprovalDueAt!} /></div>)}</td>
              <td className="small">{e.allocations.filter((x) => x.releaseId).map((x) => <div key={x.milestoneId}>
                <button className="link-button" onClick={() => escrowApi.releaseReceipt(x.releaseId!).then((b) => saveBlob(`${x.releaseReference}.pdf`, b)).catch(setError)}>
                  <Icon name="download" /> M{x.sequence} {x.releaseReference}</button></div>)}
                {!e.allocations.some((x) => x.releaseId) && '—'}</td></tr>)}</tbody></table>
        ))}
        {tab === 'transactions' && (charges.length === 0 ? (
          <EmptyTable columns={['Date', 'Engagement', 'Amount', 'Method', 'Status']}><strong>No payments yet.</strong></EmptyTable>
        ) : (
          <table className="data"><thead><tr><th>Date</th><th>Engagement</th><th>Amount</th><th>Method</th><th>Status</th></tr></thead>
            <tbody>{charges.map((c) => <tr key={c.id}><td className="small">{new Date(c.createdAt).toLocaleString()}</td><td className="small">{title(c.contractId)}</td>
              <td>{formatMoney(c.amount)}</td><td className="small">{c.methodLabel}{c.feeReference && <div className="muted">Fee reference {c.feeReference}</div>}</td>
              <td><span className={`badge ${c.status === 'CAPTURED' ? 'green' : c.status === 'CHARGED_BACK' ? 'warn' : ''}`}>{c.status === 'CAPTURED' ? 'Paid into escrow'
                : c.status === 'CHARGED_BACK' ? 'Reversed by your card issuer' : c.status === 'FAILED' ? `Failed: ${c.failureMessage}` : 'Processing'}</span></td></tr>)}</tbody></table>
        ))}
        {tab === 'invoices' && (invoices.length === 0 ? (
          <EmptyTable columns={['Invoice', 'Engagement', 'Description', 'Amount', 'Issued']}><strong>No invoices yet.</strong> An invoice is issued each time you accept a milestone.</EmptyTable>
        ) : (
          <table className="data"><thead><tr><th>Invoice</th><th>Engagement</th><th>Description</th><th>Amount</th><th>Issued</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>{invoices.map((i) => <tr key={i.id}><td><code>{i.number}</code></td><td className="small">{title(i.contractId)}</td>
              <td className="small">{i.lines.map((l) => l.description).join(', ')}{i.feeReference && <div className="muted">Fee reference {i.feeReference}</div>}</td><td>{formatMoney(i.total)}</td>
              <td className="small">{new Date(i.issuedAt).toLocaleDateString()}</td>
              <td><button className="btn btn-ghost btn-sm" onClick={() => paymentsApi.invoicePdf(i.id)
                .then((b) => saveBlob(`${i.number}.pdf`, b)).catch(setError)}>
                <Icon name="download" /> PDF</button></td></tr>)}</tbody></table>
        ))}
        {(charges.length > 0 || invoices.length > 0) && (
          <div className="row" style={{ justifyContent: 'flex-end', marginTop: 12 }}>
            <button className="btn btn-secondary btn-sm" onClick={() => downloadFile(`zoikorum-payments-${new Date().toISOString().slice(0, 10)}.csv`, csv([
              ['Type', 'Date', 'Reference', 'Engagement', 'Description', 'Amount', 'Currency', 'Status', 'Fee reference'],
              ...charges.map((c) => ['Payment', c.createdAt, c.id, title(c.contractId), c.methodLabel, plainAmount(c.amount), c.amount.currency, c.status, c.feeReference ?? '']),
              ...invoices.map((i) => ['Invoice', i.issuedAt, i.number, title(i.contractId), i.lines.map((l) => l.description).join('; '),
                plainAmount(i.total), i.total.currency, 'ISSUED', i.feeReference ?? '']),
            ]), 'text/csv')}><Icon name="download" /> Export CSV</button>
          </div>
        )}
      </section>
    </>
  )
}
