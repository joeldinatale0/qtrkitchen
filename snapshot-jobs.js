// Permanent nightly Square/Tanda data store. Every night, pulls YESTERDAY's
// real data for each connected shop and saves it to square_*/tanda_* tables
// (see db.js) — never overwritten by date, kept forever. Reporting over any
// PAST date range should read from these tables; only "today" needs a live
// Square/Tanda call (see the read* functions below, and how they're used
// from mcp-server.js).
//
// shop_slug throughout this file is the REPORTING slug (essendon, highpoint,
// quartertwo — see SHOP_INTEGRATIONS), not the ordering-side slug
// (mooneeponds for Quarter Two) — this file never touches the
// ordering/invoices tables, so there's nothing to translate here.
const {
  SHOP_INTEGRATIONS,
  melbourneDayRangeUtc,
  melbourneHourOf,
  hourBucketsUtc,
  fetchSquareOrders,
  fetchSquareRefunds,
  isUberEatsOrder,
  classifyPaymentType,
  classifyChannel,
  UBER_EATS_TRACKING_START_DATE,
  fetchTandaDepartmentIds,
  fetchTandaShifts,
  fetchTandaUsers,
  fetchTandaUsersWithWages,
  todayMelbourneStr,
  shiftBelongsToShop,
  getStaffReassignmentMap,
  cogsDisplayName,
  LOYALTY_SHOPS,
  fetchLoyaltyAccounts,
  fetchLoyaltyEvents,
  fetchCustomersBulk,
  customerDisplayName,
} = require("./shop-reports");
const { COGS_BY_SHOP } = require("./cogs-data");
const { sendSalesToRewards } = require("./rewards-sync");

// Australian super guarantee rate, FY2025-26 — Tanda's own cost/cost_breakdown
// fields are wage cost only (confirmed against real shift data: {award_cost,
// allowance_cost}, no super field), so this is added on top here. Update
// this if the legislated rate changes.
const SUPER_GUARANTEE_RATE = 0.115;

const REPORTING_SHOP_SLUGS = Object.keys(SHOP_INTEGRATIONS); // essendon, highpoint, quartertwo

function addDaysISO(dateStr, days) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

// ---------- Snapshot writers ----------

