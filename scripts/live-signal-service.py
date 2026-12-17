#!/usr/bin/env python3
"""Live signal-detection backend: watches real-time Polymarket trades via
WebSocket, resolves each trade's on-chain sender wallet, and surfaces
capital-weighted-conviction opportunities from a tracked roster of top
traders into a Supabase Postgres DB for a future UI to read. Schema lives in
supabase/migrations/*.sql, applied via Supabase's GitHub integration — this
file only connects and writes, it never creates or alters tables.

Long-running process — run with `python3 scripts/live-signal-service.py` and
leave it going. Requires DATABASE_URL in the environment (Supabase Settings
> Database > Connection string). Uses the raw-socket WebSocket client
pattern validated live earlier this session; the only non-stdlib dependency
is psycopg for the Postgres connection.
"""
import signal
import argparse, bisect, json, os, random, socket, ssl, struct, base64, threading, time, urllib.error, urllib.parse, urllib.request
from collections import defaultdict
from functools import lru_cache
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import psycopg
from psycopg.rows import dict_row
from psycopg_pool import ConnectionPool
from _env import load_env
from live_work import TradeWorkers, SingleFlightJobs, PendingPrices, MarketLocks, LaneFullError, PollingJob
import insider_scan
import expert_scan

WS_HOST = 'ws-subscriptions-clob.polymarket.com'
WS_PATH = '/ws/market'
RPC_PROVIDERS = [
    'https://polygon-bor-rpc.publicnode.com',
    'https://1rpc.io/matic',
    'https://polygon.drpc.org',
]
# Polymarket's collateral token — USDC.e (bridged USDC), not native USDC —
# verified against Polymarket's own bridge docs, not assumed.
USDC_CONTRACT = '0x2791bca1f2de4661ed88a30c99a7a9449aa84174'
BALANCE_OF_SELECTOR = '0x70a08231'  # balanceOf(address)
BALANCE_REFRESH_SECONDS = 15 * 60
# AGGREGATE_REFRESH_SECONDS / LEADERBOARD_REFRESH_SECONDS / WALLET_CATEGORY_REFRESH_SECONDS
# were 90/120/180 back when each run was a full-table recompute — the interval was
# doing double duty as a cost throttle. Now that refresh_opportunity_aggregates,
# refresh_leaderboard, and refresh_wallet_category_breakdown are all incremental
# (bounded by what actually changed, not table size — an empty/near-empty run costs
# ~25 in EXPLAIN, effectively free), the interval only needs to reflect how fresh the
# UI should feel, not how expensive the query is. Shrunk accordingly for a more
# realtime feel; watch reconcile_caches()'s drift logging after deploying — a shorter
# interval means more opportunities for a race between concurrent updates, which is
# exactly what that safety net exists to catch.
AGGREGATE_REFRESH_SECONDS = 15  # opportunities_live's best_win_rate/best_bet_ratio join — see refresh_opportunity_aggregates()
LEADERBOARD_REFRESH_SECONDS = 15  # leaderboard_cache — see refresh_leaderboard()
WALLET_CATEGORY_REFRESH_SECONDS = 30  # wallet_category_breakdown_cache — see refresh_wallet_category_breakdown()
WALLET_PNL_REFRESH_SECONDS = 30  # wallet_pnl_hourly — see refresh_wallet_pnl()
TRADER_SCORES_REFRESH_SECONDS = 60  # trader_scores (Leaderboard experts/insiders) — see refresh_trader_scores()
TRADER_OPEN_REFRESH_SECONDS = 10 * 60  # trader_scores.open_positions — see refresh_trader_open_positions()
INSIDER_HITS_REFRESH_SECONDS = 30 * 60  # insider_hits — see discover_insider_hits()
INSIDER_ALERTS_REFRESH_SECONDS = 10 * 60  # insider_alerts — see scan_insider_alerts()
EXPERT_REFRESH_SECONDS = 6 * 60 * 60  # expert_traders — see discover_experts()
# refresh_profit_bot() is incremental (dirty-pair batch). Its per-pass cost was
# dominated by ~460MB of cold random reads on opportunity_wallets because the
# supporting partial indexes were keyed on `wallet` and unusable for the
# (condition_id, outcome) dirty-pair lookup; the (condition_id, outcome)-keyed
# pbot_resolved_co_idx / pbot_open_idx (2026-11-18) fixed that. The interval
# could safely come down now, but the batch-limit bump (see refresh_profit_bot)
# is what drains the backlog; interval left at 120s.
PROFIT_BOT_REFRESH_SECONDS = 120  # profit_bot_*_cache — see refresh_profit_bot()
RECONCILE_INTERVAL_SECONDS = 60 * 60  # correction pass for the incremental leaderboard/aggregate refreshes — see reconcile_caches()
WARM_SEARCH_SECONDS = 4 * 60  # keeps the wallet-search Edge Function's isolate warm — see ping_wallet_search()
BROADCAST_INTERVAL_SECONDS = 5  # batches opportunities/ticker changes into one Realtime broadcast per window —
# see flush_dirty_broadcast(). Replaces per-row postgres_changes delivery on these two tables, which was blowing
# through the Realtime message quota (~1,400 tracked markets ticking individually) despite barely any real users.
ROSTER_SIZE = 500
TIERS = [1000, 5000, 20000, 50000, 100000]
SOLO_TIER = 0  # sentinel: first tracked-trader entry into a market, fires immediately (keeps the feed active between rarer multi-wallet tier crossings)
CONVICTION_WINDOW_SECONDS = 48 * 3600
MARKET_REFRESH_SECONDS = 15 * 60
HEARTBEAT_SECONDS = 30
TICKER_MIN_USD = 100  # any trade this size or bigger, from ANY wallet, shows on the ticker instantly (no RPC wait).
# Measured live: $500 only nets ~1 qualifying trade/5s even in the busiest markets (4% of trades sampled),
# too slow for a <=5s feed once diluted across all ~4,200 active markets. $100 measured ~15% of trades,
# roughly 1/1.3s in busy markets — real margin under the 5s target.
TICKER_RETENTION_SECONDS = 2 * 3600  # ticker is high-volume by design — prune old rows so the table stays bounded
SCALP_WINDOW_SECONDS = 30 * 60  # a roster wallet's buy->sell round trip inside this window reads as a fast scalp, not a considered directional hold
UA = {'User-Agent': 'Mozilla/5.0'}
KNOWN_CATEGORY_SLUGS = {
    'politics', 'sports', 'esports', 'crypto', 'culture',
    'mentions', 'weather', 'economics', 'tech', 'finance',
}  # Polymarket's own top-level taxonomy (same list the leaderboard scraper uses)

load_env()
if 'vohtqodprqpobvvcdypy' in os.environ.get('DATABASE_URL', ''):
    print('⚠️  DATABASE_URL points at PRODUCTION — if this is running on your own machine (not the VM), that is almost certainly wrong. Ctrl+C now if so.')

state_lock = threading.Lock()  # guards in-memory state only (stats/conviction/tiers_hit/
# resolved_markets/roster_set) — DB writes go through Database's connection pool, which
# lets Postgres's own MVCC handle write concurrency instead of serializing through Python.
stats = {'trades_seen': 0, 'roster_matches': 0, 'rpc_failures': 0, 'ticker_trades': 0,
         'watched_tokens': None,  # size of the market list in use; None until startup loads it
         # Diagnostic-only counters (2026-08-26) — trades_seen only counts
         # last_trade_price, so a connection silently getting price_change
         # but not last_trade_price looked identical to "no messages at
         # all" from the heartbeat alone. These make that distinction
         # visible without needing an external probe script.
         'price_change_seen': 0, 'book_seen': 0, 'other_events_seen': 0,
         # Realtime-quota diagnostic (2026-09) — old_message_estimate counts
         # what postgres_changes would have sent under the pre-broadcast
         # design (one message per dirty-mark per old subscriber: 3 for
         # opportunities, HomePage+Terminal+SignalsDemo; 1 for ticker,
         # which only ever had one subscriber). broadcast_sends counts what
         # actually goes out now. The ratio between them, measured against
         # this same run's real traffic, is the real reduction — no need
         # to wait on production quota numbers to see it.
         'old_message_estimate': 0, 'broadcast_sends': 0,
         'onchain_fills_received': 0, 'trade_side_failures': 0,
         # Timing diagnostics (2026-08-26) — added to find where a
         # process_trade call actually spends its time under real on-chain
         # volume, instead of guessing at pool/worker sizes again. All in
         # milliseconds; heartbeat reports count + average.
         'profile_fetch_count': 0, 'profile_fetch_ms': 0.0, 'profile_fetch_cache_hits': 0,
         'process_trade_count': 0, 'process_trade_ms': 0.0, 'process_trade_submitted': 0}

# Updated once per inner listen-loop tick (see main()) as proof the event loop is
# still alive. watchdog() below is a last-resort safety net independent of any
# specific bug — if something we haven't anticipated blocks forever anywhere in
# the connect/listen path, this notices and force-exits so systemd (Restart=always,
# see live-signal-service.service) brings us back up clean, instead of the process
# sitting "active" but silently dead until someone happens to check.
last_activity = {'ts': time.time()}


def watchdog(threshold_seconds=180, stop_event=None):
    while True:
        if stop_event is not None:
            if stop_event.wait(30):
                return
        else:
            time.sleep(30)
        stale_for = time.time() - last_activity['ts']
        if stale_for > threshold_seconds:
            print(f'[watchdog] no activity in {stale_for:.0f}s (> {threshold_seconds}s) — exiting so systemd restarts us.')
            os._exit(1)
conviction = defaultdict(list)  # (conditionId, outcome) -> [(ts, wallet, usd, price), ...]
tiers_hit = defaultdict(set)    # (conditionId, outcome) -> {tiers already recorded}
resolved_markets = set()        # (conditionId, outcome) already resolved — mark-to-market writes
                                 # must never touch these again, or a late/delayed WS tick from
                                 # right before the market closed can silently overwrite the
                                 # snapped-to-final price with a stale mid-market quote.
event_categories = {}           # eventId -> category slug, cached (an /events/{id} call per market is too expensive to do for the whole active-token universe up front)
# wallet -> name-or-None, cached (2026-08-26) — fetch_live_profile_name had
# no caching at all, unlike event_categories above. Under the on-chain
# pipeline's real volume, the same hyperactive wallet (e.g. a scalper firing
# 8+ trades in a few seconds) was triggering a fresh, uncached network call
# on every single one — confirmed live as a major contributor to the
# processing backlog. None is cached too (a wallet with no profile stays
# "no profile" — Polymarket profiles don't appear mid-session), so a wallet
# that's genuinely nameless only ever costs one real request, not one per trade.
live_profile_cache = {}


# ---------------- HTTP helpers ----------------

def get_json(url, retries=3):
    req = urllib.request.Request(url, headers=UA)
    for attempt in range(retries):
        try:
            with urllib.request.urlopen(req, timeout=15) as r:
                return json.load(r)
        except Exception:
            if attempt == retries - 1:
                return None
            time.sleep(0.5)


def resolve_tx_sender(tx_hash, retries=3, retry_delay=1.5):
    """A trade just delivered over the WebSocket may not be queryable on any
    RPC node yet (propagation/indexing lag is real, even if usually brief) —
    so 'not found on this provider' must fall through to the next provider,
    and 'not found on ALL providers' gets a short retry before giving up."""
    body = json.dumps({'jsonrpc': '2.0', 'id': 1, 'method': 'eth_getTransactionByHash', 'params': [tx_hash]}).encode()
    for attempt in range(retries):
        for rpc in RPC_PROVIDERS:
            try:
                req = urllib.request.Request(rpc, data=body, headers={'Content-Type': 'application/json', **UA})
                with urllib.request.urlopen(req, timeout=8) as r:
                    res = json.load(r)
                result = res.get('result')
                if result and result.get('from'):
                    return result['from'].lower()
                if os.environ.get('LSS_DEBUG'):
                    print(f'  [debug] {rpc} attempt {attempt}: no result for {tx_hash} -> {res}')
            except Exception as e:
                if os.environ.get('LSS_DEBUG'):
                    print(f'  [debug] {rpc} attempt {attempt}: EXCEPTION {type(e).__name__}: {e}')
                continue
        if attempt < retries - 1:
            time.sleep(retry_delay)
    with state_lock:
        stats['rpc_failures'] += 1
    return None


# OrderFilled(bytes32 orderHash, address maker, address taker, uint8 side, uint256 tokenId,
# uint256 makerAmountFilled, uint256 takerAmountFilled, uint256 fee, bytes32 builder, bytes32 metadata)
# — verified live against PolygonScan's decoded ABI for Polymarket's Neg Risk CTF Exchange V2
# (0xe2222d279d744050d28e00520010520000310f59) and cross-checked by decoding a real receipt.
ORDER_FILLED_TOPIC = '0xd543adfd945773f1a62f74f0ee55a5e3b9b1a28262980ba90b1a89f2ea84d8ee'


def _decode_order_filled(log):
    maker = '0x' + log['topics'][2][-40:]
    taker = '0x' + log['topics'][3][-40:]
    data = log['data'][2:]
    words = [data[i:i + 64] for i in range(0, len(data), 64)]
    side = int(words[0], 16)  # 0 = maker's order was a BUY, 1 = maker's order was a SELL
    token_id = int(words[1], 16)
    return {'maker': maker.lower(), 'taker': taker.lower(), 'side': side, 'token_id': token_id}


def resolve_trade_wallet(tx_hash, tid, retries=3, retry_delay=1.5):
    """Resolve the wallet that actually bought, by reading OrderFilled logs in the
    tx receipt and matching on tokenId — NOT by trusting tx.from. Confirmed live: for
    batched/relayed settlement transactions (common on Polymarket), tx.from is the
    relayer/operator that submitted the tx, not any real trader — resolve_tx_sender
    alone silently mis-attributes those trades. Falls back to tx.from when the receipt
    has no matching OrderFilled log (e.g. a genuinely simple direct-EOA transaction, or
    an older exchange contract with a different event shape we haven't mapped)."""
    try:
        target_token = int(tid)
    except (TypeError, ValueError):
        target_token = None

    body = json.dumps({'jsonrpc': '2.0', 'id': 1, 'method': 'eth_getTransactionReceipt', 'params': [tx_hash]}).encode()
    got_receipt = False
    for attempt in range(retries):
        for rpc in RPC_PROVIDERS:
            try:
                req = urllib.request.Request(rpc, data=body, headers={'Content-Type': 'application/json', **UA})
                with urllib.request.urlopen(req, timeout=8) as r:
                    res = json.load(r)
                result = res.get('result')
                if result is None:
                    if os.environ.get('LSS_DEBUG'):
                        print(f'  [debug] {rpc} attempt {attempt}: no receipt yet for {tx_hash}')
                    continue
                got_receipt = True
                matches = []
                for lg in result.get('logs', []):
                    topics = lg.get('topics') or []
                    if len(topics) == 4 and topics[0] == ORDER_FILLED_TOPIC:
                        try:
                            matches.append(_decode_order_filled(lg))
                        except Exception:
                            continue
                if target_token is not None:
                    token_matches = [m for m in matches if m['token_id'] == target_token]
                    if token_matches:
                        matches = token_matches
                if matches:
                    m = matches[0]
                    return m['maker'] if m['side'] == 0 else m['taker']
                break  # real receipt, just no matching OrderFilled log -> fall back to tx.from
            except Exception as e:
                if os.environ.get('LSS_DEBUG'):
                    print(f'  [debug] {rpc} attempt {attempt}: EXCEPTION {type(e).__name__}: {e}')
                continue
        if got_receipt:
            break
        if attempt < retries - 1:
            time.sleep(retry_delay)

    return resolve_tx_sender(tx_hash, retries=retries, retry_delay=retry_delay)


def fetch_live_profile_name(wallet):
    """Real, documented Polymarket endpoint (gamma-api.polymarket.com/public-profile)
    — a direct profile lookup, not dependent on trade-activity indexing, so it
    works immediately for any wallet with a profile set up regardless of how
    recently they traded. A 404 ('profile not found') is the EXPECTED, common
    outcome (most wallets have no profile) — treated as a clean miss, not
    retried like a transient failure would be, so this doesn't waste 3x
    requests on the common case."""
    req = urllib.request.Request(f'https://gamma-api.polymarket.com/public-profile?address={wallet}', headers=UA)
    try:
        with urllib.request.urlopen(req, timeout=8) as r:
            data = json.load(r)
        return data.get('name') or data.get('pseudonym')
    except urllib.error.HTTPError:
        return None  # 404 = no profile, expected and common — not an error to retry
    except Exception:
        return None  # any other failure — skip silently, this is a nice-to-have enrichment


def fetch_event_category(event_id):
    """Market category isn't on the /markets/keyset object — it only lives on the
    parent event (gamma-api.polymarket.com/events/{id} -> tags[]). Fetching that for
    every active token up front (~20-30K) isn't viable, so this is called lazily —
    only for markets that actually produce a ticker/opportunity row — and cached by
    event_id so a repeat market is free. Returns a known category slug or 'other'."""
    if not event_id:
        return 'other'
    if event_id in event_categories:
        return event_categories[event_id]
    category = 'other'
    try:
        req = urllib.request.Request(f'https://gamma-api.polymarket.com/events/{event_id}', headers=UA)
        with urllib.request.urlopen(req, timeout=8) as r:
            data = json.load(r)
        for tag in data.get('tags') or []:
            slug = (tag.get('slug') or '').lower()
            if slug in KNOWN_CATEGORY_SLUGS:
                category = slug
                break
    except Exception:
        pass  # leave it as 'other' — a nice-to-have enrichment, not worth retrying
    event_categories[event_id] = category
    return category


# ---------------- roster ----------------

def load_all_users(db):
    """Wallet roster data — pulled from wallet_directory (Supabase) instead
    of the local polymarket_users.json file. That file is ~240MB raw, which
    parses into well over 1GB of Python objects once loaded — too much for
    a 1GB-RAM box, and the actual cause of a VM going unresponsive under
    memory pressure. wallet_directory already holds the same data (synced by
    scripts/sync_wallet_directory.py) and is a normal bounded query instead."""
    rows = db.fetchall('SELECT wallet, username, best_pnl, recent_pnl, recent_rank_seen FROM wallet_directory')
    return [{
        'wallet': w, 'username': u,
        'best_pnl': float(p) if p is not None else None,
        'recent_pnl': float(rp) if rp is not None else None,
        'recent_rank_seen': bool(seen),
    } for w, u, p, rp, seen in rows]


def build_roster(all_users, whale_size=ROSTER_SIZE, active_size=0):
    """Two buckets, unioned: a slice of all-time-best wallets (whales — most
    are dormant, but the rare one that wakes up and trades big is worth
    tracking), and a slice of wallets that are actually trading right now
    (recent_rank_seen — appeared in Polymarket's own DAY/WEEK leaderboard),
    ranked by their recent PnL. Without the active bucket, the roster was
    almost entirely one-hit-wonder whales who stopped trading years ago."""
    whales = sorted(all_users, key=lambda u: -(u['best_pnl'] if u['best_pnl'] is not None else -1e18))[:whale_size]
    active_pool = [u for u in all_users if u['recent_rank_seen']]
    active = sorted(active_pool, key=lambda u: -(u['recent_pnl'] if u['recent_pnl'] is not None else -1e18))[:active_size]
    return {u['wallet'].lower() for u in whales} | {u['wallet'].lower() for u in active}


def cached_roster_selector(all_users):
    # all_users is the immutable startup snapshot. A fresh snapshot gets a
    # fresh selector; changing bucket sizes still computes the right roster.
    @lru_cache(maxsize=8)
    def select(whale_size, active_size):
        return frozenset(build_roster(all_users, whale_size, active_size))
    return select


def load_config(db):
    """app_settings table — written by the Settings page (direct Supabase
    write from the browser now, not through a local proxy), read here on a
    short timer. Any failure just falls back to the hardcoded defaults, so
    this is safe even if the row is missing or the UI has never been used."""
    defaults = {
        'whale_roster_size': ROSTER_SIZE,
        'active_roster_size': 0,
        'tiers': list(TIERS),
        'ticker_min_usd': TICKER_MIN_USD,
        'scalp_window_minutes': SCALP_WINDOW_SECONDS // 60,
        'tracked_wallets': set(),
    }
    try:
        row = db.fetchone(
            'SELECT whale_roster_size, active_roster_size, tiers, ticker_min_usd, scalp_window_minutes FROM app_settings WHERE id = 1'
        )
        if row:
            whale_roster_size, active_roster_size, tiers, ticker_min_usd, scalp_window_minutes = row
            defaults['whale_roster_size'] = whale_roster_size
            defaults['active_roster_size'] = active_roster_size
            defaults['tiers'] = list(tiers)
            defaults['ticker_min_usd'] = ticker_min_usd
            defaults['scalp_window_minutes'] = scalp_window_minutes
    except Exception:
        pass
    try:
        # Manually-tracked wallets (added via the Lookup page) — expire after
        # 30 days of inactivity by just dropping out of this query, not by
        # deleting the row, so a wallet that trades again later resumes being
        # tracked automatically without needing to be re-added.
        rows = db.fetchall('''SELECT wallet FROM tracked_wallets
            WHERE COALESCE(last_active_at, added_at) > now() - interval '30 days' ''')
        defaults['tracked_wallets'] = {r[0].lower() for r in rows}
    except Exception:
        pass
    return defaults


# ---------------- bot-rate wallets ----------------
# A wallet trading on one side of thousands of fills an hour is a bot, not a
# trader worth following, and as a roster member every one of its fills is a
# serialized DB transaction. vtcchampion52 (~7k fills/h, one long-shot UCL
# market) alone built a 16h backlog on 2026-11-04. Wallets over the rate are
# dropped from the automatic roster buckets for BOT_EXCLUSION_SECONDS.
BOT_FILLS_PER_HOUR = 1000
BOT_SCAN_SECONDS = 10 * 60
BOT_EXCLUSION_SECONDS = 24 * 3600
_bot_wallets = {}  # wallet -> unix time last seen over the rate


def excluded_bot_wallets(now=None):
    now = now or time.time()
    with state_lock:
        return {w for w, seen in _bot_wallets.items() if now - seen < BOT_EXCLUSION_SECONDS}


def refresh_bot_wallets(db):
    rows = db.fetchall('''SELECT wallet, count(*) FROM (
            SELECT maker AS wallet FROM onchain_fills WHERE received_at > now() - interval '1 hour'
            UNION ALL
            SELECT taker FROM onchain_fills WHERE received_at > now() - interval '1 hour') w
        GROUP BY wallet HAVING count(*) > %s''', (BOT_FILLS_PER_HOUR,))
    now = time.time()
    exchanges = set(ONCHAIN_EXCHANGES)
    with state_lock:
        before = {w for w, seen in _bot_wallets.items() if now - seen < BOT_EXCLUSION_SECONDS}
        for wallet, _ in rows:
            if wallet and wallet.lower() not in exchanges:
                _bot_wallets[wallet.lower()] = now
        for wallet in [w for w, seen in _bot_wallets.items() if now - seen >= BOT_EXCLUSION_SECONDS]:
            del _bot_wallets[wallet]
        after = set(_bot_wallets)
    if after != before:
        print(f'[bots] {len(after)} wallets over {BOT_FILLS_PER_HOUR} fills/h excluded from the roster '
              f'(+{len(after - before)} -{len(before - after)})', flush=True)


