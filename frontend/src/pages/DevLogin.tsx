import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { authApi } from '../api/auth'
import { useAuth } from '../auth/AuthContext'
import { ErrorAlert } from '../components/ui'
import { elsewhere, PORTAL } from '../portal'
import { dashboardPath } from '../staffRoutes'

/* Development only (App.tsx adds the route only when Vite runs in dev mode, so production builds do not contain this page):
   sign in as any demo account with one click. The accounts come from backend/scripts/seed_demo.py. */
const PASSWORD = 'ZoikoDemo@123'
const ACCOUNTS = [
  { id: 'customer', role: 'Customer', name: 'Lennox Shaw', email: 'lennox.demo@example.com', about: 'Requests, contracts, payments and a dispute' },
  { id: 'professional', role: 'Professional', name: 'Venky Bongu', email: 'venky.demo@example.com', about: 'Verified, with offerings, engagements and payouts' },
  { id: 'professional-new', role: 'Professional (not verified)', name: 'Asha Menon', email: 'asha.demo@example.com', about: 'Published profile, identity not checked yet' },
  { id: 'firm', role: 'Firm', name: 'Maya Rao', email: 'maya.demo@example.com', about: 'Firm admin of Rao Advisory LLP' },
  { id: 'enterprise', role: 'Enterprise', name: 'Omar Khan', email: 'omar.demo@example.com', about: 'Enterprise admin of Northwind Group' },
  { id: 'staff', role: 'Zoikorum staff', name: 'Zoikorum Staff', email: 'zoikostaff@rum.com', about: 'Every staff role. Opens the staff app in a new tab' },
]

export default function DevLogin() {
  const { accept } = useAuth()
  const navigate = useNavigate()
  const [params] = useSearchParams()
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<unknown>(null)
  const started = useRef(false)

  const signIn = useCallback(async (id: string) => {
    const account = ACCOUNTS.find((a) => a.id === id)
    if (!account) return
    setBusy(id); setError(null)
    try {
      const result = await authApi.login(account.email, PASSWORD, undefined, undefined, id === 'staff' ? 'staff' : 'customer')
      accept(result)
      navigate(dashboardPath(result.user))
    } catch (err) { setError(err) } finally { setBusy(null) }
  }, [accept, navigate])

  // /dev-login?as=staff signs in straight away (the staff card opens it on the staff app).
  const as = params.get('as')
  useEffect(() => {
    if (!as || started.current) return
    started.current = true
    void signIn(as)
  }, [as, signIn])

  const open = (id: string) => {
    const other = elsewhere(id === 'staff' ? '/staff/login' : '/login')
    if (other) window.open(`${new URL(other).origin}/dev-login?as=${id}`, id === 'staff' ? 'zk-staff' : 'zk-customer')
    else void signIn(id)
  }

  return (
    <main style={{ maxWidth: 960, margin: '0 auto', padding: '40px 20px' }}>
      <h1 style={{ marginBottom: 4 }}>Quick sign-in</h1>
      <p className="muted">Development only. Choose an account to open its dashboard. To switch, come back to <code>/dev-login</code>.</p>
      <ErrorAlert error={error} />
      <div style={{ display: 'grid', gap: 16, gridTemplateColumns: 'repeat(auto-fill, minmax(270px, 1fr))', marginTop: 20 }}>
        {ACCOUNTS.map((a) => (
          <section key={a.id} className="card panel" style={{ display: 'flex', flexDirection: 'column', gap: 6, margin: 0 }}>
            <h2 style={{ margin: 0 }}>{a.role}</h2>
            <strong>{a.name}</strong>
            <span className="muted small">{a.email}</span>
            <p className="small" style={{ margin: '4px 0 12px', flex: 1 }}>{a.about}</p>
            <button type="button" className="btn btn-primary" disabled={busy !== null} onClick={() => open(a.id)}>
              {busy === a.id ? 'Signing in…' : `Sign in as ${a.name.split(' ')[0] === 'Zoikorum' ? 'staff' : a.name.split(' ')[0]}`}</button>
          </section>
        ))}
      </div>
      {PORTAL === 'staff' && <p className="muted small">This is the staff app; the other accounts open in the customer app.</p>}
    </main>
  )
}