// opts.preserveSource keeps an already-saved day's 'live'/'backfilled'
// marker (used by the channel backfill, which re-pulls days that were
// already saved); opts.skipRewards skips the QTR Rewards send.
async function snapshotSquareDay(db, shopSlug, dateStr, isBackfill, opts = {}) {
  const config = SHOP_INTEGRATIONS[shopSlug];
  if (!config) throw new Error(`No Square integration for ${shopSlug}`);
  if (!process.env[config.squareTokenEnvVar]) throw new Error(`${config.squareTokenEnvVar} is missing`);

  const { startUtc, endUtc } = melbourneDayRangeUtc(dateStr);
  const [orders, refunds] = await Promise.all([
    fetchSquareOrders(config.squareTokenEnvVar, config.squareLocationId, startUtc, endUtc),
    fetchSquareRefunds(config.squareTokenEnvVar, config.squareLocationId, startUtc.toISOString(), endUtc.toISOString()),
  ]);

  let netSalesCents = 0;
  let discountsCents = 0;
  let uberEatsNetSalesCents = 0;
  let uberEatsOrderCount = 0;
  let orderAheadNetSalesCents = 0;
  let orderAheadOrderCount = 0;
  const itemMap = {};
  const hourMap = {};
  const itemHourMap = {};
  const discountMap = {};
  const uberItemMap = {};
  const transactionRows = [];

  for (const order of orders) {
    const totalCents = order.total_money?.amount || 0;
    const discCents = order.total_discount_money?.amount || 0;
    netSalesCents += totalCents;
    discountsCents += discCents;
    // taggedUber is Square's own raw tag (source.name === "Uber Eats"),
    // stored as-is on the transaction row. isUberForTracking additionally
    // applies the cutoff date (see UBER_EATS_TRACKING_START_DATE) — only
    // that gated version feeds the uber_eats_* daily totals and the
    // best/worst-seller item breakdown, matching the deliberate decision
    // not to count Uber Eats figures from before a shop actually turned the
    // integration on.
    const taggedUber = isUberEatsOrder(order);
    const isUberForTracking = dateStr >= UBER_EATS_TRACKING_START_DATE && taggedUber;
    if (isUberForTracking) {
      uberEatsNetSalesCents += totalCents;
      uberEatsOrderCount += 1;
    }
    const channel = classifyChannel(order);
    if (channel === "order_ahead") {
      orderAheadNetSalesCents += totalCents;
      orderAheadOrderCount += 1;
    }

    const orderItems = (order.line_items || []).map((li) => ({
      name: (li.name || "").trim(),
      variation: li.variation_name || "",
      qty: Number(li.quantity) || 0,
      revenueCents: li.total_money?.amount || 0,
    }));
    transactionRows.push({
      orderId: order.id,
      createdAt: order.created_at,
      totalCents,
      discountCents: discCents,
      paymentType: classifyPaymentType(order),
      isUber: taggedUber,
      channel,
      orderAheadNumber: channel === "order_ahead" ? order.reference_id || null : null,
      itemsJson: JSON.stringify(orderItems),
    });

    const hour = melbourneHourOf(new Date(order.created_at));
    if (!hourMap[hour]) hourMap[hour] = { salesCents: 0, count: 0 };
    hourMap[hour].salesCents += totalCents;
    hourMap[hour].count += 1;

    for (const d of order.discounts || []) {
      const name = d.name || "(unnamed)";
      discountMap[name] = (discountMap[name] || 0) + (d.applied_money?.amount || 0);
    }
    for (const li of order.line_items || []) {
      const name = (li.name || "").trim();
      const variation = li.variation_name || "";
      const qty = Number(li.quantity) || 0;
      const revenueCents = li.total_money?.amount || 0;

      const key = `${name}|${variation}`;
      if (!itemMap[key]) itemMap[key] = { name, variation, qty: 0, revenueCents: 0 };
      itemMap[key].qty += qty;
      itemMap[key].revenueCents += revenueCents;

      const hourKey = `${hour}|${key}`;
      if (!itemHourMap[hourKey]) itemHourMap[hourKey] = { hour, name, variation, qty: 0, revenueCents: 0 };
      itemHourMap[hourKey].qty += qty;
      itemHourMap[hourKey].revenueCents += revenueCents;

      if (isUberForTracking) {
        if (!uberItemMap[key]) uberItemMap[key] = { name, variation, qty: 0, revenueCents: 0 };
        uberItemMap[key].qty += qty;
        uberItemMap[key].revenueCents += revenueCents;
      }
    }
  }
  const refundsCents = refunds.reduce((s, r) => s + (r.amount_money?.amount || 0), 0);
  // Gross = what it would have been without any discount (Net + Discounts) —
  // the cafe-owner-intuitive meaning, not Square's own line-item
  // gross_sales_money field (which, confirmed against a real order, already
  // has discounts netted out despite the name).
  const grossSalesCents = netSalesCents + discountsCents;

  const tx = db.transaction(() => {
    const existing = opts.preserveSource
      ? db.prepare("SELECT source FROM square_daily_totals WHERE shop_slug = ? AND date = ?").get(shopSlug, dateStr)
      : null;
    const source = existing ? existing.source : isBackfill ? "backfilled" : "live";
    db.prepare("DELETE FROM square_daily_totals WHERE shop_slug = ? AND date = ?").run(shopSlug, dateStr);
    db.prepare(
      `INSERT INTO square_daily_totals
         (shop_slug, date, gross_sales_cents, net_sales_cents, discounts_cents, refunds_cents, transaction_count, source,
          uber_eats_net_sales_cents, uber_eats_order_count, order_ahead_net_sales_cents, order_ahead_order_count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      shopSlug,
      dateStr,
      grossSalesCents,
      netSalesCents,
      discountsCents,
      refundsCents,
      orders.length,
      source,
      uberEatsNetSalesCents,
      uberEatsOrderCount,
      orderAheadNetSalesCents,
      orderAheadOrderCount
    );

    db.prepare("DELETE FROM square_item_sales WHERE shop_slug = ? AND date = ?").run(shopSlug, dateStr);
    const insertItem = db.prepare(
      "INSERT INTO square_item_sales (shop_slug, date, item_name, variation_name, quantity, net_revenue_cents) VALUES (?, ?, ?, ?, ?, ?)"
    );
    for (const it of Object.values(itemMap)) insertItem.run(shopSlug, dateStr, it.name, it.variation, it.qty, it.revenueCents);

    db.prepare("DELETE FROM square_item_hourly_sales WHERE shop_slug = ? AND date = ?").run(shopSlug, dateStr);
    const insertItemHour = db.prepare(
      "INSERT INTO square_item_hourly_sales (shop_slug, date, hour, item_name, variation_name, quantity, net_revenue_cents) VALUES (?, ?, ?, ?, ?, ?, ?)"
    );
    for (const it of Object.values(itemHourMap)) insertItemHour.run(shopSlug, dateStr, it.hour, it.name, it.variation, it.qty, it.revenueCents);

    db.prepare("DELETE FROM square_hourly_sales WHERE shop_slug = ? AND date = ?").run(shopSlug, dateStr);
    const insertHour = db.prepare(
      "INSERT INTO square_hourly_sales (shop_slug, date, hour, net_sales_cents, transaction_count) VALUES (?, ?, ?, ?, ?)"
    );
    for (const [hour, s] of Object.entries(hourMap)) insertHour.run(shopSlug, dateStr, Number(hour), s.salesCents, s.count);

    db.prepare("DELETE FROM square_discounts WHERE shop_slug = ? AND date = ?").run(shopSlug, dateStr);
    const insertDisc = db.prepare("INSERT INTO square_discounts (shop_slug, date, discount_name, amount_cents) VALUES (?, ?, ?, ?)");
    for (const [name, amt] of Object.entries(discountMap)) insertDisc.run(shopSlug, dateStr, name, amt);

    db.prepare("DELETE FROM square_uber_item_sales WHERE shop_slug = ? AND date = ?").run(shopSlug, dateStr);
    const insertUberItem = db.prepare(
      "INSERT INTO square_uber_item_sales (shop_slug, date, item_name, variation_name, quantity, net_revenue_cents) VALUES (?, ?, ?, ?, ?, ?)"
    );
    for (const it of Object.values(uberItemMap)) insertUberItem.run(shopSlug, dateStr, it.name, it.variation, it.qty, it.revenueCents);

    db.prepare("DELETE FROM square_transactions WHERE shop_slug = ? AND date = ?").run(shopSlug, dateStr);
    const insertTx = db.prepare(
      `INSERT INTO square_transactions
         (shop_slug, order_id, date, created_at, total_cents, discount_cents, payment_type, is_uber_eats, channel, order_ahead_number, items_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const t of transactionRows) {
      insertTx.run(shopSlug, t.orderId, dateStr, t.createdAt, t.totalCents, t.discountCents, t.paymentType, t.isUber ? 1 : 0, t.channel, t.orderAheadNumber, t.itemsJson);
    }
  });
  tx();

  // Loyalty: send this day's card payments to QTR Rewards. Never throws,
  // and does nothing unless QTR_REWARDS_URL/QTR_REWARDS_API_KEY are set.
  if (!opts.skipRewards) await sendSalesToRewards(shopSlug, dateStr, orders, isUberEatsOrder);
}

function getSalariedRatesByUserId(db) {
  const rows = db.prepare("SELECT tanda_user_id, daily_salary_cents FROM salaried_staff_rates").all();
  const map = {};
  for (const r of rows) map[r.tanda_user_id] = r.daily_salary_cents;
  return map;
}

async function snapshotTandaDay(db, shopSlug, dateStr, isBackfill) {
  const config = SHOP_INTEGRATIONS[shopSlug];
  if (!config) throw new Error(`No Tanda integration for ${shopSlug}`);
  if (!process.env.TANDA_ACCESS_TOKEN) throw new Error("TANDA_ACCESS_TOKEN is missing");

  const [deptIds, allShifts, users] = await Promise.all([
    fetchTandaDepartmentIds(config.tandaLocationId),
    fetchTandaShifts(dateStr),
    fetchTandaUsers(),
  ]);
  const userNames = {};
  users.forEach((u) => (userNames[u.id] = (u.name || "").trim() || `Employee #${u.id}`));
  const salariedRates = getSalariedRatesByUserId(db);
  const reassignments = getStaffReassignmentMap(db);

  const buckets = hourBucketsUtc(dateStr);
  let missingCostShifts = 0; // has a finish time, but Tanda still gave no cost
  let noClockOutCount = 0; // no finish time at all
  const hourlyMap = {};
  const shiftRows = [];
  const hoursByUser = {}; // for the salaried-override pass below

  for (const shift of allShifts) {
    if (!shiftBelongsToShop(shift.user_id, shift.department_id, shopSlug, deptIds, reassignments)) continue;
    const userName = userNames[shift.user_id] || `Employee #${shift.user_id}`;

    if (!shift.start) {
      // No start time at all — not a real worked shift (e.g. a blank
      // roster placeholder or leave-type record), and there's no start
      // time to report for it anyway, so it's not saved at all (same as
      // this app's original behaviour) rather than forced into a row that
      // needs a start_ts. Distinct from "no clock-out" below, which DOES
      // have a start and is worth naming.
      continue;
    }

    if (!shift.finish) {
      // Has a start but no clock-out — saved (not dropped) so it can be
      // named, not just counted. Can't compute hours/cost without a finish
      // time.
      noClockOutCount++;
      shiftRows.push({
        userId: shift.user_id,
        userName,
        start: shift.start,
        finish: null,
        hours: null,
        breakMinutes: Number(shift.break_length) || 0,
        costCents: null,
        costSource: "missing",
        status: shift.status || null,
        noClockOut: 1,
      });
      continue;
    }

    const hours = Math.max((shift.finish - shift.start) / 3600 - (Number(shift.break_length) || 0) / 60, 0);
    if (hours <= 0) continue;
    const hasCost = typeof shift.cost === "number";
    const costCents = hasCost ? Math.round(shift.cost * 100) : null;
    if (!hasCost) missingCostShifts++;

    hoursByUser[shift.user_id] = (hoursByUser[shift.user_id] || 0) + hours;

    shiftRows.push({
      userId: shift.user_id,
      userName,
      start: shift.start,
      finish: shift.finish,
      hours,
      breakMinutes: Number(shift.break_length) || 0,
      costCents,
      costSource: hasCost ? "tanda" : "missing",
      status: shift.status || null,
      noClockOut: 0,
    });

    if (hasCost) {
      // Worked intervals only — excludes break windows in the middle of the
      // shift, same approach as this codebase's existing summarizeTandaShifts
      // (shop-reports.js). Without this, a shift's break time still gets
      // counted as worked when distributed into hour buckets, so the hourly
      // sum comes out higher than the shift's own (break-adjusted) total.
      const startDate = new Date(shift.start * 1000);
      const finishDate = new Date(shift.finish * 1000);
      const shiftBreaks = (shift.breaks || []).filter((b) => b.start && b.finish).sort((a, b) => a.start - b.start);
      const intervals = [];
      let cursor = startDate;
      for (const br of shiftBreaks) {
        const bStart = new Date(br.start * 1000);
        const bFinish = new Date(br.finish * 1000);
        if (bStart > cursor) intervals.push([cursor, bStart < finishDate ? bStart : finishDate]);
        if (bFinish > cursor) cursor = bFinish;
      }
      if (cursor < finishDate) intervals.push([cursor, finishDate]);

      for (const [ws, wf] of intervals) {
        for (const b of buckets) {
          const overlapStart = ws > b.start ? ws : b.start;
          const overlapEnd = wf < b.end ? wf : b.end;
          const hrs = (overlapEnd - overlapStart) / 3600000;
          if (hrs > 0) {
            if (!hourlyMap[b.hour]) hourlyMap[b.hour] = { hours: 0, costCents: 0 };
            hourlyMap[b.hour].hours += hrs;
            hourlyMap[b.hour].costCents += costCents * (hrs / hours);
          }
        }
      }
    }
  }

  // Salaried override: replace this person's Tanda-costed shift(s) for the
  // day with their flat daily rate instead — applies once per person per
  // day, regardless of how many shifts they have that day. Hours are left
  // as Tanda reported them (still useful to know how long they were there);
  // only the $ cost is overridden.
  for (const s of shiftRows) {
    if (s.noClockOut) continue;
    const rate = salariedRates[s.userId];
    if (rate === undefined) continue;
    if (s.costSource === "salaried") continue; // already applied to this user's first shift today
    const alreadyApplied = shiftRows.some((other) => other !== s && other.userId === s.userId && other.costSource === "salaried");
    if (alreadyApplied) {
      s.costCents = 0; // the day's salary is carried on the first shift only, so totals aren't double-counted
      s.costSource = "salaried";
    } else {
      s.costCents = rate;
      s.costSource = "salaried";
    }
  }

  const totalHours = shiftRows.reduce((sum, s) => sum + (s.hours || 0), 0);
  const totalCostCents = shiftRows.reduce((sum, s) => sum + (s.costCents || 0), 0);
  const totalCostWithSuperCents = Math.round(totalCostCents * (1 + SUPER_GUARANTEE_RATE));

  const tx = db.transaction(() => {
    db.prepare("DELETE FROM tanda_shifts WHERE shop_slug = ? AND date = ?").run(shopSlug, dateStr);
    // OR IGNORE: Tanda can give two distinct shift records (different shift
    // ids) for the same person starting at the exact same timestamp — e.g.
    // an edited shift alongside the one it replaced (confirmed in the wild:
    // Highpoint, 25 Nov). Rather than let one real collision abort the
    // whole day's save, keep the first one seen and skip the rest.
    const insertShift = db.prepare(
      `INSERT OR IGNORE INTO tanda_shifts
         (shop_slug, date, tanda_user_id, user_name, start_ts, finish_ts, hours, break_minutes, cost_cents, cost_source, status, no_clock_out)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    // If two shifts collide on the same (user, start) key, a real completed
    // shift must win the OR IGNORE over a no-clock-out placeholder for the
    // same slot (confirmed in the wild: Highpoint, Selma Markmann, 25 Nov —
    // the placeholder was saved and the real shift silently dropped).
    const orderedShiftRows = [...shiftRows].sort((a, b) => a.noClockOut - b.noClockOut);
    for (const s of orderedShiftRows) {
      insertShift.run(shopSlug, dateStr, s.userId, s.userName, s.start, s.finish, s.hours, s.breakMinutes, s.costCents, s.costSource, s.status, s.noClockOut);
    }

    db.prepare("DELETE FROM tanda_daily_labour WHERE shop_slug = ? AND date = ?").run(shopSlug, dateStr);
    db.prepare(
      `INSERT INTO tanda_daily_labour
         (shop_slug, date, total_hours, total_cost_cents, total_cost_with_super_cents, missing_cost_shifts, source)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(shopSlug, dateStr, totalHours, totalCostCents, totalCostWithSuperCents, missingCostShifts, isBackfill ? "backfilled" : "live");

    db.prepare("DELETE FROM tanda_hourly_labour WHERE shop_slug = ? AND date = ?").run(shopSlug, dateStr);
    const insertHourly = db.prepare("INSERT INTO tanda_hourly_labour (shop_slug, date, hour, hours, cost_cents) VALUES (?, ?, ?, ?, ?)");
    for (const [hour, v] of Object.entries(hourlyMap)) insertHourly.run(shopSlug, dateStr, Number(hour), v.hours, Math.round(v.costCents));
  });
  tx();

  return { noClockOutCount, missingCostShifts };
}

// The derived daily report (net sales, labour %, COGS %, prime cost %) —
// what the AI search's "report" domain queries as a trend — computed
// entirely from the already-saved square_*/tanda_* tables rather than a
// live Square/Tanda call. Only meaningful once BOTH of a day's square_*
// and tanda_* rows exist, which is why this is always called from
// snapshotShopDay below, right after both succeed: that one call site
// covers the nightly job (yesterday), its 3-day Tanda re-check, and any
// manual backfill/rebuild, so a late Tanda approval or a Square refund
// picked up by any of those automatically refreshes this derived figure
// too, not just the raw tables it's built from.
function computeReportSnapshotFromStore(db, shopSlug, dateStr) {
  const daily = db.prepare("SELECT * FROM square_daily_totals WHERE shop_slug = ? AND date = ?").get(shopSlug, dateStr);
  if (!daily) return null;
  const tanda = db.prepare("SELECT * FROM tanda_daily_labour WHERE shop_slug = ? AND date = ?").get(shopSlug, dateStr);
  const itemRows = db
    .prepare("SELECT item_name, variation_name, quantity FROM square_item_sales WHERE shop_slug = ? AND date = ?")
    .all(shopSlug, dateStr);

  const cogsMap = COGS_BY_SHOP[shopSlug] || {};
  let cogsDollars = 0;
  for (const r of itemRows) {
    const unitCogsCents = cogsMap[cogsDisplayName({ name: r.item_name, variation_name: r.variation_name })];
    if (unitCogsCents !== undefined) cogsDollars += (unitCogsCents * r.quantity) / 100;
  }

  // Off-platform revenue/labour corrections — same tables buildDailyShopReport
  // applies live, applied here identically so a past day's figure matches
  // what the live report would have shown once everything's finalized.
  const salesAdj = db
    .prepare("SELECT SUM(amount_cents_delta) AS cents FROM sales_adjustments WHERE report_date = ? AND shop_slug = ?")
    .get(dateStr, shopSlug);
  const otherRevenueCents = (salesAdj && salesAdj.cents) || 0;
  const labourAdj = db
    .prepare("SELECT SUM(hours_delta) AS hours, SUM(cost_cents_delta) AS cost_cents FROM labour_adjustments WHERE report_date = ? AND shop_slug = ?")
    .get(dateStr, shopSlug);

  const netSalesCents = daily.net_sales_cents + otherRevenueCents;
  const netSales = netSalesCents / 100;

  const labourHours = (tanda ? tanda.total_hours : 0) + ((labourAdj && labourAdj.hours) || 0);
  // No shifts saved that day at all -> no labour cost figure (null, not $0),
  // matching how the live report treats a day Tanda has no cost for.
  let labourCostCents = tanda && tanda.total_hours > 0 ? tanda.total_cost_cents : null;
  if (labourCostCents !== null && labourAdj && labourAdj.cost_cents) labourCostCents += labourAdj.cost_cents;

  const cogsCents = Math.round(cogsDollars * 100);
  const cogsPct = netSales ? (cogsCents / 100 / netSales) * 100 : null;
  const labourPct = labourCostCents !== null && netSales ? (labourCostCents / 100 / netSales) * 100 : null;
  const primeCostPct = labourPct !== null && cogsPct !== null ? labourPct + cogsPct : null;

  const weekday = new Date(dateStr + "T00:00:00").getDay();
  const target = db.prepare("SELECT target_cents FROM shop_sales_targets WHERE shop_slug = ? AND weekday = ?").get(shopSlug, weekday);

  return {
    shopSlug,
    dateStr,
    netSalesCents,
    squareNetSalesCents: daily.net_sales_cents, // for the discrepancy check below — before off-platform adjustments
    transactionCount: daily.transaction_count,
    avgSpendCents: daily.transaction_count ? Math.round(netSalesCents / daily.transaction_count) : 0,
    discountsCents: daily.discounts_cents,
    targetCents: target ? target.target_cents : null,
    labourHours,
    labourCostCents,
    labourPct,
    cogsCents,
    cogsPct,
    primeCostPct,
  };
}

function saveReportSnapshot(db, shopSlug, dateStr) {
  const snap = computeReportSnapshotFromStore(db, shopSlug, dateStr);
  if (!snap) return null;
  db.prepare(
    `INSERT INTO daily_shop_snapshots
       (shop_slug, report_date, net_sales_cents, transaction_count, avg_spend_cents, discounts_cents,
        target_cents, labour_hours, labour_cost_cents, labour_pct, cogs_cents, cogs_pct, prime_cost_pct)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(shop_slug, report_date) DO UPDATE SET
       net_sales_cents=excluded.net_sales_cents, transaction_count=excluded.transaction_count,
       avg_spend_cents=excluded.avg_spend_cents, discounts_cents=excluded.discounts_cents,
       target_cents=excluded.target_cents, labour_hours=excluded.labour_hours,
       labour_cost_cents=excluded.labour_cost_cents, labour_pct=excluded.labour_pct,
       cogs_cents=excluded.cogs_cents, cogs_pct=excluded.cogs_pct, prime_cost_pct=excluded.prime_cost_pct,
       saved_at=CURRENT_TIMESTAMP`
  ).run(
    shopSlug,
    dateStr,
    snap.netSalesCents,
    snap.transactionCount,
    snap.avgSpendCents,
    snap.discountsCents,
    snap.targetCents,
    snap.labourHours,
    snap.labourCostCents,
    snap.labourPct,
    snap.cogsCents,
    snap.cogsPct,
    snap.primeCostPct
  );
  return snap;
}

// Rebuilds daily_shop_snapshots for every date in range, across every
// reporting shop, straight from the permanent store — always overwrites
// (unlike the old live-fetch backfill this replaces, which skipped a date
// if it already had a snapshot), since the point is to correct whatever
// was already saved, not just fill gaps.
function rebuildReportSnapshots(db, startDate, endDate, shopSlugs = REPORTING_SHOP_SLUGS) {
  let saved = 0;
  let noData = 0;
  const errors = [];
  let d = startDate;
  while (d <= endDate) {
    for (const slug of shopSlugs) {
      try {
        const snap = saveReportSnapshot(db, slug, d);
        if (snap) saved++;
        else noData++;
      } catch (err) {
        errors.push(`${slug} ${d}: ${err.message}`);
      }
    }
    d = addDaysISO(d, 1);
  }
  return { saved, noData, errors };
}

// Flags any saved report whose net sales (before off-platform adjustments)
// differ from square_daily_totals by more than $5 — should only ever be
// nonzero for a snapshot saved the OLD way (live, before the shop's trading
// day was over), since a store-computed snapshot is derived FROM
// square_daily_totals and can't disagree with it.
function findReportDiscrepancies(db, startDate, endDate, thresholdCents = 500, shopSlugs = REPORTING_SHOP_SLUGS) {
  const placeholders = shopSlugs.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT s.shop_slug, s.report_date, s.net_sales_cents AS snapshot_cents, t.net_sales_cents AS square_cents
       FROM daily_shop_snapshots s
       JOIN square_daily_totals t ON t.shop_slug = s.shop_slug AND t.date = s.report_date
       WHERE s.shop_slug IN (${placeholders}) AND s.report_date >= ? AND s.report_date <= ?`
    )
    .all(...shopSlugs, startDate, endDate);

  const flagged = [];
  for (const r of rows) {
    const salesAdj = db
      .prepare("SELECT SUM(amount_cents_delta) AS cents FROM sales_adjustments WHERE report_date = ? AND shop_slug = ?")
      .get(r.report_date, r.shop_slug);
    const expectedSquareOnly = r.snapshot_cents - ((salesAdj && salesAdj.cents) || 0);
    const diffCents = expectedSquareOnly - r.square_cents;
    if (Math.abs(diffCents) > thresholdCents) {
      flagged.push({ shopSlug: r.shop_slug, date: r.report_date, snapshotCents: r.snapshot_cents, squareCents: r.square_cents, diffCents });
    }
  }
  return flagged;
}

async function snapshotShopDay(db, shopSlug, dateStr, { isBackfill = false } = {}) {
  let squareStatus = "ok";
  let tandaStatus = "ok";
  const errors = [];

  try {
    await snapshotSquareDay(db, shopSlug, dateStr, isBackfill);
  } catch (err) {
    squareStatus = "failed";
    errors.push(`Square: ${err.message}`);
  }

  try {
    await snapshotTandaDay(db, shopSlug, dateStr, isBackfill);
  } catch (err) {
    tandaStatus = "failed";
    errors.push(`Tanda: ${err.message}`);
  }

  if (squareStatus === "ok" && tandaStatus === "ok") {
    try {
      saveReportSnapshot(db, shopSlug, dateStr);
    } catch (err) {
      errors.push(`Report snapshot: ${err.message}`);
    }
  }

  const existing = db.prepare("SELECT retry_count FROM nightly_snapshot_log WHERE shop_slug = ? AND date = ?").get(shopSlug, dateStr);
  db.prepare(
    `INSERT INTO nightly_snapshot_log (shop_slug, date, square_status, tanda_status, error_message, retry_count, is_backfilled, attempted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT(shop_slug, date) DO UPDATE SET
       square_status = excluded.square_status,
       tanda_status = excluded.tanda_status,
       error_message = excluded.error_message,
       retry_count = nightly_snapshot_log.retry_count + 1,
       is_backfilled = excluded.is_backfilled,
       attempted_at = CURRENT_TIMESTAMP`
  ).run(shopSlug, dateStr, squareStatus, tandaStatus, errors.join("; ") || null, existing ? existing.retry_count : 0, isBackfill ? 1 : 0);

  return { squareStatus, tandaStatus, errors };
}

// ---------- Nightly scheduler (1am Melbourne time, yesterday's data) ----------

let nightlyRunInProgress = false;
let lastRecheckDate = null; // guards the 3-day re-check to once per night

const SNAPSHOT_HOUR = 3; // 3am Melbourne time — everything saved from yesterday

// Called from a setInterval in server.js, same pattern as this app's other
// *IfDue jobs — only actually runs work during the 3am Melbourne hour, and
// only for shops/dates not already fully saved, so calling it often is safe.
async function runNightlySnapshotIfDue(db, sendEmail, alertEmailTo) {
  const melbourneHour = Number(
    new Intl.DateTimeFormat("en-AU", { timeZone: "Australia/Melbourne", hourCycle: "h23", hour: "2-digit" }).format(new Date())
  );
  if (melbourneHour !== SNAPSHOT_HOUR) return;
  if (nightlyRunInProgress) return;

  const todayStr = todayMelbourneStr();
  const yesterday = addDaysISO(todayStr, -1);
  const allDone = REPORTING_SHOP_SLUGS.every((slug) => {
    const row = db.prepare("SELECT square_status, tanda_status FROM nightly_snapshot_log WHERE shop_slug = ? AND date = ?").get(slug, yesterday);
    return row && row.square_status === "ok" && row.tanda_status === "ok";
  });

  nightlyRunInProgress = true;
  try {
    if (!allDone) {
      for (const slug of REPORTING_SHOP_SLUGS) {
        const row = db
          .prepare("SELECT square_status, tanda_status, retry_count FROM nightly_snapshot_log WHERE shop_slug = ? AND date = ?")
          .get(slug, yesterday);
        if (row && row.square_status === "ok" && row.tanda_status === "ok") continue;
        if (row && row.retry_count >= 5) continue; // stop retrying tonight — already alerted below on attempt 3

        const result = await snapshotShopDay(db, slug, yesterday, { isBackfill: false });
        if (result.squareStatus === "failed" || result.tandaStatus === "failed") {
          const updated = db
            .prepare("SELECT retry_count, alert_sent FROM nightly_snapshot_log WHERE shop_slug = ? AND date = ?")
            .get(slug, yesterday);
          if (updated && updated.retry_count >= 2 && !updated.alert_sent && sendEmail) {
            try {
              await sendEmail({
                to: alertEmailTo,
                subject: `Nightly snapshot failed — ${slug} — ${yesterday}`,
                text: `The nightly Square/Tanda snapshot for ${slug} on ${yesterday} has failed ${updated.retry_count} time(s).\n\n${result.errors.join("\n")}\n\nCheck /kitchen/admin/data-health.`,
              });
              db.prepare("UPDATE nightly_snapshot_log SET alert_sent = 1 WHERE shop_slug = ? AND date = ?").run(slug, yesterday);
            } catch (err) {
              console.error("Failed to send snapshot failure alert:", err.message);
            }
          }
        }
      }
    }

    // Tanda timesheets can be approved or edited a day or two after the
    // fact — re-pulling just yesterday once, the night after, isn't enough
    // to catch that. Re-check the last 3 days every night (once per night,
    // guarded by lastRecheckDate) and alert if a re-pull actually changes
    // the saved hours/cost for a day thought to be final.
    if (lastRecheckDate !== todayStr) {
      for (let i = 1; i <= 3; i++) {
        const dateStr = addDaysISO(todayStr, -i);
        for (const slug of REPORTING_SHOP_SLUGS) {
          const before = db.prepare("SELECT total_hours, total_cost_cents FROM tanda_daily_labour WHERE shop_slug = ? AND date = ?").get(slug, dateStr);
          let result;
          try {
            result = await snapshotShopDay(db, slug, dateStr, { isBackfill: false });
          } catch (err) {
            console.error(`Nightly 3-day re-check failed for ${slug} ${dateStr}:`, err.message);
            continue;
          }
          if (result.tandaStatus === "failed") {
            console.error(`Nightly 3-day re-check failed for ${slug} ${dateStr}: ${result.errors.join("; ")}`);
            continue;
          }
          const after = db.prepare("SELECT total_hours, total_cost_cents FROM tanda_daily_labour WHERE shop_slug = ? AND date = ?").get(slug, dateStr);
          if (before && after && (Math.abs(before.total_hours - after.total_hours) > 0.01 || before.total_cost_cents !== after.total_cost_cents)) {
            console.log(`Labour re-check changed ${slug} ${dateStr}: ${before.total_hours.toFixed(2)}hrs/$${(before.total_cost_cents / 100).toFixed(2)} -> ${after.total_hours.toFixed(2)}hrs/$${(after.total_cost_cents / 100).toFixed(2)}`);
            if (sendEmail) {
              try {
                await sendEmail({
                  to: alertEmailTo,
                  subject: `Labour data changed on re-check — ${slug} — ${dateStr}`,
                  text: `Tanda's data for ${dateStr} (${slug}) changed since it was first saved — likely a late approval or edit.\n\nBefore: ${before.total_hours.toFixed(2)} hrs, $${(before.total_cost_cents / 100).toFixed(2)}\nAfter: ${after.total_hours.toFixed(2)} hrs, $${(after.total_cost_cents / 100).toFixed(2)}`,
                });
              } catch (err) {
                console.error("Failed to send re-check change alert:", err.message);
              }
            }
          }
        }
      }
      lastRecheckDate = todayStr;
    }
  } finally {
    nightlyRunInProgress = false;
  }
}

