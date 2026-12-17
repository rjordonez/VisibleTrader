"""Bounded read-only Discover test. Uses dev only, with subscriber RLS."""
import os
import time
import statistics
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import urlparse
from threading import Barrier
import psycopg
from _env import load_env

load_env()
url = os.environ['DEV_DATABASE_URL']
ref = urlparse(os.environ['VITE_SUPABASE_URL']).hostname.split('.')[0]
if not ref or ref not in url or ref in os.environ['PROD_DATABASE_URL'] or os.getenv('VITE_USE_PROD_DB') == 'true':
    raise RuntimeError('Expected isolated dev environment')

query = "select * from public.discover_feed order by ts desc,id desc limit 30"

def run(barrier, requests):
    with psycopg.connect(url, connect_timeout=8, prepare_threshold=None) as conn:
        barrier.wait(timeout=15)
        conn.execute('set transaction read only')
        conn.execute("set local statement_timeout='4s'")
        conn.execute("select set_config('request.jwt.claim.sub',user_id::text,true) from subscriptions where status in ('active','trialing') limit 1")
        conn.execute('set local role authenticated')
        times = []
        for _ in range(requests):
            start = time.perf_counter()
            rows = conn.execute(query).fetchall()
            times.append((time.perf_counter()-start)*1000)
            assert len(rows) == 30 and len({r[0] for r in rows}) == 30
        return times

if __name__ == '__main__':
    for clients in (1, 5, 10, 20):
        barrier = Barrier(clients)
        with ThreadPoolExecutor(clients) as pool:
            results = [pool.submit(run, barrier, 12) for _ in range(clients)]
            ms = sorted(t for result in results for t in result.result())
            print(f'{clients} clients {len(ms)} reads median={statistics.median(ms):.1f}ms p95={ms[int(.95*len(ms))]:.1f}ms max={ms[-1]:.1f}ms',flush=True)
