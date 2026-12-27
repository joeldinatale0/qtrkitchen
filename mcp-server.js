// Read-only MCP (Model Context Protocol) server for the QTR Kitchen Hub,
// mounted at /mcp on the main Express app so Joel can connect it to Claude
// as a custom connector. Stateless Streamable HTTP transport (no session
// tracking needed — every tool call here is a one-shot read), protected by
// a single long bearer token kept in the MCP_ACCESS_TOKEN env var.
//
// Every tool in this file is READ-ONLY. There is no create/update/delete
// tool anywhere, and the one arbitrary-SQL tool (query_database) runs
// against a SEPARATE better-sqlite3 connection opened in `readonly: true`
// mode — a real read-only database handle, not just an app-level check —
// on top of only allowing SELECT/PRAGMA text.
const express = require("express");
const crypto = require("crypto");
const Database = require("better-sqlite3");
const { z } = require("zod");
const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StreamableHTTPServerTransport } = require("@modelcontextprotocol/sdk/server/streamableHttp.js");
const db = require("./db");
const { dbPath } = require("./db");
const {
  SHOP_INTEGRATIONS,
  ALL_SHOP_SLUGS,
  ALL_SHOP_NAMES,
  fetchSquareOrders,
  fetchSquareRefunds,
  melbourneDayRangeUtc,
  melbourneHourOf,
  summarizeSquareOrders,
  summarizeUberEatsOrders,
  isUberEatsOrder,
  classifyPaymentType,
  classifyChannel,
  formatPaymentWithChannel,
  normalizeChannel,
  summarizeOrderAheadOrders,
  CHANNELS,
  CHANNEL_LABELS,
  LOYALTY_SHOPS,
  fetchLabourDataForShops,
  fetchTandaDepartmentIds,
  fetchTandaShifts,
  fetchTandaUsers,
  fetchTandaSchedules,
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
  shiftBelongsToShop,
  getStaffReassignmentMap,
} = require("./shop-reports");
const {
  readSquareDailyTotals,
  readSquareItemSales,
  readSquareHourlySales,
  readSquareItemHourlySales,
  readSquareUberItemSales,
  readSquareTransactions,
  readTandaShiftsSaved,
  readTandaDailyLabour,
  readTandaHourlyLabour,
  SUPER_GUARANTEE_RATE,
  getStaffReassignments,
  findPayRateByName,
  getLoyaltyMemberCount,
  getTopLoyaltyRegulars,
  getLoyaltyActivity,
} = require("./snapshot-jobs");

// ---------- Auth ----------

