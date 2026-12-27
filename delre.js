// Del Re (separate wholesale supplier) ordering: staff count what's on hand,
// the hub works out the order from each shop's own par levels, and builds a
// plain-text message to copy and text to Del Re.
//
// Each shop has its own item list (delre_items.shop_id); categories are
// shared. Items are never deleted, only deactivated, so past orders (which
// keep their own copy of name/category/par) stay intact.

const DEFAULT_HEADERS = {
  essendon: "Essendon (329 Keilor road)",
};

function headerKey(shopSlug) {
  return `delre_header_${shopSlug}`;
}

function getShopHeader(db, shop) {
  const row = db.prepare("SELECT value FROM app_settings WHERE key = ?").get(headerKey(shop.slug));
  if (row && row.value && row.value.trim()) return row.value.trim();
  return DEFAULT_HEADERS[shop.slug] || shop.name;
}

function setShopHeader(db, shopSlug, value) {
  const v = (value || "").trim();
  if (v) {
    db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)").run(headerKey(shopSlug), v);
  } else {
    db.prepare("DELETE FROM app_settings WHERE key = ?").run(headerKey(shopSlug));
  }
}

function getCategories(db) {
  return db.prepare("SELECT * FROM delre_categories ORDER BY sort_order, id").all();
}

// Items for one shop, grouped by category in display order. Only
// categories with at least one item are returned.
function getShopItemsByCategory(db, shopId, { includeInactive = false } = {}) {
  const items = db
    .prepare(
      `SELECT * FROM delre_items WHERE shop_id = ? ${includeInactive ? "" : "AND active = 1"}
       ORDER BY sort_order, id`
    )
    .all(shopId);
  return getCategories(db)
    .map((c) => ({ ...c, items: items.filter((i) => i.category_id === c.id) }))
    .filter((c) => c.items.length > 0);
}

function shopHasDelre(db, shopId) {
  return Boolean(db.prepare("SELECT 1 FROM delre_items WHERE shop_id = ? AND active = 1 LIMIT 1").get(shopId));
}

