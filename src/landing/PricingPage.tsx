import './landing.css'
import { useState, useEffect } from 'react'
import { Star, BadgeCheck } from 'lucide-react'
import { supabase } from '../lib/supabase'
import posthog from '../lib/posthog'
import { appUrl, marketingUrl } from '../lib/domains'
import RedeemCode from '../lib/RedeemCode'

// const platformLogos = [
//   { name: 'Polymarket', src: '/polymarket.png' },
// ]

const plans = [
  {
    name: 'Pro',
    badge: 'One win covers the month',
    // Old: $1 first week, then $160/month.
    // introPrice: '1' as string | undefined,
    // recurringPrice: '160' as string | undefined,
    // dayPrice: '5.33' as string | undefined,
    introPrice: undefined as string | undefined,
    recurringPrice: '40' as string | undefined,
    dayPrice: '1.33' as string | undefined,
    desc: 'Everything you need to follow real trading activity, live.',
    features: [
      { bold: 'Unlimited Live Ticker', rest: '' },
      { bold: 'Expert Picks', rest: 'with full price charts' },
      { bold: 'Leaderboard', rest: '+ trader detail pages' },
      { bold: 'Profits page', rest: 'with real, payout-adjusted P&L' },
      { bold: 'Browser Alerts', rest: 'on your watchlist' },
      { bold: 'Configurable roster size', rest: '& conviction tiers' },
      { bold: '24/7 live chat support', rest: '' },
    ],
    // cta: 'Start for $1',
    cta: 'Get started',
    href: appUrl('/signup'),
    // offer: 'pro_monthly_intro_v1',
    offer: 'pro_monthly_40_v1',
    highlighted: true,
  },
]

