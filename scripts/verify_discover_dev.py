"""Exercise real dev policies and worker SQL. All test messages roll back."""
from load_test_discover import url, psycopg
from test_live_work import load_service

service = load_service()
with psycopg.connect(url, prepare_threshold=None) as db:
    try:
        db.add_notice_handler(lambda notice: print(notice.message_primary))
        db.execute("set local statement_timeout='5s'")
        wallet = db.execute("select wallet from discover_traders limit 1").fetchone()[0]
        def sends():
            return db.execute("""select count(*) from realtime.messages
                where topic='discover-feed' and event='refresh' and private
                and inserted_at >= transaction_timestamp()""").fetchone()[0]
        service._dirty_ticker_wallets.add('not-qualified')
        service.flush_discover(db)
        assert sends() == 0
        service._dirty_ticker_wallets.update([wallet, wallet, 'not-qualified'])
        service.flush_discover(db)
        service.flush_discover(db)
        assert sends() == 1
        print('PASS one private notification for eligible batch, none for empty or ineligible')
        db.execute("select set_config('request.jwt.claim.sub',user_id::text,true) from subscriptions where status in ('active','trialing') limit 1")
        db.execute("set local role authenticated")
        assert sends() == 1
        assert db.execute("select count(*) from discover_feed").fetchone()[0] > 0
        db.execute("set local realtime.topic='unrelated'")
        assert sends() == 0
        db.execute("set local realtime.topic='discover-feed'")
        db.execute("select set_config('request.jwt.claim.sub',gen_random_uuid()::text,true)")
        assert sends() == 0
        assert db.execute("select count(*) from discover_feed").fetchone()[0] == 0
        assert not db.execute("select has_table_privilege('anon','public.discover_feed','SELECT')").fetchone()[0]
        print('PASS subscriber-only reads, wrong topic blocked, anonymous access denied')
    finally:
        db.rollback()