def apply_config(cfg, roster_set, all_users, roster_selector=None):
    """Reassigning these module globals is enough — every read site
    (process_trade, record_exit, etc.) looks the name up fresh each call
    rather than holding a stale local copy, so this takes effect on the
    very next trade with no restart.
    roster_set is mutated in place (clear+update) rather than reassigned, since
    main() and every in-flight executor.submit closure already hold a reference
    to that exact set object. The clear+update pair runs under state_lock —
    process_trade's roster membership check takes the same lock, so a trade
    can never observe the roster mid-swap (momentarily empty between clear()
    and update() landing) and get silently dropped."""
    global TIERS, TICKER_MIN_USD, SCALP_WINDOW_SECONDS
    TIERS = sorted(float(t) if not float(t).is_integer() else int(t) for t in cfg['tiers'])
    TICKER_MIN_USD = cfg['ticker_min_usd']
    SCALP_WINDOW_SECONDS = cfg['scalp_window_minutes'] * 60
    base_roster = (roster_selector(cfg['whale_roster_size'], cfg['active_roster_size'])
                   if roster_selector is not None else
                   build_roster(all_users, cfg['whale_roster_size'], cfg['active_roster_size']))
    # Bot-rate wallets leave the automatic buckets; a wallet someone tracked
    # by hand on the Lookup page always stays.
    new_roster = (base_roster - excluded_bot_wallets()) | cfg.get('tracked_wallets', set())
    if new_roster != roster_set:
        with state_lock:
            roster_set.clear()
            roster_set.update(new_roster)


def build_wallet_names(all_users):
    """Free local lookup for display names — reuses the leaderboard scrape
    already on disk instead of hitting Polymarket's API again. Covers all
    286k scraped wallets, not just the 500-wallet roster, so ticker trades
    from non-roster wallets can still get a name when they happen to be
    someone who's ranked on any leaderboard before."""
    return {u['wallet'].lower(): u.get('username') for u in all_users if u.get('username')}


# ---------------- market/token universe ----------------

MARKET_FETCH_MAX_OFFSET = 2000  # verified live: offset paginates correctly through here (each
# page genuinely new markets), then 422s at offset=2100 ("offset too large") — a real, documented
# ceiling on this endpoint, not a number we're choosing to save time.

def fetch_active_tokens():
    """Returns (token_list, token_info) where token_info[token_id] =
    {conditionId, outcome, slug, title}.

    Uses /markets?offset=..., NOT /markets/keyset — moved to keyset previously
    to get past this endpoint's ~2,000-market ceiling, but verified live
    (2026-08-01) that /markets/keyset's cursor is currently broken: every
    page after the first returns the identical 100 markets regardless of
    sort order, so in practice it was only ever covering ~100 of the
    intended ~15,000 markets. /markets?offset=... still paginates correctly
    (spot-checked every page up to the wall — genuinely new markets each
    time) and reliably covers ~2,089 unique markets before the known 422 at
    offset~2100, which is what caps MARKET_FETCH_MAX_OFFSET. If Polymarket
    fixes the keyset cursor later, that's worth revisiting for the fuller
    ~20k+ coverage — for now this covers ~20x what keyset was actually
    delivering."""
    tokens, token_info = [], {}
    offset = 0
    while offset <= MARKET_FETCH_MAX_OFFSET:
        url = (f'https://gamma-api.polymarket.com/markets?limit=100&offset={offset}'
               '&active=true&closed=false&order=volume24hr&ascending=false')
        data = get_json(url)
        markets = data if isinstance(data, list) else (data.get('markets', []) if data else [])
        if not markets:
            if data is None:
                print(f'  (market fetch offset {offset} failed after retries, stopping there)')
            break
        for m in markets:
            ids = m.get('clobTokenIds')
            outcomes = m.get('outcomes')
            if isinstance(ids, str):
                ids = json.loads(ids)
            if isinstance(outcomes, str):
                outcomes = json.loads(outcomes)
            if not ids or not outcomes or len(ids) != len(outcomes):
                continue
            events = m.get('events')
            event_id = events[0].get('id') if events else None
            # Polymarket's public /event/{slug} page uses the parent event's
            # slug, not a market's own `slug` — for grouped/templated markets
            # (recurring date families) those differ and the market's own
            # slug 404s. Falls back to the market's own slug for the rare
            # case a market has no parent event.
            event_slug = events[0].get('slug') if events else None
            for tid, outcome in zip(ids, outcomes):
                tokens.append(tid)
                token_info[tid] = {
                    'conditionId': m.get('conditionId'), 'outcome': outcome,
                    'slug': m.get('slug'), 'title': m.get('question') or m.get('slug'),
                    'eventId': event_id, 'eventSlug': event_slug or m.get('slug'),
                }
        offset += 100
        if offset % 1000 == 0:
            print(f'  ...fetched offset {offset}, {len(tokens)} tokens so far')
    return tokens, token_info


MARKET_LOAD_MAX_WAIT_SECONDS = 60
MARKET_REFRESH_MIN_FRACTION = 0.5


def load_markets_until_ready(fetch=None, sleep=time.sleep):
    """Startup must never listen with an empty market list: every fill would
    count as an unknown market and be marked processed with no ticker row,
    until the next refresh 15 minutes later (2026-11-05, 5:01-5:16 PM ET,
    after one failed Gamma request at boot). Retry with backoff instead."""
    fetch = fetch or fetch_active_tokens
    wait = 2
    while True:
        tokens, token_info = fetch()
        if tokens:
            return tokens, token_info
        print(f'  0 tokens loaded, retrying market fetch in {wait}s', flush=True)
        sleep(wait)
        wait = min(wait * 2, MARKET_LOAD_MAX_WAIT_SECONDS)


def accept_market_refresh(current, new):
    """A refresh whose paging failed partway returns a short list. Keep the
    current list rather than drop most markets until the next refresh."""
    return new > 0 and new >= current * MARKET_REFRESH_MIN_FRACTION


WATCHED_MARKETS_DUMP_PATH = '/tmp/watched_markets.json'


def dump_watched_markets(token_info):
    """Diagnostic-only (2026-08-26) — writes the exact set of condition_ids
    this process is currently subscribed to, so an external check can
    compare against real Polymarket trade history without independently
    re-deriving the "top by volume" list itself, which turned out to shift
    meaningfully between successive calls and produced contradictory
    overlap results when compared that way."""
    try:
        condition_ids = sorted({info['conditionId'] for info in token_info.values() if info.get('conditionId')})
        with open(WATCHED_MARKETS_DUMP_PATH, 'w') as f:
            json.dump({'dumped_at': time.time(), 'condition_ids': condition_ids}, f)
    except Exception as e:
        print(f'  (dump_watched_markets failed, non-fatal: {e})')


# ---------------- raw-socket WebSocket client ----------------

def ws_connect():
    key = base64.b64encode(os.urandom(16)).decode()
    req = (f'GET {WS_PATH} HTTP/1.1\r\nHost: {WS_HOST}\r\nUpgrade: websocket\r\n'
           f'Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n')
    ctx = ssl.create_default_context()
    sock = socket.create_connection((WS_HOST, 443), timeout=15)
    ssock = ctx.wrap_socket(sock, server_hostname=WS_HOST)
    # Bound the handshake read explicitly, before the byte-at-a-time loop below —
    # previously this was only set after the loop, so a peer that accepted the
    # connection and TLS handshake but then stalled mid-response (no more data,
    # no close) left recv(1) blocking with no timeout at all. That's what caused
    # a real 6-hour production hang: the process stayed "active" per systemd but
    # never logged another line. The deadline check is defense-in-depth against
    # a slow trickle of single bytes that individually never time out.
    ssock.settimeout(15)
    ssock.send(req.encode())
    resp = b''
    deadline = time.time() + 15
    while b'\r\n\r\n' not in resp:
        if time.time() > deadline:
            raise ConnectionError('handshake response timed out')
        resp += ssock.recv(1)
    if b'101' not in resp.split(b'\r\n')[0]:
        raise ConnectionError(f'handshake failed: {resp[:200]}')
    ssock.settimeout(1.0)
    return ssock


def send_frame(ssock, payload: bytes, opcode=0x1):
    mask = os.urandom(4)
    masked = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
    length = len(payload)
    header = bytes([0x80 | opcode])
    if length < 126:
        header += bytes([0x80 | length])
    elif length < 65536:
        header += bytes([0x80 | 126]) + struct.pack('>H', length)
    else:
        header += bytes([0x80 | 127]) + struct.pack('>Q', length)
    ssock.send(header + mask + masked)


def recv_frames(ssock, buf):
    try:
        chunk = ssock.recv(65536)
        if chunk:
            buf.extend(chunk)
        elif chunk == b'':
            raise ConnectionError('socket closed by server')
    except socket.timeout:
        pass
    frames = []
    while len(buf) >= 2:
        b0, b1 = buf[0], buf[1]
        opcode = b0 & 0x0F
        length = b1 & 0x7F
        offset = 2
        if length == 126:
            if len(buf) < 4:
                break
            length = struct.unpack('>H', buf[2:4])[0]
            offset = 4
        elif length == 127:
            if len(buf) < 10:
                break
            length = struct.unpack('>Q', buf[2:10])[0]
            offset = 10
        if len(buf) < offset + length:
            break
        payload = bytes(buf[offset:offset + length])
        del buf[:offset + length]
        frames.append((opcode, payload))
    return frames


# ---------------- persistence ----------------

class Database:
    """Wraps a real connection pool (psycopg_pool.ConnectionPool), not a
    single shared connection. Schema lives in supabase/migrations/*.sql —
    this never creates or alters tables, it only connects and runs
    statements. Every write used to serialize through one connection
    guarded by one Python lock — confirmed live that this was the actual
    throughput ceiling under real trade volume (a fast, non-RPC write
    could stall for minutes behind an unrelated slow one, and no amount of
    ThreadPoolExecutor worker-count tuning fixed it, since more workers
    just meant more threads queued on the same lock). A real pool lets
    Postgres handle concurrent writes at the database level, the way it's
    designed to.

    fetchall()/fetchone()/execute() each check out a connection, run one
    statement, and return before the connection goes back to the pool —
    results are fully materialized inside that scope, never a live cursor
    handed back to the caller (a cursor from a connection that's already
    back in the pool, possibly claimed by another thread, would be a real
    bug under pooling even though it was safe under the old single-shared-
    connection model). run_transaction() checks out one connection for the
    whole callback, same as before, for statements that must commit
    together or not at all.

    Commit/rollback are explicit here rather than relying on
    pool.connection()'s own auto-commit-on-clean-exit behavior (confirmed
    via source that it does this, and also auto-replaces a broken
    connection on return) — belt and suspenders, matches this file's
    existing explicit style, and removes any doubt."""

    def __init__(self, database_url, pool_size=8, statement_timeout_ms=None):
        # statement_timeout_ms: a hard per-statement cap applied via
        # `SET LOCAL statement_timeout` inside each transaction this pool
        # runs (see _apply_timeout). Added 2026-10-17 as a systemic backstop
        # after an incident where unbounded maintenance full-scans held
        # backends for 60-90s+ each and, stacking up, exhausted the
        # database's 90-connection ceiling -- taking the whole site down, not
        # just the slow job. Capping per-statement time means a pathological
        # maintenance query aborts (QueryCanceled) and retries/skips next
        # cycle instead of starving every other connection (trade pipeline
        # and frontend alike).
        #
        # Deliberately NOT done via the libpq startup `options` parameter
        # (`-c statement_timeout=...`): confirmed live against the Supabase
        # pooler (Supavisor) that it silently drops the startup options
        # packet -- `show statement_timeout` still returned the role default
        # and a pg_sleep over the cap was NOT aborted. SET LOCAL inside the
        # transaction is a plain SQL command the pooler forwards normally, so
        # it actually takes effect, and it auto-resets at commit/rollback so
        # it never leaks onto a pooled backend's next checkout.
        self._statement_timeout_ms = statement_timeout_ms
        self.pool = ConnectionPool(
            database_url, min_size=pool_size, max_size=pool_size,
            # prepare_threshold=None disables psycopg3's server-side
            # prepared-statement autocaching. Required behind Supavisor/
            # PgBouncer transaction pooling, where a logical transaction
            # can land on a different physical backend each time — a
            # statement id cached against one backend is invalid on
            # another, surfacing as InvalidSqlStatementName/
            # DuplicatePreparedStatement errors.
            kwargs={'autocommit': False, 'prepare_threshold': None}, open=False,
        )
        # open=False + explicit open(wait=True) — verified via source that
        # open=False alone leaves the pool unusable (raises PoolClosed)
        # until opened; wait=True blocks here until pool_size connections
        # are actually ready, matching the old code's eager psycopg.connect()
        # fail-fast-at-startup behavior instead of failing lazily on first use.
        self.pool.open(wait=True, timeout=30)

    def _apply_timeout(self, conn):
        # SET LOCAL is transaction-scoped: it applies to the rest of this
        # transaction and reverts automatically on commit/rollback, so it's
        # safe on a pooled connection that will be handed to someone else
        # next. No-op when this pool has no cap configured.
        if self._statement_timeout_ms is not None:
            conn.execute(f"SET LOCAL statement_timeout = {int(self._statement_timeout_ms)}")

    def fetchall(self, sql, params=None):
        with self.pool.connection() as conn:
            self._apply_timeout(conn)
            cur = conn.execute(sql, params)
            rows = cur.fetchall()
            conn.commit()
            return rows

    def fetchone(self, sql, params=None):
        with self.pool.connection() as conn:
            self._apply_timeout(conn)
            cur = conn.execute(sql, params)
            row = cur.fetchone()
            conn.commit()
            return row

    def execute(self, sql, params=None):
        with self.pool.connection() as conn:
            self._apply_timeout(conn)
            conn.execute(sql, params)
            conn.commit()

    def executemany(self, sql, params_seq):
        with self.pool.connection() as conn:
            self._apply_timeout(conn)
            with conn.cursor() as cur:
                cur.executemany(sql, params_seq)
                affected = cur.rowcount
            conn.commit()
            return affected

    def run_transaction(self, fn):
        """Runs fn(conn) — fn issues one or more related statements
        directly against the connection (free to read intermediate
        results, e.g. a RETURNING clause, to build later statements) and
        everything commits together at the end, or none of it does. Used
        for logically-related writes (e.g. a contribution's wallet row +
        its paired opportunity_stats delta) that must never partially
        apply if an error interrupts the sequence midway.

        Retries on DeadlockDetected/SerializationFailure (SQLSTATE 40P01/
        40001): record_contribution runs this across up to two dozen
        parallel per-token lanes, each inserting a single row into a
        handful of small shared tables (opportunity_wallet_max_usd, etc.).
        Two lanes inserting different keys that land on the same btree leaf
        page can still deadlock on Postgres's own page-level locking even
        with a perfectly consistent statement order — there's no "row
        order" to fix when each transaction only ever inserts one row.
        Confirmed live via DeadlockDetected('... while inserting index
        tuple ... in relation "opportunity_wallet_max_usd"') between two
        concurrent [trade-error] callers. Postgres's own docs call this out
        explicitly: deadlocks can't be fully eliminated under concurrent
        writes, only minimized, and the documented handling is to retry the
        rolled-back transaction. Nothing commits on the failed attempt (the
        rollback below already guarantees that), so re-running fn from
        scratch against a fresh connection is safe — nothing has happened
        yet to redo or undo. See also the ORDER BY fixes on the bulk
        upserts in refresh_wallet_balances/refresh_leaderboard/
        refresh_opportunity_aggregates, which remove the deadlock cycles
        that *do* have a fixable row order; this covers what's left over.

        Wrapped in conn.pipeline() (2026-10-16) — confirmed live that each
        conn.execute() inside fn was its own network round trip to the
        database even though they shared one connection/transaction:
        checking out a connection from the pool is local and cheap, but
        each individual statement still had to cross the network and wait
        for its own response before the next one could be sent. Measured
        ~45ms per round trip from the production VM to the database, which
        lines up almost exactly with record_contribution's 6 statements
        (~270ms) and the heartbeat's own avg_process_trade_ms. Pipeline
        mode batches fn's statements onto the wire without waiting for
        each response individually — same statements, same one commit,
        same error/retry semantics, but a fraction of the round trips. Any
        RETURNING value fn reads mid-pipeline (e.g. record_contribution's
        ON CONFLICT ... RETURNING) still forces a sync at that point, so
        this isn't free for every caller, but it's never worse than before."""
        for attempt in range(3):
            with self.pool.connection() as conn:
                try:
                    with conn.pipeline():
                        self._apply_timeout(conn)  # no-op unless this pool has a cap (e.g. maintenance_db)
                        result = fn(conn)
                except (psycopg.errors.DeadlockDetected, psycopg.errors.SerializationFailure):
                    conn.rollback()
                    if attempt == 2:
                        raise
                    time.sleep(0.05 * (attempt + 1) + random.uniform(0, 0.05))
                    continue
                except Exception:
                    conn.rollback()
                    raise
                conn.commit()
                return result


def record_tier_crossed(conn, condition_id, outcome, token_info, cumulative_usd, tier, wallet_count, price, trade_ts):
    """Takes an already-open connection (2026-10-16) — called only from
    process_trade's single run_transaction, so it shares that one
    connection/commit/pipeline instead of opening its own. See
    process_trade's docstring for why."""
    slug = title = event_slug = None
    category = 'other'
    meta = token_info.get((condition_id, outcome))
    if meta:
        slug, title = meta.get('slug'), meta.get('title')
        event_slug = meta.get('eventSlug')
        category = fetch_event_category(meta.get('eventId'))

    # Serializes tier-crossing writes for this exact market (rare — at
    # most 6 per market, ever) so the is_current MAX(tier) subquery below
    # always sees a consistent picture, even though worker threads now
    # run against a pooled connection instead of one shared connection.
    conn.execute('SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))',
                  (f'{condition_id}|{outcome}',))
    conn.execute('''INSERT INTO opportunities
        (condition_id, outcome, slug, event_slug, title, cumulative_usd, tier, wallet_count, first_seen, last_updated, latest_price, category)
        VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
        ON CONFLICT (condition_id, outcome, tier) DO NOTHING''',
        (condition_id, outcome, slug, event_slug, title, cumulative_usd, tier, wallet_count, trade_ts, trade_ts, price, category))
    conn.execute('''UPDATE opportunities SET cumulative_usd=%s, wallet_count=%s, last_updated=%s, latest_price=%s, category=%s
        WHERE condition_id=%s AND outcome=%s AND tier=%s''',
        (cumulative_usd, wallet_count, trade_ts, price, category, condition_id, outcome, tier))
    # is_current replaces the view's old MAX(tier) GROUP BY — flip it here
    # instead of recomputing it on every read, via an actual MAX(tier)
    # subquery rather than "tier = this call's tier" (different trades
    # for the same market can commit out of tier order across worker
    # threads — confirmed live via a dev dry-run). Self-correcting
    # regardless of commit order, protected by the advisory lock above.
    conn.execute('''UPDATE opportunities SET is_current = (tier = (
            SELECT MAX(tier) FROM opportunities WHERE condition_id=%s AND outcome=%s
        )) WHERE condition_id=%s AND outcome=%s''',
               (condition_id, outcome, condition_id, outcome))
    mark_opportunity_dirty(condition_id, outcome)


def record_contribution(conn, condition_id, outcome, wallet, wallet_name, usd, price, trade_ts):
    """Takes an already-open connection — see record_tier_crossed above."""
    # trade_ts (the real on-chain trade time) is what "ts" means to anyone
    # reading it later — used for FIFO exit ordering and displayed as "Xm
    # ago". updated_at stays processing time deliberately: if it ever
    # visibly lags trade_ts, that gap IS the backlog signal.
    processed_at = datetime.now(timezone.utc)
    shares = usd / price

    # market_position_state (2026-10-17): marks this pair as needing a
    # resolution check, without which sweep_resolved_positions and startup
    # rehydration would have no bounded way to find it short of scanning
    # all of opportunity_wallets. One row per distinct (condition_id,
    # outcome) ever contributed to, regardless of trade count.
    conn.execute('''INSERT INTO market_position_state (condition_id, outcome)
        VALUES (%s,%s) ON CONFLICT DO NOTHING''', (condition_id, outcome))

    # opportunity_stats/opportunity_contributors: the incrementally-
    # maintained aggregates opportunities_live will read from once cut over,
    # instead of a GROUP BY over all of opportunity_wallets on every query.
    # wallet_count only needs "have I already counted this wallet" (rows are
    # never deleted, so it's monotonic) — the INSERT ... ON CONFLICT DO
    # NOTHING RETURNING tells us that in one statement, no separate
    # existence check needed. All statements here run inside process_trade's
    # one shared transaction — a connection hiccup partway through must
    # never leave the wallet row persisted with its paired stats delta lost.
    conn.execute('''INSERT INTO opportunity_wallets (condition_id, outcome, wallet, wallet_name, usd, price, ts)
        VALUES (%s,%s,%s,%s,%s,%s,%s)''', (condition_id, outcome, wallet, wallet_name, usd, price, trade_ts))
    cur = conn.execute('''INSERT INTO opportunity_contributors (condition_id, outcome, wallet)
        VALUES (%s,%s,%s) ON CONFLICT DO NOTHING RETURNING 1''', (condition_id, outcome, wallet))
    is_new_wallet = 1 if cur.fetchone() is not None else 0
    # A new contribution can move both best_win_rate (new candidate
    # wallet) and best_bet_ratio (new usd/balance candidate) for this
    # pair — see opportunity_aggregate_dirty / refresh_opportunity_aggregates.
    conn.execute('''INSERT INTO opportunity_aggregate_dirty (condition_id, outcome)
        VALUES (%s,%s) ON CONFLICT DO NOTHING''', (condition_id, outcome))
    # Same signal moves profit-bot eligibility (a new proven-wallet
    # contribution can push a pair past the 5+ bar) — see
    # profit_bot_dirty / refresh_profit_bot.
    conn.execute('''INSERT INTO profit_bot_dirty (condition_id, outcome)
        VALUES (%s,%s) ON CONFLICT DO NOTHING''', (condition_id, outcome))
    # opportunity_wallet_max_usd: this wallet's largest trade in this
    # market so far. O(1) regardless of how many trades this market has
    # ever had — usd is immutable once inserted, so a wallet's max in a
    # market only ever grows, never needs to shrink. This is what lets
    # refresh_opportunity_aggregates recompute best_bet_ratio by scanning
    # a market's distinct wallets instead of rescanning every trade row —
    # see supabase/migrations/20260921120000_opportunity_wallet_max_usd_rollup.sql.
    conn.execute('''INSERT INTO opportunity_wallet_max_usd (condition_id, outcome, wallet, max_usd)
        VALUES (%s,%s,%s,%s)
        ON CONFLICT (condition_id, outcome, wallet) DO UPDATE SET
          max_usd = GREATEST(opportunity_wallet_max_usd.max_usd, EXCLUDED.max_usd)''',
        (condition_id, outcome, wallet, usd))
    conn.execute('''INSERT INTO opportunity_stats
            (condition_id, outcome, entries, wallet_count, cumulative_usd, open_shares_sum, open_invested_usd, updated_at)
        VALUES (%s,%s,1,%s,%s,%s,%s,%s)
        ON CONFLICT (condition_id, outcome) DO UPDATE SET
            entries = opportunity_stats.entries + 1,
            wallet_count = opportunity_stats.wallet_count + %s,
            cumulative_usd = opportunity_stats.cumulative_usd + %s,
            open_shares_sum = opportunity_stats.open_shares_sum + %s,
            open_invested_usd = opportunity_stats.open_invested_usd + %s,
            updated_at = %s''',
        (condition_id, outcome, is_new_wallet, usd, shares, usd, processed_at,
         is_new_wallet, usd, shares, usd, processed_at))


