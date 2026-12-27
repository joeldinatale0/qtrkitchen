const path = require("path");
const fs = require("fs");
const os = require("os");
const zlib = require("zlib");
const { pipeline } = require("stream/promises");
const express = require("express");
const session = require("express-session");
const SqliteStore = require("better-sqlite3-session-store")(session);
const rateLimit = require("express-rate-limit");
const bcrypt = require("bcryptjs");
const nodemailer = require("nodemailer");
const db = require("./db");
const { buildWeeklySummaryPdf } = require("./invoice-pdf");
const { COGS_BY_SHOP } = require("./cogs-data");
const {
  SHOP_INTEGRATIONS,
  buildDailyShopReport,
  formatDailyReportEmail,
  buildCookieSalesReport,
  buildItemSalesSearch,
  formatSalesSearchEmail,
  buildNaturalSearch,
  formatNaturalSearchEmail,
  buildCateringOrders,
  fetchTandaUsers,
  UBER_EATS_TRACKING_START_DATE,
  UBER_ESTIMATED_TAKE_RATE,
  CHANNELS,
  CHANNEL_LABELS,
  normalizeChannel,
  formatPaymentWithChannel,
} = require("./shop-reports");
const { createMcpRouter, getSquareTransactionsData } = require("./mcp-server");
const {
  runNightlySnapshotIfDue,
  runBackfill,
  getBackfillStatus,
  runChannelBackfill,
  getChannelBackfillStatus,
  getDataHealth,
  listSalariedRates,
  setSalariedRate,
  removeSalariedRate,
  getStaffReassignments,
  setStaffReassignment,
  removeStaffReassignment,
  readSquareUberItemSales,
  rebuildReportSnapshots,
  findReportDiscrepancies,
  refreshPayRates,
  runPayRateRefreshIfDue,
  listPayRates,
  findPayRateByName,
  refreshLoyaltyMembers,
  runLoyaltyNightlyIfDue,
  getLoyaltyMemberCount,
  getTopLoyaltyRegulars,
  getLoyaltyActivity,
  listLoyaltyMembers,
} = require("./snapshot-jobs");
const { runLabourAudit, getLabourAuditStatus } = require("./labour-audit");
const delre = require("./delre");

const app = express();
const PORT = process.env.PORT || 3000;

// Keep the server alive even if a background email send throws asynchronously.
process.on("uncaughtException", (err) => {
  console.error("Uncaught exception (ignored, server still running):", err);
});
process.on("unhandledRejection", (reason) => {
  console.error("Unhandled rejection (ignored, server still running):", reason);
});

const EMAIL_TO = process.env.ORDER_EMAIL_TO || "qtrcentralkitchen@gmail.com";
const DAILY_REPORT_EMAIL_TO = process.env.DAILY_REPORT_EMAIL_TO || "thecoffeeqtr@gmail.com";
const ORDER_CUTOFF_HOUR = 14; // 2:00 PM

// Kitchen prep stations, in the order the food order email lists them —
// matches how the kitchen physically works through an order, not the
// shop-facing ordering menu's browsing categories.
const KITCHEN_SECTION_ORDER = ["toasties", "muffins_burgers", "wraps", "baked_goods", "grab_n_go", "juices", "extras"];
const KITCHEN_SECTION_LABELS = {
  toasties: "Toasties",
  muffins_burgers: "Egg Muffins & Burgers",
  wraps: "Wraps",
  baked_goods: "Homemade Baked Goods",
  grab_n_go: "Grab n Go",
  juices: "Juices",
  extras: "Extras",
};

// Roasting Warehouse Order — Essendon and Highpoint only (see db.js for the
// seeded par levels/prices). "order_as_needed" items have par 0: no stock
// count, staff just type how many to add.
const WAREHOUSE_ORDER_SHOPS = ["essendon", "highpoint"];
const WAREHOUSE_CATEGORY_ORDER = ["coffee", "milk", "syrups", "packaging", "biscuits", "order_as_needed"];
const WAREHOUSE_CATEGORY_LABELS = {
  coffee: "Coffee",
  milk: "Milk",
  syrups: "Syrups/Powders/Chai",
  packaging: "Packaging",
  biscuits: "Biscuits",
  order_as_needed: "Order As Needed",
};

// Display-only grouping for the final Order List (and history views) — only
// items actually being ordered show up here, even though every item's
// on-hand count is saved to warehouse_order_entries for the full record.
function groupWarehouseEntriesByCategory(entries) {
  return WAREHOUSE_CATEGORY_ORDER.map((key) => ({
    key,
    label: WAREHOUSE_CATEGORY_LABELS[key],
    entries: entries.filter((e) => e.category === key && e.order_qty > 0),
  })).filter((c) => c.entries.length > 0);
}

function buildWarehouseOrderCopyText(shopName, order, groupedEntries) {
  const lines = [`Roasting Warehouse Order — ${shopName} — ${formatDate(order.order_date)}`];
  if (order.submitted_by) lines.push(`Submitted by: ${order.submitted_by}`);
  lines.push("");
  groupedEntries.forEach((cat) => {
    lines.push(cat.label.toUpperCase());
    cat.entries.forEach((e) => {
      lines.push(`${e.name} x ${e.order_qty} ${e.unit}`);
    });
    lines.push("");
  });
  lines.push(`Subtotal (ex GST): $${(order.subtotal_cents / 100).toFixed(2)}`);
  return lines.join("\n");
}

// Every email in the app sends through Gmail (an App Password on
// qtrcentralkitchen@gmail.com), not Resend — Resend's sandbox mode only
// delivers to one pre-verified address until a domain is verified there,
// which blocked sending reports to a second inbox. Gmail has no such limit.
const GMAIL_USER = process.env.GMAIL_USER || "qtrcentralkitchen@gmail.com";
const mailTransport = process.env.GMAIL_APP_PASSWORD
  ? nodemailer.createTransport({
      service: "gmail",
      auth: { user: GMAIL_USER, pass: process.env.GMAIL_APP_PASSWORD },
    })
  : null;

async function sendEmail({ to, subject, text, attachments }) {
  if (!mailTransport) throw new Error("GMAIL_APP_PASSWORD is missing");
  await mailTransport.sendMail({
    from: `QTR Kitchen Ordering <${GMAIL_USER}>`,
    to,
    subject,
    text,
    // `path` streams the attachment straight off disk (nodemailer reads it
    // in chunks) instead of holding the whole file as a base64 string in
    // memory — needed once attachments (the daily db backup) can be large.
    attachments: (attachments || []).map((a) =>
      a.path
        ? { filename: a.filename, path: a.path }
        : { filename: a.filename, content: a.content, encoding: "base64" }
    ),
  });
}

// Orders are due by 2:00 PM Melbourne time each day for next-day delivery.
function isLateSubmission() {
  const parts = new Intl.DateTimeFormat("en-AU", {
    timeZone: "Australia/Melbourne",
    hourCycle: "h23",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(new Date());
  const hour = Number(parts.find((p) => p.type === "hour").value);
  const minute = Number(parts.find((p) => p.type === "minute").value);
  return hour * 60 + minute >= ORDER_CUTOFF_HOUR * 60;
}

// Fire-and-forget: never block the order-submit response on email delivery.
// Sent via Resend's HTTPS API (not raw SMTP) since cloud hosts commonly block
// outbound SMTP ports for spam prevention.
function sendOrderEmail(shop, deliveryDateLabel, orderedItems, customNotes, isLate, isEdit, areaLabel, placedBy) {
  if (!process.env.GMAIL_APP_PASSWORD) return;

  // Grouped by kitchen prep station, in KITCHEN_SECTION_ORDER, so the
  // kitchen can work straight down the email station by station instead of
  // hunting through one flat list.
  const bySection = {};
  for (const i of orderedItems) {
    const section = KITCHEN_SECTION_ORDER.includes(i.kitchenSection) ? i.kitchenSection : "extras";
    if (!bySection[section]) bySection[section] = [];
    bySection[section].push(i);
  }

  const lines = [];
  for (const section of KITCHEN_SECTION_ORDER) {
    const items = bySection[section];
    if (!items || !items.length) continue;
    if (lines.length) lines.push("");
    lines.push(`${KITCHEN_SECTION_LABELS[section]}:`);
    items.forEach((i) => lines.push(`  - ${i.quantity} x ${i.name} (${i.unit})`));
  }
  if (customNotes.length) {
    lines.push("", "Custom requests:");
    customNotes.forEach((note) => lines.push(`  - ${note}`));
  }
  if (!orderedItems.length && !customNotes.length) {
    lines.push("  (no items selected)");
  }

  const editNotice = isEdit
    ? "THIS IS AN EDITED ORDER! Disregard the last order for this date — the list below replaces it entirely.\n\n"
    : "";
  const lateNotice = isLate
    ? `This order was submitted after the ${ORDER_CUTOFF_HOUR}:00 cutoff.\n\n`
    : "";
  const label = areaLabel ? `${areaLabel} order` : "New order";
  const placedByLine = placedBy ? `Placed by: ${placedBy}\n\n` : "";
  const text = `${editNotice}${lateNotice}${label} from ${shop.name} for delivery ${deliveryDateLabel}\n\n${placedByLine}${lines.join("\n")}\n`;
  const subjectPrefix = isEdit
    ? "THIS IS AN EDITED ORDER! Disregard the last order — "
    : isLate
    ? "LATE ORDER! "
    : "";
  const subjectArea = areaLabel ? `${areaLabel} order` : "Order";
  const subject = `${subjectPrefix}${subjectArea} from ${shop.name} — delivery ${deliveryDateLabel}`;

  sendEmail({ to: EMAIL_TO, subject, text })
    .then(() => console.log(`Order email sent for ${shop.name}`))
    .catch((err) => console.error("Failed to send order email:", err.message));
}

function melbourneDateString() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Australia/Melbourne",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const get = (type) => parts.find((p) => p.type === type).value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function melbourneHour() {
  const parts = new Intl.DateTimeFormat("en-AU", {
    timeZone: "Australia/Melbourne",
    hourCycle: "h23",
    hour: "2-digit",
  }).formatToParts(new Date());
  return Number(parts.find((p) => p.type === "hour").value);
}

// Emails a compressed copy of the database (as an attachment) once a day, so
// order history survives even if the Render volume is ever lost or
// corrupted. Uses better-sqlite3's safe .backup() rather than reading the
// live file directly, to avoid grabbing an inconsistent snapshot mid-write.
//
// The backup is gzipped and streamed (via nodemailer's `path` attachment,
// not a base64 string in memory) — a year of transaction history made the
// raw .sqlite file large enough that reading it fully into a Buffer and
// base64-encoding it OOM'd this 512MB instance repeatedly. Gmail also caps
// attachments at 25MB, so a backup that's still too big after gzipping is
// skipped (with an alert email) rather than attempted — Render's own daily
// disk snapshots (Dashboard → Disk → Snapshots, 7-day retention) remain the
// backstop for a backup too large to email.
const MAX_BACKUP_EMAIL_BYTES = 18 * 1024 * 1024; // leaves room for MIME base64 inflation under Gmail's 25MB cap

async function sendDailyBackupIfDue() {
  if (!process.env.GMAIL_APP_PASSWORD) return;
  const today = melbourneDateString();
  const already = db.prepare("SELECT 1 FROM backup_log WHERE backup_date = ?").get(today);
  if (already) return;
  if (melbourneHour() < 3) return; // wait for a quiet early-morning window

  const rawPath = path.join(os.tmpdir(), `qtr-backup-${Date.now()}.sqlite`);
  const gzPath = `${rawPath}.gz`;
  try {
    await db.backup(rawPath);
    await pipeline(fs.createReadStream(rawPath), zlib.createGzip(), fs.createWriteStream(gzPath));
    const { size } = fs.statSync(gzPath);

    if (size > MAX_BACKUP_EMAIL_BYTES) {
      await sendEmail({
        to: DAILY_REPORT_EMAIL_TO,
        subject: `Daily backup skipped (too large to email) — ${today}`,
        text: `The database backup for ${today} is ${(size / 1024 / 1024).toFixed(1)}MB compressed, too large to email reliably. It was not sent. Render's own automatic daily disk snapshots (Dashboard → qtrkitchenordering → Disk → Snapshots, 7-day retention) are the current recovery option.`,
      });
      db.prepare("INSERT INTO backup_log (backup_date) VALUES (?)").run(today);
      console.log(`Daily backup skipped for ${today} — ${size} bytes compressed, over the email limit`);
      return;
    }

    await sendEmail({
      to: DAILY_REPORT_EMAIL_TO,
      subject: `Daily backup — ${today}`,
      text: `Automatic daily backup of the QTR Kitchen Ordering database for ${today} (gzip-compressed). Keep this email in case data ever needs to be restored.`,
      attachments: [
        {
          filename: `qtr-kitchen-backup-${today}.sqlite.gz`,
          path: gzPath,
        },
      ],
    });

    db.prepare("INSERT INTO backup_log (backup_date) VALUES (?)").run(today);
    console.log(`Daily backup emailed for ${today} (${size} bytes compressed)`);
  } catch (err) {
    console.error("Daily backup failed:", err.message);
  } finally {
    fs.rm(rawPath, { force: true }, () => {});
    fs.rm(gzPath, { force: true }, () => {});
  }
}

// Shared by the Monday auto-email and the on-demand admin PDF view.
// category: undefined/null = everything (the real combined invoice that
// actually gets emailed/logged); "food" = everything except Paper Goods and
// Grab n Go; "paper" = Paper Goods only; "cans" = Grab n Go only. The
// filtered forms are admin-viewing-only breakdowns — they don't change what's
// actually invoiced/emailed weekly.
function buildWeeklyInvoiceData(shopId, weekStart, weekEnd, category) {
  const categoryClause =
    category === "food"
      ? "AND c.slug != 'paper' AND c.slug != 'cans'"
      : category === "paper"
      ? "AND c.slug = 'paper'"
      : category === "cans"
      ? "AND c.slug = 'cans'"
      : "";
  const dailyRows = db
    .prepare(
      `SELECT o.delivery_date, oi.name, oi.unit, SUM(oi.quantity) AS quantity, MAX(i.price) AS price
       FROM order_items oi
       JOIN orders o ON o.id = oi.order_id
       LEFT JOIN items i ON i.id = oi.item_id
       LEFT JOIN categories c ON c.id = i.category_id
       WHERE o.shop_id = ? AND o.delivery_date BETWEEN ? AND ? AND oi.item_id IS NOT NULL ${categoryClause}
       GROUP BY o.delivery_date, oi.name, oi.unit
       ORDER BY o.delivery_date, oi.name`
    )
    .all(shopId, weekStart, weekEnd);

  const dailyBreakdown = [];
  for (let i = 0; i < 7; i++) {
    const date = addDays(weekStart, i);
    dailyBreakdown.push({
      dateLabel: formatDate(date),
      items: dailyRows
        .filter((r) => r.delivery_date === date)
        .map((r) => ({ name: r.name, unit: r.unit, quantity: r.quantity, price: r.price })),
    });
  }

  const weeklyTotalsMap = {};
  for (const r of dailyRows) {
    const key = `${r.name}|${r.unit}`;
    if (!weeklyTotalsMap[key]) {
      weeklyTotalsMap[key] = { name: r.name, unit: r.unit, quantity: 0, price: r.price };
    }
    weeklyTotalsMap[key].quantity += r.quantity;
  }
  const weeklyTotals = Object.values(weeklyTotalsMap).sort((a, b) => a.name.localeCompare(b.name));

  return { dailyBreakdown, weeklyTotals };
}

async function sendWeeklySummaryIfDue() {
  if (!process.env.GMAIL_APP_PASSWORD) return;
  const today = melbourneDateString();
  const todayDow = new Date(today + "T00:00:00").getDay(); // 0 = Sunday
  if (todayDow !== 0) return;
  if (melbourneHour() < 5) return; // Sunday 5:00 AM Melbourne time

  // The invoiced week runs Monday-Sunday by DELIVERY date: Monday's
  // delivery (from last Sunday's order) through TODAY's own delivery (from
  // yesterday/Saturday's order, already locked in by 5am). A full 7 days.
  // The order placed later today (Sunday, after this invoice goes out) is
  // for tomorrow's Monday delivery, which deliberately falls outside this
  // window — it starts next week's invoice instead, not this one.
  const weekStart = addDays(today, -6);
  const weekEnd = today;

  const shops = db.prepare("SELECT * FROM users WHERE role = 'shop' AND slug != 'melbournecentral'").all();

  for (const shop of shops) {
    const already = db
      .prepare("SELECT 1 FROM invoice_log WHERE week_start_date = ? AND shop_id = ?")
      .get(weekStart, shop.id);
    if (already) continue;

    try {
      // Three separate invoices per shop — Food, Paper Goods, and Grab n Go
      // are different cost categories, so Joel files/reconciles them
      // separately. Skip attaching a category's PDF for a week it had
      // zero items in, rather than sending an empty invoice every week.
      const attachments = [];
      const sections = [];

      const food = buildWeeklyInvoiceData(shop.id, weekStart, weekEnd, "food");
      if (food.weeklyTotals.length > 0) {
        const foodPdf = await buildWeeklySummaryPdf(
          shop,
          formatDate(weekStart),
          formatDate(weekEnd),
          food.dailyBreakdown,
          food.weeklyTotals
        );
        attachments.push({ filename: `weekly-invoice-${shop.slug}-${weekStart}.pdf`, content: foodPdf.toString("base64") });
        sections.push("Food");
      }

      const paper = buildWeeklyInvoiceData(shop.id, weekStart, weekEnd, "paper");
      if (paper.weeklyTotals.length > 0) {
        const paperPdf = await buildWeeklySummaryPdf(
          { ...shop, name: `${shop.name} (Paper Goods)` },
          formatDate(weekStart),
          formatDate(weekEnd),
          paper.dailyBreakdown,
          paper.weeklyTotals
        );
        attachments.push({
          filename: `weekly-invoice-paper-goods-${shop.slug}-${weekStart}.pdf`,
          content: paperPdf.toString("base64"),
        });
        sections.push("Paper Goods");
      }

      const cans = buildWeeklyInvoiceData(shop.id, weekStart, weekEnd, "cans");
      if (cans.weeklyTotals.length > 0) {
        const cansPdf = await buildWeeklySummaryPdf(
          { ...shop, name: `${shop.name} (Grab n Go)` },
          formatDate(weekStart),
          formatDate(weekEnd),
          cans.dailyBreakdown,
          cans.weeklyTotals
        );
        attachments.push({
          filename: `weekly-invoice-grab-n-go-${shop.slug}-${weekStart}.pdf`,
          content: cansPdf.toString("base64"),
        });
        sections.push("Grab n Go");
      }

      if (attachments.length > 0) {
        await sendEmail({
          to: DAILY_REPORT_EMAIL_TO,
          subject: `Weekly Invoices — ${shop.name} — ${weekStart} to ${weekEnd}`,
          text: `Attached: itemised weekly invoice(s) for ${shop.name} covering ${weekStart} to ${weekEnd} — ${sections.join(" and ")}.`,
          attachments,
        });
      }

      db.prepare(
        "INSERT INTO invoice_log (week_start_date, shop_id) VALUES (?, ?)"
      ).run(weekStart, shop.id);
      console.log(`Weekly summary emailed for ${shop.name}, week of ${weekStart} (${sections.join(", ") || "nothing to invoice"})`);
    } catch (err) {
      console.error(`Weekly summary failed for ${shop.name}:`, err.message);
    }
  }
}

const DAILY_SHOP_REPORT_HOUR = 17; // 5:00 PM Melbourne time

async function sendDailyShopReportsIfDue() {
  if (!process.env.GMAIL_APP_PASSWORD) return;
  if (melbourneHour() < DAILY_SHOP_REPORT_HOUR) return;
  const today = melbourneDateString();

  for (const [shopSlug, config] of Object.entries(SHOP_INTEGRATIONS)) {
    const already = db
      .prepare("SELECT 1 FROM daily_report_log WHERE report_date = ? AND shop_slug = ?")
      .get(today, shopSlug);
    if (already) continue;

    try {
      const report = await buildDailyShopReport(db, shopSlug, config.displayName, addDays);
      if (!report) continue; // missing Square/Tanda credentials

      await sendEmail({
        to: DAILY_REPORT_EMAIL_TO,
        subject: `Daily Report — ${config.displayName} — ${today}`,
        text: formatDailyReportEmail(report),
      });

      db.prepare("INSERT INTO daily_report_log (report_date, shop_slug) VALUES (?, ?)").run(
        today,
        shopSlug
      );
      console.log(`Daily shop report emailed for ${config.displayName}, ${today}`);
    } catch (err) {
      console.error(`Daily shop report failed for ${shopSlug}:`, err.message);
    }
  }
}

const COOKIE_BAKE_HOUR = 16; // 4:00 PM Melbourne time — baking for tomorrow morning

// One combined cookie-baking total (not split by shop) for the central
// kitchen, sent once daily. This covers the 3 shops that get next-day-
// delivered baked goods (Essendon, Highpoint, and the shop now trading as
// Quarter Two, which isn't its own connected sales-reporting shop yet so
// it borrows Highpoint's figures — see cookie_bake_targets).
// bakeDate: the morning being baked for (tomorrow, for the real scheduled
// send; any date for a manual test send).
function buildCookieBakeEmail(bakeDate) {
  const weekday = new Date(bakeDate + "T00:00:00").getDay();
  const target = db
    .prepare("SELECT chocchip_qty, mnm_qty FROM cookie_bake_targets WHERE weekday = ?")
    .get(weekday);
  if (!target) return null;

  const weekdayName = new Intl.DateTimeFormat("en-AU", {
    timeZone: "Australia/Melbourne",
    weekday: "long",
  }).format(new Date(bakeDate + "T12:00:00Z"));

  const text = [
    `Cookie baking list — for ${weekdayName} ${bakeDate} morning`,
    ``,
    `  ${target.chocchip_qty} x Choc Chip`,
    `  ${target.mnm_qty} x M&M`,
    ``,
    `Combined total for Essendon, Highpoint and Quarter Two — no store breakdown needed.`,
  ].join("\n");

  return { subject: `Cookie baking list — ${weekdayName} ${bakeDate}`, text };
}

async function sendCookieBakeListIfDue() {
  if (!process.env.GMAIL_APP_PASSWORD) return;
  if (melbourneHour() < COOKIE_BAKE_HOUR) return;
  const today = melbourneDateString();

  const already = db.prepare("SELECT 1 FROM cookie_bake_log WHERE report_date = ?").get(today);
  if (already) return;

  try {
    const bakeDate = tomorrow();
    const email = buildCookieBakeEmail(bakeDate);
    if (!email) return;

    await sendEmail({ to: EMAIL_TO, subject: email.subject, text: email.text });

    db.prepare("INSERT INTO cookie_bake_log (report_date) VALUES (?)").run(today);
    console.log(`Cookie baking list emailed for ${bakeDate}`);
  } catch (err) {
    console.error("Cookie baking list failed:", err.message);
  }
}

// One shop's EOD cash report — sent the moment that shop submits (or
// resubmits) its cash sheet for a date, not on a delayed daily schedule.
function buildEodCashReportEmail(shopName, reportDate, sheet, isUpdate, submittedBy) {
  const money = (cents) => `$${(cents / 100).toFixed(2)}`;
  const label = sheet.sheet_type === "night" ? " (Night)" : "";
  const lines = [
    `EOD Cash Report — ${shopName}${label} — ${reportDate}`,
    `Submitted by: ${submittedBy || "unknown"}`,
    ``,
    `  Total Till Amount: ${money(sheet.till_amount_cents)}`,
    `  Float:             ${money(sheet.float_cents)}`,
    `  Total Cash Amount: ${money(sheet.cash_amount_cents)}`,
    `  Cash Sales:        ${money(sheet.cash_sales_cents)}`,
    `  Discrepancy:       ${money(sheet.discrepancy_cents)}`,
  ];
  const flags = [];
  if (sheet.flag_over_threshold) flags.push("OVER THRESHOLD — discrepancy flagged");
  if (flags.length) lines.push(``, ...flags.map((f) => `  ⚠ ${f}`));
  if (sheet.melt_club_uber_cents !== null && sheet.melt_club_uber_cents !== undefined) {
    lines.push(``, `  Melt Club Uber Sales: ${money(sheet.melt_club_uber_cents)}`);
  }
  if (sheet.missingDaySheet) {
    lines.push(``, `  ⚠ No day sheet was submitted for this date — night figures above don't include a day-crew handover.`);
  }

  return {
    subject: `${isUpdate ? "UPDATED " : ""}EOD Cash Report — ${shopName}${label} — ${reportDate}`,
    text: lines.join("\n"),
  };
}

setInterval(sendDailyBackupIfDue, 1000 * 60 * 60); // check hourly
setInterval(sendWeeklySummaryIfDue, 1000 * 60 * 60);
setInterval(sendDailyShopReportsIfDue, 1000 * 60 * 60);
setInterval(sendCookieBakeListIfDue, 1000 * 60 * 60);
// Checked every 10 min (not hourly, like the jobs above) so a failed
// attempt gets several retries within the 3am Melbourne hour itself, not
// just one shot per night — see runNightlySnapshotIfDue's own internal
// retry-count/alert logic for when it gives up and emails instead.
setInterval(() => runNightlySnapshotIfDue(db, sendEmail, DAILY_REPORT_EMAIL_TO), 1000 * 60 * 10);
setInterval(() => runPayRateRefreshIfDue(db), 1000 * 60 * 10);
setInterval(() => runLoyaltyNightlyIfDue(db), 1000 * 60 * 10);
// One-off: tag the last 90 days of saved Square transactions with their
// channel (Order Ahead / Uber Eats / in-store) and fill in the daily Order
// Ahead totals. Does nothing once it has completed cleanly (app_settings
// flag) — see runChannelBackfill in snapshot-jobs.js. Delayed a minute so
// it doesn't compete with startup.
setTimeout(() => {
  runChannelBackfill(db)
    .then((r) => {
      if (r.started) console.log(`Channel backfill: ${r.progress.done}/${r.progress.total} shop-days, ${r.progress.errors.length} error(s)`);
    })
    .catch((err) => console.error("Channel backfill failed:", err.message));
}, 60 * 1000);
sendDailyBackupIfDue();
sendWeeklySummaryIfDue();
sendDailyShopReportsIfDue();
sendCookieBakeListIfDue();

app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));
app.set("trust proxy", 1); // one hop to Railway's edge — only used for secure-cookie detection, not for rate limiting (see below)
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, "public")));

