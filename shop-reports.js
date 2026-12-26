// Daily end-of-day shop report: pulls sales from Square and labour hours/cost
// from Tanda, computes the dashboard-style metrics Joel wants, and formats a
// plain-text email. Shops are added one at a time as each one's Square
// location and Tanda location are connected — see SHOP_INTEGRATIONS below.

const SQUARE_API_BASE = "https://connect.squareup.com/v2";
const SQUARE_VERSION = "2025-01-23";
const TANDA_API_BASE = "https://my.tanda.co/api/v2";

const { COGS_BY_SHOP } = require("./cogs-data");

// Location IDs aren't secret (only the access tokens are). Unlike Tanda
// (one org covers every shop, just different location IDs), each shop is
// its OWN separate Square merchant account — so each shop needs its own
// Square access token env var, named per shop below.
//
// displayName is the name used in the report/email — this system is
// intentionally independent of the `users` table (the food-ordering shop
// accounts), since a reportable business isn't necessarily one of the 4
// shops that order supplies from the central kitchen (e.g. Quarter Two).
const SHOP_INTEGRATIONS = {
  essendon: {
    displayName: "QTR Essendon",
    squareLocationId: "LJWTC3VTB52T3",
    squareTokenEnvVar: "SQUARE_ACCESS_TOKEN",
    tandaLocationId: 409591,
  },
  highpoint: {
    displayName: "QTR Highpoint",
    squareLocationId: "LWGVFS5B0JWS2",
    squareTokenEnvVar: "SQUARE_ACCESS_TOKEN_HIGHPOINT",
    tandaLocationId: 409592,
  },
  quartertwo: {
    displayName: "Quarter Two",
    squareLocationId: "L9SVGVFZHVEDA",
    squareTokenEnvVar: "SQUARE_ACCESS_TOKEN_QUARTERTWO",
    tandaLocationId: 409590,
  },
};

// Square Loyalty is a per-shop program (its own Square account) — only
// Essendon has one set up (confirmed live: program id 0e0bb135-...,
// created 4 Dec 2026, single reward tier "100% off an item in COFFEE" at
// 50 points, 1 point per $1 spent after tax). To switch loyalty on for
// another shop later, add an entry here (same squareTokenEnvVar/
// squareLocationId as its SHOP_INTEGRATIONS entry) — nothing else needs
// to change, every loyalty function below is keyed off this map.
const LOYALTY_SHOPS = {
  essendon: { squareTokenEnvVar: "SQUARE_ACCESS_TOKEN", squareLocationId: "LJWTC3VTB52T3" },
};

// The 4 shops that order supplies from the central kitchen (food-ordering
// `users` table, role='shop') — a strict superset of SHOP_INTEGRATIONS above.
// Invoices and EOD cash apply to all 4; sales/labour/report only work for
// whichever of these also have a SHOP_INTEGRATIONS entry (Square/Tanda
// connected) — Moonee Ponds and Melbourne Central currently don't.
const ALL_SHOP_SLUGS = ["essendon", "highpoint", "mooneeponds", "melbournecentral"];
const ALL_SHOP_NAMES = {
  essendon: "QTR Essendon",
  highpoint: "QTR Highpoint",
  mooneeponds: "Quarter Two",
  melbournecentral: "QTR Melbourne Central",
};

function squareHeaders(squareTokenEnvVar) {
  return {
    "Square-Version": SQUARE_VERSION,
    Authorization: `Bearer ${process.env[squareTokenEnvVar]}`,
    "Content-Type": "application/json",
  };
}

function tandaHeaders() {
  return { Authorization: `Bearer ${process.env.TANDA_ACCESS_TOKEN}` };
}

// Melbourne's UTC offset for a given instant (handles AEST/AEDT automatically).
function melbourneOffsetMinutes(utcDate) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Australia/Melbourne",
    timeZoneName: "shortOffset",
  }).formatToParts(utcDate);
  const offsetPart = parts.find((p) => p.type === "timeZoneName").value; // e.g. "GMT+11"
  const match = offsetPart.match(/GMT([+-]\d+)/);
  return match ? Number(match[1]) * 60 : 0;
}

// Start/end of a Melbourne-local calendar date, as UTC instants.
function melbourneDayRangeUtc(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const guessUtcMidnight = new Date(Date.UTC(y, m - 1, d, 0, 0, 0));
  const offsetMin = melbourneOffsetMinutes(guessUtcMidnight);
  const startUtc = new Date(guessUtcMidnight.getTime() - offsetMin * 60000);
  const endUtc = new Date(startUtc.getTime() + 24 * 60 * 60 * 1000);
  return { startUtc, endUtc };
}

function hourBucketsUtc(dateStr) {
  const { startUtc } = melbourneDayRangeUtc(dateStr);
  const buckets = [];
  for (let h = 0; h < 24; h++) {
    const start = new Date(startUtc.getTime() + h * 3600000);
    buckets.push({ hour: h, start, end: new Date(start.getTime() + 3600000) });
  }
  return buckets;
}

function melbourneHourOf(date) {
  return Number(
    new Intl.DateTimeFormat("en-AU", {
      timeZone: "Australia/Melbourne",
      hourCycle: "h23",
      hour: "2-digit",
    }).format(date)
  );
}

// states defaults to COMPLETED-only since every other caller is reporting
// real sales — an unpaid/open order shouldn't count as revenue. Catering is
// the one caller that needs OPEN orders too (an order awaiting payment is
// still something the kitchen needs to plan around).
async function fetchSquareOrders(squareTokenEnvVar, squareLocationId, startUtc, endUtc, states = ["COMPLETED"]) {
  // Pickup orders (Uber Eats, QTR Order Ahead) arrive with a PICKUP
  // fulfillment in PROPOSED state, so Square keeps them OPEN — already paid
  // in full — until staff mark the pickup done, which often never happens.
  // Square's own dashboard counts them as sales because they're paid
  // (confirmed 17 Dec 2026: Quarter Two had 3 paid-but-OPEN Uber Eats
  // orders, $104.90, exactly the gap between the hub and Square). So for
  // the default "real sales" (COMPLETED-only) fetch, also pull OPEN orders
  // and keep every fully-paid one. Unpaid open tickets (saved tabs, orders
  // still being rung up) stay out. An order is only ever in one state, so
  // there's no double-counting once it does complete.
  const includePaidOpen = states.length === 1 && states[0] === "COMPLETED";
  const fetchStates = includePaidOpen ? ["COMPLETED", "OPEN"] : states;
  const orders = [];
  let cursor;
  do {
    const res = await fetch(`${SQUARE_API_BASE}/orders/search`, {
      method: "POST",
      headers: squareHeaders(squareTokenEnvVar),
      body: JSON.stringify({
        location_ids: [squareLocationId],
        limit: 100,
        cursor,
        query: {
          filter: {
            date_time_filter: {
              created_at: { start_at: startUtc.toISOString(), end_at: endUtc.toISOString() },
            },
            state_filter: { states: fetchStates },
          },
          sort: { sort_field: "CREATED_AT", sort_order: "ASC" },
        },
      }),
    });
    if (!res.ok) throw new Error(`Square orders/search failed: ${res.status} ${await res.text()}`);
    const data = await res.json();
    orders.push(...(data.orders || []));
    cursor = data.cursor;
  } while (cursor);
  if (!includePaidOpen) return orders;
  return orders.filter((o) => o.state !== "OPEN" || isFullyPaid(o));
}

function isFullyPaid(order) {
  return (order.tenders || []).length > 0 && (order.net_amount_due_money?.amount ?? 0) === 0;
}

async function fetchSquareRefunds(squareTokenEnvVar, squareLocationId, beginTimeIso, endTimeIso) {
  const refunds = [];
  let cursor;
  do {
    const params = new URLSearchParams({ location_id: squareLocationId, begin_time: beginTimeIso, end_time: endTimeIso, sort_order: "ASC" });
    if (cursor) params.set("cursor", cursor);
    const res = await fetch(`${SQUARE_API_BASE}/refunds?${params.toString()}`, { headers: squareHeaders(squareTokenEnvVar) });
    if (!res.ok) throw new Error(`Square refunds failed: ${res.status} ${await res.text()}`);
    const data = await res.json();
    refunds.push(...(data.refunds || []));
    cursor = data.cursor;
  } while (cursor);
  return refunds;
}

// ---- Square Loyalty (Essendon only — see LOYALTY_SHOPS) ---------------

async function fetchLoyaltyProgram(squareTokenEnvVar) {
  const res = await fetch(`${SQUARE_API_BASE}/loyalty/programs/main`, { headers: squareHeaders(squareTokenEnvVar) });
  if (!res.ok) throw new Error(`Square loyalty program failed: ${res.status} ${await res.text()}`);
  const data = await res.json();
  return data.program;
}

async function fetchLoyaltyAccounts(squareTokenEnvVar) {
  const accounts = [];
  let cursor;
  do {
    const res = await fetch(`${SQUARE_API_BASE}/loyalty/accounts/search`, {
      method: "POST",
      headers: squareHeaders(squareTokenEnvVar),
      body: JSON.stringify({ limit: 200, cursor }),
    });
    if (!res.ok) throw new Error(`Square loyalty accounts/search failed: ${res.status} ${await res.text()}`);
    const data = await res.json();
    accounts.push(...(data.loyalty_accounts || []));
    cursor = data.cursor;
  } while (cursor);
  return accounts;
}

// start/endIso: full ISO instants (not just a date), e.g. melbourneDayRangeUtc's startUtc/endUtc.toISOString().
async function fetchLoyaltyEvents(squareTokenEnvVar, startIso, endIso) {
  const events = [];
  let cursor;
  do {
    const res = await fetch(`${SQUARE_API_BASE}/loyalty/events/search`, {
      method: "POST",
      headers: squareHeaders(squareTokenEnvVar),
      body: JSON.stringify({
        // Square caps this endpoint's limit at 30 (confirmed live — 200,
        // the cap for every other search endpoint in this file, 400s here).
        query: { filter: { date_time_filter: { created_at: { start_at: startIso, end_at: endIso } } } },
        limit: 30,
        cursor,
      }),
    });
    if (!res.ok) throw new Error(`Square loyalty events/search failed: ${res.status} ${await res.text()}`);
    const data = await res.json();
    events.push(...(data.events || []));
    cursor = data.cursor;
  } while (cursor);
  return events;
}

// The real endpoint is "bulk-retrieve", not "batch-retrieve" (confirmed
// live — the latter 404s). Square caps it at 100 ids per call.
async function fetchCustomersBulk(squareTokenEnvVar, customerIds) {
  const result = {};
  for (let i = 0; i < customerIds.length; i += 100) {
    const chunk = customerIds.slice(i, i + 100);
    if (chunk.length === 0) continue;
    const res = await fetch(`${SQUARE_API_BASE}/customers/bulk-retrieve`, {
      method: "POST",
      headers: squareHeaders(squareTokenEnvVar),
      body: JSON.stringify({ customer_ids: chunk }),
    });
    if (!res.ok) throw new Error(`Square customers/bulk-retrieve failed: ${res.status} ${await res.text()}`);
    const data = await res.json();
    for (const [id, r] of Object.entries(data.responses || {})) {
      if (r.customer) result[id] = r.customer;
    }
  }
  return result;
}

function customerDisplayName(customer) {
  if (!customer) return null;
  const name = [customer.given_name, customer.family_name].filter(Boolean).join(" ").trim();
  return name || customer.nickname || null;
}

// The same "Name (Variation)" convention used when the COGS worksheet was
// built from the Square catalog — variation omitted when it's the item's
// only/default one (named "Regular").
function cogsDisplayName(li) {
  // Square item names sometimes carry trailing/leading whitespace (e.g. a
  // catalog item literally named "Oats vanilla "), but cogs-data.js keys
  // are trimmed — trim here too so a stray space never causes a silent
  // COGS lookup miss.
  const name = (li.name || "").trim();
  const vname = li.variation_name;
  return !vname || vname.toLowerCase() === "regular" ? name : `${name} (${vname.trim()})`;
}