// ---------- Backfill (one-off, 30 days by default, one day at a time) ----------

let backfillInProgress = false;
let backfillProgress = null;

function runBackfill(db, days = 30) {
  if (backfillInProgress) return { started: false, alreadyRunning: true };
  backfillInProgress = true;
  const todayStr = todayMelbourneStr();
  backfillProgress = { total: days * REPORTING_SHOP_SLUGS.length, done: 0, startedAt: new Date().toISOString(), finishedAt: null, errors: [] };

  // Runs after this function returns — the triggering HTTP request doesn't
  // wait for it, since 30 days x 3 shops of Square+Tanda calls would exceed
  // any reasonable request timeout. Progress is polled via getBackfillStatus.
  (async () => {
    try {
      for (let i = 1; i <= days; i++) {
        const dateStr = addDaysISO(todayStr, -i);
        for (const slug of REPORTING_SHOP_SLUGS) {
          try {
            await snapshotShopDay(db, slug, dateStr, { isBackfill: true });
          } catch (err) {
            backfillProgress.errors.push(`${slug} ${dateStr}: ${err.message}`);
          }
          backfillProgress.done++;
        }
      }
    } finally {
      backfillInProgress = false;
      backfillProgress.finishedAt = new Date().toISOString();
    }
  })();

  return { started: true };
}