def touch_tracked_wallet(conn, wallet):
    """No-op for wallets that are only in the top-N-by-pnl roster (not in
    tracked_wallets at all) — the UPDATE just affects zero rows for those.
    For a manually-tracked wallet, this is what keeps it from expiring out
    of load_config()'s 30-day-inactivity filter. Takes an already-open
    connection — see record_tier_crossed above."""
    conn.execute('UPDATE tracked_wallets SET last_active_at = %s WHERE wallet = %s',
                (datetime.now(timezone.utc), wallet))


def record_exit(conn, condition_id, outcome, wallet, price, usd, trade_ts):
    """Closes the oldest still-open contribution row for this wallet+market
    (FIFO — this is a best-effort signal classifier, not real accounting) and
    classifies the round trip as a scalp (held < SCALP_WINDOW_SECONDS) or a
    genuine exit. Returns (hold_seconds, is_scalp) or None if this wallet has
    no tracked open entry here (e.g. they sold a position opened before this
    process started watching, or before it started tracking sells at all).
    Takes an already-open connection — see record_tier_crossed above."""
    # hold_seconds/exit_ts use trade_ts (the real SELL time) — using
    # processing time here would inflate hold_seconds by however long the
    # trade sat queued, which could misclassify a genuine scalp as a
    # longer hold. updated_at stays processing time (see record_contribution).
    processed_at = datetime.now(timezone.utc)

    # FOR UPDATE SKIP LOCKED: under a pooled connection, two concurrent
    # SELLs for the same wallet+market could otherwise both SELECT the
    # same oldest-open row before either commits, double-closing one
    # position and double-decrementing opportunity_stats. SKIP LOCKED
    # makes a second concurrent SELL skip the row already claimed by an
    # in-flight transaction and fall through to the next genuinely-open
    # one — correct FIFO behavior under real concurrency.
    row = conn.execute('''SELECT id, ts, usd, price FROM opportunity_wallets
        WHERE condition_id=%s AND outcome=%s AND wallet=%s AND exit_ts IS NULL
        ORDER BY ts ASC LIMIT 1 FOR UPDATE SKIP LOCKED''', (condition_id, outcome, wallet)).fetchone()
    if not row:
        return None
    row_id, buy_ts, entry_usd, entry_price = row
    hold_seconds = trade_ts.timestamp() - buy_ts.timestamp()
    is_scalp = hold_seconds <= SCALP_WINDOW_SECONDS
    conn.execute('''UPDATE opportunity_wallets SET exit_ts=%s, exit_price=%s, exit_usd=%s, hold_seconds=%s, is_scalp=%s
        WHERE id=%s''', (trade_ts, price, usd, hold_seconds, is_scalp, row_id))
    # Realized profit uses the ORIGINAL entry's implied shares valued at
    # exit price, not the actual exit_usd — matches the formula the view
    # (and the backfill) already use: (entry_usd/entry_price)*exit_price
    # - entry_usd, not anything derived from the sell trade's own $ size.
    shares = float(entry_usd) / float(entry_price)
    realized_delta = shares * price - float(entry_usd)
    conn.execute('''UPDATE opportunity_stats SET
            exited = exited + 1,
            scalped = scalped + %s,
            realized_profit = realized_profit + %s,
            open_shares_sum = open_shares_sum - %s,
            open_invested_usd = open_invested_usd - %s,
            updated_at = %s
        WHERE condition_id=%s AND outcome=%s''',
        (1 if is_scalp else 0, realized_delta, shares, entry_usd, processed_at, condition_id, outcome))
    return hold_seconds, is_scalp


def check_market_closed(slug):
    """A market that resolves settles every open position automatically on-chain —
    no SELL trade ever happens, so record_exit() can never catch it. Without this
    check, a resolved market's positions show as 'still holding' forever. Returns
    {outcome: won_bool} if the market has closed, else None (still open)."""
    if not slug:
        return None
    try:
        req = urllib.request.Request(f'https://gamma-api.polymarket.com/markets?slug={slug}&closed=true', headers=UA)
        with urllib.request.urlopen(req, timeout=8) as r:
            rows = json.load(r)
        if not rows:
            return None  # not closed yet
        m = rows[0]
        outcomes = m.get('outcomes')
        prices = m.get('outcomePrices')
        if isinstance(outcomes, str):
            outcomes = json.loads(outcomes)
        if isinstance(prices, str):
            prices = json.loads(prices)
        if not outcomes or not prices or len(outcomes) != len(prices):
            return {}  # closed but resolution data not parseable — still mark closed, just no win/loss
        return {o: float(p) >= 0.5 for o, p in zip(outcomes, prices)}
    except Exception:
        return None  # transient failure — try again on the next sweep, don't guess


def fetch_usdc_balance(wallet, retries=2, retry_delay=1.0):
    """USDC.e balanceOf(wallet) via a plain eth_call — a read call, not a
    transaction, so no gas/signing involved. Same RPC_PROVIDERS
    fallback/retry pattern as resolve_tx_sender, just a different method."""
    padded = wallet[2:].lower().rjust(64, '0')
    body = json.dumps({
        'jsonrpc': '2.0', 'id': 1, 'method': 'eth_call',
        'params': [{'to': USDC_CONTRACT, 'data': BALANCE_OF_SELECTOR + padded}, 'latest'],
    }).encode()
    for attempt in range(retries):
        for rpc in RPC_PROVIDERS:
            try:
                req = urllib.request.Request(rpc, data=body, headers={'Content-Type': 'application/json', **UA})
                with urllib.request.urlopen(req, timeout=8) as r:
                    res = json.load(r)
                result = res.get('result')
                if result and result != '0x':
                    return int(result, 16) / 1e6  # USDC.e has 6 decimals
            except Exception as e:
                if os.environ.get('LSS_DEBUG'):
                    print(f'  [debug] {rpc} attempt {attempt}: EXCEPTION {type(e).__name__}: {e}')
                continue
        if attempt < retries - 1:
            time.sleep(retry_delay)
    return None


def refresh_wallet_balances(db, wallets):
    """Runs periodically (BALANCE_REFRESH_SECONDS, see main()) — refreshes
    USDC.e balances for the current roster + tracked wallets, the data the
    win-rate/bet-ratio filters on Live Ticker and Vetted Picks need. Fans
    out across a local thread pool (a few hundred wallets sequentially over
    RPC would take minutes; this is a cheap read call, safe to parallelize)."""
    wallets = list(wallets)
    if not wallets:
        return
    results = {}
    with ThreadPoolExecutor(max_workers=16) as pool:
        futures = {pool.submit(fetch_usdc_balance, w): w for w in wallets}
        for fut, wallet in futures.items():
            try:
                bal = fut.result()
            except Exception:
                bal = None
            if bal is not None:
                results[wallet] = bal
    if not results:
        return
    now = datetime.now(timezone.utc)
    # Only wallets whose balance actually changed can move best_bet_ratio —
    # read the previous values first so unchanged wallets (the common case:
    # most balances don't move within a 15-min window) don't get marked
    # dirty at all. Marking unconditionally on every successful fetch (the
    # original behavior) meant every roster wallet's entire contribution
    # history got re-marked every BALANCE_REFRESH_SECONDS regardless of
    # whether anything changed — a recurring burst that, combined with
    # refresh_opportunity_aggregates claiming its whole dirty set
    # unconditionally, was the root cause of the statement-timeout/lost-batch
    # issue described in refresh_opportunity_aggregates's docstring.
    previous = dict(db.fetchall('SELECT wallet, usdc_balance FROM wallet_balances WHERE wallet = ANY(%s)', (list(results.keys()),)))
    for wallet, bal in results.items():
        db.execute('''INSERT INTO wallet_balances (wallet, usdc_balance, updated_at)
            VALUES (%s,%s,%s)
            ON CONFLICT (wallet) DO UPDATE SET usdc_balance=EXCLUDED.usdc_balance, updated_at=EXCLUDED.updated_at''',
            (wallet, bal, now))
    changed_wallets = [w for w, bal in results.items() if previous.get(w) != bal]
    if changed_wallets:
        # best_bet_ratio (usd / usdc_balance) moves whenever a contributing
        # wallet's balance changes, independent of any new opportunity_wallets
        # row — mark every pair these wallets contribute to dirty so the next
        # refresh_opportunity_aggregates pass picks them up. See
        # opportunity_aggregate_dirty.
        #
        # ORDER BY: multi-row INSERT ... ON CONFLICT DO NOTHING — without a
        # deterministic row order, this can deadlock against
        # refresh_leaderboard's own bulk insert into the same table when
        # their row sets overlap and get attempted in opposite order (each
        # waits on the other's uncommitted row). Confirmed live via
        # DeadlockDetected citing opportunity_aggregate_dirty, predating
        # profit_bot_dirty (logs go back to Sep 21). Sorting both sides onto
        # the same key order removes the circular wait structurally — a
        # retry can only paper over this, not fix it.
        db.execute('''INSERT INTO opportunity_aggregate_dirty (condition_id, outcome)
            SELECT condition_id, outcome FROM opportunity_contributors WHERE wallet = ANY(%s)
            ORDER BY condition_id, outcome
            ON CONFLICT DO NOTHING''', (changed_wallets,))
        # best_bet_ratio's profit-bot-side equivalent lives in the same
        # opportunity_wallets price/usd filter — a balance change doesn't
        # move profit bot's own eligibility math directly, but keeping this
        # here would be wrong: profit bot's bar doesn't use usdc_balance at
        # all. Intentionally not marking profit_bot_dirty here.
    print(f'  [balances] refreshed {len(results)}/{len(wallets)} wallet balances ({len(changed_wallets)} changed)')


# The publishable/anon key — same one already shipped to every browser in
# the frontend bundle (src/lib/domains.ts's VITE_PROD_SUPABASE_ANON_KEY),
# not a secret. Hardcoded rather than read from the environment since the
# VM's .env only carries DATABASE_URL — this ping doesn't warrant adding a
# second, never-otherwise-needed var there just to duplicate a public value.
PROD_SUPABASE_URL = 'https://vohtqodprqpobvvcdypy.supabase.co'
PROD_SUPABASE_ANON_KEY = 'sb_publishable_40wj27zEnBRLxHnEZbn9Eg_QSzDTwsH'


def ping_wallet_search():
    """Runs periodically (WARM_SEARCH_SECONDS, see main()) — the /search
    page's wallet-search Edge Function only gets invoked by actual visitor
    traffic, sporadic enough that it regularly goes cold between requests.
    A cold isolate added 4-5s on top of the ~1s the function's own logic
    actually takes, measured directly against prod. A cheap OPTIONS ping
    (handled before any real work in wallet-search/index.ts) exercises the
    same isolate-spin-up path without doing a real Polymarket/DB lookup, so
    real visitor requests land on an already-warm isolate instead."""
    try:
        req = urllib.request.Request(
            f'{PROD_SUPABASE_URL}/functions/v1/wallet-search', method='OPTIONS',
            headers={'apikey': PROD_SUPABASE_ANON_KEY, **UA},
        )
        urllib.request.urlopen(req, timeout=10)
    except Exception:
        pass


def refresh_opportunity_aggregates(db):
    """Runs periodically (AGGREGATE_REFRESH_SECONDS, see main()) — updates
    the two per-(condition_id, outcome) aggregates opportunities_live joins
    against (best_win_rate, best_bet_ratio). These used to be computed
    inline in that view via CTEs re-aggregated on every single API request;
    under real traffic a cold connection could spike past PostgREST's 8s
    statement_timeout (57014 -> 500 to the frontend). Precomputing here and
    letting the view do a plain indexed join instead keeps every request
    fast regardless of connection/cache state — see
    supabase/migrations/20260817010000_precompute_opportunity_aggregates.sql
    for the full story and the query this mirrors.

    Dirty-group as of opportunity_aggregate_dirty: both aggregates are
    MAX(...), not SUM/COUNT, so unlike refresh_leaderboard this can't be a
    running-total delta (a MAX can only be pushed up by new data, never
    down — the true group max can *decrease*, e.g. a wallet's balance
    drops). Instead of a full GROUP BY over every (condition_id, outcome)
    pair on every run, opportunity_aggregate_dirty tracks which specific
    pairs changed (new contribution, a contributing wallet's balance moved,
    or a contributing wallet's win rate moved — see record_contribution,
    refresh_wallet_balances, refresh_leaderboard) and this recomputes the
    true MAX for just those pairs each run, claiming a bounded batch via a
    single DELETE ... RETURNING so a claimed pair can't be silently dropped
    between the claim and the recompute.

    DIRTY_BATCH_LIMIT: an earlier version claimed the *entire* dirty set
    unconditionally every call. In production this caused recurring
    statement-timeout failures — a handful of heavily-traded markets have
    thousands of opportunity_wallets rows, and if even one or two landed in
    a claimed batch the recompute (which joined against opportunity_wallets
    directly) could blow past the 2-minute statement_timeout. Since the
    DELETE had already committed, that whole batch was then silently lost —
    the incremental path effectively never ran for best_bet_ratio, and the
    hourly reconcile_caches() was doing all the real work (confirmed via
    its drift logging: 7,000-9,000+ best_bet_ratio rows corrected every
    single hour). Capping the claim bounds worst-case per-call cost well
    under the timeout regardless of which pairs are in it; a larger backlog
    just drains over more 15s cycles instead of one slow call. Combined
    with the opportunity_wallet_max_usd rollup below (which fixed the
    actual root cause — see that query's comment), this is now just cheap
    insurance against any future unexpected spike, not load-bearing.

    Batch raised 300 -> 1500 (2026-10-17): at 300/15s (20 pairs/s) the drain
    couldn't keep up with insert rate under the traffic growth this week,
    and opportunity_aggregate_dirty accumulated to ~58k rows instead of
    hovering near zero. The per-pair recompute below is index-bounded (see
    opportunity_wallet_max_usd), and the whole job now runs on a pool capped
    at a 120s statement_timeout, so a larger batch is safe -- worst case it
    aborts and retries rather than running away."""
    DIRTY_BATCH_LIMIT = 1500
    now = datetime.now(timezone.utc)
    rows = db.fetchall('''
        DELETE FROM opportunity_aggregate_dirty
        WHERE (condition_id, outcome) IN (
          SELECT condition_id, outcome FROM opportunity_aggregate_dirty LIMIT %s
        )
        RETURNING condition_id, outcome
    ''', (DIRTY_BATCH_LIMIT,))
    if not rows:
        print('  [aggregates] no dirty pairs, skipping best_win_rate / best_bet_ratio')
        return
    # Unlike psycopg2, psycopg3 doesn't adapt a Python tuple-of-tuples into
    # composite "IN ((a,b),(c,d))" SQL — it binds it as one opaque parameter,
    # which is a syntax error against `IN %s`. unnest() over two parallel
    # arrays sidesteps that: each array adapts to a plain text[] parameter,
    # and unnest(a, b) reconstitutes them as (condition_id, outcome) rows to
    # join against.
    dirty_cids = [r[0] for r in rows]
    dirty_outcomes = [r[1] for r in rows]
    # ORDER BY on both inserts below: each is a multi-row INSERT ... ON
    # CONFLICT DO UPDATE. Without a deterministic row order, two concurrent
    # callers whose claimed batches overlap a key can process it in opposite
    # order and deadlock waiting on each other's uncommitted row — confirmed
    # live via DeadlockDetected('... while inserting index tuple ... in
    # relation "opportunity_best_win_rate"/"opportunity_best_bet_ratio"').
    # Sorting onto the same key order removes the circular wait structurally.
    db.execute('''
        INSERT INTO opportunity_best_win_rate (condition_id, outcome, best_win_rate, updated_at)
        SELECT oc.condition_id, oc.outcome,
          MAX(CASE WHEN (ls.won + ls.lost) > 0 THEN ls.won::numeric / (ls.won + ls.lost)::numeric ELSE NULL END),
          %s
        FROM opportunity_contributors oc
        JOIN unnest(%s::text[], %s::text[]) AS dirty(condition_id, outcome)
          ON dirty.condition_id = oc.condition_id AND dirty.outcome = oc.outcome
        LEFT JOIN leaderboard ls ON ls.wallet = oc.wallet
        GROUP BY oc.condition_id, oc.outcome
        ORDER BY oc.condition_id, oc.outcome
        ON CONFLICT (condition_id, outcome) DO UPDATE SET
          best_win_rate = EXCLUDED.best_win_rate, updated_at = EXCLUDED.updated_at
    ''', (now, dirty_cids, dirty_outcomes))
    # Reads from opportunity_wallet_max_usd (each wallet's largest trade per
    # market, maintained incrementally in record_contribution) instead of
    # rescanning opportunity_wallets directly — scans a market's distinct
    # wallets instead of its full trade history. A handful of heavily-traded
    # markets have thousands of trade rows but far fewer distinct wallets
    # (confirmed against real data: a 98,669-row market had only 28 distinct
    # wallets) — rescanning the raw table was the actual cause of the
    # statement-timeout/lost-batch issue described above, not batch size.
    db.execute('''
        INSERT INTO opportunity_best_bet_ratio (condition_id, outcome, best_bet_ratio, updated_at)
        SELECT m.condition_id, m.outcome, MAX(m.max_usd / wb.usdc_balance), %s
        FROM opportunity_wallet_max_usd m
        JOIN unnest(%s::text[], %s::text[]) AS dirty(condition_id, outcome)
          ON dirty.condition_id = m.condition_id AND dirty.outcome = m.outcome
        JOIN wallet_balances wb ON wb.wallet = m.wallet AND wb.usdc_balance >= 1
        GROUP BY m.condition_id, m.outcome
        ORDER BY m.condition_id, m.outcome
        ON CONFLICT (condition_id, outcome) DO UPDATE SET
          best_bet_ratio = EXCLUDED.best_bet_ratio, updated_at = EXCLUDED.updated_at
    ''', (now, dirty_cids, dirty_outcomes))
    print(f'  [aggregates] refreshed best_win_rate / best_bet_ratio for {len(rows)} dirty pairs')


def refresh_leaderboard(db):
    """Runs periodically (LEADERBOARD_REFRESH_SECONDS, see main()) —
    updates leaderboard_cache, the table the `leaderboard` view now just
    passes through. This used to be a full SUM/COUNT GROUP BY over the whole
    opportunity_wallets table (650k+ rows and growing) on every call — the
    single biggest disk I/O consumer in the project per pg_stat_statements.

    Incremental as of leaderboard_refresh_state: same pattern as
    refresh_wallet_category_breakdown — leaderboard_refresh_state tracks the
    high-water mark (max resolved_ts already folded into leaderboard_cache)
    so each run only aggregates positions resolved since last time and adds
    the delta onto the existing cache row instead of recomputing from the
    full table. resolved_ts is set exactly once, by sweep_resolved_positions,
    so filtering on it (rather than id/ts, which are set at insert time and
    would miss the later resolution update) captures each row exactly once.
    See supabase/migrations/20260830000000_precompute_leaderboard.sql for the
    original full-recompute query this replaces.

    The two dirty-marking inserts (opportunity_aggregate_dirty,
    profit_bot_dirty) are two SEPARATE statements on the same connection,
    not sibling CTEs in the main WITH above, even though both already carry
    their own ORDER BY. Postgres's docs are explicit that it does not
    guarantee execution order between independent data-modifying CTEs in
    one WITH statement ("the sub-statements in WITH are executed
    concurrently with each other") — so despite each insert's own rows
    being sorted, this statement could still hit profit_bot_dirty *before*
    opportunity_aggregate_dirty on some runs, inverting the fixed
    aggregate_dirty-then-profit_bot_dirty order record_contribution always
    uses, and that inversion is a real deadlock cycle ORDER BY alone can't
    prevent. Confirmed live: DeadlockDetected kept citing
    opportunity_aggregate_dirty after the ORDER BY fix shipped, while the
    sibling tables that fix *did* fully cover (profit_bot_dirty,
    opportunity_best_win_rate, opportunity_best_bet_ratio) dropped to zero.
    Two sequential statements on one connection have no such ambiguity —
    Postgres always runs them in the order issued. Wrapped in
    run_transaction (this function had no deadlock retry before) for the
    same residual-contention reason that function already covers."""
    now = datetime.now(timezone.utc)
    row = db.fetchone('SELECT last_resolved_ts FROM leaderboard_refresh_state WHERE id = true')
    last_ts = row[0] if row else datetime.min.replace(tzinfo=timezone.utc)

    def txn(conn):
        max_ts, wallets, flip_wallets = conn.execute('''
            WITH deltas AS (
              SELECT wallet, MAX(wallet_name) AS wallet_name,
                COUNT(*) AS n,
                SUM(CASE WHEN resolved_win = true THEN 1 ELSE 0 END) AS won,
                SUM(CASE WHEN resolved_win = false THEN 1 ELSE 0 END) AS lost,
                SUM(usd) AS deployed,
                SUM(CASE WHEN resolved_win = true THEN usd ELSE 0 END) AS won_usd,
                SUM(CASE WHEN resolved_win = true THEN (usd / price) - usd ELSE -usd END) AS net_profit,
                MAX(resolved_ts) AS max_resolved_ts
              FROM opportunity_wallets
              WHERE market_closed = true AND wallet IS NOT NULL AND resolved_ts > %s
              GROUP BY wallet
            ),
            -- Proven status BEFORE this pass (data-modifying CTEs don't see
            -- each other's writes, so this reads pre-upsert leaderboard_cache).
            old AS (
              SELECT lc.wallet, lc.won, lc.lost, lc.net_profit
              FROM leaderboard_cache lc
              WHERE lc.wallet IN (SELECT wallet FROM deltas)
            ),
            upserted AS (
              INSERT INTO leaderboard_cache (wallet, wallet_name, n, won, lost, deployed, won_usd, net_profit, updated_at)
              SELECT wallet, wallet_name, n, won, lost, deployed, won_usd, net_profit, %s FROM deltas
              ON CONFLICT (wallet) DO UPDATE SET
                wallet_name = COALESCE(EXCLUDED.wallet_name, leaderboard_cache.wallet_name),
                n = leaderboard_cache.n + EXCLUDED.n,
                won = leaderboard_cache.won + EXCLUDED.won,
                lost = leaderboard_cache.lost + EXCLUDED.lost,
                deployed = leaderboard_cache.deployed + EXCLUDED.deployed,
                won_usd = leaderboard_cache.won_usd + EXCLUDED.won_usd,
                net_profit = leaderboard_cache.net_profit + EXCLUDED.net_profit,
                updated_at = EXCLUDED.updated_at
              RETURNING wallet, won, lost, net_profit
            )
            SELECT
              (SELECT MAX(max_resolved_ts) FROM deltas),
              (SELECT array_agg(wallet) FROM upserted),
              -- Only wallets whose proven status (won+lost>=20, net_profit>0,
              -- win_rate>=0.52) actually flipped this pass. A missing old row
              -- counts as not-proven, so a new wallet that lands proven flips.
              (SELECT array_agg(u.wallet)
                 FROM upserted u
                 LEFT JOIN old o ON o.wallet = u.wallet
                 WHERE (
                     (u.won + u.lost) >= 20 AND u.net_profit > 0
                     AND (u.won::numeric / NULLIF(u.won + u.lost, 0)) >= 0.52
                   ) IS DISTINCT FROM COALESCE((
                     (o.won + o.lost) >= 20 AND o.net_profit > 0
                     AND (o.won::numeric / NULLIF(o.won + o.lost, 0)) >= 0.52
                   ), false))
        ''', (last_ts, now)).fetchone()
        wallets = wallets or []
        flip_wallets = flip_wallets or []
        if wallets:
            # best_win_rate is keyed off each wallet's overall win rate
            # (leaderboard_cache), so any wallet this pass touched can move
            # best_win_rate for every (condition_id, outcome) it
            # contributes to — mark those pairs dirty for
            # refresh_opportunity_aggregates. See opportunity_aggregate_dirty.
            conn.execute('''
                INSERT INTO opportunity_aggregate_dirty (condition_id, outcome)
                SELECT DISTINCT oc.condition_id, oc.outcome
                FROM opportunity_contributors oc
                WHERE oc.wallet = ANY(%s)
                ORDER BY oc.condition_id, oc.outcome
                ON CONFLICT DO NOTHING
            ''', (wallets,))
        if flip_wallets:
            # profit-bot's 5+-proven-wallet eligibility only moves when a
            # wallet CROSSES the proven threshold — a routine leaderboard tick
            # that leaves proven status unchanged can't change any pair's
            # proven count. So mark only the pairs of wallets whose proven
            # status actually flipped, not every touched wallet's pairs.
            # (The old "every touched wallet" form marked ~6k pairs per call
            # and flooded profit_bot_dirty far faster than it could drain; the
            # hourly reconcile_caches full pass still backstops any edge case.)
            conn.execute('''
                INSERT INTO profit_bot_dirty (condition_id, outcome)
                SELECT DISTINCT oc.condition_id, oc.outcome
                FROM opportunity_contributors oc
                WHERE oc.wallet = ANY(%s)
                ORDER BY oc.condition_id, oc.outcome
                ON CONFLICT DO NOTHING
            ''', (flip_wallets,))
        return max_ts, len(wallets)

    max_ts, n_updated = db.run_transaction(txn)
    if max_ts:
        db.execute('UPDATE leaderboard_refresh_state SET last_resolved_ts = %s WHERE id = true', (max_ts,))
    print(f'  [aggregates] refreshed leaderboard_cache ({n_updated} wallet rows updated)')