function summarizeSquareOrders(orders, cogsMap) {
  let netSales = 0;
  let totalDiscounts = 0;
  let totalCogs = 0;
  let cogsMappedRevenue = 0;
  const hourly = {}; // hour -> { sales, count }
  const productStats = {}; // name -> { revenue, qty }

  for (const order of orders) {
    const total = (order.total_money?.amount || 0) / 100;
    netSales += total;
    totalDiscounts += (order.total_discount_money?.amount || 0) / 100;

    const hour = melbourneHourOf(new Date(order.created_at));
    if (!hourly[hour]) hourly[hour] = { sales: 0, count: 0 };
    hourly[hour].sales += total;
    hourly[hour].count += 1;

    for (const li of order.line_items || []) {
      const revenue = (li.total_money?.amount || 0) / 100;
      const qty = Number(li.quantity) || 0;
      const productName = (li.name || "").trim();
      if (!productStats[productName]) productStats[productName] = { revenue: 0, qty: 0 };
      productStats[productName].revenue += revenue;
      productStats[productName].qty += qty;

      const unitCogsCents = cogsMap[cogsDisplayName(li)];
      if (unitCogsCents !== undefined) {
        totalCogs += (unitCogsCents * qty) / 100;
        cogsMappedRevenue += revenue;
      }
    }
  }

  return {
    netSales,
    totalDiscounts,
    totalCogs,
    cogsMappedRevenue,
    transactionCount: orders.length,
    hourly,
    productStats,
  };
}

// An Uber Eats order placed through a shop's Square account is tagged
// source.name === "Uber Eats" — confirmed live against real Essendon data
// (every other order has no `source` field at all). Already included in
// netSales like any other order; this just picks out the subset.
function isUberEatsOrder(order) {
  return order.source?.name === "Uber Eats";
}

// QTR Order Ahead (the qtr-rewards app — src/services/orders.ts there)
// creates its Square orders with:
//   source.name  = "QTR Order Ahead"            <- primary, always set
//   reference_id = "<order number>"             (e.g. "1001")
//   ticket_name  = "#<order number> <name>"     (e.g. "#1001 Sam")
//   payment note = "QTR Order Ahead #<number>"  (shows on the order's tender)
// source.name is the reliable signal. The others are fallbacks in case an
// order's source gets lost (e.g. edited at the register): any note
// mentioning "Order Ahead", or ticket_name starting "#<reference_id>" —
// that pair together is what the app writes, a bare numeric reference_id
// on its own is too generic to trust.
const ORDER_AHEAD_SOURCE_NAME = "QTR Order Ahead";
const ORDER_AHEAD_TEXT = /order\s*ahead/i;

function isOrderAheadOrder(order) {
  if (!order) return false;
  if (ORDER_AHEAD_TEXT.test(order.source?.name || "")) return true;
  if (ORDER_AHEAD_TEXT.test(order.ticket_name || "")) return true;
  if (ORDER_AHEAD_TEXT.test(order.note || "")) return true;
  if ((order.tenders || []).some((t) => ORDER_AHEAD_TEXT.test(t.note || ""))) return true;
  const ref = String(order.reference_id || "").trim();
  if (/^\d+$/.test(ref) && new RegExp(`^#${ref}\\b`).test(order.ticket_name || "")) return true;
  return false;
}

// Where a sale came from, stored on every saved transaction
// (square_transactions.channel). Uber is checked first — it's Square's own
// integration tag and never overlaps with Order Ahead in practice.
//   order_ahead — QTR Order Ahead app
//   uber        — Uber Eats via the Square<->Uber integration
//   pos         — rung up in-store on the Square register (no source, or
//                 Square's own Point of Sale source)
//   other       — anything else with a source.name (Square Online, another
//                 integration, etc)
const CHANNELS = ["order_ahead", "uber", "pos", "other"];
const CHANNEL_LABELS = {
  order_ahead: "Order Ahead",
  uber: "Uber Eats",
  pos: "In-store",
  other: "Other",
};
const POS_SOURCE_NAMES = /^(square( point of sale| pos)?|point of sale|register)$/i;

function classifyChannel(order) {
  if (isUberEatsOrder(order)) return "uber";
  if (isOrderAheadOrder(order)) return "order_ahead";
  const sourceName = (order.source?.name || "").trim();
  if (!sourceName || POS_SOURCE_NAMES.test(sourceName)) return "pos";
  return "other";
}

// "Card · Order Ahead", "Cash · In-store", "Uber Eats payment" (the payment
// type already says Uber, so it isn't repeated).
function formatPaymentWithChannel(paymentType, channel) {
  const pt = paymentType ? paymentType.charAt(0).toUpperCase() + paymentType.slice(1) : "";
  if (channel === "uber") return pt || CHANNEL_LABELS.uber;
  const label = CHANNEL_LABELS[channel] || CHANNEL_LABELS.other;
  return pt ? `${pt} · ${label}` : label;
}

// Accepts "order_ahead", "order ahead", "Order Ahead", "uber eats",
// "in-store", "instore", "pos", etc. Returns a CHANNELS value or null.
function normalizeChannel(input) {
  const s = String(input || "").toLowerCase().replace(/[^a-z]/g, "");
  if (!s) return null;
  if (s.startsWith("orderahead") || s === "oa" || s === "app") return "order_ahead";
  if (s.startsWith("uber")) return "uber";
  if (s === "pos" || s.startsWith("instore") || s === "register" || s === "squarepos") return "pos";
  if (s === "other") return "other";
  return null;
}

function summarizeOrderAheadOrders(orders) {
  const oa = orders.filter((o) => classifyChannel(o) === "order_ahead");
  return {
    netSalesCents: oa.reduce((s, o) => s + (o.total_money?.amount || 0), 0),
    orderCount: oa.length,
  };
}

// Square itself tags some orders placed before this date as Uber Eats too
// (confirmed on real data — Essendon and even one at Highpoint, predating
// any deliberate link), but Joel only wants Uber Eats figures counted from
// the day he actually turned the integration on — not retroactively. Update
// this (or make it per-shop) if another shop links Uber Eats on a different
// date and historical figures matter there too.
const UBER_EATS_TRACKING_START_DATE = "2026-12-02";

// Rough placeholder for Uber's commission/fees until real weekly payout
// statements are uploaded and matched per order (Joel's own ballpark
// figure, not from any real statement) — estimated payout = sale amount x
// (1 - this rate). Replace with actual uploaded-statement figures once
// that's built; this is deliberately a single flat estimate, not a
// per-order breakdown of commission/promotions/adjustments.
const UBER_ESTIMATED_TAKE_RATE = 0.45;

// dateStr is the day these orders belong to — pass it whenever known (every
// real caller summarizes one specific day) so the cutoff above applies
// everywhere consistently; omitting it skips the cutoff entirely.
function summarizeUberEatsOrders(orders, dateStr) {
  if (dateStr && dateStr < UBER_EATS_TRACKING_START_DATE) {
    return { netSalesCents: 0, orderCount: 0 };
  }
  const uberOrders = orders.filter(isUberEatsOrder);
  return {
    netSalesCents: uberOrders.reduce((s, o) => s + (o.total_money?.amount || 0), 0),
    orderCount: uberOrders.length,
  };
}

// Square's tender types (CARD/CASH/WALLET/etc) describe HOW an order was
// paid, but an Uber Eats order (source.name === "Uber Eats") is paid
// through Uber, not through a Square tender the shop actually took — so
// that's checked first and labelled distinctly, matching how Joel actually
// thinks about it ("Uber Eats payment" vs "card" vs "cash").
function classifyPaymentType(order) {
  if (isUberEatsOrder(order)) return "Uber Eats payment";
  const tenderTypes = (order.tenders || []).map((t) => t.type).filter(Boolean);
  if (tenderTypes.length === 0) return "(no payment recorded)";
  const labels = tenderTypes.map((t) => {
    if (t === "CARD") return "card";
    if (t === "CASH") return "cash";
    if (t === "WALLET") return "wallet";
    if (t === "BANK_ACCOUNT") return "bank account";
    if (t === "BUY_NOW_PAY_LATER") return "buy now pay later";
    if (t === "OTHER") return "other";
    return t.toLowerCase();
  });
  return [...new Set(labels)].join(" + ");
}

async function fetchTandaDepartmentIds(tandaLocationId) {
  const res = await fetch(`${TANDA_API_BASE}/departments`, { headers: tandaHeaders() });
  if (!res.ok) throw new Error(`Tanda departments failed: ${res.status} ${await res.text()}`);
  const departments = await res.json();
  return new Set(departments.filter((d) => d.location_id === tandaLocationId).map((d) => d.id));
}

// show_costs=true (undocumented in any search-findable Tanda API reference —
// found by reading TandaHQ's own archived tanda.js client library source on
// GitHub) adds a real per-shift `cost` field, award-interpreted, that works
// for PAST dates too — unlike live_wage_tracker below, which only works for
// today. Used for every past-date labour $ figure in this app.
async function fetchTandaShifts(dateStr) {
  const res = await fetch(`${TANDA_API_BASE}/shifts?from=${dateStr}&to=${dateStr}&show_costs=true`, {
    headers: tandaHeaders(),
  });
  if (!res.ok) throw new Error(`Tanda shifts failed: ${res.status} ${await res.text()}`);
  return res.json();
}

// The ROSTER (planned/scheduled shifts) — a separate Tanda resource from
// /shifts (actual worked time/timesheets) above. Confirmed live: returns
// {user_id, start, finish, breaks, department_id, acceptance_status, ...}.
// Used for "rostered vs worked so far" on today only — this app never
// persists roster data, it's a live-only lookup.
async function fetchTandaSchedules(dateStr) {
  const res = await fetch(`${TANDA_API_BASE}/schedules?from=${dateStr}&to=${dateStr}`, {
    headers: tandaHeaders(),
  });
  if (!res.ok) throw new Error(`Tanda schedules failed: ${res.status} ${await res.text()}`);
  return res.json();
}

// Only used for TODAY — an in-progress shift usually has no `cost` yet from
// show_costs (it's computed from a finished shift), so the real-time
// tracker is still the right source while someone is still clocked in.
async function fetchTandaLiveLabourCost(tandaLocationId) {
  const res = await fetch(`${TANDA_API_BASE}/reports/live_wage_tracker?location_id=${tandaLocationId}`, {
    headers: tandaHeaders(),
  });
  if (!res.ok) throw new Error(`Tanda live_wage_tracker failed: ${res.status} ${await res.text()}`);
  const data = await res.json();
  const actual = data.actual_staff_data || [];
  // Each entry is the dollar cost accrued in its OWN 15-minute interval
  // (it tracks headcount up/down, not a running total — confirmed by
  // cross-checking against hours worked), so the day's total cost is the
  // SUM of every interval, not just the most recent one.
  return actual.reduce((sum, entry) => sum + (entry.costs?.total || 0), 0);
}

// A person's Tanda shifts are normally attributed to whichever shop owns
// their clock-in department — but a manual reassignment (staff_shop_
// reassignments, matched by tanda_user_id) overrides that entirely: a
// reassigned person counts ONLY for their reassigned shop, never their
// department's natural one, everywhere this helper is used.
function shiftBelongsToShop(userId, departmentId, shopSlug, departmentIds, reassignments) {
  const reassignedTo = reassignments && reassignments[userId];
  if (reassignedTo) return reassignedTo === shopSlug;
  return departmentIds.has(departmentId);
}

// Loads staff_shop_reassignments into a {tanda_user_id: reassigned_shop_slug}
// map for shiftBelongsToShop. Shared by every caller (live reports, the
// nightly snapshot writer, MCP tools) so there's one place that reads this
// table.
function getStaffReassignmentMap(db) {
  const rows = db.prepare("SELECT tanda_user_id, user_name, reassigned_shop_slug FROM staff_shop_reassignments").all();
  const map = {};
  for (const r of rows) map[r.tanda_user_id] = r.reassigned_shop_slug;
  return map;
}

function summarizeTandaShifts(shifts, departmentIds, dateStr, now, shopSlug, reassignments = {}) {
  const buckets = hourBucketsUtc(dateStr);
  const hourly = {}; // hour -> hours worked
  let totalHours = 0;
  let totalCost = 0;
  let hasCost = false;

  for (const shift of shifts) {
    if (!shiftBelongsToShop(shift.user_id, shift.department_id, shopSlug, departmentIds, reassignments)) continue;
    if (typeof shift.cost === "number") {
      hasCost = true;
      totalCost += shift.cost;
    }
    if (!shift.start) continue;
    const start = new Date(shift.start * 1000);
    const finish = shift.finish ? new Date(shift.finish * 1000) : now; // still clocked in
    if (finish <= start) continue;

    const breaks = (shift.breaks || [])
      .filter((b) => b.start && b.finish)
      .sort((a, b) => a.start - b.start);

    const intervals = [];
    let cursor = start;
    for (const br of breaks) {
      const bStart = new Date(br.start * 1000);
      const bFinish = new Date(br.finish * 1000);
      if (bStart > cursor) intervals.push([cursor, bStart < finish ? bStart : finish]);
      if (bFinish > cursor) cursor = bFinish;
    }
    if (cursor < finish) intervals.push([cursor, finish]);

    for (const [ws, wf] of intervals) {
      for (const bucket of buckets) {
        const overlapStart = ws > bucket.start ? ws : bucket.start;
        const overlapEnd = wf < bucket.end ? wf : bucket.end;
        const hrs = (overlapEnd - overlapStart) / 3600000;
        if (hrs > 0) {
          hourly[bucket.hour] = (hourly[bucket.hour] || 0) + hrs;
          totalHours += hrs;
        }
      }
    }
  }

  return { totalHours, hourly, totalCost, hasCost };
}