// Read-only MCP connector — its own router with its own auth (a bearer
// token, not the session system below), so it's independent of login/PIN
// state entirely. See mcp-server.js.
app.use("/mcp", createMcpRouter());
app.use(
  session({
    store: new SqliteStore({
      client: db,
      expired: { clear: true, intervalMs: 1000 * 60 * 60 }, // prune expired sessions hourly
    }),
    secret: process.env.SESSION_SECRET || "qtr-kitchen-ordering-dev-secret",
    resave: false,
    saveUninitialized: false,
    cookie: { maxAge: 1000 * 60 * 60 * 12, secure: "auto" },
  })
);

// Keyed by the submitted username rather than IP: Railway's edge has a
// variable number of proxy hops, which makes IP-based keys unreliable (and
// trusting the full X-Forwarded-For chain is trivially spoofable). There are
// only 5 known accounts here, so limiting guesses per-account is both safer
// and more directly relevant than per-IP.
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: "Too many login attempts. Please wait 15 minutes and try again.",
  keyGenerator: (req) => (req.body.username || "unknown").trim().toLowerCase(),
});

// Only 10,000 possible 4-digit PINs, so this is the actual brute-force
// defence for the real front door — keyed per browser session rather than
// per-PIN (there's no "username" to key on here before the PIN is checked).
const staffPinLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: "Too many attempts. Please wait 15 minutes and try again.",
  keyGenerator: (req) => req.sessionID,
});

// Pure calendar-date arithmetic, anchored in UTC on both ends so the result
// never shifts by a day depending on what timezone the server's system
// clock happens to be set to (this bit us: .toISOString() after local-time
// Date construction silently loses a day whenever local time != UTC).
function addDays(isoDate, days) {
  const [y, m, d] = isoDate.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

function tomorrow() {
  return addDays(melbourneDateString(), 1);
}

function isWeekendDate(isoDate) {
  const day = new Date(isoDate + "T00:00:00").getDay(); // 0 = Sunday, 6 = Saturday
  return day === 0 || day === 6;
}

function isFriOrSat(isoDate) {
  const day = new Date(isoDate + "T00:00:00").getDay(); // 5 = Friday, 6 = Saturday
  return day === 5 || day === 6;
}

// Quarter Two tracks a "Melt Club Uber total" (that delivery-only brand's
// own Uber Eats account, not connected to Square) on both its day and
// night sheets — every day, not just Fri/Sat.
function showsSplitUberFields(shopSlug) {
  return shopSlug === "mooneeponds";
}

// Quarter Two (slug "mooneeponds") runs dinner service Fri/Sat nights on
// the same till drawer as the day, so those two days get a separate night
// sheet. Which one staff see is auto-selected: for today, by the current
// Melbourne time (the hub switches to the night sheet at 17:00 and back to
// day at midnight); for any other date, by what's already been submitted
// — if the day sheet exists but the night one doesn't, carry on with
// night, otherwise default to day. Every other shop, and every non-Fri/Sat
// date, only ever has a day sheet.
function quarterTwoSheetType(shopSlug, reportDate) {
  if (shopSlug !== "mooneeponds" || !isFriOrSat(reportDate)) return "day";
  if (reportDate === melbourneDateString()) {
    return melbourneHour() >= 17 ? "night" : "day";
  }
  const hasDay = db
    .prepare("SELECT 1 FROM eod_cash_sheets WHERE shop_slug = ? AND report_date = ? AND sheet_type = 'day'")
    .get(shopSlug, reportDate);
  const hasNight = db
    .prepare("SELECT 1 FROM eod_cash_sheets WHERE shop_slug = ? AND report_date = ? AND sheet_type = 'night'")
    .get(shopSlug, reportDate);
  return hasDay && !hasNight ? "night" : "day";
}

// Editable later from the EOD Cash admin page (app_settings), without a
// code change — defaults to $20 if the setting row is somehow missing.
function getEodCashThresholdCents() {
  const row = db.prepare("SELECT value FROM app_settings WHERE key = 'eod_cash_discrepancy_threshold_cents'").get();
  return row ? Number(row.value) : 2000;
}

function effectivePar(parRow, isoDate) {
  if (isWeekendDate(isoDate) && parRow.par_level_weekend !== null) {
    return parRow.par_level_weekend;
  }
  return parRow.par_level;
}

function isValidFutureDate(isoDate) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate || "")) return false;
  return isoDate >= tomorrow();
}

function formatDate(isoDate) {
  const d = new Date(isoDate + "T00:00:00");
  return d.toLocaleDateString("en-AU", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  });
}

function requireAuth(req, res, next) {
  if (!req.session.user) return res.redirect("/");
  next();
}

function requireRole(role) {
  return (req, res, next) => {
    if (!req.session.user || req.session.user.role !== role) {
      return res.status(403).send("Forbidden");
    }
    // The shop account identifies which STORE this is, not who's actually
    // using it — every shop route also requires a staff member to have
    // identified themselves via their own PIN first (see /staff-login), so
    // every action they take is attributable to a real person, not just
    // "QTR Essendon". A session missing this (new login, or one that
    // predates this feature) gets sent to re-identify before continuing.
    if (role === "shop" && !req.session.staffMember) {
      return res.redirect("/staff-login");
    }
    next();
  };
}


app.use((req, res, next) => {
  res.locals.currentUser = req.session.user || null;
  res.locals.currentStaffMember = req.session.staffMember || null;
  res.locals.formatDate = formatDate;
  res.locals.formatSubmittedAt = delre.formatSubmittedAt;
  next();
});

// ---------- Home / Auth ----------

app.get("/", (req, res) => {
  if (req.session.user) {
    if (req.session.user.role === "kitchen") return res.redirect("/kitchen");
    return res.redirect("/choose-ordering");
  }
  const shops = db
    .prepare("SELECT * FROM users WHERE role = 'shop' AND slug != 'melbournecentral' ORDER BY name")
    .all();
  const kitchen = db.prepare("SELECT * FROM users WHERE role = 'kitchen'").get();
  res.render("home", { shops, kitchen });
});

app.get("/choose-ordering", requireAuth, requireRole("shop"), (req, res) => {
  res.render("choose-ordering", { hasDelre: delre.shopHasDelre(db, req.session.user.id) });
});

app.get("/login", (req, res) => {
  if (req.session.user) return res.redirect("/");
  res.redirect("/");
});

app.get("/login/:slug", (req, res) => {
  if (req.session.user) return res.redirect("/");
  const storeUser = db.prepare("SELECT * FROM users WHERE slug = ?").get(req.params.slug);
  if (!storeUser) return res.redirect("/");
  res.render("login", { error: null, storeUser });
});

app.post("/login", loginLimiter, (req, res) => {
  const { username, password } = req.body;
  const lookupUsername = (username || "").trim().toLowerCase();
  const user = db
    .prepare("SELECT * FROM users WHERE username = ?")
    .get(lookupUsername);

  if (!user || !bcrypt.compareSync(password || "", user.password_hash)) {
    const storeUser = db.prepare("SELECT * FROM users WHERE username = ?").get(lookupUsername);
    return res.render("login", {
      error: "Incorrect password. Please try again.",
      storeUser: storeUser || null,
    });
  }

  req.session.user = {
    id: user.id,
    name: user.name,
    slug: user.slug,
    role: user.role,
  };
  res.redirect("/");
});

app.post("/logout", (req, res) => {
  req.session.destroy(() => res.redirect("/"));
});

// ---------- Staff login: PIN first, then pick a store ----------
// The real front door for the shop side of the app. A staff member enters
// their own PIN (see /kitchen/admin/staff-pins for how those are issued),
// then picks which store they're working at — only then do they land in
// the existing shop account session, so every order or cash sheet they
// submit is attributable to them by name, not just the shared shop login.

app.get("/staff-login", (req, res) => {
  if (req.session.staffMember) return res.redirect("/staff-login/choose-store");
  res.render("staff-login", { error: null });
});

app.post("/staff-login", staffPinLimiter, (req, res) => {
  const pin = (req.body.pin || "").trim();
  const staff = db.prepare("SELECT * FROM staff_pins WHERE pin = ? AND active = 1").get(pin);
  if (!staff) {
    return res.render("staff-login", { error: "Incorrect PIN. Try again." });
  }
  req.session.staffMember = { id: staff.id, name: staff.name };
  res.redirect("/staff-login/choose-store");
});

app.get("/staff-login/choose-store", (req, res) => {
  if (!req.session.staffMember) return res.redirect("/staff-login");
  const shops = db.prepare("SELECT * FROM users WHERE role = 'shop' AND slug != 'melbournecentral' ORDER BY name").all();
  res.render("staff-login-choose-store", { shops, staffMember: req.session.staffMember });
});

app.post("/staff-login/choose-store", (req, res) => {
  if (!req.session.staffMember) return res.redirect("/staff-login");
  const shop = db.prepare("SELECT * FROM users WHERE slug = ? AND role = 'shop'").get(req.body.slug);
  if (!shop) return res.redirect("/staff-login/choose-store");
  req.session.user = { id: shop.id, name: shop.name, slug: shop.slug, role: shop.role };
  res.redirect("/choose-ordering");
});

// ---------- Shop: pick a delivery date, then place order ----------
// One orders row per shop + delivery date holds Food, Paper Goods and Grab n
// Go lines together. Each area only counts as "ordered" (on the date picker,
// and as an edit in its order email) when that row has lines of its own.
const AREA_ITEM_CLAUSE = {
  food: "(oi.item_id IS NULL OR (c.slug != 'paper' AND c.slug != 'cans'))",
  paper: "c.slug = 'paper'",
  cans: "c.slug = 'cans'",
};

function orderHasArea(orderId, area) {
  return Boolean(
    db
      .prepare(
        `SELECT 1 FROM order_items oi
         LEFT JOIN items i ON i.id = oi.item_id LEFT JOIN categories c ON c.id = i.category_id
         WHERE oi.order_id = ? AND ${AREA_ITEM_CLAUSE[area]} LIMIT 1`
      )
      .get(orderId)
  );
}

function upcomingOrdersForArea(shopId, area) {
  return db
    .prepare(
      `SELECT o.delivery_date, o.is_late, o.status FROM orders o
       WHERE o.shop_id = ? AND o.delivery_date >= ?
         AND EXISTS (
           SELECT 1 FROM order_items oi
           LEFT JOIN items i ON i.id = oi.item_id LEFT JOIN categories c ON c.id = i.category_id
           WHERE oi.order_id = o.id AND ${AREA_ITEM_CLAUSE[area]}
         )
       ORDER BY o.delivery_date ASC`
    )
    .all(shopId, tomorrow());
}


app.get("/order/select-date", requireAuth, requireRole("shop"), (req, res) => {
  const upcoming = upcomingOrdersForArea(req.session.user.id, "food");

  res.render("order-select-date", {
    minDate: tomorrow(),
    upcoming,
    area: "food",
  });
});

// ---------- Shop: EOD cash sheet ----------

app.get("/eod-cash", requireAuth, requireRole("shop"), (req, res) => {
  const reportDate = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || "") ? req.query.date : melbourneDateString();
  const shopSlug = req.session.user.slug;
  const sheetType = quarterTwoSheetType(shopSlug, reportDate);

  const existing = db
    .prepare("SELECT * FROM eod_cash_sheets WHERE shop_slug = ? AND report_date = ? AND sheet_type = ?")
    .get(shopSlug, reportDate, sheetType);
  const floatSetting = db.prepare("SELECT float_cents FROM shop_float_settings WHERE shop_slug = ?").get(shopSlug);
  const floatCents = floatSetting ? floatSetting.float_cents : 50000;

  const recent = db
    .prepare("SELECT * FROM eod_cash_sheets WHERE shop_slug = ? ORDER BY report_date DESC, sheet_type ASC LIMIT 14")
    .all(shopSlug);

  // Night crew should never need to contact the day crew — show what they
  // submitted automatically, and warn if it's missing.
  let daySheet = null;
  if (sheetType === "night") {
    daySheet = db
      .prepare("SELECT * FROM eod_cash_sheets WHERE shop_slug = ? AND report_date = ? AND sheet_type = 'day'")
      .get(shopSlug, reportDate);
  }

  res.render("eod-cash", {
    reportDate,
    today: melbourneDateString(),
    floatCents,
    existing,
    recent,
    saved: req.query.saved === "1",
    error: req.query.error || null,
    sheetType,
    daySheet,
    missingDaySheet: sheetType === "night" && !daySheet,
    showSplitUber: showsSplitUberFields(shopSlug),
    thresholdCents: getEodCashThresholdCents(),
  });
});

// Shared by the real staff-facing route below and nothing else in normal
// operation — pulled out on its own so the exact same logic (float lookup,
// discrepancy/flag calculation, email) runs however it's invoked. Staff
// enter till amount and cash sales themselves; everything else is derived
// from those two figures plus the shop's float. Returns { sheet, isUpdate }.
async function submitEodCashSheet(shopSlug, reportDate, sheetType, fields, submittedBy, shopName) {
  const tillAmountCents = fields.tillAmountCents;
  const cashSalesCents = fields.cashSalesCents;
  const thresholdCents = getEodCashThresholdCents();

  const meltClubUberCents = showsSplitUberFields(shopSlug) ? fields.meltClubUberCents : null;

  const floatSetting = db.prepare("SELECT float_cents FROM shop_float_settings WHERE shop_slug = ?").get(shopSlug);
  const floatCents = floatSetting ? floatSetting.float_cents : 50000;

  const cashAmountCents = tillAmountCents - floatCents;
  const discrepancyCents = cashAmountCents - cashSalesCents;
  const flagOverThreshold = Math.abs(discrepancyCents) > thresholdCents ? 1 : 0;

  const isUpdate = Boolean(
    db
      .prepare("SELECT 1 FROM eod_cash_sheets WHERE shop_slug = ? AND report_date = ? AND sheet_type = ?")
      .get(shopSlug, reportDate, sheetType)
  );

  db.prepare(
    `INSERT INTO eod_cash_sheets
       (shop_slug, report_date, sheet_type, till_amount_cents, cash_sales_cents, float_cents, cash_amount_cents, discrepancy_cents, staff_discrepancy_cents, hub_discrepancy_cents, maths_mismatch, flag_over_threshold, note, melt_club_uber_cents, submitted_by, submitted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, NULL, ?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT(shop_slug, report_date, sheet_type) DO UPDATE SET
       till_amount_cents = excluded.till_amount_cents,
       cash_sales_cents = excluded.cash_sales_cents,
       float_cents = excluded.float_cents,
       cash_amount_cents = excluded.cash_amount_cents,
       discrepancy_cents = excluded.discrepancy_cents,
       staff_discrepancy_cents = NULL,
       hub_discrepancy_cents = NULL,
       maths_mismatch = NULL,
       flag_over_threshold = excluded.flag_over_threshold,
       note = NULL,
       melt_club_uber_cents = excluded.melt_club_uber_cents,
       submitted_by = excluded.submitted_by,
       submitted_at = CURRENT_TIMESTAMP`
  ).run(
    shopSlug,
    reportDate,
    sheetType,
    tillAmountCents,
    cashSalesCents,
    floatCents,
    cashAmountCents,
    discrepancyCents,
    flagOverThreshold,
    meltClubUberCents,
    submittedBy
  );

  const sheet = {
    sheet_type: sheetType,
    till_amount_cents: tillAmountCents,
    float_cents: floatCents,
    cash_sales_cents: cashSalesCents,
    cash_amount_cents: cashAmountCents,
    discrepancy_cents: discrepancyCents,
    flag_over_threshold: flagOverThreshold,
    melt_club_uber_cents: meltClubUberCents,
  };

  // Fire-and-forget: the submitting shop should not wait on email delivery.
  if (process.env.GMAIL_APP_PASSWORD) {
    const missingDaySheet =
      sheetType === "night" &&
      !db.prepare("SELECT 1 FROM eod_cash_sheets WHERE shop_slug = ? AND report_date = ? AND sheet_type = 'day'").get(shopSlug, reportDate);
    const email = buildEodCashReportEmail(shopName, reportDate, { ...sheet, missingDaySheet }, isUpdate, submittedBy);
    sendEmail({ to: DAILY_REPORT_EMAIL_TO, subject: email.subject, text: email.text }).catch((err) =>
      console.error("EOD cash report email failed:", err.message)
    );
  }

  return { sheet, isUpdate };
}