function getBackfillStatus() {
  return { inProgress: backfillInProgress, progress: backfillProgress };
}

// ---------- One-off channel backfill (Order Ahead / Uber / in-store) ----------

// square_transactions.channel and square_daily_totals.order_ahead_* were
// added after months of days were already saved. This re-pulls the last
// CHANNEL_BACKFILL_DAYS days of Square orders only (no Tanda, no QTR
// Rewards send) for every reporting shop and rewrites those days' square_*
// rows, so every saved transaction gets a channel and every daily total
// gets its Order Ahead figures. It also picks up paid Order Ahead orders
// still OPEN in Square, which the old COMPLETED-only fetch missed, and
// re-saves that day's report snapshot so net sales stay consistent.
//
// Runs once automatically shortly after startup (app_settings flag
// 'channel_backfill_done_v2'); a failed day is logged and retried on the
// next startup instead of marking the whole thing done.
const CHANNEL_BACKFILL_DAYS = 90;
// v2: re-run once after paid-but-OPEN orders of every channel (not just
// Order Ahead) started counting as sales — see fetchSquareOrders.
const CHANNEL_BACKFILL_FLAG = "channel_backfill_done_v2";
let channelBackfillInProgress = false;
let channelBackfillProgress = null;

async function runChannelBackfill(db, { days = CHANNEL_BACKFILL_DAYS, force = false, shopSlugs = REPORTING_SHOP_SLUGS } = {}) {
  if (channelBackfillInProgress) return { started: false, alreadyRunning: true };
  if (!force && db.prepare("SELECT value FROM app_settings WHERE key = ?").get(CHANNEL_BACKFILL_FLAG)) {
    return { started: false, alreadyDone: true };
  }
  channelBackfillInProgress = true;
  const todayStr = todayMelbourneStr();
  channelBackfillProgress = { total: days * shopSlugs.length, done: 0, startedAt: new Date().toISOString(), finishedAt: null, errors: [] };
  try {
    for (const slug of shopSlugs) {
      const config = SHOP_INTEGRATIONS[slug];
      if (!config || !process.env[config.squareTokenEnvVar]) {
        channelBackfillProgress.errors.push(`${slug}: Square token missing`);
        channelBackfillProgress.done += days;
        continue;
      }
      for (let i = 1; i <= days; i++) {
        const dateStr = addDaysISO(todayStr, -i);
        try {
          await snapshotSquareDay(db, slug, dateStr, true, { preserveSource: true, skipRewards: true });
          try {
            saveReportSnapshot(db, slug, dateStr);
          } catch (err) {
            // No Tanda data saved for that day — nothing to rebuild.
          }
        } catch (err) {
          channelBackfillProgress.errors.push(`${slug} ${dateStr}: ${err.message}`);
        }
        channelBackfillProgress.done++;
      }
    }
    if (channelBackfillProgress.errors.length === 0) {
      db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)").run(CHANNEL_BACKFILL_FLAG, new Date().toISOString());
    } else {
      console.error(`Channel backfill finished with ${channelBackfillProgress.errors.length} error(s):`, channelBackfillProgress.errors.slice(0, 10).join("; "));
    }
  } finally {
    channelBackfillInProgress = false;
    channelBackfillProgress.finishedAt = new Date().toISOString();
  }
  return { started: true, progress: channelBackfillProgress };
}