// Ranks product stats {name: {revenue, qty}} by revenue, returning
// [name, revenue, qty] triples.
function topProductEntries(productStats, n) {
  return Object.entries(productStats)
    .sort((a, b) => b[1].revenue - a[1].revenue)
    .slice(0, n)
    .map(([name, stats]) => [name, stats.revenue, stats.qty]);
}

async function buildDailyShopReport(db, shopSlug, shopName, addDays, overrideDateStr) {
  const config = SHOP_INTEGRATIONS[shopSlug];
  if (!config) return null;
  if (!process.env[config.squareTokenEnvVar] || !process.env.TANDA_ACCESS_TOKEN) return null;

  const actualTodayStr = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Australia/Melbourne",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
  const dateStr = overrideDateStr || actualTodayStr;
  const isToday = dateStr === actualTodayStr;
  const lastWeekStr = addDays(dateStr, -7);
  const weekday = new Date(dateStr + "T00:00:00").getDay();

  const { startUtc, endUtc } = melbourneDayRangeUtc(dateStr);
  const { startUtc: lwStart, endUtc: lwEnd } = melbourneDayRangeUtc(lastWeekStr);
  const now = new Date();

  const [orders, lastWeekOrders, departmentIds] = await Promise.all([
    fetchSquareOrders(config.squareTokenEnvVar, config.squareLocationId, startUtc, endUtc),
    fetchSquareOrders(config.squareTokenEnvVar, config.squareLocationId, lwStart, lwEnd),
    fetchTandaDepartmentIds(config.tandaLocationId),
  ]);

  const cogsMap = COGS_BY_SHOP[shopSlug] || {};
  const today = summarizeSquareOrders(orders, cogsMap);
  const lastWeek = summarizeSquareOrders(lastWeekOrders, cogsMap);
  const uberEats = summarizeUberEatsOrders(orders, dateStr);

  // Revenue that doesn't come through Square (Uber Eats, other off-platform
  // income) but still counts toward the day's sales.
  const salesAdjustment = db
    .prepare(
      "SELECT SUM(amount_cents_delta) AS cents, GROUP_CONCAT(note, ', ') AS notes FROM sales_adjustments WHERE report_date = ? AND shop_slug = ?"
    )
    .get(dateStr, shopSlug);
  const otherRevenue = (salesAdjustment && salesAdjustment.cents) || 0;
  today.netSales += otherRevenue / 100;

  const reassignmentRows = db.prepare("SELECT tanda_user_id, user_name, reassigned_shop_slug FROM staff_shop_reassignments").all();
  const reassignments = getStaffReassignmentMap(db);

  const shifts = await fetchTandaShifts(dateStr);
  const labour = summarizeTandaShifts(shifts, departmentIds, dateStr, isToday ? now : new Date(endUtc), shopSlug, reassignments);

  // Note whenever a reassignment actually changed what counts for THIS shop
  // today — either someone moved in from elsewhere, or moved out of here —
  // using the same shifts/departmentIds already fetched above, no extra calls.
  const reassignmentNotes = [];
  for (const r of reassignmentRows) {
    const hasDeptMatch = shifts.some((s) => s.user_id === r.tanda_user_id && departmentIds.has(s.department_id));
    const isTarget = r.reassigned_shop_slug === shopSlug;
    if (isTarget && hasDeptMatch) continue; // reassignment is a no-op here — their Tanda department already matches this shop
    if (isTarget && !hasDeptMatch) {
      reassignmentNotes.push(`${r.user_name}'s shifts are counted here (reassigned to this shop), not under their Tanda department.`);
    } else if (!isTarget && hasDeptMatch) {
      reassignmentNotes.push(`${r.user_name}'s shifts are excluded here — reassigned to ${SHOP_INTEGRATIONS[r.reassigned_shop_slug]?.displayName || r.reassigned_shop_slug}.`);
    }
  }
  // For today, prefer the real-time tracker (shifts still in progress don't
  // have a `cost` yet). For any past date, sum the real per-shift award
  // cost from show_costs — only fall back to null if Tanda genuinely never
  // costed any shift that day (e.g. nothing worked, or not costed yet).
  let labourCost = isToday
    ? await fetchTandaLiveLabourCost(config.tandaLocationId)
    : labour.hasCost
    ? labour.totalCost
    : null;

  // Manual corrections (e.g. a shift logged against the wrong location).
  const adjustment = db
    .prepare(
      "SELECT SUM(hours_delta) AS hours, SUM(cost_cents_delta) AS cost_cents FROM labour_adjustments WHERE report_date = ? AND shop_slug = ?"
    )
    .get(dateStr, shopSlug);
  if (adjustment && adjustment.hours) {
    labour.totalHours += adjustment.hours;
  }
  if (adjustment && adjustment.cost_cents && labourCost !== null) {
    labourCost += adjustment.cost_cents / 100;
  }

  let busiestHour = null;
  for (const [h, v] of Object.entries(today.hourly)) {
    if (busiestHour === null || v.sales > today.hourly[busiestHour].sales) busiestHour = Number(h);
  }

  let mostEfficientHour = null;
  let leastEfficientHour = null;
  let mostEfficientVal = -Infinity;
  let leastEfficientVal = Infinity;
  for (const [h, hrs] of Object.entries(labour.hourly)) {
    const sales = today.hourly[h]?.sales || 0;
    if (hrs <= 0) continue;
    const eff = sales / hrs;
    if (eff > mostEfficientVal) {
      mostEfficientVal = eff;
      mostEfficientHour = Number(h);
    }
    if (eff < leastEfficientVal) {
      leastEfficientVal = eff;
      leastEfficientHour = Number(h);
    }
  }

  const target = db
    .prepare("SELECT target_cents FROM shop_sales_targets WHERE shop_slug = ? AND weekday = ?")
    .get(shopSlug, weekday);

  const labourPct = labourCost !== null && today.netSales ? (labourCost / today.netSales) * 100 : null;
  const cogsPct = today.netSales ? (today.totalCogs / today.netSales) * 100 : null;
  // % of today's revenue that came from line items we actually have a COGS
  // figure for — the rest is unpriced/discontinued menu items, so cogsPct
  // understates true cost by roughly that same gap.
  const cogsCoveragePct = today.netSales ? (today.cogsMappedRevenue / today.netSales) * 100 : null;

  return {
    shopName,
    dateStr,
    isToday,
    netSales: today.netSales,
    otherRevenue: otherRevenue / 100,
    otherRevenueNote: (salesAdjustment && salesAdjustment.notes) || null,
    transactionCount: today.transactionCount,
    avgSpend: today.transactionCount ? today.netSales / today.transactionCount : 0,
    discounts: today.totalDiscounts,
    targetDollars: target ? target.target_cents / 100 : null,
    lastWeekNetSales: lastWeek.netSales,
    labourHours: labour.totalHours,
    labourCost,
    labourPct,
    cogsDollars: today.totalCogs,
    cogsPct,
    cogsCoveragePct,
    primeCostPct: labourPct !== null && cogsPct !== null ? labourPct + cogsPct : null,
    salesPerLabourHour: labour.totalHours ? today.netSales / labour.totalHours : null,
    transactionsPerLabourHour: labour.totalHours ? today.transactionCount / labour.totalHours : null,
    busiestHour,
    mostEfficientHour,
    leastEfficientHour,
    topProducts: topProductEntries(today.productStats, 5),
    lowestProducts: topProductEntries(today.productStats, 1000).slice(-5).reverse(),
    reassignmentNotes,
    hourlySales: today.hourly, // {hour: {sales, count}} — for the live dashboard's hourly bar chart
    uberEatsNetSales: uberEats.netSalesCents / 100,
    uberEatsOrderCount: uberEats.orderCount,
    uberEatsPct: today.netSales ? ((uberEats.netSalesCents / 100) / today.netSales) * 100 : null,
  };
}

// Cookie flavour is the "Cookie" item's variation_name — Square catalog
// naming for it isn't consistent between shops ("M&M" vs "MnM", "Choc chip"
// vs "choc chip"), so normalize before matching.
function normalizeCookieFlavour(itemName, variationName) {
  const name = (itemName || "").trim().toLowerCase();
  if (name !== "cookie" && name !== "cookies") return null;
  const v = (variationName || "").trim().toLowerCase().replace(/[^a-z]/g, "");
  if (v.includes("mnm") || v === "mm" || v.includes("mandm")) return "mnm";
  if (v.includes("chocchip")) return "chocchip";
  return null;
}

const WEEKDAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

// Average daily quantity sold of each cookie flavour, Sun-Sat, over the
// last `weeks` fully-completed weeks (default 8), per connected shop.
async function buildCookieSalesReport(weeks = 8) {
  const actualTodayStr = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Australia/Melbourne",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());

  function addDaysLocal(isoDate, days) {
    const [y, m, d] = isoDate.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    dt.setUTCDate(dt.getUTCDate() + days);
    return dt.toISOString().slice(0, 10);
  }

  const endDateStr = addDaysLocal(actualTodayStr, -1); // last fully-completed trading day
  const startDateStr = addDaysLocal(endDateStr, -(weeks * 7 - 1));
  const { startUtc } = melbourneDayRangeUtc(startDateStr);
  const { endUtc } = melbourneDayRangeUtc(endDateStr);

  const results = {};
  for (const [slug, config] of Object.entries(SHOP_INTEGRATIONS)) {
    if (!process.env[config.squareTokenEnvVar]) {
      results[slug] = { shopName: config.displayName, error: "Square not connected" };
      continue;
    }
    const orders = await fetchSquareOrders(config.squareTokenEnvVar, config.squareLocationId, startUtc, endUtc);

    const byWeekday = Array.from({ length: 7 }, () => ({ mnm: 0, chocchip: 0 }));
    const occurrences = Array(7).fill(0);
    const seenDates = new Set();

    for (const order of orders) {
      const dateStr = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Australia/Melbourne",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(new Date(order.created_at));
      seenDates.add(dateStr);
      const weekday = new Date(dateStr + "T00:00:00Z").getUTCDay();
      for (const li of order.line_items || []) {
        const flavour = normalizeCookieFlavour(li.name, li.variation_name);
        if (flavour) byWeekday[weekday][flavour] += Number(li.quantity) || 0;
      }
    }
    for (const d of seenDates) occurrences[new Date(d + "T00:00:00Z").getUTCDay()] += 1;

    const perDay = WEEKDAY_NAMES.map((name, w) => ({
      day: name,
      mnmAvg: occurrences[w] ? byWeekday[w].mnm / occurrences[w] : 0,
      chocchipAvg: occurrences[w] ? byWeekday[w].chocchip / occurrences[w] : 0,
    }));

    results[slug] = { shopName: config.displayName, range: `${startDateStr} to ${endDateStr}`, perDay };
  }
  return results;
}