def refresh_wallet_pnl(db):
    """Runs periodically (WALLET_PNL_REFRESH_SECONDS, see main()) — folds
    fills resolved since the last pass into wallet_pnl_hourly, the per-hour
    P&L the trader profile chart draws from (it used to page every fill
    into the browser: 73 requests on the heaviest wallet). Same high-water
    mark pattern as refresh_leaderboard, but the whole pass lives in
    refresh_wallet_pnl_hourly() so it shares one advisory lock and
    transaction with reconcile_caches's rebuild. See
    supabase/migrations/20261010040000_wallet_pnl_hourly.sql."""
    n = db.fetchone('SELECT refresh_wallet_pnl_hourly()')[0]
    print(f'  [aggregates] refreshed wallet_pnl_hourly ({n} hour rows updated)')


def refresh_trader_scores(db):
    """Runs periodically (TRADER_SCORES_REFRESH_SECONDS, see main()) — folds
    fills resolved since the last pass into trader_market_results (one row
    per wallet per market) and rescores just the wallets that changed in
    trader_scores, which the Leaderboard's Experts/Insiders views read. Same
    high-water mark pattern as refresh_wallet_pnl; the whole pass lives in
    refresh_trader_scores(). See
    supabase/migrations/20261103000000_trader_scores.sql."""
    n = db.fetchone('SELECT refresh_trader_scores()')[0]
    print(f'  [aggregates] refreshed trader_scores ({n} wallets rescored)')


def refresh_trader_open_positions(db):
    """Runs periodically (TRADER_OPEN_REFRESH_SECONDS, see main()) — the
    Leaderboard's "N open" marker. Reads each listed wallet's current
    holdings from Polymarket's data API, the same call the trader profile's
    Active tab makes, so the two always agree. opportunity_wallets can't
    answer this: a sale or redemption we never saw leaves a fill looking
    open forever. Only the wallets the Leaderboard can show (experts,
    insiders, top 100 by P&L). A wallet whose fetch fails keeps its last
    count rather than flashing to zero."""
    rows = db.fetchall('''
        SELECT wallet FROM trader_scores WHERE is_expert OR is_insider
        UNION
        (SELECT wallet FROM trader_scores ORDER BY pnl DESC LIMIT 100)
    ''')
    wallets = [r[0] for r in rows]
    insiders = [r[0] for r in db.fetchall('SELECT DISTINCT wallet FROM insider_hits WHERE is_pattern')]
    experts = [r[0] for r in db.fetchall('SELECT wallet FROM expert_traders WHERE is_expert')]

    # Data API v2 (v1 was retired and answers 410): status=OPEN is what the
    # wallet holds in markets still trading; worth $1+ so leftover dust shares
    # (thousands of them on some bots) don't count. Cursor-paged; a few pages covers
    # even the busiest bots.
    def holdings(wallet):
        try:
            n, usd, cursor = 0, 0.0, None
            for _ in range(5):
                query = f'cursor={urllib.parse.quote(cursor)}' if cursor else 'status=OPEN&filter_type=CASH&filter_amount=1&limit=1000'
                req = urllib.request.Request(f'https://data-api.polymarket.com/v2/positions?user={wallet}&{query}', headers=UA)
                with urllib.request.urlopen(req, timeout=10) as r:
                    body = json.load(r)
                rows = body.get('data') or []
                n += len(rows)
                usd += sum(float(p.get('current_value') or 0) for p in rows)
                cursor = (body.get('pagination') or {}).get('next_cursor')
                if not cursor:
                    break
            return wallet, n, usd
        except Exception:
            return None

    with ThreadPoolExecutor(max_workers=8) as pool:
        results = {r[0]: r for r in pool.map(holdings, set(wallets) | set(insiders) | set(experts)) if r}
    scored = [(n, usd, w) for w, n, usd in results.values() if w in set(wallets)]
    if scored:
        db.executemany('UPDATE trader_scores SET open_positions = %s, open_usd = %s WHERE wallet = %s', scored)
    # A wallet that drops off every list would otherwise keep a stale count.
    db.execute('UPDATE trader_scores SET open_positions = 0, open_usd = 0 WHERE open_positions > 0 AND NOT (wallet = ANY(%s))',
               (wallets,))
    insider_rows = [(w, n, usd) for w, n, usd in results.values() if w in set(insiders)]
    if insider_rows:
        db.executemany('''INSERT INTO insider_wallets (wallet, open_positions, open_usd) VALUES (%s, %s, %s)
                          ON CONFLICT (wallet) DO UPDATE SET open_positions = EXCLUDED.open_positions, open_usd = EXCLUDED.open_usd''',
                       insider_rows)
    expert_rows = [(n, usd, w) for w, n, usd in results.values() if w in set(experts)]
    if expert_rows:
        db.executemany('UPDATE expert_traders SET open_positions = %s, open_usd = %s WHERE wallet = %s', expert_rows)
    print(f'  [aggregates] refreshed trader open positions ({len(results)}/{len(set(wallets) | set(insiders) | set(experts))} wallets)')


def _insider_stats_cache(db):
    """{wallet: (trades, join_date epoch)} for wallets whose Polymarket
    history was fetched in the last day — skips re-asking for them."""
    rows = db.fetchall('''SELECT wallet, trades, extract(epoch FROM join_date), all_time_pnl FROM insider_wallets
                          WHERE stats_at > now() - interval '1 day' AND trades IS NOT NULL AND all_time_pnl IS NOT NULL''')
    return {w: (t, float(j) if j is not None else None, float(p)) for w, t, j, p in rows}


def _save_insider_stats(db, stats, names, cached):
    fresh = [(w, names.get(w), t, j, p) for w, (t, j, p) in stats.items() if w not in cached]
    if fresh:
        db.executemany('''INSERT INTO insider_wallets (wallet, wallet_name, trades, join_date, all_time_pnl, stats_at)
                          VALUES (%s, %s, %s, to_timestamp(%s), %s, now())
                          ON CONFLICT (wallet) DO UPDATE SET
                            wallet_name = COALESCE(EXCLUDED.wallet_name, insider_wallets.wallet_name),
                            trades = EXCLUDED.trades, join_date = EXCLUDED.join_date,
                            all_time_pnl = EXCLUDED.all_time_pnl, stats_at = now()''', fresh)


_last_insider_all_time = 0.0


def discover_insider_hits(db):
    """Runs periodically (INSIDER_HITS_REFRESH_SECONDS, see main()) — the
    Leaderboard's Insiders view. Pulls Polymarket's biggest resolved wins
    outside sports (insider_scan.scan_hits), scores each long-shot hit not
    already stored, and records it in insider_hits. The all-time window is
    re-read once a day; week and month every pass. See
    supabase/migrations/20261103030000_insider_discovery.sql."""
    global _last_insider_all_time
    windows = ['week', 'month']
    if time.time() - _last_insider_all_time > 86400:
        windows.append('all')
    known = {(w, p) for w, p in db.fetchall('SELECT wallet, position_id FROM insider_hits')}
    cached = _insider_stats_cache(db)
    hits, stats = insider_scan.scan_hits(windows, known, cached)
    # Listed wallets also need a current history/all-time P&L even when no new
    # hit came in for them (the Leaderboard only lists wallets that are up
    # overall), so refresh any whose stats are missing or a day old.
    listed = [w for (w,) in db.fetchall('SELECT DISTINCT wallet FROM insider_hits WHERE is_pattern')]
    stats = insider_scan.stats_for(listed, stats)
    _save_insider_stats(db, stats, {h['wallet']: h['wallet_name'] for h in hits}, cached)
    if hits:
        db.executemany('''INSERT INTO insider_hits (wallet, position_id, wallet_name, condition_id, event_title, event_slug,
                            category, initial_value, final_value, pnl, entry_odds, multiplier, resolved_at, first_buy_at,
                            buy_hours_before, score, is_pattern)
                          VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, to_timestamp(%s), to_timestamp(%s), %s, %s, %s)
                          ON CONFLICT (wallet, position_id) DO NOTHING''',
                       [(h['wallet'], h['position_id'], h['wallet_name'], h['condition_id'], h['event_title'], h['event_slug'],
                         h['category'], h['initial_value'], h['final_value'], h['pnl'], h['entry_odds'], h['multiplier'],
                         h['resolved_at'], h['first_buy_at'], h['buy_hours_before'], h['score'], h['is_pattern'])
                        for h in hits])
    if 'all' in windows:
        _last_insider_all_time = time.time()
    print(f'  [insiders] {len(hits)} new long-shot hits ({sum(h["is_pattern"] for h in hits)} insider-pattern)')


def discover_experts(db):
    """Runs periodically (EXPERT_REFRESH_SECONDS, see main()) — the
    Leaderboard's Experts view. Scores wallets from Polymarket's own P&L
    boards on their closed positions (expert_scan.scan_experts, a few
    minutes of v2 calls) and rewrites expert_traders. Open-position counts
    are kept from the last refresh_trader_open_positions pass. See
    supabase/migrations/20261103040000_expert_discovery.sql."""
    scored, n_candidates = expert_scan.scan_experts()
    if not scored:
        print(f'  [experts] no scores from {n_candidates} candidates; keeping the previous list')
        return
    db.executemany('''INSERT INTO expert_traders (wallet, wallet_name, positions, wins, win_rate, cost, pnl, roi, t_stat, avg_odds, all_time_pnl, is_expert, updated_at)
                      VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, now())
                      ON CONFLICT (wallet) DO UPDATE SET
                        wallet_name = COALESCE(EXCLUDED.wallet_name, expert_traders.wallet_name), positions = EXCLUDED.positions,
                        wins = EXCLUDED.wins, win_rate = EXCLUDED.win_rate, cost = EXCLUDED.cost, pnl = EXCLUDED.pnl,
                        roi = EXCLUDED.roi, t_stat = EXCLUDED.t_stat, avg_odds = EXCLUDED.avg_odds,
                        all_time_pnl = EXCLUDED.all_time_pnl, is_expert = EXCLUDED.is_expert, updated_at = now()''',
                   [(e['wallet'], e['wallet_name'], e['positions'], e['wins'], e['win_rate'], e['cost'], e['pnl'],
                     e['roi'], e['t_stat'], e['avg_odds'], e['all_time_pnl'], e['is_expert']) for e in scored])
    # Wallets that fell off every board this pass can't stay listed on a stale score.
    db.execute("UPDATE expert_traders SET is_expert = false WHERE is_expert AND updated_at < now() - interval '1 hour'")
    print(f'  [experts] scored {len(scored)} of {n_candidates} candidates, {sum(e["is_expert"] for e in scored)} experts')


def scan_insider_alerts(db):
    """Runs periodically (INSIDER_ALERTS_REFRESH_SECONDS, see main()) —
    open long-shot bets by thin-history wallets in markets resolving soon
    (insider_scan.scan_alerts). Upserts what's showing now and drops alerts
    not seen for 2 hours or whose market has ended."""
    cached = _insider_stats_cache(db)
    alerts, stats, n_markets = insider_scan.scan_alerts(cached)
    _save_insider_stats(db, stats, {a['wallet']: a['wallet_name'] for a in alerts}, cached)
    if alerts:
        db.executemany('''INSERT INTO insider_alerts (wallet, token_id, wallet_name, condition_id, question, event_title, event_slug,
                            category, outcome, entry_cost, avg_price, current_price, current_value, end_date, score)
                          VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, to_timestamp(%s), %s)
                          ON CONFLICT (wallet, token_id) DO UPDATE SET
                            wallet_name = EXCLUDED.wallet_name, entry_cost = EXCLUDED.entry_cost, avg_price = EXCLUDED.avg_price,
                            current_price = EXCLUDED.current_price, current_value = EXCLUDED.current_value,
                            end_date = EXCLUDED.end_date, score = EXCLUDED.score, last_seen_at = now()''',
                       [(a['wallet'], a['token_id'], a['wallet_name'], a['condition_id'], a['question'], a['event_title'],
                         a['event_slug'], a['category'], a['outcome'], a['entry_cost'], a['avg_price'], a['current_price'],
                         a['current_value'], a['end_date'], a['score']) for a in alerts])
    db.execute("DELETE FROM insider_alerts WHERE last_seen_at < now() - interval '2 hours' OR end_date < now()")
    print(f'  [insiders] {len(alerts)} live insider-pattern bets across {n_markets} markets')


def reconcile_caches(db):
    """Runs periodically (RECONCILE_INTERVAL_SECONDS, see main()) — a full
    recompute of leaderboard_cache, opportunity_best_win_rate, and
    opportunity_best_bet_ratio, used only as a correction pass for
    refresh_leaderboard and refresh_opportunity_aggregates.

    Those two trade a small ongoing risk of drift (a missed dirty mark in
    opportunity_aggregate_dirty, a high-water mark that isn't quite right)
    for a large cut in disk I/O by only ever touching what they believe
    changed. That's fine as long as it's actually true, but a bug there
    would otherwise cause silent, permanent staleness with no signal —
    the queries still run fine, they're just computing from an incomplete
    view of what changed. This runs the original full-table queries (see
    supabase/migrations/20260830000000_precompute_leaderboard.sql and
    20260817010000_precompute_opportunity_aggregates.sql) at a much lower
    frequency than the incremental passes, diffs the result against what's
    currently cached BEFORE overwriting, and logs how many rows actually
    disagreed — a nonzero count here means the incremental/dirty-tracking
    logic missed something and needs investigating, not just a shrug.
    Applies the recomputed values as the source of truth (overwrite, not
    additive — this pass computes true current values from scratch), then
    resets the incremental high-water mark and drains any pending dirty
    pairs so the next incremental pass starts clean instead of redoing
    work this pass already covered."""
    now = datetime.now(timezone.utc)

    # --- leaderboard_cache ---
    fresh_lb = db.fetchall('''
        SELECT wallet, MAX(wallet_name) AS wallet_name,
          COUNT(*) AS n,
          SUM(CASE WHEN resolved_win = true THEN 1 ELSE 0 END) AS won,
          SUM(CASE WHEN resolved_win = false THEN 1 ELSE 0 END) AS lost,
          SUM(usd) AS deployed,
          SUM(CASE WHEN resolved_win = true THEN usd ELSE 0 END) AS won_usd,
          SUM(CASE WHEN resolved_win = true THEN (usd / price) - usd ELSE -usd END) AS net_profit
        FROM opportunity_wallets
        WHERE market_closed = true AND wallet IS NOT NULL
        GROUP BY wallet
    ''')
    fresh_lb_map = {r[0]: r[1:] for r in fresh_lb}
    cached_lb = db.fetchall('SELECT wallet, wallet_name, n, won, lost, deployed, won_usd, net_profit FROM leaderboard_cache')
    cached_lb_map = {r[0]: tuple(r[1:]) for r in cached_lb}
    lb_drift = sum(1 for w, v in fresh_lb_map.items() if cached_lb_map.get(w) != v)
    lb_drift += sum(1 for w in cached_lb_map if w not in fresh_lb_map)

    db.execute('''DELETE FROM leaderboard_cache lc WHERE NOT EXISTS (
        SELECT 1 FROM opportunity_wallets ow WHERE ow.wallet = lc.wallet AND ow.market_closed = true)''')
    # Sorted by wallet: executemany runs every row in one transaction, in
    # list order — an unsorted list here can deadlock against another
    # concurrent writer to this table (e.g. refresh_leaderboard's own
    # upsert) attempting an overlapping key in the opposite order.
    db.executemany('''
        INSERT INTO leaderboard_cache (wallet, wallet_name, n, won, lost, deployed, won_usd, net_profit, updated_at)
        VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s)
        ON CONFLICT (wallet) DO UPDATE SET
          wallet_name = EXCLUDED.wallet_name, n = EXCLUDED.n, won = EXCLUDED.won, lost = EXCLUDED.lost,
          deployed = EXCLUDED.deployed, won_usd = EXCLUDED.won_usd, net_profit = EXCLUDED.net_profit,
          updated_at = EXCLUDED.updated_at
    ''', [(w, *v, now) for w, v in sorted(fresh_lb_map.items())])

    max_resolved = db.fetchone('SELECT MAX(resolved_ts) FROM opportunity_wallets WHERE market_closed = true')[0]
    if max_resolved:
        db.execute('UPDATE leaderboard_refresh_state SET last_resolved_ts = %s WHERE id = true', (max_resolved,))

    if lb_drift:
        print(f'  [reconcile] leaderboard_cache: CORRECTED {lb_drift} row(s) that had drifted from the incremental refresh')
    else:
        print('  [reconcile] leaderboard_cache: no drift found')

    # --- opportunity_best_win_rate / opportunity_best_bet_ratio ---
    fresh_bwr = db.fetchall('''
        SELECT oc.condition_id, oc.outcome,
          MAX(CASE WHEN (ls.won + ls.lost) > 0 THEN ls.won::numeric / (ls.won + ls.lost)::numeric ELSE NULL END)
        FROM opportunity_contributors oc
        LEFT JOIN leaderboard ls ON ls.wallet = oc.wallet
        GROUP BY oc.condition_id, oc.outcome
    ''')
    fresh_bwr_map = {(r[0], r[1]): r[2] for r in fresh_bwr}
    cached_bwr = db.fetchall('SELECT condition_id, outcome, best_win_rate FROM opportunity_best_win_rate')
    cached_bwr_map = {(r[0], r[1]): r[2] for r in cached_bwr}
    bwr_drift = sum(1 for k, v in fresh_bwr_map.items() if cached_bwr_map.get(k) != v)
    bwr_drift += sum(1 for k in cached_bwr_map if k not in fresh_bwr_map)

    fresh_bbr = db.fetchall('''
        SELECT ow.condition_id, ow.outcome, MAX(ow.usd / wb.usdc_balance)
        FROM opportunity_wallets ow
        JOIN wallet_balances wb ON wb.wallet = ow.wallet AND wb.usdc_balance >= 1
        GROUP BY ow.condition_id, ow.outcome
    ''')
    fresh_bbr_map = {(r[0], r[1]): r[2] for r in fresh_bbr}
    cached_bbr = db.fetchall('SELECT condition_id, outcome, best_bet_ratio FROM opportunity_best_bet_ratio')
    cached_bbr_map = {(r[0], r[1]): r[2] for r in cached_bbr}
    bbr_drift = sum(1 for k, v in fresh_bbr_map.items() if cached_bbr_map.get(k) != v)
    bbr_drift += sum(1 for k in cached_bbr_map if k not in fresh_bbr_map)

    db.execute('''DELETE FROM opportunity_best_win_rate bwr WHERE NOT EXISTS (
        SELECT 1 FROM opportunity_contributors oc WHERE oc.condition_id = bwr.condition_id AND oc.outcome = bwr.outcome)''')
    # Sorted by (condition_id, outcome) — same deadlock-avoidance reasoning
    # as leaderboard_cache above; this table is also written concurrently
    # by refresh_opportunity_aggregates's own upsert.
    db.executemany('''
        INSERT INTO opportunity_best_win_rate (condition_id, outcome, best_win_rate, updated_at)
        VALUES (%s,%s,%s,%s)
        ON CONFLICT (condition_id, outcome) DO UPDATE SET
          best_win_rate = EXCLUDED.best_win_rate, updated_at = EXCLUDED.updated_at
    ''', [(cid, outcome, bwr, now) for (cid, outcome), bwr in sorted(fresh_bwr_map.items())])

    db.execute('''DELETE FROM opportunity_best_bet_ratio bbr WHERE NOT EXISTS (
        SELECT 1 FROM opportunity_wallets ow WHERE ow.condition_id = bbr.condition_id AND ow.outcome = bbr.outcome)''')
    # Sorted by (condition_id, outcome) — same reasoning as above.
    db.executemany('''
        INSERT INTO opportunity_best_bet_ratio (condition_id, outcome, best_bet_ratio, updated_at)
        VALUES (%s,%s,%s,%s)
        ON CONFLICT (condition_id, outcome) DO UPDATE SET
          best_bet_ratio = EXCLUDED.best_bet_ratio, updated_at = EXCLUDED.updated_at
    ''', [(cid, outcome, bbr, now) for (cid, outcome), bbr in sorted(fresh_bbr_map.items())])

    db.execute('DELETE FROM opportunity_aggregate_dirty')

    if bwr_drift or bbr_drift:
        print(f'  [reconcile] opportunity aggregates: CORRECTED {bwr_drift} best_win_rate + {bbr_drift} best_bet_ratio row(s) that had drifted')
    else:
        print('  [reconcile] opportunity aggregates: no drift found')

    # --- profit_bot_*_cache ---
    # refresh_profit_bot's incremental path only re-evaluates pairs marked
    # dirty at the sites that're known to move its eligibility math (see
    # refresh_profit_bot's docstring). This runs the original full
    # recompute (supabase/migrations/20260909140000_profit_bot_cache.sql)
    # as the correction pass, same role this function plays for
    # leaderboard_cache / opportunity_best_win_rate / opportunity_best_bet_ratio
    # above — just a straight call rather than a diffed one, since
    # refresh_profit_bot_cache() already does its own atomic delete+rebuild
    # in one transaction (not an additive delta), so there's no drift
    # bookkeeping to do here, only draining whatever's left in
    # profit_bot_dirty so the next incremental pass isn't redoing work this
    # pass already covered.
    db.execute('SELECT refresh_profit_bot_cache()')
    db.execute('DELETE FROM profit_bot_dirty')
    print('  [reconcile] profit_bot_*_cache: full recompute applied')

    # --- wallet_pnl_hourly ---
    # Full recompute + high-water reset in one transaction (see
    # rebuild_wallet_pnl_hourly()); returns how many rows had drifted from
    # refresh_wallet_pnl's incremental pass.
    pnl_drift = db.fetchone('SELECT rebuild_wallet_pnl_hourly()')[0]
    if pnl_drift:
        print(f'  [reconcile] wallet_pnl_hourly: CORRECTED {pnl_drift} row(s) that had drifted from the incremental refresh')
    else:
        print('  [reconcile] wallet_pnl_hourly: no drift found')