function getChannelBackfillStatus() {
  return { inProgress: channelBackfillInProgress, progress: channelBackfillProgress };
}

// ---------- Reads (the "instant" reporting path) ----------

function readSquareDailyTotals(db, shopSlugs, start, end) {
  const placeholders = shopSlugs.map(() => "?").join(",");
  return db
    .prepare(`SELECT * FROM square_daily_totals WHERE shop_slug IN (${placeholders}) AND date >= ? AND date <= ? ORDER BY date`)
    .all(...shopSlugs, start, end);
}

function readSquareItemSales(db, shopSlugs, start, end) {
  const placeholders = shopSlugs.map(() => "?").join(",");
  return db
    .prepare(`SELECT * FROM square_item_sales WHERE shop_slug IN (${placeholders}) AND date >= ? AND date <= ?`)
    .all(...shopSlugs, start, end);
}

function readSquareHourlySales(db, shopSlugs, start, end) {
  const placeholders = shopSlugs.map(() => "?").join(",");
  return db
    .prepare(`SELECT * FROM square_hourly_sales WHERE shop_slug IN (${placeholders}) AND date >= ? AND date <= ?`)
    .all(...shopSlugs, start, end);
}

function readSquareItemHourlySales(db, shopSlugs, start, end) {
  const placeholders = shopSlugs.map(() => "?").join(",");
  return db
    .prepare(`SELECT * FROM square_item_hourly_sales WHERE shop_slug IN (${placeholders}) AND date >= ? AND date <= ?`)
    .all(...shopSlugs, start, end);
}