function normalizeSearchText(s) {
  return (s || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
}

// Ad hoc sales search: for each search term, across each selected shop,
// every distinct Square line-item name (not collapsed) whose normalized
// name contains the normalized term, with quantity and revenue. Shown as
// a raw breakdown rather than one auto-merged total — catalog naming is
// inconsistent between shops (e.g. "Golden Crunch" vs "Iced Golden
// Crunch"), so the admin reviewing the breakdown decides what to include.
async function buildItemSalesSearch(shopSlugs, searchTerms, startDateStr, endDateStr) {
  const { startUtc } = melbourneDayRangeUtc(startDateStr);
  const { endUtc } = melbourneDayRangeUtc(endDateStr);

  const terms = searchTerms.map((t) => ({ raw: t, norm: normalizeSearchText(t) })).filter((t) => t.norm);

  const perTerm = {};
  for (const t of terms) perTerm[t.raw] = { perShop: {}, grandTotalQty: 0, grandTotalRevenue: 0 };

  const errors = {};

  // Fetch every shop's orders in parallel rather than one at a time — this
  // is the slow part (Square pagination over a wide date range), and there
  // is no reason to serialize it across shops.
  const fetched = await Promise.all(
    shopSlugs.map(async (slug) => {
      const config = SHOP_INTEGRATIONS[slug];
      if (!config) return { slug, orders: null };
      if (!process.env[config.squareTokenEnvVar]) return { slug, orders: null, error: "Square not connected" };
      try {
        const orders = await fetchSquareOrders(config.squareTokenEnvVar, config.squareLocationId, startUtc, endUtc);
        return { slug, orders };
      } catch (err) {
        return { slug, orders: null, error: err.message };
      }
    })
  );

  for (const { slug, orders, error } of fetched) {
    const config = SHOP_INTEGRATIONS[slug];
    if (!config) continue;
    if (error) {
      errors[slug] = error;
      continue;
    }

    // name+variation -> { name, variation, qty, revenue }
    const rowsByKey = {};
    for (const order of orders) {
      for (const li of order.line_items || []) {
        const norm = normalizeSearchText(li.name);
        const revenue = (li.total_money?.amount || 0) / 100;
        const qty = Number(li.quantity) || 0;
        for (const t of terms) {
          if (!norm.includes(t.norm)) continue;
          const key = `${li.name}|${li.variation_name || ""}`;
          if (!rowsByKey[key]) {
            rowsByKey[key] = { name: (li.name || "").trim(), variation: li.variation_name || "", qty: 0, revenue: 0 };
          }
          rowsByKey[key].qty += qty;
          rowsByKey[key].revenue += revenue;

          if (!perTerm[t.raw].perShop[slug]) {
            perTerm[t.raw].perShop[slug] = { shopName: config.displayName, rows: {}, subtotalQty: 0, subtotalRevenue: 0 };
          }
          const shopBucket = perTerm[t.raw].perShop[slug];
          if (!shopBucket.rows[key]) {
            shopBucket.rows[key] = { name: (li.name || "").trim(), variation: li.variation_name || "", qty: 0, revenue: 0 };
          }
          shopBucket.rows[key].qty += qty;
          shopBucket.rows[key].revenue += revenue;
          shopBucket.subtotalQty += qty;
          shopBucket.subtotalRevenue += revenue;
          perTerm[t.raw].grandTotalQty += qty;
          perTerm[t.raw].grandTotalRevenue += revenue;
        }
      }
    }
  }

  // Flatten the rows maps into arrays, sorted by qty descending.
  for (const t of terms) {
    for (const slug of Object.keys(perTerm[t.raw].perShop)) {
      const bucket = perTerm[t.raw].perShop[slug];
      bucket.rows = Object.values(bucket.rows).sort((a, b) => b.qty - a.qty);
    }
  }

  return { startDateStr, endDateStr, terms: terms.map((t) => t.raw), perTerm, errors };
}

function money(n) {
  return `$${n.toFixed(2)}`;
}

// ---- Catering orders --------------------------------------------------
// The separate QTR Catering checkout (a different site entirely) creates
// real Square orders via a payment link — they land in Square under the
// Essendon location/token (that's just which Square account the catering
// checkout happens to be wired to), tagged with a distinctive
// "Event Date: ..." marker in customer_note that a normal in-store Essendon
// POS sale never has. Catering is its own admin section, not nested under
// Essendon — this is purely plumbing, not something the admin should need
// to know about.
const CATERING_SQUARE_TOKEN_ENV_VAR = "SQUARE_ACCESS_TOKEN";
const CATERING_SQUARE_LOCATION_ID = "LJWTC3VTB52T3";

function parseCateringNote(note) {
  const get = (label) => {
    const re = new RegExp(`${label}:\\s*([^|]*)`);
    const m = (note || "").match(re);
    return m ? m[1].trim() : "";
  };
  return {
    customer: get("Customer"),
    phone: get("Phone"),
    email: get("Email"),
    eventDate: get("Event Date"),
    fulfillment: get("Fulfillment"),
    address: get("Address"),
    notes: get("Notes"),
  };
}

// startDateStr/endDateStr filter by when the order was PLACED (Square has
// no native "event date" field — it only exists as text inside
// customer_note), so results are sorted by the parsed event date to make
// browsing upcoming jobs easy regardless of when each was booked.
async function buildCateringOrders(startDateStr, endDateStr) {
  if (!process.env[CATERING_SQUARE_TOKEN_ENV_VAR]) throw new Error("Square (catering) not connected");
  const { startUtc } = melbourneDayRangeUtc(startDateStr);
  const { endUtc } = melbourneDayRangeUtc(endDateStr);
  const orders = await fetchSquareOrders(CATERING_SQUARE_TOKEN_ENV_VAR, CATERING_SQUARE_LOCATION_ID, startUtc, endUtc, [
    "OPEN",
    "COMPLETED",
  ]);

  const catering = orders
    .filter((o) => (o.customer_note || "").includes("Event Date:"))
    .map((o) => ({
      orderId: o.id,
      state: o.state,
      createdAt: o.created_at,
      total: (o.total_money?.amount || 0) / 100,
      lineItems: (o.line_items || []).map((li) => ({
        name: (li.name || "").trim(),
        qty: Number(li.quantity) || 0,
        amount: (li.total_money?.amount || 0) / 100,
      })),
      ...parseCateringNote(o.customer_note),
    }));

  catering.sort((a, b) => (a.eventDate || "").localeCompare(b.eventDate || ""));
  return catering;
}

function formatSalesSearchEmail(result) {
  const lines = [`Sales Search — ${result.startDateStr} to ${result.endDateStr}`, ``];

  for (const [slug, msg] of Object.entries(result.errors)) {
    lines.push(`(${slug}: ${msg})`);
  }
  if (Object.keys(result.errors).length) lines.push(``);

  for (const term of result.terms) {
    const t = result.perTerm[term];
    lines.push(`"${term}"`, ``);

    const shopBuckets = Object.values(t.perShop);
    if (shopBuckets.length === 0) {
      lines.push(`  No matches.`, ``);
      continue;
    }

    for (const bucket of shopBuckets) {
      lines.push(`  ${bucket.shopName}`);
      for (const r of bucket.rows) {
        const label = r.variation ? `${r.name} (${r.variation})` : r.name;
        lines.push(`    ${r.qty} x ${label} — ${money(r.revenue)}`);
      }
      lines.push(`    Subtotal: ${bucket.subtotalQty} — ${money(bucket.subtotalRevenue)}`, ``);
    }

    lines.push(`  Grand total across shops: ${t.grandTotalQty} sold — ${money(t.grandTotalRevenue)}`, ``, ``);
  }

  return { subject: `Sales Search — ${result.terms.join(", ")} — ${result.startDateStr} to ${result.endDateStr}`, text: lines.join("\n") };
}

// ---- AI-powered natural-language sales search -----------------------------
// Lets the admin ask things like "iced drink sales for the last 30 days,
// ranked highest to lowest" or "grab and go sales broken down by flavour"
// in plain English, instead of picking exact item names from a checklist.
// Two Claude calls: the first resolves the vague parts (which shops, what
// date range) into something code can act on; the second is shown the
// ACTUAL distinct items sold in that window — grounded in the real,
// inconsistently-named catalog rather than guessing item names blind — and
// decides which ones are in scope, and how to group/rank them.
const CLAUDE_API_BASE = "https://api.anthropic.com/v1/messages";

// The API occasionally returns a 200 with an empty content array (seen in
// practice, no clear pattern) — retry a couple of times on an empty result
// before giving up, since this is otherwise indistinguishable from a real
// failure and would surface as a confusing "did not return JSON" error.
async function callClaude({ system, userText, model, maxTokens, thinking }) {
  if (!process.env.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY is missing");

  let lastText = "";
  for (let attempt = 1; attempt <= 3; attempt++) {
    const body = {
      model,
      max_tokens: maxTokens,
      system,
      messages: [{ role: "user", content: userText }],
    };
    if (thinking) body.thinking = thinking;
    const res = await fetch(CLAUDE_API_BASE, {
      method: "POST",
      headers: {
        "x-api-key": process.env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`Claude API failed: ${res.status} ${await res.text()}`);
    const data = await res.json();
    lastText = (data.content || []).map((c) => c.text || "").join("");
    if (lastText.trim()) return lastText;
    if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 600 * attempt));
  }
  return lastText;
}

function extractJson(text, context) {
  const label = context || "Model";
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) {
    throw new Error(`${label} did not return JSON — raw response: ${(text || "(empty)").slice(0, 400)}`);
  }
  try {
    return JSON.parse(match[0]);
  } catch (err) {
    throw new Error(`${label} returned invalid JSON (${err.message}) — raw: ${match[0].slice(0, 400)}`);
  }
}

function todayMelbourneStr() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Australia/Melbourne",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

// Step 1: turn the free-text question into which data source(s) it needs
// (sales/labour/cash/report/invoices/cogs), shops, an absolute date range, and —
// for the cash/report domains, which have no messy name-matching problem —
// which single number (if any) the question cares about and how to rank it.
function buildParseSystemPrompt() {
  const todayStr = todayMelbourneStr();
  const shopList = ALL_SHOP_SLUGS.map(
    (slug) => `${slug} = ${ALL_SHOP_NAMES[slug]}${SHOP_INTEGRATIONS[slug] ? "" : " (no Square/Tanda connected — sales/labour/report not available for this shop, only cash/invoices)"}`
  ).join(", ");

  return `You convert a cafe owner's plain-English question into strict JSON, nothing else.
Today's date (Melbourne time) is ${todayStr}. Shops: ${shopList}.
Respond with ONLY the raw JSON object below — no markdown code fences, no explanation before or after it.
{"domains": ["sales" and/or "labour" and/or "cash" and/or "report" and/or "invoices" and/or "cogs" and/or "catering"], "shops": ["slug", ...] or "all", "start": "YYYY-MM-DD", "end": "YYYY-MM-DD", "restated_question": "one short plain-English sentence restating what is being asked and over what period", "focus_metric": "snake_case name of the one number the question cares about, only for the cash/report domains (one of: discrepancy, till_amount, cash_sales, eftpos_sales, uber_sales, cash_amount, float, net_sales, labour_pct, cogs_pct, prime_cost_pct, labour_hours, labour_cost, transaction_count, avg_spend, discounts), or null if it wants the full picture rather than one number", "rank": true or false, "rank_order": "desc" or "asc"}
Rules for "domains" (include every one the question genuinely touches, usually just one):
- "sales": what sold, revenue, items, drinks, food (Square — money coming IN from customers).
- "labour": hours worked, staff, employees, shifts, wages, rostering, labour cost.
- "cash": EOD cash sheet / till reconciliation data — till counts, cash vs EFTPOS vs Uber sales recorded at close of day, discrepancies, float.
- "report": the derived daily performance numbers (COGS %, labour %, prime cost %, net sales vs target) — use this for labour % or $ labour cost on ANY day that is not today, even a single day, since live labour cost only exists for today; also use it for a multi-day trend of these numbers. NOT for a single day's raw sales or raw hours, which belong to "sales"/"labour".
- "invoices": what a shop was INVOICED/CHARGED by the central kitchen for its weekly food/paper-goods orders — item quantities, prices, weekly totals, whether that week's invoice has been sent. This is a COST going OUT to the shop, the opposite of "sales" — never confuse the two. Use this for "pull up an invoice", "how much was X invoiced", "what did X order last week and what did it cost".
- "cogs": the cost to make a specific menu item, or several items combined — the per-item ingredient/COGS cost Joel has priced out per shop, for working out margins, bundle costs, or "what does X actually cost me". Use this for "what's my COGS on X", "combine the cost of X and Y", "what's my margin if I sell X at $Y". NOT the daily aggregate COGS % (that's "report").
- "catering": catering/event orders — customer name, pickup or delivery, what needs to be prepped and in what quantity, for a specific event date or range. Use this for "what catering do we have on X", "what do I need to prep/make for catering on X", "who's picking up Saturday", "break down the catering orders this week". For this domain ONLY, "start"/"end" are the EVENT date(s) being asked about and MAY be in the future (do not cap at today) — "the 28th" or "this Saturday" means that calendar date, not a trading-data lookback window.
Resolve relative dates ("past 30 days", "last quarter", "this month", "today") into absolute dates, ending no later than today (${todayStr}) for every domain EXCEPT "catering" (which can be a future date, see above); default a vague/relative range to end yesterday instead of today, since today's trading/shifts may be incomplete, UNLESS the question explicitly says "today". The date range is ignored by "cogs" (those costs aren't time-series) but must still be present and valid. If no shop is named, or "all shops"/"across all shops" is said, use "all"; if a shop is named, use only its slug(s) from the list above. "rank" is true only if explicitly asked to rank/order by highest/lowest/most/least. Keep "restated_question" to one plain sentence — brevity matters here.`;
}

async function parseNaturalQuery(queryText) {
  const system = buildParseSystemPrompt();
  // Haiku 5.5 runs adaptive thinking ON by default even with no `thinking`
  // param sent at all, and thinking tokens count against max_tokens — this
  // is what caused real intermittent truncation here (confirmed via a raw
  // API call: stop_reason "max_tokens", 1000/1000 output tokens all spent
  // on an empty-text "thinking" block, zero left for the actual JSON).
  // This is a trivial classification task with nothing to gain from
  // reasoning, so disable it explicitly instead of just padding max_tokens.
  const text = await callClaude({
    system,
    userText: queryText,
    model: "claude-haiku-5-5",
    maxTokens: 1000,
    thinking: { type: "disabled" },
  });
  const parsed = extractJson(text, "parseNaturalQuery");

  const allSlugs = ALL_SHOP_SLUGS;
  let shops =
    parsed.shops === "all" || !Array.isArray(parsed.shops)
      ? allSlugs
      : parsed.shops.filter((s) => allSlugs.includes(s));
  if (shops.length === 0) shops = allSlugs;

  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(parsed.start) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(parsed.end) ||
    parsed.start > parsed.end
  ) {
    throw new Error("Could not resolve a valid date range from the question");
  }

  const validDomains = ["sales", "labour", "cash", "report", "invoices", "cogs", "catering"];
  let domains = Array.isArray(parsed.domains) ? parsed.domains.filter((d) => validDomains.includes(d)) : [];
  if (domains.length === 0) domains = ["sales"];

  return {
    domains,
    shops,
    start: parsed.start,
    end: parsed.end,
    restatedQuestion: parsed.restated_question || queryText,
    focusMetric: typeof parsed.focus_metric === "string" ? parsed.focus_metric.trim().toLowerCase() : null,
    rank: Boolean(parsed.rank),
    rankOrder: parsed.rank_order === "asc" ? "asc" : "desc",
  };
}