def refresh_profit_bot(db):
    """Runs periodically (PROFIT_BOT_REFRESH_SECONDS, see main()) — recomputes
    the profit_bot_*_cache tables the four profit_bot_* RPCs now just read.

    Incremental as of profit_bot_dirty: this used to call
    refresh_profit_bot_cache(), a full GROUP BY over opportunity_wallets
    JOIN proven_wallets on every call — per pg_stat_statements, the single
    largest disk I/O consumer in the project (6+ TB read cumulative against
    a 2.3 GB table). Same dirty-group pattern as
    refresh_opportunity_aggregates: profit_bot_dirty tracks which
    (condition_id, outcome) pairs have a new contribution, a contributing
    wallet's balance that moved, or a contributing wallet's win rate that
    moved (marked at the same sites opportunity_aggregate_dirty is — see
    record_contribution, refresh_wallet_balances, refresh_leaderboard, and
    sweep_resolved_positions for the resolution case) and only recomputes
    the resolved/open-picks aggregates for that bounded batch instead of
    every pair in the table.

    profit_bot_perf_cache and profit_bot_daily_cache are cheap to recompute
    in full every pass regardless — they aggregate over
    profit_bot_resolved_cache (hundreds of rows), not opportunity_wallets.
    all_markets_teaser_cache is similarly cheap every pass: it reads
    expert_picks_open, itself just a filter over opportunities_live, which
    already only joins the small precomputed aggregate tables (see
    supabase/migrations/20260817010000_precompute_opportunity_aggregates.sql),
    never opportunity_wallets directly.

    refresh_profit_bot_cache() (the original full recompute) is unchanged
    and still runs, just at RECONCILE_INTERVAL_SECONDS via reconcile_caches
    instead of every PROFIT_BOT_REFRESH_SECONDS — the correction pass for
    whatever this incremental path might have missed, same role reconcile
    plays for leaderboard/opportunity aggregates. See
    supabase/migrations/20261005000000_profit_bot_dirty_tracking.sql.

    Batch raised 300 -> 1500 (2026-10-17): this runs only every 120s, so the
    old 300/120s (2.5 pairs/s) drain was far below insert rate and
    profit_bot_dirty accumulated to ~86k rows.

    Batch raised 1500 -> 10000 (2026-11-18): the resolved/open recomputes
    were supposed to be bounded via partial indexes, but the pre-existing
    pbot_resolved/pbot_open indexes lead with `wallet`, so the (condition_id,
    outcome) dirty-pair lookup couldn't use them — it fell back to
    co_wallet_idx + heap visits, ~460MB of cold random reads and ~43s per
    pass (measured). With that, 1500/120s still couldn't keep up and the
    queue sat at ~185k. New partial indexes keyed on (condition_id, outcome)
    — pbot_resolved_co_idx / pbot_open_idx — make the dirty-pair lookup an
    index-only scan (~2.4s for 1500, measured), so the batch can safely be
    much larger to drain the backlog and keep up. The job's pool is still
    capped at a 120s statement_timeout. See the index migration for details.

    Batch tuned 10000 -> 5000 (2026-11-18): 10000 put the resolved/pick_keys
    inserts right at the 120s statement_timeout (max ~117s observed) — light
    batches completed (~88s, drained 10k) but heavy ones timed out and rolled
    back the DELETE, draining nothing while still burning ~120s of CPU/IO. 5000
    keeps every pass comfortably under the timeout (~55-60s worst case) while
    still draining ~41/s, far above the ~12.5/s insert rate, so the backlog
    clears quickly and stays empty without wasted timed-out passes.
    """
    PROFIT_BOT_DIRTY_BATCH_LIMIT = 5000
    now = datetime.now(timezone.utc)
    rows = db.fetchall('''
        DELETE FROM profit_bot_dirty
        WHERE (condition_id, outcome) IN (
          SELECT condition_id, outcome FROM profit_bot_dirty LIMIT %s
        )
        RETURNING condition_id, outcome
    ''', (PROFIT_BOT_DIRTY_BATCH_LIMIT,))
    if rows:
        dirty_cids = [r[0] for r in rows]
        dirty_outcomes = [r[1] for r in rows]

        # Resolved picks: once a pair clears the 5+ proven-wallet bar its row
        # is final (resolved rows never change again), so ON CONFLICT DO
        # NOTHING is correct — no existing row ever needs overwriting, we're
        # only ever adding newly-qualifying pairs.
        db.execute('''
            INSERT INTO profit_bot_resolved_cache
              (condition_id, outcome, title, category, experts, avg_entry, won, pnl, resolved_ts, opened_ts)
            SELECT m.condition_id, m.outcome, COALESCE(o.title, m.condition_id), o.category,
              m.k, round(op.price, 4), m.won,
              round(CASE WHEN m.won THEN 100 * (1.0 / op.price - 1) ELSE -100 END), m.rts, op.ts
            FROM (
              SELECT ow.condition_id, ow.outcome,
                count(DISTINCT ow.wallet)::int AS k,
                bool_or(ow.resolved_win) AS won,
                max(ow.resolved_ts) AS rts
              FROM opportunity_wallets ow
              JOIN unnest(%s::text[], %s::text[]) AS dirty(condition_id, outcome)
                ON dirty.condition_id = ow.condition_id AND dirty.outcome = ow.outcome
              JOIN proven_wallets pw ON pw.wallet = ow.wallet
              WHERE ow.resolved_ts IS NOT NULL AND ow.price BETWEEN 0.40 AND 0.80
                AND ow.usd >= 100 AND ow.closed_profit IS NOT NULL
              GROUP BY ow.condition_id, ow.outcome
              HAVING count(DISTINCT ow.wallet) >= 5
            ) m
            LEFT JOIN LATERAL (
              SELECT title, category FROM opportunities
              WHERE condition_id = m.condition_id AND outcome = m.outcome
              ORDER BY is_current DESC, last_updated DESC NULLS LAST
              LIMIT 1
            ) o ON true
            -- Pick opened when the 5th proven wallet got in, at that wallet's
            -- entry price: what a follower could actually get (the compounding
            -- chart also needs the time to avoid restaking money still tied
            -- up). Track record starts at the Sept 9 launch. Mirrors
            -- refresh_profit_bot_cache(), see
            -- supabase/migrations/20261009120000_profit_bot_fifth_trader_price.sql.
            JOIN LATERAL (
              SELECT min(ow.ts) AS ts, (array_agg(ow.price ORDER BY ow.ts))[1] AS price
              FROM opportunity_wallets ow
              JOIN proven_wallets pw ON pw.wallet = ow.wallet
              WHERE ow.condition_id = m.condition_id AND ow.outcome = m.outcome
                AND ow.resolved_ts IS NOT NULL AND ow.price BETWEEN 0.40 AND 0.80
                AND ow.usd >= 100 AND ow.closed_profit IS NOT NULL
              GROUP BY ow.wallet
              ORDER BY 1
              OFFSET 4 LIMIT 1
            ) op ON true
            WHERE op.ts >= TIMESTAMPTZ '2026-09-09'
            ON CONFLICT (condition_id, outcome) DO NOTHING
        ''', (dirty_cids, dirty_outcomes))

        # Open picks: a pair can gain OR lose eligibility (e.g. a
        # contributing wallet stops being "proven"), so delete-then-reinsert
        # for just the dirty pairs, same semantics as the old full
        # delete+reinsert but bounded to what actually changed.
        db.execute('''
            DELETE FROM profit_bot_pick_keys pk
            USING unnest(%s::text[], %s::text[]) AS d(condition_id, outcome)
            WHERE pk.condition_id = d.condition_id AND pk.outcome = d.outcome
        ''', (dirty_cids, dirty_outcomes))
        db.execute('''
            INSERT INTO profit_bot_pick_keys
              (condition_id, outcome, experts, updated_at,
               title, category, slug, event_slug, latest_price, cumulative_usd, total_profit, last_updated,
               best_win_rate)
            SELECT o.condition_id, o.outcome, agg.experts, %s,
              o.title, o.category, o.slug, o.event_slug, o.latest_price, o.cumulative_usd, o.total_profit, o.last_updated,
              o.best_win_rate
            FROM (
              SELECT ow.condition_id, ow.outcome, count(DISTINCT ow.wallet)::int AS experts
              FROM opportunity_wallets ow
              JOIN unnest(%s::text[], %s::text[]) AS dirty(condition_id, outcome)
                ON dirty.condition_id = ow.condition_id AND dirty.outcome = ow.outcome
              JOIN proven_wallets pw ON pw.wallet = ow.wallet
              WHERE ow.resolved_ts IS NULL AND ow.exit_ts IS NULL
                AND ow.price BETWEEN 0.40 AND 0.80 AND ow.usd >= 100
              GROUP BY ow.condition_id, ow.outcome
              HAVING count(DISTINCT ow.wallet) >= 5
            ) agg
            JOIN opportunities_live o ON o.condition_id = agg.condition_id AND o.outcome = agg.outcome
            WHERE o.latest_price BETWEEN 0.08 AND 0.94
        ''', (now, dirty_cids, dirty_outcomes))

    db.execute('''
        INSERT INTO profit_bot_perf_cache AS p
          (id, picks, won, lost, win_rate, avg_return_pct, avg_entry, flat100_pnl, since, updated_at)
        SELECT 1,
          count(*),
          count(*) FILTER (WHERE won),
          count(*) FILTER (WHERE NOT won),
          round(100.0 * avg(won::int), 1),
          round(avg(pnl), 1),
          round(avg(avg_entry), 4),
          round(sum(pnl)),
          min(resolved_ts)::date,
          %s
        FROM profit_bot_resolved_cache
        ON CONFLICT (id) DO UPDATE SET
          picks = EXCLUDED.picks, won = EXCLUDED.won, lost = EXCLUDED.lost,
          win_rate = EXCLUDED.win_rate, avg_return_pct = EXCLUDED.avg_return_pct,
          avg_entry = EXCLUDED.avg_entry, flat100_pnl = EXCLUDED.flat100_pnl,
          since = EXCLUDED.since, updated_at = EXCLUDED.updated_at
    ''', (now,))

    db.execute('DELETE FROM profit_bot_daily_cache')
    db.execute('''
        INSERT INTO profit_bot_daily_cache (d, day_pnl, picks)
        SELECT resolved_ts::date, round(sum(pnl)), count(*)
        FROM profit_bot_resolved_cache
        GROUP BY resolved_ts::date
    ''')

    db.execute('DELETE FROM all_markets_teaser_cache')
    db.execute('''
        INSERT INTO all_markets_teaser_cache
          (condition_id, outcome, title, category, slug, event_slug, latest_price,
           cumulative_usd, wallet_count, total_profit, last_updated, best_win_rate)
        SELECT condition_id, outcome, title, category, slug, event_slug, latest_price,
          cumulative_usd, wallet_count, total_profit, last_updated, best_win_rate
        FROM expert_picks_open
        WHERE wallet_count >= 4 AND cumulative_usd >= 1000
        ORDER BY last_updated DESC
        LIMIT 30
    ''')

    print(f'  [aggregates] refreshed profit_bot_*_cache ({len(rows)} dirty pairs)')


def refresh_wallet_category_breakdown(db):
    """Runs periodically (WALLET_CATEGORY_REFRESH_SECONDS, see main()) —
    updates wallet_category_breakdown_cache, the table the
    `wallet_category_breakdown` view now just passes through.

    Incremental as of the active-roster rollout: opportunity_wallets grew
    fast enough (more actively-trading roster wallets -> far more rows)
    that the old full-table GROUP BY on every call became the single
    biggest consumer of DB compute (~14s/call, ~20h cumulative in one day
    per pg_stat_statements). wallet_category_breakdown_refresh_state tracks
    the high-water mark (max resolved_ts already folded into the cache) so
    each run only aggregates positions resolved since last time and adds
    the delta onto the existing cache row instead of recomputing from the
    full multi-million-row table. See
    supabase/migrations/20260830010000_precompute_wallet_category_breakdown_and_index.sql
    for the original full-recompute query this replaces."""
    now = datetime.now(timezone.utc)
    row = db.fetchone('SELECT last_resolved_ts FROM wallet_category_breakdown_refresh_state WHERE id = true')
    last_ts = row[0] if row else datetime.min.replace(tzinfo=timezone.utc)
    max_ts, n_updated = db.fetchone('''
        WITH deltas AS (
          SELECT ow.wallet, COALESCE(o.category, 'other') AS category,
            COUNT(*) AS n,
            SUM(CASE WHEN ow.resolved_win = true THEN 1 ELSE 0 END) AS won,
            SUM(CASE WHEN ow.resolved_win = false THEN 1 ELSE 0 END) AS lost,
            SUM(CASE WHEN ow.resolved_win = true THEN (ow.usd / ow.price) - ow.usd ELSE -ow.usd END) AS profit,
            MAX(ow.resolved_ts) AS max_resolved_ts
          FROM opportunity_wallets ow
          JOIN (SELECT condition_id, outcome, MAX(category) AS category FROM opportunities GROUP BY condition_id, outcome) o
            ON o.condition_id = ow.condition_id AND o.outcome = ow.outcome
          WHERE ow.market_closed = true AND ow.resolved_ts > %s
          GROUP BY ow.wallet, COALESCE(o.category, 'other')
        ),
        upserted AS (
          INSERT INTO wallet_category_breakdown_cache (wallet, category, n, won, lost, profit, updated_at)
          SELECT wallet, category, n, won, lost, profit, %s FROM deltas
          ON CONFLICT (wallet, category) DO UPDATE SET
            n = wallet_category_breakdown_cache.n + EXCLUDED.n,
            won = wallet_category_breakdown_cache.won + EXCLUDED.won,
            lost = wallet_category_breakdown_cache.lost + EXCLUDED.lost,
            profit = wallet_category_breakdown_cache.profit + EXCLUDED.profit,
            updated_at = EXCLUDED.updated_at
          RETURNING 1
        )
        SELECT (SELECT MAX(max_resolved_ts) FROM deltas), (SELECT count(*) FROM upserted)
    ''', (last_ts, now))
    if max_ts:
        db.execute('UPDATE wallet_category_breakdown_refresh_state SET last_resolved_ts = %s WHERE id = true', (max_ts,))
    print(f'  [aggregates] refreshed wallet_category_breakdown_cache ({n_updated} wallet/category rows updated)')


def sweep_resolved_positions(db):
    """Runs periodically (not per-trade — this is a network call per distinct open
    market, too slow to do inline). Finds every market with still-open positions,
    checks whether it has resolved, and closes out all its open rows at once."""
    # Candidates come from market_position_state (2026-10-17), not a DISTINCT
    # scan of opportunity_wallets directly -- that table has grown to 7.5M+
    # rows (every trade from a tracked wallet, never pruned since the rows
    # feed permanent P&L history) and the DISTINCT scan over it was
    # confirmed live as the single largest disk-I/O query in the project,
    # capable of running 60-90s+ and exhausting the connection pool under
    # real traffic. market_position_state is bounded by the number of
    # DISTINCT markets ever traded by a tracked wallet, not by trade count --
    # record_contribution inserts a row (resolved=false) on first contact,
    # and this function flips it to resolved=true once closed below, so it
    # never needs to be rescanned again.
    rows = db.fetchall('''SELECT mps.condition_id, mps.outcome, o.slug
        FROM market_position_state mps
        JOIN opportunities o ON o.condition_id = mps.condition_id AND o.outcome = mps.outcome
        WHERE NOT mps.resolved''')

    distinct_slugs = list({slug for _, _, slug in rows})
    # One HTTP call per distinct slug — confirmed live this backlog can be
    # 300 distinct slugs at once, and doing these sequentially (as this
    # function used to) could take minutes for a single pass, leaving
    # already-resolved markets showing stale data the whole time. These are
    # independent, I/O-bound calls, so they parallelize cleanly.
    slug_results = {}
    with ThreadPoolExecutor(max_workers=10) as pool:
        futures = {pool.submit(check_market_closed, slug): slug for slug in distinct_slugs}
        for fut in futures:
            slug_results[futures[fut]] = fut.result()

    closed_count = 0
    for condition_id, outcome, slug in rows:
        result = slug_results.get(slug)
        if result is None:
            continue  # still open
        won = result.get(outcome)
        now = datetime.now(timezone.utc)

        # Consecutive sweep calls can overlap if one is still waiting on
        # slow/flaky gamma-api responses when the next 5-minute tick fires —
        # confirmed live via a dev dry-run. Both would see this pair as a
        # candidate before either closes it. The market_closed guard below
        # (matching the SELECT above) makes a second/racing attempt a true
        # no-op (rowcount=0) instead of re-matching the same already-closed
        # rows and double-counting closed/won/lost.
        def txn(conn, condition_id=condition_id, outcome=outcome, won=won, now=now):
            cur = conn.execute('''UPDATE opportunity_wallets SET market_closed=true, resolved_win=%s, resolved_ts=%s
                WHERE condition_id=%s AND outcome=%s AND exit_ts IS NULL
                    AND (market_closed IS NULL OR market_closed = false)''',
                (won, now, condition_id, outcome))
            n = cur.rowcount
            if n == 0:
                return 0
            # Flips this pair out of market_position_state's unresolved set
            # (see the candidate query above) so it's never rescanned by a
            # future sweep or startup rehydration. Upsert, not a plain
            # UPDATE -- a pair can reach here without ever having been
            # inserted by record_contribution if it predates this table's
            # backfill.
            conn.execute('''INSERT INTO market_position_state (condition_id, outcome, resolved)
                VALUES (%s,%s,true) ON CONFLICT (condition_id, outcome) DO UPDATE SET resolved = true''',
                (condition_id, outcome))
            # Resolution is exactly the event that moves a pair from profit
            # bot's "open picks" bucket to its "resolved" bucket — mark it
            # dirty so refresh_profit_bot re-evaluates both. See
            # profit_bot_dirty.
            conn.execute('''INSERT INTO profit_bot_dirty (condition_id, outcome)
                VALUES (%s,%s) ON CONFLICT DO NOTHING''', (condition_id, outcome))
            # Mark-to-market (both the trade-tick and price_change paths) only
            # ever runs while a market is still actively trading — once it
            # resolves, no more WS events for it arrive, so latest_price was
            # freezing at whatever it happened to be right before resolution
            # instead of snapping to the real final price. Confirmed live: a
            # market that resolved Under=$0 was still showing 16c on the
            # Signals page because nothing ever wrote the resolved price.
            if won is not None:
                conn.execute('UPDATE opportunities SET latest_price=%s WHERE condition_id=%s AND outcome=%s',
                           (1.0 if won else 0.0, condition_id, outcome))
            # record_exit's WHERE exit_ts IS NULL and this sweep's identical
            # filter are mutually exclusive by construction, so the market's
            # entire currently-open set is exactly what's being closed in
            # this batch — the current open_shares_sum/open_invested_usd
            # values themselves ARE the batch aggregate, no extra query
            # needed beyond fetching them once to compute the delta.
            stat_row = conn.execute('''SELECT open_shares_sum, open_invested_usd FROM opportunity_stats
                WHERE condition_id=%s AND outcome=%s''', (condition_id, outcome)).fetchone()
            open_shares, open_invested = stat_row if stat_row else (0, 0)
            if won is True:
                realized_delta = float(open_shares) - float(open_invested)
                won_inc, lost_inc = n, 0
            elif won is False:
                realized_delta = -float(open_invested)
                won_inc, lost_inc = 0, n
            else:
                # Ambiguous resolution (gamma-api couldn't determine a
                # winner) — a wash, not a loss, consistent with won/lost
                # already counting it as neither.
                realized_delta = 0.0
                won_inc, lost_inc = 0, 0
            conn.execute('''INSERT INTO opportunity_stats
                    (condition_id, outcome, closed, won, lost, realized_profit, open_shares_sum, open_invested_usd, updated_at)
                VALUES (%s,%s,%s,%s,%s,%s,0,0,%s)
                ON CONFLICT (condition_id, outcome) DO UPDATE SET
                    closed = opportunity_stats.closed + %s,
                    won = opportunity_stats.won + %s,
                    lost = opportunity_stats.lost + %s,
                    realized_profit = opportunity_stats.realized_profit + %s,
                    open_shares_sum = 0, open_invested_usd = 0, updated_at = %s''',
                (condition_id, outcome, n, won_inc, lost_inc, realized_delta, now,
                 n, won_inc, lost_inc, realized_delta, now))
            return n

        with price_write_locks.hold([(condition_id, outcome)]):
            n = db.run_transaction(txn)
            if n and won is not None:
                pending_prices.discard((condition_id, outcome))
                with state_lock:
                    resolved_markets.add((condition_id, outcome))
                mark_opportunity_dirty(condition_id, outcome)
        if n:
            closed_count += 1
    if closed_count:
        print(f'  [resolved] {closed_count} market/outcome pairs closed out (positions settled by resolution, not a sale)')


def parse_trade_ts(item):
    """Every last_trade_price WS event carries its own timestamp (ms since
    epoch) — confirmed live via a raw message dump. Using it instead of
    datetime.now() means a trade that sat queued behind an RPC-bound
    backlog is stored with the time it actually happened, not the time we
    got around to processing it. A market that traded at 58c 40 minutes
    ago and has since moved to 91c should show "40m ago", not "just now" —
    confirmed live: exactly this made a real, moved-on price look current.
    Falls back to processing time if the field is ever missing/malformed."""
    raw = item.get('timestamp')
    try:
        return datetime.fromtimestamp(int(raw) / 1000, tz=timezone.utc)
    except (TypeError, ValueError):
        return datetime.now(timezone.utc)