function readSquareDiscounts(db, shopSlugs, start, end) {
  const placeholders = shopSlugs.map(() => "?").join(",");
  return db
    .prepare(`SELECT * FROM square_discounts WHERE shop_slug IN (${placeholders}) AND date >= ? AND date <= ?`)
    .all(...shopSlugs, start, end);
}

function readSquareUberItemSales(db, shopSlugs, start, end) {
  const placeholders = shopSlugs.map(() => "?").join(",");
  return db
    .prepare(`SELECT * FROM square_uber_item_sales WHERE shop_slug IN (${placeholders}) AND date >= ? AND date <= ?`)
    .all(...shopSlugs, start, end);
}

// channel (optional) is a CHANNELS value from shop-reports.js. Rows saved
// before the channel column existed have channel NULL until the channel
// backfill re-saves them — an Uber one is still recognisable from
// is_uber_eats, so that's filled in here; anything else stays null.
function readSquareTransactions(db, shopSlugs, start, end, channel = null) {
  const placeholders = shopSlugs.map(() => "?").join(",");
  const rows = db
    .prepare(`SELECT * FROM square_transactions WHERE shop_slug IN (${placeholders}) AND date >= ? AND date <= ? ORDER BY created_at`)
    .all(...shopSlugs, start, end)
    .map((r) => ({ ...r, channel: r.channel || (r.is_uber_eats ? "uber" : null) }));
  return channel ? rows.filter((r) => r.channel === channel) : rows;
}

function readTandaShiftsSaved(db, shopSlugs, start, end) {
  const placeholders = shopSlugs.map(() => "?").join(",");
  return db
    .prepare(`SELECT * FROM tanda_shifts WHERE shop_slug IN (${placeholders}) AND date >= ? AND date <= ? ORDER BY date, start_ts`)
    .all(...shopSlugs, start, end);
}

function readTandaDailyLabour(db, shopSlugs, start, end) {
  const placeholders = shopSlugs.map(() => "?").join(",");
  return db
    .prepare(`SELECT * FROM tanda_daily_labour WHERE shop_slug IN (${placeholders}) AND date >= ? AND date <= ? ORDER BY date`)
    .all(...shopSlugs, start, end);
}

function readTandaHourlyLabour(db, shopSlugs, start, end) {
  const placeholders = shopSlugs.map(() => "?").join(",");
  return db
    .prepare(`SELECT * FROM tanda_hourly_labour WHERE shop_slug IN (${placeholders}) AND date >= ? AND date <= ?`)
    .all(...shopSlugs, start, end);
}