// Pull every distinct name+variation sold by each shop in the window, with
// qty/revenue totals — the real, as-sold catalog, not a guessed item list.
async function fetchDistinctItemsForShops(shopSlugs, startDateStr, endDateStr) {
  const { startUtc } = melbourneDayRangeUtc(startDateStr);
  const { endUtc } = melbourneDayRangeUtc(endDateStr);
  const errors = {};
  const perShopItems = {};

  const fetched = await Promise.all(
    shopSlugs.map(async (slug) => {
      const config = SHOP_INTEGRATIONS[slug];
      if (!config) return { slug, orders: null };
      if (!process.env[config.squareTokenEnvVar]) return { slug, orders: null, error: "Square not connected" };
      try {
        const orders = await fetchSquareOrders(config.squareTokenEnvVar, config.squareLocationId, startUtc, endUtc);
        return { slug, orders };
      } catch (err) {
        return { slug, orders: null, error: err.message };
      }
    })
  );

  for (const { slug, orders, error } of fetched) {
    const config = SHOP_INTEGRATIONS[slug];
    if (!config) continue;
    if (error) {
      errors[slug] = error;
      continue;
    }
    const rowsByKey = {};
    for (const order of orders) {
      for (const li of order.line_items || []) {
        const key = `${li.name || ""}|${li.variation_name || ""}`;
        const revenue = (li.total_money?.amount || 0) / 100;
        const qty = Number(li.quantity) || 0;
        if (!rowsByKey[key]) {
          rowsByKey[key] = { name: (li.name || "").trim(), variation: li.variation_name || "", qty: 0, revenue: 0 };
        }
        rowsByKey[key].qty += qty;
        rowsByKey[key].revenue += revenue;
      }
    }
    perShopItems[slug] = Object.values(rowsByKey).sort((a, b) => b.qty - a.qty);
  }

  return { perShopItems, errors };
}

// Step 2: show Claude the real, as-sold item list and the original
// question, and have it decide which items match, and how to group/rank.
async function classifySalesItems(queryText, perShopItems) {
  const catalogLines = [];
  for (const [slug, rows] of Object.entries(perShopItems)) {
    for (const r of rows) {
      catalogLines.push(`${slug}|${r.name}|${r.variation}|qty=${r.qty}|revenue=${r.revenue.toFixed(2)}`);
    }
  }

  const system = `You are matching a cafe owner's sales question against the ACTUAL items sold, so you can tell code which rows are relevant and how to group them. The owner's question: "${queryText}"
Each catalog line below is: shop_slug|item name|variation|qty=total sold|revenue=total $ in the period already asked about. Item naming is inconsistent between shops (e.g. "Golden Crunch" vs "Iced Golden Crunch", "M&M" vs "MnM") — use judgement.
Return ONLY this JSON shape:
{
  "group_dimension_label": "short label for what 'group' means below, e.g. Flavour, Drink, Category, Item",
  "rank": true or false (true only if the question explicitly asks for ranking/ordering by highest-to-lowest or similar),
  "rank_by": "qty" or "revenue",
  "rank_order": "desc" or "asc",
  "matched": [{"shop": "slug", "name": "exact item name from the line", "variation": "exact variation from the line (or empty string)", "group": "the canonical label this row belongs under"}],
  "note": "short caveat if any naming was ambiguous, else null"
}
Only include rows in "matched" that genuinely belong in scope for the question — leave out everything else (e.g. unrelated hot drinks, retail items, if the question is about a narrower category). Always assign a "group" even if grouping wasn't explicitly asked for — use the canonical product name in that case (e.g. normalize "Golden Crunch" and "Iced Golden Crunch" to the same group if they are the same drink).
Respond with ONLY the raw JSON object — no markdown code fences, no explanation before or after it.`;

  const text = await callClaude({
    system,
    userText: catalogLines.join("\n") || "(no sales rows in this period)",
    model: "claude-sonnet-5-5",
    maxTokens: 8000,
  });
  const parsed = extractJson(text, "classifySalesItems");
  return {
    groupDimensionLabel: parsed.group_dimension_label || "Item",
    rank: Boolean(parsed.rank),
    rankBy: parsed.rank_by === "revenue" ? "revenue" : "qty",
    rankOrder: parsed.rank_order === "asc" ? "asc" : "desc",
    matched: Array.isArray(parsed.matched) ? parsed.matched : [],
    note: parsed.note || null,
  };
}

async function buildSalesSearchPart(queryText, parse) {
  const { perShopItems, errors } = await fetchDistinctItemsForShops(parse.shops, parse.start, parse.end);
  const classification = await classifySalesItems(queryText, perShopItems);

  // Join the matched rows back to their real qty/revenue, grouped by the
  // label Claude assigned.
  const groups = {};
  for (const m of classification.matched) {
    const rows = perShopItems[m.shop] || [];
    const row = rows.find((r) => r.name === m.name && (r.variation || "") === (m.variation || ""));
    if (!row) continue;
    const groupKey = m.group || m.name;
    if (!groups[groupKey]) groups[groupKey] = { label: groupKey, totalQty: 0, totalRevenue: 0, perShop: {} };
    groups[groupKey].totalQty += row.qty;
    groups[groupKey].totalRevenue += row.revenue;
    if (!groups[groupKey].perShop[m.shop]) {
      groups[groupKey].perShop[m.shop] = {
        shopName: (SHOP_INTEGRATIONS[m.shop] || {}).displayName || m.shop,
        qty: 0,
        revenue: 0,
      };
    }
    groups[groupKey].perShop[m.shop].qty += row.qty;
    groups[groupKey].perShop[m.shop].revenue += row.revenue;
  }

  let groupList = Object.values(groups);
  if (classification.rank) {
    const field = classification.rankBy === "revenue" ? "totalRevenue" : "totalQty";
    groupList.sort((a, b) => (classification.rankOrder === "asc" ? a[field] - b[field] : b[field] - a[field]));
  } else {
    groupList.sort((a, b) => b.totalQty - a.totalQty);
  }

  return {
    groupDimensionLabel: classification.groupDimensionLabel,
    ranked: classification.rank,
    note: classification.note,
    groups: groupList,
    errors,
  };
}

function formatSalesPart(sales) {
  const lines = [`SALES`, ``];

  for (const [slug, msg] of Object.entries(sales.errors)) lines.push(`(${slug}: ${msg})`);
  if (Object.keys(sales.errors).length) lines.push(``);

  if (sales.note) lines.push(`Note: ${sales.note}`, ``);

  if (sales.groups.length === 0) {
    lines.push(`No matching sales found for this question in that period.`);
  } else {
    let grandQty = 0;
    let grandRevenue = 0;
    sales.groups.forEach((g, i) => {
      grandQty += g.totalQty;
      grandRevenue += g.totalRevenue;
      const rank = sales.ranked ? `${i + 1}. ` : ``;
      lines.push(`${rank}${g.label} — ${g.totalQty} sold — ${money(g.totalRevenue)}`);
      for (const bucket of Object.values(g.perShop)) {
        lines.push(`    ${bucket.shopName}: ${bucket.qty} — ${money(bucket.revenue)}`);
      }
      lines.push(``);
    });
    lines.push(`Grand total: ${grandQty} sold — ${money(grandRevenue)}`);
  }

  return lines.join("\n");
}

// ---- Labour side of natural-language search --------------------------
// Tanda is one org covering every shop (just different department_ids per
// location), and /shifts and /users return the whole org in one call —
// much cheaper than the sales side's per-shop Square pagination.
async function fetchTandaUsers() {
  const res = await fetch(`${TANDA_API_BASE}/users`, { headers: tandaHeaders() });
  if (!res.ok) throw new Error(`Tanda users failed: ${res.status} ${await res.text()}`);
  return res.json();
}

// show_wages=true is undocumented (found the same way as show_costs on
// /shifts: reading TandaHQ's own tanda.js client library source) — adds
// hourly_rate and award_template_id to each user. Tanda has no separate
// endpoint for weekend/public-holiday RATES: award_tags only gives rate
// CATEGORY labels (e.g. "Kitchen Weekend Award Rate"), the actual penalty
// dollar amount is computed by Tanda's own award-interpretation engine per
// shift, already reflected in a worked shift's tanda_shifts.cost_cents.
async function fetchTandaUsersWithWages() {
  const res = await fetch(`${TANDA_API_BASE}/users?show_wages=true`, { headers: tandaHeaders() });
  if (!res.ok) throw new Error(`Tanda users (wages) failed: ${res.status} ${await res.text()}`);
  return res.json();
}

async function fetchTandaShiftsRange(startDateStr, endDateStr) {
  const res = await fetch(`${TANDA_API_BASE}/shifts?from=${startDateStr}&to=${endDateStr}`, {
    headers: tandaHeaders(),
  });
  if (!res.ok) throw new Error(`Tanda shifts failed: ${res.status} ${await res.text()}`);
  return res.json();
}

// Hours worked for one shift, minus its recorded break. A still-open shift
// (no finish time) is only valid for TODAY (still clocked in) — an older
// shift with no finish is an unrecorded clock-out, not real data, so it is
// excluded rather than guessed at.
function shiftHours(shift, actualTodayStr, now) {
  if (!shift.start) return 0;
  const start = new Date(shift.start * 1000);
  let finish;
  if (shift.finish) {
    finish = new Date(shift.finish * 1000);
  } else if (shift.date === actualTodayStr) {
    finish = now;
  } else {
    return null;
  }
  if (finish <= start) return 0;
  const breakHours = (Number(shift.break_length) || 0) / 60;
  return Math.max((finish - start) / 3600000 - breakHours, 0);
}