// Blank / invalid input means "not counted" (null), so nothing is ordered by
// mistake for an item nobody looked at.
function parseOnHand(raw) {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim();
  if (s === "") return null;
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

// order = max(0, ceil(par − on hand)). Rounded to 3dp first so float noise
// (e.g. 2 − 1.7 = 0.30000000000000004, or 3 − 2.9999999) can't tip it over.
function computeOrderQty(par, onHand) {
  if (onHand === null || onHand === undefined) return 0;
  const diff = Math.round((Number(par || 0) - onHand) * 1000) / 1000;
  return Math.max(0, Math.ceil(diff));
}

function parseExtras(text) {
  return String(text || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
}

// Exact format Del Re receives:
//   Header
//   (blank)
//   CATEGORY
//   (blank)
//   Item - qty
//   ...
// Only categories/items with qty > 0; one-off extras under OTHER at the end.
function buildDelreMessage(header, groups, extras) {
  const blocks = [header];
  for (const g of groups) {
    const lines = g.items.filter((i) => i.qty > 0).map((i) => `${i.name} - ${i.qty}`);
    if (lines.length === 0) continue;
    blocks.push(g.category.toUpperCase(), lines.join("\n"));
  }
  if (extras && extras.length > 0) blocks.push("OTHER", extras.join("\n"));
  return blocks.join("\n\n");
}

// Works out the order from a submitted count. `body` holds onhand_<itemId>
// fields and an `extras` free-text field.
function buildOrderFromCount(db, shop, body) {
  const groups = getShopItemsByCategory(db, shop.id).map((c) => ({
    category: c.name,
    items: c.items.map((item) => {
      const onHand = parseOnHand(body[`onhand_${item.id}`]);
      return {
        id: item.id,
        name: item.name,
        unit: item.unit,
        par: item.par_level,
        onHand,
        counted: onHand !== null,
        qty: computeOrderQty(item.par_level, onHand),
      };
    }),
  }));
  const extras = parseExtras(body.extras);
  const allItems = groups.flatMap((g) => g.items);
  const toOrder = allItems.filter((i) => i.qty > 0);
  const notCounted = allItems.filter((i) => !i.counted);
  const message = buildDelreMessage(getShopHeader(db, shop), groups, extras);
  return {
    groups,
    extras,
    toOrder,
    notCounted,
    countedCount: allItems.length - notCounted.length,
    hasAnythingToOrder: toOrder.length > 0 || extras.length > 0,
    message,
  };
}

function saveOrder(db, shop, submittedBy, order) {
  return db.transaction(() => {
    const orderId = db
      .prepare("INSERT INTO delre_orders (shop_id, submitted_by, extra_notes, message_text) VALUES (?, ?, ?, ?)")
      .run(shop.id, submittedBy, order.extras.join("\n") || null, order.hasAnythingToOrder ? order.message : null)
      .lastInsertRowid;
    const insert = db.prepare(
      `INSERT INTO delre_order_items (order_id, item_id, name, unit, category, par_level, current_stock, quantity)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const g of order.groups) {
      for (const i of g.items) {
        insert.run(orderId, i.id, i.name, i.unit, g.category, i.par, i.onHand, i.qty);
      }
    }
    return orderId;
  })();
}

function getOrder(db, orderId) {
  const order = db
    .prepare(
      `SELECT o.*, u.name AS shop_name, u.slug AS shop_slug FROM delre_orders o
       JOIN users u ON u.id = o.shop_id WHERE o.id = ?`
    )
    .get(orderId);
  if (!order) return null;
  const items = db.prepare("SELECT * FROM delre_order_items WHERE order_id = ? ORDER BY id").all(orderId);
  return {
    ...order,
    items,
    toOrder: items.filter((i) => i.quantity > 0),
    notCounted: items.filter((i) => i.current_stock === null),
    extras: parseExtras(order.extra_notes),
  };
}

function formatQty(n) {
  if (n === null || n === undefined) return "";
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100);
}

// created_at is stored as UTC "YYYY-MM-DD HH:MM:SS"; show it in Melbourne time.
function formatSubmittedAt(createdAt) {
  if (!createdAt) return "";
  const d = new Date(String(createdAt).replace(" ", "T") + "Z");
  if (isNaN(d)) return String(createdAt);
  return d.toLocaleString("en-AU", {
    timeZone: "Australia/Melbourne",
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
  });
}

// One-off: give Essendon its own list (exact items, pars and order below)
// and deactivate the old shared list. Flagged so it runs once; history rows
// keep their own copy of each item's name.
const ESSENDON_LIST_FLAG = "delre_essendon_list_v1";
const ESSENDON_LIST = [
  ["Frozen Fruits", [["Frozen Blueberries", 3]]],
  ["Sweeteners & Syrups", [["Maple Syrup", 12], ["Honey", 3]]],
  [
    "Other Essentials",
    [
      ["2L Veg Oil", 15],
      ["Marshmallows", 2],
      ["Ice Cream", 2],
      ["80L Strong Garbage Bags", 3],
      ["Muffin Paper Box", 2],
    ],
  ],
  [
    "Dry Goods & Baking",
    [
      ["Chia", 15],
      ["Self Raising Flour", 4],
      ["Plain Flour", 4],
      ["Brown Sugar", 3],
      ["Caster Sugar", 3],
      ["Raw Sugar", 3],
      ["Muffin Mix", 2],
      ["Cinnamon", 2],
      ["Vanilla Essence", 2],
      ["Nutella", 2],
      ["Biscoff", 2],
      ["Milk Callebaut", 3],
      ["Dark Callebaut", 2],
    ],
  ],
];

function applyEssendonList(db) {
  if (db.prepare("SELECT 1 FROM app_settings WHERE key = ?").get(ESSENDON_LIST_FLAG)) return false;
  const shop = db.prepare("SELECT id FROM users WHERE slug = 'essendon'").get();
  if (!shop) return false;
  db.transaction(() => {
    // Old list was shared by every shop (shop_id NULL); Essendon was the only
    // shop using it. Deactivate it rather than delete, to keep history.
    db.prepare("UPDATE delre_items SET active = 0 WHERE shop_id IS NULL OR shop_id = ?").run(shop.id);

    const findCat = db.prepare("SELECT id FROM delre_categories WHERE lower(name) = lower(?)");
    const insertCat = db.prepare("INSERT INTO delre_categories (name, sort_order) VALUES (?, ?)");
    const setCatOrder = db.prepare("UPDATE delre_categories SET sort_order = ? WHERE id = ?");
    const insertItem = db.prepare(
      "INSERT INTO delre_items (shop_id, category_id, name, unit, par_level, active, sort_order) VALUES (?, ?, ?, 'ea', ?, 1, ?)"
    );
    const listCatIds = [];
    ESSENDON_LIST.forEach(([catName, items], ci) => {
      let cat = findCat.get(catName);
      const catId = cat ? cat.id : insertCat.run(catName, ci + 1).lastInsertRowid;
      setCatOrder.run(ci + 1, catId);
      listCatIds.push(catId);
      items.forEach(([name, par], i) => insertItem.run(shop.id, catId, name, par, i + 1));
    });
    // Any other categories go after these four.
    const others = db
      .prepare(`SELECT id FROM delre_categories WHERE id NOT IN (${listCatIds.map(() => "?").join(",")}) ORDER BY sort_order, id`)
      .all(...listCatIds);
    others.forEach((c, i) => setCatOrder.run(ESSENDON_LIST.length + i + 1, c.id));

    db.prepare("INSERT INTO app_settings (key, value) VALUES (?, ?)").run(ESSENDON_LIST_FLAG, new Date().toISOString());
  })();
  return true;
}

module.exports = {
  getShopHeader,
  setShopHeader,
  getCategories,
  getShopItemsByCategory,
  shopHasDelre,
  parseOnHand,
  computeOrderQty,
  parseExtras,
  buildDelreMessage,
  buildOrderFromCount,
  saveOrder,
  getOrder,
  formatQty,
  formatSubmittedAt,
  applyEssendonList,
};