app.post("/eod-cash", requireAuth, requireRole("shop"), async (req, res) => {
  const shopSlug = req.session.user.slug;
  const reportDate = req.body.report_date;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(reportDate || "")) return res.redirect("/eod-cash");
  const sheetType = quarterTwoSheetType(shopSlug, reportDate);

  const toCents = (v) => Math.round((Number(v) || 0) * 100);
  await submitEodCashSheet(
    shopSlug,
    reportDate,
    sheetType,
    {
      tillAmountCents: toCents(req.body.till_amount),
      cashSalesCents: toCents(req.body.cash_sales),
      meltClubUberCents: toCents(req.body.melt_club_uber),
    },
    req.session.staffMember.name,
    req.session.user.name
  );

  res.redirect(`/eod-cash?date=${reportDate}&saved=1`);
});

// ---------- Shop: daily stock checklist ----------
// Matches the real paper "Stocklist & Par" booklets used in-store: each
// shop has its own list of items against a written par standard ("3
// boxes", "Fill", "PAR as required" — not a plain number), and staff tick
// whichever ones need topping up. The generated stocklist is just the
// ticked rows. Only Essendon has a checklist seeded so far (see db.js).

app.get("/stock-check", requireAuth, requireRole("shop"), (req, res) => {
  const checkDate = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || "") ? req.query.date : melbourneDateString();
  const shopSlug = req.session.user.slug;

  const checklistItems = db
    .prepare("SELECT * FROM stock_checklist_items WHERE shop_slug = ? AND active = 1 ORDER BY sort_order")
    .all(shopSlug);

  const existing = db
    .prepare("SELECT * FROM stock_checks WHERE shop_slug = ? AND check_date = ?")
    .get(shopSlug, checkDate);
  let existingStock = {};
  let generated = null;
  if (existing) {
    const rows = db.prepare("SELECT * FROM stock_check_entries WHERE stock_check_id = ? ORDER BY id").all(existing.id);
    rows.forEach((r) => {
      if (r.checklist_item_id) existingStock[r.checklist_item_id] = r.current_stock;
    });
    if (req.query.saved === "1") generated = rows.filter((r) => r.shortfall > 0);
  }

  const recent = db
    .prepare("SELECT * FROM stock_checks WHERE shop_slug = ? ORDER BY check_date DESC LIMIT 14")
    .all(shopSlug);

  res.render("stock-check", {
    checkDate,
    today: melbourneDateString(),
    checklistItems,
    existingStock,
    existingNotes: existing ? existing.notes : "",
    existing,
    generated,
    recent,
  });
});

app.post("/stock-check", requireAuth, requireRole("shop"), (req, res) => {
  const checkDate = req.body.check_date;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(checkDate || "")) return res.redirect("/stock-check");
  const shopSlug = req.session.user.slug;
  const notes = (req.body.notes || "").trim();

  const checklistItems = db
    .prepare("SELECT * FROM stock_checklist_items WHERE shop_slug = ? AND active = 1")
    .all(shopSlug);

  const rows = checklistItems.map((item) => {
    const raw = req.body[`stock_${item.id}`];
    const currentStock = raw !== undefined && raw.trim() !== "" ? Number(raw) : 0;
    const shortfall = Math.max(item.par_level - currentStock, 0);
    return {
      checklistItemId: item.id,
      name: item.name,
      parLevel: item.par_level,
      parUnit: item.par_unit,
      currentStock,
      shortfall,
    };
  });

  const { lastInsertRowid: stockCheckId } = (() => {
    const existing = db.prepare("SELECT id FROM stock_checks WHERE shop_slug = ? AND check_date = ?").get(shopSlug, checkDate);
    if (existing) {
      db.prepare(
        "UPDATE stock_checks SET notes = ?, submitted_by = ?, submitted_at = CURRENT_TIMESTAMP WHERE id = ?"
      ).run(notes || null, req.session.staffMember.name, existing.id);
      db.prepare("DELETE FROM stock_check_entries WHERE stock_check_id = ?").run(existing.id);
      return { lastInsertRowid: existing.id };
    }
    return db
      .prepare("INSERT INTO stock_checks (shop_slug, check_date, notes, submitted_by) VALUES (?, ?, ?, ?)")
      .run(shopSlug, checkDate, notes || null, req.session.staffMember.name);
  })();

  const insertEntry = db.prepare(
    "INSERT INTO stock_check_entries (stock_check_id, checklist_item_id, name, par_level, par_unit, current_stock, shortfall) VALUES (?, ?, ?, ?, ?, ?, ?)"
  );
  for (const r of rows) {
    insertEntry.run(stockCheckId, r.checklistItemId, r.name, r.parLevel, r.parUnit, r.currentStock, r.shortfall);
  }

  if (process.env.GMAIL_APP_PASSWORD) {
    const shortRows = rows.filter((r) => r.shortfall > 0);
    const lines = [
      `Stock check — ${req.session.user.name} — ${checkDate}`,
      `Submitted by: ${req.session.staffMember.name}`,
      ``,
      shortRows.length > 0 ? `Grab from the back:` : `Nothing needed from the back today.`,
      ...shortRows.map((r) => `  - ${r.name}: grab ${r.shortfall} ${r.parUnit} (have ${r.currentStock}, par ${r.parLevel})`),
    ];
    if (notes) lines.push(``, `Notes: ${notes}`);
    sendEmail({
      to: EMAIL_TO,
      subject: `Stock check — ${req.session.user.name} — ${checkDate}`,
      text: lines.join("\n"),
    }).catch((err) => console.error("Stock check email failed:", err.message));
  }

  res.redirect(`/stock-check?date=${checkDate}&saved=1`);
});

// ---------- Shop: Roasting Warehouse Order (Essendon, Highpoint only) ----------
// Three steps, all plain server-rendered pages (no session draft state):
// GET /warehouse-order counts on-hand against par; POST computes order
// quantities and renders the confirm screen directly; POST .../confirm
// saves (upserting by shop+date, same pattern as stock checks/EOD cash)
// and renders the final Order List. "Back to edit" relies on the browser's
// own back navigation to return to the confirm screen's filled-in state.

app.get("/warehouse-order", requireAuth, requireRole("shop"), (req, res) => {
  const shopSlug = req.session.user.slug;
  if (!WAREHOUSE_ORDER_SHOPS.includes(shopSlug)) return res.redirect("/choose-ordering");

  const items = db
    .prepare("SELECT * FROM warehouse_items WHERE shop_slug = ? AND active = 1 ORDER BY category, sort_order")
    .all(shopSlug);
  const categories = WAREHOUSE_CATEGORY_ORDER.map((key) => ({
    key,
    label: WAREHOUSE_CATEGORY_LABELS[key],
    items: items.filter((i) => i.category === key),
  })).filter((c) => c.items.length > 0);

  const today = melbourneDateString();
  const existing = db.prepare("SELECT * FROM warehouse_orders WHERE shop_slug = ? AND order_date = ?").get(shopSlug, today);
  let existingByItemId = {};
  if (existing) {
    const rows = db.prepare("SELECT * FROM warehouse_order_entries WHERE warehouse_order_id = ?").all(existing.id);
    rows.forEach((r) => {
      if (r.warehouse_item_id) existingByItemId[r.warehouse_item_id] = r;
    });
  }

  res.render("warehouse-order", { categories, existing, existingByItemId, today });
});

app.post("/warehouse-order", requireAuth, requireRole("shop"), (req, res) => {
  const shopSlug = req.session.user.slug;
  if (!WAREHOUSE_ORDER_SHOPS.includes(shopSlug)) return res.redirect("/choose-ordering");

  const items = db
    .prepare("SELECT * FROM warehouse_items WHERE shop_slug = ? AND active = 1 ORDER BY category, sort_order")
    .all(shopSlug);

  const rows = items.map((item) => {
    const isAsNeeded = item.par_level === 0;
    let onHand = null;
    let orderQty = 0;
    if (isAsNeeded) {
      const raw = req.body[`add_${item.id}`];
      orderQty = raw !== undefined && raw.trim() !== "" ? Math.max(parseInt(raw, 10) || 0, 0) : 0;
    } else {
      const raw = req.body[`onhand_${item.id}`];
      if (raw !== undefined && raw.trim() !== "") {
        onHand = Math.max(parseInt(raw, 10) || 0, 0);
        orderQty = Math.max(item.par_level - onHand, 0);
      }
    }
    return { item, isAsNeeded, onHand, orderQty };
  });

  const categories = WAREHOUSE_CATEGORY_ORDER.map((key) => ({
    key,
    label: WAREHOUSE_CATEGORY_LABELS[key],
    rows: rows.filter((r) => r.item.category === key),
  })).filter((c) => c.rows.length > 0);

  res.render("warehouse-order-confirm", {
    categories,
    orderDate: melbourneDateString(),
    itemIds: items.map((i) => i.id).join(","),
  });
});