async function fetchLabourDataForShops(db, shopSlugs, startDateStr, endDateStr) {
  const actualTodayStr = todayMelbourneStr();
  const now = new Date();
  const errors = {};
  const reassignments = getStaffReassignmentMap(db);

  const deptSets = {};
  for (const slug of shopSlugs) {
    const config = SHOP_INTEGRATIONS[slug];
    if (!config) continue;
    if (!process.env.TANDA_ACCESS_TOKEN) {
      errors[slug] = "Tanda not connected";
      continue;
    }
    try {
      deptSets[slug] = await fetchTandaDepartmentIds(config.tandaLocationId);
    } catch (err) {
      errors[slug] = err.message;
    }
  }

  let shifts = [];
  let users = [];
  try {
    [shifts, users] = await Promise.all([fetchTandaShiftsRange(startDateStr, endDateStr), fetchTandaUsers()]);
  } catch (err) {
    errors["_fetch"] = err.message;
  }

  const userNames = {};
  for (const u of users) userNames[u.id] = (u.name || "").trim() || `Employee #${u.id}`;

  const rows = [];
  let incompleteCount = 0;
  for (const shift of shifts) {
    for (const [slug, deptIds] of Object.entries(deptSets)) {
      if (!shiftBelongsToShop(shift.user_id, shift.department_id, slug, deptIds, reassignments)) continue;
      const hours = shiftHours(shift, actualTodayStr, now);
      if (hours === null) {
        incompleteCount++;
        continue;
      }
      rows.push({
        shopSlug: slug,
        shopName: SHOP_INTEGRATIONS[slug].displayName,
        userId: shift.user_id,
        userName: userNames[shift.user_id] || `Employee #${shift.user_id}`,
        date: shift.date,
        hours,
      });
    }
  }

  // Tanda's live wage tracker only ever reports TODAY's cumulative $ cost,
  // shop-level only (never a past date, never per employee) — so $ cost is
  // only ever included when the requested range covers today.
  const costToday = {};
  if (startDateStr <= actualTodayStr && actualTodayStr <= endDateStr) {
    await Promise.all(
      shopSlugs.map(async (slug) => {
        const config = SHOP_INTEGRATIONS[slug];
        if (!config || !process.env.TANDA_ACCESS_TOKEN) return;
        try {
          costToday[slug] = await fetchTandaLiveLabourCost(config.tandaLocationId);
        } catch (err) {
          // Hours are still useful without today's $ cost — not fatal.
        }
      })
    );
  }

  const rosterIds = new Set(rows.map((r) => String(r.userId)));
  const roster = Object.entries(userNames)
    .filter(([id]) => rosterIds.has(String(id)))
    .map(([id, name]) => ({ id, name }));

  // Note whenever a reassignment changed what counts for one of the
  // requested shops — in either direction — same reasoning as
  // buildDailyShopReport's note, using the shifts/deptSets already fetched.
  const reassignmentRows = db.prepare("SELECT tanda_user_id, user_name, reassigned_shop_slug FROM staff_shop_reassignments").all();
  const reassignmentNotes = [];
  for (const r of reassignmentRows) {
    for (const slug of shopSlugs) {
      const deptIds = deptSets[slug];
      if (!deptIds) continue;
      const hasDeptMatch = shifts.some((s) => s.user_id === r.tanda_user_id && deptIds.has(s.department_id));
      const isTarget = r.reassigned_shop_slug === slug;
      if (isTarget && hasDeptMatch) continue; // reassignment is a no-op here — their Tanda department already matches this shop
      if (isTarget && !hasDeptMatch) {
        reassignmentNotes.push(`${r.user_name}'s shifts are counted under ${SHOP_INTEGRATIONS[slug]?.displayName || slug} (reassigned), not their Tanda department.`);
      } else if (!isTarget && hasDeptMatch) {
        reassignmentNotes.push(`${r.user_name}'s shifts are excluded from ${SHOP_INTEGRATIONS[slug]?.displayName || slug} — reassigned to ${SHOP_INTEGRATIONS[r.reassigned_shop_slug]?.displayName || r.reassigned_shop_slug}.`);
      }
    }
  }

  return { rows, roster, costToday, incompleteCount, errors, reassignmentNotes };
}

// Step 2 (labour): show Claude the real roster of people who actually
// worked in the period, and have it resolve any named person against it
// and decide how to group/rank — the hour math itself stays in code.
async function classifyLabourQuery(queryText, roster) {
  const rosterLines = roster.map((r) => `${r.id}|${r.name}`).join("\n");

  const system = `You are helping interpret a cafe owner's labour/staffing question: "${queryText}"
Below is the roster of employees who actually worked in the period already resolved for this question: id|name.
Return ONLY this JSON shape:
{
  "group_by": "employee" or "day" or "shop" or "none",
  "rank": true or false (true only if explicitly asked to rank/order by most/least/highest/lowest),
  "rank_order": "desc" or "asc",
  "employee_filter_ids": ["id", ...] (ids of employees the question specifically names, matched by name even with a slightly different spelling — empty array if the question is about everyone, not a specific person),
  "note": "short caveat if any name was ambiguous, else null"
}
Respond with ONLY the raw JSON object — no markdown code fences, no explanation before or after it.`;

  // Same Haiku 5.5 default-adaptive-thinking risk as parseNaturalQuery
  // above — disable it here too, same reasoning (pure classification).
  const text = await callClaude({
    system,
    userText: rosterLines || "(no one worked in this period)",
    model: "claude-haiku-5-5",
    maxTokens: 800,
    thinking: { type: "disabled" },
  });
  const parsed = extractJson(text, "classifyLabourQuery");
  return {
    groupBy: ["employee", "day", "shop"].includes(parsed.group_by) ? parsed.group_by : "none",
    rank: Boolean(parsed.rank),
    rankOrder: parsed.rank_order === "asc" ? "asc" : "desc",
    employeeFilterIds: Array.isArray(parsed.employee_filter_ids) ? parsed.employee_filter_ids.map(String) : [],
    note: parsed.note || null,
  };
}

async function buildLabourSearchPart(db, queryText, parse) {
  const { rows, roster, costToday, incompleteCount, errors, reassignmentNotes } = await fetchLabourDataForShops(
    db,
    parse.shops,
    parse.start,
    parse.end
  );
  const classification = await classifyLabourQuery(queryText, roster);

  let filteredRows = rows;
  if (classification.employeeFilterIds.length) {
    const idSet = new Set(classification.employeeFilterIds);
    filteredRows = rows.filter((r) => idSet.has(String(r.userId)));
  }

  const keyFor = (r) => {
    if (classification.groupBy === "employee") return r.userName;
    if (classification.groupBy === "day") return r.date;
    if (classification.groupBy === "shop") return r.shopName;
    return "Total";
  };

  const groups = {};
  for (const r of filteredRows) {
    const key = keyFor(r);
    if (!groups[key]) groups[key] = { label: key, totalHours: 0 };
    groups[key].totalHours += r.hours;
  }

  let groupList = Object.values(groups);
  if (classification.rank) {
    groupList.sort((a, b) =>
      classification.rankOrder === "asc" ? a.totalHours - b.totalHours : b.totalHours - a.totalHours
    );
  } else {
    groupList.sort((a, b) => b.totalHours - a.totalHours);
  }

  return {
    ranked: classification.rank,
    note: classification.note,
    groups: groupList,
    costToday,
    incompleteCount,
    errors,
    reassignmentNotes,
  };
}

function formatLabourPart(labour) {
  const lines = [`LABOUR`, ``];

  for (const [slug, msg] of Object.entries(labour.errors)) lines.push(`(${slug}: ${msg})`);
  if (Object.keys(labour.errors).length) lines.push(``);

  if (labour.incompleteCount) {
    lines.push(
      `(${labour.incompleteCount} past shift(s) had no clock-out recorded in Tanda — excluded from hours.)`,
      ``
    );
  }
  if (labour.note) lines.push(`Note: ${labour.note}`, ``);
  if (labour.reassignmentNotes && labour.reassignmentNotes.length) {
    for (const n of labour.reassignmentNotes) lines.push(`Note: ${n}`);
    lines.push(``);
  }

  if (labour.groups.length === 0) {
    lines.push(`No matching labour hours found for this question in that period.`);
  } else {
    let grandHours = 0;
    labour.groups.forEach((g, i) => {
      grandHours += g.totalHours;
      const rank = labour.ranked ? `${i + 1}. ` : ``;
      lines.push(`${rank}${g.label} — ${g.totalHours.toFixed(2)} hrs`);
    });
    lines.push(``, `Total: ${grandHours.toFixed(2)} hrs`);
  }

  const costEntries = Object.entries(labour.costToday);
  if (costEntries.length) {
    lines.push(
      ``,
      `Labour $ cost for TODAY only (Tanda only ever reports live cost for the current day, never a past date):`
    );
    for (const [slug, cost] of costEntries) {
      lines.push(`  ${(SHOP_INTEGRATIONS[slug] || {}).displayName || slug}: ${money(cost)}`);
    }
  }

  return lines.join("\n");
}

// ---- Cash & report ("memory bank") sides of natural-language search ----
// Both read straight from this app's own SQLite database — eod_cash_sheets
// already holds every EOD cash sheet ever submitted, and
// daily_shop_snapshots accumulates one row per shop per day going forward
// from whenever that table started being written to (see db.js). Neither
// has a messy real-world name-matching problem like Square's item catalog,
// so there is no second Claude call here — the generic focus_metric/rank
// fields from parseNaturalQuery are enough.
const CASH_METRICS = {
  discrepancy: { label: "Discrepancy", col: "discrepancy_cents" },
  till_amount: { label: "Total till amount", col: "till_amount_cents" },
  cash_sales: { label: "Cash sales", col: "cash_sales_cents" },
  cash_amount: { label: "Total cash amount", col: "cash_amount_cents" },
  float: { label: "Float", col: "float_cents" },
  melt_club_uber: { label: "Melt Club Uber", col: "melt_club_uber_cents" },
};

const REPORT_METRICS = {
  net_sales: { label: "Net sales", col: "net_sales_cents", cents: true },
  labour_pct: { label: "Labour %", col: "labour_pct", pct: true },
  cogs_pct: { label: "COGS %", col: "cogs_pct", pct: true },
  prime_cost_pct: { label: "Prime cost %", col: "prime_cost_pct", pct: true },
  labour_hours: { label: "Labour hours", col: "labour_hours", raw: true },
  labour_cost: { label: "Labour cost", col: "labour_cost_cents", cents: true },
  transaction_count: { label: "Transactions", col: "transaction_count", raw: true },
  avg_spend: { label: "Average spend", col: "avg_spend_cents", cents: true },
  discounts: { label: "Discounts", col: "discounts_cents", cents: true },
};
for (const m of Object.values(CASH_METRICS)) m.cents = true;

function buildCashSearchPart(db, parse) {
  const placeholders = parse.shops.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT * FROM eod_cash_sheets WHERE shop_slug IN (${placeholders}) AND report_date >= ? AND report_date <= ? ORDER BY report_date`
    )
    .all(...parse.shops, parse.start, parse.end);
  return { rows, focusMetric: CASH_METRICS[parse.focusMetric] ? parse.focusMetric : null, rank: parse.rank, rankOrder: parse.rankOrder };
}

function formatCashPart(cash) {
  const lines = [`CASH (EOD Cash Sheets)`, ``];
  if (cash.rows.length === 0) {
    lines.push(`No EOD cash sheets submitted in that period.`);
    return lines.join("\n");
  }

  let rows = cash.rows.map((r) => ({ ...r, shopName: (SHOP_INTEGRATIONS[r.shop_slug] || {}).displayName || r.shop_slug }));
  if (cash.rank && cash.focusMetric) {
    const col = CASH_METRICS[cash.focusMetric].col;
    rows.sort((a, b) => (cash.rankOrder === "asc" ? (a[col] || 0) - (b[col] || 0) : (b[col] || 0) - (a[col] || 0)));
  }

  rows.forEach((r, i) => {
    const rank = cash.rank && cash.focusMetric ? `${i + 1}. ` : ``;
    const sheetLabel = r.sheet_type === "night" ? " (night)" : "";
    lines.push(`${rank}${r.shopName} — ${r.report_date}${sheetLabel}`);
    if (cash.focusMetric) {
      const val = r[CASH_METRICS[cash.focusMetric].col];
      lines.push(`    ${CASH_METRICS[cash.focusMetric].label}: ${val === null || val === undefined ? "—" : money(val / 100)}`);
    } else {
      lines.push(`    Staff: ${r.submitted_by || "unknown"}`);
      lines.push(
        `    Total till amount: ${money(r.till_amount_cents / 100)}  Float: ${money(r.float_cents / 100)}  Total cash amount: ${money(r.cash_amount_cents / 100)}  Cash sales: ${money(r.cash_sales_cents / 100)}`
      );
      lines.push(`    Discrepancy: ${money(r.discrepancy_cents / 100)}`);
      if (r.flag_over_threshold) lines.push(`    Flags: over threshold`);
      if (r.melt_club_uber_cents !== null && r.melt_club_uber_cents !== undefined) {
        lines.push(`    Melt Club Uber: ${money(r.melt_club_uber_cents / 100)}`);
      }
    }
  });

  const totalDiscrepancy = cash.rows.reduce((s, r) => s + r.discrepancy_cents, 0) / 100;
  lines.push(``, `Total discrepancy across these sheets: ${money(totalDiscrepancy)}`);
  return lines.join("\n");
}

function buildReportSearchPart(db, parse) {
  const placeholders = parse.shops.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT * FROM daily_shop_snapshots WHERE shop_slug IN (${placeholders}) AND report_date >= ? AND report_date <= ? ORDER BY report_date`
    )
    .all(...parse.shops, parse.start, parse.end);
  return { rows, focusMetric: REPORT_METRICS[parse.focusMetric] ? parse.focusMetric : null, rank: parse.rank, rankOrder: parse.rankOrder };
}