function requireMcpAuth(req, res, next) {
  const token = process.env.MCP_ACCESS_TOKEN;
  if (!token) {
    return res.status(503).json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "MCP server not configured (missing MCP_ACCESS_TOKEN)" },
      id: null,
    });
  }

  const expected = Buffer.from(`Bearer ${token}`);
  const actual = Buffer.from(req.headers["authorization"] || "");
  const valid = actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  if (!valid) {
    return res.status(401).json({ jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized" }, id: null });
  }
  next();
}

// ---------- Shared helpers ----------

// The 4 "ordering" shops (users table, food/paper/grab-n-go orders, invoices,
// stock checks, Del Re, EOD cash) use slugs essendon/highpoint/mooneeponds/
// melbournecentral. Square/Tanda sales & labour reporting (SHOP_INTEGRATIONS)
// use essendon/highpoint/quartertwo instead — same physical shop as
// mooneeponds, different slug, because reporting predates/is independent of
// the ordering system. Every tool here takes the ORDERING-side slugs (one
// vocabulary for the caller); this maps to the reporting slug internally
// only where needed (Square/Tanda/COGS calls).
const SHOP_ALIASES = { quartertwo: "mooneeponds" };
function toReportingSlug(orderingSlug) {
  return orderingSlug === "mooneeponds" ? "quartertwo" : orderingSlug;
}
function fromReportingSlug(reportingSlug) {
  return reportingSlug === "quartertwo" ? "mooneeponds" : reportingSlug;
}

function resolveShops(input) {
  if (!input || input === "all" || (Array.isArray(input) && input.length === 0)) {
    return [...ALL_SHOP_SLUGS];
  }
  const arr = Array.isArray(input) ? input : [input];
  const resolved = arr
    .map((s) => String(s).trim().toLowerCase())
    .map((s) => SHOP_ALIASES[s] || s)
    .filter((s) => ALL_SHOP_SLUGS.includes(s));
  return resolved.length > 0 ? [...new Set(resolved)] : [...ALL_SHOP_SLUGS];
}

function formatMoney(n) {
  if (n === null || n === undefined || Number.isNaN(n)) return "n/a";
  return `$${n.toFixed(2)} AUD`;
}

// The reused shop-reports.js formatters (formatCogsPart, formatCashPart,
// formatReportPart, formatInvoicePart, formatLabourPart, formatCateringPart)
// use that file's own `money()` helper internally, which doesn't append a
// currency code — this app's existing emails/PDFs are AUD-only by context,
// so that's fine for them, but this MCP server is a general-purpose
// interface and the brief calls for money shown with currency everywhere.
// Rather than changing `money()` itself (which would alter output in every
// existing email/PDF this file's functions already feed), patch it onto
// just the text this server returns.
function withCurrency(text) {
  return text.replace(/\$(-?\d[\d,]*\.\d{2})(?! AUD)/g, (m) => `${m} AUD`);
}

function melbourneDateTimeStrOf(date) {
  return new Intl.DateTimeFormat("en-AU", {
    timeZone: "Australia/Melbourne",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(date);
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
function validDateRange(start, end) {
  return DATE_RE.test(start) && DATE_RE.test(end) && start <= end;
}

function paginate(items, limit, offset) {
  const lim = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const off = Math.max(Number(offset) || 0, 0);
  const page = items.slice(off, off + lim);
  return { page, total: items.length, limit: lim, offset: off, hasMore: off + lim < items.length };
}

function paginationFooter(p) {
  return `\n\n(showing ${p.page.length} of ${p.total}, offset ${p.offset}${p.hasMore ? " — more available, call again with a higher offset" : ""})`;
}

const shopsField = z
  .array(z.string())
  .optional()
  .describe(
    "Shop slugs to include: essendon, highpoint, mooneeponds (= Quarter Two), melbournecentral. Omit or pass [] for all 4. melbournecentral has no Square/Tanda connection."
  );
const startField = z.string().regex(DATE_RE).describe("Start date, YYYY-MM-DD, Melbourne local time");
const endField = z.string().regex(DATE_RE).describe("End date, YYYY-MM-DD, Melbourne local time, inclusive");
const limitField = z.number().int().min(1).max(200).optional().describe("Max rows to return (default 50, max 200)");
const offsetField = z.number().int().min(0).optional().describe("Rows to skip, for paging through a large result");

// ---------- Square sales ----------

async function fetchSalesOrdersForShops(shops, start, end) {
  const { startUtc } = melbourneDayRangeUtc(start);
  const { endUtc } = melbourneDayRangeUtc(end);
  const perShop = {};
  const errors = {};
  await Promise.all(
    shops.map(async (orderingSlug) => {
      const reportingSlug = toReportingSlug(orderingSlug);
      const config = SHOP_INTEGRATIONS[reportingSlug];
      if (!config) {
        errors[orderingSlug] = "Square not connected for this shop";
        return;
      }
      if (!process.env[config.squareTokenEnvVar]) {
        errors[orderingSlug] = "Square access token missing";
        return;
      }
      try {
        perShop[orderingSlug] = await fetchSquareOrders(config.squareTokenEnvVar, config.squareLocationId, startUtc, endUtc);
      } catch (err) {
        errors[orderingSlug] = err.message;
      }
    })
  );
  return { perShop, errors };
}

// The permanent-store read path: historical days (everything before today)
// come from the nightly snapshot tables (instant, no Square call); only
// TODAY, if it's in range, goes live. Returns day/item/hour/item-hour records
// in a common shape regardless of which source they came from, so callers
// don't need to care. itemHourRows (square_item_hourly_sales) is what lets
// itemNameContains + groupBy "hour" work — per item/size, per hour, not just
// whole-shop hourly totals (hourRows).
async function getSquareSalesData(shops, start, end) {
  const todayStr = todayMelbourneStr();
  const historicalEnd = end < todayStr ? end : addDaysISO(todayStr, -1);
  const needsLiveToday = start <= todayStr && todayStr <= end;
  const errors = {};

  const dayRows = [];
  const itemRows = [];
  const hourRows = [];
  const itemHourRows = [];

  if (start <= historicalEnd) {
    const reportingShops = shops.map(toReportingSlug);
    for (const r of readSquareDailyTotals(db, reportingShops, start, historicalEnd)) {
      dayRows.push({
        shopSlug: fromReportingSlug(r.shop_slug),
        date: r.date,
        netSalesCents: r.net_sales_cents,
        grossSalesCents: r.gross_sales_cents,
        discountsCents: r.discounts_cents,
        refundsCents: r.refunds_cents,
        transactionCount: r.transaction_count,
        uberEatsNetSalesCents: r.uber_eats_net_sales_cents || 0,
        uberEatsOrderCount: r.uber_eats_order_count || 0,
        orderAheadNetSalesCents: r.order_ahead_net_sales_cents || 0,
        orderAheadOrderCount: r.order_ahead_order_count || 0,
      });
    }
    for (const r of readSquareItemSales(db, reportingShops, start, historicalEnd)) {
      itemRows.push({
        shopSlug: fromReportingSlug(r.shop_slug),
        date: r.date,
        name: r.item_name,
        variation: r.variation_name,
        qty: r.quantity,
        revenueCents: r.net_revenue_cents,
      });
    }
    for (const r of readSquareHourlySales(db, reportingShops, start, historicalEnd)) {
      hourRows.push({
        shopSlug: fromReportingSlug(r.shop_slug),
        date: r.date,
        hour: r.hour,
        netSalesCents: r.net_sales_cents,
        transactionCount: r.transaction_count,
      });
    }
    for (const r of readSquareItemHourlySales(db, reportingShops, start, historicalEnd)) {
      itemHourRows.push({
        shopSlug: fromReportingSlug(r.shop_slug),
        date: r.date,
        hour: r.hour,
        name: r.item_name,
        variation: r.variation_name,
        qty: r.quantity,
        revenueCents: r.net_revenue_cents,
      });
    }
  }

  if (needsLiveToday) {
    const { perShop, errors: liveErrors } = await fetchSalesOrdersForShops(shops, todayStr, todayStr);
    Object.assign(errors, liveErrors);
    for (const slug of shops) {
      const orders = perShop[slug];
      if (!orders) continue;
      const s = summarizeSquareOrders(orders, {});
      const uberEats = summarizeUberEatsOrders(orders, todayStr);
      const orderAhead = summarizeOrderAheadOrders(orders);
      dayRows.push({
        shopSlug: slug,
        date: todayStr,
        netSalesCents: Math.round(s.netSales * 100),
        grossSalesCents: Math.round((s.netSales + s.totalDiscounts) * 100),
        discountsCents: Math.round(s.totalDiscounts * 100),
        refundsCents: 0, // live path doesn't fetch refunds — use search_square_refunds for today's refunds
        transactionCount: s.transactionCount,
        uberEatsNetSalesCents: uberEats.netSalesCents,
        uberEatsOrderCount: uberEats.orderCount,
        orderAheadNetSalesCents: orderAhead.netSalesCents,
        orderAheadOrderCount: orderAhead.orderCount,
      });
      for (const [name, stat] of Object.entries(s.productStats)) {
        itemRows.push({ shopSlug: slug, date: todayStr, name, variation: "", qty: stat.qty, revenueCents: Math.round(stat.revenue * 100) });
      }
      for (const [hour, stat] of Object.entries(s.hourly)) {
        hourRows.push({ shopSlug: slug, date: todayStr, hour: Number(hour), netSalesCents: Math.round(stat.sales * 100), transactionCount: stat.count });
      }
      // Item-by-hour isn't part of summarizeSquareOrders's own output, so
      // it's computed directly from the raw orders here, same as the
      // nightly snapshot writer (snapshotSquareDay) does for past days.
      const itemHourMap = {};
      for (const order of orders) {
        const hour = melbourneHourOf(new Date(order.created_at));
        for (const li of order.line_items || []) {
          const name = (li.name || "").trim();
          const variation = li.variation_name || "";
          const key = `${hour}|${name}|${variation}`;
          if (!itemHourMap[key]) itemHourMap[key] = { hour, name, variation, qty: 0, revenueCents: 0 };
          itemHourMap[key].qty += Number(li.quantity) || 0;
          itemHourMap[key].revenueCents += li.total_money?.amount || 0;
        }
      }
      for (const it of Object.values(itemHourMap)) {
        itemHourRows.push({ shopSlug: slug, date: todayStr, hour: it.hour, name: it.name, variation: it.variation, qty: it.qty, revenueCents: it.revenueCents });
      }
    }
  }

  return {
    dayRows,
    itemRows,
    hourRows,
    itemHourRows,
    errors,
    needsLiveToday,
    note: needsLiveToday
      ? "Today's figures are live from Square; every earlier date is from the saved nightly snapshot store."
      : "All figures are from the saved nightly snapshot store (instant — no live Square call for this range).",
  };
}

// Item names at the POS (Square) are not guaranteed to match the kitchen
// ordering catalog's names (e.g. Square might say "Chia blueberry" where the
// kitchen catalog says "Berry Chia") — so matching "Grab n Go" or any
// product group by name needs a loose, multi-keyword OR match, not an
// exact name. Matching happens per LINE ITEM, not per order, since one
// order can mix matching and non-matching products.
function matchesAnyNeedle(name, needles) {
  if (!needles || needles.length === 0) return true;
  const lower = (name || "").toLowerCase();
  return needles.some((n) => lower.includes(n.toLowerCase()));
}

// Square catalog names change over time for the SAME physical product
// (a rename, not a new item) — grouping by raw name would otherwise split
// one product's sales trend across the rename. Collapses a known old name
// to its current canonical name before grouping; matching (matchesAnyNeedle
// above) is unaffected, since a substring search already catches either
// name. Confirmed against real square_item_sales data (Essendon's Grab n Go
// lineup was renamed "[Flavor] [type]" -> "[Flavor] protein [type]" on
// 2 Dec 2026; Highpoint is partway through the same rename as of 5 Dec).
// "Yoghurt strawberry" has no confirmed successor name yet — add it once one
// shows up in real data. Add a pair here whenever another item is renamed.
const ITEM_NAME_ALIASES = {
  "oats nutella": "Nutella protein oats",
  "oats biscoff": "Biscoff protein oats",
  "oats vanilla": "Vanilla protein oats",
  "chia blueberry": "Blueberry protein chia pudding",
  "chia mango": "Mango protein chia pudding",
  "yoghurt blueberry": "Blueberry yoghurt & granola",
  "yoghurt mango": "Mango yoghurt & granola",
};
function canonicalItemName(name) {
  const trimmed = (name || "").trim();
  return ITEM_NAME_ALIASES[trimmed.toLowerCase()] || trimmed;
}

async function searchSquareSales({ shops, start, end, groupBy, itemNameContains, limit, offset }) {
  if (!validDateRange(start, end)) return "Invalid date range — start must be <= end, both YYYY-MM-DD.";
  const resolvedShops = resolveShops(shops);
  const needles = Array.isArray(itemNameContains) ? itemNameContains.filter(Boolean) : [];
  const effectiveGroupBy = groupBy || "total";

  const { dayRows, itemRows, hourRows, itemHourRows, errors, note } = await getSquareSalesData(resolvedShops, start, end);
  const lines = [`SQUARE SALES — ${start} to ${end} (Melbourne time)${needles.length ? ` — items matching: ${needles.join(", ")}` : ""}`, `(${note})`, ""];
  for (const [slug, msg] of Object.entries(errors)) lines.push(`(${ALL_SHOP_NAMES[slug] || slug}: ${msg})`);
  if (Object.keys(errors).length) lines.push("");

  if (dayRows.length === 0) {
    lines.push("No sales found for the connected shop(s) in that range.");
    return lines.join("\n");
  }

  // Per-shop totals (ALL sales, unfiltered) always included for context.
  lines.push(needles.length > 0 ? "Per-shop totals (ALL sales, unfiltered, for context):" : "Per-shop totals:");
  for (const slug of resolvedShops) {
    const rows = dayRows.filter((r) => r.shopSlug === slug);
    if (rows.length === 0) continue;
    const netSales = rows.reduce((s, r) => s + r.netSalesCents, 0) / 100;
    const txCount = rows.reduce((s, r) => s + r.transactionCount, 0);
    const discounts = rows.reduce((s, r) => s + r.discountsCents, 0) / 100;
    const uberEatsNetSales = rows.reduce((s, r) => s + (r.uberEatsNetSalesCents || 0), 0) / 100;
    const uberEatsOrderCount = rows.reduce((s, r) => s + (r.uberEatsOrderCount || 0), 0);
    const orderAheadNetSales = rows.reduce((s, r) => s + (r.orderAheadNetSalesCents || 0), 0) / 100;
    const orderAheadOrderCount = rows.reduce((s, r) => s + (r.orderAheadOrderCount || 0), 0);
    const channelParts = [];
    if (uberEatsOrderCount > 0) channelParts.push(`${formatMoney(uberEatsNetSales)} via Uber Eats across ${uberEatsOrderCount} order(s)`);
    if (orderAheadOrderCount > 0) channelParts.push(`${formatMoney(orderAheadNetSales)} via Order Ahead across ${orderAheadOrderCount} order(s)`);
    const uberEatsSuffix = channelParts.length ? ` (of which ${channelParts.join("; ")})` : "";
    lines.push(
      needles.length > 0
        ? `  ${ALL_SHOP_NAMES[slug] || slug}: ${formatMoney(netSales)} net sales, ${txCount} transactions`
        : `  ${ALL_SHOP_NAMES[slug] || slug}: ${formatMoney(netSales)} net sales, ${txCount} transactions, ${formatMoney(discounts)} discounts${uberEatsSuffix}`
    );
  }
  lines.push("");

  const matchingItemRows = needles.length > 0 ? itemRows.filter((r) => matchesAnyNeedle(r.name, needles)) : itemRows;

  if (needles.length > 0) {
    const totalQty = matchingItemRows.reduce((s, r) => s + r.qty, 0);
    const totalRevenue = matchingItemRows.reduce((s, r) => s + r.revenueCents, 0) / 100;
    lines.push(`Matching items — total: ${totalQty} sold, ${formatMoney(totalRevenue)}`, "");

    if (effectiveGroupBy === "shop") {
      lines.push("Matching items, by shop:");
      for (const slug of resolvedShops) {
        const rows = matchingItemRows.filter((r) => r.shopSlug === slug);
        if (rows.length === 0) continue;
        const qty = rows.reduce((s, r) => s + r.qty, 0);
        const revenue = rows.reduce((s, r) => s + r.revenueCents, 0) / 100;
        lines.push(`  ${ALL_SHOP_NAMES[slug] || slug}: ${qty} sold, ${formatMoney(revenue)}`);
      }
    } else if (effectiveGroupBy === "day") {
      const byDay = {};
      for (const r of matchingItemRows) {
        if (!byDay[r.date]) byDay[r.date] = { qty: 0, revenueCents: 0 };
        byDay[r.date].qty += r.qty;
        byDay[r.date].revenueCents += r.revenueCents;
      }
      const rows = Object.entries(byDay).sort((a, b) => a[0].localeCompare(b[0]));
      const p = paginate(rows, limit, offset);
      lines.push("By day:");
      for (const [day, s] of p.page) lines.push(`  ${day}: ${s.qty} sold, ${formatMoney(s.revenueCents / 100)}`);
      lines.push(paginationFooter(p));
    } else if (effectiveGroupBy === "item" || effectiveGroupBy === "top_sellers") {
      const byItem = {};
      for (const r of matchingItemRows) {
        const canonicalName = canonicalItemName(r.name);
        const key = r.variation ? `${canonicalName} (${r.variation})` : canonicalName;
        if (!byItem[key]) byItem[key] = { qty: 0, revenueCents: 0 };
        byItem[key].qty += r.qty;
        byItem[key].revenueCents += r.revenueCents;
      }
      const rows = Object.entries(byItem).sort((a, b) => b[1].revenueCents - a[1].revenueCents);
      const p = paginate(rows, limit, offset);
      lines.push("By matching item:");
      p.page.forEach(([name, s], i) => lines.push(`  ${p.offset + i + 1}. ${name} — ${formatMoney(s.revenueCents / 100)}, ${s.qty} sold`));
      lines.push(paginationFooter(p));
    } else if (effectiveGroupBy === "hour") {
      const matchingItemHourRows = itemHourRows.filter((r) => matchesAnyNeedle(r.name, needles));
      lines.push("By hour of day, per shop (matching items, sorted busiest hour first, aggregated across the whole range):");
      for (const slug of resolvedShops) {
        const shopRows = matchingItemHourRows.filter((r) => r.shopSlug === slug);
        if (shopRows.length === 0) continue;
        const byHour = {};
        for (const r of shopRows) {
          if (!byHour[r.hour]) byHour[r.hour] = { qty: 0, revenueCents: 0 };
          byHour[r.hour].qty += r.qty;
          byHour[r.hour].revenueCents += r.revenueCents;
        }
        const rows = Object.entries(byHour).sort((a, b) => b[1].qty - a[1].qty);
        lines.push(`  ${ALL_SHOP_NAMES[slug] || slug}:`);
        for (const [hour, s] of rows) {
          lines.push(`    ${String(hour).padStart(2, "0")}:00 — ${s.qty} sold, ${formatMoney(s.revenueCents / 100)}`);
        }
      }
      if (matchingItemHourRows.length === 0) lines.push("  (no matching items found by hour in this range)");
    }
    // effectiveGroupBy === "total" already shown above.
    return lines.join("\n");
  }

  if (effectiveGroupBy === "total") {
    const netSales = dayRows.reduce((s, r) => s + r.netSalesCents, 0) / 100;
    const txCount = dayRows.reduce((s, r) => s + r.transactionCount, 0);
    const discounts = dayRows.reduce((s, r) => s + r.discountsCents, 0) / 100;
    lines.push(`Combined total: ${formatMoney(netSales)} net sales across ${txCount} transactions, ${formatMoney(discounts)} discounts.`);
  } else if (effectiveGroupBy === "shop") {
    lines.push("(See per-shop totals above.)");
  } else if (effectiveGroupBy === "day") {
    // One row per shop per day when more than one shop is in play, so each
    // shop's Uber Eats / Order Ahead figures stay visible on their own.
    const multiShop = new Set(dayRows.map((r) => r.shopSlug)).size > 1;
    const byDay = {};
    for (const r of dayRows) {
      const key = multiShop ? `${r.date} — ${ALL_SHOP_NAMES[r.shopSlug] || r.shopSlug}` : r.date;
      if (!byDay[key]) byDay[key] = { netSalesCents: 0, transactionCount: 0, uberCents: 0, uberCount: 0, oaCents: 0, oaCount: 0 };
      byDay[key].netSalesCents += r.netSalesCents;
      byDay[key].transactionCount += r.transactionCount;
      byDay[key].uberCents += r.uberEatsNetSalesCents || 0;
      byDay[key].uberCount += r.uberEatsOrderCount || 0;
      byDay[key].oaCents += r.orderAheadNetSalesCents || 0;
      byDay[key].oaCount += r.orderAheadOrderCount || 0;
    }
    const rows = Object.entries(byDay).sort((a, b) => a[0].localeCompare(b[0]));
    const p = paginate(rows, limit, offset);
    lines.push(multiShop ? "By day, per shop:" : "By day:");
    for (const [day, s] of p.page) {
      const extras = [];
      if (s.uberCount > 0) extras.push(`Uber Eats ${formatMoney(s.uberCents / 100)} / ${s.uberCount} order(s)`);
      if (s.oaCount > 0) extras.push(`Order Ahead ${formatMoney(s.oaCents / 100)} / ${s.oaCount} order(s)`);
      lines.push(`  ${day}: ${formatMoney(s.netSalesCents / 100)} (${s.transactionCount} transactions)${extras.length ? ` — ${extras.join(", ")}` : ""}`);
    }
    lines.push(paginationFooter(p));
  } else if (effectiveGroupBy === "hour") {
    const byHour = {};
    for (const r of hourRows) {
      if (!byHour[r.hour]) byHour[r.hour] = { netSalesCents: 0, transactionCount: 0 };
      byHour[r.hour].netSalesCents += r.netSalesCents;
      byHour[r.hour].transactionCount += r.transactionCount;
    }
    const rows = Object.entries(byHour).sort((a, b) => Number(a[0]) - Number(b[0]));
    lines.push("By hour of day (aggregated across the whole range):");
    for (const [hour, s] of rows) lines.push(`  ${String(hour).padStart(2, "0")}:00 — ${formatMoney(s.netSalesCents / 100)} (${s.transactionCount} transactions)`);
  } else if (effectiveGroupBy === "item" || effectiveGroupBy === "top_sellers") {
    const byItem = {};
    for (const r of itemRows) {
      const canonicalName = canonicalItemName(r.name);
      const key = r.variation ? `${canonicalName} (${r.variation})` : canonicalName;
      if (!byItem[key]) byItem[key] = { qty: 0, revenueCents: 0 };
      byItem[key].qty += r.qty;
      byItem[key].revenueCents += r.revenueCents;
    }
    const rows = Object.entries(byItem).sort((a, b) => b[1].revenueCents - a[1].revenueCents);
    const p = paginate(rows, limit, offset);
    lines.push(effectiveGroupBy === "top_sellers" ? "Top sellers (by revenue):" : "By item (sorted by revenue):");
    p.page.forEach(([name, s], i) => lines.push(`  ${p.offset + i + 1}. ${name} — ${formatMoney(s.revenueCents / 100)}, ${s.qty} sold`));
    lines.push(paginationFooter(p));
  }

  return lines.join("\n");
}

// The permanent-store read path for transaction-level detail: historical
// days (everything before today) come from square_transactions, saved by
// the nightly snapshot job (see snapshot-jobs.js) — instant, no Square call.
// Only TODAY, if it's in range, goes live. Mirrors getSquareSalesData's
// split above, just for itemised transactions instead of aggregates.
async function getSquareTransactionsData(shops, start, end, channel = null) {
  const todayStr = todayMelbourneStr();
  const historicalEnd = end < todayStr ? end : addDaysISO(todayStr, -1);
  const needsLiveToday = start <= todayStr && todayStr <= end;
  const errors = {};
  const rows = [];

  if (start <= historicalEnd) {
    const reportingShops = shops.map(toReportingSlug);
    for (const r of readSquareTransactions(db, reportingShops, start, historicalEnd, channel)) {
      const orderingSlug = fromReportingSlug(r.shop_slug);
      if (!shops.includes(orderingSlug)) continue;
      let items;
      try {
        items = JSON.parse(r.items_json);
      } catch {
        items = [];
      }
      rows.push({
        shop: ALL_SHOP_NAMES[orderingSlug] || orderingSlug,
        dateTime: melbourneDateTimeStrOf(new Date(r.created_at)),
        createdAt: r.created_at,
        totalCents: r.total_cents,
        discountCents: r.discount_cents,
        items:
          items.map((it) => `${it.name}${it.variation ? ` (${it.variation})` : ""} x${it.qty}`).join(", ") ||
          "(no line items)",
        paymentType: r.payment_type,
        channel: r.channel,
        orderId: r.order_id,
        orderAheadNumber: r.order_ahead_number || null,
      });
    }
  }

  if (needsLiveToday) {
    const { startUtc } = melbourneDayRangeUtc(todayStr);
    const { endUtc } = melbourneDayRangeUtc(todayStr);
    for (const orderingSlug of shops) {
      const reportingSlug = toReportingSlug(orderingSlug);
      const config = SHOP_INTEGRATIONS[reportingSlug];
      if (!config) {
        errors[orderingSlug] = "Square not connected for this shop";
        continue;
      }
      if (!process.env[config.squareTokenEnvVar]) {
        errors[orderingSlug] = "Square access token missing";
        continue;
      }
      try {
        const orders = await fetchSquareOrders(config.squareTokenEnvVar, config.squareLocationId, startUtc, endUtc);
        for (const o of orders) {
          const oChannel = classifyChannel(o);
          if (channel && oChannel !== channel) continue;
          const items = (o.line_items || [])
            .map((li) => `${(li.name || "").trim()}${li.variation_name ? ` (${li.variation_name})` : ""} x${li.quantity}`)
            .join(", ");
          rows.push({
            shop: ALL_SHOP_NAMES[orderingSlug] || orderingSlug,
            dateTime: melbourneDateTimeStrOf(new Date(o.created_at)),
            createdAt: o.created_at,
            totalCents: o.total_money?.amount || 0,
            discountCents: o.total_discount_money?.amount || 0,
            items: items || "(no line items)",
            paymentType: classifyPaymentType(o),
            channel: oChannel,
            orderId: o.id,
            orderAheadNumber: oChannel === "order_ahead" ? o.reference_id || null : null,
          });
        }
      } catch (err) {
        errors[orderingSlug] = err.message;
      }
    }
  }

  return {
    rows,
    errors,
    note: needsLiveToday
      ? "Today's transactions are live from Square; every earlier date is from the saved snapshot store."
      : "All transactions are from the saved snapshot store (instant — no live Square call for this range).",
  };
}

// Itemised transaction lookup — reads the permanent snapshot store for any
// past date (instant), and only calls Square live for today. For "what did
// we make on Uber Eats" over any range, prefer search_square_sales (reads
// the saved daily totals) — this tool is for looking at individual
// transactions.
async function searchSquareTransactions({ shops, start, end, paymentType, channel, limit, offset }) {
  if (!validDateRange(start, end)) return "Invalid date range — start must be <= end, both YYYY-MM-DD.";
  const resolvedShops = resolveShops(shops);
  const channelFilter = channel ? normalizeChannel(channel) : null;
  if (channel && !channelFilter) {
    return `Unknown channel "${channel}" — use one of: ${CHANNELS.join(", ")}.`;
  }

  const { rows: allTx, errors, note } = await getSquareTransactionsData(resolvedShops, start, end, channelFilter);
  const lines = [
    `SQUARE TRANSACTIONS — ${start} to ${end} (Melbourne time)${channelFilter ? ` — ${CHANNEL_LABELS[channelFilter]} only` : ""}`,
    `(${note})`,
    "",
  ];
  for (const [slug, msg] of Object.entries(errors)) lines.push(`(${ALL_SHOP_NAMES[slug] || slug}: ${msg})`);
  if (Object.keys(errors).length) lines.push("");

  const filtered = paymentType
    ? allTx.filter((t) => t.paymentType.toLowerCase().includes(String(paymentType).toLowerCase()))
    : allTx;
  filtered.sort((a, b) => b.createdAt.localeCompare(a.createdAt)); // most recent first, matching Square's own transactions screen

  const filterDesc = [channelFilter ? `channel ${CHANNEL_LABELS[channelFilter]}` : null, paymentType ? `payment type "${paymentType}"` : null]
    .filter(Boolean)
    .join(" and ");

  if (filtered.length === 0) {
    lines.push("No transactions found for that range" + (filterDesc ? ` matching ${filterDesc}` : "") + ".");
    return withCurrency(lines.join("\n"));
  }

  const totalAmount = filtered.reduce((s, t) => s + t.totalCents, 0) / 100;
  lines.push(`Total: ${formatMoney(totalAmount)} across ${filtered.length} transaction(s)${filterDesc ? ` matching ${filterDesc}` : ""}.`, "");

  const channelLabelOf = (t) => (t.channel ? CHANNEL_LABELS[t.channel] || t.channel : "Unknown (saved before channel tagging)");
  const byChannel = {};
  for (const t of filtered) {
    const key = channelLabelOf(t);
    if (!byChannel[key]) byChannel[key] = { count: 0, cents: 0 };
    byChannel[key].count += 1;
    byChannel[key].cents += t.totalCents;
  }
  lines.push("By channel:");
  for (const [label, s] of Object.entries(byChannel).sort((a, b) => b[1].cents - a[1].cents)) {
    lines.push(`  ${label}: ${formatMoney(s.cents / 100)} across ${s.count} transaction(s)`);
  }
  lines.push("");

  const byPaymentType = {};
  for (const t of filtered) {
    if (!byPaymentType[t.paymentType]) byPaymentType[t.paymentType] = { count: 0, cents: 0 };
    byPaymentType[t.paymentType].count += 1;
    byPaymentType[t.paymentType].cents += t.totalCents;
  }
  lines.push("By payment type:");
  for (const [type, s] of Object.entries(byPaymentType).sort((a, b) => b[1].cents - a[1].cents)) {
    lines.push(`  ${type}: ${formatMoney(s.cents / 100)} across ${s.count} transaction(s)`);
  }
  lines.push("");

  const p = paginate(filtered, limit, offset);
  lines.push("Transactions (most recent first):");
  for (const t of p.page) {
    const payment = t.channel ? formatPaymentWithChannel(t.paymentType, t.channel) : t.paymentType;
    const oaNumber = t.orderAheadNumber ? ` #${t.orderAheadNumber}` : "";
    lines.push(
      `  ${t.dateTime} — ${t.shop} — ${formatMoney(t.totalCents / 100)} — ${t.items} — discount: ${formatMoney(t.discountCents / 100)} — ${payment}${oaNumber}`
    );
  }
  lines.push(paginationFooter(p));

  return withCurrency(lines.join("\n"));
}

async function searchSquareRefunds({ shops, start, end, limit, offset }) {
  if (!validDateRange(start, end)) return "Invalid date range — start must be <= end, both YYYY-MM-DD.";
  const resolvedShops = resolveShops(shops);
  const { startUtc } = melbourneDayRangeUtc(start);
  const { endUtc } = melbourneDayRangeUtc(end);

  const lines = [`SQUARE REFUNDS — ${start} to ${end} (Melbourne time)`, ""];
  const allRefunds = [];
  for (const orderingSlug of resolvedShops) {
    const reportingSlug = toReportingSlug(orderingSlug);
    const config = SHOP_INTEGRATIONS[reportingSlug];
    if (!config) {
      lines.push(`(${ALL_SHOP_NAMES[orderingSlug] || orderingSlug}: Square not connected for this shop)`);
      continue;
    }
    if (!process.env[config.squareTokenEnvVar]) {
      lines.push(`(${ALL_SHOP_NAMES[orderingSlug] || orderingSlug}: Square access token missing)`);
      continue;
    }
    try {
      const refunds = await fetchSquareRefunds(config.squareTokenEnvVar, config.squareLocationId, startUtc.toISOString(), endUtc.toISOString());
      for (const r of refunds) {
        allRefunds.push({
          shop: ALL_SHOP_NAMES[orderingSlug] || orderingSlug,
          date: melbourneDateTimeStrOf(new Date(r.created_at)),
          amount: (r.amount_money?.amount || 0) / 100,
          status: r.status,
          reason: r.reason || "(no reason given)",
          orderId: r.order_id || null,
        });
      }
    } catch (err) {
      lines.push(`(${ALL_SHOP_NAMES[orderingSlug] || orderingSlug}: ${err.message})`);
    }
  }
  lines.push("");

  if (allRefunds.length === 0) {
    lines.push("No refunds found in that range.");
    return lines.join("\n");
  }

  const totalRefunded = allRefunds.reduce((s, r) => s + r.amount, 0);
  lines.push(`Total refunded: ${formatMoney(totalRefunded)} across ${allRefunds.length} refund(s).`, "");

  const p = paginate(allRefunds, limit, offset);
  for (const r of p.page) {
    lines.push(`  ${r.date} — ${r.shop} — ${formatMoney(r.amount)} — ${r.status} — ${r.reason}`);
  }
  lines.push(paginationFooter(p));

  return lines.join("\n");
}

// ---------- Labour / roster ----------

// The permanent-store read path for labour, mirroring getSquareSalesData:
// historical days read from tanda_shifts/tanda_daily_labour (instant, with
// real per-shift $ cost already saved, incl. no-clock-out/unapproved
// flags); only TODAY goes live, where per-shift cost isn't available from
// Tanda at all (only the whole-shop live_wage_tracker total) — so today's
// shift rows carry hours but no cost, and today's cost is folded into
// dailyCostRows as a shop-level total.
async function getLabourShiftData(shops, start, end) {
  const todayStr = todayMelbourneStr();
  const historicalEnd = end < todayStr ? end : addDaysISO(todayStr, -1);
  const needsLiveToday = start <= todayStr && todayStr <= end;
  const errors = {};
  const shiftRows = []; // {shopSlug (ordering), date, userId, userName, startTs, hours, costCents, status, noClockOut}
  const dailyCostRows = []; // {shopSlug, date, totalHours, totalCostCents, totalCostWithSuperCents, missingCostShifts}
  let incompleteCount = 0;
  const costToday = {};
  const reassignmentNotes = [];

  const reportingShops = shops.map(toReportingSlug);

  if (start <= historicalEnd) {
    // Saved/historical rows already carry the reassigned shop_slug (the
    // nightly snapshot writer applies the reassignment at write time) — no
    // per-shift department data survives into the saved tables to compare
    // against, so the note here is a blanket "this applies to past days
    // too", not the live per-shift detection used below for today.
    for (const r of getStaffReassignments(db)) {
      if (reportingShops.includes(r.reassigned_shop_slug)) {
        reassignmentNotes.push(
          `${r.user_name}'s shifts are reassigned to ${SHOP_INTEGRATIONS[r.reassigned_shop_slug]?.displayName || r.reassigned_shop_slug} (applies to past days and live).`
        );
      }
    }
    for (const r of readTandaShiftsSaved(db, reportingShops, start, historicalEnd)) {
      shiftRows.push({
        shopSlug: fromReportingSlug(r.shop_slug),
        date: r.date,
        userId: r.tanda_user_id,
        userName: r.user_name,
        startTs: r.start_ts,
        hours: r.hours,
        costCents: r.cost_cents,
        status: r.status,
        noClockOut: !!r.no_clock_out,
      });
    }
    for (const r of readTandaDailyLabour(db, reportingShops, start, historicalEnd)) {
      dailyCostRows.push({
        shopSlug: fromReportingSlug(r.shop_slug),
        date: r.date,
        totalHours: r.total_hours,
        totalCostCents: r.total_cost_cents,
        totalCostWithSuperCents: r.total_cost_with_super_cents,
        missingCostShifts: r.missing_cost_shifts,
      });
    }
  }

  if (needsLiveToday) {
    const live = await fetchLabourDataForShops(db, reportingShops, todayStr, todayStr);
    Object.assign(errors, live.errors);
    incompleteCount += live.incompleteCount;
    if (live.reassignmentNotes && live.reassignmentNotes.length) {
      reassignmentNotes.push(...live.reassignmentNotes);
    }
    for (const r of live.rows) {
      // Today's in-progress shifts are expected to have no finish time yet —
      // that's normal, not a "didn't clock out" problem, so noClockOut is
      // never set true here (only for saved/historical rows above).
      shiftRows.push({
        shopSlug: fromReportingSlug(r.shopSlug),
        date: todayStr,
        userId: Number(r.userId),
        userName: r.userName,
        startTs: null,
        hours: r.hours,
        costCents: null,
        status: null,
        noClockOut: false,
      });
    }
    for (const [repSlug, costDollars] of Object.entries(live.costToday)) {
      const slug = fromReportingSlug(repSlug);
      costToday[slug] = costDollars;
      const hoursToday = live.rows.filter((r) => r.shopSlug === repSlug).reduce((s, r) => s + r.hours, 0);
      const costCents = Math.round(costDollars * 100);
      dailyCostRows.push({
        shopSlug: slug,
        date: todayStr,
        totalHours: hoursToday,
        totalCostCents: costCents,
        totalCostWithSuperCents: Math.round(costCents * (1 + SUPER_GUARANTEE_RATE)),
        missingCostShifts: 0,
      });
    }
  }

  return {
    shiftRows,
    dailyCostRows,
    costToday,
    incompleteCount,
    errors,
    needsLiveToday,
    note: needsLiveToday
      ? "Today's figures are live from Tanda; every earlier date is from the saved nightly snapshot store."
      : "All figures are from the saved nightly snapshot store (instant — no live Tanda call for this range).",
    reassignmentNotes,
  };
}

function formatMelbourneTimeOf(ts) {
  if (!ts) return "unknown time";
  return new Intl.DateTimeFormat("en-AU", { timeZone: "Australia/Melbourne", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(
    new Date(ts * 1000)
  );
}

// Net sales for the same shop/date(s), for computing labour % the same way
// daily_shop_snapshots does (wage-only cost / net sales) — the single
// definition every labour tool in this file uses, so a figure quoted from
// here always matches the existing daily report for the same shop/day.
function getNetSalesByShopDate(shops, start, end) {
  const reportingShops = shops.map(toReportingSlug);
  const map = {}; // "shopSlug|date" -> netSalesCents
  for (const r of readSquareDailyTotals(db, reportingShops, start, end)) {
    map[`${fromReportingSlug(r.shop_slug)}|${r.date}`] = r.net_sales_cents;
  }
  return map;
}

async function searchLabour({ shops, start, end, groupBy, employeeId, employeeIds, employeeName, limit, offset }) {
  if (!validDateRange(start, end)) return "Invalid date range — start must be <= end, both YYYY-MM-DD.";
  const resolvedShops = resolveShops(shops);
  let effectiveGroupBy = ["employee", "day", "shop", "hour", "none"].includes(groupBy) ? groupBy : "employee";

  const idFilter = new Set(
    [...(employeeId ? [employeeId] : []), ...(Array.isArray(employeeIds) ? employeeIds : [])].map(Number).filter(Boolean)
  );

  if (effectiveGroupBy === "hour") {
    const todayStr = todayMelbourneStr();
    const historicalEnd = end < todayStr ? end : addDaysISO(todayStr, -1);
    const reportingShops = resolvedShops.map(toReportingSlug);
    const lines = [`LABOUR BY HOUR OF DAY — ${start} to ${end}`];
    if (todayStr >= start && todayStr <= end) {
      lines.push("(Today is excluded — the saved snapshot only covers past days, and Tanda has no live hour-by-hour cost breakdown for an in-progress day.)");
    }
    if (start > historicalEnd) {
      lines.push("", "No historical days in this range to report on.");
      return lines.join("\n");
    }
    const hourly = readTandaHourlyLabour(db, reportingShops, start, historicalEnd);
    const byHour = {};
    for (const r of hourly) {
      if (!byHour[r.hour]) byHour[r.hour] = { hours: 0, costCents: 0 };
      byHour[r.hour].hours += r.hours;
      byHour[r.hour].costCents += r.cost_cents;
    }
    const rows = Object.entries(byHour).sort((a, b) => Number(a[0]) - Number(b[0]));
    lines.push("", "By hour of day (aggregated across the whole range; wage cost only — add super separately, see search_labour groupBy day/shop):");
    for (const [hour, s] of rows) lines.push(`  ${String(hour).padStart(2, "0")}:00 — ${s.hours.toFixed(2)} hrs, ${formatMoney(s.costCents / 100)} wage`);
    const reassignedHere = getStaffReassignments(db).filter((r) => reportingShops.includes(r.reassigned_shop_slug));
    if (reassignedHere.length) {
      lines.push("", `NOTE: ${reassignedHere.map((r) => r.user_name).join(", ")} reassigned — counted under their reassigned shop here, not their Tanda department.`);
    }
    return withCurrency(lines.join("\n"));
  }

  const { shiftRows, dailyCostRows, costToday, incompleteCount, errors, note, reassignmentNotes } = await getLabourShiftData(
    resolvedShops,
    start,
    end
  );

  let filteredRows = shiftRows;
  let matchNote = null;
  if (idFilter.size > 0) {
    filteredRows = shiftRows.filter((r) => idFilter.has(r.userId));
  } else if (employeeName && employeeName.trim()) {
    const needle = employeeName.trim().toLowerCase();
    filteredRows = shiftRows.filter((r) => r.userName.toLowerCase().includes(needle));
    const distinctIds = new Set(filteredRows.map((r) => r.userId));
    if (distinctIds.size > 1) {
      // Ambiguous name match — never combine different people's hours.
      // Force per-employee grouping regardless of what was asked for.
      effectiveGroupBy = "employee";
      const names = [...new Set(filteredRows.map((r) => r.userName))];
      matchNote = `"${employeeName}" matched ${distinctIds.size} different people (${names.join(", ")}) — showing each separately. Use employeeId to target just one.`;
    }
  }
  const roster = [...new Set(shiftRows.map((r) => r.userName))].sort();

  const keyFor = (r) => {
    if (effectiveGroupBy === "employee") return r.userName;
    if (effectiveGroupBy === "day") return r.date;
    if (effectiveGroupBy === "shop") return ALL_SHOP_NAMES[r.shopSlug] || r.shopSlug;
    return "Total";
  };
  const groups = {};
  for (const r of filteredRows) {
    const key = keyFor(r);
    if (!groups[key]) groups[key] = { label: key, totalHours: 0 };
    groups[key].totalHours += r.hours || 0;
  }
  let groupList = Object.values(groups).sort((a, b) => b.totalHours - a.totalHours);

  const p = paginate(groupList, limit, offset);
  const labourPart = { ranked: false, note: null, groups: p.page, costToday, incompleteCount, errors };
  const text = withCurrency(formatLabourPart(labourPart));

  const header = [`LABOUR — ${start} to ${end} (grouped by ${effectiveGroupBy})`, `(${note})`];
  if (reassignmentNotes && reassignmentNotes.length) {
    for (const n of [...new Set(reassignmentNotes)]) header.push(`NOTE: ${n}`);
  }
  if (matchNote) header.push(`NOTE: ${matchNote}`);
  else if (employeeName) header.push(`Filtered to employees matching "${employeeName}"`);
  else if (idFilter.size > 0) header.push(`Filtered to employee ID(s): ${[...idFilter].join(", ")}`);
  if (effectiveGroupBy === "employee" || effectiveGroupBy === "none") {
    header.push(`Roster who worked in this period: ${roster.join(", ") || "(none)"}`);
  }

  // Daily/shop labour cost + % — % always wage-only / net sales, the same
  // definition the daily report (daily_shop_snapshots) uses, so a figure
  // quoted from here never disagrees with that report for the same day.
  const costLines = [];
  if (dailyCostRows.length > 0) {
    const netSalesByShopDate = getNetSalesByShopDate(resolvedShops, start, end);
    const byDay = {};
    for (const r of dailyCostRows) {
      if (!byDay[r.date]) byDay[r.date] = { hours: 0, costCents: 0, costWithSuperCents: 0, missing: 0, netSalesCents: 0, hasNetSales: false };
      byDay[r.date].hours += r.totalHours;
      byDay[r.date].costCents += r.totalCostCents;
      byDay[r.date].costWithSuperCents += r.totalCostWithSuperCents;
      byDay[r.date].missing += r.missingCostShifts;
      const netSalesCents = netSalesByShopDate[`${r.shopSlug}|${r.date}`];
      if (netSalesCents !== undefined) {
        byDay[r.date].netSalesCents += netSalesCents;
        byDay[r.date].hasNetSales = true;
      }
    }
    costLines.push("", "Daily labour cost (wage, and wage + super) and labour % (wage / net sales — same definition as the daily report):");
    for (const [date, s] of Object.entries(byDay).sort((a, b) => a[0].localeCompare(b[0]))) {
      const pct = s.hasNetSales && s.netSalesCents > 0 ? ((s.costCents / s.netSalesCents) * 100).toFixed(1) + "%" : "n/a (no sales data for this day)";
      costLines.push(
        `  ${date}: ${s.hours.toFixed(2)} hrs, ${formatMoney(s.costCents / 100)} wage (${formatMoney(s.costWithSuperCents / 100)} incl. super), labour % ${pct}${
          s.missing > 0 ? ` — ${s.missing} shift(s) missing a Tanda cost` : ""
        }`
      );
    }
  }

  // "Say what's missing" — every labour answer names, not just counts, any
  // shift with no clock-out in the period, plus unapproved-shift counts.
  const missingLines = [];
  const noClockOutRows = shiftRows.filter((r) => r.noClockOut);
  if (noClockOutRows.length > 0) {
    missingLines.push("", `No clock-out (${noClockOutRows.length} shift(s) — hours/cost for these are excluded from every total above):`);
    for (const r of noClockOutRows) {
      missingLines.push(`  ${r.userName} — ${ALL_SHOP_NAMES[r.shopSlug] || r.shopSlug} — ${r.date} — started ${formatMelbourneTimeOf(r.startTs)}`);
    }
  }
  const unapprovedRows = shiftRows.filter((r) => r.status && r.status !== "APPROVED");
  if (unapprovedRows.length > 0) {
    missingLines.push("", `Not yet approved in Tanda (${unapprovedRows.length} shift(s) — figures may still change):`);
    for (const r of unapprovedRows) {
      missingLines.push(`  ${r.userName} — ${ALL_SHOP_NAMES[r.shopSlug] || r.shopSlug} — ${r.date} (${r.status})`);
    }
  }
  if (noClockOutRows.length === 0 && unapprovedRows.length === 0 && Object.keys(errors).length === 0) {
    missingLines.push("", "Nothing missing — every shift in this period has a clock-out and is approved.");
  }

  return [...header, "", text, paginationFooter(p), ...costLines, ...missingLines].join("\n");
}

// The roster/schedule for a given date — a different Tanda resource from
// actual shifts, confirmed live to work for any past date, today, and as
// far into the future as the roster has actually been published (typically
// 1-2 weeks ahead; an unpublished future date just returns no rows, not an
// error). No $ cost is available for rostered time — see get_todays_labour_progress.
async function getRoster({ date, shops }) {
  if (!DATE_RE.test(date)) return "Invalid date — use YYYY-MM-DD.";
  const resolvedShops = resolveShops(shops);
  const lines = [`ROSTER — ${date} (Melbourne time)`, ""];
  let anyRows = false;
  const reassignments = getStaffReassignmentMap(db);
  const reassignmentRows = getStaffReassignments(db);

  for (const orderingSlug of resolvedShops) {
    const reportingSlug = toReportingSlug(orderingSlug);
    const config = SHOP_INTEGRATIONS[reportingSlug];
    const shopName = ALL_SHOP_NAMES[orderingSlug] || orderingSlug;
    if (!config) {
      lines.push(`${shopName}: not connected to Tanda`, "");
      continue;
    }
    try {
      const [deptIds, schedules, users] = await Promise.all([
        fetchTandaDepartmentIds(config.tandaLocationId),
        fetchTandaSchedules(date),
        fetchTandaUsers(),
      ]);
      const userNames = {};
      users.forEach((u) => (userNames[u.id] = (u.name || "").trim() || `Employee #${u.id}`));
      const shopSchedules = schedules
        .filter((s) => shiftBelongsToShop(s.user_id, s.department_id, reportingSlug, deptIds, reassignments))
        .sort((a, b) => (a.start || 0) - (b.start || 0));
      const reassignedHere = reassignmentRows.filter((r) => r.reassigned_shop_slug === reportingSlug);

      lines.push(`${shopName}:`);
      if (reassignedHere.length) {
        lines.push(`  (Note: ${reassignedHere.map((r) => r.user_name).join(", ")} reassigned here — counted under this shop, not their Tanda department.)`);
      }
      if (shopSchedules.length === 0) {
        lines.push(`  No roster published for this date yet (or nobody's rostered).`);
      } else {
        anyRows = true;
        for (const s of shopSchedules) {
          const name = userNames[s.user_id] || `Employee #${s.user_id}`;
          const startStr = s.start ? formatMelbourneTimeOf(s.start) : "?";
          const finishStr = s.finish ? formatMelbourneTimeOf(s.finish) : "?";
          lines.push(`  ${name} — ${startStr} to ${finishStr}`);
        }
      }
      lines.push("");
    } catch (err) {
      lines.push(`${shopName}: error — ${err.message}`, "");
    }
  }

  if (!anyRows) lines.push("(Note: a future date with nothing shown usually means the roster hasn't been published that far ahead yet, not an error.)");
  return lines.join("\n");
}

// Square Loyalty — only Essendon has a program (see LOYALTY_SHOPS in
// shop-reports.js); a shop without one is reported explicitly ("no
// program yet"), never as zero, per Joel's instruction. Never includes
// phone numbers — getTopLoyaltyRegulars's own SELECT excludes the column
// entirely, so there's nothing here that could leak one.
async function getLoyaltyProgramInfo({ shops, start, end, topRegulars }) {
  const resolvedShops = resolveShops(shops);
  const todayStr = todayMelbourneStr();
  const endDate = /^\d{4}-\d{2}-\d{2}$/.test(end || "") ? end : todayStr;
  const startDate = /^\d{4}-\d{2}-\d{2}$/.test(start || "") ? start : addDaysISO(endDate, -6);
  const limit = Math.min(Math.max(Number(topRegulars) || 10, 1), 50);

  const lines = [`SQUARE LOYALTY — ${startDate} to ${endDate} (today not included yet — saves tonight)`, ""];

  for (const orderingSlug of resolvedShops) {
    const reportingSlug = toReportingSlug(orderingSlug);
    const shopName = ALL_SHOP_NAMES[orderingSlug] || orderingSlug;
    if (!LOYALTY_SHOPS[reportingSlug]) {
      lines.push(`${shopName}: no loyalty program set up yet.`, "");
      continue;
    }

    const memberCount = getLoyaltyMemberCount(db, reportingSlug);
    const regulars = getTopLoyaltyRegulars(db, reportingSlug, limit);
    const activity = getLoyaltyActivity(db, reportingSlug, startDate, endDate);
    const pointsEarned = activity.reduce((s, r) => s + r.points_earned, 0);
    const pointsRedeemed = activity.reduce((s, r) => s + r.points_redeemed, 0);
    const rewardsRedeemed = activity.reduce((s, r) => s + r.rewards_redeemed_count, 0);
    const newMembers = activity.reduce((s, r) => s + r.new_members, 0);

    lines.push(`${shopName}:`);
    lines.push(`  Members: ${memberCount}`);
    lines.push(
      `  ${startDate} to ${endDate}: ${pointsEarned} points earned, ${pointsRedeemed} points spent creating rewards, ${rewardsRedeemed} reward(s) actually redeemed, ${newMembers} new member(s).`
    );
    if (regulars.length > 0) {
      lines.push(`  Top ${regulars.length} by lifetime points:`);
      regulars.forEach((r, i) => {
        lines.push(
          `    ${i + 1}. ${r.name || "(no name on file)"} — ${r.lifetime_points} lifetime points, ${r.points_balance} balance${
            r.last_visit_at ? `, last seen ${r.last_visit_at}` : ""
          }`
        );
      });
    } else {
      lines.push(`  No members yet.`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

// Rostered but never clocked in, for a date range (defaults to just today if
// start/end aren't given). Matches by (person, date) only — a rostered
// person who has ANY actual shift that day is considered to have shown up,
// even if their clock-in time differs slightly from what was rostered.
// For today, only flags someone once their rostered start time has already
// passed — not yet being clocked in before their shift even starts isn't a
// no-show.
async function searchNoShows({ start, end, shops }) {
  const todayStr = todayMelbourneStr();
  const s = start && DATE_RE.test(start) ? start : todayStr;
  const e = end && DATE_RE.test(end) ? end : s;
  if (s > e) return "Invalid date range — start must be <= end.";
  const resolvedShops = resolveShops(shops);
  const nowTs = Math.floor(Date.now() / 1000);

  const lines = [`NO-SHOWS / HASN'T CLOCKED IN — ${s} to ${e} (Melbourne time)`, ""];
  let anyFound = false;
  const reassignments = getStaffReassignmentMap(db);
  const reportingShopsForNote = resolvedShops.map(toReportingSlug);
  const relevantReassignments = getStaffReassignments(db).filter((r) => reportingShopsForNote.includes(r.reassigned_shop_slug));
  if (relevantReassignments.length) {
    lines.push(
      `(Note: ${relevantReassignments.map((r) => r.user_name).join(", ")} reassigned — matched to their reassigned shop here, not their Tanda department.)`,
      ""
    );
  }

  for (let d = s; d <= e; d = addDaysISO(d, 1)) {
    for (const orderingSlug of resolvedShops) {
      const reportingSlug = toReportingSlug(orderingSlug);
      const config = SHOP_INTEGRATIONS[reportingSlug];
      if (!config) continue;
      try {
        const [deptIds, schedules, users] = await Promise.all([
          fetchTandaDepartmentIds(config.tandaLocationId),
          fetchTandaSchedules(d),
          fetchTandaUsers(),
        ]);
        const userNames = {};
        users.forEach((u) => (userNames[u.id] = (u.name || "").trim() || `Employee #${u.id}`));
        const rostered = schedules.filter((sc) => shiftBelongsToShop(sc.user_id, sc.department_id, reportingSlug, deptIds, reassignments));

        let actualUserIds;
        if (d < todayStr) {
          actualUserIds = new Set(readTandaShiftsSaved(db, [reportingSlug], d, d).map((r) => r.tanda_user_id));
        } else {
          const shifts = await fetchTandaShifts(d);
          actualUserIds = new Set(
            shifts.filter((sh) => shiftBelongsToShop(sh.user_id, sh.department_id, reportingSlug, deptIds, reassignments)).map((sh) => sh.user_id)
          );
        }

        for (const r of rostered) {
          if (actualUserIds.has(r.user_id)) continue;
          if (d === todayStr && r.start && r.start > nowTs) continue; // rostered start hasn't arrived yet — not late
          anyFound = true;
          lines.push(
            `  ${userNames[r.user_id] || `Employee #${r.user_id}`} — ${ALL_SHOP_NAMES[orderingSlug] || orderingSlug} — ${d} — rostered ${r.start ? formatMelbourneTimeOf(r.start) : "?"} to ${r.finish ? formatMelbourneTimeOf(r.finish) : "?"}, no clock-in found`
          );
        }
      } catch (err) {
        lines.push(`  (${ALL_SHOP_NAMES[orderingSlug] || orderingSlug} ${d}: error — ${err.message})`);
      }
    }
  }

  if (!anyFound) lines.push("Nobody rostered is missing a clock-in in this range.");
  return lines.join("\n");
}

// Who was on shift at a given Melbourne-local date+time — a past day reads
// the saved snapshot (excluding no-clock-out shifts, since without a finish
// time there's no way to know if they were still on at that moment); today
// is always live, raw Tanda shift data (not fetchLabourDataForShops, which
// only gives totals), since an in-progress shift (finish null) still counts
// as "on" right now.
async function getStaffOnShift({ date, time, shops }) {
  if (!DATE_RE.test(date)) return "Invalid date — use YYYY-MM-DD.";
  if (!/^\d{2}:\d{2}$/.test(time || "")) return "Invalid time — use HH:MM, 24-hour, Melbourne local.";
  const resolvedShops = resolveShops(shops);
  const todayStr = todayMelbourneStr();
  if (date > todayStr) return "That's a future date — nothing to report yet.";

  const [hh, mm] = time.split(":").map(Number);
  const { startUtc } = melbourneDayRangeUtc(date);
  const targetTs = Math.floor(startUtc.getTime() / 1000) + hh * 3600 + mm * 60;

  const onShift = [];
  const lines = [`WHO WAS ON SHIFT — ${date} ${time} (Melbourne time)`, ""];
  const reassignments = getStaffReassignmentMap(db);
  const reportingShopsForNote = resolvedShops.map(toReportingSlug);
  const relevantReassignments = getStaffReassignments(db).filter((r) => reportingShopsForNote.includes(r.reassigned_shop_slug));
  if (relevantReassignments.length) {
    lines.push(
      `(Note: ${relevantReassignments.map((r) => r.user_name).join(", ")} reassigned — matched to their reassigned shop here, not their Tanda department.)`,
      ""
    );
  }

  if (date < todayStr) {
    const reportingShops = resolvedShops.map(toReportingSlug);
    for (const r of readTandaShiftsSaved(db, reportingShops, date, date)) {
      if (r.no_clock_out) continue;
      if (r.start_ts <= targetTs && targetTs < r.finish_ts) {
        onShift.push({ name: r.user_name, shop: fromReportingSlug(r.shop_slug), start: r.start_ts, finish: r.finish_ts });
      }
    }
  } else {
    for (const orderingSlug of resolvedShops) {
      const reportingSlug = toReportingSlug(orderingSlug);
      const config = SHOP_INTEGRATIONS[reportingSlug];
      if (!config) continue;
      try {
        const [deptIds, shifts, users] = await Promise.all([
          fetchTandaDepartmentIds(config.tandaLocationId),
          fetchTandaShifts(date),
          fetchTandaUsers(),
        ]);
        const userNames = {};
        users.forEach((u) => (userNames[u.id] = (u.name || "").trim() || `Employee #${u.id}`));
        for (const s of shifts) {
          if (!shiftBelongsToShop(s.user_id, s.department_id, reportingSlug, deptIds, reassignments) || !s.start) continue;
          if (s.start <= targetTs && (!s.finish || targetTs < s.finish)) {
            onShift.push({ name: userNames[s.user_id], shop: orderingSlug, start: s.start, finish: s.finish });
          }
        }
      } catch (err) {
        lines.push(`(${ALL_SHOP_NAMES[orderingSlug] || orderingSlug}: ${err.message})`);
      }
    }
  }

  if (onShift.length === 0) {
    lines.push("Nobody found on shift at that time (a shift with no clock-out that day is excluded here, since it's not known if they were still on).");
  } else {
    for (const s of onShift) {
      lines.push(`  ${s.name} — ${ALL_SHOP_NAMES[s.shop] || s.shop} — ${formatMelbourneTimeOf(s.start)} to ${s.finish ? formatMelbourneTimeOf(s.finish) : "now (still clocked in)"}`);
    }
  }
  return lines.join("\n");
}

// Today only: labour cost/hours actually worked so far (live) vs the full
// day's ROSTERED hours (Tanda's /schedules — the planned roster, distinct
// from /shifts which is actual worked time), with labour % against sales
// so far. Tanda's schedule data has no $ cost field, so a rostered $ figure
// is deliberately not shown (would have to be estimated/guessed) — only
// rostered hours are reported, stated as such rather than silently omitted.
async function getTodaysLabourProgress({ shops }) {
  const resolvedShops = resolveShops(shops);
  const todayStr = todayMelbourneStr();
  const lines = [`TODAY'S LABOUR PROGRESS — ${todayStr} (Melbourne time)`, ""];

  for (const orderingSlug of resolvedShops) {
    const reportingSlug = toReportingSlug(orderingSlug);
    const config = SHOP_INTEGRATIONS[reportingSlug];
    const shopName = ALL_SHOP_NAMES[orderingSlug] || orderingSlug;
    if (!config) {
      lines.push(`${shopName}: not connected to Square/Tanda`, "");
      continue;
    }

    let workedHours = 0;
    let workedCostCents = 0;
    let reassignmentNotesForShop = [];
    try {
      const live = await fetchLabourDataForShops(db, [reportingSlug], todayStr, todayStr);
      workedHours = live.rows.reduce((s, r) => s + r.hours, 0);
      workedCostCents = Math.round((live.costToday[reportingSlug] || 0) * 100);
      reassignmentNotesForShop = live.reassignmentNotes || [];
    } catch (err) {
      lines.push(`${shopName}: worked-so-far error — ${err.message}`, "");
      continue;
    }

    let rosteredHours = 0;
    let rosteredError = null;
    try {
      const reassignments = getStaffReassignmentMap(db);
      const [deptIds, schedules] = await Promise.all([fetchTandaDepartmentIds(config.tandaLocationId), fetchTandaSchedules(todayStr)]);
      for (const s of schedules) {
        if (!shiftBelongsToShop(s.user_id, s.department_id, reportingSlug, deptIds, reassignments) || !s.start || !s.finish) continue;
        const unpaidBreakMinutes = (s.breaks || []).filter((b) => b.paid === false).reduce((sum, b) => sum + (Number(b.length) || 0), 0);
        rosteredHours += Math.max((s.finish - s.start) / 3600 - unpaidBreakMinutes / 60, 0);
      }
    } catch (err) {
      rosteredError = err.message;
    }

    let salesSoFarCents = 0;
    let salesError = null;
    try {
      const { startUtc } = melbourneDayRangeUtc(todayStr);
      const orders = await fetchSquareOrders(config.squareTokenEnvVar, config.squareLocationId, startUtc, new Date());
      salesSoFarCents = orders.reduce((s, o) => s + (o.total_money?.amount || 0), 0);
    } catch (err) {
      salesError = err.message;
    }

    const pctSoFar = salesSoFarCents > 0 ? `${((workedCostCents / salesSoFarCents) * 100).toFixed(1)}%` : "n/a (no sales recorded yet today)";

    lines.push(`${shopName}:`);
    lines.push(`  Worked so far: ${workedHours.toFixed(2)} hrs, ${formatMoney(workedCostCents / 100)} wage — labour % vs sales so far: ${pctSoFar}`);
    lines.push(
      rosteredError
        ? `  Rostered for full day: error — ${rosteredError}`
        : `  Rostered for full day: ${rosteredHours.toFixed(2)} hrs (Tanda's roster data has no $ cost field — a rostered $ figure isn't available, only hours)`
    );
    lines.push(salesError ? `  Sales so far: error — ${salesError}` : `  Sales so far: ${formatMoney(salesSoFarCents / 100)}`);
    for (const n of reassignmentNotesForShop) lines.push(`  (Note: ${n})`);
    lines.push("");
  }

  return withCurrency(lines.join("\n"));
}

// ---------- Invoices (what a shop was charged by the central kitchen) ----------

function queryInvoiceWeeksByCategory(shops, start, end, category) {
  const shopRows = db
    .prepare("SELECT id, slug, name FROM users WHERE role = 'shop'")
    .all()
    .filter((s) => shops.includes(s.slug));

  const weeks = [];
  const lastWeekStart = mondayOnOrBefore(end);
  const categoryClause = category && category !== "all" ? "AND c.slug = ?" : "";
  for (let weekStart = mondayOnOrBefore(start); weekStart <= lastWeekStart; weekStart = addDaysISO(weekStart, 7)) {
    const weekEnd = addDaysISO(weekStart, 6);
    for (const shop of shopRows) {
      const params = [shop.id, weekStart, weekEnd];
      if (category && category !== "all") params.push(category);
      const itemRows = db
        .prepare(
          `SELECT oi.name, oi.unit, SUM(oi.quantity) AS quantity, MAX(i.price) AS price
           FROM order_items oi
           JOIN orders o ON o.id = oi.order_id
           LEFT JOIN items i ON i.id = oi.item_id
           LEFT JOIN categories c ON c.id = i.category_id
           WHERE o.shop_id = ? AND o.delivery_date BETWEEN ? AND ? AND oi.item_id IS NOT NULL ${categoryClause}
           GROUP BY oi.name, oi.unit
           ORDER BY oi.name`
        )
        .all(...params);
      if (itemRows.length === 0) continue;

      const items = itemRows.map((r) => ({ name: r.name, unit: r.unit, quantity: r.quantity, price: r.price }));
      const total = items.reduce((s, it) => s + (it.price !== null ? it.price * it.quantity : 0), 0);
      const hasUnpriced = items.some((it) => it.price === null);
      const sentRow = db.prepare("SELECT sent_at FROM invoice_log WHERE week_start_date = ? AND shop_id = ?").get(weekStart, shop.id);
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
  return weeks;
}

function searchInvoices({ shops, start, end, category }) {
  if (!validDateRange(start, end)) return "Invalid date range — start must be <= end, both YYYY-MM-DD.";
  const resolvedShops = resolveShops(shops);
  const cat = ["food", "paper", "cans", "all"].includes(category) ? category : "all";

  const invoices =
    cat === "all"
      ? buildInvoiceSearchPart(db, { shops: resolvedShops, start, end, rank: false, rankOrder: "desc" })
      : { weeks: queryInvoiceWeeksByCategory(resolvedShops, start, end, cat), rank: false, rankOrder: "desc" };

  const header = `(category: ${cat === "all" ? "all (food + paper + grab n go combined)" : cat}; "sent" reflects the whole week's invoice bundle, not per-category)`;
  return [header, "", withCurrency(formatInvoicePart(invoices))].join("\n");
}

// ---------- Del Re (separate wholesale supplier) ----------

function searchDelreOrders({ shops, start, end }) {
  if (!validDateRange(start, end)) return "Invalid date range — start must be <= end, both YYYY-MM-DD.";
  const resolvedShops = resolveShops(shops);
  const placeholders = resolvedShops.map(() => "?").join(",");
  // created_at is UTC; filter and show on the Melbourne calendar day (AEST/AEDT).
  const melb = (createdAt) => {
    const d = new Date(String(createdAt).replace(" ", "T") + "Z");
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-CA", {
        timeZone: "Australia/Melbourne",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      })
        .formatToParts(d)
        .map((p) => [p.type, p.value])
    );
    return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
  };
  const orders = db
    .prepare(
      `SELECT o.id, o.created_at, o.submitted_by, o.extra_notes, u.slug AS shop_slug, u.name AS shop_name
       FROM delre_orders o
       JOIN users u ON u.id = o.shop_id
       WHERE u.slug IN (${placeholders}) AND o.created_at >= date(?, '-1 day') AND o.created_at < date(?, '+2 days')
       ORDER BY o.created_at DESC`
    )
    .all(...resolvedShops, start, end)
    .map((o) => ({ ...o, created_local: melb(o.created_at) }))
    .filter((o) => o.created_local.slice(0, 10) >= start && o.created_local.slice(0, 10) <= end);

  if (orders.length === 0) return `No Del Re orders found for ${resolvedShops.join(", ")} between ${start} and ${end}.`;

  const getItems = db.prepare(
    `SELECT oi.name, oi.category, oi.par_level, oi.current_stock, oi.quantity
     FROM delre_order_items oi
     WHERE oi.order_id = ?
     ORDER BY oi.id`
  );
  const fmt = (n) => (n === null || n === undefined ? "?" : Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100));

  const lines = [
    `DEL RE ORDERS (separate wholesale supplier, no $ pricing tracked) — ${start} to ${end}`,
    `Each line: item — on hand / par → ordered. Order = par − on hand, rounded up; uncounted items are never ordered.`,
    "",
  ];
  for (const o of orders) {
    lines.push(`${o.shop_name} — submitted ${o.created_local} (Melbourne)${o.submitted_by ? ` by ${o.submitted_by}` : ""}`);
    const items = getItems.all(o.id);
    const ordered = items.filter((i) => i.quantity > 0);
    const counted = items.filter((i) => i.current_stock !== null && i.quantity === 0);
    const notCounted = items.filter((i) => i.current_stock === null);
    lines.push(ordered.length ? "  Ordered:" : "  Ordered: nothing from the list");
    for (const i of ordered) {
      lines.push(`    ${i.name}${i.category ? ` [${i.category}]` : ""} — on hand ${fmt(i.current_stock)}${i.par_level !== null ? ` / par ${fmt(i.par_level)}` : ""} → ordered ${i.quantity}`);
    }
    if (counted.length) {
      lines.push(`  Counted, at or above par (not ordered): ${counted.map((i) => `${i.name} (${fmt(i.current_stock)}${i.par_level !== null ? `/${fmt(i.par_level)}` : ""})`).join(", ")}`);
    }
    if (notCounted.length) lines.push(`  Not counted: ${notCounted.map((i) => i.name).join(", ")}`);
    if (o.extra_notes) lines.push(`  Other (free text): ${o.extra_notes.split(/\r?\n/).join("; ")}`);
    lines.push("");
  }
  return lines.join("\n");
}

// ---------- Kitchen orders (raw quantities ordered, not $ invoiced) ----------

function searchKitchenOrders({ shops, start, end, category, limit, offset }) {
  if (!validDateRange(start, end)) return "Invalid date range — start must be <= end, both YYYY-MM-DD.";
  const resolvedShops = resolveShops(shops);
  const cat = ["food", "paper", "cans", "all"].includes(category) ? category : "all";
  const placeholders = resolvedShops.map(() => "?").join(",");
  const categoryClause = cat !== "all" ? "AND c.slug = ?" : "";
  const params = [...resolvedShops, start, end];
  if (cat !== "all") params.push(cat);

  const rows = db
    .prepare(
      `SELECT o.delivery_date, u.slug AS shop_slug, u.name AS shop_name, oi.name, oi.unit, oi.quantity, c.name AS category_name
       FROM order_items oi
       JOIN orders o ON o.id = oi.order_id
       JOIN users u ON u.id = o.shop_id
       LEFT JOIN items i ON i.id = oi.item_id
       LEFT JOIN categories c ON c.id = i.category_id
       WHERE u.slug IN (${placeholders}) AND o.delivery_date >= ? AND o.delivery_date <= ? AND oi.item_id IS NOT NULL ${categoryClause}
       ORDER BY o.delivery_date, u.slug, oi.name`
    )
    .all(...params);

  if (rows.length === 0) return `No kitchen orders found for the given shops/range/category (${cat}).`;

  const p = paginate(rows, limit, offset);
  const lines = [`KITCHEN ORDERS (raw quantities ordered — category: ${cat}) — ${start} to ${end}`, ""];
  for (const r of p.page) {
    lines.push(`  ${r.delivery_date} — ${r.shop_name} — ${r.quantity} ${r.unit} ${r.name} (${r.category_name || "uncategorized"})`);
  }
  lines.push(paginationFooter(p));
  return lines.join("\n");
}

// ---------- Stock checks ----------

function searchStockChecks({ shops, start, end }) {
  if (!validDateRange(start, end)) return "Invalid date range — start must be <= end, both YYYY-MM-DD.";
  const resolvedShops = resolveShops(shops);
  const placeholders = resolvedShops.map(() => "?").join(",");
  const checks = db
    .prepare(
      `SELECT * FROM stock_checks WHERE shop_slug IN (${placeholders}) AND check_date >= ? AND check_date <= ? ORDER BY check_date DESC`
    )
    .all(...resolvedShops, start, end);

  if (checks.length === 0) return `No stock checks found for the given shops/range (only Essendon has a checklist set up so far).`;

  const getEntries = db.prepare(
    `SELECT name, par_level, par_unit, current_stock, shortfall FROM stock_check_entries WHERE stock_check_id = ? ORDER BY id`
  );

  const lines = [`STOCK CHECKS — ${start} to ${end}`, ""];
  for (const c of checks) {
    lines.push(`${ALL_SHOP_NAMES[c.shop_slug] || c.shop_slug} — ${c.check_date} (submitted by ${c.submitted_by || "unknown"})`);
    const entries = getEntries.all(c.id);
    const short = entries.filter((e) => e.shortfall > 0);
    if (short.length === 0) {
      lines.push(`    Nothing needed from the back that day.`);
    } else {
      for (const e of short) {
        lines.push(`    ${e.name}: grab ${e.shortfall} ${e.par_unit} (had ${e.current_stock}, par ${e.par_level})`);
      }
    }
    if (c.notes) lines.push(`    Notes: ${c.notes}`);
    lines.push("");
  }
  return lines.join("\n");
}

// ---------- General hub search ----------

function searchSupplierProducts(query) {
  return db
    .prepare(
      `SELECT i.name, i.unit, i.price, u.name AS shop_name, c.name AS category
       FROM items i
       LEFT JOIN users u ON u.id = i.shop_id
       LEFT JOIN categories c ON c.id = i.category_id
       WHERE i.active = 1 AND i.name LIKE ?
       ORDER BY i.name
       LIMIT 50`
    )
    .all(`%${query}%`);
}

function formatProductRow(r) {
  const price = r.price !== null && r.price !== undefined ? formatMoney(r.price) : "no price set";
  const scope = r.shop_name ? r.shop_name : "all shops";
  return `${r.name} — ${price} per ${r.unit} (${r.category || "uncategorized"}; ${scope})`;
}

// ---------- Read-only arbitrary SQL ----------

let readonlyDb = null;
function getReadonlyDb() {
  if (!readonlyDb) {
    readonlyDb = new Database(dbPath, { readonly: true, fileMustExist: true });
  }
  return readonlyDb;
}

function isSafeReadOnlySql(sql) {
  const trimmed = sql.trim().replace(/;+\s*$/, "");
  if (trimmed.includes(";")) return false; // no stacked statements
  if (!/^(select|pragma)\s/i.test(trimmed)) return false;
  if (/\b(insert|update|delete|drop|alter|create|attach|detach|vacuum|replace|reindex)\b/i.test(trimmed)) return false;
  return true;
}

const TABLE_LIST = [
  "users",
  "categories",
  "items",
  "orders",
  "order_items",
  "shop_item_pars",
  "invoice_log",
  "delre_categories",
  "delre_items",
  "delre_orders",
  "delre_order_items",
  "shop_sales_targets",
  "daily_report_log",
  "labour_adjustments",
  "sales_adjustments",
  "cookie_bake_targets",
  "cookie_bake_log",
  "shop_float_settings",
  "eod_cash_sheets",
  "eod_cash_report_log",
  "daily_shop_snapshots",
  "catering_orders_manual",
  "staff_pins",
  "stock_checklist_items",
  "stock_checks",
  "stock_check_entries",
];

// ---------- MCP server ----------

function getServer() {
  const server = new McpServer({ name: "qtr-kitchen-hub", version: "2.0.0" }, { capabilities: {} });

  server.registerTool(
    "list_data_sources",
    {
      description:
        "Lists every data source and tool available on this QTR Kitchen Hub connector, so you know what's available before searching. Always read-only.",
      inputSchema: {},
    },
    async () => ({
      content: [
        {
          type: "text",
          text: [
            "QTR KITCHEN HUB — available read-only data sources:",
            "",
            "SHOPS: essendon, highpoint, mooneeponds (= Quarter Two, display name used elsewhere), melbournecentral.",
            "melbournecentral has no Square/Tanda connection (no sales/labour/report data), but has invoices/orders/EOD cash like the others.",
            "",
            "- search_square_sales: sales totals/by shop/by day/by hour/by item/top sellers. essendon/highpoint/mooneeponds only. Past dates are instant (saved nightly snapshot store), today is live. Pass itemNameContains to count units sold of a product group instead of whole-order totals — e.g. for Grab n Go, use [\"gng\",\"chia\",\"oats\",\"yoghurt\",\"yogurt\",\"granola\",\"protein\"]: Highpoint's POS names it \"GNG combo\"/\"GNG cans\", while Essendon's POS names individual flavors (\"Vanilla protein oats\", \"Blueberry protein chia pudding\", etc) — confirmed against real data, use both keyword sets together for full coverage across shops. Essendon's Grab n Go items were renamed \"[Flavor] [type]\" -> \"[Flavor] protein [type]\" on 2 Dec 2026 (Highpoint partway through the same rename); groupBy \"item\"/\"top_sellers\" already collapses known old/new name pairs into one row (see ITEM_NAME_ALIASES) so a trend isn't split by the rename — tell Joel if you spot an unaliased rename so it can be added. itemNameContains + groupBy hour works too — gives which hour sells the most of that item group, per shop. Per-shop totals also break out Uber Eats orders placed through Square (confirmed live at Essendon via the Square<->Uber Eats integration — a shop with no such link just shows 0) and QTR Order Ahead app orders — both already included in net sales, just shown separately too; groupBy \"day\" shows both per shop per day (saved in square_daily_totals.uber_eats_* / order_ahead_*).",
            "- search_square_refunds: refunds by shop/date range — always live (not in the snapshot store).",
            "- search_square_transactions: itemised list of every Square transaction in a shop/date range (time, total, items, discount, payment type + channel, e.g. \"Card · Order Ahead\", \"Uber Eats payment\", \"Cash · In-store\"). Pass channel=\"order_ahead\" (or uber/pos/other) to filter by channel. Past dates are instant (saved in square_transactions by the nightly snapshot job, which stores a channel column), today is live.",
            "- square_uber_item_sales (query_database table, not its own tool): per-shop per-day item sales via Uber Eats only (item_name, variation_name, quantity, net_revenue_cents) — from UBER_EATS_TRACKING_START_DATE onward. Sum/sort this over a date range to answer \"what sells best/worst on Uber Eats at X\" — query_database can do that directly.",
            "- search_labour: who worked, hours, labour cost (wage + super), labour % (same definition as the daily report). Always names no-clock-out and unapproved shifts, not just counts them. Prefer employeeId over employeeName (names can collide, e.g. two Alexes — handled by listing each separately). Past dates instant (saved store), today live. groupBy hour excludes today.",
            "- get_staff_on_shift: who was working at a specific shop/date/time, from real shift start/finish times.",
            "- get_todays_labour_progress: today only — hours/cost worked so far vs full-day rostered hours (Tanda's schedule has no $ cost, so rostered is hours-only), labour % vs sales so far.",
            "- get_roster: who's rostered/scheduled on any date — past, today, or future (as far as it's been published).",
            "- get_staff_pay_rate: a staff member's base hourly rate from Tanda (refreshed weekly), loose name match. No standalone weekend/public-holiday rate exists in Tanda — a specific worked shift's actual penalty-adjusted cost is in search_labour instead.",
            "- get_loyalty_program: Square Loyalty, Essendon only (a program-less shop is reported explicitly, never as zero) — member count, top regulars by lifetime points, points earned/spent-on-rewards/rewards-redeemed over a date range. Never includes phone numbers.",
            "- search_no_shows: flags anyone rostered who hasn't clocked in — today (once their start time's passed) or a past range.",
            "- search_invoices: what a shop was charged by the central kitchen (food/paper goods/grab n go), by week.",
            "- search_kitchen_orders: raw quantities a shop ordered from the central kitchen (not the $ invoice view).",
            "- search_delre_orders: Del Re orders (separate wholesale supplier): on-hand counts, pars and quantities ordered per item (no $ pricing tracked).",
            "- search_stock_checks: par levels, current stock counted, and shortfalls — Essendon only so far.",
            "- search_catering: catering/event orders (manual + Square checkout), by event date.",
            "- search_eod_cash: daily till reconciliation (cash/EFTPOS/Uber sales, discrepancies) per shop.",
            "- search_daily_reports: saved daily COGS %/labour %/prime cost %/vs-target performance snapshots.",
            "- get_cogs: Joel's own per-item cost-of-goods figures, per shop (static, not time-series).",
            "- search_supplier_products / search_hub: the kitchen's internal ordering catalog (name, unit, price).",
            "- get_recipes / get_branding_info: not loaded yet, always return a placeholder.",
            "- query_database: arbitrary read-only SELECT (or PRAGMA table_info) against a true read-only DB connection, for anything not covered above. Tables: " +
              TABLE_LIST.join(", "),
            "",
            "All dates are Melbourne local (YYYY-MM-DD). All money is returned with currency (AUD). Large results are paginated via limit/offset.",
          ].join("\n"),
        },
      ],
    })
  );

  server.registerTool(
    "search_square_sales",
    {
      description:
        "Search Square sales: net sales, transaction counts, discounts, or — if itemNameContains is given — units SOLD and revenue of just matching products (e.g. \"how many Grab n Go sold today at Highpoint\" -> itemNameContains: [\"gng\",\"chia\",\"oats\",\"yoghurt\",\"yogurt\",\"granola\"]). Totals, by shop, by day (with each shop's Uber Eats and QTR Order Ahead net sales + order count per day), by hour of day, or by item (top sellers). POS item names differ PER SHOP, not just from the kitchen catalog — e.g. Highpoint sells Grab n Go as \"GNG combo\"/\"GNG cans\" while Essendon sells individual flavors (\"Oats vanilla\", \"Chia blueberry\"), so itemNameContains should include every naming variant across shops, not just one. Read-only.",
      inputSchema: {
        shops: shopsField,
        start: startField,
        end: endField,
        groupBy: z
          .enum(["total", "shop", "day", "hour", "item", "top_sellers"])
          .optional()
          .describe(
            "How to break down the result (default: total). With itemNameContains, groupBy \"hour\" answers things like \"which hour sells the most grab n go cans at each shop\" — per-shop, hour-of-day breakdown of just the matching items."
          ),
        itemNameContains: z
          .array(z.string())
          .optional()
          .describe(
            "Only count line items whose Square product name contains ANY of these (case-insensitive substrings) — e.g. [\"gng\",\"chia\",\"oats\",\"yoghurt\",\"yogurt\",\"granola\"] for Grab n Go (covers both Highpoint's \"GNG\" naming and Essendon's per-flavor naming). Omit to cover all sales."
          ),
        limit: limitField,
        offset: offsetField,
      },
    },
    async (args) => ({ content: [{ type: "text", text: await searchSquareSales(args) }] })
  );

  server.registerTool(
    "search_square_refunds",
    {
      description: "Search Square refunds by shop and date range — amount, status, reason. Read-only.",
      inputSchema: { shops: shopsField, start: startField, end: endField, limit: limitField, offset: offsetField },
    },
    async (args) => ({ content: [{ type: "text", text: await searchSquareRefunds(args) }] })
  );

  server.registerTool(
    "search_square_transactions",
    {
      description:
        "Itemised Square transaction lookup — every individual order in a shop/date range (including today, live), each with its time, total, line items, discount, and payment type plus sales channel, e.g. \"Card · Order Ahead\", \"Cash · In-store\", \"Uber Eats payment\" (an Uber Eats order is labelled by that, not by a Square tender, since Uber pays the shop). Channels: Order Ahead (QTR Order Ahead app, shown with its order number), Uber Eats, In-store (Square register), Other. Filter with channel=\"order_ahead\" for just Order Ahead orders. Past dates are instant (saved snapshot store), today is live from Square. For just a day's or range's Uber Eats / Order Ahead total and order count, use search_square_sales instead (reads the saved daily totals). Read-only.",
      inputSchema: {
        shops: shopsField,
        start: startField,
        end: endField,
        paymentType: z
          .string()
          .optional()
          .describe('Filter to transactions whose payment type contains this (case-insensitive) — e.g. "uber" for Uber Eats only, "card", "cash". Omit for all.'),
        channel: z
          .string()
          .optional()
          .describe(
            'Filter to one sales channel: "order_ahead" (QTR Order Ahead app), "uber" (Uber Eats), "pos" (in-store register) or "other". Omit for all. Combine with shops/start/end for e.g. "Order Ahead sales at Essendon last week".'
          ),
        limit: limitField,
        offset: offsetField,
      },
    },
    async (args) => ({ content: [{ type: "text", text: await searchSquareTransactions(args) }] })
  );

  server.registerTool(
    "search_labour",
    {
      description:
        "Search rosters/labour: who worked, hours, labour cost (wage and wage+super) and labour % (wage/net sales — same definition as the daily report), by shop/date range. Always names (not just counts) any shift with no clock-out, and lists any unapproved shift. groupBy employee/day/shop/none groups hours per that dimension and appends a daily labour cost+% breakdown; groupBy hour gives labour cost per hour of the day (e.g. 4-5pm) for the historical part of the range — today excluded there (no live hourly breakdown from Tanda). Prefer employeeId over employeeName — a name can match more than one person (e.g. two Alexes); if it does, each person is listed separately rather than combined. Past dates are instant (saved snapshot store); today is always live. Read-only.",
      inputSchema: {
        shops: shopsField,
        start: startField,
        end: endField,
        groupBy: z.enum(["employee", "day", "shop", "hour", "none"]).optional().describe("Default: employee"),
        employeeId: z.number().int().optional().describe("Tanda user ID — exact match, no ambiguity. Preferred over employeeName."),
        employeeIds: z.array(z.number().int()).optional().describe("Multiple Tanda user IDs, each shown separately"),
        employeeName: z.string().optional().describe("Filter to employees whose name contains this text — if it matches 2+ people, each is shown separately, not combined"),
        limit: limitField,
        offset: offsetField,
      },
    },
    async (args) => ({ content: [{ type: "text", text: await searchLabour(args) }] })
  );

  server.registerTool(
    "get_staff_on_shift",
    {
      description: "Who was working at a given shop/date/time, using actual Tanda shift start/finish times in Melbourne time. Read-only.",
      inputSchema: {
        shops: shopsField,
        date: z.string().regex(DATE_RE).describe("YYYY-MM-DD, Melbourne local"),
        time: z.string().regex(/^\d{2}:\d{2}$/).describe("HH:MM, 24-hour, Melbourne local — e.g. 16:30 for 4:30pm"),
      },
    },
    async (args) => ({ content: [{ type: "text", text: await getStaffOnShift(args) }] })
  );

  server.registerTool(
    "get_roster",
    {
      description:
        "Who's rostered (scheduled) on a given date — past, today, or future (as far ahead as the roster's been published; an unpublished future date just returns nothing, not an error). No $ cost available for rostered time, only hours/times. Read-only.",
      inputSchema: { shops: shopsField, date: z.string().regex(DATE_RE).describe("YYYY-MM-DD, Melbourne local") },
    },
    async (args) => ({ content: [{ type: "text", text: await getRoster(args) }] })
  );

  server.registerTool(
    "search_no_shows",
    {
      description:
        "Flags anyone rostered who hasn't clocked in — for today, only once their rostered start time has passed; for a past range, anyone rostered with no matching actual shift that day at all. Defaults to today if no range given. Read-only.",
      inputSchema: {
        shops: shopsField,
        start: z.string().regex(DATE_RE).optional().describe("Default: today"),
        end: z.string().regex(DATE_RE).optional().describe("Default: same as start"),
      },
    },
    async (args) => ({ content: [{ type: "text", text: await searchNoShows(args) }] })
  );

  server.registerTool(
    "get_staff_pay_rate",
    {
      description:
        "A staff member's base hourly pay rate, from Tanda (refreshed about weekly) — matches loosely on name (e.g. \"Dariia\" finds \"Dariia Rubaniak\"). Tanda doesn't expose a flat weekend/public-holiday rate per person; a worked shift's actual penalty-adjusted cost is in search_labour instead. This connector is admin-only, but never surface pay rates anywhere a staff member might see the answer. Read-only.",
      inputSchema: { name: z.string().describe("Staff member's name or part of it") },
    },
    async ({ name }) => {
      const rows = findPayRateByName(db, name);
      if (rows.length === 0) return { content: [{ type: "text", text: `No staff member matching "${name}" found in the saved pay rates.` }] };
      const lines = rows.map(
        (r) =>
          `${r.user_name}: ${r.hourly_rate_cents !== null ? formatMoney(r.hourly_rate_cents / 100) + "/hr" : "no rate on file"}${r.active ? "" : " (inactive)"}`
      );
      return { content: [{ type: "text", text: lines.join("\n") }] };
    }
  );

  server.registerTool(
    "get_loyalty_program",
    {
      description:
        "Square Loyalty — currently Essendon only. A shop with no program yet is reported explicitly (\"no program yet\"), never as zero. Gives: member count, points earned/spent-on-rewards/rewards-actually-redeemed over a date range (default last 7 days), new members in that range, and the top N regulars by lifetime points (name, lifetime points, balance, last visit — never phone numbers, which aren't exposed by any tool). Past dates are from the saved nightly snapshot; today isn't included yet (saves tonight). Read-only.",
      inputSchema: {
        shops: shopsField,
        start: z.string().regex(DATE_RE).optional().describe("Default: 6 days before end"),
        end: z.string().regex(DATE_RE).optional().describe("Default: today"),
        topRegulars: z.number().int().min(1).max(50).optional().describe("How many top regulars to list by lifetime points (default 10)"),
      },
    },
    async (args) => ({ content: [{ type: "text", text: await getLoyaltyProgramInfo(args) }] })
  );

  server.registerTool(
    "get_todays_labour_progress",
    {
      description:
        "For today only: labour hours/cost worked so far (live) vs the full day's rostered hours (Tanda's roster/schedule, not a $ figure — Tanda doesn't cost rostered shifts), plus labour % against sales so far. Read-only.",
      inputSchema: { shops: shopsField },
    },
    async (args) => ({ content: [{ type: "text", text: await getTodaysLabourProgress(args) }] })
  );

  server.registerTool(
    "search_invoices",
    {
      description:
        "Search what a shop was CHARGED by the central kitchen for its weekly food/paper-goods/grab-n-go orders — item quantities, prices, weekly totals, whether sent. Filterable by shop, date range, and category. Read-only.",
      inputSchema: {
        shops: shopsField,
        start: startField,
        end: endField,
        category: z.enum(["food", "paper", "cans", "all"]).optional().describe("cans = Grab n Go. Default: all"),
      },
    },
    async (args) => ({ content: [{ type: "text", text: searchInvoices(args) }] })
  );

  server.registerTool(
    "search_kitchen_orders",
    {
      description:
        "Search the raw quantities a shop ordered from the central kitchen (food/paper/grab n go) — distinct from search_invoices, which shows the $ charged. Read-only.",
      inputSchema: {
        shops: shopsField,
        start: startField,
        end: endField,
        category: z.enum(["food", "paper", "cans", "all"]).optional().describe("cans = Grab n Go. Default: all"),
        limit: limitField,
        offset: offsetField,
      },
    },
    async (args) => ({ content: [{ type: "text", text: searchKitchenOrders(args) }] })
  );

  server.registerTool(
    "search_delre_orders",
    {
      description:
        "Search Del Re orders (a separate wholesale supplier, independent of the central kitchen). For each submission: who submitted it and when, each item's on-hand count, par and quantity ordered, items counted but not needed, items not counted, and free-text extras. Use for questions like \"what did Essendon order from Del Re last week\". No $ pricing is tracked. Read-only.",
      inputSchema: { shops: shopsField, start: startField, end: endField },
    },
    async (args) => ({ content: [{ type: "text", text: searchDelreOrders(args) }] })
  );

  server.registerTool(
    "search_stock_checks",
    {
      description:
        "Search daily stock checks: par level vs current stock counted, and the computed shortfall ('grab X from the back'). Essendon only so far. Read-only.",
      inputSchema: { shops: shopsField, start: startField, end: endField },
    },
    async (args) => ({ content: [{ type: "text", text: searchStockChecks(args) }] })
  );

  server.registerTool(
    "search_catering",
    {
      description:
        "Search catering/event orders (manual WhatsApp/phone/email entries + Square checkout orders) by event date — customer, items, fulfillment, prep quantities. Read-only.",
      inputSchema: { start: startField, end: endField },
    },
    async ({ start, end }) => {
      if (!validDateRange(start, end)) return { content: [{ type: "text", text: "Invalid date range." }] };
      const result = await buildCateringSearchPart(db, { start, end });
      return { content: [{ type: "text", text: withCurrency(formatCateringPart(result)) }] };
    }
  );

  server.registerTool(
    "search_eod_cash",
    {
      description:
        "Search daily EOD cash reconciliation sheets: sheet type (day/night, Quarter Two Fri/Sat only), staff, total till amount, float, total cash amount, cash sales, discrepancy, over-threshold flag, Melt Club Uber total. Filterable by shop/date range/focus metric. Read-only.",
      inputSchema: {
        shops: shopsField,
        start: startField,
        end: endField,
        focusMetric: z
          .enum(["discrepancy", "till_amount", "cash_sales", "cash_amount", "float", "melt_club_uber"])
          .optional()
          .describe("Return just this one figure per sheet instead of the full breakdown"),
      },
    },
    async ({ shops, start, end, focusMetric }) => {
      if (!validDateRange(start, end)) return { content: [{ type: "text", text: "Invalid date range." }] };
      const result = buildCashSearchPart(db, { shops: resolveShops(shops), start, end, focusMetric, rank: false, rankOrder: "desc" });
      return { content: [{ type: "text", text: withCurrency(formatCashPart(result)) }] };
    }
  );

  server.registerTool(
    "search_daily_reports",
    {
      description:
        "Search saved daily performance snapshots: net sales, labour %, COGS %, prime cost %, vs target — a trend over a date range. Only available from whenever snapshots started being saved. Read-only.",
      inputSchema: {
        shops: shopsField,
        start: startField,
        end: endField,
        focusMetric: z
          .enum([
            "net_sales",
            "labour_pct",
            "cogs_pct",
            "prime_cost_pct",
            "labour_hours",
            "labour_cost",
            "transaction_count",
            "avg_spend",
            "discounts",
          ])
          .optional(),
      },
    },
    async ({ shops, start, end, focusMetric }) => {
      if (!validDateRange(start, end)) return { content: [{ type: "text", text: "Invalid date range." }] };
      const result = buildReportSearchPart(db, { shops: resolveShops(shops).map(toReportingSlug), start, end, focusMetric, rank: false, rankOrder: "desc" });
      return { content: [{ type: "text", text: withCurrency(formatReportPart(result)) }] };
    }
  );

  server.registerTool(
    "get_cogs",
    {
      description:
        "Look up Joel's own per-item cost-of-goods (COGS) figures per shop — a static catalog, not a time series, for working out margins or bundle costs. Read-only.",
      inputSchema: { shops: shopsField },
    },
    async ({ shops }) => {
      const result = buildCogsSearchPart({ shops: resolveShops(shops).map(toReportingSlug) });
      return { content: [{ type: "text", text: withCurrency(formatCogsPart(result)) }] };
    }
  );

  server.registerTool(
    "search_supplier_products",
    {
      description:
        "Search QTR's internal product/ordering catalog by name — what each shop orders from the central kitchen, with unit and price. Read-only.",
      inputSchema: { query: z.string().describe("Text to search for in product names, e.g. 'cups' or 'almond milk'") },
    },
    async ({ query }) => {
      const rows = searchSupplierProducts(query);
      const text = rows.length === 0 ? `No supplier products found matching "${query}".` : rows.map(formatProductRow).join("\n");
      return { content: [{ type: "text", text }] };
    }
  );

  server.registerTool(
    "get_recipes",
    {
      description:
        "Look up a QTR recipe or build by name. Not loaded yet — this always returns a placeholder until recipe content is added.",
      inputSchema: { query: z.string().describe("Recipe or item name to look up").optional() },
    },
    async () => ({
      content: [{ type: "text", text: "No recipes have been loaded into this server yet. Ask Joel to add them." }],
    })
  );

  server.registerTool(
    "get_branding_info",
    {
      description:
        "Look up QTR's brand voice, positioning, or visual identity info. Not loaded yet — this always returns a placeholder until branding content is added.",
      inputSchema: { topic: z.string().describe("Branding topic to look up, e.g. 'voice' or 'colors'").optional() },
    },
    async () => ({
      content: [{ type: "text", text: "No branding info has been loaded into this server yet. Ask Joel to add it." }],
    })
  );

  server.registerTool(
    "search_hub",
    {
      description:
        "General search across the QTR Kitchen Hub: the ordering catalog, catering orders (if a date range is given), and COGS item names. For sales, labour, invoices, cash, or stock data, use the dedicated tool instead — see list_data_sources.",
      inputSchema: {
        query: z.string().describe("Free-text search term"),
        start: z.string().regex(DATE_RE).optional().describe("Optional — include catering orders in this event-date range"),
        end: z.string().regex(DATE_RE).optional(),
      },
    },
    async ({ query, start, end }) => {
      const lines = [];
      const products = searchSupplierProducts(query);
      lines.push(products.length > 0 ? `Supplier products matching "${query}":` : `No supplier products matched "${query}".`);
      products.forEach((r) => lines.push(`  - ${formatProductRow(r)}`));

      if (start && end && validDateRange(start, end)) {
        lines.push("", `Catering orders in ${start} to ${end} mentioning "${query}":`);
        const catering = await buildCateringSearchPart(db, { start, end });
        const needle = query.toLowerCase();
        const matches = catering.orders.filter(
          (o) => (o.customer || "").toLowerCase().includes(needle) || o.lineItems.some((li) => li.name.toLowerCase().includes(needle))
        );
        if (matches.length === 0) lines.push("  (none)");
        matches.forEach((o) => lines.push(`  - ${o.eventDate} — ${o.customer || "(no name)"} [${o.source}]`));
      }

      lines.push("", "(For sales, labour, invoices, cash, or stock data, use the dedicated search tool — see list_data_sources.)");
      return { content: [{ type: "text", text: lines.join("\n") }] };
    }
  );

  server.registerTool(
    "query_database",
    {
      description:
        `Run an arbitrary read-only SQL query (SELECT or PRAGMA table_info only — no writes are possible, this runs against a connection opened in SQLite read-only mode) for anything not covered by a dedicated tool. Tables: ${TABLE_LIST.join(", ")}. Use "SELECT name FROM sqlite_master WHERE type='table'" or "PRAGMA table_info(tablename)" to explore the schema. Results are capped at 200 rows.`,
      inputSchema: {
        sql: z.string().describe("A single SELECT or PRAGMA table_info statement"),
        limit: z.number().int().min(1).max(200).optional().describe("Max rows to return (default 100, max 200)"),
      },
    },
    async ({ sql, limit }) => {
      if (!isSafeReadOnlySql(sql)) {
        return {
          content: [
            { type: "text", text: "Only a single read-only SELECT or PRAGMA table_info statement is allowed — no semicolons, no write keywords." },
          ],
        };
      }
      const lim = Math.min(Math.max(Number(limit) || 100, 1), 200);
      try {
        const rodb = getReadonlyDb();
        const rows = rodb.prepare(sql).all();
        const page = rows.slice(0, lim);
        const text =
          page.length === 0
            ? "No rows returned."
            : JSON.stringify(page, null, 2) +
              (rows.length > lim ? `\n\n(${rows.length} rows matched; showing first ${lim})` : `\n\n(${rows.length} row(s))`);
        return { content: [{ type: "text", text }] };
      } catch (err) {
        return { content: [{ type: "text", text: `Query error: ${err.message}` }] };
      }
    }
  );

  return server;
}

function createMcpRouter() {
  const router = express.Router();
  router.use(express.json());
  router.use(requireMcpAuth);

  router.post("/", async (req, res) => {
    const server = getServer();
    try {
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
      res.on("close", () => {
        transport.close();
        server.close();
      });
    } catch (err) {
      console.error("MCP request error:", err);
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
      }
    }
  });

  router.get("/", (req, res) => {
    res.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null });
  });

  router.delete("/", (req, res) => {
    res.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null });
  });

  return router;
}

// getSquareTransactionsData is also used by the hub's Transactions page
// (server.js) so both show the same rows and channel labels.
module.exports = { createMcpRouter, getSquareTransactionsData };