app.post("/warehouse-order/confirm", requireAuth, requireRole("shop"), (req, res) => {
  const shopSlug = req.session.user.slug;
  if (!WAREHOUSE_ORDER_SHOPS.includes(shopSlug)) return res.redirect("/choose-ordering");

  const orderDate = /^\d{4}-\d{2}-\d{2}$/.test(req.body.order_date || "") ? req.body.order_date : melbourneDateString();
  const itemIds = (req.body.item_ids || "")
    .split(",")
    .map((s) => parseInt(s, 10))
    .filter((n) => !isNaN(n));

  const items =
    itemIds.length > 0
      ? db
          .prepare(`SELECT * FROM warehouse_items WHERE id IN (${itemIds.map(() => "?").join(",")}) AND shop_slug = ?`)
          .all(...itemIds, shopSlug)
      : [];
  const itemById = {};
  items.forEach((i) => (itemById[i.id] = i));

  const rows = itemIds
    .map((id) => {
      const item = itemById[id];
      if (!item) return null;
      const onHandRaw = req.body[`onhand_${id}`];
      const onHand = onHandRaw !== undefined && onHandRaw.trim() !== "" ? parseInt(onHandRaw, 10) : null;
      const qtyRaw = req.body[`qty_${id}`];
      const orderQty = Math.max(parseInt(qtyRaw, 10) || 0, 0);
      return {
        item,
        onHand: onHand !== null && !isNaN(onHand) ? onHand : null,
        orderQty,
        lineTotalCents: orderQty * item.price_cents,
      };
    })
    .filter(Boolean);

  const subtotalCents = rows.reduce((sum, r) => sum + r.lineTotalCents, 0);

  const existing = db.prepare("SELECT id FROM warehouse_orders WHERE shop_slug = ? AND order_date = ?").get(shopSlug, orderDate);
  let orderId;
  if (existing) {
    db.prepare(
      "UPDATE warehouse_orders SET submitted_by = ?, subtotal_cents = ?, submitted_at = CURRENT_TIMESTAMP WHERE id = ?"
    ).run(req.session.staffMember.name, subtotalCents, existing.id);
    db.prepare("DELETE FROM warehouse_order_entries WHERE warehouse_order_id = ?").run(existing.id);
    orderId = existing.id;
  } else {
    orderId = db
      .prepare("INSERT INTO warehouse_orders (shop_slug, order_date, submitted_by, subtotal_cents) VALUES (?, ?, ?, ?)")
      .run(shopSlug, orderDate, req.session.staffMember.name, subtotalCents).lastInsertRowid;
  }

  const insertEntry = db.prepare(
    `INSERT INTO warehouse_order_entries
     (warehouse_order_id, warehouse_item_id, category, name, unit, par_level, on_hand, order_qty, unit_price_cents, line_total_cents)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  rows.forEach((r) => {
    insertEntry.run(
      orderId,
      r.item.id,
      r.item.category,
      r.item.name,
      r.item.unit,
      r.item.par_level,
      r.onHand,
      r.orderQty,
      r.item.price_cents,
      r.lineTotalCents
    );
  });

  const order = db.prepare("SELECT * FROM warehouse_orders WHERE id = ?").get(orderId);
  const entries = db.prepare("SELECT * FROM warehouse_order_entries WHERE warehouse_order_id = ? ORDER BY id").all(orderId);
  res.render("warehouse-order-result", {
    shopName: req.session.user.name,
    order,
    groupedEntries: groupWarehouseEntriesByCategory(entries),
    copyText: buildWarehouseOrderCopyText(req.session.user.name, order, groupWarehouseEntriesByCategory(entries)),
    readOnly: false,
  });
});

app.get("/warehouse-order/history", requireAuth, requireRole("shop"), (req, res) => {
  const shopSlug = req.session.user.slug;
  if (!WAREHOUSE_ORDER_SHOPS.includes(shopSlug)) return res.redirect("/choose-ordering");
  const orders = db.prepare("SELECT * FROM warehouse_orders WHERE shop_slug = ? ORDER BY order_date DESC").all(shopSlug);
  res.render("warehouse-order-history", { orders });
});

app.get("/warehouse-order/history/:id", requireAuth, requireRole("shop"), (req, res) => {
  const shopSlug = req.session.user.slug;
  if (!WAREHOUSE_ORDER_SHOPS.includes(shopSlug)) return res.redirect("/choose-ordering");
  const order = db.prepare("SELECT * FROM warehouse_orders WHERE id = ? AND shop_slug = ?").get(req.params.id, shopSlug);
  if (!order) return res.redirect("/warehouse-order/history");
  const entries = db.prepare("SELECT * FROM warehouse_order_entries WHERE warehouse_order_id = ? ORDER BY id").all(order.id);
  const groupedEntries = groupWarehouseEntriesByCategory(entries);
  res.render("warehouse-order-result", {
    shopName: req.session.user.name,
    order,
    groupedEntries,
    copyText: buildWarehouseOrderCopyText(req.session.user.name, order, groupedEntries),
    readOnly: true,
  });
});

// ---------- Shop: Del Re order (count on hand -> order from par -> text message) ----------
// Shown to any shop that has an active Del Re list (Essendon for now). Order
// quantities are worked out live in the browser and again here on submit, so
// the saved order never depends on the client's maths.

function delreShop(req) {
  return { id: req.session.user.id, name: req.session.user.name, slug: req.session.user.slug };
}

function recentDelreOrders(shopId, limit = 5) {
  return db
    .prepare("SELECT id, created_at, submitted_by FROM delre_orders WHERE shop_id = ? ORDER BY id DESC LIMIT ?")
    .all(shopId, limit);
}

app.get("/delre-order", requireAuth, requireRole("shop"), (req, res) => {
  const shop = delreShop(req);
  if (!delre.shopHasDelre(db, shop.id)) return res.redirect("/choose-ordering");
  res.render("delre-order", {
    categories: delre.getShopItemsByCategory(db, shop.id),
    recentOrders: recentDelreOrders(shop.id),
    error: null,
    values: {},
    extras: "",
  });
});

app.post("/delre-order", requireAuth, requireRole("shop"), (req, res) => {
  const shop = delreShop(req);
  if (!delre.shopHasDelre(db, shop.id)) return res.redirect("/choose-ordering");
  const order = delre.buildOrderFromCount(db, shop, req.body);
  if (order.countedCount === 0 && order.extras.length === 0) {
    return res.render("delre-order", {
      categories: delre.getShopItemsByCategory(db, shop.id),
      recentOrders: recentDelreOrders(shop.id),
      error: "Nothing was counted. Enter what's on hand for at least one item.",
      values: req.body,
      extras: req.body.extras || "",
    });
  }
  const orderId = delre.saveOrder(db, shop, req.session.staffMember.name, order);
  res.redirect(`/delre-order/${orderId}?submitted=1`);
});

app.get("/delre-order/:id", requireAuth, requireRole("shop"), (req, res) => {
  const order = delre.getOrder(db, parseInt(req.params.id, 10));
  if (!order || order.shop_id !== req.session.user.id) return res.redirect("/delre-order");
  res.render("delre-order-result", { order, justSubmitted: req.query.submitted === "1", formatQty: delre.formatQty });
});

app.get("/order", requireAuth, requireRole("shop"), (req, res) => {
  const deliveryDate = req.query.date;
  if (!isValidFutureDate(deliveryDate)) return res.redirect("/order/select-date");

  const categories = db
    .prepare("SELECT * FROM categories WHERE is_custom = 0 AND slug != 'paper' AND slug != 'cans' ORDER BY sort_order")
    .all();
  const items = db
    .prepare(
      "SELECT * FROM items WHERE active = 1 AND (shop_id IS NULL OR shop_id = ?) ORDER BY sort_order"
    )
    .all(req.session.user.id);

  const existingOrder = db
    .prepare("SELECT * FROM orders WHERE shop_id = ? AND delivery_date = ?")
    .get(req.session.user.id, deliveryDate);

  const parRows = db
    .prepare("SELECT item_id, par_level, par_level_weekend FROM shop_item_pars WHERE shop_id = ?")
    .all(req.session.user.id);
  const parByItemId = {};
  parRows.forEach((p) => (parByItemId[p.item_id] = effectivePar(p, deliveryDate)));

  const existingQuantities = {};
  const existingStock = {};
  let existingCustomNotes = [];
  if (existingOrder) {
    const orderItems = db
      .prepare("SELECT * FROM order_items WHERE order_id = ?")
      .all(existingOrder.id);
    for (const oi of orderItems) {
      if (oi.item_id) {
        existingQuantities[oi.item_id] = oi.quantity;
        if (oi.current_stock !== null) existingStock[oi.item_id] = oi.current_stock;
      } else {
        existingCustomNotes.push(oi.note);
      }
    }
  }

  categories.forEach((cat) => {
    cat.items = items.filter((i) => i.category_id === cat.id);
  });

  const isLateNow = deliveryDate === tomorrow() && isLateSubmission();

  res.render("order", {
    deliveryDate,
    categories,
    parByItemId,
    existingQuantities,
    existingStock,
    existingCustomNotes: existingCustomNotes.join("\n"),
    submitted: !!existingOrder,
    isLateNow,
    cutoffHour: ORDER_CUTOFF_HOUR,
    area: "food",
  });
});

app.post("/order", requireAuth, requireRole("shop"), (req, res) => {
  const deliveryDate = req.body.delivery_date;
  if (!isValidFutureDate(deliveryDate)) return res.redirect("/order/select-date");

  const shopId = req.session.user.id;
  const isLate = deliveryDate === tomorrow() && isLateSubmission();

  // Paper Goods and Grab n Go are their own separate ordering areas (see
  // /order/paper-goods and /order/grab-n-go) sharing the same
  // orders/order_items tables keyed by delivery date — so this must only
  // ever touch food-category items, never delete a paper goods or grab n go
  // line that was already submitted for the same date.
  const items = db
    .prepare(
      `SELECT i.* FROM items i JOIN categories c ON c.id = i.category_id
       WHERE i.active = 1 AND (i.shop_id IS NULL OR i.shop_id = ?) AND c.slug != 'paper' AND c.slug != 'cans'`
    )
    .all(shopId);
  const parRows = db
    .prepare("SELECT item_id FROM shop_item_pars WHERE shop_id = ?")
    .all(shopId);
  const parItemIds = new Set(parRows.map((p) => p.item_id));

  let order = db
    .prepare("SELECT * FROM orders WHERE shop_id = ? AND delivery_date = ?")
    .get(shopId, deliveryDate);
  const isEdit = !!order && orderHasArea(order.id, "food");

  if (order) {
    db.prepare(
      `DELETE FROM order_items WHERE order_id = ? AND (item_id IS NULL OR item_id IN (
         SELECT i.id FROM items i JOIN categories c ON c.id = i.category_id WHERE c.slug != 'paper' AND c.slug != 'cans'
       ))`
    ).run(order.id);
    db.prepare(
      "UPDATE orders SET updated_at = CURRENT_TIMESTAMP, is_late = ?, placed_by = ? WHERE id = ?"
    ).run(isLate ? 1 : 0, req.session.staffMember.name, order.id);
  } else {
    const { lastInsertRowid } = db
      .prepare(
        "INSERT INTO orders (shop_id, delivery_date, is_late, placed_by) VALUES (?, ?, ?, ?)"
      )
      .run(shopId, deliveryDate, isLate ? 1 : 0, req.session.staffMember.name);
    order = { id: lastInsertRowid };
  }

  const insertOrderItem = db.prepare(
    "INSERT INTO order_items (order_id, item_id, name, unit, quantity, current_stock, note) VALUES (?, ?, ?, ?, ?, ?, ?)"
  );

  const orderedItems = [];
  for (const item of items) {
    const raw = req.body[`item_${item.id}`];
    const qty = parseFloat(raw);
    let stock = null;
    if (parItemIds.has(item.id)) {
      const rawStock = req.body[`stock_${item.id}`];
      if (rawStock !== undefined && rawStock !== "") stock = parseInt(rawStock, 10);
    }
    if (qty && qty > 0) {
      insertOrderItem.run(order.id, item.id, item.name, item.unit, qty, stock, null);
      orderedItems.push({ name: item.name, unit: item.unit, quantity: qty, kitchenSection: item.kitchen_section });
    }
  }

  const customNotes = (req.body.custom_notes || "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  for (const note of customNotes) {
    insertOrderItem.run(order.id, null, "Custom request", "", 1, null, note);
  }

  sendOrderEmail(req.session.user, formatDate(deliveryDate), orderedItems, customNotes, isLate, isEdit, undefined, req.session.staffMember.name);

  res.redirect(`/order/complete?date=${deliveryDate}`);
});

// Sends a sample order email with one item per kitchen section, so the
// grouped layout can be checked without touching real order data (nothing
// here is written to orders/order_items).
app.post("/kitchen/admin/test-order-email", requireAuth, requireRole("kitchen"), (req, res) => {
  if (!process.env.GMAIL_APP_PASSWORD) return res.status(400).json({ error: "GMAIL_APP_PASSWORD is missing" });

  const sampleItems = [
    { name: "Ham Cheese Toastie", unit: "ea", quantity: 9, kitchenSection: "toasties" },
    { name: "Egg & Bacon Muffin", unit: "ea", quantity: 11, kitchenSection: "muffins_burgers" },
    { name: "Egg & Bacon Wrap", unit: "ea", quantity: 12, kitchenSection: "wraps" },
    { name: "Carrot Cake", unit: "cake", quantity: 2, kitchenSection: "baked_goods" },
    { name: "Oats - Nutella", unit: "ea", quantity: 15, kitchenSection: "grab_n_go" },
    { name: "Watermelon Juice", unit: "2L", quantity: 1, kitchenSection: "juices" },
    { name: "Ham", unit: "ea", quantity: 1, kitchenSection: "extras" },
  ];
  sendOrderEmail({ name: "TEST Shop" }, "Friday 6 November 2026 (TEST — sample order, ignore)", sampleItems, [
    "Sample custom request — ignore",
  ], false, false);

  res.json({ ok: true, to: EMAIL_TO });
});

app.get("/order/complete", requireAuth, requireRole("shop"), (req, res) => {
  const deliveryDate = req.query.date;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(deliveryDate || "")) return res.redirect("/order/select-date");

  const order = db
    .prepare("SELECT * FROM orders WHERE shop_id = ? AND delivery_date = ?")
    .get(req.session.user.id, deliveryDate);

  if (!order) return res.redirect("/order/select-date");

  const orderItems = db
    .prepare(
      `SELECT oi.* FROM order_items oi WHERE oi.order_id = ? AND (oi.item_id IS NULL OR oi.item_id IN (
         SELECT i.id FROM items i JOIN categories c ON c.id = i.category_id WHERE c.slug != 'paper' AND c.slug != 'cans'
       )) ORDER BY oi.id`
    )
    .all(order.id);

  res.render("order-complete", { deliveryDate, orderItems, isLate: !!order.is_late, area: "food" });
});

// ---------- Shop: Paper Goods — its own ordering area, not part of Food Order ----------
// Shares the same orders/order_items tables as food (keyed by shop_id +
// delivery_date), scoped strictly to the 'paper' category on every read,
// write and delete so the two areas never touch each other's lines.

app.get("/order/paper-goods/select-date", requireAuth, requireRole("shop"), (req, res) => {
  const upcoming = upcomingOrdersForArea(req.session.user.id, "paper");

  res.render("order-select-date", { minDate: tomorrow(), upcoming, area: "paper" });
});

app.get("/order/paper-goods", requireAuth, requireRole("shop"), (req, res) => {
  const deliveryDate = req.query.date;
  if (!isValidFutureDate(deliveryDate)) return res.redirect("/order/paper-goods/select-date");

  const categories = db.prepare("SELECT * FROM categories WHERE slug = 'paper' ORDER BY sort_order").all();
  const items = db
    .prepare("SELECT * FROM items WHERE active = 1 AND (shop_id IS NULL OR shop_id = ?) ORDER BY sort_order")
    .all(req.session.user.id);

  const existingOrder = db
    .prepare("SELECT * FROM orders WHERE shop_id = ? AND delivery_date = ?")
    .get(req.session.user.id, deliveryDate);

  const parRows = db
    .prepare("SELECT item_id, par_level, par_level_weekend FROM shop_item_pars WHERE shop_id = ?")
    .all(req.session.user.id);
  const parByItemId = {};
  parRows.forEach((p) => (parByItemId[p.item_id] = effectivePar(p, deliveryDate)));

  const existingQuantities = {};
  const existingStock = {};
  if (existingOrder) {
    const orderItems = db.prepare("SELECT * FROM order_items WHERE order_id = ?").all(existingOrder.id);
    for (const oi of orderItems) {
      if (oi.item_id) {
        existingQuantities[oi.item_id] = oi.quantity;
        if (oi.current_stock !== null) existingStock[oi.item_id] = oi.current_stock;
      }
    }
  }

  categories.forEach((cat) => {
    cat.items = items.filter((i) => i.category_id === cat.id);
  });

  const submitted = categories.some((cat) => cat.items.some((i) => existingQuantities[i.id] !== undefined));
  const isLateNow = deliveryDate === tomorrow() && isLateSubmission();

  res.render("order", {
    deliveryDate,
    categories,
    parByItemId,
    existingQuantities,
    existingStock,
    existingCustomNotes: "",
    submitted,
    isLateNow,
    cutoffHour: ORDER_CUTOFF_HOUR,
    area: "paper",
  });
});

app.post("/order/paper-goods", requireAuth, requireRole("shop"), (req, res) => {
  const deliveryDate = req.body.delivery_date;
  if (!isValidFutureDate(deliveryDate)) return res.redirect("/order/paper-goods/select-date");

  const shopId = req.session.user.id;
  const isLate = deliveryDate === tomorrow() && isLateSubmission();

  const items = db
    .prepare(
      `SELECT i.* FROM items i JOIN categories c ON c.id = i.category_id
       WHERE i.active = 1 AND (i.shop_id IS NULL OR i.shop_id = ?) AND c.slug = 'paper'`
    )
    .all(shopId);
  const parRows = db.prepare("SELECT item_id FROM shop_item_pars WHERE shop_id = ?").all(shopId);
  const parItemIds = new Set(parRows.map((p) => p.item_id));

  let order = db.prepare("SELECT * FROM orders WHERE shop_id = ? AND delivery_date = ?").get(shopId, deliveryDate);
  const isEdit = !!order && orderHasArea(order.id, "paper");

  if (order) {
    db.prepare(
      `DELETE FROM order_items WHERE order_id = ? AND item_id IN (
         SELECT i.id FROM items i JOIN categories c ON c.id = i.category_id WHERE c.slug = 'paper'
       )`
    ).run(order.id);
    db.prepare("UPDATE orders SET updated_at = CURRENT_TIMESTAMP, is_late = ?, placed_by = ? WHERE id = ?").run(
      isLate ? 1 : 0,
      req.session.staffMember.name,
      order.id
    );
  } else {
    const { lastInsertRowid } = db
      .prepare("INSERT INTO orders (shop_id, delivery_date, is_late, placed_by) VALUES (?, ?, ?, ?)")
      .run(shopId, deliveryDate, isLate ? 1 : 0, req.session.staffMember.name);
    order = { id: lastInsertRowid };
  }

  const insertOrderItem = db.prepare(
    "INSERT INTO order_items (order_id, item_id, name, unit, quantity, current_stock, note) VALUES (?, ?, ?, ?, ?, ?, ?)"
  );

  const orderedItems = [];
  for (const item of items) {
    const raw = req.body[`item_${item.id}`];
    const qty = parseFloat(raw);
    let stock = null;
    if (parItemIds.has(item.id)) {
      const rawStock = req.body[`stock_${item.id}`];
      if (rawStock !== undefined && rawStock !== "") stock = parseInt(rawStock, 10);
    }
    if (qty && qty > 0) {
      insertOrderItem.run(order.id, item.id, item.name, item.unit, qty, stock, null);
      orderedItems.push({ name: item.name, unit: item.unit, quantity: qty, kitchenSection: item.kitchen_section });
    }
  }

  sendOrderEmail(req.session.user, formatDate(deliveryDate), orderedItems, [], isLate, isEdit, "Paper Goods", req.session.staffMember.name);

  res.redirect(`/order/paper-goods/complete?date=${deliveryDate}`);
});

app.get("/order/paper-goods/complete", requireAuth, requireRole("shop"), (req, res) => {
  const deliveryDate = req.query.date;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(deliveryDate || "")) return res.redirect("/order/paper-goods/select-date");

  const order = db
    .prepare("SELECT * FROM orders WHERE shop_id = ? AND delivery_date = ?")
    .get(req.session.user.id, deliveryDate);

  if (!order) return res.redirect("/order/paper-goods/select-date");

  const orderItems = db
    .prepare(
      `SELECT oi.* FROM order_items oi WHERE oi.order_id = ? AND oi.item_id IN (
         SELECT i.id FROM items i JOIN categories c ON c.id = i.category_id WHERE c.slug = 'paper'
       ) ORDER BY oi.id`
    )
    .all(order.id);

  res.render("order-complete", { deliveryDate, orderItems, isLate: !!order.is_late, area: "paper" });
});

// ---------- Shop: Grab n Go — its own ordering area, not part of Food Order ----------
// Shares the same orders/order_items tables as food (keyed by shop_id +
// delivery_date), scoped strictly to the 'cans' category on every read,
// write and delete so this area never touches Food's or Paper Goods' lines.

app.get("/order/grab-n-go/select-date", requireAuth, requireRole("shop"), (req, res) => {
  const upcoming = upcomingOrdersForArea(req.session.user.id, "cans");

  res.render("order-select-date", { minDate: tomorrow(), upcoming, area: "cans" });
});

app.get("/order/grab-n-go", requireAuth, requireRole("shop"), (req, res) => {
  const deliveryDate = req.query.date;
  if (!isValidFutureDate(deliveryDate)) return res.redirect("/order/grab-n-go/select-date");

  const categories = db.prepare("SELECT * FROM categories WHERE slug = 'cans' ORDER BY sort_order").all();
  const items = db
    .prepare("SELECT * FROM items WHERE active = 1 AND (shop_id IS NULL OR shop_id = ?) ORDER BY sort_order")
    .all(req.session.user.id);

  const existingOrder = db
    .prepare("SELECT * FROM orders WHERE shop_id = ? AND delivery_date = ?")
    .get(req.session.user.id, deliveryDate);

  const parRows = db
    .prepare("SELECT item_id, par_level, par_level_weekend FROM shop_item_pars WHERE shop_id = ?")
    .all(req.session.user.id);
  const parByItemId = {};
  parRows.forEach((p) => (parByItemId[p.item_id] = effectivePar(p, deliveryDate)));

  const existingQuantities = {};
  const existingStock = {};
  if (existingOrder) {
    const orderItems = db.prepare("SELECT * FROM order_items WHERE order_id = ?").all(existingOrder.id);
    for (const oi of orderItems) {
      if (oi.item_id) {
        existingQuantities[oi.item_id] = oi.quantity;
        if (oi.current_stock !== null) existingStock[oi.item_id] = oi.current_stock;
      }
    }
  }

  categories.forEach((cat) => {
    cat.items = items.filter((i) => i.category_id === cat.id);
  });

  const submitted = categories.some((cat) => cat.items.some((i) => existingQuantities[i.id] !== undefined));
  const isLateNow = deliveryDate === tomorrow() && isLateSubmission();

  res.render("order", {
    deliveryDate,
    categories,
    parByItemId,
    existingQuantities,
    existingStock,
    existingCustomNotes: "",
    submitted,
    isLateNow,
    cutoffHour: ORDER_CUTOFF_HOUR,
    area: "cans",
  });
});

app.post("/order/grab-n-go", requireAuth, requireRole("shop"), (req, res) => {
  const deliveryDate = req.body.delivery_date;
  if (!isValidFutureDate(deliveryDate)) return res.redirect("/order/grab-n-go/select-date");

  const shopId = req.session.user.id;
  const isLate = deliveryDate === tomorrow() && isLateSubmission();

  const items = db
    .prepare(
      `SELECT i.* FROM items i JOIN categories c ON c.id = i.category_id
       WHERE i.active = 1 AND (i.shop_id IS NULL OR i.shop_id = ?) AND c.slug = 'cans'`
    )
    .all(shopId);
  const parRows = db.prepare("SELECT item_id FROM shop_item_pars WHERE shop_id = ?").all(shopId);
  const parItemIds = new Set(parRows.map((p) => p.item_id));

  let order = db.prepare("SELECT * FROM orders WHERE shop_id = ? AND delivery_date = ?").get(shopId, deliveryDate);
  const isEdit = !!order && orderHasArea(order.id, "cans");

  if (order) {
    db.prepare(
      `DELETE FROM order_items WHERE order_id = ? AND item_id IN (
         SELECT i.id FROM items i JOIN categories c ON c.id = i.category_id WHERE c.slug = 'cans'
       )`
    ).run(order.id);
    db.prepare("UPDATE orders SET updated_at = CURRENT_TIMESTAMP, is_late = ?, placed_by = ? WHERE id = ?").run(
      isLate ? 1 : 0,
      req.session.staffMember.name,
      order.id
    );
  } else {
    const { lastInsertRowid } = db
      .prepare("INSERT INTO orders (shop_id, delivery_date, is_late, placed_by) VALUES (?, ?, ?, ?)")
      .run(shopId, deliveryDate, isLate ? 1 : 0, req.session.staffMember.name);
    order = { id: lastInsertRowid };
  }

  const insertOrderItem = db.prepare(
    "INSERT INTO order_items (order_id, item_id, name, unit, quantity, current_stock, note) VALUES (?, ?, ?, ?, ?, ?, ?)"
  );

  const orderedItems = [];
  for (const item of items) {
    const raw = req.body[`item_${item.id}`];
    const qty = parseFloat(raw);
    let stock = null;
    if (parItemIds.has(item.id)) {
      const rawStock = req.body[`stock_${item.id}`];
      if (rawStock !== undefined && rawStock !== "") stock = parseInt(rawStock, 10);
    }
    if (qty && qty > 0) {
      insertOrderItem.run(order.id, item.id, item.name, item.unit, qty, stock, null);
      orderedItems.push({ name: item.name, unit: item.unit, quantity: qty, kitchenSection: item.kitchen_section });
    }
  }

  sendOrderEmail(req.session.user, formatDate(deliveryDate), orderedItems, [], isLate, isEdit, "Grab n Go", req.session.staffMember.name);

  res.redirect(`/order/grab-n-go/complete?date=${deliveryDate}`);
});

app.get("/order/grab-n-go/complete", requireAuth, requireRole("shop"), (req, res) => {
  const deliveryDate = req.query.date;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(deliveryDate || "")) return res.redirect("/order/grab-n-go/select-date");

  const order = db
    .prepare("SELECT * FROM orders WHERE shop_id = ? AND delivery_date = ?")
    .get(req.session.user.id, deliveryDate);

  if (!order) return res.redirect("/order/grab-n-go/select-date");

  const orderItems = db
    .prepare(
      `SELECT oi.* FROM order_items oi WHERE oi.order_id = ? AND oi.item_id IN (
         SELECT i.id FROM items i JOIN categories c ON c.id = i.category_id WHERE c.slug = 'cans'
       ) ORDER BY oi.id`
    )
    .all(order.id);

  res.render("order-complete", { deliveryDate, orderItems, isLate: !!order.is_late, area: "cans" });
});

// ---------- Kitchen: dashboard ----------

// Admin hub: pick a shop to drill into, or jump to today's combined prep list.
app.get("/kitchen", requireAuth, requireRole("kitchen"), (req, res) => {
  const shops = db
    .prepare("SELECT * FROM users WHERE role = 'shop' AND slug != 'melbournecentral' ORDER BY name")
    .all();
  const reportingShops = Object.entries(SHOP_INTEGRATIONS).map(([slug, config]) => ({
    slug,
    name: config.displayName,
  }));
  res.render("kitchen-hub", { shops, reportingShops, msg: req.query.msg || null, error: req.query.error || null });
});

app.get("/kitchen/shop/:slug", requireAuth, requireRole("kitchen"), (req, res) => {
  const shop = db.prepare("SELECT * FROM users WHERE slug = ? AND role = 'shop'").get(req.params.slug);
  if (!shop) return res.status(404).send("Shop not found");
  const reportingSlug = shop.slug === "mooneeponds" ? "quartertwo" : shop.slug;
  res.render("kitchen-shop-hub", { shop, hasReports: Boolean(SHOP_INTEGRATIONS[reportingSlug]) });
});

// Food and Paper Goods orders share the same orders/order_items tables
// (see POST /order and POST /order/paper-goods), so the admin orders view
// is split by category here rather than by a different data source.
function renderShopOrders(category) {
  const categoryLabel =
    category === "paper" ? "Paper Goods Orders" : category === "cans" ? "Grab n Go Orders" : "Food Orders";
  const basePath = category === "paper" ? "orders/paper-goods" : category === "cans" ? "orders/grab-n-go" : "orders";
  const datesItemsClause =
    category === "paper"
      ? "oi.item_id IS NOT NULL AND c.slug = 'paper'"
      : category === "cans"
      ? "oi.item_id IS NOT NULL AND c.slug = 'cans'"
      : "(oi.item_id IS NULL OR (c.slug != 'paper' AND c.slug != 'cans'))";

  return (req, res) => {
    const shop = db.prepare("SELECT * FROM users WHERE slug = ? AND role = 'shop'").get(req.params.slug);
    if (!shop) return res.status(404).send("Shop not found");

    const dates = db
      .prepare(
        `SELECT o.delivery_date, o.status, o.is_late,
                SUM(CASE WHEN ${datesItemsClause} THEN oi.quantity ELSE 0 END) AS total_items
         FROM orders o
         LEFT JOIN order_items oi ON oi.order_id = o.id
         LEFT JOIN items i ON i.id = oi.item_id
         LEFT JOIN categories c ON c.id = i.category_id
         WHERE o.shop_id = ?
         GROUP BY o.id
         HAVING total_items > 0
         ORDER BY o.delivery_date DESC`
      )
      .all(shop.id);

    let selected = null;
    if (req.query.date) {
      const order = db
        .prepare("SELECT * FROM orders WHERE shop_id = ? AND delivery_date = ?")
        .get(shop.id, req.query.date);
      if (order) {
        const items = db
          .prepare(
            `SELECT oi.* FROM order_items oi
             LEFT JOIN items i ON i.id = oi.item_id
             LEFT JOIN categories c ON c.id = i.category_id
             WHERE oi.order_id = ? AND ${datesItemsClause}
             ORDER BY oi.id`
          )
          .all(order.id);
        selected = { order, items };
      }
    }

    res.render("kitchen-shop-orders", {
      shop,
      dates,
      selected,
      selectedDate: req.query.date || null,
      categoryLabel,
      basePath,
    });
  };
}

app.get("/kitchen/shop/:slug/orders", requireAuth, requireRole("kitchen"), renderShopOrders("food"));
app.get("/kitchen/shop/:slug/orders/paper-goods", requireAuth, requireRole("kitchen"), renderShopOrders("paper"));
app.get("/kitchen/shop/:slug/orders/grab-n-go", requireAuth, requireRole("kitchen"), renderShopOrders("cans"));

app.get("/kitchen/shop/:slug/eod-cash", requireAuth, requireRole("kitchen"), (req, res) => {
  const shop = db.prepare("SELECT * FROM users WHERE slug = ? AND role = 'shop'").get(req.params.slug);
  if (!shop) return res.status(404).send("Shop not found");

  const sheets = db
    .prepare("SELECT * FROM eod_cash_sheets WHERE shop_slug = ? ORDER BY report_date DESC, sheet_type ASC")
    .all(shop.slug);

  res.render("kitchen-shop-eod-cash", { shop, sheets });
});

app.get("/kitchen/shop/:slug/stock-checks", requireAuth, requireRole("kitchen"), (req, res) => {
  const shop = db.prepare("SELECT * FROM users WHERE slug = ? AND role = 'shop'").get(req.params.slug);
  if (!shop) return res.status(404).send("Shop not found");

  const checks = db
    .prepare("SELECT * FROM stock_checks WHERE shop_slug = ? ORDER BY check_date DESC")
    .all(shop.slug);

  let selected = null;
  if (req.query.date) {
    const check = checks.find((c) => c.check_date === req.query.date);
    if (check) {
      const items = db
        .prepare("SELECT * FROM stock_check_entries WHERE stock_check_id = ? ORDER BY id")
        .all(check.id);
      selected = { check, items };
    }
  }

  res.render("kitchen-shop-stock-checks", { shop, checks, selected, selectedDate: req.query.date || null });
});

// Same split as orders above: one real combined invoice is actually
// invoiced/emailed/logged per shop per week (see invoice_log and the
// Sunday auto-send), but the admin can view a Food-only or Paper-Goods-only
// breakdown of that same week on demand — these PDFs are generated fresh,
// not stored separately.
function renderShopInvoices(category) {
  const categoryLabel =
    category === "paper"
      ? "Paper Goods Order Invoices"
      : category === "cans"
      ? "Grab n Go Order Invoices"
      : "Food Order Invoices";
  const basePath = category === "paper" ? "invoices/paper-goods" : category === "cans" ? "invoices/grab-n-go" : "invoices";

  return (req, res) => {
    const shop = db.prepare("SELECT * FROM users WHERE slug = ? AND role = 'shop'").get(req.params.slug);
    if (!shop) return res.status(404).send("Shop not found");

    const weeks = db
      .prepare("SELECT week_start_date, sent_at FROM invoice_log WHERE shop_id = ? ORDER BY week_start_date DESC")
      .all(shop.id);

    res.render("kitchen-shop-invoices", { shop, weeks, categoryLabel, basePath });
  };
}

function renderInvoicePdf(category) {
  return async (req, res) => {
    const shop = db.prepare("SELECT * FROM users WHERE slug = ? AND role = 'shop'").get(req.params.slug);
    if (!shop) return res.status(404).send("Shop not found");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(req.params.weekStart)) return res.status(400).send("Invalid week");

    try {
      // weekStart here is already an authoritative week-start value as
      // stored in invoice_log — Monday for older invoices, Sunday going
      // forward — never re-snap it to a canonical weekday, just take the
      // 7-day window starting there, exactly as it was actually invoiced.
      const weekStart = req.params.weekStart;
      const weekEnd = addDays(weekStart, 6);
      const { dailyBreakdown, weeklyTotals } = buildWeeklyInvoiceData(shop.id, weekStart, weekEnd, category);
      const pdfShop =
        category === "paper"
          ? { ...shop, name: `${shop.name} (Paper Goods)` }
          : category === "cans"
          ? { ...shop, name: `${shop.name} (Grab n Go)` }
          : shop;
      const pdfBuffer = await buildWeeklySummaryPdf(
        pdfShop,
        formatDate(weekStart),
        formatDate(weekEnd),
        dailyBreakdown,
        weeklyTotals
      );
      const filenamePrefix =
        category === "paper" ? "weekly-invoice-paper-goods" : category === "cans" ? "weekly-invoice-grab-n-go" : "weekly-invoice";
      res.set("Content-Type", "application/pdf");
      res.set("Content-Disposition", `inline; filename="${filenamePrefix}-${shop.slug}-${weekStart}.pdf"`);
      res.send(pdfBuffer);
    } catch (err) {
      res.status(500).send(`Failed to build invoice: ${err.message}`);
    }
  };
}

app.get("/kitchen/shop/:slug/invoices", requireAuth, requireRole("kitchen"), renderShopInvoices("food"));
app.get("/kitchen/shop/:slug/invoices/paper-goods", requireAuth, requireRole("kitchen"), renderShopInvoices("paper"));
app.get("/kitchen/shop/:slug/invoices/grab-n-go", requireAuth, requireRole("kitchen"), renderShopInvoices("cans"));
app.get("/kitchen/shop/:slug/invoices/:weekStart.pdf", requireAuth, requireRole("kitchen"), renderInvoicePdf("food"));
app.get(
  "/kitchen/shop/:slug/invoices/paper-goods/:weekStart.pdf",
  requireAuth,
  requireRole("kitchen"),
  renderInvoicePdf("paper")
);
app.get(
  "/kitchen/shop/:slug/invoices/grab-n-go/:weekStart.pdf",
  requireAuth,
  requireRole("kitchen"),
  renderInvoicePdf("cans")
);

// Rebuilds and re-emails an already-sent weekly invoice — e.g. after
// fixing item prices, so the PDF reflects the correction. Independent of
// invoice_log (which only gates the automatic Sunday send), so this can be
// triggered any time without affecting that schedule.
app.post("/kitchen/shop/:slug/invoices/:weekStart/resend", requireAuth, requireRole("kitchen"), async (req, res) => {
  const shop = db.prepare("SELECT * FROM users WHERE slug = ? AND role = 'shop'").get(req.params.slug);
  if (!shop) return res.status(404).json({ error: "Shop not found" });
  if (!process.env.GMAIL_APP_PASSWORD) return res.status(400).json({ error: "GMAIL_APP_PASSWORD is missing" });

  try {
    const weekStart = req.params.weekStart;
    const weekEnd = addDays(weekStart, 6);

    const attachments = [];
    const sections = [];

    const food = buildWeeklyInvoiceData(shop.id, weekStart, weekEnd, "food");
    if (food.weeklyTotals.length > 0) {
      const foodPdf = await buildWeeklySummaryPdf(shop, formatDate(weekStart), formatDate(weekEnd), food.dailyBreakdown, food.weeklyTotals);
      attachments.push({ filename: `weekly-invoice-${shop.slug}-${weekStart}.pdf`, content: foodPdf.toString("base64") });
      sections.push("Food");
    }

    const paper = buildWeeklyInvoiceData(shop.id, weekStart, weekEnd, "paper");
    if (paper.weeklyTotals.length > 0) {
      const paperPdf = await buildWeeklySummaryPdf(
        { ...shop, name: `${shop.name} (Paper Goods)` },
        formatDate(weekStart),
        formatDate(weekEnd),
        paper.dailyBreakdown,
        paper.weeklyTotals
      );
      attachments.push({
        filename: `weekly-invoice-paper-goods-${shop.slug}-${weekStart}.pdf`,
        content: paperPdf.toString("base64"),
      });
      sections.push("Paper Goods");
    }

    const cans = buildWeeklyInvoiceData(shop.id, weekStart, weekEnd, "cans");
    if (cans.weeklyTotals.length > 0) {
      const cansPdf = await buildWeeklySummaryPdf(
        { ...shop, name: `${shop.name} (Grab n Go)` },
        formatDate(weekStart),
        formatDate(weekEnd),
        cans.dailyBreakdown,
        cans.weeklyTotals
      );
      attachments.push({
        filename: `weekly-invoice-grab-n-go-${shop.slug}-${weekStart}.pdf`,
        content: cansPdf.toString("base64"),
      });
      sections.push("Grab n Go");
    }

    const to = (req.body && req.body.to) || DAILY_REPORT_EMAIL_TO;
    await sendEmail({
      to,
      subject: `RESENT Weekly Invoices — ${shop.name} — ${weekStart} to ${weekEnd}`,
      text: `Re-sent: itemised weekly invoice(s) for ${shop.name} covering ${weekStart} to ${weekEnd} — ${sections.join(" and ") || "nothing to invoice"}.`,
      attachments,
    });

    res.json({ ok: true, to });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/kitchen/shop/:slug/cogs", requireAuth, requireRole("kitchen"), (req, res) => {
  const shop = db.prepare("SELECT * FROM users WHERE slug = ? AND role = 'shop'").get(req.params.slug);
  if (!shop) return res.status(404).send("Shop not found");

  const cogsMap = COGS_BY_SHOP[shop.slug] || {};
  const items = Object.entries(cogsMap)
    .map(([name, cents]) => ({ name, dollars: cents / 100 }))
    .sort((a, b) => a.name.localeCompare(b.name));

  res.render("kitchen-shop-cogs", { shop, items });
});

// Uber Eats sales placed through Square (see the uber_eats_* columns on
// square_daily_totals, written nightly by snapshotSquareDay) — separate
// from the manual eod_cash_sheets Uber field used by shops whose Uber
// orders don't flow through Square. Only counts from the day the
// integration was actually turned on (UBER_EATS_TRACKING_START_DATE in
// shop-reports.js), even though Square itself tags some earlier orders too.
// Best/worst sellers come from square_uber_item_sales (same nightly job) —
// both this page and the general /kitchen/admin/uber page below share this.
function getUberSalesViewData(reportingSlug, fromDate, toDate) {
  const connected = Boolean(SHOP_INTEGRATIONS[reportingSlug]);
  if (!connected) return { connected: false, rows: [], bestSellers: [], worstSellers: [], itemCount: 0 };

  const rows = db
    .prepare(
      `SELECT date, net_sales_cents, uber_eats_net_sales_cents, uber_eats_order_count,
              order_ahead_net_sales_cents, order_ahead_order_count
       FROM square_daily_totals WHERE shop_slug = ? AND date >= ?
       ORDER BY date DESC LIMIT 60`
    )
    .all(reportingSlug, UBER_EATS_TRACKING_START_DATE);

  const itemMap = {};
  for (const r of readSquareUberItemSales(db, [reportingSlug], fromDate, toDate)) {
    const key = r.variation_name ? `${r.item_name} (${r.variation_name})` : r.item_name;
    if (!itemMap[key]) itemMap[key] = { name: key, qty: 0, revenueCents: 0 };
    itemMap[key].qty += r.quantity;
    itemMap[key].revenueCents += r.net_revenue_cents;
  }
  const items = Object.values(itemMap);
  const bestSellers = [...items].sort((a, b) => b.qty - a.qty).slice(0, 10);
  const worstSellers = [...items].sort((a, b) => a.qty - b.qty).slice(0, 10);

  return { connected: true, rows, bestSellers, worstSellers, itemCount: items.length };
}

function resolveUberDateRange(req) {
  const yesterday = addDays(melbourneDateString(), -1); // today isn't in the permanent store yet
  const toDate =
    /^\d{4}-\d{2}-\d{2}$/.test(req.query.to || "") && req.query.to <= yesterday ? req.query.to : yesterday;
  const fromDate = /^\d{4}-\d{2}-\d{2}$/.test(req.query.from || "") ? req.query.from : addDays(toDate, -29);
  return { fromDate, toDate, maxDate: yesterday };
}

app.get("/kitchen/shop/:slug/uber-sales", requireAuth, requireRole("kitchen"), (req, res) => {
  const shop = db.prepare("SELECT * FROM users WHERE slug = ? AND role = 'shop'").get(req.params.slug);
  if (!shop) return res.status(404).send("Shop not found");

  const reportingSlug = shop.slug === "mooneeponds" ? "quartertwo" : shop.slug;
  const { fromDate, toDate, maxDate } = resolveUberDateRange(req);
  const data = getUberSalesViewData(reportingSlug, fromDate, toDate);

  res.render("kitchen-shop-uber-sales", {
    shop,
    trackingStartDate: UBER_EATS_TRACKING_START_DATE,
    uberTakeRate: UBER_ESTIMATED_TAKE_RATE,
    fromDate,
    toDate,
    maxDate,
    showSwitcher: false,
    shops: [],
    pageAction: `/kitchen/shop/${shop.slug}/uber-sales`,
    ...data,
  });
});

// Transactions lookup — every Square sale for a shop over a date range,
// each labelled with payment type + channel ("Card · Order Ahead",
// "Cash · In-store", "Uber Eats payment"), filterable by channel. Past days
// come from square_transactions (saved nightly), today is live from Square
// — same data as the search_square_transactions MCP tool. Works from the
// admin hub (shop picker) and from each shop's hub (?shop= preset).
const TRANSACTIONS_MAX_DAYS = 92;
app.get("/kitchen/admin/transactions", requireAuth, requireRole("kitchen"), async (req, res) => {
  const shops = Object.entries(SHOP_INTEGRATIONS).map(([slug, config]) => ({
    slug: slug === "quartertwo" ? "mooneeponds" : slug,
    name: config.displayName,
  }));
  const requested = req.query.shop === "quartertwo" ? "mooneeponds" : req.query.shop;
  const shop = shops.find((s) => s.slug === requested) || shops[0];
  const today = melbourneDateString();
  const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || "");
  let toDate = isDate(req.query.to) && req.query.to <= today ? req.query.to : today;
  let fromDate = isDate(req.query.from) ? req.query.from : toDate;
  if (fromDate > toDate) [fromDate, toDate] = [toDate, fromDate];
  if (fromDate < addDays(toDate, -(TRANSACTIONS_MAX_DAYS - 1))) fromDate = addDays(toDate, -(TRANSACTIONS_MAX_DAYS - 1));
  const channel = normalizeChannel(req.query.channel);

  let rows = [];
  let errors = {};
  let note = "";
  let loadError = null;
  try {
    ({ rows, errors, note } = await getSquareTransactionsData([shop.slug], fromDate, toDate, channel));
  } catch (err) {
    loadError = err.message;
  }
  rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  const channelLabel = (c) => (c ? CHANNEL_LABELS[c] || c : "Not yet tagged");
  const summary = {};
  for (const r of rows) {
    const key = channelLabel(r.channel);
    if (!summary[key]) summary[key] = { count: 0, cents: 0 };
    summary[key].count += 1;
    summary[key].cents += r.totalCents;
  }
  // Per-day Order Ahead / Uber Eats counts for the range, from the same rows.
  const byDay = {};
  const melbourneDay = new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Melbourne" });
  for (const r of rows) {
    const day = melbourneDay.format(new Date(r.createdAt));
    if (!byDay[day]) byDay[day] = { day, count: 0, cents: 0, oaCount: 0, oaCents: 0, uberCount: 0, uberCents: 0 };
    byDay[day].count += 1;
    byDay[day].cents += r.totalCents;
    if (r.channel === "order_ahead") {
      byDay[day].oaCount += 1;
      byDay[day].oaCents += r.totalCents;
    } else if (r.channel === "uber") {
      byDay[day].uberCount += 1;
      byDay[day].uberCents += r.totalCents;
    }
  }

  res.render("kitchen-transactions", {
    shops,
    shop,
    fromDate,
    toDate,
    maxDate: today,
    channel,
    channels: CHANNELS.map((c) => ({ value: c, label: CHANNEL_LABELS[c] })),
    rows: rows.slice(0, 1000).map((r) => ({
      ...r,
      label: r.channel ? formatPaymentWithChannel(r.paymentType, r.channel) : r.paymentType,
    })),
    totalRows: rows.length,
    totalCents: rows.reduce((s, r) => s + r.totalCents, 0),
    summary: Object.entries(summary).sort((a, b) => b[1].cents - a[1].cents),
    byDay: Object.values(byDay).sort((a, b) => b.day.localeCompare(a.day)),
    errors: Object.values(errors),
    note,
    loadError,
    backHref: req.query.from_shop ? `/kitchen/shop/${shop.slug}` : "/kitchen",
    backLabel: req.query.from_shop ? shop.name : "Admin",
  });
});

// General "Uber Sales" admin page — same data/view as above, but with a
// shop switcher, for when there's no shop hub page already in context.
app.get("/kitchen/admin/uber", requireAuth, requireRole("kitchen"), (req, res) => {
  const shops = Object.entries(SHOP_INTEGRATIONS).map(([slug, config]) => ({ slug, name: config.displayName }));
  const reportingSlug = SHOP_INTEGRATIONS[req.query.shop] ? req.query.shop : shops[0].slug;
  const { fromDate, toDate, maxDate } = resolveUberDateRange(req);
  const data = getUberSalesViewData(reportingSlug, fromDate, toDate);

  res.render("kitchen-shop-uber-sales", {
    shop: { name: SHOP_INTEGRATIONS[reportingSlug].displayName, slug: reportingSlug },
    trackingStartDate: UBER_EATS_TRACKING_START_DATE,
    uberTakeRate: UBER_ESTIMATED_TAKE_RATE,
    fromDate,
    toDate,
    maxDate,
    showSwitcher: true,
    shops,
    pageAction: "/kitchen/admin/uber",
    ...data,
  });
});

// Staff PINs — the real front door for shop-side login (see /staff-login).
// Pulled from Tanda (the single source of truth for who's actually staff)
// rather than typed in by hand, so leavers/new hires stay in sync with
// whatever Joel already maintains there.
function generateUniquePin() {
  const existing = new Set(db.prepare("SELECT pin FROM staff_pins").all().map((r) => r.pin));
  let pin;
  do {
    pin = String(Math.floor(1000 + Math.random() * 9000));
  } while (existing.has(pin));
  return pin;
}

app.get("/kitchen/admin/staff-pins", requireAuth, requireRole("kitchen"), async (req, res) => {
  let tandaUsers = [];
  let tandaError = null;
  if (!process.env.TANDA_ACCESS_TOKEN) {
    tandaError = "TANDA_ACCESS_TOKEN is missing";
  } else {
    try {
      tandaUsers = await fetchTandaUsers();
    } catch (err) {
      tandaError = err.message;
    }
  }

  const existingPins = db.prepare("SELECT * FROM staff_pins ORDER BY name").all();
  const byTandaId = new Map(existingPins.map((p) => [p.tanda_user_id, p]));

  const staff = tandaUsers
    .map((u) => ({
      tandaUserId: u.id,
      name: (u.name || "").trim() || `Employee #${u.id}`,
      pinRow: byTandaId.get(u.id) || null,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const newCount = staff.filter((s) => !s.pinRow).length;

  res.render("kitchen-staff-pins", {
    staff,
    tandaError,
    newCount,
    saved: req.query.saved === "1",
    error: req.query.error || null,
  });
});

app.post("/kitchen/admin/staff-pins/sync", requireAuth, requireRole("kitchen"), async (req, res) => {
  if (!process.env.TANDA_ACCESS_TOKEN) return res.redirect("/kitchen/admin/staff-pins");
  const tandaUsers = await fetchTandaUsers();
  const insert = db.prepare("INSERT INTO staff_pins (tanda_user_id, name, pin) VALUES (?, ?, ?)");
  for (const u of tandaUsers) {
    const exists = db.prepare("SELECT 1 FROM staff_pins WHERE tanda_user_id = ?").get(u.id);
    if (exists) continue;
    const name = (u.name || "").trim() || `Employee #${u.id}`;
    insert.run(u.id, name, generateUniquePin());
  }
  res.redirect("/kitchen/admin/staff-pins?saved=1");
});

app.post("/kitchen/admin/staff-pins/:id/regenerate", requireAuth, requireRole("kitchen"), (req, res) => {
  db.prepare("UPDATE staff_pins SET pin = ? WHERE id = ?").run(generateUniquePin(), req.params.id);
  res.redirect("/kitchen/admin/staff-pins?saved=1");
});

app.post("/kitchen/admin/staff-pins/:id/set", requireAuth, requireRole("kitchen"), (req, res) => {
  const pin = (req.body.pin || "").trim();
  if (!/^\d{4}$/.test(pin)) {
    return res.redirect("/kitchen/admin/staff-pins?error=" + encodeURIComponent("PIN must be exactly 4 digits."));
  }
  const taken = db.prepare("SELECT name FROM staff_pins WHERE pin = ? AND id != ?").get(pin, req.params.id);
  if (taken) {
    return res.redirect(
      "/kitchen/admin/staff-pins?error=" + encodeURIComponent(`${pin} is already ${taken.name}'s PIN.`)
    );
  }
  db.prepare("UPDATE staff_pins SET pin = ? WHERE id = ?").run(pin, req.params.id);
  res.redirect("/kitchen/admin/staff-pins?saved=1");
});

app.post("/kitchen/admin/staff-pins/:id/toggle", requireAuth, requireRole("kitchen"), (req, res) => {
  db.prepare("UPDATE staff_pins SET active = 1 - active WHERE id = ?").run(req.params.id);
  res.redirect("/kitchen/admin/staff-pins?saved=1");
});

// Placeholder — not built yet, needs real quantities/formulas from Joel the
// same way the cookie baking list was set up.
app.get("/kitchen/shop/:slug/chia-oats-prep", requireAuth, requireRole("kitchen"), (req, res) => {
  const shop = db.prepare("SELECT * FROM users WHERE slug = ? AND role = 'shop'").get(req.params.slug);
  if (!shop) return res.status(404).send("Shop not found");
  res.render("kitchen-shop-placeholder", {
    shop,
    title: "Chia & Oats Prep",
    message: "Not set up yet — needs real prep quantities before this can show anything useful.",
  });
});

// Combined cookie-baking schedule (choc chip / M&M per weekday) — one total
// across Essendon, Highpoint and Quarter Two, not split per shop, which is
// why this lives at its own path rather than under one shop.
app.get("/kitchen/baking-list", requireAuth, requireRole("kitchen"), (req, res) => {
  const targets = db.prepare("SELECT * FROM cookie_bake_targets ORDER BY weekday").all();
  const weekdayNames = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const rows = targets.map((t) => ({
    day: weekdayNames[t.weekday],
    chocchip: t.chocchip_qty,
    mnm: t.mnm_qty,
  }));
  res.render("kitchen-baking-list", { rows });
});

// Today's (or any date's) combined prep list across all shops — the
// kitchen's actual baking/packing list. Formerly lived at bare /kitchen.
app.get("/kitchen/today", requireAuth, requireRole("kitchen"), (req, res) => {
  const deliveryDate = req.query.date || tomorrow();

  const shops = db
    .prepare("SELECT * FROM users WHERE role = 'shop' AND slug != 'melbournecentral' ORDER BY name")
    .all();

  const orders = db
    .prepare("SELECT * FROM orders WHERE delivery_date = ?")
    .all(deliveryDate);

  // Paper Goods and Grab n Go are separate ordering areas, not something the
  // kitchen preps/bakes — excluded from this food prep list the same way
  // everywhere else keeps the three areas apart.
  const ordersByShopId = {};
  for (const order of orders) {
    const orderItems = db
      .prepare(
        `SELECT oi.* FROM order_items oi WHERE oi.order_id = ? AND (oi.item_id IS NULL OR oi.item_id IN (
           SELECT i.id FROM items i JOIN categories c ON c.id = i.category_id WHERE c.slug != 'paper' AND c.slug != 'cans'
         )) ORDER BY oi.id`
      )
      .all(order.id);
    ordersByShopId[order.shop_id] = { order, items: orderItems };
  }

  const totals = {};
  for (const order of orders) {
    const orderItems = ordersByShopId[order.shop_id].items;
    for (const oi of orderItems) {
      if (!oi.item_id) continue;
      const key = oi.name;
      if (!totals[key]) totals[key] = { name: oi.name, unit: oi.unit, quantity: 0 };
      totals[key].quantity += oi.quantity;
    }
  }
  const totalsList = Object.values(totals).sort((a, b) =>
    a.name.localeCompare(b.name)
  );

  res.render("kitchen", {
    deliveryDate,
    shops,
    ordersByShopId,
    totalsList,
  });
});

app.get("/kitchen/history", requireAuth, requireRole("kitchen"), (req, res) => {
  const dates = db
    .prepare(
      `SELECT o.delivery_date,
              COUNT(DISTINCT o.shop_id) AS shop_count,
              COUNT(DISTINCT CASE WHEN o.status = 'prepared' THEN o.id END) AS prepared_count,
              COUNT(DISTINCT CASE WHEN o.is_late = 1 THEN o.id END) AS late_count,
              SUM(CASE WHEN oi.item_id IS NOT NULL THEN oi.quantity ELSE 0 END) AS total_items
       FROM orders o
       LEFT JOIN order_items oi ON oi.order_id = o.id
       GROUP BY o.delivery_date
       ORDER BY o.delivery_date DESC`
    )
    .all();

  const totalShops = db
    .prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'shop'")
    .get().c;

  res.render("kitchen-history", { dates, totalShops, cleared: req.query.cleared === "1" });
});

app.post("/kitchen/history/clear", requireAuth, requireRole("kitchen"), (req, res) => {
  // No ON DELETE CASCADE enforcement without PRAGMA foreign_keys=ON, so
  // delete order_items explicitly before orders rather than relying on it.
  db.prepare("DELETE FROM order_items").run();
  db.prepare("DELETE FROM orders").run();
  res.redirect("/kitchen/history?cleared=1");
});

app.get(
  "/kitchen/packing-slip/:shopId",
  requireAuth,
  requireRole("kitchen"),
  (req, res) => {
    const deliveryDate = req.query.date || tomorrow();
    const shop = db.prepare("SELECT * FROM users WHERE id = ?").get(req.params.shopId);
    const order = db
      .prepare("SELECT * FROM orders WHERE shop_id = ? AND delivery_date = ?")
      .get(req.params.shopId, deliveryDate);

    const items = order
      ? db.prepare("SELECT * FROM order_items WHERE order_id = ? ORDER BY id").all(order.id)
      : [];

    res.render("packing-slip", { shop, deliveryDate, items });
  }
);

app.post(
  "/kitchen/orders/:orderId/status",
  requireAuth,
  requireRole("kitchen"),
  (req, res) => {
    const status = req.body.status === "prepared" ? "prepared" : "submitted";
    db.prepare("UPDATE orders SET status = ? WHERE id = ?").run(
      status,
      req.params.orderId
    );
    res.redirect(req.get("Referer") || "/kitchen");
  }
);

// ---------- Kitchen: manage item catalog ----------

app.get("/kitchen/items", requireAuth, requireRole("kitchen"), (req, res) => {
  const categories = db
    .prepare("SELECT * FROM categories WHERE is_custom = 0 ORDER BY sort_order")
    .all();
  const items = db.prepare("SELECT * FROM items ORDER BY category_id, sort_order").all();
  categories.forEach((cat) => {
    cat.items = items.filter((i) => i.category_id === cat.id);
  });
  const shops = db.prepare("SELECT * FROM users WHERE role = 'shop' AND slug != 'melbournecentral' ORDER BY name").all();
  const kitchenSections = KITCHEN_SECTION_ORDER.map((key) => ({ key, label: KITCHEN_SECTION_LABELS[key] }));
  res.render("admin-items", { categories, shops, kitchenSections, saved: req.query.saved === "1" });
});

app.post("/kitchen/items", requireAuth, requireRole("kitchen"), (req, res) => {
  const { category_id, name, unit, price, shop_id, kitchen_section } = req.body;
  if (name && name.trim() && category_id) {
    const maxOrder = db
      .prepare("SELECT COALESCE(MAX(sort_order), 0) AS m FROM items WHERE category_id = ?")
      .get(category_id).m;
    const priceVal = price && price.trim() !== "" ? parseFloat(price) : null;
    const shopIdVal = shop_id && shop_id.trim() !== "" ? parseInt(shop_id, 10) : null;
    const sectionVal = KITCHEN_SECTION_ORDER.includes(kitchen_section) ? kitchen_section : "extras";
    db.prepare(
      "INSERT INTO items (category_id, name, unit, sort_order, price, shop_id, kitchen_section) VALUES (?, ?, ?, ?, ?, ?, ?)"
    ).run(
      category_id,
      name.trim(),
      (unit || "ea").trim(),
      maxOrder + 1,
      isNaN(priceVal) ? null : priceVal,
      isNaN(shopIdVal) ? null : shopIdVal,
      sectionVal
    );
  }
  res.redirect("/kitchen/items?saved=1");
});

app.post("/kitchen/items/:id/update", requireAuth, requireRole("kitchen"), (req, res) => {
  const { name, unit, price, shop_id, kitchen_section } = req.body;
  const item = db.prepare("SELECT * FROM items WHERE id = ?").get(req.params.id);
  if (item && name && name.trim()) {
    const priceVal = price && price.trim() !== "" ? parseFloat(price) : null;
    const shopIdVal = shop_id && shop_id.trim() !== "" ? parseInt(shop_id, 10) : null;
    const sectionVal = KITCHEN_SECTION_ORDER.includes(kitchen_section) ? kitchen_section : item.kitchen_section;
    db.prepare("UPDATE items SET name = ?, unit = ?, price = ?, shop_id = ?, kitchen_section = ? WHERE id = ?").run(
      name.trim(),
      (unit || "ea").trim(),
      isNaN(priceVal) ? null : priceVal,
      isNaN(shopIdVal) ? null : shopIdVal,
      sectionVal,
      item.id
    );
  }
  res.redirect("/kitchen/items?saved=1");
});

// TEMP: raw Tanda API shapes, for designing the permanent sales/labour store.
// TEMP: check whether Tanda's /schedules endpoint works for past/future dates.
// TEMP: broad sweep of Tanda API v2 endpoints with the new (fuller-scope) token.
app.post("/kitchen/items/:id/toggle", requireAuth, requireRole("kitchen"), (req, res) => {
  const item = db.prepare("SELECT * FROM items WHERE id = ?").get(req.params.id);
  if (item) {
    db.prepare("UPDATE items SET active = ? WHERE id = ?").run(item.active ? 0 : 1, item.id);
  }
  res.redirect("/kitchen/items?saved=1");
});

app.post("/kitchen/items/:id/delete", requireAuth, requireRole("kitchen"), (req, res) => {
  db.prepare("DELETE FROM items WHERE id = ?").run(req.params.id);
  res.redirect("/kitchen/items?saved=1");
});

// ---------- Kitchen: daily shop reports (Square + Tanda) ----------

// Monitoring page for the permanent Square/Tanda snapshot store: last saved
// day per shop, any missing days in the last 30, and recent save failures.
app.get("/kitchen/admin/data-health", requireAuth, requireRole("kitchen"), (req, res) => {
  const health = getDataHealth(db);
  const backfill = getBackfillStatus();
  res.render("kitchen-data-health", {
    health,
    backfill,
    started: req.query.started === "1",
    alreadyRunning: req.query.alreadyRunning === "1",
  });
});

app.post("/kitchen/admin/data-health/backfill", requireAuth, requireRole("kitchen"), (req, res) => {
  const days = Math.min(Math.max(Number(req.body.days) || 30, 1), 400);
  const result = runBackfill(db, days);
  res.redirect(`/kitchen/admin/data-health?${result.started ? "started=1" : "alreadyRunning=1"}`);
});

app.get("/kitchen/admin/data-health/backfill-status", requireAuth, requireRole("kitchen"), (req, res) => {
  res.json(getBackfillStatus());
});

// Re-run the 90-day Order Ahead/Uber/in-store channel backfill by hand
// (it normally runs once on its own after deploy). Returns immediately;
// poll channel-backfill-status for progress.
app.post("/kitchen/admin/data-health/channel-backfill", requireAuth, requireRole("kitchen"), (req, res) => {
  const days = Math.min(Math.max(Number(req.body.days) || 90, 1), 400);
  const status = getChannelBackfillStatus();
  if (status.inProgress) return res.json({ started: false, alreadyRunning: true });
  runChannelBackfill(db, { days, force: true }).catch((err) => console.error("Channel backfill failed:", err.message));
  res.json({ started: true, days });
});

app.get("/kitchen/admin/data-health/channel-backfill-status", requireAuth, requireRole("kitchen"), (req, res) => {
  res.json(getChannelBackfillStatus());
});

// Read-only audit: saved Tanda labour snapshot vs a fresh live Tanda pull,
// for every day the snapshot store has data for. Writes nothing.
app.post("/kitchen/admin/labour-audit", requireAuth, requireRole("kitchen"), (req, res) => {
  const result = runLabourAudit(db);
  res.json(result);
});

app.get("/kitchen/admin/labour-audit/status", requireAuth, requireRole("kitchen"), (req, res) => {
  res.json(getLabourAuditStatus());
});

// Staff paid a flat daily rate rather than Tanda's hourly award costing —
// see salaried_staff_rates in db.js and the override in snapshot-jobs.js.
app.get("/kitchen/admin/salaried-staff", requireAuth, requireRole("kitchen"), (req, res) => {
  res.render("kitchen-salaried-staff", { rates: listSalariedRates(db), saved: req.query.saved === "1" });
});

app.post("/kitchen/admin/salaried-staff", requireAuth, requireRole("kitchen"), (req, res) => {
  const { tanda_user_id, user_name, daily_salary } = req.body;
  const userId = Number(tanda_user_id);
  const salaryCents = Math.round(Number(daily_salary) * 100);
  if (userId && user_name && user_name.trim() && salaryCents > 0) {
    setSalariedRate(db, userId, user_name.trim(), salaryCents);
  }
  res.redirect("/kitchen/admin/salaried-staff?saved=1");
});

app.post("/kitchen/admin/salaried-staff/:tandaUserId/delete", requireAuth, requireRole("kitchen"), (req, res) => {
  removeSalariedRate(db, Number(req.params.tandaUserId));
  res.redirect("/kitchen/admin/salaried-staff?saved=1");
});

// Base hourly pay rate per staff member, pulled from Tanda and refreshed
// weekly (see refreshPayRates/runPayRateRefreshIfDue in snapshot-jobs.js).
// Admin-only — never linked from or rendered on any shop/staff-facing page.
app.get("/kitchen/admin/pay-rates", requireAuth, requireRole("kitchen"), (req, res) => {
  res.render("kitchen-pay-rates", {
    rates: listPayRates(db),
    q: req.query.q || "",
    results: req.query.q ? findPayRateByName(db, req.query.q) : null,
    refreshed: req.query.refreshed === "1",
    error: req.query.error || null,
  });
});

app.post("/kitchen/admin/pay-rates/refresh", requireAuth, requireRole("kitchen"), async (req, res) => {
  try {
    await refreshPayRates(db);
    res.redirect("/kitchen/admin/pay-rates?refreshed=1");
  } catch (err) {
    res.redirect(`/kitchen/admin/pay-rates?error=${encodeURIComponent(err.message)}`);
  }
});

// Square Loyalty — Essendon only (see LOYALTY_SHOPS in shop-reports.js).
// Admin-only — never linked from or rendered on any shop/staff-facing page,
// and the member list here never includes phone numbers.
app.get("/kitchen/admin/loyalty", requireAuth, requireRole("kitchen"), (req, res) => {
  const shopSlug = "essendon";
  const today = melbourneDateString();
  const start = addDays(today, -14);
  res.render("kitchen-loyalty", {
    memberCount: getLoyaltyMemberCount(db, shopSlug),
    regulars: getTopLoyaltyRegulars(db, shopSlug, 10),
    activity: getLoyaltyActivity(db, shopSlug, start, addDays(today, -1)),
    refreshed: req.query.refreshed === "1",
    error: req.query.error || null,
  });
});

app.post("/kitchen/admin/loyalty/refresh", requireAuth, requireRole("kitchen"), async (req, res) => {
  try {
    await refreshLoyaltyMembers(db, "essendon");
    res.redirect("/kitchen/admin/loyalty?refreshed=1");
  } catch (err) {
    res.redirect(`/kitchen/admin/loyalty?error=${encodeURIComponent(err.message)}`);
  }
});

// Someone whose Tanda shifts are filed under the wrong shop (their Tanda
// department doesn't match where they actually work) — see
// staff_shop_reassignments in db.js and shiftBelongsToShop in shop-reports.js,
// which this overrides everywhere labour is calculated (hours, cost, cost
// with super, labour %, hourly, daily reports, P&Ls, dashboards).
app.get("/kitchen/admin/staff-reassignments", requireAuth, requireRole("kitchen"), (req, res) => {
  res.render("kitchen-staff-reassignments", {
    reassignments: getStaffReassignments(db),
    shopIntegrations: SHOP_INTEGRATIONS,
    saved: req.query.saved === "1",
  });
});

app.post("/kitchen/admin/staff-reassignments", requireAuth, requireRole("kitchen"), (req, res) => {
  const { tanda_user_id, user_name, reassigned_shop_slug } = req.body;
  const userId = Number(tanda_user_id);
  if (userId && user_name && user_name.trim() && SHOP_INTEGRATIONS[reassigned_shop_slug]) {
    setStaffReassignment(db, userId, user_name.trim(), reassigned_shop_slug);
  }
  res.redirect("/kitchen/admin/staff-reassignments?saved=1");
});

app.post("/kitchen/admin/staff-reassignments/:tandaUserId/delete", requireAuth, requireRole("kitchen"), (req, res) => {
  removeStaffReassignment(db, Number(req.params.tandaUserId));
  res.redirect("/kitchen/admin/staff-reassignments?saved=1");
});

// TEMP: probe Tanda's schedules endpoint (roster/planned shifts, distinct
// from /shifts which is actual worked time) + find a user by name.
app.get("/kitchen/reports", requireAuth, requireRole("kitchen"), (req, res) => {
  const shops = Object.entries(SHOP_INTEGRATIONS).map(([slug, config]) => ({
    slug,
    name: config.displayName,
  }));
  res.render("kitchen-reports", {
    shops,
    sent: req.query.sent === "1",
    error: req.query.error === "1",
    errorMsg: req.query.msg || "",
  });
});

app.post("/kitchen/reports/send", requireAuth, requireRole("kitchen"), async (req, res) => {
  const { shop_slug, date, to } = req.body;
  const config = SHOP_INTEGRATIONS[shop_slug];

  if (!config || !process.env.GMAIL_APP_PASSWORD) {
    return res.redirect(
      `/kitchen/reports?error=1&msg=${encodeURIComponent("Shop not connected, or GMAIL_APP_PASSWORD is missing")}`
    );
  }

  try {
    const report = await buildDailyShopReport(db, shop_slug, config.displayName, addDays, date || undefined);
    if (!report) {
      return res.redirect(
        `/kitchen/reports?error=1&msg=${encodeURIComponent(
          "SQUARE_ACCESS_TOKEN or TANDA_ACCESS_TOKEN is missing"
        )}`
      );
    }

    await sendEmail({
      to: (to || "").trim() || DAILY_REPORT_EMAIL_TO,
      subject: `TEST Daily Report — ${config.displayName} — ${report.dateStr}`,
      text: formatDailyReportEmail(report),
    });

    res.redirect("/kitchen/reports?sent=1");
  } catch (err) {
    console.error("Test report send failed:", err.message);
    res.redirect(`/kitchen/reports?error=1&msg=${encodeURIComponent(err.message)}`);
  }
});

// Manual correction to a day's labour hours/cost for one shop (e.g. a shift
// logged against the wrong location) — see labour_adjustments in db.js.
app.post("/kitchen/reports/labour-adjustment", requireAuth, requireRole("kitchen"), (req, res) => {
  const { report_date, shop_slug, hours_delta, cost_dollars_delta, note } = req.body;
  if (!report_date || !SHOP_INTEGRATIONS[shop_slug]) {
    return res.status(400).json({ error: "report_date and a valid shop_slug are required" });
  }
  db.prepare(
    "INSERT INTO labour_adjustments (report_date, shop_slug, hours_delta, cost_cents_delta, note) VALUES (?, ?, ?, ?, ?)"
  ).run(
    report_date,
    shop_slug,
    Number(hours_delta) || 0,
    Math.round((Number(cost_dollars_delta) || 0) * 100),
    note || null
  );
  res.json({ ok: true });
});

// Revenue that didn't come through Square (Uber Eats, other off-platform
// income) but should still count toward a day's total sales.
app.post("/kitchen/reports/sales-adjustment", requireAuth, requireRole("kitchen"), (req, res) => {
  const { report_date, shop_slug, amount_dollars_delta, note } = req.body;
  if (!report_date || !SHOP_INTEGRATIONS[shop_slug]) {
    return res.status(400).json({ error: "report_date and a valid shop_slug are required" });
  }
  db.prepare(
    "INSERT INTO sales_adjustments (report_date, shop_slug, amount_cents_delta, note) VALUES (?, ?, ?, ?)"
  ).run(report_date, shop_slug, Math.round((Number(amount_dollars_delta) || 0) * 100), note || null);
  res.json({ ok: true });
});

// Daily P&L (Revenue / COGS / Labour only — no rent, utilities or other
// overhead, which this system doesn't track) for one shop on one date.
// Reuses the same live Square+Tanda computation as the daily report email,
// just presented as a P&L instead of a plain-text report.
app.get("/kitchen/pnl", requireAuth, requireRole("kitchen"), async (req, res) => {
  const shops = Object.entries(SHOP_INTEGRATIONS).map(([slug, config]) => ({
    slug,
    name: config.displayName,
  }));

  const shopSlug = SHOP_INTEGRATIONS[req.query.shop] ? req.query.shop : shops[0].slug;
  const reportDate = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || "") ? req.query.date : addDays(melbourneDateString(), -1);
  const config = SHOP_INTEGRATIONS[shopSlug];

  let report = null;
  let error = null;
  try {
    report = await buildDailyShopReport(db, shopSlug, config.displayName, addDays, reportDate);
    if (!report) error = "SQUARE_ACCESS_TOKEN or TANDA_ACCESS_TOKEN is missing for this shop.";
  } catch (err) {
    error = err.message;
  }

  let pnl = null;
  if (report) {
    const revenue = report.netSales;
    const cogs = report.cogsDollars;
    const grossProfit = revenue - cogs;
    const hasLabourCost = report.labourCost !== null;
    const profit = hasLabourCost ? grossProfit - report.labourCost : null;
    pnl = {
      revenue,
      cogs,
      cogsPct: report.cogsPct,
      grossProfit,
      grossProfitPct: revenue ? (grossProfit / revenue) * 100 : null,
      labourHours: report.labourHours,
      labourCost: report.labourCost,
      labourPct: report.labourPct,
      hasLabourCost,
      profit,
      profitPct: profit !== null && revenue ? (profit / revenue) * 100 : null,
      cogsCoveragePct: report.cogsCoveragePct,
      isToday: report.isToday,
      reassignmentNotes: report.reassignmentNotes || [],
      uberEatsNetSales: report.uberEatsNetSales,
      uberEatsOrderCount: report.uberEatsOrderCount,
      uberEatsPct: report.uberEatsPct,
      uberEstimatedPayout: report.uberEatsNetSales * (1 - UBER_ESTIMATED_TAKE_RATE),
    };
  }

  res.render("kitchen-pnl", {
    shops,
    shopSlug,
    shopName: config.displayName,
    reportDate,
    today: melbourneDateString(),
    pnl,
    error,
  });
});