def record_ticker_trade(conn, info, usd, price, side, tx_hash, trade_ts):
    """Inserted immediately on a big-enough trade, BEFORE on-chain wallet
    resolution — this is what makes the ticker sub-second instead of waiting
    on an RPC round trip like the roster-matched signals do. Takes an
    already-open connection — see record_tier_crossed above."""
    # No RETURNING/return value here — update_ticker_wallet matches by
    # tx_hash, not a ticker_id threaded back through the caller.
    conn.execute('''INSERT INTO ticker
        (condition_id, outcome, slug, title, usd, price, side, tx_hash, wallet, roster_tagged, ts, epoch)
        VALUES (%s,%s,%s,%s,%s,%s,%s,%s,NULL,false,%s,%s)''',
        (info['conditionId'], info['outcome'], info['slug'], info['title'],
         usd, price, side, tx_hash, trade_ts, trade_ts.timestamp()))


def update_ticker_wallet(conn, tx_hash, wallet, wallet_name, roster_tagged, category):
    """Takes an already-open connection — see record_tier_crossed above."""
    # Matched by tx_hash (+ still-unresolved guard) rather than the
    # ticker_id record_ticker_trade returns — simpler than threading that
    # id all the way through process_trade, and just as correct since a
    # tx_hash only ever gets one ticker row.
    conn.execute('''UPDATE ticker SET wallet=%s, wallet_name=%s, roster_tagged=%s, category=%s
        WHERE tx_hash=%s AND wallet IS NULL''',
                (wallet, wallet_name, bool(roster_tagged), category, tx_hash))


def prune_ticker(db):
    cutoff = time.time() - TICKER_RETENTION_SECONDS
    db.execute('DELETE FROM ticker WHERE epoch < %s', (cutoff,))


# ---------------- signal processing ----------------

last_mtm_update = {}  # (conditionId, outcome) -> unix time of last mark-to-market write
pending_prices = PendingPrices()
# Serialize quote batches with direct fill/settlement price writes so an
# older queued quote cannot land after a newer fill or final settlement.
price_write_locks = MarketLocks()
PRICE_FLUSH_SECONDS = 1
PRICE_BATCH_ROWS = 200
MTM_THROTTLE_SECONDS = 15  # price_change fires far more often than trades — measured live:
# 490 price_change events vs 0 last_trade_price events in 20s for one token during an active
# game. The original ask was "stale for minutes/forever", not sub-second freshness — 15s
# is still a massive improvement while keeping write/executor volume sane across the full
# tracked set (after rehydrating tiers_hit at startup, that's every already-tracked market,
# not just ones with fresh activity since the last restart — a much bigger multiplier than
# when this was first tuned against a single token).
MTM_MAX_TRADE_AGE_SECONDS = 60  # a fill older than this (backlog replay) never moves latest_price


def filter_price_changes(keyed_token_info, item):
    """Cheap, synchronous, no I/O — runs inline in the main WS-receiving loop
    rather than going through the executor, because after rehydrating
    tiers_hit at startup (see main()) this runs against every tracked market
    at once, not just ones with fresh activity since the last restart. With
    ~1400 tracked markets live, submitting every single price_change event to
    the executor before even checking the throttle was flooding it — moved
    the filtering here so only events that actually pass the throttle (and
    so need a real DB write) ever reach the thread pool. Returns a list of
    (condition_id, outcome, mid_price) tuples ready to write."""
    now = time.time()
    updates = []
    for change in item.get('price_changes', []):
        tid = change.get('asset_id')
        info = keyed_token_info.get(tid)
        if not info:
            continue
        key = (info['conditionId'], info['outcome'])
        if key not in tiers_hit or key in resolved_markets:
            continue
        try:
            best_bid = float(change['best_bid'])
            best_ask = float(change['best_ask'])
        except (KeyError, TypeError, ValueError):
            continue
        if best_bid <= 0 or best_ask <= 0:
            continue
        if now - last_mtm_update.get(key, 0) < MTM_THROTTLE_SECONDS:
            continue
        last_mtm_update[key] = now
        updates.append((key[0], key[1], (best_bid + best_ask) / 2))
    return updates


def write_price_updates(db, updates):
    """One statement/commit for a bounded batch instead of one per market.

    Only current quotes are coalesced; fills and position calculations still
    use their original trade prices and timestamps.
    """
    if not updates:
        return
    placeholders = ','.join(['(%s::text,%s::text,%s::numeric)'] * len(updates))
    db.execute(f'''UPDATE opportunities AS o SET latest_price = v.price
        FROM (VALUES {placeholders}) AS v(condition_id, outcome, price)
        WHERE o.condition_id = v.condition_id AND o.outcome = v.outcome
          AND o.latest_price IS DISTINCT FROM v.price''',
        [value for row in updates for value in row])
    for condition_id, outcome, _ in updates:
        mark_opportunity_dirty(condition_id, outcome)


def flush_pending_prices(db):
    updates = pending_prices.take(PRICE_BATCH_ROWS)
    with price_write_locks.hold([row[:2] for row in updates]):
        updates = pending_prices.current(updates)
        with state_lock:
            settled = [row for row in updates if row[:2] in resolved_markets]
        pending_prices.acknowledge(settled)
        updates = [row for row in updates if row not in settled]
        try:
            write_price_updates(db, updates)
            pending_prices.acknowledge(updates)
        except Exception:
            pending_prices.restore(updates)
            raise


# ---------------- realtime broadcast (opportunities only) ----------------
# opportunities' mark-to-market price ticks land continuously across ~1,400
# tracked markets — postgres_changes fires one message per row write with no
# way to batch, so that volume alone was blowing through the Realtime quota
# (worse, tripled by 3 separate frontend subscriptions before the shared-
# channel fix). Every write path touching `opportunities` stages a key here
# instead, and one background flush turns however many piled up into a
# batched broadcast — see main()'s BROADCAST_INTERVAL_SECONDS check.
#
# ticker was originally swept into this same batched design too, but its
# volume (~1 trade/sec, one subscriber, already merged in place rather than
# refetched) was never actually a quota problem — batching it just added a
# ~5s delay to what used to be an instant feed for no real benefit, so it's
# back on a plain postgres_changes subscription (see SignalsDemo.tsx).
MAX_BROADCAST_BATCH_ROWS = 200  # caps flush_dirty_broadcast's payload size — a flush
# after a large burst (e.g. catching up post-reconnect) used to try to bundle every
# dirty key into one message; Realtime's broadcast REST endpoint rejects oversized
# payloads with a 422, which then just silently dropped that flush's updates
# entirely. Capping means a big burst spreads over a few extra 5s cycles instead
# of failing outright — leftover keys stay dirty and get picked up next flush.

_dirty_lock = threading.Lock()
_dirty_ticker_wallets = set()


def flush_discover(db):
    # Only signal after commit. A private empty hint lets ticker RLS remain
    # authoritative and coalesces all eligible trades in this five-second batch.
    with _dirty_lock:
        wallets = list(_dirty_ticker_wallets)
        _dirty_ticker_wallets.clear()
    if not wallets:
        return
    try:
        db.execute("""select realtime.send('{}'::jsonb, 'refresh', 'discover-feed', true)
            where exists (select 1 from public.discover_traders where wallet = any(%s))""",
                   (wallets,))
    except Exception as exc:
        # Do not block opportunity delivery. The UI also reconciles via polling.
        print(f'[discover] refresh failed: {type(exc).__name__}', flush=True)



_dirty_opportunities = set()  # {(condition_id, outcome)} touched since the last flush


def mark_opportunity_dirty(condition_id, outcome):
    with _dirty_lock:
        _dirty_opportunities.add((condition_id, outcome))
    with state_lock:
        stats['old_message_estimate'] += 3  # HomePage + Terminal + SignalsDemo each had their own postgres_changes subscription


def broadcast_send(topic, event, payload):
    """POSTs one Realtime broadcast message via Supabase's REST broadcast
    endpoint — avoids holding open a websocket from this synchronous
    script just to publish. VITE_SUPABASE_URL/ANON_KEY (loaded by
    load_env()) already resolve to whichever project DATABASE_URL points
    at, same as the frontend's own env pair."""
    url = os.environ['VITE_SUPABASE_URL'].rstrip('/') + '/realtime/v1/api/broadcast'
    key = os.environ['VITE_SUPABASE_ANON_KEY']
    body = json.dumps({'messages': [{'topic': topic, 'event': event, 'payload': payload, 'private': False}]},
                       default=str).encode()
    req = urllib.request.Request(url, data=body, method='POST', headers={
        'Content-Type': 'application/json', 'apikey': key, 'Authorization': f'Bearer {key}',
    })
    try:
        urllib.request.urlopen(req, timeout=10).read()
        with state_lock:
            stats['broadcast_sends'] += 1
    except urllib.error.URLError as e:
        print(f'  [broadcast] failed to send {topic}/{event}: {e}')


def flush_dirty_broadcast(db):
    """Runs every BROADCAST_INTERVAL_SECONDS from the main loop (see
    main()) — bundles whatever opportunities rows changed since the last
    flush into at most one size-capped broadcast message, instead of each
    individual write triggering its own delivery."""
    with _dirty_lock:
        opp_keys = list(_dirty_opportunities)[:MAX_BROADCAST_BATCH_ROWS]
        for k in opp_keys:
            _dirty_opportunities.discard(k)

    flush_discover(db)
    if opp_keys:
        placeholders = ','.join(['(%s,%s)'] * len(opp_keys))
        params = [v for pair in opp_keys for v in pair]
        with db.pool.connection() as conn:
            with conn.cursor(row_factory=dict_row) as cur:
                cur.execute(f'SELECT * FROM opportunities_live WHERE (condition_id, outcome) IN ({placeholders})', params)
                rows = cur.fetchall()
            conn.commit()
        broadcast_send('opportunities-batch', 'update', {'rows': rows})


def process_trade(db, keyed_token_info, tid, price, size, side, tx_hash, wallet, roster, wallet_names, trade_ts, record_ticker=True):
    """Single combined path — a same-day attempt to split this into a fast
    (ticker/mark-to-market) and slow (RPC-bound wallet resolution) pool on
    two separate executors made things measurably worse, not better, and
    was reverted. Root cause, confirmed live: every DB write in this file,
    on either pool, still serialized through one shared psycopg connection
    guarded by one Python lock — concentrating the very high aggregate
    volume of write_price_updates onto its own small pool created worse
    lock contention than spreading it across the original 16-worker pool.
    trades_seen (the fast path's own counter) stayed flat while
    roster_matches (the slow path) kept climbing normally, proving the
    fast pool was lock-starved, not understaffed. The actual fix (this
    file's Database class) is a real connection pool, so concurrent DB
    writes execute concurrently at the Postgres level instead of being
    serialized through Python — the module-level `state_lock` below now
    only protects in-memory state, never a DB call.

    `wallet` is now passed in directly (2026-08-26 — see onchain_fills /
    poll_onchain_fills) rather than resolved here via resolve_trade_wallet.
    A single on-chain OrderFilled log settles a swap between exactly two
    parties, and the raw log alone tells us BOTH of their actions
    unambiguously — whoever received tokenId just bought it, whoever gave
    it up just sold it — so poll_onchain_fills calls this twice per fill,
    once per party, each with that party's own correct wallet+side. No
    trade-history lookup needed to tell buy from sell; it's just which end
    of the same swap this wallet was on.

    `record_ticker` gates the ticker/mark-to-market writes so they only
    happen on ONE of the two per-fill calls, not both — confirmed live
    (2026-08-26) that letting both calls write ticker broke
    update_ticker_wallet's own documented assumption ("a tx_hash only ever
    gets one ticker row"): with two rows sharing one tx_hash, whichever
    call's `WHERE tx_hash=... AND wallet IS NULL` ran first matched BOTH
    rows, silently overwriting the other party's row with its own wallet —
    every ticker entry for a fill showed the same trader on both the BUY
    and SELL line. Roster-matching (is this wallet one we track, did they
    enter or exit) still runs independently for both parties either way —
    only the ticker feed itself is per-fill, not per-party.

    All of this trade's writes now go through ONE db.run_transaction call
    (2026-10-16) — previously the ticker insert, price update, ticker-wallet
    update, contribution/exit, and touch_tracked_wallet were each their own
    top-level db call, each its own network round trip to the database,
    even though they all belong to the same trade. Confirmed live that this
    was the dominant cost in avg_process_trade_ms (~45ms per round trip,
    cross-cloud). Non-DB work (wallet-name/category lookups, roster
    membership, the in-memory conviction/tier-crossing bookkeeping) stays
    outside the transaction and runs exactly once — only the actual DB
    writes are inside the retried unit, so a rare deadlock retry re-sends
    the same writes from a clean slate (safe: nothing here is non-
    idempotent across a full rollback) at the cost of a possible duplicate
    log line, not duplicated DB state or double-counted in-memory trackers."""
    if side not in ('BUY', 'SELL') or not tx_hash:
        return
    info = keyed_token_info.get(tid)
    if not info:
        return
    with state_lock:
        stats['trades_seen'] += 1

    usd = (float(price) if price else 0) * (float(size) if size else 0)
    key_probe = (info['conditionId'], info['outcome'])

    # Everything below that depends on usd>0 (wallet identity, roster
    # membership, conviction/tier-crossing bookkeeping) is resolved here,
    # once, outside the transaction — see this function's docstring for why.
    wallet_name = None
    # Snapshot membership under the same lock used by configuration updates.
    with state_lock:
        is_roster_wallet = bool(usd > 0 and wallet and wallet in roster)
        needs_price = bool(record_ticker and price and float(price) > 0
                           and key_probe in tiers_hit and key_probe not in resolved_markets)
    # Mark-to-market goes through the batched price flush, not this trade's
    # transaction. A tracked market with heavy bot churn used to open one
    # transaction per tiny fill just to rewrite the same latest_price row,
    # which capped that market's lane below its arrival rate (2026-11-05: a
    # 16h, 119k-fill backlog on one market). Fills replayed from a backlog
    # are skipped here: their price is hours stale and the live quote feed
    # already keeps latest_price current.
    if needs_price and time.time() - trade_ts.timestamp() <= MTM_MAX_TRADE_AGE_SECONDS:
        last_mtm_update[key_probe] = time.time()
        pending_prices.stage([(key_probe[0], key_probe[1], float(price))])
    needs_ticker = bool(record_ticker and usd >= TICKER_MIN_USD)
    if not (is_roster_wallet or needs_ticker):
        return  # No persistent effects: avoid HTTP lookups and an empty transaction.
    is_first_ever = False
    newly_crossed = []
    distinct_wallets = set()
    total_usd = 0.0

    if usd > 0:
        wallet_name = wallet_names.get(wallet) if wallet else None
        if (is_roster_wallet or needs_ticker) and wallet and not wallet_name:
            if wallet in live_profile_cache:
                wallet_name = live_profile_cache[wallet]
                with state_lock:
                    stats['profile_fetch_cache_hits'] += 1
            else:
                _t0 = time.time()
                wallet_name = fetch_live_profile_name(wallet)  # not in our local 261k dataset — try live, covers anyone with a profile
                live_profile_cache[wallet] = wallet_name
                with state_lock:
                    stats['profile_fetch_count'] += 1
                    stats['profile_fetch_ms'] += (time.time() - _t0) * 1000

        if is_roster_wallet:
            with state_lock:
                stats['roster_matches'] += 1
            if side == 'BUY':
                trade_epoch = trade_ts.timestamp()
                with state_lock:
                    bucket = conviction[key_probe]
                    already_hit = tiers_hit[key_probe]
                    is_first_ever = len(bucket) == 0 and SOLO_TIER not in already_hit
                    bucket.append((trade_epoch, wallet, usd, float(price)))
                    cutoff = trade_epoch - CONVICTION_WINDOW_SECONDS
                    while bucket and bucket[0][0] < cutoff:
                        bucket.pop(0)
                    distinct_wallets = {w for _, w, _, _ in bucket}
                    total_usd = sum(u for _, _, u, _ in bucket)
                    newly_crossed = [t for t in TIERS if total_usd >= t and t not in already_hit]
                    for t in newly_crossed:
                        already_hit.add(t)
                    if is_first_ever:
                        already_hit.add(SOLO_TIER)

    def txn(conn):
        # Ticker: fires on size alone, immediately, before any RPC wait — this is
        # what makes it sub-second instead of gated on wallet resolution.
        if record_ticker and usd >= TICKER_MIN_USD:
            record_ticker_trade(conn, info, usd, float(price) if price else 0, side, tx_hash, trade_ts)
            with state_lock:
                stats['ticker_trades'] += 1

        # Mark-to-market (latest_price) is staged above for the batched
        # flush_pending_prices write instead of being written here.

        if usd <= 0:
            return

        if record_ticker and usd >= TICKER_MIN_USD:
            category = fetch_event_category(info.get('eventId'))
            update_ticker_wallet(conn, tx_hash, wallet, wallet_name, is_roster_wallet, category)

        if not is_roster_wallet:
            return

        if side == 'SELL':
            result = record_exit(conn, info['conditionId'], info['outcome'], wallet, float(price), usd, trade_ts)
            touch_tracked_wallet(conn, wallet)
            if result:
                hold_seconds, is_scalp = result
                who = wallet_name or f'{wallet[:10]}…'
                if is_scalp:
                    print(f'  [scalp] {info["title"]!r} -> {info["outcome"]}  {who} bought+sold within {hold_seconds/60:.0f}m — sold ${usd:,.0f}')
                else:
                    held = f'{hold_seconds/3600:.1f}h' if hold_seconds < 86400 else f'{hold_seconds/86400:.1f}d'
                    print(f'  [exit] {info["title"]!r} -> {info["outcome"]}  {who} sold ${usd:,.0f} after holding {held}')
            return

        record_contribution(conn, key_probe[0], key_probe[1], wallet, wallet_name, usd, float(price), trade_ts)
        touch_tracked_wallet(conn, wallet)
        meta_lookup = {key_probe: info}
        if is_first_ever:
            record_tier_crossed(conn, key_probe[0], key_probe[1], meta_lookup, usd, SOLO_TIER, 1, float(price), trade_ts)
            who = wallet_name or f'{wallet[:10]}…'
            print(f'  [solo pick] {info["title"]!r} -> {info["outcome"]}  {who} bought ${usd:,.0f}')
        for t in newly_crossed:
            record_tier_crossed(conn, key_probe[0], key_probe[1], meta_lookup, total_usd, t, len(distinct_wallets), float(price), trade_ts)
            print(f'  [OPPORTUNITY] {info["title"]!r} -> {info["outcome"]}  '
                  f'${total_usd:,.0f} from {len(distinct_wallets)} roster wallets (crossed ${t:,} tier)')

    db.run_transaction(txn)
    if needs_ticker and wallet:
        with _dirty_lock:
            _dirty_ticker_wallets.add(wallet)


def process_trade_timed(*args, **kwargs):
    """Thin timing wrapper (2026-08-26) around process_trade, submitted to
    the executor instead of process_trade directly — lets us measure real
    end-to-end per-call duration under load without threading a timer
    through process_trade's several early-return points."""
    _t0 = time.time()
    try:
        process_trade(*args, **kwargs)
    finally:
        with state_lock:
            stats['process_trade_count'] += 1
            stats['process_trade_ms'] += (time.time() - _t0) * 1000


ONCHAIN_FILLS_RETENTION_SECONDS = 3600  # processed rows are only ever a debugging aid — prune like ticker
ONCHAIN_EXCHANGES = [
    '0xe2222d279d744050d28e00520010520000310f59',  # Neg Risk CTF Exchange V2
    '0xe111180000d2663c0091e4f400237545b87b996b',  # CTF Exchange V2 (regular)
]
ONCHAIN_RPC_POLL_SECONDS = 5  # Polygon's ~2s block time -> 2-3 blocks/poll, comfortably
# inside every free RPC's eth_getLogs block-range limit even under provider lag.

_last_onchain_block = {'n': None}       # module state — last block height already scanned
_onchain_fetch_in_flight = {'v': False}  # guards against an overlapping fetch if RPC calls
                                          # run long enough to still be in flight next tick


def _rpc_call(method, params, retries=2):
    """Same RPC_PROVIDERS fallback pattern as resolve_tx_sender/resolve_trade_wallet."""
    body = json.dumps({'jsonrpc': '2.0', 'id': 1, 'method': method, 'params': params}).encode()
    for attempt in range(retries):
        for rpc in RPC_PROVIDERS:
            try:
                req = urllib.request.Request(rpc, data=body, headers={'Content-Type': 'application/json', **UA})
                with urllib.request.urlopen(req, timeout=8) as r:
                    res = json.load(r)
                if 'result' in res:
                    return res['result']
            except Exception:
                continue
        if attempt < retries - 1:
            time.sleep(0.5)
    return None


def _decode_order_filled_amounts(log):
    """Same shape as _decode_order_filled above, extended with the two
    amount fields (words[2]/words[3]) that resolve_trade_wallet never
    needed — mirrors the now-retired supabase/functions/alchemy-webhook's
    decodeOrderFilled. That webhook was matching/delivering every OrderFilled
    on both exchanges platform-wide (not just roster trades), which measured
    out to ~5B compute units/month on Alchemy's free-tier meter (confirmed
    live 2026-08-26 by extrapolating onchain_fills' real insert rate) — this
    gets identical data via eth_getLogs against free public RPCs for $0."""
    maker = '0x' + log['topics'][2][-40:]
    taker = '0x' + log['topics'][3][-40:]
    data = log['data'][2:]
    words = [data[i:i + 64] for i in range(0, len(data), 64)]
    if len(words) < 4:
        return None
    return {
        'maker': maker.lower(),
        'taker': taker.lower(),
        'side': int(words[0], 16),
        'token_id': str(int(words[1], 16)),
        'maker_amount_filled': str(int(words[2], 16)),
        'taker_amount_filled': str(int(words[3], 16)),
    }


def fetch_onchain_fills_via_rpc(db):
    """Polls eth_getLogs for new OrderFilled events on both exchange
    contracts since the last scanned block and queues them into
    onchain_fills — replaces the Alchemy webhook as this table's writer.
    poll_onchain_fills() below is unchanged: it only drains whatever's in
    the table, indifferent to how each row got there."""
    with state_lock:
        if _onchain_fetch_in_flight['v']:
            return
        _onchain_fetch_in_flight['v'] = True
    try:
        latest_hex = _rpc_call('eth_blockNumber', [])
        if latest_hex is None:
            with state_lock:
                stats['rpc_failures'] += 1
            return
        latest = int(latest_hex, 16)

        if _last_onchain_block['n'] is None:
            # First tick this process — start a few blocks back rather than
            # exactly "latest", so a fill landing between this blockNumber
            # call and the first real scan below isn't silently skipped.
            _last_onchain_block['n'] = latest - 5
            return

        from_block = _last_onchain_block['n'] + 1
        if from_block > latest:
            return  # no new blocks since last tick

        # Clamp an unbounded gap (e.g. after a long RPC outage) instead of
        # ever requesting a range a free provider would reject outright —
        # a small silent gap in that pathological case beats getting stuck
        # retrying the same oversized range forever.
        if latest - from_block > 2000:
            from_block = latest - 2000

        logs = _rpc_call('eth_getLogs', [{
            'fromBlock': hex(from_block),
            'toBlock': hex(latest),
            'address': ONCHAIN_EXCHANGES,
            'topics': [ORDER_FILLED_TOPIC],
        }])
        if logs is None:
            with state_lock:
                stats['rpc_failures'] += 1
            return  # leave _last_onchain_block where it was — retry this exact range next tick

        _last_onchain_block['n'] = latest
        if not logs:
            return

        # One eth_getBlockByNumber per unique block in this batch (header
        # only, no tx list) for a real timestamp instead of guessing — poll
        # cadence keeps this to at most a couple of extra calls per tick,
        # free on every public RPC.
        block_ts = {}
        for bn in sorted({lg['blockNumber'] for lg in logs}):
            blk = _rpc_call('eth_getBlockByNumber', [bn, False])
            if blk and blk.get('timestamp'):
                block_ts[bn] = datetime.fromtimestamp(int(blk['timestamp'], 16), tz=timezone.utc)

        rows = []
        for lg in logs:
            topics = lg.get('topics') or []
            if len(topics) != 4 or topics[0] != ORDER_FILLED_TOPIC:
                continue
            decoded = _decode_order_filled_amounts(lg)
            if not decoded:
                continue
            ts = block_ts.get(lg['blockNumber'], datetime.now(timezone.utc))
            rows.append((
                lg['transactionHash'], int(lg['logIndex'], 16),
                decoded['maker'], decoded['taker'], decoded['side'], decoded['token_id'],
                decoded['maker_amount_filled'], decoded['taker_amount_filled'], ts,
            ))
        if not rows:
            return

        inserted = db.executemany('''
            INSERT INTO onchain_fills
                (tx_hash, log_index, maker, taker, side, token_id, maker_amount_filled, taker_amount_filled, block_timestamp)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)
            ON CONFLICT (tx_hash, log_index) DO NOTHING
        ''', rows)
        with state_lock:
            stats['onchain_fills_received'] += max(0, inserted)
    finally:
        with state_lock:
            _onchain_fetch_in_flight['v'] = False


