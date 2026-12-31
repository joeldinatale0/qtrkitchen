const path = require("path");
const bcrypt = require("bcryptjs");
const Database = require("better-sqlite3");

const dbPath = process.env.DB_PATH || path.join(__dirname, "data.sqlite");
const db = new Database(dbPath);
db.pragma("journal_mode = WAL");

// tanda_shifts' schema changed (finish_ts/hours now nullable, status and
// no_clock_out added) to stop silently dropping no-clock-out shifts — this
// data is a re-derivable snapshot (see snapshot-jobs.js backfill), not
// irreplaceable, so the old-shaped table is just dropped and recreated
// below rather than migrated column-by-column.
{
  const cols = db.prepare("PRAGMA table_info(tanda_shifts)").all();
  const finishCol = cols.find((c) => c.name === "finish_ts");
  if (finishCol && finishCol.notnull) {
    db.exec("DROP TABLE tanda_shifts");
  }
}

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    slug TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('shop', 'kitchen'))
  );

  CREATE TABLE IF NOT EXISTS categories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    slug TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    is_custom INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    category_id INTEGER NOT NULL REFERENCES categories(id),
    name TEXT NOT NULL,
    unit TEXT NOT NULL DEFAULT 'ea',
    active INTEGER NOT NULL DEFAULT 1,
    sort_order INTEGER NOT NULL DEFAULT 0,
    par_level INTEGER
  );

  CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    shop_id INTEGER NOT NULL REFERENCES users(id),
    delivery_date TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted', 'prepared')),
    is_late INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(shop_id, delivery_date)
  );

  CREATE TABLE IF NOT EXISTS order_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    item_id INTEGER REFERENCES items(id),
    name TEXT NOT NULL,
    unit TEXT NOT NULL DEFAULT 'ea',
    quantity REAL NOT NULL,
    current_stock INTEGER,
    note TEXT
  );

  CREATE TABLE IF NOT EXISTS shop_item_pars (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    shop_id INTEGER NOT NULL REFERENCES users(id),
    item_id INTEGER NOT NULL REFERENCES items(id),
    par_level INTEGER NOT NULL,
    UNIQUE(shop_id, item_id)
  );

  CREATE TABLE IF NOT EXISTS backup_log (
    backup_date TEXT PRIMARY KEY,
    sent_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS invoice_log (
    week_start_date TEXT NOT NULL,
    shop_id INTEGER NOT NULL REFERENCES users(id),
    sent_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(week_start_date, shop_id)
  );

  -- Del Re is a separate wholesale supplier, entirely independent of the
  -- central kitchen catalog/order flow above. Shops fill in a par/stock
  -- checklist and get back a plain-text list to copy and text the supplier;
  -- the kitchen can browse every past submission across all shops.
  CREATE TABLE IF NOT EXISTS delre_categories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS delre_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    category_id INTEGER NOT NULL REFERENCES delre_categories(id),
    name TEXT NOT NULL,
    unit TEXT NOT NULL DEFAULT 'ea',
    par_level INTEGER,
    active INTEGER NOT NULL DEFAULT 1,
    sort_order INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS delre_orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    shop_id INTEGER NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS delre_order_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER NOT NULL REFERENCES delre_orders(id) ON DELETE CASCADE,
    item_id INTEGER REFERENCES delre_items(id),
    name TEXT NOT NULL,
    unit TEXT NOT NULL DEFAULT 'ea',
    current_stock INTEGER,
    quantity INTEGER NOT NULL
  );

  -- Daily sales targets per shop, by weekday (0 = Sunday .. 6 = Saturday),
  -- used by the daily shop report email's "sales vs target" line.
  CREATE TABLE IF NOT EXISTS shop_sales_targets (
    shop_slug TEXT NOT NULL,
    weekday INTEGER NOT NULL,
    target_cents INTEGER NOT NULL,
    PRIMARY KEY (shop_slug, weekday)
  );

  CREATE TABLE IF NOT EXISTS daily_report_log (
    report_date TEXT NOT NULL,
    shop_slug TEXT NOT NULL,
    sent_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(report_date, shop_slug)
  );

  -- Manual corrections to a day's labour hours/cost for one shop, applied on
  -- top of whatever Tanda reports — for cases like a shift logged against
  -- the wrong location. hours_delta/cost_cents_delta can be negative
  -- (removing) or positive (adding); a single staff reallocation between
  -- shops is two rows, one of each sign.
  CREATE TABLE IF NOT EXISTS labour_adjustments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    report_date TEXT NOT NULL,
    shop_slug TEXT NOT NULL,
    hours_delta REAL NOT NULL,
    cost_cents_delta INTEGER NOT NULL,
    note TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  -- Revenue that didn't come through Square (Uber Eats, other off-platform
  -- income) but should still count toward a day's total sales. Always
  -- added on top of Square's net sales — a negative delta isn't meaningful
  -- here, unlike labour_adjustments.
  CREATE TABLE IF NOT EXISTS sales_adjustments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    report_date TEXT NOT NULL,
    shop_slug TEXT NOT NULL,
    amount_cents_delta INTEGER NOT NULL,
    note TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  -- Total cookies (choc chip / M&M) the central kitchen needs to bake for
  -- the next morning, by the weekday being baked FOR (0 = Sunday .. 6 =
  -- Saturday). This is one combined total across Essendon, Highpoint and
  -- QTR Moonee Ponds (not broken out by shop) — seeded from an 8-week
  -- average of real Square sales, each shop's figure bumped up for Uber
  -- Eats orders (which don't appear in Square), since Moonee Ponds isn't
  -- its own connected shop yet, it's seeded as a copy of Highpoint's.
  CREATE TABLE IF NOT EXISTS cookie_bake_targets (
    weekday INTEGER PRIMARY KEY,
    chocchip_qty INTEGER NOT NULL,
    mnm_qty INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS cookie_bake_log (
    report_date TEXT NOT NULL UNIQUE,
    sent_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  -- Each shop's starting till float — the amount already in the till before
  -- the day's trading, which gets subtracted back out of the counted till
  -- total to arrive at that day's cash takings. Kitchen-editable, not
  -- something shop staff enter themselves.
  CREATE TABLE IF NOT EXISTS shop_float_settings (
    shop_slug TEXT PRIMARY KEY,
    float_cents INTEGER NOT NULL
  );

  -- Single tunable settings, kept here instead of one column each so a new
  -- one doesn't need its own migration. Key/value only — nothing else reads
  -- or writes this table on a schedule.
  CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  -- One EOD cash reconciliation per shop per day. cash_amount_cents and
  -- discrepancy_cents are computed at submit time (not re-derived later),
  -- so a sheet still reads correctly even if the shop's float setting
  -- changes afterward.
  CREATE TABLE IF NOT EXISTS eod_cash_sheets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    shop_slug TEXT NOT NULL,
    report_date TEXT NOT NULL,
    till_amount_cents INTEGER NOT NULL,
    eftpos_sales_cents INTEGER NOT NULL,
    uber_sales_cents INTEGER NOT NULL,
    cash_sales_cents INTEGER NOT NULL,
    float_cents INTEGER NOT NULL,
    cash_amount_cents INTEGER NOT NULL,
    discrepancy_cents INTEGER NOT NULL,
    submitted_by TEXT,
    submitted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(shop_slug, report_date)
  );

  CREATE TABLE IF NOT EXISTS eod_cash_report_log (
    report_date TEXT NOT NULL UNIQUE,
    sent_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  -- One row per shop per day, saved whenever that day's daily sales/labour
  -- report is generated. The daily report itself was previously computed
  -- and emailed once, then thrown away — this is what lets the AI search
  -- answer trend questions (COGS %, labour %, prime cost %, vs target) over
  -- a date range without re-deriving every day live from Square + Tanda,
  -- and it only accumulates going forward from whenever this table started
  -- being written to, not retroactively.
  CREATE TABLE IF NOT EXISTS daily_shop_snapshots (
    shop_slug TEXT NOT NULL,
    report_date TEXT NOT NULL,
    net_sales_cents INTEGER,
    transaction_count INTEGER,
    avg_spend_cents INTEGER,
    discounts_cents INTEGER,
    target_cents INTEGER,
    labour_hours REAL,
    labour_cost_cents INTEGER,
    labour_pct REAL,
    cogs_cents INTEGER,
    cogs_pct REAL,
    prime_cost_pct REAL,
    saved_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (shop_slug, report_date)
  );

  -- Catering orders taken outside the online checkout (WhatsApp, phone,
  -- email) — these never create a Square order, so unlike the checkout
  -- ones there is nothing to pull live; they have to be entered here once
  -- and then show up in the Catering admin page alongside the Square ones.
  CREATE TABLE IF NOT EXISTS catering_orders_manual (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    customer_name TEXT,
    phone TEXT,
    email TEXT,
    event_date TEXT,
    fulfillment TEXT,
    address TEXT,
    notes TEXT,
    items_json TEXT NOT NULL,
    total_cents INTEGER,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  -- One PIN per staff member (pulled from Tanda, Joel's rostering system),
  -- used as the real front door for shop-side login: a staff member enters
  -- this PIN before picking which store they're working at, so every order
  -- or cash sheet they submit is attributed to them, not just the shared
  -- shop account. PIN is stored in plain text deliberately — Joel needs to
  -- be able to look it up and hand it to the staff member; it is a short
  -- internal attribution code, not a secret protecting money or data on
  -- its own (ordering/cash actions still require picking a real store).
  CREATE TABLE IF NOT EXISTS staff_pins (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tanda_user_id INTEGER UNIQUE,
    name TEXT NOT NULL,
    pin TEXT NOT NULL UNIQUE,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  -- One daily stock check per shop per day: staff count what's physically
  -- on hand for every item that has a par level, and a suggested order
  -- standard ("3 boxes", "Fill", "PAR as required", etc, not a plain
  -- number), matching the real paper stocklist booklets shop-by-shop.
  -- Each shop's checklist is its own list, seeded separately below —
  -- only Essendon is seeded for now.
  CREATE TABLE IF NOT EXISTS stock_checklist_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    shop_slug TEXT NOT NULL,
    name TEXT NOT NULL,
    par_standard TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    UNIQUE(shop_slug, name)
  );

  CREATE TABLE IF NOT EXISTS stock_checks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    shop_slug TEXT NOT NULL,
    check_date TEXT NOT NULL,
    notes TEXT,
    submitted_by TEXT,
    submitted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(shop_slug, check_date)
  );

  -- One row per checklist item per submission: whether it was ticked as
  -- needing topping up that day (the generated stocklist is just the
  -- ticked rows) — name/par_standard are copied in at submission time so
  -- a later edit to the checklist item doesn't rewrite history.
  CREATE TABLE IF NOT EXISTS stock_check_entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    stock_check_id INTEGER NOT NULL REFERENCES stock_checks(id) ON DELETE CASCADE,
    checklist_item_id INTEGER REFERENCES stock_checklist_items(id),
    name TEXT NOT NULL,
    par_standard TEXT,
    needs_topup INTEGER NOT NULL DEFAULT 0
  );

  -- Roasting Warehouse Order: per-shop catalog of warehouse items (coffee,
  -- milk, syrups, packaging, biscuits, "order as needed" — see category),
  -- each with a par level and ex-GST price. Only Essendon and Highpoint are
  -- seeded. par_level = 0 marks an "order as needed" item — it has no stock
  -- count, staff just type how many to add.
  -- What each shop charges customers for food (weekday price, inc GST).
  -- Reference list only: changing it here does not change Square.
  CREATE TABLE IF NOT EXISTS food_menu_prices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    shop_slug TEXT NOT NULL,
    category TEXT NOT NULL,
    name TEXT NOT NULL,
    price_cents INTEGER NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS warehouse_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    shop_slug TEXT NOT NULL,
    category TEXT NOT NULL,
    name TEXT NOT NULL,
    unit TEXT NOT NULL DEFAULT 'ea',
    par_level INTEGER NOT NULL DEFAULT 0,
    price_cents INTEGER NOT NULL DEFAULT 0,
    sort_order INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    UNIQUE(shop_slug, name)
  );

  CREATE TABLE IF NOT EXISTS warehouse_orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    shop_slug TEXT NOT NULL,
    order_date TEXT NOT NULL,
    submitted_by TEXT,
    subtotal_cents INTEGER NOT NULL DEFAULT 0,
    submitted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(shop_slug, order_date)
  );

  -- Snapshot of each ordered item at confirm time (name/unit/par/price
  -- copied in, same reasoning as stock_check_entries) so a later edit to
  -- the item catalog doesn't rewrite a past order's history.
  CREATE TABLE IF NOT EXISTS warehouse_order_entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    warehouse_order_id INTEGER NOT NULL REFERENCES warehouse_orders(id) ON DELETE CASCADE,
    warehouse_item_id INTEGER REFERENCES warehouse_items(id),
    category TEXT NOT NULL,
    name TEXT NOT NULL,
    unit TEXT NOT NULL,
    par_level INTEGER NOT NULL DEFAULT 0,
    on_hand INTEGER,
    order_qty INTEGER NOT NULL DEFAULT 0,
    unit_price_cents INTEGER NOT NULL DEFAULT 0,
    line_total_cents INTEGER NOT NULL DEFAULT 0
  );

  -- Permanent Square/Tanda data store (see snapshot-jobs.js), so reporting
  -- over any past date range reads from here instead of calling Square/Tanda
  -- live every time. shop_slug here is the REPORTING slug (essendon,
  -- highpoint, quartertwo — see SHOP_INTEGRATIONS in shop-reports.js), not
  -- the ordering-side slug (mooneeponds for Quarter Two) — this subsystem
  -- never touches the ordering/invoices tables, so there's no need to
  -- translate between the two here. Never overwritten by date — a re-run
  -- for an already-saved date replaces that date's own rows only.
  CREATE TABLE IF NOT EXISTS square_daily_totals (
    shop_slug TEXT NOT NULL,
    date TEXT NOT NULL,
    gross_sales_cents INTEGER NOT NULL,
    net_sales_cents INTEGER NOT NULL,
    discounts_cents INTEGER NOT NULL,
    refunds_cents INTEGER NOT NULL,
    transaction_count INTEGER NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('live', 'backfilled')),
    saved_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (shop_slug, date)
  );

  CREATE TABLE IF NOT EXISTS square_item_sales (
    shop_slug TEXT NOT NULL,
    date TEXT NOT NULL,
    item_name TEXT NOT NULL,
    variation_name TEXT NOT NULL DEFAULT '',
    quantity REAL NOT NULL,
    net_revenue_cents INTEGER NOT NULL,
    PRIMARY KEY (shop_slug, date, item_name, variation_name)
  );

  CREATE TABLE IF NOT EXISTS square_hourly_sales (
    shop_slug TEXT NOT NULL,
    date TEXT NOT NULL,
    hour INTEGER NOT NULL,
    net_sales_cents INTEGER NOT NULL,
    transaction_count INTEGER NOT NULL,
    PRIMARY KEY (shop_slug, date, hour)
  );

  -- Item sales broken down by hour of day, not just by day (square_item_sales)
  -- or by whole-shop hour (square_hourly_sales) — lets "which hour sells the
  -- most grab-n-go cans at each shop" be answered per item/size, not just
  -- per whole-order sales. Written in the same nightly pass as the other
  -- square_* tables, from the same fetched orders (no extra Square calls).
  CREATE TABLE IF NOT EXISTS square_item_hourly_sales (
    shop_slug TEXT NOT NULL,
    date TEXT NOT NULL,
    hour INTEGER NOT NULL,
    item_name TEXT NOT NULL,
    variation_name TEXT NOT NULL DEFAULT '',
    quantity REAL NOT NULL,
    net_revenue_cents INTEGER NOT NULL,
    PRIMARY KEY (shop_slug, date, hour, item_name, variation_name)
  );

  -- Which of a day's items sold via Uber Eats specifically (as opposed to
  -- square_item_sales, which is every sale regardless of channel) — lets
  -- "what's selling best/worst on Uber" be answered straight from the
  -- permanent store. Only accumulates from UBER_EATS_TRACKING_START_DATE
  -- (shop-reports.js) onward, same as square_daily_totals.uber_eats_*.
  CREATE TABLE IF NOT EXISTS square_uber_item_sales (
    shop_slug TEXT NOT NULL,
    date TEXT NOT NULL,
    item_name TEXT NOT NULL,
    variation_name TEXT NOT NULL DEFAULT '',
    quantity REAL NOT NULL,
    net_revenue_cents INTEGER NOT NULL,
    PRIMARY KEY (shop_slug, date, item_name, variation_name)
  );

  -- One row per real Square order, saved permanently so a past day's
  -- itemised transaction detail (exact time, items, discount, payment type —
  -- see search_square_transactions in mcp-server.js) is instant instead of a
  -- live Square call every time. items_json is a small pre-formatted array,
  -- not normalized into a child table — square_item_sales/
  -- square_item_hourly_sales already cover querying by item name; this table
  -- is for looking at individual transactions.
  CREATE TABLE IF NOT EXISTS square_transactions (
    shop_slug TEXT NOT NULL,
    order_id TEXT NOT NULL,
    date TEXT NOT NULL,
    created_at TEXT NOT NULL,
    total_cents INTEGER NOT NULL,
    discount_cents INTEGER NOT NULL DEFAULT 0,
    payment_type TEXT NOT NULL,
    is_uber_eats INTEGER NOT NULL DEFAULT 0,
    items_json TEXT NOT NULL,
    PRIMARY KEY (shop_slug, order_id)
  );
  CREATE INDEX IF NOT EXISTS idx_square_transactions_shop_date ON square_transactions(shop_slug, date);

  CREATE TABLE IF NOT EXISTS square_discounts (
    shop_slug TEXT NOT NULL,
    date TEXT NOT NULL,
    discount_name TEXT NOT NULL,
    amount_cents INTEGER NOT NULL,
    PRIMARY KEY (shop_slug, date, discount_name)
  );

  -- One row per actual Tanda shift. cost_source = 'missing' means Tanda's
  -- show_costs=true gave no cost for this shift (rare in practice — every
  -- APPROVED shift sampled during development had one) — cost_cents is
  -- NULL in that case rather than a guessed figure: Tanda's API has no
  -- documented endpoint for a employee's pay rate/award template to
  -- recompute cost independently, so a missing cost is surfaced (via
  -- tanda_daily_labour.missing_cost_shifts and the monitoring page) rather
  -- than silently estimated.
  -- finish_ts/hours are nullable — a shift with no clock-out is still saved
  -- (no_clock_out = 1) rather than silently dropped, so it can be named in
  -- every labour answer rather than just lowering a count. status is
  -- Tanda's own shift status (APPROVED/PENDING/...), so an unapproved shift
  -- can be flagged too. cost_source 'salaried' means a flat daily rate from
  -- salaried_staff_rates overrode Tanda's own (hourly-award) cost for this
  -- person that day.
  CREATE TABLE IF NOT EXISTS tanda_shifts (
    shop_slug TEXT NOT NULL,
    date TEXT NOT NULL,
    tanda_user_id INTEGER NOT NULL,
    user_name TEXT NOT NULL,
    start_ts INTEGER NOT NULL,
    finish_ts INTEGER,
    hours REAL,
    break_minutes INTEGER NOT NULL DEFAULT 0,
    cost_cents INTEGER,
    cost_source TEXT NOT NULL CHECK (cost_source IN ('tanda', 'missing', 'salaried')),
    status TEXT,
    no_clock_out INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (shop_slug, date, tanda_user_id, start_ts)
  );

  -- Square Loyalty members (Essendon only for now — see LOYALTY_SHOPS in
  -- shop-reports.js; add a shop there, no changes needed here, to switch
  -- loyalty on somewhere else later). phone is stored (needed to identify
  -- a member) but never surfaced anywhere a staff member can see it —
  -- admin-only lookups/pages only.
  CREATE TABLE IF NOT EXISTS loyalty_members (
    shop_slug TEXT NOT NULL,
    loyalty_account_id TEXT NOT NULL,
    customer_id TEXT,
    name TEXT,
    phone TEXT,
    points_balance INTEGER NOT NULL DEFAULT 0,
    lifetime_points INTEGER NOT NULL DEFAULT 0,
    enrolled_at TEXT,
    last_visit_at TEXT,
    saved_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (shop_slug, loyalty_account_id)
  );

  -- One row per shop per day: points earned/redeemed and rewards actually
  -- used, from Square Loyalty events — saved nightly, same pattern as
  -- square_daily_totals (never overwritten by date, only that date's row).
  CREATE TABLE IF NOT EXISTS loyalty_daily_activity (
    shop_slug TEXT NOT NULL,
    date TEXT NOT NULL,
    points_earned INTEGER NOT NULL DEFAULT 0,
    points_redeemed INTEGER NOT NULL DEFAULT 0,
    rewards_redeemed_count INTEGER NOT NULL DEFAULT 0,
    new_members INTEGER NOT NULL DEFAULT 0,
    saved_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (shop_slug, date)
  );

  -- Each staff member's base hourly pay rate, pulled from Tanda (the
  -- undocumented show_wages=true param on /users, same discovery pattern as
  -- show_costs on /shifts) and refreshed weekly. Tanda doesn't expose a flat
  -- weekend/public-holiday RATE per user anywhere in its API — penalty
  -- loading is applied by its own award-interpretation engine per shift,
  -- already reflected in tanda_shifts.cost_cents for any actually-worked
  -- shift, not as a standalone number here. Admin-only — never shown
  -- anywhere a staff member can see it.
  CREATE TABLE IF NOT EXISTS tanda_pay_rates (
    tanda_user_id INTEGER PRIMARY KEY,
    user_name TEXT NOT NULL,
    hourly_rate_cents INTEGER,
    award_template_id INTEGER,
    active INTEGER NOT NULL DEFAULT 1,
    saved_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  -- Staff paid a flat daily rate rather than Tanda's hourly award costing —
  -- empty until Joel adds real figures (see /kitchen/admin/salaried-staff).
  -- When a tanda_user_id here has a shift on a given day, that day's cost
  -- for them is this flat rate instead of Tanda's own per-shift cost.
  CREATE TABLE IF NOT EXISTS salaried_staff_rates (
    tanda_user_id INTEGER PRIMARY KEY,
    user_name TEXT NOT NULL,
    daily_salary_cents INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  -- A person's Tanda shifts are filed under whichever department/location
  -- they actually clocked in at, which can be the wrong shop for someone
  -- who works at a different physical shop than their Tanda record implies
  -- (e.g. Armando — filed under Quarter Two, actually works at Highpoint).
  -- Matched by tanda_user_id, never by name. reassigned_shop_slug is the
  -- REPORTING slug (essendon/highpoint/quartertwo).
  CREATE TABLE IF NOT EXISTS staff_shop_reassignments (
    tanda_user_id INTEGER PRIMARY KEY,
    user_name TEXT NOT NULL,
    reassigned_shop_slug TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  -- total_cost_cents is wage cost only (Tanda's own cost_breakdown has no
  -- super field); total_cost_with_super_cents adds the super guarantee rate
  -- below on top — see SUPER_GUARANTEE_RATE in snapshot-jobs.js.
  CREATE TABLE IF NOT EXISTS tanda_daily_labour (
    shop_slug TEXT NOT NULL,
    date TEXT NOT NULL,
    total_hours REAL NOT NULL,
    total_cost_cents INTEGER NOT NULL,
    total_cost_with_super_cents INTEGER NOT NULL,
    missing_cost_shifts INTEGER NOT NULL DEFAULT 0,
    source TEXT NOT NULL CHECK (source IN ('live', 'backfilled')),
    saved_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (shop_slug, date)
  );

  -- Each shift's cost is prorated across the hours it overlaps (a shift
  -- spanning 3 hours at a flat rate contributes 1/3 of its cost to each).
  CREATE TABLE IF NOT EXISTS tanda_hourly_labour (
    shop_slug TEXT NOT NULL,
    date TEXT NOT NULL,
    hour INTEGER NOT NULL,
    hours REAL NOT NULL,
    cost_cents INTEGER NOT NULL,
    PRIMARY KEY (shop_slug, date, hour)
  );

  -- One row per shop per date the nightly/backfill job has attempted —
  -- the source of truth for the monitoring page (last saved day, gaps,
  -- retry count) and for deciding whether a date still needs (re)trying.
  CREATE TABLE IF NOT EXISTS nightly_snapshot_log (
    shop_slug TEXT NOT NULL,
    date TEXT NOT NULL,
    square_status TEXT NOT NULL CHECK (square_status IN ('ok', 'failed')),
    tanda_status TEXT NOT NULL CHECK (tanda_status IN ('ok', 'failed')),
    error_message TEXT,
    retry_count INTEGER NOT NULL DEFAULT 0,
    is_backfilled INTEGER NOT NULL DEFAULT 0,
    attempted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    alert_sent INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (shop_slug, date)
  );
`);

// This table briefly existed with a different (numeric par/suggested-qty)
// structure before the real booklet-based design replaced it — dropped
// since nothing was ever successfully submitted to it.
db.exec("DROP TABLE IF EXISTS stock_check_items");

// Seed each shop with a default $500 float — kitchen can edit per shop from
// the EOD Cash Sheets admin page if a store's actual float differs.
const FLOAT_SEED_SHOPS = ["essendon", "highpoint", "mooneeponds", "melbournecentral"];
const insertFloat = db.prepare(
  "INSERT OR IGNORE INTO shop_float_settings (shop_slug, float_cents) VALUES (?, 50000)"
);
for (const slug of FLOAT_SEED_SHOPS) insertFloat.run(slug);

// Seed cookie_bake_targets once (editable later — never overwrite existing rows).
const COOKIE_BAKE_SEED = {
  1: { chocchip: 28, mnm: 20 }, // Monday
  2: { chocchip: 28, mnm: 22 }, // Tuesday
  3: { chocchip: 30, mnm: 22 }, // Wednesday
  4: { chocchip: 39, mnm: 28 }, // Thursday
  5: { chocchip: 32, mnm: 30 }, // Friday
  6: { chocchip: 35, mnm: 32 }, // Saturday
  0: { chocchip: 38, mnm: 32 }, // Sunday
};
const insertBakeTarget = db.prepare(
  "INSERT OR IGNORE INTO cookie_bake_targets (weekday, chocchip_qty, mnm_qty) VALUES (?, ?, ?)"
);
for (const [weekday, qty] of Object.entries(COOKIE_BAKE_SEED)) {
  insertBakeTarget.run(Number(weekday), qty.chocchip, qty.mnm);
}

// Idempotent migrations for columns added after initial release — safe to
// run on every boot, including against the existing production database.
function ensureColumn(table, column, definition) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}
ensureColumn("items", "par_level", "INTEGER");
// Del Re: each shop has its own item list and pars; orders keep the count.
ensureColumn("delre_items", "shop_id", "INTEGER REFERENCES users(id)");
ensureColumn("delre_orders", "submitted_by", "TEXT");
ensureColumn("delre_orders", "extra_notes", "TEXT");
ensureColumn("delre_orders", "message_text", "TEXT");
ensureColumn("delre_order_items", "category", "TEXT");
ensureColumn("delre_order_items", "par_level", "REAL");
ensureColumn("orders", "is_late", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("order_items", "current_stock", "INTEGER");
ensureColumn("shop_item_pars", "par_level_weekend", "INTEGER");
ensureColumn("items", "price", "REAL");
ensureColumn("items", "shop_id", "INTEGER REFERENCES users(id)"); // NULL = visible to all shops; set = that shop only
// Which kitchen prep station an item belongs to, for grouping the food
// order email the way the kitchen actually works (toasties together,
// wraps together, etc) — independent of the shop-facing ordering menu
// categories, which are organized for browsing, not prep.
ensureColumn("items", "kitchen_section", "TEXT NOT NULL DEFAULT 'extras'");
// Which individual staff member (by name, resolved from their PIN) placed
// or most recently edited this order — shop_id alone only identifies the
// store, not the person, so this is what makes an order attributable.
ensureColumn("orders", "placed_by", "TEXT");
// Quarter Two trades at night on Friday/Saturday on top of its normal day
// trade, so those two days need a second EFTPOS/cash figure for the night
// shift — null for every other shop/day.
ensureColumn("eod_cash_sheets", "nights_eftpos_cents", "INTEGER");
ensureColumn("eod_cash_sheets", "nights_cash_cents", "INTEGER");
// Quarter Two runs two separate Uber Eats storefronts out of the same
// kitchen — its own venue account and the delivery-only "Melt Club" brand
// — so its generic "Uber Sales" field is split into these two for this
// shop only; uber_sales_cents still stores their sum for display
// consistency with every other shop's single Uber column.
ensureColumn("eod_cash_sheets", "quartertwo_uber_cents", "INTEGER");
ensureColumn("eod_cash_sheets", "melt_club_uber_cents", "INTEGER");
// staff_discrepancy_cents/hub_discrepancy_cents/maths_mismatch/note briefly
// existed for a staff-vs-hub reconciliation flow (staff typed their own
// discrepancy, the hub pulled cash sales live from Square and compared) —
// since superseded by a simpler flow where staff type both the till amount
// and the cash sales themselves and discrepancy_cents is the one figure.
// Columns kept (always null going forward) so old rows' history isn't lost.
// flag_over_threshold lives on; it's still set from discrepancy_cents.
ensureColumn("eod_cash_sheets", "staff_discrepancy_cents", "INTEGER");
ensureColumn("eod_cash_sheets", "hub_discrepancy_cents", "INTEGER");
ensureColumn("eod_cash_sheets", "maths_mismatch", "INTEGER");
ensureColumn("eod_cash_sheets", "flag_over_threshold", "INTEGER");
ensureColumn("eod_cash_sheets", "note", "TEXT");

// eod_cash_sheets predates the day/night sheet split — its UNIQUE constraint
// was (shop_slug, report_date), which can't hold a separate night sheet for
// the same shop/date. SQLite can't alter a table's UNIQUE constraint in
// place, so this rebuilds the table under the correct constraint, carrying
// every existing row over untouched (as sheet_type='day', since the old
// system never had a night sheet concept) — no history is lost or changed.
// Guarded so it only ever runs once, on whichever boot first sees the old
// shape.
{
  const hasSheetType = db
    .prepare("PRAGMA table_info(eod_cash_sheets)")
    .all()
    .some((c) => c.name === "sheet_type");
  if (!hasSheetType) {
    db.exec(`
      CREATE TABLE eod_cash_sheets_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        shop_slug TEXT NOT NULL,
        report_date TEXT NOT NULL,
        sheet_type TEXT NOT NULL DEFAULT 'day' CHECK (sheet_type IN ('day', 'night')),
        till_amount_cents INTEGER NOT NULL,
        eftpos_sales_cents INTEGER,
        uber_sales_cents INTEGER,
        cash_sales_cents INTEGER NOT NULL,
        float_cents INTEGER NOT NULL,
        cash_amount_cents INTEGER NOT NULL,
        discrepancy_cents INTEGER NOT NULL,
        nights_eftpos_cents INTEGER,
        nights_cash_cents INTEGER,
        quartertwo_uber_cents INTEGER,
        melt_club_uber_cents INTEGER,
        staff_discrepancy_cents INTEGER,
        hub_discrepancy_cents INTEGER,
        maths_mismatch INTEGER,
        flag_over_threshold INTEGER,
        note TEXT,
        submitted_by TEXT,
        submitted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(shop_slug, report_date, sheet_type)
      );
      INSERT INTO eod_cash_sheets_new (
        id, shop_slug, report_date, sheet_type, till_amount_cents, eftpos_sales_cents,
        uber_sales_cents, cash_sales_cents, float_cents, cash_amount_cents, discrepancy_cents,
        nights_eftpos_cents, nights_cash_cents, quartertwo_uber_cents, melt_club_uber_cents,
        staff_discrepancy_cents, hub_discrepancy_cents, maths_mismatch, flag_over_threshold, note,
        submitted_by, submitted_at
      )
      SELECT
        id, shop_slug, report_date, 'day', till_amount_cents, eftpos_sales_cents,
        uber_sales_cents, cash_sales_cents, float_cents, cash_amount_cents, discrepancy_cents,
        nights_eftpos_cents, nights_cash_cents, quartertwo_uber_cents, melt_club_uber_cents,
        staff_discrepancy_cents, hub_discrepancy_cents, maths_mismatch, flag_over_threshold, note,
        submitted_by, submitted_at
      FROM eod_cash_sheets;
      DROP TABLE eod_cash_sheets;
      ALTER TABLE eod_cash_sheets_new RENAME TO eod_cash_sheets;
    `);
  }
}

// Default discrepancy flag threshold — editable later from the EOD Cash
// admin page without a code change.
db.prepare("INSERT OR IGNORE INTO app_settings (key, value) VALUES ('eod_cash_discrepancy_threshold_cents', '2000')").run();
// Uber Eats orders placed through a shop's own Square account (confirmed
// live: Square tags these orders with source.name = "Uber Eats", distinct
// from every other order which has no source field at all) — already
// included in net_sales_cents like any other order, broken out here as its
// own figure too. Unrelated to the manual eod_cash_sheets Uber fields above
// (those are for shops whose Uber orders DON'T flow through Square).
ensureColumn("square_daily_totals", "uber_eats_net_sales_cents", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("square_daily_totals", "uber_eats_order_count", "INTEGER NOT NULL DEFAULT 0");
// QTR Order Ahead (qtr-rewards app) sales, broken out the same way as Uber
// Eats above — see isOrderAheadOrder/classifyChannel in shop-reports.js.
// Already included in net_sales_cents.
ensureColumn("square_daily_totals", "order_ahead_net_sales_cents", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("square_daily_totals", "order_ahead_order_count", "INTEGER NOT NULL DEFAULT 0");
// Where each saved transaction came from: 'order_ahead', 'uber', 'pos'
// (in-store register) or 'other'. NULL only on rows saved before this
// column existed and not yet re-snapshotted (see backfillChannels in
// snapshot-jobs.js, which re-pulls the last 90 days once).
ensureColumn("square_transactions", "channel", "TEXT");
// The Order Ahead app's own order number (Square reference_id), so a saved
// Order Ahead sale can be matched to the customer's order — NULL otherwise.
ensureColumn("square_transactions", "order_ahead_number", "TEXT");
db.exec("CREATE INDEX IF NOT EXISTS idx_square_transactions_shop_channel_date ON square_transactions(shop_slug, channel, date)");
// stock_checks already existed (from the brief numeric-par version of this
// feature) before "notes" was added to its CREATE TABLE statement above —
// CREATE TABLE IF NOT EXISTS won't retrofit a column onto an existing
// table, hence the explicit migration.
ensureColumn("stock_checks", "notes", "TEXT");

// Stock Check moved from a tick-box "needs topping up" model to a real
// par_level (number) vs current_stock (number staff count) model, so the
// generated stocklist is an actual computed shortfall, not just a tick.
ensureColumn("stock_checklist_items", "par_level", "REAL");
ensureColumn("stock_checklist_items", "par_unit", "TEXT");
ensureColumn("stock_check_entries", "current_stock", "REAL");
ensureColumn("stock_check_entries", "par_level", "REAL");
ensureColumn("stock_check_entries", "par_unit", "TEXT");
ensureColumn("stock_check_entries", "shortfall", "REAL");

// Manual catering orders originally had no concept of quote/confirmed state
// or payment — every one entered was assumed confirmed. These are nullable
// so every pre-existing row (all confirmed, paid-status unknown) is
// unaffected; NULL status/payment_status means "not tracked" (treat as the
// old assumed-confirmed behaviour), not "quoted"/"unpaid".
ensureColumn("catering_orders_manual", "status", "TEXT"); // 'quoted' | 'pending' | 'confirmed' | NULL
ensureColumn("catering_orders_manual", "payment_status", "TEXT"); // 'paid' | 'unpaid' | NULL
ensureColumn("catering_orders_manual", "surcharge_cents", "INTEGER"); // public holiday / weekend surcharge, if any
// Links two or more rows that are really one quote/booking split across
// separate event dates (e.g. a two-day job), so they can be shown together
// without forcing them onto a single event_date.
ensureColumn("catering_orders_manual", "group_ref", "TEXT");

// The shop account seeded as "QTR Moonee Ponds" now trades as Quarter Two
// — same account, slug and data, just a new display name.
db.prepare(
  "UPDATE users SET name = 'Quarter Two' WHERE slug = 'mooneeponds' AND role = 'shop' AND name != 'Quarter Two'"
).run();

// Essendon's real "Stocklist & Par" booklet, transcribed directly, with
// every item now given a real numeric par level + unit (Joel's own figures)
// so the stock check can compute an actual shortfall instead of a tick box.
// Oats/Yoghurt/Chia were dropped — those are tracked by the Grab n Go
// ordering flow now, not this checklist. "Retail Shelf" (originally one
// line covering three pack sizes) is split into one line per size.
// Only Essendon is seeded for now, other shops get their own list later.
const ESSENDON_STOCK_CHECKLIST = [
  ["Almond Milk", 3, "boxes"],
  ["Soy Milk", 2, "boxes"],
  ["Oat Milk", 2, "boxes"],
  ["Lactose Free Milk", 1, "box"],
  ["Mont Blanc Cream", 1, "bottle"],
  ["Maca Cream", 1, "bottle"],
  ["4oz Cups", 2, "sleeves"],
  ["4oz Lids", 2, "sleeves"],
  ["6oz Cups", 4, "sleeves"],
  ["8oz Cups", 4, "sleeves"],
  ["8oz Lids", 8, "sleeves"],
  ["12oz Cups", 4, "sleeves"],
  ["16oz Lids", 2, "sleeves"],
  ["Can Lids", 2, "sleeves"],
  ["Cans", 4, "crates"],
  ["Lunch Boxes", 1, "sleeve"],
  ["Burger Boxes", 1, "sleeve"],
  ["Napkins", 2, "packs"],
  ["Paper Bags", 2, "packs"],
  ["Uber Bags", 15, "bags"],
  ["Cup Trays", 30, "trays"],
  ["Straws", 2, "packs"],
  ["Paper Sheets", 1, "sheet"],
  ["Sweetener", 2, "cups"],
  ["Raw Sugar", 2, "cups"],
  ["Matcha", 1, "bottle"],
  ["Chocolate Powder", 2, "bags"],
  ["Sugar", 2, "bags"],
  ["Chai", 2, "bags"],
  ["Honey", 1, "bottle"],
  ["Ice Cream", 1, "container"],
  ["Pro Ball", 4, "boxes"],
  ["Chocolate Syrup", 1, "bottle"],
  ["Syrups", 2, "bottles"],
  ["Water", 10, "bottles"],
  ["Sparkling Water", 10, "bottles"],
  ["Retail Shelf (1kg)", 6, "bags"],
  ["Retail Shelf (500g)", 6, "bags"],
  ["Retail Shelf (250g)", 6, "bags"],
];

// Items the booklet used to track here that are now tracked elsewhere.
db.prepare(
  "DELETE FROM stock_checklist_items WHERE shop_slug = 'essendon' AND name IN ('Oats', 'Yoghurt', 'Chia', 'Retail Shelf')"
).run();

const insertChecklistItem = db.prepare(
  "INSERT INTO stock_checklist_items (shop_slug, name, par_standard, par_level, par_unit, sort_order) VALUES ('essendon', ?, ?, ?, ?, ?)"
);
const updateChecklistItemPar = db.prepare(
  "UPDATE stock_checklist_items SET par_standard = ?, par_level = ?, par_unit = ?, sort_order = ? WHERE shop_slug = 'essendon' AND name = ?"
);
const findChecklistItem = db.prepare("SELECT id FROM stock_checklist_items WHERE shop_slug = 'essendon' AND name = ?");
ESSENDON_STOCK_CHECKLIST.forEach(([name, parLevel, parUnit], i) => {
  const parStandard = `${parLevel} ${parUnit}`;
  if (findChecklistItem.get(name)) {
    updateChecklistItemPar.run(parStandard, parLevel, parUnit, i, name);
  } else {
    insertChecklistItem.run(name, parStandard, parLevel, parUnit, i);
  }
});

// Roasting Warehouse Order seed data — Joel's own par levels and ex-GST
// prices for the Essendon and Highpoint roasting-warehouse stock. par 0
// marks an "order as needed" item (no on-hand count, just an add-to-order
// quantity). [name, unit, par, priceExGstDollars].
const WAREHOUSE_ITEMS_BY_SHOP = {
  essendon: {
    coffee: [
      ["Evolve Blend", "kg", 90, 28.0],
      ["Evolve Blend 500g", "bag", 3, 18.0],
      ["Evolve Blend 250g", "bag", 2, 9.0],
      ["Decaf Ground", "kg", 1, 35.0],
      ["Evolve Pods 6x10 (60U)", "box", 1, 45.0],
      ["RW Cold Brew 2L", "bottle", 2, 18.0],
    ],
    milk: [
      ["Mont Blanc 2L", "bottle", 7, 19.0],
      ["Alternative Dairy Co. Oatmeal Milk 12x1L", "box", 5, 35.44],
      ["Milk Lab Almond (10 boxes)", "pack", 3, 270.0],
      ["Milk Lab Lactose Free 12x1L", "box", 3, 32.0],
    ],
    syrups: [
      ["Arkadia Caramel Syrup 6x1L", "box", 2, 75.89],
      ["Arkadia Vanilla Syrup 6x1L", "box", 1, 75.89],
      ["Arkadia Sugar Syrup 1L", "bottle", 1, 14.37],
      ["Nouveau Sticky Chai 1kg", "bag", 1, 38.0],
      ["Chai Arkadia Spice Powder 12kg", "box", 1, 212.28],
      ["Arkadia Matcha Chai Powder 12kg", "box", 1, 266.0],
      ["Chocolate 20% Powder 12kg", "box", 1, 98.18],
      ["Panella Sugar 10kg", "box", 1, 95.45],
    ],
    packaging: [["Unbranded P/Can 280ml (200pc)", "box", 4, 170.0]],
    order_as_needed: [
      ["Tiger Nut Barista Milk 6x1L", "box", 0, 25.0],
      ["Happy Days Pods 6x10", "box", 0, 45.0],
      ["Early Bird Pods 6x10", "box", 0, 45.0],
      ["Arkadia Hazelnut Syrup 1L", "bottle", 0, 13.35],
      ["Strawberry Syrup 1.3L", "bottle", 0, 23.0],
      ["Sweetener (500pc)", "box", 0, 26.5],
      ["Register Rolls 80x80mm (box)", "box", 0, 33.5],
      ["S. Pellegrino Sparkling 250ml x 24", "box", 0, 31.5],
      ["BLU Bottled Water (12)", "box", 0, 20.0],
      ["Frosted 380ml Round T/A Cups (500)", "box", 0, 66.0],
      ["Frosted U-Cup Lids (500)", "box", 0, 31.5],
    ],
  },
  highpoint: {
    coffee: [
      ["Evolve Blend", "kg", 114, 28.0],
      ["Happy Days Blend", "kg", 12, 28.0],
      ["Evolve Blend 500g", "bag", 3, 18.0],
      ["Evolve Blend 250g", "bag", 2, 9.0],
      ["Early Bird Blend 500g", "bag", 2, 18.0],
      ["Early Bird Blend 250g", "bag", 1, 9.0],
      ["Premium Blend 500g", "bag", 2, 18.0],
      ["Premium Blend 250g", "bag", 2, 9.0],
      ["Happy Days Blend 500g", "bag", 2, 18.0],
      ["Happy Days Blend 250g", "bag", 1, 9.0],
      ["Espresso Blend 500g", "bag", 1, 18.0],
      ["Espresso Blend 250g", "bag", 1, 9.0],
      ["El Presidente 500g", "bag", 1, 18.0],
      ["Decaf Ground", "kg", 2, 35.0],
      ["Evolve Pods 6x10 (60U)", "box", 1, 45.0],
      ["RW Cold Brew 2L", "bottle", 4, 18.0],
    ],
    milk: [
      ["Mont Blanc 2L", "bottle", 37, 19.0],
      ["Milk Lab Almond Milk", "box", 16, 30.9],
      ["Happy Happy Soy Boy", "box", 9, 20.36],
      ["Alternative Dairy Co. Oatmeal Milk 12x1L", "box", 6, 35.44],
      ["Milk Lab Lactose Free 12x1L", "box", 3, 32.0],
    ],
    syrups: [
      ["Arkadia Caramel Syrup 6x1L", "box", 4, 75.89],
      ["Arkadia Vanilla Syrup 6x1L", "box", 1, 75.89],
      ["Arkadia Sugar Syrup 1L", "bottle", 1, 14.37],
      ["Chocolate 20% Powder 12kg", "box", 1, 98.18],
      ["Nouveau Ceremonial Matcha 1kg", "bag", 1, 150.0],
      ["Chai Arkadia Spice Powder 12kg", "box", 1, 212.28],
      ["Panella Sugar 10kg", "box", 1, 95.45],
    ],
    biscuits: [
      ["Almond Crescents", "ea", 1, 62.0],
      ["Honey & Walnut Biscuits", "ea", 1, 62.0],
      ["Vanilla Twists", "ea", 1, 62.0],
      ["Jam Daisies", "ea", 1, 62.0],
      ["Choc Fingers", "ea", 1, 62.0],
      ["Monte Carlo Biscuits", "ea", 1, 62.0],
      ["Pistachio Fingers", "ea", 1, 62.0],
    ],
    order_as_needed: [
      ["S. Pellegrino Sparkling PET 500ml x 24", "box", 0, 34.37],
      ["S. Pellegrino Sparkling 250ml x 24", "box", 0, 31.5],
      ["Arkadia Matcha Chai Powder 12kg", "box", 0, 266.0],
      ["Nouveau Sticky Chai 1kg", "bag", 0, 38.0],
      ["Happy Days Pods 6x10", "box", 0, 45.0],
      ["El Presidente 250g", "bag", 0, 9.0],
      ["Milk Lab Coconut Milk (box)", "box", 0, 28.0],
      ["English Breakfast (100 bags)", "box", 0, 31.05],
      ["Spring Green (100 bags)", "box", 0, 31.05],
      ["Sweetener (500pc)", "box", 0, 26.5],
    ],
  },
};

// Insert-if-missing only — once seeded, Joel's own edits via the Warehouse
// Items admin screen (par/price/name/category changes) are the source of
// truth, so this must never overwrite an existing row on a later restart
// the way the stock checklist re-sync above does.
const insertWarehouseItem = db.prepare(
  "INSERT INTO warehouse_items (shop_slug, category, name, unit, par_level, price_cents, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?)"
);
// Seeded once per shop, only while it has no items, so anything renamed or
// deleted in the admin screen stays that way after a restart.
const shopHasWarehouseItems = db.prepare("SELECT 1 FROM warehouse_items WHERE shop_slug = ? LIMIT 1");
Object.entries(WAREHOUSE_ITEMS_BY_SHOP).forEach(([shopSlug, itemsByCategory]) => {
  if (shopHasWarehouseItems.get(shopSlug)) return;
  Object.entries(itemsByCategory).forEach(([category, items]) => {
    items.forEach(([name, unit, par, priceDollars], i) => {
      insertWarehouseItem.run(shopSlug, category, name, unit, par, Math.round(priceDollars * 100), i);
    });
  });
});

// Starting prices are the full (undiscounted, in-store) weekday prices rung up
// on Square between 22 Nov and 21 Dec 2026. Also seeded once per shop.
// [name, price, cost]: cost is what the kitchen charged the shops in Dec 2026
// where it makes the item, otherwise the figure in cogs-data.js. Combos add a
// medium coffee. No third value = cost not known.
const FOOD_MENU_PRICES_BY_SHOP = {
  essendon: {
    breakfast: [["Bacon & egg muffin", 9.5, 3.8]],
    toasties: [
      ["Ham & cheese toastie", 9.5, 4],
      ["Chicken avo toastie", 15, 5],
      ["Mushroom toastie", 13, 4],
    ],
    wraps_pies: [
      ["Sweet chilli chicken wrap", 14.9, 4.8],
      ["Halloumi pie", 9, 3.3],
      ["Spanakopita", 9.5, 3.42],
    ],
    pastries: [
      ["Croissant", 6.2, 1.94],
      ["Ham & cheese croissant", 9.5, 4],
      ["Almond croissant", 7.2, 2.69],
      ["Chocolate croissant", 6.4, 2.04],
      ["Dubai croissant", 9, 4.08],
      ["Chocolate twist", 5.5, 2.24],
      ["Danish", 6.2, 2.19],
      ["Scroll", 9, 2.8],
      ["Cronut", 6.5, 2.96],
      ["Jam donut", 6, 2.5],
      ["Portuguese tart", 5.5, 1.84],
    ],
    sweets: [
      ["Carrot cake", 9, 3],
      ["Banana bread", 6.5, 2],
      ["Sweet muffin", 6.5, 2.5],
      ["Brownie", 6.5, 3.06],
      ["Cookie (choc chip or M&M)", 6.3, 1.15],
      ["Cookie box", 12],
      ["Protein ball", 4, 1.4],
      ["Protein balls, 3 pack", 10, 4.2],
    ],
    grab_n_go: [
      ["Nutella protein oats", 9.5, 3],
      ["Biscoff protein oats", 9.5, 3],
      ["Vanilla protein oats", 9, 3],
      ["Blueberry protein chia pudding", 9, 3],
      ["Mango protein chia pudding", 9, 3],
      ["Yoghurt & granola (all flavours)", 8.5, 3],
    ],
    coffee_combos: [
      ["Bacon & egg muffin", 13, 4.39],
      ["Ham & cheese toastie", 13, 4.59],
      ["Ham & cheese croissant", 13, 4.61],
    ],
  },
  highpoint: {
    breakfast: [
      ["Bacon & egg muffin", 9.2, 3.8],
      ["Egg & bacon wrap", 9, 4.5],
      ["Egg & spinach wrap", 9, 3.8],
      ["Egg & spinach muffin", 9],
    ],
    toasties: [
      ["Ham & cheese toastie", 9, 4],
      ["Ham, cheese & tomato toastie", 9, 4],
      ["Cheese toastie", 8, 3.5],
      ["Cheese & tomato toastie", 8.5, 3.5],
      ["Chicken avo toastie", 14, 5],
      ["Chicken schnitzel & slaw toastie", 14, 5],
      ["Mushroom toastie", 12.5, 4],
      ["Veg toastie", 12.5, 4],
      ["Lamb ragu toastie", 16, 7],
      ["Birria toastie", 16, 5.5],
    ],
    wraps_pies: [
      ["Sweet chilli chicken wrap", 12, 4.8],
      ["Chicken caesar wrap", 12, 4],
      ["Halloumi pie", 9, 3.3],
      ["Spanakopita", 9.2, 3.42],
      ["Pumpkin triangle", 8.5, 3.42],
    ],
    pastries: [
      ["Croissant", 6.2, 1.94],
      ["Ham & cheese croissant", 9.5, 4],
      ["Ham, cheese & tomato croissant", 9],
      ["Almond croissant", 6.8, 2.69],
      ["Chocolate croissant", 6.2, 2.04],
      ["Chocolate twist", 5.2, 2.24],
      ["Danish", 6.2, 2.19],
      ["Scroll", 8, 2.8],
      ["Jam donut", 6, 2.5],
      ["Pastry box, 3 for $12", 12],
    ],
    sweets: [
      ["Carrot cake", 9.2, 3],
      ["Banana bread", 6.5, 2],
      ["Sweet muffin", 6.5, 2.5],
      ["Brownie", 6.4, 3.06],
      ["Cookie (choc chip or M&M)", 6.2, 1.15],
      ["Cookie box", 12],
      ["Cookie packet", 12, 5.9],
      ["Slices (all flavours)", 7],
      ["Protein ball", 4.5, 1.4],
      ["Protein balls, 3 pack", 10, 4.2],
    ],
    grab_n_go: [
      ["Nutella protein oats", 8.5, 3],
      ["Biscoff protein oats", 8.5, 3],
      ["Vanilla protein oats", 8.5, 3],
      ["Berry protein chia", 8.5, 3],
      ["Mango protein chia", 8.5, 3],
      ["Yoghurt & granola (berry or mango)", 8, 3],
      ["GNG combo (any grab n go can)", 6, 3],
    ],
    coffee_combos: [
      ["Bacon & egg muffin", 12.5, 4.39],
      ["Ham & cheese toastie", 12.5, 4.59],
      ["Ham & cheese croissant", 12.5, 4.61],
      ["Wrap", 12.5, 5.39],
    ],
  },
};
const foodMenuNeedsCosts = !db
  .prepare("PRAGMA table_info(food_menu_prices)")
  .all()
  .some((c) => c.name === "cost_cents");
ensureColumn("food_menu_prices", "cost_cents", "INTEGER"); // NULL = cost not known yet

const shopHasFoodMenuPrices = db.prepare("SELECT 1 FROM food_menu_prices WHERE shop_slug = ? LIMIT 1");
const insertFoodMenuPrice = db.prepare(
  "INSERT INTO food_menu_prices (shop_slug, category, name, price_cents, cost_cents, sort_order) VALUES (?, ?, ?, ?, ?, ?)"
);
const fillFoodMenuCost = db.prepare(
  "UPDATE food_menu_prices SET cost_cents = ? WHERE shop_slug = ? AND category = ? AND name = ? AND cost_cents IS NULL"
);
const toCents = (dollars) => (dollars === undefined ? null : Math.round(dollars * 100));
db.transaction(() => {
  Object.entries(FOOD_MENU_PRICES_BY_SHOP).forEach(([shopSlug, itemsByCategory]) => {
    const seeded = Boolean(shopHasFoodMenuPrices.get(shopSlug));
    Object.entries(itemsByCategory).forEach(([category, items]) => {
      items.forEach(([name, price, cost], i) => {
        if (!seeded) insertFoodMenuPrice.run(shopSlug, category, name, toCents(price), toCents(cost), i);
        // Runs once, when the cost column is first added to an existing list.
        else if (foodMenuNeedsCosts) fillFoodMenuCost.run(toCents(cost), shopSlug, category, name);
      });
    });
  });
})();

// Food whose cost is more than this % of its weekday price is flagged.
db.prepare("INSERT OR IGNORE INTO app_settings (key, value) VALUES ('food_cog_limit_pct', '34')").run();

function seedIfEmpty() {
  const userCount = db.prepare("SELECT COUNT(*) AS c FROM users").get().c;
  if (userCount === 0) {
    const insertUser = db.prepare(
      "INSERT INTO users (slug, name, username, password_hash, role) VALUES (?, ?, ?, ?, ?)"
    );
    const shops = [
      ["essendon", "QTR Essendon", "essendon", "QTRESSENDON"],
      ["highpoint", "QTR Highpoint", "highpoint", "QTRHP"],
      ["mooneeponds", "Quarter Two", "mooneeponds", "QTRMP"],
      ["melbournecentral", "QTR Melbourne Central", "melbournecentral", "QTRMC"],
    ];
    for (const [slug, name, username, pw] of shops) {
      insertUser.run(slug, name, username, bcrypt.hashSync(pw, 10), "shop");
    }
    insertUser.run(
      "kitchen",
      "Central Kitchen (Moonee Ponds)",
      "kitchenstaff",
      bcrypt.hashSync("kitchen2026", 10),
      "kitchen"
    );
  }

  const catCount = db.prepare("SELECT COUNT(*) AS c FROM categories").get().c;
  if (catCount === 0) {
    const insertCat = db.prepare(
      "INSERT INTO categories (slug, name, sort_order, is_custom) VALUES (?, ?, ?, ?)"
    );
    const categories = [
      ["food", "Food", 1, 0],
      ["cans", "Grab n Go", 2, 0],
      ["juices", "Juices", 3, 0],
      ["pastries", "Pastries / Cakes", 4, 0],
      ["paper", "Paper Goods", 5, 0],
      ["other", "Other (Custom Request)", 6, 1],
    ];
    const catIds = {};
    for (const [slug, name, sort, isCustom] of categories) {
      const { lastInsertRowid } = insertCat.run(slug, name, sort, isCustom);
      catIds[slug] = lastInsertRowid;
    }

    const insertItem = db.prepare(
      "INSERT INTO items (category_id, name, unit, sort_order, par_level, price, shop_id) VALUES (?, ?, ?, ?, ?, ?, ?)"
    );
    const starterItems = {
      food: [
        ["Egg & Bacon Muffin", "ea", 20, 3.8],
        ["Egg & Bacon Wrap", "ea", null, 4.5],
        ["Egg & Bacon Toastie", "ea", null, 4.5],
        ["Egg & Spinach Wrap", "ea", null, 3.8],
        ["Ham Cheese Croissant", "ea", null, 4.0],
        ["Ham Cheese Toastie", "ea", null, 4.0],
        ["Cheese Toastie", "ea", null, 3.5],
        ["Cheese & Tomato Toastie", "ea"],
        ["Spanakopita", "tray"],
        ["Halloumi Pie", "ea"],
        ["Lamb Ragu Toastie", "ea", null, 7.0],
        ["Nonnas Meatball Toastie", "ea", null, 4.5],
        ["Chicken Schnitz Toastie", "ea", null, 5.0],
        ["Chicken Caesar Wrap", "ea", null, 4.0],
        ["Sweet Chilli Chicken Wrap", "ea", null, 4.8],
        ["Grilled Chicken & Avo Toastie", "ea", null, 5.0],
        ["Mushroom & Cheese Toastie", "ea", null, 4.0],
        ["Pumpkin and Feta Triangle", "ea"],
        ["Vegetarian Toastie", "ea", null, 4.0],
        ["Ruben Bagel", "ea", null, 6.5],
        ["Salmon Bagel", "ea", null, 6.5],
        ["Bacon & Egg Bagel", "ea", null, 5.0],
        ["Birria Toastie", "ea"],
        // Essendon-only ingredient components
        ["Grilled Chicken Pieces", "ea", null, null, "essendon"],
        ["Chicken Schnitzel Pieces", "ea", null, null, "essendon"],
        ["Avocado", "ea", null, null, "essendon"],
        ["Ham", "bundle", null, null, "essendon"],
        ["Walnuts", "container", null, null, "essendon"],
        ["Scroll Icing", "container", null, null, "essendon"],
        ["Granola", "container", null, null, "essendon"],
        ["Mushrooms", "container", null, null, "essendon"],
      ],
      cans: [
        ["Oats - Nutella", "ea", null, 3.0],
        ["Oats - Vanilla", "ea", null, 3.0],
        ["Oats - Biscoff", "ea", null, 3.0],
        ["Berry Chia", "ea", null, 3.0],
        ["Mango Chia", "ea", null, 3.0],
        ["Berry Yoghurt", "ea", null, 3.0],
        ["Mango Yoghurt", "ea", null, 3.0],
      ],
      juices: [
        ["Watermelon Juice", "2L"],
      ],
      pastries: [
        ["Carrot Cake", "cake", null, 45.0],
        ["Banana Bread Loaf", "loaf", null, 14.0],
        ["M&M Cookie", "ea"],
        ["Choc Chip Cookie", "ea"],
        ["Sweet Muffins", "ea", null, 2.5],
      ],
      paper: [
        ["4oz Cups (2,000/box)", "box", null, 66.88],
        ["6oz Cups (1,000/box)", "box", null, 41.26],
        ["8oz Cups (2,000/box)", "box", null, 65.72],
        ["12oz Cups (2,000/box)", "box", null, 72.32],
        ["16oz Cups (1,000/box)", "box", null, 54.33],
        ["63mm Lids (1,000/box)", "box", null, 18.38],
        ["80mm Lids (1,000/box)", "box", null, 25.20],
        ["90mm Lids (1,000/box)", "box", null, 31.71],
        ["BG001 Handled Bags (400/box)", "box", null, 79.26],
        ["BG002 Large Handled Bags (250/box)", "box", null, 67.77],
        ["Burger Boxes (600/box)", "box", null, 84.86],
        ["Small Lunchboxes (600/box)", "box", null, 88.38],
        ["Large Lunchboxes (300/box)", "box", null, 53.88],
        ["G1 Greaseproof Sheets (5,000/box)", "box", null, 118.51],
        ["G2 240x240 Greaseproof (2,000/box)", "box", null, 116.10],
        ["4-Cup Carry Trays (100/box)", "box", null, 17.26],
        ["C1 Containers + Matching Lids (300 sets/box)", "box", null, 35.08],
        ["Straws (10,000/box)", "box", null, 156.57],
        ["500ml Cans + Caps (100/box)", "box", null, 27.81],
        ["Napkins (3,000/box)", "box", null, 75.71],
      ],
    };
    const getShopForSeed = db.prepare("SELECT id FROM users WHERE slug = ? AND role = 'shop'");
    for (const [catSlug, items] of Object.entries(starterItems)) {
      items.forEach(([name, unit, parLevel, price, shopOnlySlug], i) => {
        const shopId = shopOnlySlug ? getShopForSeed.get(shopOnlySlug)?.id ?? null : null;
        insertItem.run(catIds[catSlug], name, unit, i + 1, parLevel ?? null, price ?? null, shopId);
      });
    }
  }
}

// Per-shop par levels — the actual configured values for each store, not
// placeholders. Previously only ever applied via one-off migration scripts
// run against the live database; baked in here so a fresh database (e.g. a
// new hosting provider) comes up fully configured with no manual steps.
function seedParsIfEmpty() {
  const parCount = db.prepare("SELECT COUNT(*) AS c FROM shop_item_pars").get().c;
  if (parCount > 0) return;

  const getItem = db.prepare("SELECT id FROM items WHERE name = ?");
  const getShop = db.prepare("SELECT id FROM users WHERE slug = ? AND role = 'shop'");
  const upsert = db.prepare(
    `INSERT INTO shop_item_pars (shop_id, item_id, par_level, par_level_weekend) VALUES (?, ?, ?, ?)
     ON CONFLICT(shop_id, item_id) DO UPDATE SET par_level = excluded.par_level, par_level_weekend = excluded.par_level_weekend`
  );

  // Highpoint: single shop, weekday-only pars (no weekend variation given).
  const highpointPars = {
    "Egg & Bacon Muffin": 14,
    "Egg & Bacon Wrap": 14,
    "Egg & Bacon Toastie": 6,
    "Egg & Spinach Wrap": 7,
    "Ham Cheese Croissant": 12,
    "Ham Cheese Toastie": 14,
    "Cheese Toastie": 6,
    Spanakopita: 1,
    "Halloumi Pie": 6,
    "Lamb Ragu Toastie": 6,
    "Nonnas Meatball Toastie": 6,
    "Chicken Schnitz Toastie": 6,
    "Chicken Caesar Wrap": 7,
    "Sweet Chilli Chicken Wrap": 10,
    "Grilled Chicken & Avo Toastie": 12,
    "Mushroom & Cheese Toastie": 4,
    "Pumpkin and Feta Triangle": 6,
    "Vegetarian Toastie": 5,
    "Carrot Cake": 2,
    "Banana Bread Loaf": 2,
    "M&M Cookie": 15,
    "Choc Chip Cookie": 15,
    "Oats - Nutella": 15,
    "Oats - Vanilla": 15,
    "Oats - Biscoff": 15,
    "Berry Chia": 15,
    "Mango Chia": 15,
    "Berry Yoghurt": 15,
    "Mango Yoghurt": 15,
    "Ruben Bagel": 6,
    "Salmon Bagel": 6,
    "Bacon & Egg Bagel": 6,
    "Sweet Muffins": 6,
    "Birria Toastie": 6,
  };
  const highpoint = getShop.get("highpoint");
  if (highpoint) {
    for (const [name, par] of Object.entries(highpointPars)) {
      const item = getItem.get(name);
      if (item) upsert.run(highpoint.id, item.id, par, null);
    }
  }

  // Essendon, Moonee Ponds, Melbourne Central: same pars, with weekday/weekend split.
  const threeShopPars = [
    ["Egg & Bacon Muffin", 22, 30],
    ["Egg & Bacon Toastie", 6, null],
    ["Grilled Chicken & Avo Toastie", 14, 18],
    ["Ham Cheese Croissant", 14, 18],
    ["Ham Cheese Toastie", 16, 20],
    ["Mushroom & Cheese Toastie", 6, null],
    ["Halloumi Pie", 6, null],
    ["Sweet Chilli Chicken Wrap", 10, null],
    ["Spanakopita", 1, null],
    ["Choc Chip Cookie", 10, 15],
    ["M&M Cookie", 10, 15],
    ["Banana Bread Loaf", 2, null],
    ["Carrot Cake", 1, null],
    ["Ruben Bagel", 6, null],
    ["Salmon Bagel", 6, null],
    ["Bacon & Egg Bagel", 6, null],
    ["Sweet Muffins", 6, null],
    ["Birria Toastie", 6, null],
  ];
  for (const slug of ["essendon", "mooneeponds", "melbournecentral"]) {
    const shop = getShop.get(slug);
    if (!shop) continue;
    for (const [name, weekday, weekend] of threeShopPars) {
      const item = getItem.get(name);
      if (item) upsert.run(shop.id, item.id, weekday, weekend);
    }
  }
}

function seedDelReIfEmpty() {
  const catCount = db.prepare("SELECT COUNT(*) AS c FROM delre_categories").get().c;
  if (catCount > 0) return;

  const insertCat = db.prepare(
    "INSERT INTO delre_categories (name, sort_order) VALUES (?, ?)"
  );
  const insertItem = db.prepare(
    "INSERT INTO delre_items (category_id, name, unit, par_level, sort_order) VALUES (?, ?, ?, ?, ?)"
  );

  const sections = [
    ["Dairy & Creams", [["Vanilla Ice Cream", "tub", 2]]],
    [
      "Frozen Fruits",
      [
        ["Frozen Strawberries", "bag", 4],
        ["Frozen Mango", "bag", 4],
        ["Frozen Blueberries", "bag", 4],
      ],
    ],
    [
      "Sweeteners & Syrups",
      [
        ["Maple Syrup", "bottle", 6],
        ["Honey", "bottle", 3],
      ],
    ],
    [
      "Other Essentials",
      [
        ["Marshmallows", "bag", 2],
        ["Veg Oil", "2L", 4],
      ],
    ],
    [
      "Dry Goods & Baking",
      [
        ["Muffin Mix", "bag", 2],
        ["Self Raising Flour", "bag", 2],
        ["Plain Flour", "bag", 2],
        ["Brown Sugar", "bag", 2],
        ["Caster Sugar", "bag", 2],
        ["Cinnamon", "bag", 1],
        ["Vanilla Extract", "bottle", 2],
        ["Nutella", "tub", 1],
        ["Biscoff", "tub", 1],
        ["Milk Choc Chips Callebaut", "bag", 3],
        ["Dark Choc Chips Callebaut", "bag", 1],
        ["Chia Seeds", "kg", 2],
        ['10" Flour Tortilla', "box", 2],
      ],
    ],
  ];

  sections.forEach(([catName, items], ci) => {
    const { lastInsertRowid: catId } = insertCat.run(catName, ci + 1);
    items.forEach(([name, unit, par], i) => {
      insertItem.run(catId, name, unit, par, i + 1);
    });
  });
}

// Weekday: 0 = Sunday .. 6 = Saturday, matching JS Date#getDay(). Seeds each
// shop independently (not gated on the table being empty overall) so a new
// shop's targets still get inserted even after earlier shops are already seeded.
function seedSalesTargetsIfEmpty() {
  const insert = db.prepare(
    "INSERT INTO shop_sales_targets (shop_slug, weekday, target_cents) VALUES (?, ?, ?)"
  );
  const hasTargets = (slug) =>
    db.prepare("SELECT 1 FROM shop_sales_targets WHERE shop_slug = ?").get(slug);

  const targetsByShop = {
    essendon: {
      0: 550000, // Sunday $5.5k
      1: 450000, // Monday $4.5k
      2: 450000, // Tuesday $4.5k
      3: 450000, // Wednesday $4.5k
      4: 450000, // Thursday $4.5k
      5: 470000, // Friday $4.7k
      6: 600000, // Saturday $6k
    },
    highpoint: {
      0: 800000, // Sunday $8k
      1: 500000, // Monday $5k
      2: 500000, // Tuesday $5k
      3: 500000, // Wednesday $5k
      4: 600000, // Thursday $6k
      5: 700000, // Friday $7k
      6: 900000, // Saturday $9k
    },
  };

  for (const [slug, targets] of Object.entries(targetsByShop)) {
    if (hasTargets(slug)) continue;
    for (const [weekday, targetCents] of Object.entries(targets)) {
      insert.run(slug, Number(weekday), targetCents);
    }
  }
}

seedIfEmpty();
seedParsIfEmpty();
seedDelReIfEmpty();
seedSalesTargetsIfEmpty();

// One-off data fixes, each applied once (flagged in app_settings). Invoices
// are built live from orders, so adding items here replaces the old invoice.
function applyOrderFixes() {
  const fixes = [
    {
      // Essendon paper goods delivered Thu 24 Dec 2026 but missing from the order.
      key: "order_fix_essendon_paper_2026_12_24",
      category: "paper",
      shopSlug: "essendon",
      deliveryDate: "2026-12-24",
      items: [
        { name: "500ml Cans + Caps (100/box)", quantity: 4 },
        { name: "80mm Lids (1,000/box)", quantity: 1 },
        { name: "Uber bags (400/box)", quantity: 1 },
        { name: "Small Lunchboxes (600/box)", quantity: 1 },
        { name: "Straws (10,000/box)", quantity: 1 },
        { name: "Napkins (3,000/box)", quantity: 1 },
      ],
    },
    // Grab n Go deliveries for Mon 28 Dec and Thu 31 Dec 2026, sent by text
    // rather than ordered through the hub ("yoghurt & granola" = Yoghurt).
    {
      key: "order_fix_essendon_cans_2026_12_28",
      category: "cans",
      placedBy: "Kitchen (Grab n Go sent by text)",
      shopSlug: "essendon",
      deliveryDate: "2026-12-28",
      items: [
        { name: "Oats - Vanilla", quantity: 39 },
        { name: "Oats - Biscoff", quantity: 31 },
        { name: "Oats - Nutella", quantity: 27 },
        { name: "Berry Chia", quantity: 30 },
        { name: "Mango Chia", quantity: 25 },
        { name: "Berry Yoghurt", quantity: 20 },
        { name: "Mango Yoghurt", quantity: 20 },
      ],
    },
    {
      key: "order_fix_highpoint_cans_2026_12_28",
      category: "cans",
      placedBy: "Kitchen (Grab n Go sent by text)",
      shopSlug: "highpoint",
      deliveryDate: "2026-12-28",
      items: [
        { name: "Oats - Nutella", quantity: 44 },
        { name: "Berry Chia", quantity: 33 },
        { name: "Oats - Biscoff", quantity: 30 },
        { name: "Mango Chia", quantity: 30 },
        { name: "Oats - Vanilla", quantity: 19 },
        { name: "Berry Yoghurt", quantity: 20 },
        { name: "Mango Yoghurt", quantity: 20 },
      ],
    },
    {
      key: "order_fix_mooneeponds_cans_2026_12_28",
      category: "cans",
      placedBy: "Kitchen (Grab n Go sent by text)",
      shopSlug: "mooneeponds",
      deliveryDate: "2026-12-28",
      items: [
        { name: "Oats - Biscoff", quantity: 17 },
        { name: "Oats - Vanilla", quantity: 13 },
        { name: "Oats - Nutella", quantity: 9 },
        { name: "Mango Chia", quantity: 10 },
        { name: "Berry Chia", quantity: 10 },
        { name: "Berry Yoghurt", quantity: 10 },
        { name: "Mango Yoghurt", quantity: 10 },
      ],
    },
    {
      key: "order_fix_highpoint_cans_2026_12_31",
      category: "cans",
      placedBy: "Kitchen (Grab n Go sent by text)",
      shopSlug: "highpoint",
      deliveryDate: "2026-12-31",
      items: [
        { name: "Oats - Nutella", quantity: 50 },
        { name: "Oats - Biscoff", quantity: 30 },
        { name: "Oats - Vanilla", quantity: 30 },
        { name: "Berry Chia", quantity: 30 },
        { name: "Mango Chia", quantity: 30 },
        { name: "Berry Yoghurt", quantity: 20 },
        { name: "Mango Yoghurt", quantity: 20 },
      ],
    },
    {
      key: "order_fix_essendon_cans_2026_12_31",
      category: "cans",
      placedBy: "Kitchen (Grab n Go sent by text)",
      shopSlug: "essendon",
      deliveryDate: "2026-12-31",
      items: [
        { name: "Oats - Nutella", quantity: 30 },
        { name: "Oats - Vanilla", quantity: 30 },
        { name: "Oats - Biscoff", quantity: 29 },
        { name: "Berry Chia", quantity: 30 },
        { name: "Mango Chia", quantity: 30 },
        { name: "Berry Yoghurt", quantity: 20 },
        { name: "Mango Yoghurt", quantity: 20 },
      ],
    },
    {
      key: "order_fix_mooneeponds_cans_2026_12_31",
      category: "cans",
      placedBy: "Kitchen (Grab n Go sent by text)",
      shopSlug: "mooneeponds",
      deliveryDate: "2026-12-31",
      items: [
        { name: "Oats - Biscoff", quantity: 18 },
        { name: "Oats - Nutella", quantity: 9 },
        { name: "Oats - Vanilla", quantity: 5 },
        { name: "Berry Chia", quantity: 10 },
        { name: "Mango Chia", quantity: 5 },
        { name: "Berry Yoghurt", quantity: 4 },
        { name: "Mango Yoghurt", quantity: 4 },
      ],
    },
  ];
  for (const fix of fixes) {
    if (db.prepare("SELECT 1 FROM app_settings WHERE key = ?").get(fix.key)) continue;
    const shop = db.prepare("SELECT id FROM users WHERE slug = ?").get(fix.shopSlug);
    if (!shop) continue;
    try {
    db.transaction(() => {
      let order = db.prepare("SELECT id FROM orders WHERE shop_id = ? AND delivery_date = ?").get(shop.id, fix.deliveryDate);
      if (!order) {
        const r = db
          .prepare("INSERT INTO orders (shop_id, delivery_date, is_late, placed_by) VALUES (?, ?, 0, ?)")
          .run(shop.id, fix.deliveryDate, fix.placedBy || "Invoice correction");
        order = { id: r.lastInsertRowid };
      }
      for (const { name, quantity } of fix.items) {
        const item = db
          .prepare("SELECT i.id, i.name, i.unit FROM items i JOIN categories c ON c.id = i.category_id WHERE c.slug = ? AND i.name = ?")
          .get(fix.category, name);
        if (!item) throw new Error(`Order fix ${fix.key}: ${fix.category} item "${name}" not found`);
        const existing = db.prepare("SELECT id FROM order_items WHERE order_id = ? AND item_id = ?").get(order.id, item.id);
        if (existing) {
          db.prepare("UPDATE order_items SET quantity = quantity + ? WHERE id = ?").run(quantity, existing.id);
        } else {
          db.prepare("INSERT INTO order_items (order_id, item_id, name, unit, quantity) VALUES (?, ?, ?, ?, ?)").run(
            order.id, item.id, item.name, item.unit, quantity
          );
        }
      }
      db.prepare("INSERT INTO app_settings (key, value) VALUES (?, ?)").run(fix.key, new Date().toISOString());
    })();
    console.log(`Applied order fix ${fix.key}`);
    } catch (err) {
      // One bad fix (e.g. an item renamed since) mustn't block the others.
      console.error(`Order fix ${fix.key} failed:`, err.message);
    }
  }
}
try {
  applyOrderFixes();
} catch (err) {
  console.error("Order fixes failed:", err.message);
}
// One-off par level changes, each applied once (flagged in app_settings).
// The same par is set for weekdays and weekends.
function applyParFixes() {
  const fixes = [
    {
      key: "par_fix_highpoint_food_2026_12_28",
      shopSlug: "highpoint",
      pars: [
      ["Egg & Bacon Muffin", 12],
      ["Egg & Bacon Wrap", 14],
      ["Ham Cheese Croissant", 12],
      ["Ham Cheese Toastie", 12],
      ["Cheese Toastie", 6],
      ["Spanakopita", 1],
      ["Lamb Ragu Toastie", 6],
      ["Birria Toastie", 6],
      ["Nonnas Meatball Toastie", 5],
      ["Chicken Schnitz Toastie", 6],
      ["Chicken Caesar Wrap", 10],
      ["Sweet Chilli Chicken Wrap", 10],
      ["Grilled Chicken & Avo Toastie", 12],
      ["Mushroom & Cheese Toastie", 4],
      ["Vegetarian Toastie", 4],
      ["Carrot Cake", 2],
      ["Banana Bread Loaf", 3],
      ["M&M Cookie", 15],
      ["Choc Chip Cookie", 15],
      ["Sweet Muffins", 6],
      ],
    },
    {
      key: "par_fix_highpoint_ham_cheese_toastie_14",
      shopSlug: "highpoint",
      pars: [["Ham Cheese Toastie", 14]],
    },
  ];
  for (const fix of fixes) {
    if (db.prepare("SELECT 1 FROM app_settings WHERE key = ?").get(fix.key)) continue;
    const shop = db.prepare("SELECT id FROM users WHERE slug = ?").get(fix.shopSlug);
    if (!shop) continue;
    try {
      db.transaction(() => {
        const findItem = db.prepare(
          "SELECT id FROM items WHERE name = ? AND active = 1 AND (shop_id IS NULL OR shop_id = ?)"
        );
        const upsert = db.prepare(
          `INSERT INTO shop_item_pars (shop_id, item_id, par_level, par_level_weekend) VALUES (?, ?, ?, ?)
           ON CONFLICT(shop_id, item_id) DO UPDATE SET par_level = excluded.par_level, par_level_weekend = excluded.par_level_weekend`
        );
        for (const [name, par] of fix.pars) {
          const item = findItem.get(name, shop.id);
          if (!item) throw new Error(`item "${name}" not found`);
          upsert.run(shop.id, item.id, par, par);
        }
        db.prepare("INSERT INTO app_settings (key, value) VALUES (?, ?)").run(fix.key, new Date().toISOString());
      })();
      console.log(`Applied par fix ${fix.key}`);
    } catch (err) {
      console.error(`Par fix ${fix.key} failed:`, err.message);
    }
  }
}
applyParFixes();

try {
  if (require("./delre").applyEssendonList(db)) console.log("Applied Essendon Del Re list");
} catch (err) {
  console.error("Essendon Del Re list setup failed:", err.message);
}

module.exports = db;
module.exports.dbPath = dbPath;