// Live dashboard — today's sales/labour per shop, polled by the page's own
// JS every 90s (see kitchen-dashboard.ejs). Builds on the same
// buildDailyShopReport used by the P&L page, just for today across all
// shops at once, reshaped into a small JSON-friendly summary.
async function buildDashboardData() {
  const todayStr = melbourneDateString();
  const shopSlugs = Object.keys(SHOP_INTEGRATIONS);

  const shops = await Promise.all(
    shopSlugs.map(async (slug) => {
      const config = SHOP_INTEGRATIONS[slug];
      try {
        const report = await buildDailyShopReport(db, slug, config.displayName, addDays, todayStr);
        if (!report) return { slug, name: config.displayName, error: "Square/Tanda not connected for this shop." };
        const hourlySales = Object.entries(report.hourlySales || {})
          .map(([hour, v]) => ({ hour: Number(hour), sales: v.sales }))
          .sort((a, b) => a.hour - b.hour);
        return {
          slug,
          name: config.displayName,
          netSales: report.netSales,
          targetDollars: report.targetDollars,
          lastWeekNetSales: report.lastWeekNetSales,
          transactionCount: report.transactionCount,
          avgSpend: report.avgSpend,
          labourHours: report.labourHours,
          labourCost: report.labourCost,
          labourPct: report.labourPct,
          cogsPct: report.cogsPct,
          primeCostPct: report.primeCostPct,
          salesPerLabourHour: report.salesPerLabourHour,
          busiestHour: report.busiestHour,
          hourlySales,
          reassignmentNotes: report.reassignmentNotes || [],
          uberEatsNetSales: report.uberEatsNetSales,
          uberEatsOrderCount: report.uberEatsOrderCount,
          uberEatsPct: report.uberEatsPct,
          uberEstimatedPayout: report.uberEatsNetSales * (1 - UBER_ESTIMATED_TAKE_RATE),
          error: null,
        };
      } catch (err) {
        return { slug, name: config.displayName, error: err.message };
      }
    })
  );

  return { generatedAt: new Date().toISOString(), todayStr, shops };
}

