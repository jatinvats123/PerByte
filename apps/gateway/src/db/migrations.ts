// Ordered, append-only schema migrations. Never edit a shipped migration; add a new one.
// Amounts are shannons stored as TEXT (u128 does not fit SQLite INTEGER safely).
export const MIGRATIONS: { id: number; name: string; sql: string }[] = [
  {
    id: 1,
    name: "initial schema",
    sql: `
      -- Buyers are businesses that pass review (KYC) before they can route traffic.
      CREATE TABLE buyers (
        id            TEXT PRIMARY KEY,
        company       TEXT NOT NULL,
        website       TEXT NOT NULL,
        contact_name  TEXT NOT NULL,
        contact_email TEXT NOT NULL,
        country       TEXT NOT NULL,
        category      TEXT NOT NULL,
        use_case      TEXT NOT NULL,
        status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','suspended')),
        review_note   TEXT,
        created_at    INTEGER NOT NULL,
        reviewed_at   INTEGER
      );

      CREATE TABLE api_keys (
        id          TEXT PRIMARY KEY,
        buyer_id    TEXT NOT NULL REFERENCES buyers(id),
        prefix      TEXT NOT NULL,
        key_hash    TEXT NOT NULL UNIQUE,
        created_at  INTEGER NOT NULL,
        revoked_at  INTEGER
      );
      CREATE INDEX api_keys_buyer ON api_keys(buyer_id);

      -- Destinations a buyer may reach; patterns need admin approval.
      CREATE TABLE allowlist (
        buyer_id    TEXT NOT NULL REFERENCES buyers(id),
        pattern     TEXT NOT NULL,
        status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
        created_at  INTEGER NOT NULL,
        PRIMARY KEY (buyer_id, pattern)
      );

      -- Buyer money: append-only ledger. Balance = SUM(amount) (top-ups positive, usage negative).
      CREATE TABLE buyer_ledger (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        buyer_id    TEXT NOT NULL REFERENCES buyers(id),
        kind        TEXT NOT NULL CHECK (kind IN ('topup','usage','adjustment')),
        amount      TEXT NOT NULL,
        bytes       INTEGER NOT NULL DEFAULT 0,
        ref         TEXT,
        created_at  INTEGER NOT NULL
      );
      CREATE INDEX buyer_ledger_buyer ON buyer_ledger(buyer_id, created_at);

      -- Fiber invoices issued by the gateway node for buyer top-ups.
      CREATE TABLE topups (
        payment_hash TEXT PRIMARY KEY,
        buyer_id     TEXT NOT NULL REFERENCES buyers(id),
        amount       TEXT NOT NULL,
        invoice      TEXT NOT NULL,
        status       TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','paid','expired','cancelled')),
        created_at   INTEGER NOT NULL,
        expires_at   INTEGER NOT NULL,
        paid_at      INTEGER
      );
      CREATE INDEX topups_open ON topups(status, expires_at);

      -- Sharers register with their Fiber node pubkey; the agent authenticates with a token.
      CREATE TABLE sharers (
        pubkey       TEXT PRIMARY KEY,
        token_hash   TEXT NOT NULL,
        country      TEXT NOT NULL,
        status       TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
        created_at   INTEGER NOT NULL,
        last_seen_at INTEGER
      );

      -- One row per tunnel connection from a sharer agent.
      CREATE TABLE sessions (
        id            TEXT PRIMARY KEY,
        sharer_pubkey TEXT NOT NULL REFERENCES sharers(pubkey),
        country       TEXT NOT NULL,
        started_at    INTEGER NOT NULL,
        ended_at      INTEGER,
        end_reason    TEXT,
        bytes         INTEGER NOT NULL DEFAULT 0,
        ticks_paid    INTEGER NOT NULL DEFAULT 0,
        earned        TEXT NOT NULL DEFAULT '0'
      );
      CREATE INDEX sessions_sharer ON sessions(sharer_pubkey, started_at);

      -- One row per buyer connection relayed through a sharer.
      CREATE TABLE streams (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id  TEXT NOT NULL REFERENCES sessions(id),
        buyer_id    TEXT NOT NULL REFERENCES buyers(id),
        host        TEXT NOT NULL,
        port        INTEGER NOT NULL,
        category    TEXT NOT NULL,
        opened_at   INTEGER NOT NULL,
        closed_at   INTEGER,
        bytes_up    INTEGER NOT NULL DEFAULT 0,
        bytes_down  INTEGER NOT NULL DEFAULT 0,
        close_reason TEXT
      );
      CREATE INDEX streams_buyer ON streams(buyer_id, opened_at);
      CREATE INDEX streams_session ON streams(session_id);

      -- Every per-tick Fiber payment from the gateway to a sharer.
      CREATE TABLE payouts (
        payment_hash  TEXT PRIMARY KEY,
        session_id    TEXT NOT NULL REFERENCES sessions(id),
        sharer_pubkey TEXT NOT NULL,
        seq           INTEGER NOT NULL,
        amount        TEXT NOT NULL,
        fee           TEXT,
        status        TEXT NOT NULL CHECK (status IN ('sending','success','failed')),
        error         TEXT,
        latency_ms    INTEGER,
        created_at    INTEGER NOT NULL,
        settled_at    INTEGER,
        UNIQUE (session_id, seq)
      );
      CREATE INDEX payouts_sharer ON payouts(sharer_pubkey, created_at);
    `,
  },
  {
    id: 2,
    name: "running buyer balances",
    // Billing flushes every second per active buyer; summing the whole ledger each time grows
    // without bound. The ledger stays the source of truth; this is its running total, updated
    // in the same transaction as every ledger insert. The backfill casts to INTEGER, which is
    // exact for any balance below 9.2e18 shannons (about 92 billion CKB, above total supply).
    sql: `
      CREATE TABLE buyer_balances (
        buyer_id    TEXT PRIMARY KEY REFERENCES buyers(id),
        amount      TEXT NOT NULL,
        updated_at  INTEGER NOT NULL
      );
      INSERT INTO buyer_balances (buyer_id, amount, updated_at)
        SELECT buyer_id, CAST(SUM(CAST(amount AS INTEGER)) AS TEXT), MAX(created_at) FROM buyer_ledger GROUP BY buyer_id;
    `,
  },
  {
    id: 3,
    name: "browser sharers: sponsored deposits, hub channels, LocalView fetches",
    sql: `
      -- Testnet CKB the operator sent to a new sharer node so it can accept its first channel.
      CREATE TABLE sponsorships (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        pubkey      TEXT NOT NULL,
        lock_args   TEXT NOT NULL,
        amount      TEXT NOT NULL,
        tx_hash     TEXT,
        status      TEXT NOT NULL CHECK (status IN ('sent','committed','failed')),
        error       TEXT,
        created_at  INTEGER NOT NULL
      );
      CREATE INDEX sponsorships_pubkey ON sponsorships(pubkey);
      CREATE INDEX sponsorships_created ON sponsorships(created_at);

      -- Channels the hub opened to sharers.
      CREATE TABLE hub_channels (
        pubkey        TEXT PRIMARY KEY,
        funding_tx    TEXT,
        amount        TEXT NOT NULL,
        state         TEXT NOT NULL,
        detail        TEXT,
        updated_at    INTEGER NOT NULL
      );

      -- One row per LocalView page fetch (sandbox or paid).
      CREATE TABLE localview_fetches (
        id            TEXT PRIMARY KEY,
        buyer_id      TEXT,
        visitor       TEXT,
        url           TEXT NOT NULL,
        final_url     TEXT,
        country       TEXT NOT NULL,
        sharer        TEXT,
        exit_country  TEXT,
        exit_org      TEXT,
        status        INTEGER,
        bytes         INTEGER NOT NULL DEFAULT 0,
        ms            INTEGER,
        cost          TEXT NOT NULL DEFAULT '0',
        outcome       TEXT NOT NULL,
        created_at    INTEGER NOT NULL
      );
      CREATE INDEX localview_visitor ON localview_fetches(visitor, created_at);
      CREATE INDEX localview_created ON localview_fetches(created_at);
    `,
  },
  {
    id: 4,
    name: "receipts, rulebooks and anchors",
    sql: `
      -- The preimage the gateway learned when a payout settled: the receipt's proof of payment.
      ALTER TABLE payouts ADD COLUMN preimage TEXT;
      -- The sharer's verified exit country when it was paid.
      ALTER TABLE payouts ADD COLUMN country TEXT;
      CREATE INDEX payouts_settled ON payouts(status, settled_at);

      -- The on-chain rulebook cell (tx_hash:index) a stream was routed under, if the sharer has one.
      ALTER TABLE streams ADD COLUMN rulebook TEXT;
      ALTER TABLE streams ADD COLUMN sharer_pubkey TEXT;
      CREATE INDEX streams_sharer ON streams(sharer_pubkey, closed_at);

      -- Every rulebook cell the gateway has read, as it was on chain.
      CREATE TABLE rulebooks (
        out_point     TEXT PRIMARY KEY,
        sharer_pubkey TEXT NOT NULL,
        lock_args     TEXT NOT NULL,
        data          TEXT NOT NULL,
        first_seen_at INTEGER NOT NULL
      );

      -- Merkle roots of each day's receipts, anchored in a CKB cell by the operator wallet.
      CREATE TABLE anchors (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        day         INTEGER NOT NULL,
        up_to       INTEGER NOT NULL,
        count       INTEGER NOT NULL,
        total       TEXT NOT NULL,
        root        TEXT NOT NULL,
        tx_hash     TEXT,
        status      TEXT NOT NULL CHECK (status IN ('sending','committed','failed')),
        error       TEXT,
        created_at  INTEGER NOT NULL
      );
      CREATE INDEX anchors_day ON anchors(day, id);
    `,
  },
  {
    id: 5,
    name: "pilot: cohorts, session clients, failover legs, feedback",
    sql: `
      -- pilot: a real sharer; team: run by the PerByte team; test: automated test runs (left out of the pilot numbers).
      ALTER TABLE sharers ADD COLUMN cohort TEXT NOT NULL DEFAULT 'pilot';
      -- What the sharer ran (agent or browser) and its exit network, written when the session ends.
      ALTER TABLE sessions ADD COLUMN client TEXT;
      ALTER TABLE sessions ADD COLUMN network TEXT;
      CREATE INDEX sessions_started ON sessions(started_at);
      CREATE INDEX payouts_created ON payouts(created_at);
      -- How many sharers a LocalView fetch took (more than one: a sharer dropped and another resumed it).
      ALTER TABLE localview_fetches ADD COLUMN legs INTEGER NOT NULL DEFAULT 1;

      -- What sharers and buyers say about the pilot. Shown publicly only if quote_ok and approved.
      CREATE TABLE feedback (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        role        TEXT NOT NULL CHECK (role IN ('sharer','buyer','visitor')),
        rating      INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
        text        TEXT NOT NULL,
        country     TEXT,
        quote_ok    INTEGER NOT NULL DEFAULT 0,
        approved    INTEGER NOT NULL DEFAULT 0,
        source      TEXT NOT NULL,
        created_at  INTEGER NOT NULL
      );
      CREATE INDEX feedback_created ON feedback(created_at);
    `,
  },
  {
    id: 6,
    name: "pilot: sessions carry the routed country",
    // Sessions now record where they were routed (the verified exit) when they end. Rows written
    // before that carry the declared country: correct them from their payouts' verified country,
    // and leave the rest out of the country counts (client = NULL marks "not recorded").
    sql: `
      UPDATE sessions SET country = (SELECT p.country FROM payouts p WHERE p.session_id = sessions.id AND p.country IS NOT NULL LIMIT 1)
        WHERE client IS NOT NULL AND EXISTS (SELECT 1 FROM payouts p WHERE p.session_id = sessions.id AND p.country IS NOT NULL);
      UPDATE sessions SET client = NULL, network = NULL
        WHERE client IS NOT NULL AND NOT EXISTS (SELECT 1 FROM payouts p WHERE p.session_id = sessions.id AND p.country IS NOT NULL);
    `,
  },
  {
    id: 7,
    name: "localview showcase: recorded sandbox fetches",
    // Persisted snapshots of complete sandbox-host LocalView fetches so the demo stays informative
    // when no home sharer is online. Never stores buyer URLs, unmasked IPs or buyer identity.
    sql: `
      CREATE TABLE localview_showcase (
        id            TEXT PRIMARY KEY,
        created_at    INTEGER NOT NULL,
        country       TEXT NOT NULL,
        url           TEXT NOT NULL,
        final_url     TEXT NOT NULL,
        exit_country  TEXT,
        exit_network  TEXT,
        exit_city     TEXT,
        exit_ip       TEXT NOT NULL,
        exit_verified INTEGER NOT NULL DEFAULT 0,
        sharer        TEXT NOT NULL,
        client        TEXT NOT NULL,
        status        INTEGER NOT NULL,
        bytes         INTEGER NOT NULL,
        first_byte_ms INTEGER NOT NULL,
        total_ms      INTEGER NOT NULL,
        facts         TEXT NOT NULL,
        legs          TEXT NOT NULL,
        receipts      TEXT NOT NULL,
        content_type  TEXT NOT NULL,
        html          TEXT
      );
      CREATE INDEX localview_showcase_country ON localview_showcase(country, created_at DESC);
    `,
  },
  {
    id: 8,
    name: "buyer wallet: hold-invoice orders, ticks and testnet funding",
    sql: `
      CREATE TABLE localview_orders (
        id          TEXT PRIMARY KEY,
        visitor     TEXT NOT NULL,
        url         TEXT NOT NULL,
        countries   TEXT NOT NULL,
        max_bytes   INTEGER NOT NULL,
        status      TEXT NOT NULL CHECK (status IN ('open','running','completed','expired','failed')),
        created_at  INTEGER NOT NULL,
        expires_at  INTEGER NOT NULL,
        finished_at INTEGER
      );
      CREATE INDEX localview_orders_status ON localview_orders(status, created_at);
      CREATE INDEX localview_orders_visitor ON localview_orders(visitor, created_at);

      CREATE TABLE localview_order_ticks (
        order_id     TEXT NOT NULL REFERENCES localview_orders(id),
        country      TEXT NOT NULL,
        seq          INTEGER NOT NULL,
        payment_hash TEXT NOT NULL UNIQUE,
        preimage     TEXT NOT NULL,
        invoice      TEXT NOT NULL,
        amount       TEXT NOT NULL,
        status       TEXT NOT NULL CHECK (status IN ('open','received','settled','refunded')),
        updated_at   INTEGER NOT NULL,
        PRIMARY KEY (order_id, country, seq)
      );
      CREATE INDEX localview_order_ticks_order ON localview_order_ticks(order_id);

      CREATE TABLE buyer_wallet_funding (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        visitor     TEXT NOT NULL,
        lock_args   TEXT NOT NULL,
        amount      TEXT NOT NULL,
        tx_hash     TEXT,
        status      TEXT NOT NULL CHECK (status IN ('sent','committed','failed')),
        error       TEXT,
        created_at  INTEGER NOT NULL
      );
      CREATE INDEX buyer_wallet_funding_visitor ON buyer_wallet_funding(visitor, created_at);
      CREATE INDEX buyer_wallet_funding_created ON buyer_wallet_funding(created_at);
    `,
  },
];