// A date range is "fully historical" (safe to read only from saved tables)
// when it doesn't include today — today must still go live, since the
// nightly job only ever saves YESTERDAY and earlier.
function isFullyHistorical(start, end) {
  return end < todayMelbourneStr();
}

// ---------- Monitoring ----------

function getDataHealth(db, daysBack = 30) {
  const todayStr = todayMelbourneStr();
  return REPORTING_SHOP_SLUGS.map((slug) => {
    const lastSquare = db.prepare("SELECT MAX(date) AS d FROM square_daily_totals WHERE shop_slug = ?").get(slug).d;
    const lastTanda = db.prepare("SELECT MAX(date) AS d FROM tanda_daily_labour WHERE shop_slug = ?").get(slug).d;
    const missingDays = [];
    for (let i = 1; i <= daysBack; i++) {
      const dateStr = addDaysISO(todayStr, -i);
      const row = db.prepare("SELECT square_status, tanda_status FROM nightly_snapshot_log WHERE shop_slug = ? AND date = ?").get(slug, dateStr);
      if (!row || row.square_status !== "ok" || row.tanda_status !== "ok") missingDays.push(dateStr);
    }
    const recentFailures = db
      .prepare(
        `SELECT * FROM nightly_snapshot_log WHERE shop_slug = ? AND (square_status = 'failed' OR tanda_status = 'failed') AND date >= ?
         ORDER BY date DESC LIMIT 30`
      )
      .all(slug, addDaysISO(todayStr, -daysBack));
    return {
      shopSlug: slug,
      displayName: SHOP_INTEGRATIONS[slug].displayName,
      lastSquareDate: lastSquare,
      lastTandaDate: lastTanda,
      missingDays,
      recentFailures,
    };
  });
}

// ---------- Salaried staff rate management ----------

function listSalariedRates(db) {
  return db.prepare("SELECT * FROM salaried_staff_rates ORDER BY user_name").all();
}

function setSalariedRate(db, tandaUserId, userName, dailySalaryCents) {
  db.prepare(
    `INSERT INTO salaried_staff_rates (tanda_user_id, user_name, daily_salary_cents) VALUES (?, ?, ?)
     ON CONFLICT(tanda_user_id) DO UPDATE SET user_name = excluded.user_name, daily_salary_cents = excluded.daily_salary_cents`
  ).run(tandaUserId, userName, dailySalaryCents);
}

function removeSalariedRate(db, tandaUserId) {
  db.prepare("DELETE FROM salaried_staff_rates WHERE tanda_user_id = ?").run(tandaUserId);
}

// ---------- Staff shop reassignment management ----------
// Matched by Tanda user ID, never by name (see staff_shop_reassignments in
// db.js) — reassigned_shop_slug is the REPORTING slug.

function getStaffReassignments(db) {
  return db.prepare("SELECT * FROM staff_shop_reassignments ORDER BY user_name").all();
}

function setStaffReassignment(db, tandaUserId, userName, reassignedShopSlug) {
  db.prepare(
    `INSERT INTO staff_shop_reassignments (tanda_user_id, user_name, reassigned_shop_slug) VALUES (?, ?, ?)
     ON CONFLICT(tanda_user_id) DO UPDATE SET user_name = excluded.user_name, reassigned_shop_slug = excluded.reassigned_shop_slug`
  ).run(tandaUserId, userName, reassignedShopSlug);
}

function removeStaffReassignment(db, tandaUserId) {
  db.prepare("DELETE FROM staff_shop_reassignments WHERE tanda_user_id = ?").run(tandaUserId);
}

// ---------- Square Loyalty (admin-only — Essendon only for now) ----------

async function refreshLoyaltyMembers(db, shopSlug) {
  const config = LOYALTY_SHOPS[shopSlug];
  if (!config) throw new Error(`No loyalty program configured for ${shopSlug}`);
  const accounts = await fetchLoyaltyAccounts(config.squareTokenEnvVar);
  const customerIds = [...new Set(accounts.map((a) => a.customer_id).filter(Boolean))];
  const customers = await fetchCustomersBulk(config.squareTokenEnvVar, customerIds);

  const upsert = db.prepare(
    `INSERT INTO loyalty_members (shop_slug, loyalty_account_id, customer_id, name, phone, points_balance, lifetime_points, enrolled_at, saved_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT(shop_slug, loyalty_account_id) DO UPDATE SET
       customer_id = excluded.customer_id, name = excluded.name, phone = excluded.phone,
       points_balance = excluded.points_balance, lifetime_points = excluded.lifetime_points,
       enrolled_at = excluded.enrolled_at, saved_at = CURRENT_TIMESTAMP`
  );
  const tx = db.transaction(() => {
    for (const a of accounts) {
      const customer = customers[a.customer_id];
      const name = customerDisplayName(customer);
      const phone = customer?.phone_number || a.mapping?.phone_number || null;
      upsert.run(shopSlug, a.id, a.customer_id || null, name, phone, a.balance || 0, a.lifetime_points || 0, a.enrolled_at || null);
    }
  });
  tx();
  return { count: accounts.length };
}

// Points/rewards for one day, from Loyalty events. CREATE_REWARD is when
// points are spent turning into a reward (points_redeemed); REDEEM_REWARD
// is when that reward is actually applied to an order (rewards_redeemed_
// count) — the two can differ if a reward is created but never used.
async function snapshotLoyaltyDay(db, shopSlug, dateStr) {
  const config = LOYALTY_SHOPS[shopSlug];
  if (!config) throw new Error(`No loyalty program configured for ${shopSlug}`);
  const { startUtc, endUtc } = melbourneDayRangeUtc(dateStr);
  const events = await fetchLoyaltyEvents(config.squareTokenEnvVar, startUtc.toISOString(), endUtc.toISOString());

  let pointsEarned = 0;
  let pointsRedeemed = 0;
  let rewardsRedeemedCount = 0;
  const visitedAccountIds = new Set();
  for (const e of events) {
    if (e.type === "ACCUMULATE_POINTS") {
      pointsEarned += e.accumulate_points?.points || 0;
      if (e.loyalty_account_id) visitedAccountIds.add(e.loyalty_account_id);
    } else if (e.type === "ACCUMULATE_PROMOTION_POINTS") {
      pointsEarned += e.accumulate_promotion_points?.points || 0;
    } else if (e.type === "CREATE_REWARD") {
      pointsRedeemed += Math.abs(e.create_reward?.points || 0);
    } else if (e.type === "REDEEM_REWARD") {
      rewardsRedeemedCount += 1;
    }
  }

  const newMembers = db
    .prepare("SELECT COUNT(*) AS c FROM loyalty_members WHERE shop_slug = ? AND substr(enrolled_at, 1, 10) = ?")
    .get(shopSlug, dateStr).c;

  if (visitedAccountIds.size > 0) {
    const bump = db.prepare("UPDATE loyalty_members SET last_visit_at = ? WHERE shop_slug = ? AND loyalty_account_id = ?");
    const tx = db.transaction(() => {
      for (const id of visitedAccountIds) bump.run(dateStr, shopSlug, id);
    });
    tx();
  }

  db.prepare(
    `INSERT INTO loyalty_daily_activity (shop_slug, date, points_earned, points_redeemed, rewards_redeemed_count, new_members)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(shop_slug, date) DO UPDATE SET
       points_earned = excluded.points_earned, points_redeemed = excluded.points_redeemed,
       rewards_redeemed_count = excluded.rewards_redeemed_count, new_members = excluded.new_members, saved_at = CURRENT_TIMESTAMP`
  ).run(shopSlug, dateStr, pointsEarned, pointsRedeemed, rewardsRedeemedCount, newMembers);

  return { pointsEarned, pointsRedeemed, rewardsRedeemedCount, newMembers };
}