app.get("/kitchen/dashboard", requireAuth, requireRole("kitchen"), async (req, res) => {
  const data = await buildDashboardData();
  res.render("kitchen-dashboard", { data });
});

app.get("/kitchen/dashboard/data.json", requireAuth, requireRole("kitchen"), async (req, res) => {
  const data = await buildDashboardData();
  res.json(data);
});

// Average daily cookie flavour sales (Sun-Sat) across the last N weeks,
// per shop — ad hoc analytics route, JSON only (no view).
app.get("/kitchen/reports/cookie-sales", requireAuth, requireRole("kitchen"), async (req, res) => {
  try {
    const weeks = Number(req.query.weeks) || 8;
    const results = await buildCookieSalesReport(weeks);
    res.json(results);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Self-service AI search — ask any plain-English sales OR labour question
// ("iced drink sales for the last 30 days, ranked highest to lowest",
// "how many hours did Essendon staff work last week") and Claude resolves
// the intent/shops/date range, looks at the real Square/Tanda data for
// that window, and decides what matches and how to group/rank it. Results
// are emailed (same async pattern as below — a wide search is slow).
app.get("/kitchen/sales-search", requireAuth, requireRole("kitchen"), (req, res) => {
  res.render("kitchen-sales-search", {
    query: "",
    queued: false,
    error: null,
    reportsEmail: DAILY_REPORT_EMAIL_TO,
    aiConfigured: Boolean(process.env.ANTHROPIC_API_KEY),
  });
});

// Pulling every item sold / every shift worked across every shop for a wide
// date range (before Claude narrows it down) is the heaviest thing this app
// does — running two of these at once is what pushed a Render instance over
// its memory limit and crashed the whole app once already. One at a time.
let naturalSearchInProgress = false;

app.post("/kitchen/sales-search", requireAuth, requireRole("kitchen"), (req, res) => {
  const query = (req.body.query || "").trim();

  const renderWith = (error) =>
    res.render("kitchen-sales-search", {
      query,
      queued: false,
      error,
      reportsEmail: DAILY_REPORT_EMAIL_TO,
      aiConfigured: Boolean(process.env.ANTHROPIC_API_KEY),
    });

  if (!query) return renderWith("Type a question to search for.");
  if (!process.env.ANTHROPIC_API_KEY) {
    return renderWith("ANTHROPIC_API_KEY is missing — ask Joel to add it in Render before this can work.");
  }
  if (!process.env.GMAIL_APP_PASSWORD) {
    return renderWith("GMAIL_APP_PASSWORD is missing — cannot email the results.");
  }
  if (naturalSearchInProgress) {
    return renderWith("Another search is already running — wait a minute for it to finish, then try again.");
  }

  naturalSearchInProgress = true;
  buildNaturalSearch(db, query)
    .then((result) => {
      const email = formatNaturalSearchEmail(result);
      return sendEmail({ to: DAILY_REPORT_EMAIL_TO, subject: email.subject, text: email.text });
    })
    .then(() => console.log(`Search emailed for: "${query}"`))
    .catch((err) => {
      console.error("Search failed:", err.message);
      sendEmail({
        to: DAILY_REPORT_EMAIL_TO,
        subject: `Search failed — "${query}"`,
        text: `Your search "${query}" could not be completed.\n\nError: ${err.message}`,
      }).catch((e) => console.error("Search failure email also failed:", e.message));
    })
    .finally(() => {
      naturalSearchInProgress = false;
    });

  res.render("kitchen-sales-search", {
    query,
    queued: true,
    error: null,
    reportsEmail: DAILY_REPORT_EMAIL_TO,
    aiConfigured: true,
  });
});


// Catering orders — its own admin section (not nested under any shop,
// even though the catering checkout happens to post into the Essendon
// Square account under the hood). For checkout orders, the date range
// filters by when the order was PLACED (Square has no event-date filter);
// for manually-entered orders (WhatsApp/phone/email — never create a
// Square order at all) it filters by the EVENT date instead, since that's
// the only date that means anything for those. Everything is sorted by
// event date so upcoming jobs are easy to scan either way.
function getManualCateringOrders(start, end) {
  return db
    .prepare(
      "SELECT * FROM catering_orders_manual WHERE substr(event_date, 1, 10) >= ? AND substr(event_date, 1, 10) <= ? ORDER BY event_date"
    )
    .all(start, end)
    .map((row) => ({
      orderId: `manual-${row.id}`,
      source: "manual",
      state: null,
      createdAt: row.created_at,
      total: row.total_cents !== null ? row.total_cents / 100 : null,
      lineItems: JSON.parse(row.items_json),
      customer: row.customer_name || "",
      phone: row.phone || "",
      email: row.email || "",
      eventDate: row.event_date || "",
      fulfillment: row.fulfillment || "",
      address: row.address || "",
      notes: row.notes || "",
      status: row.status || null,
      paymentStatus: row.payment_status || null,
      surcharge: row.surcharge_cents !== null && row.surcharge_cents !== undefined ? row.surcharge_cents / 100 : null,
      groupRef: row.group_ref || null,
    }));
}

// The Square side of this page pages through EVERY order Essendon takes
// (not just catering ones) before filtering down to the handful that are
// catering — for a shop as busy as Essendon that can take minutes, so the
// page must never block directly on it (that is exactly what froze it).
// Cache the fetched result per date range and refresh it in the
// background; the page always responds instantly, from whatever is
// cached (empty + "fetching" the very first time a range is opened).
const cateringSquareCache = new Map(); // "start|end" -> { orders, error, fetchedAt }
let cateringFetchInProgress = false;
const CATERING_CACHE_TTL_MS = 10 * 60 * 1000;

function startCateringFetch(start, end) {
  if (cateringFetchInProgress) return;
  cateringFetchInProgress = true;
  const key = `${start}|${end}`;
  buildCateringOrders(start, end)
    .then((orders) => {
      cateringSquareCache.set(key, {
        orders: orders.map((o) => ({ ...o, source: "square" })),
        error: null,
        fetchedAt: Date.now(),
      });
    })
    .catch((err) => {
      cateringSquareCache.set(key, { orders: [], error: err.message, fetchedAt: Date.now() });
    })
    .finally(() => {
      cateringFetchInProgress = false;
    });
}

app.get("/kitchen/catering", requireAuth, requireRole("kitchen"), (req, res) => {
  const today = melbourneDateString();
  // Default to recent-past + upcoming — catering browsing is mostly about
  // what's coming up (manual orders filter by event date), not the last
  // month of orders placed, which skews backward-only.
  const start = req.query.start || addDays(today, -14);
  const end = req.query.end || addDays(today, 60);

  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end) || start > end) {
    return res.render("kitchen-catering", {
      start,
      end,
      orders: [],
      error: "Pick a valid start and end date (start must be before end).",
      loading: false,
    });
  }

  const key = `${start}|${end}`;
  const cached = cateringSquareCache.get(key);
  const stale = !cached || Date.now() - cached.fetchedAt > CATERING_CACHE_TTL_MS;
  if (stale) startCateringFetch(start, end);

  const manualOrders = getManualCateringOrders(start, end);
  const squareOrders = cached ? cached.orders : [];
  const orders = [...squareOrders, ...manualOrders].sort((a, b) => (a.eventDate || "").localeCompare(b.eventDate || ""));

  res.render("kitchen-catering", {
    start,
    end,
    orders,
    error: cached && cached.error ? cached.error : null,
    loading: stale,
  });
});

// Manually-taken catering orders never create a Square order (WhatsApp,
// phone, email), so there is nothing to pull live for them — this is
// where one gets entered once, instead of me adding it by hand each time.
app.get("/kitchen/catering/add", requireAuth, requireRole("kitchen"), (req, res) => {
  res.render("kitchen-catering-add", { error: null, values: {} });
});

// Each item line is kept mostly as typed/pasted — a trailing "× N" / "x N"
// is read as the quantity, and the first "$amount" anywhere in the line
// (if any) as that line's price; most lines from a forwarded WhatsApp/email
// order have no per-line price at all, which is fine — the order's own
// Total $ field (optional) is what matters for the dollar figure.
function parseManualCateringItems(text) {
  return (text || "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      const qtyMatch = line.match(/[×x]\s*(\d+)\s*$/i);
      const qty = qtyMatch ? Number(qtyMatch[1]) : 1;
      const name = qtyMatch ? line.slice(0, qtyMatch.index).trim() : line;
      const priceMatch = line.match(/\$(\d+(?:\.\d{1,2})?)/);
      const amount = priceMatch ? Number(priceMatch[1]) : 0;
      return { name, qty, amount };
    });
}

