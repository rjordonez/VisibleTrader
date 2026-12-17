begin;
-- Keep the eligibility test identical for the worker and the reader.
create or replace view public.discover_traders with (security_invoker = true) as
select wallet, wallet_name, won, lost, net_profit
from public.leaderboard
where net_profit > 0 and won + lost >= 10 and won >= 0.60 * (won + lost);

-- Group partial executions before limiting the feed. Price is total spend
-- divided by total shares, not the mean of the individual fill prices.
create or replace view public.discover_feed with (security_invoker = true) as
select min(t.id) as id, t.wallet, t.condition_id, t.outcome, t.side,
  max(t.slug) as slug, max(t.title) as title, max(t.category) as category,
  coalesce(max(t.wallet_name), d.wallet_name) as wallet_name,
  bool_or(t.roster_tagged) as roster_tagged, max(t.ts) as ts,
  sum(t.usd) as usd,
  case when bool_and(t.price > 0) then sum(t.usd) / nullif(sum(t.usd/nullif(t.price,0)),0)
       else max(t.price) end as price,
  d.won, d.lost, d.net_profit
from public.ticker t join public.discover_traders d using (wallet)
group by t.wallet, t.condition_id, t.outcome, t.side,
  nullif(t.tx_hash,''), case when nullif(t.tx_hash,'') is null then t.id end,
  d.wallet_name, d.won, d.lost, d.net_profit;

revoke all on public.discover_feed, public.discover_traders from public, anon, authenticated;
grant select on public.discover_feed, public.discover_traders to authenticated;

-- The only broadcast is an empty refresh hint. Trade reads still use ticker RLS.
create policy "Subscribers receive Discover refreshes" on realtime.messages
for select to authenticated using (
  (select realtime.topic()) = 'discover-feed' and extension = 'broadcast'
  and exists (select 1 from public.subscriptions s
              where s.user_id = (select auth.uid()) and s.status in ('trialing','active'))
);
commit;