let loyaltyRunInProgress = false;

// Same 3am window as the main snapshot job — only actually does anything
// once per day (checked via loyalty_daily_activity), so polling often is safe.
async function runLoyaltyNightlyIfDue(db) {
  const melbourneHour = Number(
    new Intl.DateTimeFormat("en-AU", { timeZone: "Australia/Melbourne", hourCycle: "h23", hour: "2-digit" }).format(new Date())
  );
  if (melbourneHour !== SNAPSHOT_HOUR) return;
  if (loyaltyRunInProgress) return;
  const shops = Object.keys(LOYALTY_SHOPS);
  if (shops.length === 0) return;

  const todayStr = todayMelbourneStr();
  const yesterday = addDaysISO(todayStr, -1);
  const allDone = shops.every((slug) => db.prepare("SELECT 1 FROM loyalty_daily_activity WHERE shop_slug = ? AND date = ?").get(slug, yesterday));
  if (allDone) return;

  loyaltyRunInProgress = true;
  try {
    for (const slug of shops) {
      try {
        await refreshLoyaltyMembers(db, slug);
        await snapshotLoyaltyDay(db, slug, yesterday);
      } catch (err) {
        console.error(`Loyalty nightly failed for ${slug}:`, err.message);
      }
    }
  } finally {
    loyaltyRunInProgress = false;
  }
}

function getLoyaltyMemberCount(db, shopSlug) {
  return db.prepare("SELECT COUNT(*) AS c FROM loyalty_members WHERE shop_slug = ?").get(shopSlug).c;
}

// Never selects phone — callers of this function physically cannot leak it.
function getTopLoyaltyRegulars(db, shopSlug, limit = 10) {
  return db
    .prepare(
      "SELECT name, points_balance, lifetime_points, last_visit_at FROM loyalty_members WHERE shop_slug = ? ORDER BY lifetime_points DESC LIMIT ?"
    )
    .all(shopSlug, limit);
}

function getLoyaltyActivity(db, shopSlug, start, end) {
  return db.prepare("SELECT * FROM loyalty_daily_activity WHERE shop_slug = ? AND date >= ? AND date <= ? ORDER BY date").all(shopSlug, start, end);
}

function listLoyaltyMembers(db, shopSlug) {
  return db
    .prepare("SELECT name, points_balance, lifetime_points, enrolled_at, last_visit_at FROM loyalty_members WHERE shop_slug = ? ORDER BY lifetime_points DESC")
    .all(shopSlug);
}

// ---------- Staff pay rates (admin-only) ----------

async function refreshPayRates(db) {
  const users = await fetchTandaUsersWithWages();
  const upsert = db.prepare(
    `INSERT INTO tanda_pay_rates (tanda_user_id, user_name, hourly_rate_cents, award_template_id, active, saved_at)
     VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT(tanda_user_id) DO UPDATE SET
       user_name = excluded.user_name, hourly_rate_cents = excluded.hourly_rate_cents,
       award_template_id = excluded.award_template_id, active = excluded.active, saved_at = CURRENT_TIMESTAMP`
  );
  const tx = db.transaction(() => {
    for (const u of users) {
      const name = (u.name || "").trim() || `Employee #${u.id}`;
      const rateCents = typeof u.hourly_rate === "number" ? Math.round(u.hourly_rate * 100) : null;
      upsert.run(u.id, name, rateCents, u.award_template_id ?? null, u.active ? 1 : 0);
    }
  });
  tx();
  return { count: users.length };
}

let payRateRefreshInProgress = false;
const PAY_RATE_REFRESH_HOUR = 4; // 4am Melbourne — after the 3am snapshot job's window

// Called from the same kind of setInterval poll as the nightly snapshot
// job — only actually refreshes once a week (or if never run yet), so
// polling it often is safe.
async function runPayRateRefreshIfDue(db) {
  const melbourneHour = Number(
    new Intl.DateTimeFormat("en-AU", { timeZone: "Australia/Melbourne", hourCycle: "h23", hour: "2-digit" }).format(new Date())
  );
  if (melbourneHour !== PAY_RATE_REFRESH_HOUR) return;
  if (payRateRefreshInProgress) return;

  const row = db.prepare("SELECT MIN(saved_at) AS d FROM tanda_pay_rates").get();
  const staleOrEmpty = !row.d || Date.now() - new Date(row.d.replace(" ", "T") + "Z").getTime() > 7 * 24 * 60 * 60 * 1000;
  if (!staleOrEmpty) return;

  payRateRefreshInProgress = true;
  try {
    const result = await refreshPayRates(db);
    console.log(`Pay rates refreshed: ${result.count} staff`);
  } catch (err) {
    console.error("Pay rate refresh failed:", err.message);
  } finally {
    payRateRefreshInProgress = false;
  }
}

function listPayRates(db) {
  return db.prepare("SELECT * FROM tanda_pay_rates ORDER BY active DESC, user_name").all();
}

// Loose, case-insensitive substring match on first name (e.g. "Dariia"
// matches "Dariia Rubaniak") — same matching style as the rest of this
// app's name lookups (staff reassignments, salaried rates).
function findPayRateByName(db, nameQuery) {
  const needle = `%${(nameQuery || "").trim()}%`;
  return db.prepare("SELECT * FROM tanda_pay_rates WHERE user_name LIKE ? COLLATE NOCASE ORDER BY active DESC").all(needle);
}

module.exports = {
  SUPER_GUARANTEE_RATE,
  REPORTING_SHOP_SLUGS,
  addDaysISO,
  snapshotShopDay,
  saveReportSnapshot,
  rebuildReportSnapshots,
  findReportDiscrepancies,
  runNightlySnapshotIfDue,
  runBackfill,
  getBackfillStatus,
  runChannelBackfill,
  getChannelBackfillStatus,
  readSquareDailyTotals,
  readSquareItemSales,
  readSquareHourlySales,
  readSquareItemHourlySales,
  readSquareDiscounts,
  readSquareUberItemSales,
  readSquareTransactions,
  readTandaShiftsSaved,
  readTandaDailyLabour,
  readTandaHourlyLabour,
  isFullyHistorical,
  getDataHealth,
  listSalariedRates,
  setSalariedRate,
  removeSalariedRate,
  getStaffReassignments,
  setStaffReassignment,
  removeStaffReassignment,
  refreshPayRates,
  runPayRateRefreshIfDue,
  listPayRates,
  findPayRateByName,
  refreshLoyaltyMembers,
  snapshotLoyaltyDay,
  runLoyaltyNightlyIfDue,
  getLoyaltyMemberCount,
  getTopLoyaltyRegulars,
  getLoyaltyActivity,
  listLoyaltyMembers,
};