def prune_onchain_fills(db):
    # received_at is timestamptz — compare directly against a timestamptz
    # cutoff rather than EXTRACT(EPOCH FROM received_at) < %s (a numeric
    # cutoff), which isn't sargable: Postgres can't use an index on
    # received_at when the column is wrapped in a function, so this was a
    # full table scan on every call. See
    # onchain_fills_unprocessed_received_at_idx.
    cutoff = datetime.now(timezone.utc) - timedelta(seconds=ONCHAIN_FILLS_RETENTION_SECONDS)
    db.execute('DELETE FROM onchain_fills WHERE processed = true AND received_at < %s', (cutoff,))


class FillAdmission:
    """Single-dispatcher state; deferred tokens stay durable and ordered."""
    def __init__(self):
        self.blocked = set()
        self.pending_ack = []
        self.rejections = 0

    def acknowledge(self, db):
        if self.pending_ack:
            db.execute('UPDATE onchain_fills SET processed = true WHERE id = ANY(%s)',
                       (self.pending_ack,))
            self.pending_ack = []


def poll_onchain_fills(db, keyed_token_info, roster, wallet_names, executor, trade_db=None, admission=None):
    """Replaces the old last_trade_price WebSocket branch as the source of
    trade discovery (see the 2026-08-26 investigation: that path measured a
    60% miss rate on rapid trade bursts even on actively-watched markets).
    fetch_onchain_fills_via_rpc() above decodes Polymarket's on-chain
    OrderFilled logs and queues them here (formerly the Alchemy webhook's
    job — moved off Alchemy 2026-08-26 after its free-tier compute-unit
    meter turned out to cost ~$2k/month at real platform-wide trade volume);
    this just turns each queued fill into the same process_trade() calls
    the WS path used to make.

    A single OrderFilled log settles a swap between exactly two parties —
    the raw log alone tells us BOTH of their actions unambiguously
    (confirmed live against real trades on 2026-08-26): whoever received
    tokenId just bought it, whoever gave it up just sold it. No lookup
    against our own trade history needed to classify buy vs. sell, unlike
    an earlier draft of this approach assumed — this fires process_trade
    twice per fill, once per party, each with that party's own correct
    wallet+side, rather than trying to infer direction from prior state.

    Price/size math verified live against Polymarket's own reported values
    for a real fill on 2026-08-26 (matched to the cent): USDC.e and
    Polymarket's outcome tokens are both 6-decimal, and which raw amount is
    USDC vs. outcome-token flips with `side` — maker_amount_filled is the
    USDC leg when the maker's order was a BUY (side=0), and the
    outcome-token leg when it was a SELL (side=1); taker_amount_filled is
    always the other leg.
    """
    admission = admission if admission is not None else FillAdmission()
    # Retry only the acknowledgement after an UPDATE failure. Resubmitting
    # already-dispatched fills would duplicate non-idempotent accounting.
    admission.acknowledge(db)
    admission.blocked = {token for token in admission.blocked if not executor.ready_to_resume(token)}
    limit = min(200, executor.available)
    if limit == 0:
        return  # Backpressure: leave work durable in onchain_fills.
    exclusion = ' AND NOT (token_id = ANY(%s))' if admission.blocked else ''
    params = (sorted(admission.blocked), limit) if admission.blocked else (limit,)
    rows = db.fetchall('''SELECT id, tx_hash, maker, taker, side, token_id,
            maker_amount_filled, taker_amount_filled, block_timestamp
        FROM onchain_fills WHERE processed = false''' + exclusion + ' ORDER BY id LIMIT %s', params)
    if not rows:
        return

    ids = admission.pending_ack
    for row_id, tx_hash, maker, taker, side, token_id, maker_amt, taker_amt, block_ts in rows:
        # Once a token is rejected, do not admit a later fill for it even
        # if its worker finishes during this batch. Retry its oldest first.
        if token_id in admission.blocked:
            continue
        if side == 0:  # maker's order was BUY -> maker pays USDC, receives the outcome token
            usdc_raw, token_raw = float(maker_amt), float(taker_amt)
        else:  # maker's order was SELL -> maker gives up the outcome token, receives USDC
            usdc_raw, token_raw = float(taker_amt), float(maker_amt)
        if token_raw <= 0:
            ids.append(row_id)
            continue
        price = usdc_raw / token_raw  # decimals cancel — both legs are 6-decimal
        size = token_raw / 1_000_000

        buyer, seller = (maker, taker) if side == 0 else (taker, maker)
        # record_ticker=True only on the first (buyer) call — see process_trade's
        # docstring: a tx_hash gets exactly one ticker row, and having both
        # calls write it broke that, corrupting which wallet showed on it.
        # Both parties run together, FIFO within this token's lane. Snapshot
        # metadata so a market-universe refresh cannot remove a queued fill's
        # lookup while it waits. Unknown tokens were already ignored by
        # process_trade; avoid allocating workers for those no-op calls.
        info = keyed_token_info.get(token_id)
        if info is None:
            ids.append(row_id)
            continue
        # A sub-ticker fill between two untracked wallets has no database or
        # HTTP effects (process_trade returns before its transaction, at most
        # staging a quote), so it skips the lane round trip and runs here.
        # Only while the token's lane is idle, so it can never overtake an
        # earlier fill of the same market. Without this, a bot-heavy market
        # drained at a few fills per poll (2026-11-05: 82k-fill backlog).
        with state_lock:
            tracked = buyer in roster or seller in roster
        if not tracked and price * size < TICKER_MIN_USD and not executor.pending_for(token_id):
            with state_lock:
                stats['process_trade_submitted'] += 2
            try:
                process_fill(trade_db or db, {token_id: info}, token_id, price, size, tx_hash,
                             buyer, seller, roster, wallet_names, block_ts)
            except Exception as exc:
                print(f'[trade-error] {exc!r}', flush=True)
            ids.append(row_id)
            continue
        try:
            executor.submit(token_id, process_fill, trade_db or db,
                            {token_id: info}, token_id, price, size, tx_hash,
                            buyer, seller, roster, wallet_names, block_ts)
        except LaneFullError:
            admission.blocked.add(token_id)
            admission.rejections += 1
            continue
        with state_lock:
            stats['process_trade_submitted'] += 2
        ids.append(row_id)

    # Existing acknowledgment semantics: processed means dispatched, not
    # committed. Do NOT add automatic replay here: contributions/exits are
    # not idempotent across a partially successful fill. See the deployment
    # notes in docs/live-processing.md before restarting a loaded service.
    admission.acknowledge(db)


def process_fill(db, token_info, token_id, price, size, tx_hash,
                 buyer, seller, roster, wallet_names, block_ts):
    # Attempt both sides even if one fails, matching the former independent
    # submissions. Report failures instead of hiding exceptions in Futures.
    errors = []
    for wallet, side, ticker in ((buyer, 'BUY', True), (seller, 'SELL', False)):
        try:
            process_trade_timed(db, token_info, token_id, price, size, side,
                                tx_hash, wallet, roster, wallet_names, block_ts, ticker)
        except Exception as exc:
            with state_lock:
                stats['trade_side_failures'] += 1
            errors.append(exc)
    if errors:
        raise RuntimeError(f'fill {tx_hash}: {errors!r}')


def report_pipeline_freshness(db):
    # Indexed first-row reads, not a full backlog COUNT on a busy database.
    pending = db.fetchone('''SELECT EXTRACT(EPOCH FROM (now() - block_timestamp))
        FROM onchain_fills WHERE processed = false ORDER BY id LIMIT 1''')
    ticker = db.fetchone('''SELECT EXTRACT(EPOCH FROM (now() - ts))
        FROM ticker ORDER BY epoch DESC LIMIT 1''')
    print(f'[freshness] oldest_unsubmitted_fill_seconds={float(pending[0]) if pending else 0:.1f} '
          f'newest_ticker_age_seconds={float(ticker[0]) if ticker else "unknown"}', flush=True)


# ---------------- health report (PostHog logs/events + dead-man ping) ----------------
# One line per minute that says whether the pipeline is actually advancing,
# judged on the WORST single market, not the overall feed: on 2026-11-04 one
# market sat 16h behind while the feed looked fresh. PostHog log alerts fire
# on `status=STALE`; HEALTHCHECK_PING_URL (healthchecks.io) is pinged only
# when nothing is stale, so a dead or frozen process alerts by going silent.
HEALTH_REPORT_SECONDS = 60
HEALTH_WARN_SECONDS = 5 * 60
HEALTH_STALE_SECONDS = 15 * 60
# Expected cadence per job; a job is stale when it hasn't succeeded (or has
# been running) for max(HEALTH_STALE_SECONDS, 3 intervals).
HEALTH_JOB_INTERVALS = {
    'fetch-fills': ONCHAIN_RPC_POLL_SECONDS, 'broadcast': BROADCAST_INTERVAL_SECONDS,
    'flush-prices': PRICE_FLUSH_SECONDS, 'leaderboard': LEADERBOARD_REFRESH_SECONDS,
    'opportunity-stats': AGGREGATE_REFRESH_SECONDS, 'trader-scores': TRADER_SCORES_REFRESH_SECONDS,
    'trader-open': TRADER_OPEN_REFRESH_SECONDS, 'insider-hits': INSIDER_HITS_REFRESH_SECONDS,
    'insider-alerts': INSIDER_ALERTS_REFRESH_SECONDS, 'experts': EXPERT_REFRESH_SECONDS,
    'resolve': 300, 'reconcile': RECONCILE_INTERVAL_SECONDS, 'bot-scan': BOT_SCAN_SECONDS,
}
POSTHOG_INGEST = 'https://us.i.posthog.com'
_started_at = time.time()


def _rss_mb():
    try:
        with open('/proc/self/status') as f:
            for line in f:
                if line.startswith('VmRSS:'):
                    return int(line.split()[1]) / 1024
    except OSError:
        pass
    return None


def _post_json(url, body, headers=None):
    req = urllib.request.Request(url, data=json.dumps(body).encode(), method='POST',
                                 headers={'Content-Type': 'application/json', **(headers or {})})
    with urllib.request.urlopen(req, timeout=5) as r:
        r.read()


def health_status(age, warn=HEALTH_WARN_SECONDS, stale=HEALTH_STALE_SECONDS):
    if age is None:
        return 'OK'
    return 'STALE' if age >= stale else 'WARN' if age >= warn else 'OK'


def worst_status(statuses):
    statuses = list(statuses)
    return 'STALE' if 'STALE' in statuses else 'WARN' if 'WARN' in statuses else 'OK'


# Everything else the product depends on, probed once a minute. Functions
# get OPTIONS (handled before any real work); any reply below 500 means the
# function is deployed and answering. Pages and APIs must return < 400.
_FN_HEADERS = {'apikey': PROD_SUPABASE_ANON_KEY, **UA}
SYSTEM_PROBES = [
    ('website', 'GET', 'https://visibletrader.com', UA, 400),
    ('app', 'GET', 'https://app.visibletrader.com', UA, 400),
    ('fn_checkout', 'OPTIONS', f'{PROD_SUPABASE_URL}/functions/v1/create-checkout-session', _FN_HEADERS, 500),
    ('fn_stripe_webhook', 'OPTIONS', f'{PROD_SUPABASE_URL}/functions/v1/stripe-webhook', _FN_HEADERS, 500),
    ('fn_wallet_search', 'OPTIONS', f'{PROD_SUPABASE_URL}/functions/v1/wallet-search', _FN_HEADERS, 500),
    ('polymarket_data', 'GET', 'https://data-api.polymarket.com/v2/leaderboard?limit=1', UA, 400),
    ('polymarket_gamma', 'GET', 'https://gamma-api.polymarket.com/markets?limit=1', UA, 400),
]
PROBE_TIMEOUT_SECONDS = 8
PROBE_WARN_MS = 3000
PROBE_FAILS_FOR_OUTAGE = 3
_probe_fail_streak = {}
PAYMENTS_WARN_SECONDS = 6 * 3600     # subscriptions normally change many times an hour
PAYMENTS_STALE_SECONDS = 24 * 3600


def _probe(method, url, headers, ok_below):
    t0 = time.time()
    try:
        with urllib.request.urlopen(urllib.request.Request(url, method=method, headers=headers),
                                    timeout=PROBE_TIMEOUT_SECONDS) as r:
            code = r.status
    except urllib.error.HTTPError as exc:
        code = exc.code
    except Exception:
        return 'STALE', None
    ms = round((time.time() - t0) * 1000)
    # 429 means the service is up and throttling us (this VM also calls
    # Polymarket heavily), not an outage.
    if code >= ok_below and code != 429:
        return 'STALE', ms
    return ('WARN' if ms > PROBE_WARN_MS else 'OK'), ms


def system_checks(db):
    """{name: (status, latency_ms or, for payments, seconds since the last
    subscription change)} for the database, payments, our pages and
    functions, and the Polymarket APIs. Never raises."""
    out = {}
    with ThreadPoolExecutor(max_workers=len(SYSTEM_PROBES), thread_name_prefix='probe') as pool:
        futures = {name: pool.submit(_probe, method, url, headers, ok_below)
                   for name, method, url, headers, ok_below in SYSTEM_PROBES}
        t0 = time.time()
        try:
            db.fetchone('SELECT 1')
            ms = round((time.time() - t0) * 1000)
            out['database'] = ('WARN' if ms > 1000 else 'OK', ms)
        except Exception:
            out['database'] = ('STALE', None)
        try:
            row = db.fetchone('SELECT EXTRACT(EPOCH FROM (now() - max(updated_at))) FROM subscriptions')
            age = float(row[0]) if row and row[0] is not None else None
            out['payments'] = (health_status(age, PAYMENTS_WARN_SECONDS, PAYMENTS_STALE_SECONDS),
                               round(age) if age is not None else None)
        except Exception:
            out['payments'] = ('STALE', None)
        for name, future in futures.items():
            check_status, ms = future.result()
            # One failed request is a blip; only PROBE_FAILS_FOR_OUTAGE in a
            # row (one per minute) counts as down.
            fails = _probe_fail_streak[name] = _probe_fail_streak.get(name, 0) + 1 if check_status == 'STALE' else 0
            if check_status == 'STALE' and fails < PROBE_FAILS_FOR_OUTAGE:
                check_status = 'OK'
            out[name] = (check_status, ms)
    return out


# Public status page rows (public_status / public_status_daily, read by
# visibletrader.com/status): plain-language components, each the worst of
# the internal checks behind it.
PUBLIC_COMPONENTS = [
    ('Website', ('website',)),
    ('App', ('app', 'database')),
    ('Live trade feed', ('feed', 'worst_market')),
    ('Trader data & leaderboards', ('core_jobs',)),
    ('Payments & checkout', ('fn_checkout', 'fn_stripe_webhook')),
    ('Wallet search', ('fn_wallet_search',)),
    ('Polymarket (upstream)', ('polymarket_data', 'polymarket_gamma')),
]
PUBLIC_STATE = {'OK': 'operational', 'WARN': 'degraded', 'STALE': 'outage'}
CUSTOMER_FACING_JOBS = {'leaderboard', 'trader-scores', 'trader-open', 'experts', 'insider-hits', 'opportunity-stats'}


def write_public_status(db, statuses):
    """statuses: {internal check name: OK/WARN/STALE}. One upsert for the
    current state and one for today's per-minute tally."""
    rows = []
    for component, names in PUBLIC_COMPONENTS:
        known = [statuses[n] for n in names if n in statuses]
        if known:
            rows.append((component, PUBLIC_STATE[worst_status(known)]))
    if not rows:
        return
    db.execute(f'''INSERT INTO public_status (component, status, updated_at)
        VALUES {','.join(['(%s, %s, now())'] * len(rows))}
        ON CONFLICT (component) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at''',
        [v for row in rows for v in row])
    db.execute(f'''INSERT INTO public_status_daily AS d (day, component, operational_minutes, degraded_minutes, outage_minutes)
        SELECT (now() AT TIME ZONE 'utc')::date, v.component,
               (v.status = 'operational')::int, (v.status = 'degraded')::int, (v.status = 'outage')::int
        FROM (VALUES {','.join(['(%s, %s)'] * len(rows))}) AS v(component, status)
        ON CONFLICT (day, component) DO UPDATE SET
            operational_minutes = d.operational_minutes + excluded.operational_minutes,
            degraded_minutes = d.degraded_minutes + excluded.degraded_minutes,
            outage_minutes = d.outage_minutes + excluded.outage_minutes''',
        [v for row in rows for v in row])
    # Same tally in 30-minute blocks: the page's last-24-hours bars.
    db.execute(f'''INSERT INTO public_status_intervals AS d (bucket, component, operational_minutes, degraded_minutes, outage_minutes)
        SELECT date_bin('30 minutes', now(), timestamptz '2000-01-01'), v.component,
               (v.status = 'operational')::int, (v.status = 'degraded')::int, (v.status = 'outage')::int
        FROM (VALUES {','.join(['(%s, %s)'] * len(rows))}) AS v(component, status)
        ON CONFLICT (bucket, component) DO UPDATE SET
            operational_minutes = d.operational_minutes + excluded.operational_minutes,
            degraded_minutes = d.degraded_minutes + excluded.degraded_minutes,
            outage_minutes = d.outage_minutes + excluded.outage_minutes''',
        [v for row in rows for v in row])
    db.execute("DELETE FROM public_status_intervals WHERE bucket < now() - interval '3 days'")


def report_health(db, pools):
    now = time.time()
    # Unprocessed rows are normally a few hundred; even a large backlog is
    # read through the partial index on processed = false.
    markets = db.fetchall('''SELECT token_id, EXTRACT(EPOCH FROM (now() - min(block_timestamp))), count(*)
        FROM onchain_fills WHERE processed = false GROUP BY token_id''')
    ticker = db.fetchone('SELECT EXTRACT(EPOCH FROM (now() - ts)) FROM ticker ORDER BY epoch DESC LIMIT 1')
    worst = max(markets, key=lambda m: m[1]) if markets else None
    worst_age = float(worst[1]) if worst else 0.0
    ticker_age = float(ticker[0]) if ticker else None
    stuck = [m for m in markets if float(m[1]) >= HEALTH_STALE_SECONDS]

    jobs, stale_jobs = {}, []
    for pool in pools:
        for name, s in pool.status().items():
            limit = max(HEALTH_STALE_SECONDS, 3 * HEALTH_JOB_INTERVALS.get(name, HEALTH_REPORT_SECONDS))
            since_ok = now - (s['ok'] or _started_at)
            running_for = now - s['started'] if s['running'] and s.get('started') else 0
            jobs[name] = round(since_ok)
            if name in HEALTH_JOB_INTERVALS and (since_ok > limit or running_for > limit):
                stale_jobs.append(name)

    with state_lock:
        watched = stats.get('watched_tokens')
    feed = 'STALE' if watched == 0 else health_status(ticker_age)  # listening to no markets = feed down
    checks = {'worst_market': health_status(worst_age), 'feed': feed,
              'jobs': 'STALE' if stale_jobs else 'OK'}
    # The public "Trader data & leaderboards" row: only jobs whose output
    # users see. A stale correction pass (reconcile) stays internal.
    core_jobs = 'STALE' if set(stale_jobs) & CUSTOMER_FACING_JOBS else 'OK'
    # `status` (logs, dead-man ping) covers only what this service itself
    # must keep advancing; an outside outage must not look like our crash.
    status = worst_status(checks.values())
    system = system_checks(db)
    system_status = worst_status([status, *(s for s, _ in system.values())])
    with state_lock:
        avg_ms = stats['process_trade_ms'] / stats['process_trade_count'] if stats['process_trade_count'] else 0
    fields = {
        'status': status, 'worst_market_backlog_seconds': round(worst_age),
        'worst_market_token': worst[0][:12] if worst else None,
        'worst_market_waiting_fills': int(worst[2]) if worst else 0,
        'stuck_markets': len(stuck), 'waiting_fills': sum(int(m[2]) for m in markets),
        'newest_ticker_age_seconds': round(ticker_age) if ticker_age is not None else None,
        'watched_tokens': watched,
        'stale_jobs': ','.join(sorted(stale_jobs)) or None,
        'avg_process_trade_ms': round(avg_ms, 1), 'rss_mb': round(_rss_mb() or 0),
        'roster_bots_excluded': len(excluded_bot_wallets(now)),
        'uptime_seconds': round(now - _started_at), 'host': socket.gethostname(),
        'system_status': system_status,
        'down_checks': ','.join(sorted(n for n, (s, _) in system.items() if s == 'STALE')) or None,
    }
    for name, (check_status, value) in system.items():
        fields[f'check_{name}'] = check_status
        if value is not None:  # payments reports seconds since the last change, the rest latency
            fields[f'check_{name}_seconds' if name == 'payments' else f'check_{name}_ms'] = value
    for name, check_status in checks.items():
        fields[f'check_{name}'] = check_status
    line = '[health] ' + ' '.join(f'{k}={v}' for k, v in fields.items() if v is not None)
    print(line, flush=True)
    try:
        write_public_status(db, {**checks, 'core_jobs': core_jobs, **{name: s for name, (s, _) in system.items()}})
    except Exception as exc:
        print(f'[health] public status write failed: {exc!r}', flush=True)

    token = os.environ.get('POSTHOG_PROJECT_TOKEN') or os.environ.get('VITE_POSTHOG_PROJECT_TOKEN')
    if token:
        attrs = [{'key': k, 'value': {'intValue': v} if isinstance(v, int) and not isinstance(v, bool)
                  else {'doubleValue': v} if isinstance(v, float) else {'stringValue': str(v)}}
                 for k, v in fields.items() if v is not None]
        try:
            _post_json(f'{POSTHOG_INGEST}/i/v1/logs', {'resourceLogs': [{
                'resource': {'attributes': [{'key': 'service.name', 'value': {'stringValue': 'live-signal-service'}}]},
                'scopeLogs': [{'scope': {'name': 'health'}, 'logRecords': [{
                    'timeUnixNano': str(int(now * 1e9)),
                    'severityText': 'ERROR' if status == 'STALE' else 'WARN' if status == 'WARN' else 'INFO',
                    'severityNumber': 17 if status == 'STALE' else 13 if status == 'WARN' else 9,
                    'body': {'stringValue': line}, 'attributes': attrs}]}]}]},
                headers={'Authorization': f'Bearer {token}'})
            _post_json(f'{POSTHOG_INGEST}/i/v0/e/', {
                'api_key': token, 'event': 'pipeline_health', 'distinct_id': 'live-signal-service',
                'properties': {**fields, 'job_seconds_since_ok': jobs, '$process_person_profile': False}})
        except Exception as exc:
            print(f'[health] posthog send failed: {exc!r}', flush=True)

    ping = os.environ.get('HEALTHCHECK_PING_URL')
    if ping and status != 'STALE':
        try:
            urllib.request.urlopen(ping, timeout=5).read()
        except Exception as exc:
            print(f'[health] dead-man ping failed: {exc!r}', flush=True)


