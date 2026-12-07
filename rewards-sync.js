// Sends each night's card payments to QTR Rewards (the separate loyalty
// service, its own repo/Render service/Postgres — see joeldinatale0/qtr-rewards).
//
// Called at the end of snapshotSquareDay (snapshot-jobs.js) with the orders
// it already fetched, so there are NO extra Square calls. QTR Rewards counts
// each Square payment once no matter how often it's sent, so re-running a
// night (retries, backfills) is safe.
//
// Off unless both QTR_REWARDS_URL and QTR_REWARDS_API_KEY are set on Render.
// Never throws: a QTR Rewards problem must never fail the nightly snapshot.
// Logs counts only, never card fingerprints or customer details.

// Hub reporting slug -> QTR Rewards shop. Each shop is its own Square
// account, so the Square account name is the same as the shop.
const REWARDS_SHOP = {
  essendon: "essendon",
  highpoint: "highpoint",
  quartertwo: "quarter_two",
};

// Only send recent days. Older backfills/re-snapshots are skipped so a big
// historical rebuild doesn't push months of sales into QTR Rewards.
const MAX_AGE_DAYS = 7;

function rewardsConfig() {
  const url = (process.env.QTR_REWARDS_URL || "").replace(/\/+$/, "");
  const key = process.env.QTR_REWARDS_API_KEY || "";
  return url && key ? { url, key } : null;
}

// One entry per card payment in the orders: the Square payment id, amount
// excluding tip, and the card fingerprint. Cash, Uber Eats and anything
// without a fingerprint can't be matched to a customer, so it's skipped.
function cardPaymentsFromOrders(orders, isUberEatsOrder) {
  const payments = [];
  for (const order of orders) {
    if (isUberEatsOrder(order)) continue;
    for (const t of order.tenders || []) {
      if (t.type !== "CARD") continue;
      const fingerprint = t.card_details?.card?.fingerprint;
      const status = t.card_details?.status;
      if (!fingerprint || (status && status !== "CAPTURED")) continue;
      const amountCents = (t.amount_money?.amount || 0) - (t.tip_money?.amount || 0);
      if (amountCents <= 0) continue;
      payments.push({ paymentId: t.payment_id || t.id, amountCents, fingerprint });
    }
  }
  return payments;
}

function daysAgo(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return Math.floor((Date.now() - Date.UTC(y, m - 1, d)) / 86400000);
}

async function postSale(config, body) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(`${config.url}/api/v1/sales`, {
        method: "POST",
        headers: { Authorization: `Bearer ${config.key}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
      if (res.ok) return (await res.json()).status; // awarded | duplicate | no_customer
      // 4xx won't fix itself on retry; 5xx might (e.g. Render restarting).
      if (res.status < 500 || attempt === 2) {
        const err = await res.json().catch(() => ({}));
        return `error:${res.status}:${err.error || "unknown"}`;
      }
    } catch (e) {
      if (attempt === 2) return `error:network:${e.name}`;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
}

async function sendSalesToRewards(shopSlug, dateStr, orders, isUberEatsOrder) {
  try {
    const config = rewardsConfig();
    const shop = REWARDS_SHOP[shopSlug];
    if (!config || !shop) return null;
    if (daysAgo(dateStr) > MAX_AGE_DAYS) return null;

    const payments = cardPaymentsFromOrders(orders, isUberEatsOrder);
    const counts = {};
    // One at a time: a cafe day is a few hundred payments, and the hub has
    // had memory trouble before, so no big parallel bursts.
    for (const p of payments) {
      const status = await postSale(config, {
        squarePaymentId: p.paymentId,
        squareAccount: shop,
        shop,
        amountCents: p.amountCents,
        cardFingerprint: p.fingerprint,
      });
      counts[status] = (counts[status] || 0) + 1;
    }
    const summary = Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(" ") || "no card payments";
    console.log(`QTR Rewards sync ${shopSlug} ${dateStr}: ${payments.length} card payments (${summary})`);
    return counts;
  } catch (err) {
    console.error(`QTR Rewards sync ${shopSlug} ${dateStr} failed: ${err.message}`);
    return null;
  }
}

module.exports = { sendSalesToRewards, cardPaymentsFromOrders };