function formatReportPart(report) {
  const lines = [
    `REPORT TREND (daily sales/labour/COGS summary)`,
    `(Only available from whenever this started saving snapshots each day — a day with none yet just will not appear.)`,
    ``,
  ];
  if (report.rows.length === 0) {
    lines.push(`No saved daily snapshots in that period yet.`);
    return lines.join("\n");
  }

  let rows = report.rows.map((r) => ({ ...r, shopName: (SHOP_INTEGRATIONS[r.shop_slug] || {}).displayName || r.shop_slug }));
  const metric = report.focusMetric ? REPORT_METRICS[report.focusMetric] : null;
  // null/undefined means genuinely not available for this specific day —
  // e.g. a snapshot saved before Tanda's show_costs backfill fix, or a day
  // nobody worked — `null / 100` and `null || 0` both silently evaluate to
  // 0 in JS, which would otherwise print a real $0.00 / 0.0% instead of
  // "not available".
  const fmt = (r, m) => {
    const v = r[m.col];
    if (v === null || v === undefined) return "n/a";
    return m.cents ? money(v / 100) : m.pct ? `${v.toFixed(1)}%` : `${v}`;
  };
  const pctOrNa = (v) => (v === null || v === undefined ? "n/a" : `${v.toFixed(1)}%`);

  if (report.rank && metric) {
    rows.sort((a, b) => (report.rankOrder === "asc" ? a[metric.col] - b[metric.col] : b[metric.col] - a[metric.col]));
  }

  rows.forEach((r, i) => {
    const rank = report.rank && metric ? `${i + 1}. ` : ``;
    if (metric) {
      lines.push(`${rank}${r.shopName} — ${r.report_date} — ${metric.label}: ${fmt(r, metric)}`);
    } else {
      lines.push(`${rank}${r.shopName} — ${r.report_date}`);
      lines.push(
        `    Net sales: ${money(r.net_sales_cents / 100)}  Labour %: ${pctOrNa(r.labour_pct)}  COGS %: ${pctOrNa(r.cogs_pct)}  Prime cost %: ${pctOrNa(r.prime_cost_pct)}`
      );
      if (r.labour_cost_cents === null || r.labour_cost_cents === undefined) {
        lines.push(`    ($ labour cost not available for this specific day — not captured in the saved snapshot)`);
      }
    }
  });

  return lines.join("\n");
}

// ---- Invoices side of natural-language search ----
// What a shop was CHARGED by the central kitchen for its weekly food/paper
// goods orders (see buildWeeklyInvoiceData in server.js, which this mirrors)
// — the opposite direction of money from "sales". Reads straight from this
// app's own orders/order_items/items tables, grouped into Monday-Sunday
// invoice weeks, with invoice_log consulted only to say whether that week's
// invoice has actually been sent yet.

function mondayOnOrBefore(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const dow = dt.getUTCDay(); // 0 = Sunday
  dt.setUTCDate(dt.getUTCDate() - (dow === 0 ? 6 : dow - 1));
  return dt.toISOString().slice(0, 10);
}

function addDaysISO(dateStr, days) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

function buildInvoiceSearchPart(db, parse) {
  const shopRows = db
    .prepare("SELECT id, slug, name FROM users WHERE role = 'shop'")
    .all()
    .filter((s) => parse.shops.includes(s.slug));

  const weeks = [];
  const lastWeekStart = mondayOnOrBefore(parse.end);
  for (let weekStart = mondayOnOrBefore(parse.start); weekStart <= lastWeekStart; weekStart = addDaysISO(weekStart, 7)) {
    const weekEnd = addDaysISO(weekStart, 6);
    for (const shop of shopRows) {
      const itemRows = db
        .prepare(
          `SELECT oi.name, oi.unit, SUM(oi.quantity) AS quantity, MAX(i.price) AS price
           FROM order_items oi
           JOIN orders o ON o.id = oi.order_id
           LEFT JOIN items i ON i.id = oi.item_id
           WHERE o.shop_id = ? AND o.delivery_date BETWEEN ? AND ? AND oi.item_id IS NOT NULL
           GROUP BY oi.name, oi.unit
           ORDER BY oi.name`
        )
        .all(shop.id, weekStart, weekEnd);
      if (itemRows.length === 0) continue;

      const items = itemRows.map((r) => ({ name: r.name, unit: r.unit, quantity: r.quantity, price: r.price }));
      const total = items.reduce((s, it) => s + (it.price !== null ? it.price * it.quantity : 0), 0);
      const hasUnpriced = items.some((it) => it.price === null);
      const sentRow = db
        .prepare("SELECT sent_at FROM invoice_log WHERE week_start_date = ? AND shop_id = ?")
        .get(weekStart, shop.id);

      weeks.push({
        shopName: shop.name,
        weekStart,
        weekEnd,
        items,
        total,
        hasUnpriced,
        sent: Boolean(sentRow),
        sentAt: sentRow ? sentRow.sent_at : null,
      });
    }
  }

  return { weeks, rank: parse.rank, rankOrder: parse.rankOrder };
}

function formatInvoicePart(invoices) {
  const lines = [`INVOICES (weekly food/paper-goods orders charged to each shop by the central kitchen)`, ``];
  if (invoices.weeks.length === 0) {
    lines.push(`No invoiced orders found for this period.`);
    return lines.join("\n");
  }

  let weeks = invoices.weeks;
  if (invoices.rank) {
    weeks = [...weeks].sort((a, b) => (invoices.rankOrder === "asc" ? a.total - b.total : b.total - a.total));
  }

  weeks.forEach((w, i) => {
    const rank = invoices.rank ? `${i + 1}. ` : ``;
    lines.push(`${rank}${w.shopName} — week of ${w.weekStart} to ${w.weekEnd} (${w.sent ? "sent" : "not yet sent"})`);
    for (const it of w.items) {
      const unitPrice = it.price !== null ? money(it.price) : "—";
      const lineTotal = it.price !== null ? money(it.price * it.quantity) : "—";
      lines.push(`    ${it.quantity} ${it.unit} ${it.name} @ ${unitPrice} = ${lineTotal}`);
    }
    lines.push(`    Total: ${money(w.total)}${w.hasUnpriced ? " (some items have no price set yet, excluded from total)" : ""}`, ``);
  });

  const grandTotal = weeks.reduce((s, w) => s + w.total, 0);
  lines.push(`Grand total across these invoices: ${money(grandTotal)}`);
  return lines.join("\n");
}