app.get("/kitchen/admin/debug-catering-manual-rows", requireAuth, requireRole("kitchen"), (req, res) => {
  const rows = db
    .prepare(
      "SELECT * FROM catering_orders_manual WHERE event_date LIKE ? ORDER BY id"
    )
    .all(`%${req.query.date || "2026-11-28"}%`);
  res.json(rows);
});

// TEMP: structured catering orders (manual + Square, by real event date,
// not placed date) for a date range — for computing prep quantities.
app.get("/kitchen/admin/debug-catering-by-event-date", requireAuth, requireRole("kitchen"), async (req, res) => {
  const start = req.query.start;
  const end = req.query.end;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) {
    return res.json({ error: "bad start/end" });
  }

  const manualRows = db
    .prepare(
      "SELECT * FROM catering_orders_manual WHERE substr(event_date, 1, 10) >= ? AND substr(event_date, 1, 10) <= ? ORDER BY event_date"
    )
    .all(start, end);
  const manualOrders = manualRows.map((row) => ({
    source: "manual",
    customer: row.customer_name || "",
    eventDate: row.event_date || "",
    fulfillment: row.fulfillment || "",
    lineItems: JSON.parse(row.items_json),
  }));

  let squareOrders = [];
  let squareError = null;
  try {
    const today = melbourneDateString();
    const placedStart = addDays(today, -14);
    const placedEnd = addDays(today, 60);
    const allSquare = await buildCateringOrders(placedStart, placedEnd);
    for (const o of allSquare) {
      const m = (o.eventDate || "").match(/\d{4}-\d{2}-\d{2}/);
      const normalized = m ? m[0] : null;
      if (normalized && normalized >= start && normalized <= end) {
        squareOrders.push({
          source: "square",
          customer: o.customer,
          eventDate: normalized,
          fulfillment: o.fulfillment,
          lineItems: o.lineItems,
        });
      }
    }
  } catch (err) {
    squareError = err.message;
  }

  res.json({ manualOrders, squareOrders, squareError });
});