export default function PricingPage() {
  const [checkingOut, setCheckingOut] = useState(false)
  const [checkoutError, setCheckoutError] = useState<string | null>(null)
  const [checkoutUrl, setCheckoutUrl] = useState<string | null>(null)
  // Set when checkout refuses because the customer's existing subscription is
  // past due: they pay that bill instead of starting a second subscription.
  const [pastDue, setPastDue] = useState<{ url: string | null } | null>(null)
  // Redeeming requires an authenticated auth.uid() (see
  // redeem_access_code in supabase/migrations/20260925120000_access_codes.sql)
  // — hide the link entirely for an anonymous visitor rather than let them
  // hit "that code isn't valid" for a reason that has nothing to do with
  // the code itself.
  const [signedIn, setSignedIn] = useState(false)

  // The actual redirect is an effect, not inline in the handler below — a
  // full-page navigation is exactly the kind of external-system side effect
  // effects are for, same reasoning as this session's earlier Date.now()-in-
  // effect fixes. Doubles as the anonymous-user redirect and the
  // already-subscribed redirect below (both full navigations, cross-origin
  // over to the app subdomain).
  useEffect(() => {
    if (checkoutUrl) window.location.href = checkoutUrl
  }, [checkoutUrl])

  // A signed-in visitor who already has an active/trialing subscription
  // gets sent straight to the dashboard instead of seeing pricing at all —
  // deliberately not a "Manage subscription" link on this page, since that
  // surfaces a path toward cancellation right where they came to upgrade,
  // not what they're here for.
  useEffect(() => {
    let cancelled = false
    supabase.auth.getUser().then(({ data: { user } }) => {
      if (!user || cancelled) return
      setSignedIn(true)
      supabase.from('subscriptions').select('status').maybeSingle().then(({ data }) => {
        if (cancelled) return
        if (data && (data.status === 'trialing' || data.status === 'active')) {
          setCheckoutUrl(appUrl('/'))
        }
      })
    })
    return () => { cancelled = true }
  }, [])

  const startCheckout = async (offer: string) => {
    setCheckingOut(true)
    setCheckoutError(null)
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) {
      // Not signed in yet — sign up first, then come straight back here so
      // the same click-to-trial flow can pick up where it left off.
      setCheckoutUrl(appUrl(`/signup?next=${encodeURIComponent(marketingUrl('/pricing'))}`))
      return
    }
    const { data, error } = await supabase.functions.invoke('create-checkout-session', {
      body: { offer },
    })
    if (!error && data?.reason === 'past_due') {
      setCheckingOut(false)
      setPastDue({ url: typeof data.pay_url === 'string' ? data.pay_url : null })
      posthog.capture('checkout_blocked_past_due')
      return
    }
    if (error || !data?.url) {
      setCheckingOut(false)
      setCheckoutError('Could not start checkout — please try again in a moment.')
      return
    }
    posthog.capture('checkout_started', { billing_interval: 'monthly', offer })
    setCheckoutUrl(data.url)
  }

  return (
    <div className="pricing-content">
      <div className="pricing-header">
        <h1 className="pricing-title">Simple, transparent pricing</h1>
        <p className="pricing-sub">Pick the plan that fits how deep you want to go.</p>
      </div>

      <div className="pricing-grid">
        {plans.map(plan => {
          return (
          <div key={plan.name} className="pricing-plan-stack">
            <div className={`pricing-card pricing-card-glow ${plan.highlighted ? 'pricing-card-pro' : ''}`}>
              {plan.badge && <div className="pricing-badge">{plan.badge}</div>}

              <div className="pricing-plan-head">
                <div className="pricing-plan-icon">VT+</div>
                <div className="pricing-plan-name">{plan.name}</div>
              </div>

              <p className="pricing-desc">{plan.desc}</p>

              {plan.introPrice ? (
                <div className="pricing-price-block">
                  <div className="pricing-price-row">
                    <span className="pricing-just">Just</span>
                    <span className="pricing-day-price">${plan.introPrice}</span>
                  </div>
                  <div className="pricing-day-label">
                    for your first week
                  </div>
                  <div className="pricing-monthly-label">
                    Then ${plan.recurringPrice}/month, billed monthly
                  </div>
                  <div className="pricing-daily-equivalent">
                    About ${plan.dayPrice}/day · based on a 30-day month
                  </div>
                </div>
              ) : (
                // Old no-intro layout showed the per-day price as the headline.
                // <div className="pricing-price-block">
                //   <div className="pricing-price-row">
                //     <span className="pricing-day-price">${plan.dayPrice}</span>
                //   </div>
                //   <div className="pricing-day-label">per day, billed monthly</div>
                // </div>
                <div className="pricing-price-block">
                  <div className="pricing-price-row">
                    <span className="pricing-day-price">${plan.recurringPrice}</span>
                  </div>
                  <div className="pricing-day-label">per month, billed monthly</div>
                  <div className="pricing-daily-equivalent">
                    About ${plan.dayPrice}/day · based on a 30-day month
                  </div>
                </div>
              )}

              {plan.offer ? (
                <button
                  type="button"
                  className={`pricing-cta ${plan.highlighted ? 'pricing-cta-pro' : ''}`}
                  onClick={() => startCheckout(plan.offer!)}
                  disabled={checkingOut}
                >
                  {checkingOut ? 'Starting checkout…' : plan.cta}
                </button>
              ) : (
                <a href={plan.href} className={`pricing-cta ${plan.highlighted ? 'pricing-cta-pro' : ''}`}>
                  {plan.cta}
                </a>
              )}
              {plan.highlighted && checkoutError && (
                <p style={{ color: '#f87171', fontSize: '0.8rem', marginTop: '0.5rem' }}>{checkoutError}</p>
              )}
              {plan.highlighted && pastDue && (
                <p style={{ color: '#f87171', fontSize: '0.8rem', marginTop: '0.5rem' }}>
                  Your last payment didn't go through, so your subscription is on hold.{' '}
                  <a href={pastDue.url ?? appUrl('/settings')} style={{ color: 'inherit', textDecoration: 'underline' }}>
                    {pastDue.url ? 'Pay your open bill' : 'Update your card in Settings'}
                  </a>{' '}
                  to get your access back.
                </p>
              )}

              <div className="hero-rating pricing-rating">
                <span className="hero-rating-stars">
                  {Array.from({ length: 5 }).map((_, i) => <Star key={i} size={13} fill="currentColor" strokeWidth={0} />)}
                </span>
                <span className="hero-rating-score">4.9/5</span>
                <span className="hero-rating-divider">|</span>
                <span className="hero-rating-verified"><BadgeCheck size={14} /> verified by Proof</span>
              </div>

              <div className="pricing-trust-row">
                <span>✓ Instant access</span>
                <span>✓ Cancel anytime</span>
                <span>✓ Secure checkout</span>
              </div>
            </div>

            <div className="pricing-card pricing-features-card">
              <ul className="pricing-features">
                {plan.features.map(f => (
                  <li key={f.bold} className="pricing-feature">
                    <span className="pricing-check">✓</span>
                    <span><strong>{f.bold}</strong>{f.rest ? ` ${f.rest}` : ''}</span>
                  </li>
                ))}
              </ul>
            </div>

            {/* <div className="pricing-card-logos">
              {platformLogos.map(p => (
                <img key={p.name} src={p.src} alt={p.name} className="pricing-card-logo" />
              ))}
            </div> */}
          </div>
          )
        })}
      </div>

      {signedIn && <RedeemCode />}

      {/* <p className="pricing-fine">No contracts. Cancel anytime. Cancel during your first week to stop future billing; access ends immediately. Applicable tax is additional.</p> */}
      <p className="pricing-fine">No contracts. Cancel anytime to stop future billing. Applicable tax is additional.</p>
      {/* Recurring-charge authorization, kept off the plan card. Dispute
          evidence relies on it being on the page where checkout starts. */}
      {/* Old $1-first-week authorization:
      <p className="pricing-consent">
        By subscribing, you allow VisibleTrader to charge your card ${plans[0].introPrice} today for your first week, then
        ${plans[0].recurringPrice} per month plus applicable tax starting 7 days later, until you cancel, in accordance
        with our <a href={marketingUrl('/terms')}>Terms of Service</a>. You can cancel anytime in Settings.
      </p> */}
      <p className="pricing-consent">
        By subscribing, you allow VisibleTrader to charge your card ${plans[0].recurringPrice} plus applicable tax today
        and every month after, until you cancel, in accordance with
        our <a href={marketingUrl('/terms')}>Terms of Service</a>. You can cancel anytime in Settings.
      </p>
      <p className="pricing-consent">
        You can review important information about VisibleTrader in our{' '}
        <a href={marketingUrl('/terms')}>Terms of Service</a>,{' '}
        <a href={marketingUrl('/refund-policy')}>Refund Policy</a> and{' '}
        <a href={marketingUrl('/privacy')}>Privacy Policy</a>.
      </p>
    </div>
  )
}