# ---------------- main loop ----------------

def startup_read_with_retry(label, fn, attempts=6, essential=True):
    """Run an essential startup DB read, retrying on transient failure in
    process instead of letting the exception crash main() and trigger a
    systemd restart -> crash-loop.

    Confirmed live (2026-10-17): during a deploy, wallet_directory (607k
    rows, read in full by load_all_users to build the roster) was briefly
    contended by its external sync job -- a bare count(*) took 78s -- so the
    read exceeded the role's 2min statement_timeout and raised QueryCanceled.
    That crashed startup; systemd restarted; the next attempt hit the same
    contention; repeat. Each loop also hung ~30-60s tearing down the
    connection pool and re-attacked an already-loaded database, making the
    contention worse. The same read completes in ~3s once the contention
    clears, so simply waiting it out in-process -- holding the pool we
    already opened -- is strictly better than crash-looping.

    Backoff is capped so total wait is bounded. For an essential read
    (roster), exhausting all attempts re-raises so systemd can restart as a
    true last resort; for a non-essential one (e.g. mark-to-market
    rehydration, which self-heals as trades arrive), it logs and returns
    None so startup proceeds rather than blocking on a degraded-but-livable
    gap."""
    delay = 5
    for attempt in range(1, attempts + 1):
        try:
            return fn()
        except Exception as exc:
            if attempt == attempts:
                if essential:
                    print(f'[startup] {label} failed after {attempts} attempts ({exc!r}) -- '
                          f'giving up so systemd can restart.')
                    raise
                print(f'[startup] {label} failed after {attempts} attempts ({exc!r}) -- '
                      f'continuing without it (self-heals as trades arrive).')
                return None
            print(f'[startup] {label} attempt {attempt} failed ({exc!r}); retrying in {delay}s...')
            time.sleep(delay)
            delay = min(delay * 2, 60)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--roster-size', type=int, default=ROSTER_SIZE)
    ap.add_argument('--database-url', default=os.environ.get('DATABASE_URL'))
    ap.add_argument('--workers', type=int, default=24,
                    help='Trade worker lanes (default 24); other workloads have dedicated workers')
    ap.add_argument('--db-pool-size', type=int, default=32,
                    help='Total connection budget, including 8 reserved for non-trade work')
    ap.add_argument('--trade-queue-size', type=int, default=200,
                    help='Maximum in-memory fills; excess stays in onchain_fills')
    args = ap.parse_args()
    if args.workers < 1 or args.trade_queue_size < 1 or args.db_pool_size < 9:
        ap.error('workers/queue must be positive and db-pool-size must be at least 9')
    if not args.database_url:
        raise SystemExit('DATABASE_URL not set')

    # Separate connection pools reserve actual database access, not just
    # Python threads. Total stays at 32 by default, as on the existing VM.
    db = Database(args.database_url, pool_size=2)  # main-loop reads/config
    trade_db = Database(args.database_url, pool_size=args.db_pool_size - 8)
    price_db = Database(args.database_url, pool_size=1)
    delivery_db = Database(args.database_url, pool_size=1)
    ingestion_db = Database(args.database_url, pool_size=2)
    # maintenance_db carries every periodic aggregate/reconcile/sweep job.
    # These are the only queries in the service that touch whole tables, so
    # this is where an unbounded scan can run away -- cap every statement on
    # this pool at 60s (via SET LOCAL per transaction; see Database) so a
    # pathological maintenance query aborts instead of holding one of the
    # database's limited backends and starving the trade pipeline and
    # frontend. 60s is deliberately well under the role's 2min default: the
    # incident's worst queries ran 52-90s -- under 2min, yet still long
    # enough to stack up two maintenance backends plus frontend reads into
    # pool exhaustion. A legitimate incremental refresh is normally <10s, so
    # 60s stays generous while cutting worst-case backend hold time roughly
    # in half.
    maintenance_db = Database(args.database_url, pool_size=2, statement_timeout_ms=60_000)

    # Retry-wrapped: load_all_users reads all of wallet_directory (607k rows)
    # and is essential (the roster is built from it), so a transient timeout
    # here must retry rather than crash-loop the service — see
    # startup_read_with_retry.
    all_users = startup_read_with_retry('load_all_users', lambda: load_all_users(db))
    config = load_config(db)  # app_settings wins over --roster-size if present — see Settings page
    print(f'Loading roster (top {config["whale_roster_size"]} by best_pnl + top {config["active_roster_size"]} by recent activity)...')
    roster = set()
    roster_selector = cached_roster_selector(all_users)
    try:
        refresh_bot_wallets(db)  # before the first roster build, so bots never enter it
    except Exception as exc:
        print(f'[bots] startup scan failed, roster unfiltered until the next scan: {exc!r}', flush=True)
    apply_config(config, roster, all_users, roster_selector)  # populates roster + sets TIERS/TICKER_MIN_USD/SCALP_WINDOW_SECONDS
    wallet_names = build_wallet_names(all_users)
    print(f'{len(roster)} roster wallets loaded, {len(wallet_names)} known wallet names available.')

    # tiers_hit gates every mark-to-market write (both process_trade's and
    # write_price_updates') — it's an in-memory set, so without this it
    # starts empty on every restart, silently stopping price updates for
    # every already-tracked market until each one happens to get a fresh
    # top-trader trade. Confirmed live: a market that was already tracked
    # sat stale post-restart while its real price moved dramatically
    # (0.16 shown vs Polymarket's actual ~1.0 after a late-game swing) —
    # rehydrating from opportunities on startup closes that gap.
    # Retry-wrapped but NOT essential: if this can't load, the service still
    # starts -- mark-to-market just rehydrates lazily as each tracked market
    # gets its next trade (same degradation rationale as the resolved_markets
    # block below), which is far better than crash-looping startup over it.
    def _rehydrate_tiers():
        for cond_id, outcome, tier in db.fetchall('SELECT condition_id, outcome, tier FROM opportunities'):
            tiers_hit[(cond_id, outcome)].add(tier)
    startup_read_with_retry('tiers_hit rehydration', _rehydrate_tiers, essential=False)
    print(f'{len(tiers_hit)} already-tracked condition/outcome pairs rehydrated for mark-to-market.')

    # Reads from market_position_state (2026-10-17), not a DISTINCT scan of
    # opportunity_wallets -- that table has grown to 7.5M+ rows (every trade
    # from a tracked wallet, never pruned) and this query, unbounded, was
    # confirmed live to hang long enough to block the service from ever
    # starting (every restart attempt stalled exactly here). The
    # statement_timeout stays as defense-in-depth, but market_position_state
    # is bounded by distinct markets ever traded, not trade count, so this
    # should no longer come close to it in practice. See
    # docs/live-processing.md for why opportunity_wallets itself needed this
    # treatment (it can't just be pruned like ticker/onchain_fills -- its
    # rows are permanent P&L history, not a transient feed).
    try:
        with db.pool.connection() as conn:
            conn.execute("SET statement_timeout = '15s'")
            rows = conn.execute(
                'SELECT condition_id, outcome FROM market_position_state WHERE resolved'
            ).fetchall()
            conn.commit()
        for cond_id, outcome in rows:
            resolved_markets.add((cond_id, outcome))
    except Exception as exc:
        print(f'[startup] resolved_markets rehydration timed out or failed ({exc!r}) -- '
              f'continuing with a possibly-incomplete set rather than block startup.')
    print(f'{len(resolved_markets)} already-resolved condition/outcome pairs rehydrated (mark-to-market writes blocked for these).')

    executor = TradeWorkers(args.workers, args.trade_queue_size)
    price_jobs = SingleFlightJobs(1, 'prices')
    delivery_jobs = SingleFlightJobs(1, 'delivery')
    ingestion_jobs = SingleFlightJobs(1, 'ingestion')
    maintenance_jobs = SingleFlightJobs(2, 'maintenance')
    # Insider scans are tens of seconds of outbound HTTP; their own lane so
    # they never hold up the maintenance jobs above.
    insider_jobs = SingleFlightJobs(2, 'insiders')
    health_jobs = SingleFlightJobs(1, 'health')  # own worker: its HTTP sends must never delay fetch-fills
    print(f'Work pools: trade_lanes={args.workers} fill_capacity={args.trade_queue_size} '
          f'database_connections={args.db_pool_size}')

    print('Fetching active market/token universe...')
    tokens, token_info = load_markets_until_ready()
    print(f'{len(tokens)} tokens across active markets.')
    with state_lock:
        stats['watched_tokens'] = len(tokens)
    keyed_token_info = {tid: info for tid, info in token_info.items()}
    dump_watched_markets(token_info)

    last_market_refresh = time.time()
    last_heartbeat = time.time()
    last_health = time.time()
    last_bot_scan = time.time()
    last_prune = time.time()
    last_onchain_prune = time.time()
    last_onchain_rpc_fetch = 0.0  # fire once on startup, not just after the first interval
    last_resolution_sweep = time.time()
    last_config_reload = time.time()
    last_balance_refresh = 0.0  # fire once on startup, not just after the first interval
    last_aggregate_refresh = 0.0  # fire once on startup, not just after the first interval
    last_leaderboard_refresh = 0.0  # fire once on startup, not just after the first interval
    last_wallet_category_refresh = 0.0  # fire once on startup, not just after the first interval
    last_profit_bot_refresh = 0.0  # fire once on startup, not just after the first interval
    last_wallet_pnl_refresh = 0.0  # fire once on startup, not just after the first interval
    last_trader_scores_refresh = 0.0
    last_trader_open_refresh = 0.0
    last_insider_hits_refresh = 0.0
    last_insider_alerts_refresh = 0.0
    last_expert_refresh = 0.0
    last_reconcile = time.time()  # don't fire on startup — let the incremental passes run first
    last_warm_search = 0.0  # fire once on startup, not just after the first interval
    last_broadcast_flush = time.time()
    last_price_flush = 0.0
    last_trade_submitted = last_trade_completed = last_fills_received = 0

    # Dispatch runs independently of quote socket reads/reconnects and market
    # refresh HTTP requests. Swap metadata under this lock; never expose the
    # clear/update gap to the dispatcher as an unmonitored-token decision.
    token_info_lock = threading.Lock()
    admission = FillAdmission()
    def dispatch():
        with token_info_lock:
            snapshot = dict(keyed_token_info)
        poll_onchain_fills(ingestion_db, snapshot, roster, wallet_names,
                           executor, trade_db, admission)
    dispatcher = PollingJob(dispatch)
    stopping = threading.Event()
    def request_stop(signum, frame):
        stopping.set()
    signal.signal(signal.SIGTERM, request_stop)
    signal.signal(signal.SIGINT, request_stop)
    dispatcher.start()
    last_activity['ts'] = time.time()
    threading.Thread(target=watchdog, kwargs={"stop_event": stopping}, daemon=True).start()

    while not stopping.is_set():
        try:
            print('Connecting to market WebSocket...')
            ssock = ws_connect()
            sub = json.dumps({'assets_ids': tokens, 'type': 'market'}).encode()
            send_frame(ssock, sub)
            print(f'Subscribed to {len(tokens)} tokens. Listening...')
            buf = bytearray()
            last_ping = time.time()

            while not stopping.is_set():
                now = time.time()
                last_activity['ts'] = now
                if now - last_ping > 10:
                    send_frame(ssock, b'PING')
                    last_ping = now

                if now - last_market_refresh > MARKET_REFRESH_SECONDS:
                    print('Refreshing active market/token universe...')
                    last_market_refresh = now  # reset unconditionally — previously only reset on the no-op path, so a
                    # successful refresh (the normal case) left this stale and the next loop iteration saw the same
                    # elapsed time as still over threshold, triggering another refresh immediately — a tight reconnect
                    # loop that never spent enough time actually listening to catch any trades.
                    new_tokens, new_info = fetch_active_tokens()
                    if not accept_market_refresh(len(tokens), len(new_tokens)):
                        print(f'  market refresh returned {len(new_tokens)} tokens vs {len(tokens)} in use; '
                              'keeping the current list', flush=True)
                    else:
                        tokens[:] = new_tokens
                        with state_lock:
                            stats['watched_tokens'] = len(new_tokens)
                        with token_info_lock:
                            keyed_token_info.clear()
                            keyed_token_info.update(new_info)
                        dump_watched_markets(new_info)
                        print(f'{len(tokens)} tokens — reconnecting to apply.')
                        break  # break inner loop -> reconnect with fresh subscription

                if now - last_heartbeat > HEARTBEAT_SECONDS:
                    with state_lock:
                        n_opps = sum(len(v) for v in tiers_hit.values())
                        avg_trade_ms = stats['process_trade_ms'] / stats['process_trade_count'] if stats['process_trade_count'] else 0
                        avg_profile_ms = stats['profile_fetch_ms'] / stats['profile_fetch_count'] if stats['profile_fetch_count'] else 0
                        submitted = stats['process_trade_submitted']
                        completed = stats['process_trade_count']
                        in_flight = submitted - completed
                        elapsed = now - last_heartbeat
                        admitted_rate = (submitted - last_trade_submitted) / elapsed
                        completed_rate = (completed - last_trade_completed) / elapsed
                        received = stats['onchain_fills_received']
                        received_rate = (received - last_fills_received) / elapsed
                        last_fills_received = received
                        last_trade_submitted, last_trade_completed = submitted, completed
                        old_est, sends = stats['old_message_estimate'], stats['broadcast_sends']
                        reduction = f'{(1 - sends / old_est) * 100:.1f}%' if old_est else 'n/a'
                        print(f'[heartbeat] trades_seen={stats["trades_seen"]} '
                              f'roster_matches={stats["roster_matches"]} '
                              f'tier_crossings={n_opps} rpc_failures={stats["rpc_failures"]} '
                              f'ticker_trades={stats["ticker_trades"]} '
                              f'price_change_seen={stats["price_change_seen"]} '
                              f'book_seen={stats["book_seen"]} '
                              f'other_events_seen={stats["other_events_seen"]} '
                              f'avg_process_trade_ms={avg_trade_ms:.1f} (n={stats["process_trade_count"]}) '
                              f'avg_profile_fetch_ms={avg_profile_ms:.1f} '
                              f'(n={stats["profile_fetch_count"]}, cache_hits={stats["profile_fetch_cache_hits"]}) '
                              f'executor_in_flight={in_flight} '
                              f'trade_tasks_admitted_per_s={admitted_rate:.1f} '
                              f'trade_tasks_finished_per_s={completed_rate:.1f} '
                              f'onchain_fills_received_per_s={received_rate:.1f} '
                              f'trade_side_failures={stats["trade_side_failures"]} '
                              f'pending_price_markets={len(pending_prices)} '
                              f'old_message_estimate={old_est} broadcast_sends={sends} reduction={reduction}')
                    print(f'[dispatch] deferred_tokens={len(admission.blocked)} '
                          f'lane_rejections={admission.rejections} pending_ack={len(admission.pending_ack)}')
                    last_heartbeat = now
                    ingestion_jobs.submit('freshness', report_pipeline_freshness, ingestion_db)

                if now - last_bot_scan > BOT_SCAN_SECONDS:  # roster picks it up on the next config reload
                    maintenance_jobs.submit('bot-scan', refresh_bot_wallets, maintenance_db)
                    last_bot_scan = now

                if now - last_health > HEALTH_REPORT_SECONDS:
                    health_jobs.submit('health', report_health, ingestion_db,
                                       (price_jobs, delivery_jobs, ingestion_jobs, maintenance_jobs, insider_jobs))
                    last_health = now

                if now - last_prune > 600:  # every 10 min, keep the high-volume ticker table bounded
                    maintenance_jobs.submit('prune-ticker', prune_ticker, maintenance_db)
                    last_prune = now

                if now - last_onchain_prune > 600:  # every 10 min, keep onchain_fills bounded — see prune_ticker
                    maintenance_jobs.submit('prune-fills', prune_onchain_fills, maintenance_db)
                    last_onchain_prune = now

                if now - last_onchain_rpc_fetch > ONCHAIN_RPC_POLL_SECONDS:  # populates onchain_fills — see fetch_onchain_fills_via_rpc's docstring
                    ingestion_jobs.submit('fetch-fills', fetch_onchain_fills_via_rpc, ingestion_db)  # makes several blocking HTTP calls — off the main loop, like sweep_resolved_positions below
                    last_onchain_rpc_fetch = now

                if now - last_resolution_sweep > 300:  # every 5 min — catches positions closed out by market resolution, not a sale
                    maintenance_jobs.submit('resolve', sweep_resolved_positions, maintenance_db)
                    last_resolution_sweep = now

                if now - last_balance_refresh > BALANCE_REFRESH_SECONDS:  # roster wallets' USDC.e balances, for the win-rate/bet-ratio filters
                    maintenance_jobs.submit('balances', refresh_wallet_balances, maintenance_db, set(roster))
                    last_balance_refresh = now

                if now - last_aggregate_refresh > AGGREGATE_REFRESH_SECONDS:  # opportunities_live's precomputed best_win_rate/best_bet_ratio join
                    maintenance_jobs.submit('opportunity-stats', refresh_opportunity_aggregates, maintenance_db)
                    last_aggregate_refresh = now

                if now - last_leaderboard_refresh > LEADERBOARD_REFRESH_SECONDS:  # leaderboard_cache
                    maintenance_jobs.submit('leaderboard', refresh_leaderboard, maintenance_db)
                    last_leaderboard_refresh = now

                if now - last_wallet_category_refresh > WALLET_CATEGORY_REFRESH_SECONDS:  # wallet_category_breakdown_cache
                    maintenance_jobs.submit('category-stats', refresh_wallet_category_breakdown, maintenance_db)
                    last_wallet_category_refresh = now

                if now - last_wallet_pnl_refresh > WALLET_PNL_REFRESH_SECONDS:  # wallet_pnl_hourly
                    maintenance_jobs.submit('wallet-pnl', refresh_wallet_pnl, maintenance_db)
                    last_wallet_pnl_refresh = now

                if now - last_trader_scores_refresh > TRADER_SCORES_REFRESH_SECONDS:  # trader_scores
                    maintenance_jobs.submit('trader-scores', refresh_trader_scores, maintenance_db)
                    last_trader_scores_refresh = now

                if now - last_trader_open_refresh > TRADER_OPEN_REFRESH_SECONDS:  # trader_scores.open_positions
                    maintenance_jobs.submit('trader-open', refresh_trader_open_positions, maintenance_db)
                    last_trader_open_refresh = now

                if now - last_insider_hits_refresh > INSIDER_HITS_REFRESH_SECONDS:  # insider_hits
                    insider_jobs.submit('insider-hits', discover_insider_hits, maintenance_db)
                    last_insider_hits_refresh = now

                if now - last_insider_alerts_refresh > INSIDER_ALERTS_REFRESH_SECONDS:  # insider_alerts
                    insider_jobs.submit('insider-alerts', scan_insider_alerts, maintenance_db)
                    last_insider_alerts_refresh = now

                if now - last_expert_refresh > EXPERT_REFRESH_SECONDS:  # expert_traders
                    insider_jobs.submit('experts', discover_experts, maintenance_db)
                    last_expert_refresh = now

                if now - last_profit_bot_refresh > PROFIT_BOT_REFRESH_SECONDS:  # profit_bot_*_cache
                    maintenance_jobs.submit('profit-bot', refresh_profit_bot, maintenance_db)
                    last_profit_bot_refresh = now

                if now - last_reconcile > RECONCILE_INTERVAL_SECONDS:  # correction pass for the incremental refreshes above
                    maintenance_jobs.submit('reconcile', reconcile_caches, maintenance_db)
                    last_reconcile = now

                if now - last_warm_search > WARM_SEARCH_SECONDS:  # keeps wallet-search's Edge Function isolate warm
                    maintenance_jobs.submit('warm-search', ping_wallet_search)
                    last_warm_search = now

                if now - last_config_reload > 10:  # picks up Settings-page changes without a restart
                    apply_config(load_config(db), roster, all_users, roster_selector)
                    last_config_reload = time.time()

                if now - last_broadcast_flush > BROADCAST_INTERVAL_SECONDS:  # batched opportunities/ticker broadcast — see flush_dirty_broadcast()
                    delivery_jobs.submit('broadcast', flush_dirty_broadcast, delivery_db)
                    last_broadcast_flush = now

                if now - last_price_flush >= PRICE_FLUSH_SECONDS:
                    price_jobs.submit('flush-prices', flush_pending_prices, price_db)
                    last_price_flush = now

                # recv_frames already swallows socket.timeout internally (expected,
                # just means no data this tick) and raises ConnectionError on a real
                # disconnect, which should propagate to the outer handler to reconnect.
                frames = recv_frames(ssock, buf)

                for opcode, payload in frames:
                    if opcode == 0x1:
                        try:
                            msg = json.loads(payload)
                        except Exception:
                            continue
                        items = msg if isinstance(msg, list) else [msg]
                        for item in items:
                            et = item.get('event_type')
                            if et == 'price_change':
                                with state_lock:
                                    stats['price_change_seen'] += 1
                                # Preserve the existing quote throttle; stage a
                                # latest-value snapshot instead of queueing a
                                # new database task for every accepted update.
                                updates = filter_price_changes(keyed_token_info, item)
                                if updates:
                                    pending_prices.stage(updates)
                            elif et == 'book':
                                with state_lock:
                                    stats['book_seen'] += 1
                            else:
                                with state_lock:
                                    stats['other_events_seen'] += 1
                    elif opcode == 0x9:
                        send_frame(ssock, payload, opcode=0xA)
                    elif opcode == 0x8:
                        raise ConnectionError('server sent close frame')

        except Exception as e:
            print(f'Connection error: {e}. Reconnecting in 5s...')
            stopping.wait(5)
            last_market_refresh = time.time()

    dispatcher.stop()
    while admission.pending_ack:
        try:
            admission.acknowledge(ingestion_db)
        except Exception as exc:
            print(f"[shutdown] waiting for fill acknowledgement: {exc!r}", flush=True)
            time.sleep(1)
    executor.shutdown()
    for jobs in (price_jobs, delivery_jobs, ingestion_jobs, maintenance_jobs, insider_jobs, health_jobs):
        jobs.shutdown()
    print('[shutdown] dispatcher stopped; all admitted trade tasks drained', flush=True)


if __name__ == '__main__':
    main()