// ---- COGS side of natural-language search ----
// The per-item cost Joel has priced out himself (see cogs-data.js) — a
// static map, not a time series, so this ignores the parsed date range
// entirely. Hands Claude the FULL cost list for the relevant shop(s) as
// real grounded data, so it can look up one line, combine several, or do
// margin math itself in the synthesis step below — never a separate
// name-matching pass like sales needs, since this is Joel's own catalog,
// not Square's messy real-world item names.
function buildCogsSearchPart(parse) {
  const shops = parse.shops.filter((slug) => COGS_BY_SHOP[slug]);
  const perShop = shops.map((slug) => ({
    shopName: (SHOP_INTEGRATIONS[slug] || {}).displayName || ALL_SHOP_NAMES[slug] || slug,
    items: Object.entries(COGS_BY_SHOP[slug])
      .map(([name, cents]) => ({ name, cost: cents / 100 }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  }));
  return { perShop };
}

function formatCogsPart(cogs) {
  const lines = [`COGS (cost to make each menu item, per shop — Joel's own pricing, not a daily %)`, ``];
  if (cogs.perShop.length === 0 || cogs.perShop.every((s) => s.items.length === 0)) {
    lines.push(`No COGS data priced for this shop yet.`);
    return lines.join("\n");
  }
  for (const shop of cogs.perShop) {
    if (shop.items.length === 0) continue;
    lines.push(`${shop.shopName}:`);
    for (const it of shop.items) lines.push(`    ${it.name}: ${money(it.cost)}`);
    lines.push(``);
  }
  return lines.join("\n");
}

// ---- Catering side of natural-language search ----
// Manual orders (WhatsApp/phone/email) carry a real event_date and filter
// directly. Square checkout orders have no native event-date field (only a
// free-text "Event Date: ..." marker inside customer_note — see
// parseCateringNote), so they're fetched over the same recent-past +
// near-future PLACED-date window the human catering admin page itself
// browses by default, then kept only if their parsed event date actually
// falls inside the range being asked about.
function normalizeEventDateForMatch(raw) {
  if (!raw) return null;
  const iso = raw.match(/\d{4}-\d{2}-\d{2}/);
  if (iso) return iso[0];
  const au = raw.match(/(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
  if (au) {
    const [, d, m, y] = au;
    return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  }
  const parsed = new Date(raw);
  return isNaN(parsed.getTime()) ? null : parsed.toISOString().slice(0, 10);
}

async function buildCateringSearchPart(db, parse) {
  const manualRows = db
    .prepare(
      "SELECT * FROM catering_orders_manual WHERE substr(event_date, 1, 10) >= ? AND substr(event_date, 1, 10) <= ? ORDER BY event_date"
    )
    .all(parse.start, parse.end);
  const manualOrders = manualRows.map((row) => ({
    source: "manual",
    customer: row.customer_name || "",
    eventDate: row.event_date || "",
    fulfillment: row.fulfillment || "",
    address: row.address || "",
    notes: row.notes || "",
    total: row.total_cents !== null ? row.total_cents / 100 : null,
    lineItems: JSON.parse(row.items_json),
    status: row.status || null,
    paymentStatus: row.payment_status || null,
    surcharge: row.surcharge_cents !== null && row.surcharge_cents !== undefined ? row.surcharge_cents / 100 : null,
    groupRef: row.group_ref || null,
  }));

  let squareOrders = [];
  let squareError = null;
  let unparsedCount = 0;
  try {
    const todayStr = todayMelbourneStr();
    const placedStart = addDaysISO(todayStr, -14);
    const placedEnd = addDaysISO(todayStr, 60);
    const allSquare = await buildCateringOrders(placedStart, placedEnd);
    for (const o of allSquare) {
      const normalized = normalizeEventDateForMatch(o.eventDate);
      if (normalized === null) {
        unparsedCount++;
        continue;
      }
      if (normalized >= parse.start && normalized <= parse.end) {
        squareOrders.push({
          source: "square",
          customer: o.customer,
          eventDate: normalized,
          fulfillment: o.fulfillment,
          address: o.address,
          notes: o.notes,
          total: o.total,
          lineItems: o.lineItems,
          status: null, // Square checkout orders don't carry this app's quote/payment tracking
          paymentStatus: o.state === "COMPLETED" ? "paid" : null,
          surcharge: null,
          groupRef: null,
        });
      }
    }
  } catch (err) {
    squareError = err.message;
  }

  const orders = [...manualOrders, ...squareOrders].sort((a, b) => (a.eventDate || "").localeCompare(b.eventDate || ""));
  return { orders, squareError, unparsedCount, start: parse.start, end: parse.end };
}

function formatCateringPart(catering) {
  const lines = [`CATERING (${catering.start} to ${catering.end})`, ``];
  if (catering.squareError) lines.push(`(Square catering checkout data unavailable: ${catering.squareError})`, ``);
  if (catering.unparsedCount) {
    lines.push(
      `(${catering.unparsedCount} Square checkout order(s) had an event date that could not be parsed — excluded.)`,
      ``
    );
  }

  if (catering.orders.length === 0) {
    lines.push(`No catering orders found for this period (checked manual orders and, where connected, Square checkout orders placed in the usual recent/near-future browse window).`);
    return lines.join("\n");
  }

  const itemTotals = {};
  for (const o of catering.orders) {
    const who = o.customer ? o.customer : "(no name given)";
    const tags = [o.status, o.paymentStatus].filter(Boolean);
    lines.push(
      `${o.eventDate} — ${who}${o.fulfillment ? ` — ${o.fulfillment}` : ""}${o.address ? ` — ${o.address}` : ""} [${o.source}]${
        tags.length ? ` (${tags.join(", ")})` : ""
      }`
    );
    if (o.groupRef) lines.push(`    Linked order group: ${o.groupRef}`);
    for (const li of o.lineItems) {
      lines.push(`    ${li.qty} x ${li.name}${li.amount ? ` — ${money(li.amount)}` : ""}`);
      itemTotals[li.name] = (itemTotals[li.name] || 0) + (Number(li.qty) || 0);
    }
    if (o.surcharge !== null && o.surcharge !== undefined) lines.push(`    Surcharge: ${money(o.surcharge)}`);
    if (o.total !== null && o.total !== undefined) lines.push(`    Order total: ${money(o.total)}`);
    if (o.notes) lines.push(`    Notes: ${o.notes}`);
    lines.push(``);
  }

  lines.push(`TOTAL ACROSS ALL ${catering.orders.length} ORDER(S) IN THIS PERIOD (combine/break this down further per the question):`);
  for (const [name, qty] of Object.entries(itemTotals).sort((a, b) => b[1] - a[1])) {
    lines.push(`    ${qty} x ${name}`);
  }

  return lines.join("\n");
}

// Final step: hand the original question + the real retrieved numbers to
// Claude and have it actually answer — including any arithmetic or
// hypothetical ("what if sales were $2k higher") the question needs. This
// is what makes genuinely complex questions work rather than just lookups:
// the data below is already real and grounded, so the model only has to
// reason over it, never invent a figure.
async function synthesizeAnswer(queryText, dataText) {
  const system = `A cafe owner asked: "${queryText}"
Below is the real sales/labour/cash/report/invoices/cogs/catering data already pulled for the period and shop(s) their question needs. Answer their question directly and plainly, in 2-6 sentences of prose (not JSON, not a list unless the question itself asks for a breakdown). Do any arithmetic the question needs yourself — including hypotheticals like "if sales were $2k higher", combining several COGS lines, working out a margin from a COGS cost and a sell price, or totalling a prep list across several catering orders (e.g. adding up every "x N" line of a given ingredient/item across multiple orders on the same day) — using ONLY the real numbers given below, and show the calculation briefly so it is checkable. If the question asks what needs to be prepped/made for catering, give a clear per-order breakdown (which items, how many, for which named order) AND a combined total per item if several orders share the same day — the data below already includes a pre-computed "TOTAL ACROSS ALL ORDERS" section for this, but double-check it against the per-order lines before trusting it. Never invent a number that is not in the data below. Where a figure is marked "n/a" or says "not available", that means the number genuinely does not exist for that specific day — treat it as missing, NEVER as zero, and say plainly that it is not available rather than computing with it as 0. Remember invoices are a COST to the shop, COGS is the cost to make one menu item, catering orders are upcoming prep/fulfilment jobs (not past sales), and sales are REVENUE from customers — never add or confuse these.
Respond with ONLY the plain-text answer — no markdown headers, no JSON.`;

  // Sonnet 5.5 also runs adaptive thinking on by default, and this call
  // genuinely benefits from it (the prompt asks it to check its own
  // arithmetic) — so thinking stays on here, just with a much bigger
  // max_tokens ceiling so thinking + the visible answer both fit.
  return callClaude({
    system,
    userText: dataText || "(no data found for this period)",
    model: "claude-sonnet-5-5",
    maxTokens: 4000,
  });
}

// Single entry point for the free-text search box — resolves which data
// source(s) the question needs once, runs each matching pipeline, then
// synthesizes a direct answer on top of whatever real data came back.
async function buildNaturalSearch(db, queryText) {
  const parse = await parseNaturalQuery(queryText);
  const result = {
    queryText,
    restatedQuestion: parse.restatedQuestion,
    start: parse.start,
    end: parse.end,
  };

  const jobs = [];
  if (parse.domains.includes("sales")) jobs.push(buildSalesSearchPart(queryText, parse).then((r) => (result.sales = r)));
  if (parse.domains.includes("labour")) jobs.push(buildLabourSearchPart(db, queryText, parse).then((r) => (result.labour = r)));
  if (parse.domains.includes("cash")) result.cash = buildCashSearchPart(db, parse);
  if (parse.domains.includes("report")) result.report = buildReportSearchPart(db, parse);
  if (parse.domains.includes("invoices")) result.invoices = buildInvoiceSearchPart(db, parse);
  if (parse.domains.includes("cogs")) result.cogs = buildCogsSearchPart(parse);
  if (parse.domains.includes("catering")) jobs.push(buildCateringSearchPart(db, parse).then((r) => (result.catering = r)));
  await Promise.all(jobs);

  const dataParts = [];
  if (result.sales) dataParts.push(formatSalesPart(result.sales));
  if (result.labour) dataParts.push(formatLabourPart(result.labour));
  if (result.cash) dataParts.push(formatCashPart(result.cash));
  if (result.report) dataParts.push(formatReportPart(result.report));
  if (result.invoices) dataParts.push(formatInvoicePart(result.invoices));
  if (result.cogs) dataParts.push(formatCogsPart(result.cogs));
  if (result.catering) dataParts.push(formatCateringPart(result.catering));

  try {
    result.answer = await synthesizeAnswer(queryText, dataParts.join("\n\n"));
  } catch (err) {
    result.answer = null; // the raw breakdown below still answers the question even if this fails
  }

  return result;
}

function formatNaturalSearchEmail(result) {
  const lines = [
    `Search — "${result.queryText}"`,
    result.restatedQuestion,
    `Period: ${result.start} to ${result.end}`,
    ``,
  ];

  if (result.answer) {
    lines.push(`ANSWER`, ``, result.answer.trim(), ``, `---`, ``, `Supporting data:`, ``);
  }

  if (result.sales) lines.push(formatSalesPart(result.sales), ``);
  if (result.labour) lines.push(formatLabourPart(result.labour), ``);
  if (result.cash) lines.push(formatCashPart(result.cash), ``);
  if (result.report) lines.push(formatReportPart(result.report), ``);
  if (result.invoices) lines.push(formatInvoicePart(result.invoices), ``);
  if (result.cogs) lines.push(formatCogsPart(result.cogs), ``);
  if (result.catering) lines.push(formatCateringPart(result.catering));

  return {
    subject: `Search — ${result.restatedQuestion}`.slice(0, 200),
    text: lines.join("\n"),
  };
}

function hourLabel(h) {
  if (h === null || h === undefined) return "n/a";
  const to12 = (hh) => {
    const period = hh < 12 ? "am" : "pm";
    const h12 = hh % 12 === 0 ? 12 : hh % 12;
    return `${h12}${period}`;
  };
  return `${to12(h)}–${to12((h + 1) % 24)}`;
}

function formatDailyReportEmail(report) {
  const vsTarget =
    report.targetDollars !== null
      ? `${money(report.netSales - report.targetDollars)} (${(
          (report.netSales / report.targetDollars) * 100
        ).toFixed(0)}% of target)`
      : "n/a (no target set)";

  const vsLastWeek = report.lastWeekNetSales
    ? `${money(report.netSales - report.lastWeekNetSales)} (${(
        (report.netSales / report.lastWeekNetSales) * 100
      ).toFixed(0)}% of last week)`
    : "n/a";

  const lines = [
    `Daily report — ${report.shopName} — ${report.dateStr}`,
    report.isToday
      ? `(as of send time; today's trading may not be fully complete)`
      : report.labourCost === null
      ? `(labour $ cost not available for this day)`
      : null,
    ``,
    `SALES`,
    `  Total sales: ${money(report.netSales)}${
      report.otherRevenue ? ` (includes ${money(report.otherRevenue)} off-platform: ${report.otherRevenueNote})` : ""
    }`,
    ...(report.uberEatsOrderCount > 0 ? [`  Uber sales: ${money(report.uberEatsNetSales)}`] : []),
    `  vs daily target (${money(report.targetDollars || 0)}): ${vsTarget}`,
    `  vs same day last week (${money(report.lastWeekNetSales)}): ${vsLastWeek}`,
    `  Total transactions: ${report.transactionCount}`,
    `  Average customer spend: ${money(report.avgSpend)}`,
    `  Discounts given: ${money(report.discounts)}`,
    `  Busiest sales hour: ${hourLabel(report.busiestHour)}`,
    ``,
    `LABOUR`,
    `  Labour hours: ${report.labourHours.toFixed(2)}`,
    `  Labour cost: ${report.labourCost !== null ? money(report.labourCost) : "n/a"}`,
    `  Labour %: ${report.labourPct !== null ? report.labourPct.toFixed(1) + "%" : "n/a"}`,
    `  Sales per labour hour: ${report.salesPerLabourHour !== null ? money(report.salesPerLabourHour) : "n/a"}`,
    `  Transactions per labour hour: ${
      report.transactionsPerLabourHour !== null ? report.transactionsPerLabourHour.toFixed(2) : "n/a"
    }`,
    `  Most efficient trading hour: ${hourLabel(report.mostEfficientHour)}`,
    `  Least efficient staffed hour: ${hourLabel(report.leastEfficientHour)}`,
    ...(report.reassignmentNotes && report.reassignmentNotes.length
      ? report.reassignmentNotes.map((n) => `  Note: ${n}`)
      : []),
    ``,
    `COGS (cost of goods sold — does not include labour)`,
    `  COGS: ${money(report.cogsDollars)}`,
    `  COGS %: ${report.cogsPct !== null ? report.cogsPct.toFixed(1) + "%" : "n/a"}`,
    `  Priced-menu coverage: ${
      report.cogsCoveragePct !== null ? report.cogsCoveragePct.toFixed(0) + "% of today's revenue" : "n/a"
    } — the rest is from items without a cost on file yet, so COGS is a floor, not the full number`,
    `  Prime cost % (labour % + COGS %): ${
      report.primeCostPct !== null ? report.primeCostPct.toFixed(1) + "%" : "n/a"
    }`,
    ``,
    `TOP-GROSSING PRODUCTS`,
    ...report.topProducts.map(([name, revenue, qty]) => `  ${money(revenue)} — ${name} (${qty} sold)`),
    ``,
    `LOWEST-GROSSING PRODUCTS`,
    ...report.lowestProducts.map(([name, revenue, qty]) => `  ${money(revenue)} — ${name} (${qty} sold)`),
    ``,
    `(Cash discrepancy, waste/remakes and sold-out products are not yet tracked — left out of this report.)`,
  ];

  return lines.join("\n");
}

module.exports = {
  SHOP_INTEGRATIONS,
  ALL_SHOP_SLUGS,
  ALL_SHOP_NAMES,
  buildDailyShopReport,
  formatDailyReportEmail,
  buildCookieSalesReport,
  buildItemSalesSearch,
  formatSalesSearchEmail,
  buildNaturalSearch,
  formatNaturalSearchEmail,
  buildCateringOrders,
  fetchTandaUsers,
  fetchTandaUsersWithWages,
  // Exported in addition to the above for the read-only MCP connector
  // (mcp-server.js) — none of these change behavior for any existing
  // caller, they're just made visible outside this file too.
  SQUARE_API_BASE,
  squareHeaders,
  fetchSquareOrders,
  fetchSquareRefunds,
  LOYALTY_SHOPS,
  fetchLoyaltyProgram,
  fetchLoyaltyAccounts,
  fetchLoyaltyEvents,
  fetchCustomersBulk,
  customerDisplayName,
  melbourneDayRangeUtc,
  melbourneHourOf,
  hourBucketsUtc,
  summarizeSquareOrders,
  isUberEatsOrder,
  summarizeUberEatsOrders,
  classifyPaymentType,
  isOrderAheadOrder,
  classifyChannel,
  formatPaymentWithChannel,
  normalizeChannel,
  summarizeOrderAheadOrders,
  CHANNELS,
  CHANNEL_LABELS,
  UBER_ESTIMATED_TAKE_RATE,
  UBER_EATS_TRACKING_START_DATE,
  topProductEntries,
  cogsDisplayName,
  fetchTandaDepartmentIds,
  fetchTandaShifts,
  fetchTandaSchedules,
  fetchTandaShiftsRange,
  fetchTandaLiveLabourCost,
  fetchLabourDataForShops,
  shiftHours,
  formatLabourPart,
  buildCashSearchPart,
  formatCashPart,
  buildReportSearchPart,
  formatReportPart,
  buildInvoiceSearchPart,
  formatInvoicePart,
  mondayOnOrBefore,
  addDaysISO,
  buildCogsSearchPart,
  formatCogsPart,
  buildCateringSearchPart,
  formatCateringPart,
  todayMelbourneStr,
  money,
  shiftBelongsToShop,
  getStaffReassignmentMap,
};