app.post("/kitchen/catering/add", requireAuth, requireRole("kitchen"), (req, res) => {
  const { customer_name, phone, email, event_date, fulfillment, address, notes, items_text, total } = req.body;

  if (!event_date || !event_date.trim() || !items_text || !items_text.trim()) {
    return res.render("kitchen-catering-add", {
      error: "Event date and at least one item are required.",
      values: req.body,
    });
  }

  const items = parseManualCateringItems(items_text);
  const totalCents = total && total.trim() !== "" ? Math.round(Number(total) * 100) : null;

  db.prepare(
    `INSERT INTO catering_orders_manual
       (customer_name, phone, email, event_date, fulfillment, address, notes, items_json, total_cents)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    (customer_name || "").trim(),
    (phone || "").trim(),
    (email || "").trim(),
    event_date.trim(),
    (fulfillment || "").trim(),
    (address || "").trim(),
    (notes || "").trim(),
    JSON.stringify(items),
    totalCents
  );

  res.redirect(
    `/kitchen/catering?start=${encodeURIComponent(event_date.trim().slice(0, 10))}&end=${encodeURIComponent(
      event_date.trim().slice(0, 10)
    )}`
  );
});


// The original exact-term search — pick shops, item name(s), and a date
// range yourself. Kept as a fallback for precise term matching.
app.get("/kitchen/sales-search/advanced", requireAuth, requireRole("kitchen"), (req, res) => {
  const allShopSlugs = Object.keys(SHOP_INTEGRATIONS);
  const shopOptions = allShopSlugs.map((slug) => ({ slug, name: SHOP_INTEGRATIONS[slug].displayName }));

  res.render("kitchen-sales-search-advanced", {
    shopOptions,
    selectedShops: allShopSlugs,
    termsRaw: "",
    start: "",
    end: "",
    queued: false,
    error: null,
    reportsEmail: DAILY_REPORT_EMAIL_TO,
  });
});

// A wide date range against a high-volume item can take minutes of Square
// pagination — too slow to hold a browser tab open waiting on it (and
// liable to hit a gateway timeout and just look frozen). So this responds
// immediately with a confirmation and runs the actual search in the
// background, emailing the result when it is done.
app.post("/kitchen/sales-search/advanced", requireAuth, requireRole("kitchen"), (req, res) => {
  const allShopSlugs = Object.keys(SHOP_INTEGRATIONS);
  const selectedShops = [].concat(req.body.shops || []).filter((s) => allShopSlugs.includes(s));
  const termsRaw = (req.body.terms || "").trim();
  const start = req.body.start || "";
  const end = req.body.end || "";
  const shopOptions = allShopSlugs.map((slug) => ({ slug, name: SHOP_INTEGRATIONS[slug].displayName }));

  const renderWith = (error) =>
    res.render("kitchen-sales-search-advanced", {
      shopOptions,
      selectedShops,
      termsRaw,
      start,
      end,
      queued: false,
      error,
      reportsEmail: DAILY_REPORT_EMAIL_TO,
    });

  if (!termsRaw || !start || !end || selectedShops.length === 0) {
    return renderWith("Fill in at least one item name, pick a shop, and a date range.");
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end) || start > end) {
    return renderWith("Pick a valid start and end date (start must be before end).");
  }
  if (!process.env.GMAIL_APP_PASSWORD) {
    return renderWith("GMAIL_APP_PASSWORD is missing — cannot email the results.");
  }

  const terms = termsRaw
    .split(/[\n,]/)
    .map((t) => t.trim())
    .filter(Boolean);

  buildItemSalesSearch(selectedShops, terms, start, end)
    .then((result) => {
      const email = formatSalesSearchEmail(result);
      return sendEmail({ to: DAILY_REPORT_EMAIL_TO, subject: email.subject, text: email.text });
    })
    .then(() => console.log(`Sales search emailed for terms: ${terms.join(", ")}`))
    .catch((err) => console.error("Sales search failed:", err.message));

  res.render("kitchen-sales-search-advanced", {
    shopOptions,
    selectedShops,
    termsRaw,
    start,
    end,
    queued: true,
    error: null,
    reportsEmail: DAILY_REPORT_EMAIL_TO,
  });
});

// Manual test send for the 4pm cookie baking list — ignores the hour gate
// and the once-a-day dedup log, so it's safe to trigger any time without
// affecting the real scheduled send.
app.post("/kitchen/reports/cookie-bake/send-test", requireAuth, requireRole("kitchen"), async (req, res) => {
  if (!process.env.GMAIL_APP_PASSWORD) return res.status(400).json({ error: "GMAIL_APP_PASSWORD is missing" });
  try {
    const bakeDate = (req.body && req.body.bake_date) || tomorrow();
    const email = buildCookieBakeEmail(bakeDate);
    if (!email) return res.status(400).json({ error: "No bake target for that date's weekday" });

    const to = (req.body && req.body.to) || EMAIL_TO;
    await sendEmail({ to, subject: email.subject, text: email.text });
    res.json({ ok: true, to, subject: email.subject, text: email.text });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------- Kitchen: EOD cash sheets ----------

app.get("/kitchen/eod-cash", requireAuth, requireRole("kitchen"), (req, res) => {
  const reportDate = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || "") ? req.query.date : melbourneDateString();
  const isToday = reportDate === melbourneDateString();
  const currentHour = melbourneHour();

  const shops = db.prepare("SELECT * FROM users WHERE role = 'shop' AND slug != 'melbournecentral' ORDER BY name").all();
  const sheetsByShop = {};
  const missing = [];
  for (const shop of shops) {
    const daySheet = db
      .prepare("SELECT * FROM eod_cash_sheets WHERE shop_slug = ? AND report_date = ? AND sheet_type = 'day'")
      .get(shop.slug, reportDate);
    const nightApplies = shop.slug === "mooneeponds" && isFriOrSat(reportDate);
    const nightSheet = nightApplies
      ? db.prepare("SELECT * FROM eod_cash_sheets WHERE shop_slug = ? AND report_date = ? AND sheet_type = 'night'").get(shop.slug, reportDate)
      : null;
    sheetsByShop[shop.slug] = { day: daySheet, night: nightSheet, nightApplies };

    // Missing-sheet flags only make sense for today, once the cutoff has
    // actually passed (flagging a shop at 10am for "no day sheet yet" would
    // just be noise).
    if (isToday && currentHour >= 23 && !daySheet) missing.push(`${shop.name}: no day sheet submitted yet`);
  }
  // Quarter Two's night cutoff (00:30) crosses midnight into the *next*
  // calendar date, so it's checked against today's date for yesterday's
  // night sheet, not reportDate's own night sheet.
  if (isToday && currentHour === 0) {
    const yesterday = addDays(reportDate, -1);
    if (isFriOrSat(yesterday)) {
      const hadNight = db
        .prepare("SELECT 1 FROM eod_cash_sheets WHERE shop_slug = 'mooneeponds' AND report_date = ? AND sheet_type = 'night'")
        .get(yesterday);
      if (!hadNight) missing.push(`Quarter Two: no night sheet submitted for ${yesterday} yet`);
    }
  }

  const floats = db.prepare("SELECT * FROM shop_float_settings").all();
  const floatByShop = {};
  for (const f of floats) floatByShop[f.shop_slug] = f.float_cents;

  res.render("kitchen-eod-cash", {
    reportDate,
    today: melbourneDateString(),
    shops,
    sheetsByShop,
    floatByShop,
    missing,
    thresholdCents: getEodCashThresholdCents(),
  });
});

app.post("/kitchen/eod-cash/float/:shopSlug", requireAuth, requireRole("kitchen"), (req, res) => {
  const floatCents = Math.round((Number(req.body.float_amount) || 0) * 100);
  db.prepare(
    "INSERT INTO shop_float_settings (shop_slug, float_cents) VALUES (?, ?) ON CONFLICT(shop_slug) DO UPDATE SET float_cents = excluded.float_cents"
  ).run(req.params.shopSlug, floatCents);
  res.redirect(`/kitchen/eod-cash?date=${req.body.report_date || melbourneDateString()}`);
});

app.post("/kitchen/eod-cash/threshold", requireAuth, requireRole("kitchen"), (req, res) => {
  const thresholdCents = Math.round((Number(req.body.threshold_amount) || 0) * 100);
  db.prepare(
    "INSERT INTO app_settings (key, value) VALUES ('eod_cash_discrepancy_threshold_cents', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).run(String(thresholdCents));
  res.redirect(`/kitchen/eod-cash?date=${req.body.report_date || melbourneDateString()}`);
});

app.post("/kitchen/eod-cash/delete/:shopSlug", requireAuth, requireRole("kitchen"), (req, res) => {
  const reportDate = req.body.report_date || melbourneDateString();
  const sheetType = req.body.sheet_type === "night" ? "night" : "day";
  db.prepare("DELETE FROM eod_cash_sheets WHERE shop_slug = ? AND report_date = ? AND sheet_type = ?").run(
    req.params.shopSlug,
    reportDate,
    sheetType
  );
  res.redirect(`/kitchen/eod-cash?date=${reportDate}`);
});

// Manual re-send of one shop's already-submitted EOD cash report (the real
// one goes out automatically the moment that shop submits — see POST
// /eod-cash — this is just for resending/testing on demand).
app.post("/kitchen/eod-cash/send-test", requireAuth, requireRole("kitchen"), async (req, res) => {
  if (!process.env.GMAIL_APP_PASSWORD) return res.status(400).json({ error: "GMAIL_APP_PASSWORD is missing" });
  try {
    const shopSlug = req.body && req.body.shop_slug;
    const reportDate = (req.body && req.body.report_date) || melbourneDateString();
    const sheetType = req.body && req.body.sheet_type === "night" ? "night" : "day";
    const shop = db.prepare("SELECT * FROM users WHERE slug = ? AND role = 'shop'").get(shopSlug);
    if (!shop) return res.status(400).json({ error: "shop_slug is required" });

    const sheet = db
      .prepare("SELECT * FROM eod_cash_sheets WHERE shop_slug = ? AND report_date = ? AND sheet_type = ?")
      .get(shopSlug, reportDate, sheetType);
    if (!sheet) return res.status(400).json({ error: "No cash sheet submitted for that shop/date" });

    const email = buildEodCashReportEmail(shop.name, reportDate, sheet, true);
    const to = (req.body && req.body.to) || DAILY_REPORT_EMAIL_TO;

    await sendEmail({ to, subject: email.subject, text: email.text });
    res.json({ ok: true, to, subject: email.subject, text: email.text });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Self-service credential update for the currently-logged-in admin/kitchen
// account. No credentials are hardcoded anywhere in source — the new
// values are supplied in the request body only.
app.post("/kitchen/admin/update-credentials", requireAuth, requireRole("kitchen"), (req, res) => {
  const { name, username, password } = req.body;
  if (!username || !password) return res.status(400).json({ error: "username and password are required" });

  const hash = bcrypt.hashSync(password, 10);
  db.prepare("UPDATE users SET name = COALESCE(?, name), username = ?, password_hash = ? WHERE id = ?").run(
    name || null,
    username.trim().toLowerCase(),
    hash,
    req.session.user.id
  );
  req.session.destroy(() => {
    res.json({ ok: true, message: "Credentials updated — log in again with the new username and password." });
  });
});

// Rebuilds daily_shop_snapshots (the AI search's "report" domain trend
// data — COGS %, labour %, prime cost %) for every date in range, straight
// from the permanent square_*/tanda_* store (see rebuildReportSnapshots in
// snapshot-jobs.js) — no live Square/Tanda calls, so unlike the old
// live-fetch version of this route it runs synchronously and always
// overwrites, correcting anything already saved rather than skipping it.
// Defaults to every date since 30 Oct 2026 (when daily_shop_snapshots
// started) through yesterday.
app.post("/kitchen/admin/backfill-snapshots", requireAuth, requireRole("kitchen"), (req, res) => {
  const startDate = /^\d{4}-\d{2}-\d{2}$/.test(req.body.start_date || "") ? req.body.start_date : "2026-10-30";
  const endDate = /^\d{4}-\d{2}-\d{2}$/.test(req.body.end_date || "") ? req.body.end_date : addDays(melbourneDateString(), -1);

  const result = rebuildReportSnapshots(db, startDate, endDate);
  const discrepancies = findReportDiscrepancies(db, startDate, endDate);

  res.json({ startDate, endDate, ...result, discrepancies });
});

// ---------- Kitchen: manage par levels per shop ----------

app.get("/kitchen/pars", requireAuth, requireRole("kitchen"), (req, res) => {
  const shops = db
    .prepare("SELECT * FROM users WHERE role = 'shop' AND slug != 'melbournecentral' ORDER BY name")
    .all();

  if (!req.query.shop) {
    return res.render("kitchen-pars-select", { shops });
  }

  const shop = db
    .prepare("SELECT * FROM users WHERE role = 'shop' AND slug = ?")
    .get(req.query.shop);
  if (!shop) return res.redirect("/kitchen/pars");

  const categories = db
    .prepare("SELECT * FROM categories WHERE is_custom = 0 ORDER BY sort_order")
    .all();
  const items = db
    .prepare(
      "SELECT * FROM items WHERE active = 1 AND (shop_id IS NULL OR shop_id = ?) ORDER BY sort_order"
    )
    .all(shop.id);
  categories.forEach((cat) => {
    cat.items = items.filter((i) => i.category_id === cat.id);
  });

  const parRows = db
    .prepare("SELECT item_id, par_level, par_level_weekend FROM shop_item_pars WHERE shop_id = ?")
    .all(shop.id);
  const parByItemId = {};
  parRows.forEach((p) => (parByItemId[p.item_id] = p));

  res.render("kitchen-pars", {
    shop,
    categories,
    parByItemId,
    saved: req.query.saved === "1",
  });
});

app.post("/kitchen/pars/:shopSlug", requireAuth, requireRole("kitchen"), (req, res) => {
  const shop = db
    .prepare("SELECT * FROM users WHERE role = 'shop' AND slug = ?")
    .get(req.params.shopSlug);
  if (!shop) return res.redirect("/kitchen/pars");

  const items = db.prepare("SELECT id FROM items").all();
  const upsert = db.prepare(
    `INSERT INTO shop_item_pars (shop_id, item_id, par_level, par_level_weekend) VALUES (?, ?, ?, ?)
     ON CONFLICT(shop_id, item_id) DO UPDATE SET par_level = excluded.par_level, par_level_weekend = excluded.par_level_weekend`
  );
  const clear = db.prepare(
    "DELETE FROM shop_item_pars WHERE shop_id = ? AND item_id = ?"
  );

  for (const item of items) {
    const raw = req.body[`par_${item.id}`];
    const rawWeekend = req.body[`par_weekend_${item.id}`];
    if (raw !== undefined && raw.trim() !== "") {
      const par = parseInt(raw, 10);
      const parWeekend =
        rawWeekend !== undefined && rawWeekend.trim() !== "" ? parseInt(rawWeekend, 10) : null;
      if (!isNaN(par) && par > 0) {
        upsert.run(shop.id, item.id, par, isNaN(parWeekend) ? null : parWeekend);
        continue;
      }
    }
    clear.run(shop.id, item.id);
  }

  res.redirect(`/kitchen/pars?shop=${shop.slug}&saved=1`);
});

// ---------- Kitchen: manage Roasting Warehouse Order items (Essendon, Highpoint) ----------

app.get("/kitchen/warehouse-items", requireAuth, requireRole("kitchen"), (req, res) => {
  const shops = db
    .prepare(`SELECT * FROM users WHERE role = 'shop' AND slug IN (${WAREHOUSE_ORDER_SHOPS.map(() => "?").join(",")}) ORDER BY name`)
    .all(...WAREHOUSE_ORDER_SHOPS);

  if (!req.query.shop) {
    return res.render("kitchen-warehouse-items-select", { shops });
  }

  const shop = shops.find((s) => s.slug === req.query.shop);
  if (!shop) return res.redirect("/kitchen/warehouse-items");

  const items = db.prepare("SELECT * FROM warehouse_items WHERE shop_slug = ? ORDER BY category, sort_order").all(shop.slug);
  const categories = WAREHOUSE_CATEGORY_ORDER.map((key) => ({
    key,
    label: WAREHOUSE_CATEGORY_LABELS[key],
    items: items.filter((i) => i.category === key),
  }));

  res.render("kitchen-warehouse-items", {
    shop,
    categories,
    categoryOrder: WAREHOUSE_CATEGORY_ORDER,
    categoryLabels: WAREHOUSE_CATEGORY_LABELS,
    saved: req.query.saved === "1",
  });
});

app.post("/kitchen/warehouse-items/:shopSlug", requireAuth, requireRole("kitchen"), (req, res) => {
  if (!WAREHOUSE_ORDER_SHOPS.includes(req.params.shopSlug)) return res.redirect("/kitchen/warehouse-items");

  const items = db.prepare("SELECT id FROM warehouse_items WHERE shop_slug = ?").all(req.params.shopSlug);
  const update = db.prepare(
    "UPDATE warehouse_items SET name = ?, unit = ?, par_level = ?, price_cents = ?, category = ? WHERE id = ?"
  );
  // Past orders keep their own copy of the name/price, so unlink them first.
  const unlink = db.prepare("UPDATE warehouse_order_entries SET warehouse_item_id = NULL WHERE warehouse_item_id = ?");
  const del = db.prepare("DELETE FROM warehouse_items WHERE id = ?");

  for (const item of items) {
    if (req.body[`delete_${item.id}`]) {
      unlink.run(item.id);
      del.run(item.id);
      continue;
    }
    const name = (req.body[`name_${item.id}`] || "").trim();
    if (!name) continue;
    const unit = (req.body[`unit_${item.id}`] || "ea").trim();
    const parVal = parseInt(req.body[`par_${item.id}`], 10);
    const priceVal = parseFloat(req.body[`price_${item.id}`]);
    const categoryVal = WAREHOUSE_CATEGORY_ORDER.includes(req.body[`category_${item.id}`])
      ? req.body[`category_${item.id}`]
      : "order_as_needed";
    update.run(
      name,
      unit,
      isNaN(parVal) ? 0 : Math.max(parVal, 0),
      isNaN(priceVal) ? 0 : Math.round(priceVal * 100),
      categoryVal,
      item.id
    );
  }

  res.redirect(`/kitchen/warehouse-items?shop=${req.params.shopSlug}&saved=1`);
});

app.post("/kitchen/warehouse-items/:shopSlug/add", requireAuth, requireRole("kitchen"), (req, res) => {
  if (!WAREHOUSE_ORDER_SHOPS.includes(req.params.shopSlug)) return res.redirect("/kitchen/warehouse-items");

  const { name, unit, par_level, price, category } = req.body;
  if (name && name.trim() && WAREHOUSE_CATEGORY_ORDER.includes(category)) {
    const maxOrder = db
      .prepare("SELECT COALESCE(MAX(sort_order), 0) AS m FROM warehouse_items WHERE shop_slug = ? AND category = ?")
      .get(req.params.shopSlug, category).m;
    const parVal = parseInt(par_level, 10);
    const priceVal = parseFloat(price);
    db.prepare(
      "INSERT INTO warehouse_items (shop_slug, category, name, unit, par_level, price_cents, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?)"
    ).run(
      req.params.shopSlug,
      category,
      name.trim(),
      (unit || "ea").trim(),
      isNaN(parVal) ? 0 : Math.max(parVal, 0),
      isNaN(priceVal) ? 0 : Math.round(priceVal * 100),
      maxOrder + 1
    );
  }

  res.redirect(`/kitchen/warehouse-items?shop=${req.params.shopSlug}&saved=1`);
});

// ---------- Kitchen: Del Re items and par levels, per shop ----------
// Items are never deleted (past orders reference them); untick Active to
// take one off a shop's count page.

function kitchenShopBySlug(slug) {
  return db.prepare("SELECT * FROM users WHERE role = 'shop' AND slug = ?").get(slug);
}

app.get("/kitchen/delre-items", requireAuth, requireRole("kitchen"), (req, res) => {
  const shops = db.prepare("SELECT * FROM users WHERE role = 'shop' ORDER BY name").all();
  const shop = req.query.shop ? shops.find((s) => s.slug === req.query.shop) : null;
  if (!shop) {
    return res.render("kitchen-delre-items", { shops, shop: null });
  }
  const recentOrders = db
    .prepare("SELECT id FROM delre_orders WHERE shop_id = ? ORDER BY id DESC LIMIT 10")
    .all(shop.id)
    .map((o) => delre.getOrder(db, o.id));
  res.render("kitchen-delre-items", {
    shops,
    shop,
    header: delre.getShopHeader(db, shop),
    categories: delre.getCategories(db),
    groups: delre.getShopItemsByCategory(db, shop.id, { includeInactive: true }),
    recentOrders,
    formatQty: delre.formatQty,
    saved: req.query.saved === "1",
  });
});

app.post("/kitchen/delre-items/:slug", requireAuth, requireRole("kitchen"), (req, res) => {
  const shop = kitchenShopBySlug(req.params.slug);
  if (!shop) return res.redirect("/kitchen/delre-items");
  const categoryIds = new Set(delre.getCategories(db).map((c) => c.id));
  const items = db.prepare("SELECT id, category_id FROM delre_items WHERE shop_id = ?").all(shop.id);
  const update = db.prepare(
    "UPDATE delre_items SET name = ?, category_id = ?, par_level = ?, sort_order = ?, active = ? WHERE id = ? AND shop_id = ?"
  );
  const updateCat = db.prepare("UPDATE delre_categories SET name = ?, sort_order = ? WHERE id = ?");
  db.transaction(() => {
    delre.setShopHeader(db, shop.slug, req.body.header);
    for (const item of items) {
      const name = (req.body[`name_${item.id}`] || "").trim();
      if (!name) continue;
      const catId = parseInt(req.body[`category_${item.id}`], 10);
      const par = Number(req.body[`par_${item.id}`]);
      const sort = parseInt(req.body[`sort_${item.id}`], 10);
      update.run(
        name,
        categoryIds.has(catId) ? catId : item.category_id,
        Number.isFinite(par) && par >= 0 ? par : 0,
        Number.isFinite(sort) ? sort : 0,
        req.body[`active_${item.id}`] ? 1 : 0,
        item.id,
        shop.id
      );
    }
    for (const catId of categoryIds) {
      const name = (req.body[`catname_${catId}`] || "").trim();
      const sort = parseInt(req.body[`catsort_${catId}`], 10);
      if (name) updateCat.run(name, Number.isFinite(sort) ? sort : 0, catId);
    }
  })();
  res.redirect(`/kitchen/delre-items?shop=${shop.slug}&saved=1`);
});

app.post("/kitchen/delre-items/:slug/add", requireAuth, requireRole("kitchen"), (req, res) => {
  const shop = kitchenShopBySlug(req.params.slug);
  if (!shop) return res.redirect("/kitchen/delre-items");
  const name = (req.body.name || "").trim();
  const catId = parseInt(req.body.category_id, 10);
  const cat = db.prepare("SELECT id FROM delre_categories WHERE id = ?").get(catId);
  if (name && cat) {
    const par = Number(req.body.par_level);
    const maxSort = db
      .prepare("SELECT COALESCE(MAX(sort_order), 0) AS m FROM delre_items WHERE shop_id = ? AND category_id = ?")
      .get(shop.id, cat.id).m;
    db.prepare(
      "INSERT INTO delre_items (shop_id, category_id, name, unit, par_level, active, sort_order) VALUES (?, ?, ?, 'ea', ?, 1, ?)"
    ).run(shop.id, cat.id, name, Number.isFinite(par) && par >= 0 ? par : 0, maxSort + 1);
  }
  res.redirect(`/kitchen/delre-items?shop=${shop.slug}&saved=1`);
});

app.post("/kitchen/delre-categories/add", requireAuth, requireRole("kitchen"), (req, res) => {
  const name = (req.body.name || "").trim();
  if (name) {
    const maxSort = db.prepare("SELECT COALESCE(MAX(sort_order), 0) AS m FROM delre_categories").get().m;
    db.prepare("INSERT INTO delre_categories (name, sort_order) VALUES (?, ?)").run(name, maxSort + 1);
  }
  const shop = kitchenShopBySlug(req.body.shop);
  res.redirect(shop ? `/kitchen/delre-items?shop=${shop.slug}&saved=1` : "/kitchen/delre-items");
});

// ---------- Food menu prices ----------
// Customer-facing food prices per shop. A reference list for admin: Square
// stays the source of what the till charges.
const FOOD_MENU_SHOPS = ["essendon", "highpoint"];
const FOOD_MENU_CATEGORIES = [
  ["breakfast", "Breakfast"],
  ["toasties", "Toasties"],
  ["wraps_pies", "Wraps & Pies"],
  ["pastries", "Croissants & Pastries"],
  ["sweets", "Cakes & Sweets"],
  ["grab_n_go", "Grab n Go"],
  ["coffee_combos", "With a Regular Coffee"],
];

function foodMenuShop(slug) {
  if (!FOOD_MENU_SHOPS.includes(slug)) return null;
  return db.prepare("SELECT * FROM users WHERE slug = ? AND role = 'shop'").get(slug);
}

// Returns cents, or null when the value isn't a real price above zero.
function parseMenuPrice(value) {
  const cents = Math.round(Number(String(value || "").replace("$", "").trim()) * 100);
  return Number.isFinite(cents) && cents > 0 ? cents : null;
}

// A cost can be left blank (null = not known); undefined means it isn't valid.
function parseMenuCost(value) {
  if (!String(value || "").trim()) return null;
  return parseMenuPrice(value) || undefined;
}

function foodCogLimitPct() {
  const row = db.prepare("SELECT value FROM app_settings WHERE key = 'food_cog_limit_pct'").get();
  const pct = row ? Number(row.value) : NaN;
  return pct >= 1 && pct <= 100 ? pct : 34;
}

app.get("/kitchen/shop/:slug/food-menu-prices", requireAuth, requireRole("kitchen"), (req, res) => {
  const shop = foodMenuShop(req.params.slug);
  if (!shop) return res.status(404).send("Shop not found");
  const items = db
    .prepare("SELECT * FROM food_menu_prices WHERE shop_slug = ? AND price_cents > 0 ORDER BY sort_order, id")
    .all(shop.slug);
  const limitPct = foodCogLimitPct();
  for (const item of items) {
    item.cogPct = item.cost_cents === null ? null : (item.cost_cents / item.price_cents) * 100;
    item.status = item.cogPct === null ? "missing" : item.cogPct > limitPct ? "out" : "within";
  }
  const countStatus = (status) => items.filter((i) => i.status === status).length;
  res.render("kitchen-shop-food-menu-prices", {
    shop,
    limitPct,
    counts: { within: countStatus("within"), out: countStatus("out"), missing: countStatus("missing") },
    categoryOptions: FOOD_MENU_CATEGORIES,
    categories: FOOD_MENU_CATEGORIES.map(([key, label]) => ({
      label,
      items: items.filter((i) => i.category === key),
    })).filter((c) => c.items.length > 0),
    saved: req.query.saved === "1",
    error: req.query.error === "1",
  });
});

app.post("/kitchen/shop/:slug/food-menu-prices", requireAuth, requireRole("kitchen"), (req, res) => {
  const shop = foodMenuShop(req.params.slug);
  if (!shop) return res.status(404).send("Shop not found");
  const items = db.prepare("SELECT * FROM food_menu_prices WHERE shop_slug = ?").all(shop.slug);
  const update = db.prepare("UPDATE food_menu_prices SET name = ?, price_cents = ?, cost_cents = ? WHERE id = ?");
  const del = db.prepare("DELETE FROM food_menu_prices WHERE id = ?");
  let skipped = false;

  db.transaction(() => {
    for (const item of items) {
      if (req.body[`delete_${item.id}`]) {
        del.run(item.id);
        continue;
      }
      if (req.body[`name_${item.id}`] === undefined) continue;
      const name = req.body[`name_${item.id}`].trim();
      const cents = parseMenuPrice(req.body[`price_${item.id}`]);
      const cost = parseMenuCost(req.body[`cost_${item.id}`]);
      if (!name || cents === null || cost === undefined) {
        skipped = true;
        continue;
      }
      update.run(name, cents, cost, item.id);
    }
  })();

  res.redirect(`/kitchen/shop/${shop.slug}/food-menu-prices?${skipped ? "error" : "saved"}=1`);
});

// One limit for every shop.
app.post("/kitchen/shop/:slug/food-menu-prices/limit", requireAuth, requireRole("kitchen"), (req, res) => {
  const shop = foodMenuShop(req.params.slug);
  if (!shop) return res.status(404).send("Shop not found");
  const pct = Number(req.body.limit_pct);
  const ok = pct >= 1 && pct <= 100;
  if (ok) {
    db.prepare(
      "INSERT INTO app_settings (key, value) VALUES ('food_cog_limit_pct', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).run(String(pct));
  }
  res.redirect(`/kitchen/shop/${shop.slug}/food-menu-prices?${ok ? "saved" : "error"}=1`);
});

app.post("/kitchen/shop/:slug/food-menu-prices/add", requireAuth, requireRole("kitchen"), (req, res) => {
  const shop = foodMenuShop(req.params.slug);
  if (!shop) return res.status(404).send("Shop not found");
  const name = (req.body.name || "").trim();
  const cents = parseMenuPrice(req.body.price);
  const category = req.body.category;
  const cost = parseMenuCost(req.body.cost);
  const ok = name && cents !== null && cost !== undefined && FOOD_MENU_CATEGORIES.some(([key]) => key === category);
  if (ok) {
    const { m } = db
      .prepare("SELECT COALESCE(MAX(sort_order), 0) AS m FROM food_menu_prices WHERE shop_slug = ? AND category = ?")
      .get(shop.slug, category);
    db.prepare(
      "INSERT INTO food_menu_prices (shop_slug, category, name, price_cents, cost_cents, sort_order) VALUES (?, ?, ?, ?, ?, ?)"
    ).run(shop.slug, category, name, cents, cost, m + 1);
  }
  res.redirect(`/kitchen/shop/${shop.slug}/food-menu-prices?${ok ? "saved" : "error"}=1`);
});

app.get("/kitchen/shop/:slug/warehouse-orders", requireAuth, requireRole("kitchen"), (req, res) => {
  const shop = db.prepare("SELECT * FROM users WHERE slug = ? AND role = 'shop'").get(req.params.slug);
  if (!shop) return res.status(404).send("Shop not found");

  const orders = db.prepare("SELECT * FROM warehouse_orders WHERE shop_slug = ? ORDER BY order_date DESC").all(shop.slug);

  let selected = null;
  if (req.query.date) {
    const order = orders.find((o) => o.order_date === req.query.date);
    if (order) {
      const entries = db.prepare("SELECT * FROM warehouse_order_entries WHERE warehouse_order_id = ? ORDER BY id").all(order.id);
      selected = { order, groupedEntries: groupWarehouseEntriesByCategory(entries) };
    }
  }

  res.render("kitchen-shop-warehouse-orders", { shop, orders, selected, selectedDate: req.query.date || null });
});

app.listen(PORT, () => {
  console.log(`QTR Kitchen Ordering running at http://localhost:${PORT}`);
});
