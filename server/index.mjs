import express from "express";
import path from "node:path";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";
import { canonicalPhone } from "./phone.mjs";
import { buildOrderConfirmation, buildSpecialsEmail, fill, mailEnabled, sendMail } from "./mail.mjs";
import { payfastCheckoutFields, validPayfastSignature } from "./payfast.mjs";
import { getZones, getStreetStatus, refreshDeliveryStreets } from "./deliveryStreets.mjs";
import {
  paygateInitiateFields,
  paygateNotifyChecksum,
  paygateOutcome,
  paygateRedirectChecksum,
  paygateReturnChecksum,
} from "./paygate.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const prisma = new PrismaClient();
const app = express();
// nginx forwards X-Forwarded-For / X-Forwarded-Proto. Trust that single hop so
// per-IP throttling sees the real client; otherwise every request looks like
// loopback and the login throttle exempts everyone.
app.set("trust proxy", 1);
const PORT = process.env.PORT || 3100;
// Never fall back to the well-known 1234 PIN in production. Local dev keeps it
// for convenience; a deployed app without ADMIN_PIN disables the env-PIN login
// (staff usernames/PINs still work).
const ADMIN_PIN = process.env.ADMIN_PIN || (process.env.NODE_ENV === "production" ? null : "1234");

// PayGate (PayWeb3) online payment config. Online payment stays disabled until
// both PAYGATE_ID and PAYGATE_KEY are present in the environment.
const PAYGATE_ENDPOINT = process.env.PAYGATE_ENDPOINT || "https://secure.paygate.co.za";
const PAYGATE_ID = process.env.PAYGATE_ID || "";
const PAYGATE_KEY = process.env.PAYGATE_KEY || "";
const PAYGATE_ENABLED = Boolean(PAYGATE_ID && PAYGATE_KEY);

// PayFast online payment config. Stays disabled until both PAYFAST_ID and
// PAYFAST_KEY are present in the environment. PAYFAST_PASSPHRASE is the
// "Salt Passphrase" from the PayFast dashboard and is optional: if it is not
// set, PayFast signs without a passphrase. Never substitute the merchant key.
const PAYFAST_ENDPOINT = (process.env.PAYFAST_ENDPOINT || "https://www.payfast.co.za").replace(/\/+$/, "");
const PAYFAST_ID = process.env.PAYFAST_ID || "";
const PAYFAST_KEY = process.env.PAYFAST_KEY || "";
const PAYFAST_PASSPHRASE = process.env.PAYFAST_PASSPHRASE || "";
const PAYFAST_ENABLED = Boolean(PAYFAST_ID && PAYFAST_KEY);
// Which PayFast payment method to offer ("1" = card, "2" = EFT, ...). Empty
// means "whatever the merchant has enabled in the PayFast dashboard".
const PAYFAST_PAYMENT_METHOD = process.env.PAYFAST_PAYMENT_METHOD || "";
const payfastPassphrase = () => PAYFAST_PASSPHRASE;

// PayGate PayWeb3 is the active online provider. PayFast remains in the server
// only so historical PayFast orders and callbacks can still be reconciled - it
// is never offered to customers.
const onlinePaymentProvider = () => (PAYGATE_ENABLED ? "paygate" : null);

const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL || "";
const PUBLIC_ORIGIN = (PUBLIC_BASE_URL || `http://localhost:${PORT}`).replace(/\/+$/, "");

const PAYMENT_METHODS = new Set(["cod_cash", "cod_card", "paygate", "payfast", "pay_at_counter"]);
const PAYMENT_STATUSES = new Set(["pending", "paid", "failed"]);

// Uploads carry a base64 data URL, so they need a bigger JSON body than the
// rest of the API. Keeping the global limit small blunts oversized-payload
// abuse on the public order/contact endpoints.
app.use("/api/upload", express.json({ limit: "10mb" }));
app.use(express.json({ limit: "256kb" }));
// Baseline browser hardening. CSP is intentionally omitted: the pages use
// inline scripts and third-party map/font assets.
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  next();
});
// Keep the raw form body: both PayFast's ITN signature and PayGate's notify
// checksum are computed over the fields in the order they were posted, and
// express's parser may reorder keys.
app.use(
  express.urlencoded({
    extended: true,
    verify: (req, _res, buf) => {
      req.rawBody = buf.toString("utf8");
    },
  })
);
// The homepage is served at "/", but "/home" is a natural URL too. The static
// handler would redirect "/home" to the public/home/ image directory and 404,
// so register the alias before express.static.
app.get("/home", (_req, res) => res.sendFile(path.join(__dirname, "..", "public", "home.html")));
app.use(express.static(path.join(__dirname, "..", "public")));

// Printable guides (served as HTML for printing from the admin portal).
app.get("/guide", (_req, res) => res.sendFile(path.join(__dirname, "..", "public", "guide.html")));
app.get("/admin-guide", (_req, res) => res.sendFile(path.join(__dirname, "..", "public", "admin-guide.html")));

// -------------------------------------------------------------------- Routes
app.get("/", (_req, res) => res.sendFile(path.join(__dirname, "..", "public", "home.html")));
app.get("/order", (_req, res) => res.sendFile(path.join(__dirname, "..", "public", "menu.html")));
app.get("/menu", (_req, res) => res.redirect(301, "/order"));
app.get("/login", (_req, res) => res.sendFile(path.join(__dirname, "..", "public", "login.html")));
app.get("/portal", (_req, res) => res.sendFile(path.join(__dirname, "..", "public", "customer.html")));
app.get("/preview", (_req, res) => res.redirect(302, "/preview/mobile"));
app.get("/preview/mobile", (_req, res) => res.sendFile(path.join(__dirname, "..", "public", "preview-mobile.html")));
app.get("/preview/portal", (_req, res) => res.sendFile(path.join(__dirname, "..", "public", "preview-portal.html")));
app.get("/admin", (req, res) => {
  if (!getSession(req)) return res.redirect("/login");
  res.sendFile(path.join(__dirname, "..", "public", "admin.html"));
});

app.get("/cashier", (req, res) => {
  if (!getSession(req)) return res.redirect("/login");
  res.sendFile(path.join(__dirname, "..", "public", "cashier.html"));
});

app.get("/driver", (req, res) => {
  if (!getSession(req)) return res.redirect("/login");
  res.sendFile(path.join(__dirname, "..", "public", "driver.html"));
});

const slugify = (s) =>
  String(s || "")
    .toLowerCase()
    .replace(/&/g, "and")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

const asyncHandler = (fn) => (req, res) =>
  fn(req, res).catch((e) => {
    const code = e.status || 500;
    // Log unexpected failures only; expected 400s are part of normal traffic.
    if (code >= 500) console.error(`[${req.method} ${req.originalUrl}]`, e);
    res.status(code).json({ error: code >= 500 ? "Something went wrong. Please try again." : e.message });
  });

// Order extras (toppings/bases/pasta display rows) are supplied by the browser.
// The price must never be negative or absurd: a negative extra would otherwise
// reduce an order below zero (and online orders under R0 are marked paid).
const MAX_EXTRA_PRICE = 5000;
const parseOrderExtras = (raw) => {
  if (!Array.isArray(raw)) return [];
  return raw.map((x) => {
    const name = String((x && x.name) ?? "").trim();
    const price = Number(x && x.price);
    if (!name) throw badRequest("each extra needs a name");
    if (!Number.isFinite(price) || price < 0 || price > MAX_EXTRA_PRICE)
      throw badRequest(`extra prices must be between R0 and R${MAX_EXTRA_PRICE}`);
    return { name, price };
  });
};

const publicCustomer = ({ passwordHash, ...rest }) => rest;

// Look up a customer by phone, tolerating legacy formatted values
// ("+27 82 555 0123") stored before canonicalisation. New rows are always
// stored canonically; this keeps older imports able to log in.
const findCustomerByPhone = async (raw) => {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return null;
  const canonical = canonicalPhone(trimmed);
  const candidates = [...new Set([canonical, trimmed].filter(Boolean))];
  let unclaimed = null;
  for (const cellphone of candidates) {
    const row = await prisma.customer.findUnique({ where: { cellphone } });
    if (!row) continue;
    if (row.claimedAt) return row;
    unclaimed = unclaimed || row;
  }
  // Legacy rows may still carry formatted numbers. Fall back to a normalised
  // comparison and prefer a claimed account when duplicates exist.
  const all = await prisma.customer.findMany({ where: { cellphone: { not: null } } });
  const matches = all.filter((c) => canonicalPhone(c.cellphone) === canonical);
  return matches.find((c) => c.claimedAt) || unclaimed || matches[0] || null;
};

// One login identifier: an email address OR a cellphone number. Emails are
// stored lowercase; anything without "@" keeps the existing phone normalisation
// (legacy formats, canonical matching, preference for claimed accounts).
const findCustomerByIdentifier = async (raw) => {
  const value = String(raw || "").trim();
  if (!value) return null;
  if (value.includes("@")) {
    return prisma.customer.findUnique({ where: { email: value.toLowerCase() } });
  }
  return findCustomerByPhone(value);
};

const publicOrder = ({ customer, ...rest }) => ({ ...rest, customer: customer ? publicCustomer(customer) : null });

const isUniqueViolation = (e) => e.code === "P2002";

const validContact = (email, cellphone) => Boolean(email?.trim() || cellphone?.trim());

// Helper maps / numeric coercion
const nOr = (v, fallback = null) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

// Great-circle distance in kilometres (Haversine), for delivery radius checks.
const distanceKm = (lat1, lng1, lat2, lng2) => {
  if (![lat1, lng1, lat2, lng2].every((v) => Number.isFinite(nOr(v)))) return null;
  const toRad = (d) => (Number(d) * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(Number(lat2) - Number(lat1));
  const dLng = toRad(Number(lng2) - Number(lng1));
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(Number(lat1))) * Math.cos(toRad(Number(lat2))) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
};

const DEFAULT_SETTINGS = {
  "shop.lat": "-33.646",
  "shop.lng": "19.448",
  "delivery.freeRadiusKm": "3",
  "delivery.maxRadiusKm": "10",
  "delivery.feeAmount": "85",
  "delivery.beyondFeeAmount": "95",
  "delivery.minOrderAmount": "200",
  "delivery.enabled": "true",
  "delivery.noDeliveryRadiusKm": "",
  "shop.openTime": "10:00",
  "shop.closeTime": "21:00",
  "shop.onlineEnabled": "true",
  "shop.forceOpen": "false",
};

const getSetting = async (key, fallback = null) => {
  try {
    const row = await prisma.setting.findUnique({ where: { key } });
    return row ? row.value : fallback;
  } catch {
    return fallback;
  }
};

const numSetting = async (key, fallback) => {
  const v = await getSetting(key, null);
  // BUG-1: Number("") is 0, so a blank Setting used to become a zero coordinate
  // or fee. Blank must mean "use the default", never zero.
  if (v == null || String(v).trim() === "") return fallback;
  return nOr(v, fallback);
};

// Live delivery configuration assembled from the Setting table (never cached).
const getDeliveryConfig = async () => {
  // Blank shop coordinates fall back to the Worcester CBD default so delivery
  // distances (and the derived zone bands) are never measured from (0,0).
  const shopLat = await numSetting("shop.lat", -33.646);
  const shopLng = await numSetting("shop.lng", 19.448);
  const freeRadiusKm = await numSetting("delivery.freeRadiusKm", 3);
  const maxRadiusKm = await numSetting("delivery.maxRadiusKm", 10);
  const feeAmount = await numSetting("delivery.feeAmount", 85);
  const beyondFeeAmount = await numSetting("delivery.beyondFeeAmount", 95);
  const minOrderAmount = await numSetting("delivery.minOrderAmount", 200);
  const enabled = (await getSetting("delivery.enabled", "true")).toLowerCase() === "true";
  const cutoffRaw = String((await getSetting("delivery.noDeliveryRadiusKm", "")) ?? "").trim();
  const noDeliveryRadiusKm = cutoffRaw === "" ? null : nOr(cutoffRaw, null);
  return {
    enabled,
    shop: { lat: shopLat, lng: shopLng },
    freeRadiusKm,
    maxRadiusKm,
    feeAmount: Math.max(0, feeAmount),
    beyondFeeAmount: Math.max(0, beyondFeeAmount),
    minOrderAmount: Math.max(0, minOrderAmount),
    noDeliveryRadiusKm,
  };
};

// Shop opening hours (single daily window, shop-local time). South Africa is
// Central Africa Time (CAT), year-round (no DST), so a fixed offset is exact.
const SHOP_TZ_OFFSET_MIN = 120;
const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const parseHHMM = (v) => {
  const m = HHMM_RE.exec(String(v || "").trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};
const shopLocalMinutes = (now = new Date()) =>
  (now.getUTCHours() * 60 + now.getUTCMinutes() + SHOP_TZ_OFFSET_MIN) % 1440;

// Owner-controlled storefront hours: a single daily open/close window plus a
// "forceOpen" override for busy nights, and a master online-ordering switch.
const getShopConfig = async () => {
  const openTime = await getSetting("shop.openTime", "10:00");
  const closeTime = await getSetting("shop.closeTime", "21:00");
  const onlineEnabled = (await getSetting("shop.onlineEnabled", "true")).toLowerCase() === "true";
  const forceOpen = (await getSetting("shop.forceOpen", "false")).toLowerCase() === "true";
  const forceClosed = (await getSetting("shop.forceClosed", "false")).toLowerCase() === "true";
  return { openTime, closeTime, onlineEnabled, forceOpen, forceClosed, onlinePayment: onlinePaymentProvider() };
};

// Live open/closed status. A window that crosses midnight (close < open) is
// supported. Missing/unparseable times and an equal pair are treated as open.
const getShopStatus = async (now = new Date()) => {
  const cfg = await getShopConfig();
  const minutes = shopLocalMinutes(now);
  const openM = parseHHMM(cfg.openTime);
  const closeM = parseHHMM(cfg.closeTime);
  let open;
  if (!cfg.onlineEnabled || cfg.forceClosed) open = false;
  else if (cfg.forceOpen) open = true;
  else if (openM == null || closeM == null || openM === closeM) open = true;
  else if (closeM > openM) open = minutes >= openM && minutes < closeM;
  else open = minutes >= openM || minutes < closeM;
  return { ...cfg, open };
};

// Shop open/close email alerter for the owner.
let lastShopOpen = null;
async function getOwnerEmail() {
  try {
    const rows = await prisma.setting.findMany({ where: { key: "shop.ownerEmail" } });
    return rows[0]?.value?.trim() || null;
  } catch { return null; }
}
async function checkShopStatusAndNotify() {
  try {
    const status = await getShopStatus();
    const open = !!status.open;
    if (lastShopOpen === null) { lastShopOpen = open; return; }
    if (open === lastShopOpen) return;
    lastShopOpen = open;
    const ownerEmail = await getOwnerEmail();
    if (!ownerEmail || !mailEnabled()) return;
    const subject = open ? "Beluchis shop is now OPEN" : "Beluchis shop is now CLOSED";
    const text = open
      ? `The shop is now OPEN (hours ${status.openTime}–${status.closeTime}).`
      : `The shop is now CLOSED (hours ${status.openTime}–${status.closeTime}).`;
    sendMail({ to: ownerEmail, subject, text }).catch(() => {});
  } catch (e) { console.warn("[shop-alert]", e.message); }
}
setInterval(checkShopStatusAndNotify, 60000);
// Prime lastShopOpen without notifying.
setTimeout(() => { getShopStatus().then((s) => { lastShopOpen = !!s.open; }).catch(() => {}); }, 5000);

// Decide how a delivery request should be handled. Returns:
//   { ok, status, distanceKm, fee, minOrderAmount, standardFee, reason }
// <=freeRadiusKm            -> free *only* when the food subtotal meets
//                              minOrderAmount; below that the standard fee
//                              applies even inside the free radius.
// freeRadiusKm..maxRadiusKm -> feeAmount
// beyond maxRadiusKm        -> beyondFeeAmount (there is no hard cutoff)
// No GPS                    -> unverified; the standard fee applies and the
//                              shop confirms the address/rate with the caller.
const classifyDelivery = async ({ deliveryAddress, lat, lng }) => {
  const cfg = await getDeliveryConfig();
  const hasCoords = Number.isFinite(nOr(lat)) && Number.isFinite(nOr(lng));
  const wantsDelivery = Boolean(deliveryAddress?.trim()) || hasCoords;
  const minOrderAmount = cfg.enabled ? cfg.minOrderAmount : 0;
  const standardFee = cfg.enabled ? cfg.feeAmount : 0;
  if (!wantsDelivery)
    return { ok: true, status: "collection", distanceKm: null, fee: 0, minOrderAmount, standardFee, reason: null };

  // Address only (no GPS captured): can't prove the free radius, so the
  // standard fee applies. The shop confirms the address and rate by phone.
  if (!hasCoords)
    return { ok: true, status: "unverified", distanceKm: null, fee: standardFee, minOrderAmount, standardFee, reason: null };

  if (!cfg.enabled)
    return { ok: true, status: "unverified", distanceKm: null, fee: 0, minOrderAmount, standardFee, reason: "delivery disabled" };

  if (cfg.shop.lat == null || cfg.shop.lng == null)
    return { ok: true, status: "unverified", distanceKm: null, fee: standardFee, minOrderAmount, standardFee, reason: "delivery not configured" };

  const dist = distanceKm(cfg.shop.lat, cfg.shop.lng, lat, lng);
  if (dist == null)
    return { ok: true, status: "unverified", distanceKm: null, fee: standardFee, minOrderAmount, standardFee, reason: "delivery not configured" };

  const rounded = Math.round(dist * 100) / 100;
  if (cfg.noDeliveryRadiusKm != null && dist > cfg.noDeliveryRadiusKm)
    return { ok: false, inArea: false, status: "outside", distanceKm: rounded, fee: null, minOrderAmount, standardFee, reason: "outside delivery area" };
  if (dist <= cfg.freeRadiusKm)
    return { ok: true, inArea: true, status: "free", distanceKm: rounded, fee: 0, minOrderAmount, standardFee, reason: null };
  if (dist <= cfg.maxRadiusKm)
    return { ok: true, inArea: true, status: "fee", distanceKm: rounded, fee: cfg.feeAmount, minOrderAmount, standardFee, reason: null };
  return { ok: true, inArea: true, status: "beyond", distanceKm: rounded, fee: cfg.beyondFeeAmount, minOrderAmount, standardFee, reason: null };
};

// Validate + normalize a settings payload, throwing an HTTP 400 on bad values.
const badRequest = (msg) => {
  const e = new Error(msg);
  e.status = 400;
  return e;
};

const normalizeSettingsPayload = (raw) => {
  const out = {};
  const s = raw && typeof raw.settings === "object" ? raw.settings : raw && typeof raw === "object" ? raw : {};
  const boolKeys = ["delivery.enabled", "shop.onlineEnabled", "shop.forceOpen", "shop.forceClosed"];
  const timeKeys = ["shop.openTime", "shop.closeTime"];
  const textKeys = ["mail.inviteSubject", "mail.inviteBody", "shop.ownerEmail"];
  const numKeys = [
    "shop.lat",
    "shop.lng",
    "delivery.freeRadiusKm",
    "delivery.maxRadiusKm",
    "delivery.feeAmount",
    "delivery.beyondFeeAmount",
    "delivery.minOrderAmount",
    "delivery.noDeliveryRadiusKm",
  ];
  for (const key of [...numKeys, ...boolKeys, ...timeKeys, ...textKeys]) {
    if (!(key in s)) continue;
    const v = String(s[key]).trim();
    if (key === "delivery.noDeliveryRadiusKm") {
      if (v !== "" && !Number.isFinite(nOr(v, NaN))) throw badRequest(`${key} must be a number or empty`);
      if (v !== "" && nOr(v, 0) < 0) throw badRequest(`${key} cannot be negative`);
      out[key] = v;
      continue;
    }
    if (textKeys.includes(key)) {
      if (v.length > 5000) throw badRequest(`${key} is too long (max 5000 characters)`);
      out[key] = v;
      continue;
    }
    if (boolKeys.includes(key)) {
      if (!["true", "false"].includes(v)) throw badRequest(`${key} must be true or false`);
      out[key] = v;
      continue;
    }
    if (timeKeys.includes(key)) {
      if (!HHMM_RE.test(v)) throw badRequest(`${key} must be a time like 10:00`);
      out[key] = v;
      continue;
    }
    const n = nOr(v, NaN);
    if (!Number.isFinite(n)) throw badRequest(`${key} must be a number`);
    if ((key === "shop.lat" && (n < -90 || n > 90)) || (key === "shop.lng" && (n < -180 || n > 180)))
      throw badRequest(`${key} is out of range`);
    if ((key === "delivery.freeRadiusKm" || key === "delivery.maxRadiusKm") && n <= 0)
      throw badRequest(`${key} must be greater than 0`);
    if (key === "delivery.feeAmount" && n < 0) throw badRequest("delivery.feeAmount cannot be negative");
    if (key === "delivery.beyondFeeAmount" && n < 0) throw badRequest("delivery.beyondFeeAmount cannot be negative");
    if (key === "delivery.minOrderAmount" && n < 0) throw badRequest("delivery.minOrderAmount cannot be negative");
    out[key] = v;
  }
  if ("delivery.freeRadiusKm" in out && "delivery.maxRadiusKm" in out && nOr(out["delivery.maxRadiusKm"]) < nOr(out["delivery.freeRadiusKm"])) {
    throw badRequest("maxRadiusKm must be greater than or equal to freeRadiusKm");
  }
  return out;
};

// ------------------------------------------------------------------- Auth
const ADMIN_ROLES = new Set(["admin", "orders", "kitchen", "cashier", "driver"]);
const ORDER_ROLES = new Set(["admin", "orders"]);
const CASHIER_STATUSES = new Set(["preparing", "ReadyToCollect", "out_for_delivery", "delivered"]);
const DRIVER_STATUSES = new Set(["out_for_delivery", "delivered"]);
const KITCHEN_STATUSES = new Set(["preparing", "ReadyToCollect", "out_for_delivery", "delivered"]);
const ALLOWED_STATUSES = ["placed", "preparing", "ReadyToCollect", "out_for_delivery", "delivered", "cancelled"];

const COOKIE_NAME = "beluchis_admin";
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const sessions = new Map(); // token -> { principal, role, name, expiresAt }

const readCookie = (req, name) => {
  const header = req.headers.cookie || "";
  for (const part of header.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) {
      const raw = rest.join("=");
      try { return decodeURIComponent(raw); } catch { return raw; }
    }
  }
  return null;
};

const getSession = (req) => {
  const token = readCookie(req, COOKIE_NAME);
  if (!token) return null;
  const s = sessions.get(token);
  if (!s) return null;
  if (Date.now() > s.expiresAt) {
    sessions.delete(token);
    return null;
  }
  return s;
};

const clearSessionCookie = (res) => {
  res.setHeader("Set-Cookie", `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
};

const createSession = (res, session) => {
  const token = crypto.randomBytes(32).toString("hex");
  sessions.set(token, { ...session, expiresAt: Date.now() + SESSION_TTL_MS });
  res.setHeader(
    "Set-Cookie",
    `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`
  );
  return token;
};

// Deactivating, deleting or resetting a staff member must not leave an old
// browser session working until its 12h TTL expires.
const revokeStaffSessions = (staffId) => {
  const principal = `staff:${staffId}`;
  for (const [token, s] of sessions) {
    if (s.principal === principal) sessions.delete(token);
  }
};

// ---- Customer portal sessions (separate cookie so staff/customer don't clash)
const CUSTOMER_COOKIE = "beluchis_customer";
const customerSessions = new Map(); // token -> { customerId, expiresAt }

const getCustomerSession = (req) => {
  const token = readCookie(req, CUSTOMER_COOKIE);
  if (!token) return null;
  const s = customerSessions.get(token);
  if (!s) return null;
  if (Date.now() > s.expiresAt) {
    customerSessions.delete(token);
    return null;
  }
  return s;
};

const clearCustomerCookie = (res) => {
  res.setHeader("Set-Cookie", `${CUSTOMER_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
};

const createCustomerSession = (res, customerId) => {
  const token = crypto.randomBytes(32).toString("hex");
  customerSessions.set(token, { customerId, expiresAt: Date.now() + SESSION_TTL_MS });
  res.setHeader(
    "Set-Cookie",
    `${CUSTOMER_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`
  );
  return token;
};

// Password set/reset invalidates every existing portal session for the account.
const revokeCustomerSessions = (customerId) => {
  for (const [token, s] of customerSessions) {
    if (s.customerId === customerId) customerSessions.delete(token);
  }
};

const requireCustomerSession = (req, res, next) => {
  const s = getCustomerSession(req);
  if (!s) return res.status(401).json({ error: "customer login required" });
  req.customerSession = s;
  next();
};

const currentCustomer = async (req) => {
  const s = getCustomerSession(req);
  if (!s) return null;
  return prisma.customer.findUnique({ where: { id: s.customerId } });
};

const requireAuth = (req, res, next) => {
  const s = getSession(req);
  if (!s) return res.status(401).json({ error: "authentication required" });
  req.session = s;
  next();
};

const requireRole = (...roles) => (req, res, next) => {
  const s = getSession(req);
  if (!s) return res.status(401).json({ error: "authentication required" });
  if (!roles.includes(s.role)) return res.status(403).json({ error: "insufficient permissions" });
  req.session = s;
  next();
};

// Per-IP throttle behind nginx (trust proxy is set above). South African
// mobile customers often share a CGNAT IP, so allow 20 attempts / 15 min;
// loopback stays exempt for local development/testing.
const LOGIN_ATTEMPT_LIMIT = 20;
const loginAttempts = new Map();
const throttledLogin = (req) => {
  const ip = req.ip || req.socket?.remoteAddress || "unknown";
  if (ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1") return false;
  const now = Date.now();
  const rec = loginAttempts.get(ip);
  if (!rec || now > rec.resetAt) {
    loginAttempts.set(ip, { count: 1, resetAt: now + 15 * 60 * 1000 });
    return false;
  }
  rec.count += 1;
  return rec.count > LOGIN_ATTEMPT_LIMIT;
};

const safeEquals = (a, b) => {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
};

const publicStaffUser = ({ pinHash, ...rest }) => rest;

app.post(
  "/api/auth/login",
  asyncHandler(async (req, res) => {
    const { username = null, pin = null } = req.body || {};
    if (pin == null || String(pin).trim() === "") return res.status(400).json({ error: "PIN is required" });
    if (throttledLogin(req)) return res.status(429).json({ error: "too many login attempts, try again later" });

    const entered = String(pin);
    const uname = String(username || "").trim();

    if (!uname || uname.toLowerCase() === "admin") {
      if (!ADMIN_PIN) return res.status(503).json({ error: "Admin PIN is not configured on this server" });
      if (!safeEquals(entered, ADMIN_PIN)) return res.status(401).json({ error: "Invalid PIN" });
      createSession(res, { principal: "env-admin", role: "admin", name: "Admin (env PIN)" });
      return res.json({ ok: true, role: "admin", name: "Admin (env PIN)" });
    }

    const user = await prisma.staffUser.findUnique({ where: { username: uname } });
    if (!user || !user.isActive) return res.status(401).json({ error: "Invalid username or PIN" });
    const ok = await bcrypt.compare(entered, user.pinHash);
    if (!ok) return res.status(401).json({ error: "Invalid username or PIN" });

    await prisma.staffUser.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
    createSession(res, { principal: `staff:${user.id}`, role: user.role, name: user.name });
    res.json({ ok: true, role: user.role, name: user.name });
  })
);

app.post("/api/auth/logout", (req, res) => {
  const token = readCookie(req, COOKIE_NAME);
  if (token) sessions.delete(token);
  clearSessionCookie(res);
  res.json({ ok: true });
});

app.get("/api/auth/me", (req, res) => {
  const s = getSession(req);
  if (!s) return res.status(401).json({ error: "not logged in" });
  res.json({ principal: s.principal, role: s.role, name: s.name });
});

// ------------------------------------------------ Customer portal auth
const TIER_BANDS = [
  { name: "platinum", minScore: 30 },
  { name: "gold", minScore: 20 },
  { name: "silver", minScore: 10 },
  { name: "bronze", minScore: 5 },
];
const tierFor = (scorePct) => TIER_BANDS.find((b) => scorePct >= b.minScore)?.name || "none";

app.post(
  "/api/customer/auth/set-password",
  asyncHandler(async (req, res) => {
    const { cellphone = null, email = null, firstName = null, password = null } = req.body || {};
    const phoneKey = String(cellphone || "").trim();
    const emailKey = String(email || "").trim().toLowerCase();
    if (!phoneKey && !emailKey)
      return res.status(400).json({ error: "cellphone or email is required" });
    if (!password || String(password).length < 4)
      return res.status(400).json({ error: "password must be at least 4 characters" });
    if (throttledLogin(req)) return res.status(429).json({ error: "too many attempts, try again later" });

    // Most imported accounts have a cellphone; a handful only have an email.
    // Accept either as the account identifier, always with the first name check.
    let customer = await findCustomerByIdentifier(phoneKey || emailKey);
    if (!customer)
      return res.status(404).json({
        error: "No account found for that cellphone or email. Place an order with it first, then come back to set your password.",
      });

    const nameProvided = String(firstName || "").trim();
    if (!nameProvided) return res.status(400).json({ error: "First name is required to claim this account" });
    if (customer.firstName.toLowerCase() !== nameProvided.toLowerCase()) {
      return res.status(401).json({ error: "That name does not match this account" });
    }
    if (customer.claimedAt) return res.status(400).json({ error: "This account already has a password - log in instead" });

    customer = await prisma.customer.update({
      where: { id: customer.id },
      data: {
        passwordHash: await bcrypt.hash(String(password), 10),
        claimedAt: new Date(),
        ...(customer.username.startsWith("guest-") && nameProvided ? { firstName: nameProvided } : {}),
      },
    });

    revokeCustomerSessions(customer.id);
    createCustomerSession(res, customer.id);
    res.status(201).json({ ok: true, customer: publicCustomer(customer) });
  })
);

app.post(
  "/api/customer/auth/register",
  asyncHandler(async (req, res) => {
    const { firstName, lastName, cellphone, email, password } = req.body || {};
    if (throttledLogin(req)) return res.status(429).json({ error: "too many attempts, try again later" });
    if (!String(firstName || "").trim()) return res.status(400).json({ error: "First name is required." });
    if (!String(lastName || "").trim()) return res.status(400).json({ error: "Last name is required." });
    if (!String(cellphone || "").trim()) return res.status(400).json({ error: "Cellphone is required." });
    if (!password || String(password).length < 4) return res.status(400).json({ error: "Password must be at least 4 characters." });
    const phone = canonicalPhone(cellphone);
    const emailKey = email ? String(email).trim().toLowerCase() || null : null;
    // Imported WordPress customers already occupy most email addresses. Check
    // email as well as phone (the old code checked only phone and crashed with
    // a P2002/500). Point them at the claim form instead of failing the insert.
    const [existing, existingByEmail] = await Promise.all([
      findCustomerByPhone(cellphone),
      emailKey
        ? prisma.customer.findUnique({ where: { email: emailKey }, select: { id: true } })
        : Promise.resolve(null),
    ]);
    if (existing || existingByEmail) {
      return res.status(409).json({
        error: "An account with that cellphone or email already exists. Open 'Claim guest account' on the My Orders page and set your password with your first name.",
        code: "account_exists",
        claimUrl: "/portal?claim=1",
      });
    }
    const username = "cust-" + phone.replace(/[^0-9]/g, "").slice(-8) + "-" + Math.random().toString(36).slice(2, 6);
    let customer;
    try {
      customer = await prisma.customer.create({
        data: {
          firstName: String(firstName).trim(),
          lastName: String(lastName).trim(),
          email: emailKey,
          cellphone: phone,
          username,
          passwordHash: await bcrypt.hash(String(password), 10),
          claimedAt: new Date(),
        },
      });
    } catch (e) {
      // Last-resort guard for a race between the lookup and the insert.
      if (isUniqueViolation(e)) {
        return res.status(409).json({
          error: "An account with that cellphone or email already exists. Open 'Claim guest account' on the My Orders page and set your password.",
          code: "account_exists",
          claimUrl: "/portal?claim=1",
        });
      }
      throw e;
    }
    createCustomerSession(res, customer.id);
    res.status(201).json({ ok: true, customer: publicCustomer(customer) });
  })
);

app.post(
  "/api/customer/auth/reset-password",
  asyncHandler(async (req, res) => {
    const { identifier = null, cellphone = null, email = null, firstName, password } = req.body || {};
    if (throttledLogin(req)) return res.status(429).json({ error: "too many attempts, try again later" });
    // Accept `identifier`, or either legacy key, so email-only accounts can recover.
    const idKey = String(identifier || cellphone || email || "").trim();
    if (!idKey) return res.status(400).json({ error: "Email or cellphone is required." });
    if (!password || String(password).length < 4) return res.status(400).json({ error: "Password must be at least 4 characters." });
    const customer = await findCustomerByIdentifier(idKey);
    if (!customer || !customer.claimedAt) return res.status(404).json({ error: "No account found for that email or cellphone." });
    const first = String(firstName || "").trim();
    if (!first) return res.status(400).json({ error: "First name is required to reset the password." });
    if (customer.firstName.toLowerCase() !== first.toLowerCase())
      return res.status(401).json({ error: "That name does not match this account." });
    const updated = await prisma.customer.update({
      where: { id: customer.id },
      data: { passwordHash: await bcrypt.hash(String(password), 10) },
    });
    revokeCustomerSessions(updated.id);
    createCustomerSession(res, updated.id);
    res.json({ ok: true, customer: publicCustomer(updated) });
  })
);

app.post(
  "/api/customer/auth/login",
  asyncHandler(async (req, res) => {
    const { identifier = null, cellphone = null, email = null, password = null } = req.body || {};
    // `identifier` is the new field; the two legacy keys still work unchanged.
    const idKey = String(identifier || cellphone || email || "").trim();
    if (!idKey || !password)
      return res.status(400).json({ error: "email or cellphone, and password, are required" });
    if (throttledLogin(req)) return res.status(429).json({ error: "too many attempts, try again later" });

    const customer = await findCustomerByIdentifier(idKey);
    // Keep the error generic so the endpoint cannot be used to enumerate accounts.
    if (!customer || !customer.claimedAt) return res.status(401).json({ error: "invalid email/cellphone or password" });
    const ok = await bcrypt.compare(String(password), customer.passwordHash);
    if (!ok) return res.status(401).json({ error: "invalid email/cellphone or password" });

    createCustomerSession(res, customer.id);
    res.json({ ok: true, customer: publicCustomer(customer) });
  })
);

app.post("/api/customer/auth/logout", (req, res) => {
  const token = readCookie(req, CUSTOMER_COOKIE);
  if (token) customerSessions.delete(token);
  clearCustomerCookie(res);
  res.json({ ok: true });
});

app.get(
  "/api/customer/auth/me",
  asyncHandler(async (req, res) => {
    const customer = await currentCustomer(req);
    if (!customer) return res.status(401).json({ error: "not logged in" });
    res.json(publicCustomer(customer));
  })
);

// Active-order check: before placing an order, the storefront asks whether
// the customer already has an open order so they can confirm they really want
// a second one. Works for both logged-in customers (by session) and guests
// (by cellphone).
const ACTIVE_ORDER_STATUSES = ["placed", "preparing", "ReadyToCollect", "out_for_delivery"];
app.get(
  "/api/customer/active-orders",
  asyncHandler(async (req, res) => {
    // Logged-in customer: identify by session.
    const sessCustomer = await currentCustomer(req);
    if (sessCustomer) {
      const rows = await prisma.order.findMany({
        where: {
          customerId: sessCustomer.id,
          status: { in: ACTIVE_ORDER_STATUSES },
        },
        orderBy: { createdAt: "desc" },
        take: 5,
        select: { id: true, dailyNumber: true, status: true, total: true, createdAt: true },
      });
      return res.json({
        hasActive: rows.length > 0,
        count: rows.length,
        orders: rows.map((o) => ({ id: o.id, dailyNumber: o.dailyNumber, status: o.status, total: Number(o.total), createdAt: o.createdAt })),
      });
    }
    // Guest: identify by cellphone query param.
    const phone = canonicalPhone(req.query.phone || "");
    if (!phone) return res.json({ hasActive: false, count: 0, orders: [] });
    const customer = await findCustomerByPhone(req.query.phone);
    if (!customer) return res.json({ hasActive: false, count: 0, orders: [] });
    const rows = await prisma.order.findMany({
      where: {
        customerId: customer.id,
        status: { in: ACTIVE_ORDER_STATUSES },
      },
      orderBy: { createdAt: "desc" },
      take: 5,
      select: { id: true, dailyNumber: true, status: true, total: true, createdAt: true },
    });
    res.json({
      hasActive: rows.length > 0,
      count: rows.length,
      // Guests only learn that an active order exists. Order ids/status/totals
      // stay private so a phone number cannot be used to probe someone else's
      // orders.
      orders: [],
    });
  })
);

// Logged-in customers can keep their own contact and delivery details current.
// The storefront pre-fills checkout from this profile.
app.put(
  "/api/customer/profile",
  requireCustomerSession,
  asyncHandler(async (req, res) => {
    const customerId = req.customerSession.customerId;
    const existing = await prisma.customer.findUnique({ where: { id: customerId } });
    if (!existing) return res.status(401).json({ error: "not logged in" });

    const { firstName, lastName, email, cellphone, addressLabel, lat, lng } = req.body || {};
    const first = firstName !== undefined ? String(firstName ?? "").trim() : undefined;
    const last = lastName !== undefined ? String(lastName ?? "").trim() : undefined;
    const finalEmail = email !== undefined ? (email == null ? null : String(email).trim() || null) : existing.email;
    const finalCell = cellphone !== undefined ? (canonicalPhone(cellphone) || null) : existing.cellphone;

    if (first !== undefined && !first) return res.status(400).json({ error: "First name is required." });
    if (last !== undefined && !last) return res.status(400).json({ error: "Last name is required." });
    // Email is a valid login identifier too; keep at least one of the two.
    if (!validContact(finalEmail, finalCell))
      return res.status(400).json({ error: "Please keep at least an email address or cellphone on your account." });

    const latN = lat === undefined ? undefined : lat === null || lat === "" ? null : Number.isFinite(Number(lat)) ? Number(lat) : null;
    const lngN = lng === undefined ? undefined : lng === null || lng === "" ? null : Number.isFinite(Number(lng)) ? Number(lng) : null;

    const data = {
      ...(first !== undefined ? { firstName: first } : {}),
      ...(last !== undefined ? { lastName: last } : {}),
      ...(email !== undefined ? { email: finalEmail } : {}),
      ...(cellphone !== undefined ? { cellphone: finalCell } : {}),
      ...(addressLabel !== undefined ? { addressLabel: String(addressLabel || "").trim() || null } : {}),
      ...(latN !== undefined ? { lat: latN } : {}),
      ...(lngN !== undefined ? { lng: lngN } : {}),
    };

    try {
      const row = await prisma.customer.update({ where: { id: customerId }, data });
      res.json(publicCustomer(row));
    } catch (e) {
      if (isUniqueViolation(e))
        return res.status(400).json({ error: "That cellphone or email is already used by another account." });
      throw e;
    }
  })
);

// ------------------------------------------------------------ Customer addresses (multiple delivery locations)
const ADDRESS_LIMIT = 3;
const normalizeAddressLabel = (raw) => String(raw == null ? "" : raw).trim().replace(/\s+/g, " ");
const addressLabelKey = (raw) => normalizeAddressLabel(raw).toLowerCase();
const findAddressByLabel = async (tx, customerId, label, excludeId = null) => {
  const rows = await tx.customerAddress.findMany({
    where: { customerId },
    select: { id: true, label: true },
  });
  const key = addressLabelKey(label);
  return rows.find((r) => r.id !== excludeId && addressLabelKey(r.label) === key) || null;
};
const normalizeAddressKey = (raw) =>
  String(raw == null ? "" : raw)
    .toLowerCase()
    .replace(/[.,]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
const findAddressByAddress = async (tx, customerId, address, excludeId = null) => {
  const rows = await tx.customerAddress.findMany({
    where: { customerId },
    select: { id: true, label: true, address: true },
  });
  const key = normalizeAddressKey(address);
  return rows.find((r) => r.id !== excludeId && normalizeAddressKey(r.address) === key) || null;
};

app.get(
  "/api/customer/addresses",
  requireCustomerSession,
  asyncHandler(async (req, res) => {
    const rows = await prisma.customerAddress.findMany({
      where: { customerId: req.customerSession.customerId },
      orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
    });
    res.json({ items: rows, limit: ADDRESS_LIMIT, used: rows.length });
  })
);

app.post(
  "/api/customer/addresses",
  requireCustomerSession,
  asyncHandler(async (req, res) => {
    const customerId = req.customerSession.customerId;
    const { label, address, lat, lng, isDefault } = req.body || {};
    const normLabel = normalizeAddressLabel(label);
    const normAddress = String(address || "").trim();
    if (!normLabel) return res.status(400).json({ error: "Give this location a name (e.g. Home, Work).", code: "label_required" });
    if (normLabel.length > 30) return res.status(400).json({ error: "Location name is too long (max 30 characters).", code: "label_too_long" });
    if (!normAddress) return res.status(400).json({ error: "Address is required.", code: "address_required" });
    const latN = lat == null || lat === "" ? null : (Number.isFinite(Number(lat)) ? Number(lat) : null);
    const lngN = lng == null || lng === "" ? null : (Number.isFinite(Number(lng)) ? Number(lng) : null);
    if (latN == null || lngN == null)
      return res.status(400).json({ error: "Drop a pin on the map so we can calculate your delivery fee.", code: "pin_required" });
    const makeDefault = Boolean(isDefault);

    const row = await prisma.$transaction(async (tx) => {
      const count = await tx.customerAddress.count({ where: { customerId } });
      if (count >= ADDRESS_LIMIT)
        throw badRequest("You can save up to 3 locations. Delete one first.");
      const dup = await findAddressByLabel(tx, customerId, normLabel);
      if (dup) throw badRequest("You already have a location named " + JSON.stringify(dup.label) + ". Choose a different name.");
      const dupAddress = await findAddressByAddress(tx, customerId, normAddress);
      if (dupAddress)
        throw badRequest("That address is already saved as " + JSON.stringify(dupAddress.label) + ". Edit that location instead of adding a duplicate.");
      const first = count === 0;
      const setDefault = first ? true : makeDefault;
      if (setDefault) await tx.customerAddress.updateMany({ where: { customerId }, data: { isDefault: false } });
      return tx.customerAddress.create({
        data: {
          customerId,
          label: normLabel,
          address: normAddress,
          lat: latN,
          lng: lngN,
          isDefault: setDefault,
        },
      });
    }).catch((e) => { throw e; });
    console.info("customer-address", { action: "create", customerId, id: row.id, label: row.label });
    res.status(201).json(row);
  })
);

app.put(
  "/api/customer/addresses/:id",
  requireCustomerSession,
  asyncHandler(async (req, res) => {
    const customerId = req.customerSession.customerId;
    const id = Number(req.params.id);
    const existing = await prisma.customerAddress.findUnique({ where: { id } });
    if (!existing || existing.customerId !== customerId) return res.status(404).json({ error: "not found" });

    const { label, address, lat, lng, isDefault } = req.body || {};
    const normLabel = label !== undefined ? normalizeAddressLabel(label) : existing.label;
    const normAddress = address !== undefined ? String(address || "").trim() : existing.address;
    if (!normLabel) return res.status(400).json({ error: "Give this location a name (e.g. Home, Work).", code: "label_required" });
    if (normLabel.length > 30) return res.status(400).json({ error: "Location name is too long (max 30 characters).", code: "label_too_long" });
    if (!normAddress) return res.status(400).json({ error: "Address is required.", code: "address_required" });

    const latProvided = lat !== undefined;
    const lngProvided = lng !== undefined;
    const nextLat = latProvided ? (lat === null || lat === "" ? null : (Number.isFinite(Number(lat)) ? Number(lat) : null)) : existing.lat;
    const nextLng = lngProvided ? (lng === null || lng === "" ? null : (Number.isFinite(Number(lng)) ? Number(lng) : null)) : existing.lng;
    if (nextLat == null || nextLng == null)
      return res.status(400).json({ error: "Drop a pin on the map so we can calculate your delivery fee.", code: "pin_required" });

    const makeDefault = isDefault === undefined ? undefined : Boolean(isDefault);

    const row = await prisma.$transaction(async (tx) => {
      if (label !== undefined) {
        const dup = await findAddressByLabel(tx, customerId, normLabel, id);
        if (dup) throw badRequest("You already have a location named " + JSON.stringify(dup.label) + ". Choose a different name.");
      }
      if (address !== undefined) {
        const dupAddress = await findAddressByAddress(tx, customerId, normAddress, id);
        if (dupAddress)
          throw badRequest("That address is already saved as " + JSON.stringify(dupAddress.label) + ". Edit that location instead of adding a duplicate.");
      }

      // Unsetting the only default keeps it default so one stays default.
      let effectiveDefault = makeDefault;
      if (makeDefault === false && existing.isDefault) {
        const others = await tx.customerAddress.count({ where: { customerId, id: { not: id } } });
        effectiveDefault = others === 0 ? true : false;
      }

      if (effectiveDefault === true) {
        await tx.customerAddress.updateMany({ where: { customerId, id: { not: id } }, data: { isDefault: false } });
      }
      const updated = await tx.customerAddress.update({
        where: { id },
        data: {
          label: normLabel,
          address: normAddress,
          lat: nextLat,
          lng: nextLng,
          ...(effectiveDefault !== undefined ? { isDefault: effectiveDefault } : {}),
        },
      });
      return updated;
    });
    console.info("customer-address", { action: "update", customerId, id: row.id, label: row.label });
    res.json(row);
  })
);

app.delete(
  "/api/customer/addresses/:id",
  requireCustomerSession,
  asyncHandler(async (req, res) => {
    const customerId = req.customerSession.customerId;
    const id = Number(req.params.id);
    const existing = await prisma.customerAddress.findUnique({ where: { id } });
    if (!existing || existing.customerId !== customerId) return res.status(404).json({ error: "not found" });
    await prisma.$transaction(async (tx) => {
      await tx.customerAddress.delete({ where: { id } });
      // Promote the oldest remaining row to default if the default was deleted.
      const def = await tx.customerAddress.findFirst({ where: { customerId, isDefault: true } });
      if (!def) {
        const oldest = await tx.customerAddress.findFirst({ where: { customerId }, orderBy: { createdAt: "asc" } });
        if (oldest) await tx.customerAddress.update({ where: { id: oldest.id }, data: { isDefault: true } });
      }
    });
    console.info("customer-address", { action: "delete", customerId, id });
    res.json({ ok: true });
  })
);

// ------------------------------------------------------------ Staff users
app.get(
  "/api/users",
  requireAuth,
  requireRole("admin"),
  asyncHandler(async (_req, res) => {
    const rows = await prisma.staffUser.findMany({ orderBy: [{ role: "asc" }, { name: "asc" }] });
    res.json(rows.map(publicStaffUser));
  })
);

app.post(
  "/api/users",
  requireAuth,
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const { name, username, pin, role = "orders", isActive = true } = req.body || {};
    if (!name?.trim()) return res.status(400).json({ error: "name is required" });
    if (!username?.trim()) return res.status(400).json({ error: "username is required" });
    if (!pin || String(pin).trim().length < 4) return res.status(400).json({ error: "PIN must be at least 4 characters" });
    if (!ADMIN_ROLES.has(role)) return res.status(400).json({ error: `role must be one of ${[...ADMIN_ROLES].join(", ")}` });
    try {
      const row = await prisma.staffUser.create({
        data: {
          name: String(name).trim(),
          username: String(username).trim().toLowerCase(),
          pinHash: await bcrypt.hash(String(pin), 10),
          role,
          isActive,
        },
      });
      res.status(201).json(publicStaffUser(row));
    } catch (e) {
      if (isUniqueViolation(e)) return res.status(400).json({ error: "username already exists" });
      throw e;
    }
  })
);

app.put(
  "/api/users/:id",
  requireAuth,
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const { name, username, role, isActive } = req.body || {};
    const existing = await prisma.staffUser.findUnique({ where: { id } });
    if (!existing) return res.status(404).json({ error: "user not found" });
    if (role !== undefined && !ADMIN_ROLES.has(role))
      return res.status(400).json({ error: `role must be one of ${[...ADMIN_ROLES].join(", ")}` });
    try {
      const row = await prisma.staffUser.update({
        where: { id },
        data: {
          ...(name !== undefined ? { name: String(name).trim() } : {}),
          ...(username !== undefined ? { username: String(username).trim().toLowerCase() } : {}),
          ...(role !== undefined ? { role } : {}),
          ...(isActive !== undefined ? { isActive } : {}),
        },
      });
      if (isActive === false || role !== undefined) revokeStaffSessions(id);
      res.json(publicStaffUser(row));
    } catch (e) {
      if (isUniqueViolation(e)) return res.status(400).json({ error: "username already exists" });
      throw e;
    }
  })
);

app.delete(
  "/api/users/:id",
  requireAuth,
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    await prisma.staffUser.delete({ where: { id } });
    revokeStaffSessions(id);
    res.json({ ok: true });
  })
);

app.post(
  "/api/users/:id/pin",
  requireAuth,
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const { pin } = req.body || {};
    if (!pin || String(pin).trim().length < 4) return res.status(400).json({ error: "PIN must be at least 4 characters" });
    const existing = await prisma.staffUser.findUnique({ where: { id } });
    if (!existing) return res.status(404).json({ error: "user not found" });
    const row = await prisma.staffUser.update({
      where: { id },
      data: { pinHash: await bcrypt.hash(String(pin), 10) },
    });
    revokeStaffSessions(id);
    res.json(publicStaffUser(row));
  })
);

// --------------------------------------------------------------- Contact
app.post(
  "/api/contact",
  asyncHandler(async (req, res) => {
    const { name, email = null, cellphone = null, message } = req.body || {};
    if (!name?.trim()) return res.status(400).json({ error: "name is required" });
    if (!message?.trim()) return res.status(400).json({ error: "message is required" });
    if (!String(email || "").trim() && !String(cellphone || "").trim())
      return res.status(400).json({ error: "email or phone number is required" });
    const row = await prisma.contactMessage.create({
      data: {
        name: String(name).trim(),
        email: String(email || "").trim() || null,
        cellphone: String(cellphone || "").trim() || null,
        message: String(message).trim(),
      },
    });
    res.status(201).json(row);
  })
);

app.get(
  "/api/contact",
  requireAuth,
  requireRole("admin", "orders"),
  asyncHandler(async (_req, res) => {
    const rows = await prisma.contactMessage.findMany({ orderBy: [{ createdAt: "desc" }] });
    res.json(rows);
  })
);

app.put(
  "/api/contact/:id",
  requireAuth,
  requireRole("admin", "orders"),
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const { isRead } = req.body || {};
    const existing = await prisma.contactMessage.findUnique({ where: { id } });
    if (!existing) return res.status(404).json({ error: "message not found" });
    const row = await prisma.contactMessage.update({
      where: { id },
      data: { ...(typeof isRead === "boolean" ? { isRead } : {}) },
    });
    res.json(row);
  })
);

app.delete(
  "/api/contact/:id",
  requireAuth,
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    await prisma.contactMessage.delete({ where: { id: Number(req.params.id) } });
    res.json({ ok: true });
  })
);

// ----------------------------------------------------------------- Specials
const specialIncludes = {
  category: true,
  items: {
    include: {
      item: {
        include: {
          sizes: true,
          images: { orderBy: { sortOrder: "asc" }, select: { url: true } },
        },
      },
    },
  },
};

// Bundle rows can pin the size of a pizza (e.g. "2× Large Margherita").
// Sizes are optional so existing specials remain valid, but a supplied size
// must be one the item actually sells.
const normalizeSpecialSize = (value) => {
  const label = value == null ? "" : String(value).trim();
  return label || null;
};

// Owner-authored home-page copy. Empty strings become null so the storefront
// can fall back to generated text, and long input is clipped rather than
// breaking a tile layout.
const SPECIAL_TEXT_LIMITS = { homeHeadline: 120, homeSubtext: 240, homeBadge: 24, homePriceText: 40 };
const normalizeSpecialText = (value, field) => {
  const text = value == null ? "" : String(value).trim();
  if (!text) return null;
  const limit = SPECIAL_TEXT_LIMITS[field];
  return limit ? text.slice(0, limit) : text;
};

const aggregateSpecialItems = (items) => {
  const map = new Map();
  for (const i of items || []) {
    const key = String(i.itemId) + "|" + String(i.sizeLabel ?? "");
    if (!map.has(key)) map.set(key, { ...i, quantity: 0 });
    map.get(key).quantity += Math.max(1, Number(i.quantity) || 1);
  }
  return [...map.values()];
};

const validateSpecialItems = async (items) => {
  const rows = Array.isArray(items) ? items : [];
  const ids = [...new Set(rows.map((i) => Number(i.itemId)))];
  if (!ids.length) return;
  const found = await prisma.item.findMany({
    where: { id: { in: ids } },
    select: { id: true, name: true, sizes: { select: { sizeLabel: true } } },
  });
  if (found.length !== ids.length) {
    const missing = ids.filter((id) => !found.some((f) => f.id === id));
    throw badRequest(`item(s) not found: ${missing.join(", ")}`);
  }
  const byId = new Map(found.map((item) => [item.id, item]));
  for (const row of rows) {
    const sizeLabel = normalizeSpecialSize(row.sizeLabel);
    if (!sizeLabel) continue;
    const item = byId.get(Number(row.itemId));
    if (item && !item.sizes.some((size) => size.sizeLabel === sizeLabel))
      throw badRequest(`size "${sizeLabel}" not found for item ${item.name}`);
  }
};

// "flat"  - a fixed bundle of named items at a fixed price.
// "bogo"  - the customer picks `count` items from a category and pays for the
//           higher half of the base prices.
// "deal"  - the customer picks `count` items from a category at a flat deal
//           price (e.g. any 2 Large Traditional pizzas for R200). Applied
//           automatically in the cart, see POST /api/orders.
const PICK_KINDS = new Set(["bogo", "deal", "pick"]);
const normalizeSpecialKind = (v) => {
  const k = String(v || "flat").toLowerCase();
  if (k === "pick") return "pick";
  if (k === "bundle") return "bundle";
  return PICK_KINDS.has(k) ? k : "flat";
};

// Shared guard for the pick-your-own specials: they need a category and a
// count of 2 or more. BOGO additionally requires an even count (you pay for
// half); a deal requires a price.
const validatePickKind = async (kind, categoryId, sizeLabel, count, price) => {
  const cat = await prisma.category.findUnique({ where: { id: Number(categoryId) } });
  if (!cat) throw badRequest("categoryId does not match a category");
  const n = Number(count);
  // Deals may target a single pizza (e.g. Super Sunday), so allow 1+ for deals.
  const minCount = kind === "deal" ? 1 : 2;
  if (!Number.isInteger(n) || n < minCount) throw badRequest(`count must be a whole number of ${minCount} or more`);
  if (kind === "bogo" && n % 2 !== 0) throw badRequest("count must be an even number of 2 or more");

  const label = sizeLabel?.trim() || null;
  if (label) {
    // S/M/L are not the only labels on this menu - ONE, JNR ROLLA and
    // BIG BOY ROLLA exist too - so accept whatever the category sells.
    const sizes = await prisma.itemSize.findMany({
      where: { item: { categoryId: cat.id } },
      select: { sizeLabel: true },
      distinct: ["sizeLabel"],
    });
    if (!sizes.some((s) => s.sizeLabel === label))
      throw badRequest(`"${label}" is not a size sold in ${cat.name}`);
  }

  if (kind === "deal") {
    const p = Number(price);
    if (!Number.isInteger(p) || p <= 0) throw badRequest("a deal needs a price above R0");
    return { categoryId: cat.id, sizeLabel: label, count: n, price: p };
  }
  return { categoryId: cat.id, sizeLabel: label, count: n };
};

// An automatic "Any N for a set price" deal can optionally cover several
// categories. Stored in bundleSpec as:
//   { mode: "union" | "each", picks: [{ categoryId, sizeLabel }] }
// `union` = any N items from the listed categories; `each` = one item per
// listed category. Legacy deals have no bundleSpec and keep the single
// categoryId/sizeLabel behaviour.
function parseDealSpec(value) {
  let spec = value;
  try { spec = typeof spec === "string" ? JSON.parse(spec) : spec; } catch (_) { return null; }
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) return null;
  return spec;
}

export function dealPicks(row) {
  if (!row || row.kind !== "deal") return [];
  const spec = parseDealSpec(row.bundleSpec);
  if (spec && Array.isArray(spec.picks) && spec.picks.length) {
    return spec.picks.map((p) => ({
      categoryId: Number(p.categoryId),
      sizeLabel: String(p.sizeLabel || "").trim() || null,
    }));
  }
  if (row.categoryId != null) {
    return [{ categoryId: Number(row.categoryId), sizeLabel: row.sizeLabel || null }];
  }
  return [];
}

function dealMode(row) {
  const spec = parseDealSpec(row?.bundleSpec);
  return spec?.mode === "each" ? "each" : "union";
}

async function validateDealSpec(value, count) {
  if (value == null || value === "" || value === "null") return null;
  const spec = parseDealSpec(value);
  if (!spec) throw badRequest("deal category selection is invalid");
  const mode = String(spec.mode || "union").toLowerCase();
  if (mode !== "union" && mode !== "each") throw badRequest("deal rule must be union or each");
  if (!Array.isArray(spec.picks) || !spec.picks.length) throw badRequest("a multi-category deal needs at least one category");
  const picks = [];
  for (const p of spec.picks) {
    const categoryId = Number(p?.categoryId);
    const cat = await prisma.category.findUnique({ where: { id: categoryId } });
    if (!cat) throw badRequest("deal category does not exist");
    const label = String(p.sizeLabel || "").trim() || null;
    if (label) {
      const sizes = await prisma.itemSize.findMany({
        where: { item: { categoryId } }, select: { sizeLabel: true }, distinct: ["sizeLabel"],
      });
      if (!sizes.some((s) => s.sizeLabel === label))
        throw badRequest(`"${label}" is not a size sold in ${cat.name}`);
    }
    picks.push({ categoryId, sizeLabel: label });
  }
  if (mode === "each" && Number(count) !== picks.length)
    throw badRequest("for 'one from each', the number of items must match the number of categories");
  return { mode, picks };
}

async function serializeSpecial(row, categories = null) {
  if (!row || row.kind !== "deal") return row;
  const cats = categories || await prisma.category.findMany({ select: { id: true, name: true } });
  const picks = dealPicks(row).map((p) => ({
    ...p,
    name: cats.find((c) => c.id === p.categoryId)?.name || "",
  }));
  return {
    ...row,
    dealMode: dealMode(row),
    dealPicks: picks,
    categoryIds: [...new Set(picks.map((p) => p.categoryId).filter(Boolean))],
  };
}

const postSpecialToFacebook = async (special) => {
  try {
    const cfg = await prisma.shopConfig.findUnique({ where: { id: 1 } });
    if (!cfg?.fbPageId || !cfg?.fbToken) return { ok: false, reason: "no credentials" };
    const msg = `${special.name}${special.description ? " - " + special.description : ""}${special.price ? " - R" + special.price : ""}`;
    const url = `https://graph.facebook.com/v19.0/${encodeURIComponent(cfg.fbPageId)}/feed`;
    const body = new URLSearchParams({ message: msg, access_token: cfg.fbToken });
    if (special.imageUrl) body.set("link", special.imageUrl);
    const r = await fetch(url, { method: "POST", body });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) return { ok: false, reason: data?.error?.message || r.statusText };
    return { ok: true, id: data?.id };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
};

app.get(
  "/api/specials",
  asyncHandler(async (_req, res) => {
    const rows = await prisma.special.findMany({
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
      include: specialIncludes,
    });
    const cats = await prisma.category.findMany({ select: { id: true, name: true } });
    res.json(await Promise.all(rows.map((r) => serializeSpecial(r, cats))));
  })
);

app.post(
  "/api/specials",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const {
      name,
      description = null,
      price,
      kind = "flat",
      categoryId = null,
      sizeLabel = null,
      count = 2,
      imageUrl = null,
      showOnHome = false,
      isActive = true,
      sortOrder = 0,
      items = [],
      weekdays = null,
      startDate = null,
      endDate = null,
      homeDisplay = "tile",
      payMode = "expensive",
      bundleSpec = null,
      exemptFromDeals = true,
      collectionOnly = false,
      homeHeadline = null,
      homeSubtext = null,
      homeBadge = null,
      homePriceText = null,
    } = req.body || {};
    if (!name?.trim()) return res.status(400).json({ error: "name is required" });
    const kindNorm = normalizeSpecialKind(kind);

    let pick = null;
    let pickMeta = null; // { selectionMode, buyCount, payCount }
    let dealSpec = null;
    let bundleCount = 0;
    if (kindNorm === "bogo" || kindNorm === "deal") {
      try {
        pick = await validatePickKind(kindNorm, categoryId, sizeLabel, count, price);
        if (kindNorm === "deal") dealSpec = await validateDealSpec(bundleSpec, count);
      } catch (e) {
        return res.status(e.status || 400).json({ error: e.message });
      }
    } else if (kindNorm === "bundle") {
      // bundleSpec is a JSON string of groups. Validate shape only here;
      // deeper (category existence) is checked lazily but we sanity-check now.
      let spec = null;
      try { spec = typeof bundleSpec === "string" ? JSON.parse(bundleSpec) : bundleSpec; } catch (e) { spec = null; }
      if (!Array.isArray(spec) || !spec.length) return res.status(400).json({ error: "bundleSpec must be a non-empty array of groups" });
      for (const g of spec) {
        if (!g || !Array.isArray(g.categories) || !g.categories.length) return res.status(400).json({ error: "each bundle group needs at least one category" });
        const cnt = Number(g.count);
        if (!Number.isInteger(cnt) || cnt < 1) return res.status(400).json({ error: "each bundle group count must be 1 or more" });
        // An empty size means "any size": category rows built in the admin
        // form can cover a whole category rather than one pinned size.
        if (g.sizeLabel === undefined || g.sizeLabel === null) g.sizeLabel = "";
      }
      const hasPaid = Array.isArray(spec) && spec.some((g) => typeof g.paid === "boolean");
      const p = Number(price);
      const payModeNorm = String(req.body?.payMode ?? payMode ?? "expensive").toLowerCase();
      if (payModeNorm === "fixed" && (!Number.isInteger(p) || p <= 0)) return res.status(400).json({ error: "a fixed-price bundle needs a price above R0" });
      if (!hasPaid && (!Number.isInteger(p) || p <= 0)) return res.status(400).json({ error: "a bundle needs a price above R0" });
      bundleCount = spec.reduce((acc, g) => acc + Number(g.count || 0), 0);
      if (bundleCount < 1) return res.status(400).json({ error: "bundle needs at least one item" });
    } else if (kindNorm === "pick") {
      const sm = String(req.body.selectionMode || "items").toLowerCase();
      const bc = Number(req.body.buyCount ?? count ?? 3);
      const pc = Number(req.body.payCount ?? 2);
      if (sm !== "items" && sm !== "category") return res.status(400).json({ error: "selectionMode must be items or category" });
      if (!Number.isInteger(bc) || bc < 2) return res.status(400).json({ error: "buyCount must be 2 or more" });
      if (!Number.isInteger(pc) || pc < 1 || pc >= bc) return res.status(400).json({ error: "payCount must be between 1 and buyCount-1" });
      if (sm === "category") {
        try {
          // A category pick is priced dynamically ("buy 3, get 1 free"), so it
          // needs a category/size/count but not a flat price.
          pick = await validatePickKind("pick", categoryId, sizeLabel, bc, price);
        } catch (e) {
          return res.status(e.status || 400).json({ error: e.message });
        }
      } else {
        if (!Array.isArray(items) || items.length === 0) return res.status(400).json({ error: "at least one item is required" });
        try { await validateSpecialItems(items); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
      }
      pickMeta = { selectionMode: sm, buyCount: bc, payCount: pc };
    } else {
      if (price == null || Number(price) < 0) return res.status(400).json({ error: "price is required" });
      if (!Array.isArray(items) || items.length === 0) return res.status(400).json({ error: "at least one item is required" });
    }

    if (kindNorm === "flat") {
      try {
        await validateSpecialItems(items);
      } catch (e) {
        return res.status(e.status || 400).json({ error: e.message });
      }
    }

    const row = await prisma.special.create({
      data: {
        name: name.trim(),
        description,
        price: kindNorm === "bogo" ? 0 : Number(price ?? 0),
        kind: kindNorm,
        categoryId: pick ? pick.categoryId : null,
        sizeLabel: pick ? pick.sizeLabel : null,
        count: kindNorm === "bundle" ? bundleCount : (pick ? pick.count : (pickMeta ? pickMeta.buyCount : 2)),
        buyCount: pickMeta ? pickMeta.buyCount : 0,
        payCount: pickMeta ? pickMeta.payCount : 0,
        selectionMode: pickMeta ? pickMeta.selectionMode : "",
        payMode: pickMeta ? payMode : (payMode || "expensive"),
        homeDisplay: homeDisplay === "banner" ? "banner" : "tile",
        homeHeadline: normalizeSpecialText(homeHeadline, "homeHeadline"),
        homeSubtext: normalizeSpecialText(homeSubtext, "homeSubtext"),
        homeBadge: normalizeSpecialText(homeBadge, "homeBadge"),
        homePriceText: normalizeSpecialText(homePriceText, "homePriceText"),
        collectionOnly: Boolean(collectionOnly),
        imageUrl: imageUrl?.trim() || null,
        showOnHome: Boolean(showOnHome),
        isActive,
        sortOrder: Number(sortOrder) || 0,
        weekdays: weekdays ? String(weekdays).trim() || null : null,
        startDate: startDate ? new Date(startDate) : null,
        endDate: endDate ? new Date(endDate) : null,
        bundleSpec: kindNorm === "bundle"
          ? (typeof bundleSpec === "string" ? bundleSpec : JSON.stringify(bundleSpec))
          : (kindNorm === "deal" && dealSpec ? JSON.stringify(dealSpec) : null),
        exemptFromDeals: Boolean(exemptFromDeals),
        items:
          (kindNorm === "flat" || (kindNorm === "pick" && pickMeta?.selectionMode === "items"))
            ? {
                create: aggregateSpecialItems(items).map((i) => ({
                  itemId: Number(i.itemId),
                  sizeLabel: normalizeSpecialSize(i.sizeLabel),
                  quantity: Math.max(1, Number(i.quantity) || 1),
                  extras: i.extras ? JSON.stringify(i.extras) : null,
                  paid: i.paid !== undefined ? Boolean(i.paid) : true,
                })),
              }
            : undefined,
      },
    });

    const full = await prisma.special.findUnique({ where: { id: row.id }, include: specialIncludes });
    let fbResult = null;
    if (req.body?.postToFacebook) fbResult = await postSpecialToFacebook(full);
    res.status(201).json({ ...(await serializeSpecial(full)), fbResult });
  })
);

app.put(
  "/api/specials/:id",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const { name, description, price, kind, categoryId, sizeLabel, count, imageUrl, showOnHome, isActive, sortOrder, items, weekdays, startDate, endDate, homeDisplay, payMode, bundleSpec, exemptFromDeals, selectionMode, buyCount, payCount, collectionOnly, homeHeadline, homeSubtext, homeBadge, homePriceText } = req.body || {};
    const existing = await prisma.special.findUnique({ where: { id } });
    if (!existing) return res.status(404).json({ error: "special not found" });

    const kindNorm = kind !== undefined ? normalizeSpecialKind(kind) : existing.kind;

    let pick = null;
    let pickMeta = null;
    let dealSpec = null;
    if (kindNorm === "bogo" || kindNorm === "deal") {
      try {
        pick = await validatePickKind(
          kindNorm,
          categoryId !== undefined ? categoryId : existing.categoryId,
          sizeLabel !== undefined ? sizeLabel : existing.sizeLabel,
          count !== undefined ? count : existing.count,
          price !== undefined ? price : existing.price
        );
        if (kindNorm === "deal") {
          const rawSpec = bundleSpec !== undefined ? bundleSpec : existing.bundleSpec;
          dealSpec = await validateDealSpec(rawSpec, count !== undefined ? count : existing.count);
        }
      } catch (e) {
        return res.status(e.status || 400).json({ error: e.message });
      }
    } else if (kindNorm === "pick") {
      const sm = selectionMode !== undefined ? String(selectionMode || "items").toLowerCase() : (existing.selectionMode || "items");
      const bc = count !== undefined ? Number(count) : (existing.buyCount || 3);
      const pc = (req.body.payCount !== undefined) ? Number(req.body.payCount) : (existing.payCount || 2);
      if (sm !== "items" && sm !== "category") return res.status(400).json({ error: "selectionMode must be items or category" });
      if (!Number.isInteger(bc) || bc < 2) return res.status(400).json({ error: "buyCount must be 2 or more" });
      if (!Number.isInteger(pc) || pc < 1 || pc >= bc) return res.status(400).json({ error: "payCount must be between 1 and buyCount-1" });
      if (sm === "category") {
        try {
          // Dynamic category pick: category/size/count, no flat price needed.
          pick = await validatePickKind(
            "pick",
            categoryId !== undefined ? categoryId : existing.categoryId,
            sizeLabel !== undefined ? sizeLabel : existing.sizeLabel,
            bc,
            price !== undefined ? price : existing.price
          );
        } catch (e) {
          return res.status(e.status || 400).json({ error: e.message });
        }
      } else if (Array.isArray(items)) {
        if (items.length === 0) return res.status(400).json({ error: "at least one item is required" });
        try { await validateSpecialItems(items); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
      }
      pickMeta = { selectionMode: sm, buyCount: bc, payCount: pc };
    } else if (kindNorm === "bundle") {
      const bs = bundleSpec !== undefined ? bundleSpec : existing.bundleSpec;
      let spec = null;
      try { spec = typeof bs === "string" ? JSON.parse(bs) : bs; } catch (e) { spec = null; }
      if (!Array.isArray(spec) || !spec.length) return res.status(400).json({ error: "bundleSpec must be a non-empty array of groups" });
      for (const g of spec) {
        if (!g || !Array.isArray(g.categories) || !g.categories.length) return res.status(400).json({ error: "each bundle group needs at least one category" });
        const cnt = Number(g.count);
        if (!Number.isInteger(cnt) || cnt < 1) return res.status(400).json({ error: "each bundle group count must be 1 or more" });
        // An empty size means "any size": category rows built in the admin
        // form can cover a whole category rather than one pinned size.
        if (g.sizeLabel === undefined || g.sizeLabel === null) g.sizeLabel = "";
      }
      const bs2 = bundleSpec !== undefined ? bundleSpec : existing.bundleSpec;
      let spec2 = null;
      try { spec2 = typeof bs2 === "string" ? JSON.parse(bs2) : bs2; } catch (e) { spec2 = null; }
      const hasPaid2 = Array.isArray(spec2) && spec2.some((g) => typeof g.paid === "boolean");
      const p = price !== undefined ? Number(price) : existing.price;
      const payModeNorm2 = String((price !== undefined ? req.body?.payMode : (req.body?.payMode ?? existing.payMode)) ?? "expensive").toLowerCase();
      if (payModeNorm2 === "fixed" && (!Number.isInteger(p) || p <= 0)) return res.status(400).json({ error: "a fixed-price bundle needs a price above R0" });
      if (!hasPaid2 && (!Number.isInteger(p) || p <= 0)) return res.status(400).json({ error: "a bundle needs a price above R0" });
    } else if (Array.isArray(items)) {
      if (items.length === 0) return res.status(400).json({ error: "at least one item is required" });
      try {
        await validateSpecialItems(items);
      } catch (e) {
        return res.status(e.status || 400).json({ error: e.message });
      }
    }

    const row = await prisma.$transaction(async (tx) => {
      const special = await tx.special.update({
        where: { id },
        data: {
          ...(name !== undefined ? { name: String(name).trim() } : {}),
          ...(description !== undefined ? { description } : {}),
          ...(price !== undefined ? { price: kindNorm === "bogo" ? 0 : Number(price) } : {}),
          ...(kind !== undefined ? { kind: kindNorm } : {}),
          ...(pick ? { categoryId: pick.categoryId, sizeLabel: pick.sizeLabel, count: pick.count } : {}),
          ...(pickMeta ? { count: pickMeta.buyCount, buyCount: pickMeta.buyCount, payCount: pickMeta.payCount, selectionMode: pickMeta.selectionMode } : {}),
          ...(imageUrl !== undefined ? { imageUrl: imageUrl?.trim() || null } : {}),
          ...(showOnHome !== undefined ? { showOnHome: Boolean(showOnHome) } : {}),
          ...(isActive !== undefined ? { isActive } : {}),
          ...(sortOrder !== undefined ? { sortOrder: Number(sortOrder) } : {}),
          ...(weekdays !== undefined ? { weekdays: weekdays ? String(weekdays).trim() || null : null } : {}),
          ...(startDate !== undefined ? { startDate: startDate ? new Date(startDate) : null } : {}),
          ...(endDate !== undefined ? { endDate: endDate ? new Date(endDate) : null } : {}),
          ...(homeDisplay !== undefined ? { homeDisplay: homeDisplay === "banner" ? "banner" : "tile" } : {}),
          ...(homeHeadline !== undefined ? { homeHeadline: normalizeSpecialText(homeHeadline, "homeHeadline") } : {}),
          ...(homeSubtext !== undefined ? { homeSubtext: normalizeSpecialText(homeSubtext, "homeSubtext") } : {}),
          ...(homeBadge !== undefined ? { homeBadge: normalizeSpecialText(homeBadge, "homeBadge") } : {}),
          ...(homePriceText !== undefined ? { homePriceText: normalizeSpecialText(homePriceText, "homePriceText") } : {}),
          ...(collectionOnly !== undefined ? { collectionOnly: Boolean(collectionOnly) } : {}),
          ...(payMode !== undefined ? { payMode: payMode === "fixed" ? "fixed" : "expensive" } : {}),
          ...(bundleSpec !== undefined ? {
            bundleSpec: kindNorm === "bundle"
              ? (typeof bundleSpec === "string" ? bundleSpec : JSON.stringify(bundleSpec))
              : (kindNorm === "deal" && dealSpec ? JSON.stringify(dealSpec) : null),
          } : {}),
          ...(exemptFromDeals !== undefined ? { exemptFromDeals: Boolean(exemptFromDeals) } : {}),
          ...(kindNorm === "bundle" && bundleSpec !== undefined ? { count: (typeof bundleSpec === "string" ? JSON.parse(bundleSpec) : bundleSpec).reduce((a,g)=>a+Number(g.count||0),0) } : {}),
        },
      });
      const isPickItems = kindNorm === "pick" && (pickMeta?.selectionMode === "items" || (pickMeta == null && existing.selectionMode === "items"));
      if (kindNorm === "bundle" || (PICK_KINDS.has(kindNorm) && !(kindNorm === "pick" && isPickItems))) {
        // Bundle and category BOGO/pick carry no fixed bundle rows.
        await tx.specialItem.deleteMany({ where: { specialId: id } });
      } else if (Array.isArray(items) || (kindNorm === "pick" && isPickItems)) {
        await tx.specialItem.deleteMany({ where: { specialId: id } });
        const rowsToCreate = Array.isArray(items) ? aggregateSpecialItems(items) : existing.items?.map((i) => ({ itemId: i.itemId, quantity: i.quantity, sizeLabel: i.sizeLabel, extras: i.extras ? JSON.parse(i.extras) : null })) || [];
        if (rowsToCreate.length) {
          await tx.specialItem.createMany({
            data: rowsToCreate.map((i) => ({
              specialId: id,
              itemId: Number(i.itemId),
              sizeLabel: normalizeSpecialSize(i.sizeLabel),
              quantity: Math.max(1, Number(i.quantity) || 1),
              extras: i.extras ? JSON.stringify(i.extras) : null,
              paid: i.paid !== undefined ? Boolean(i.paid) : true,
            })),
          });
        }
      }
      return special;
    });

    const full = await prisma.special.findUnique({ where: { id: row.id }, include: specialIncludes });
    let fbResult = null;
    if (req.body?.postToFacebook) fbResult = await postSpecialToFacebook(full);
    res.json({ ...(await serializeSpecial(full)), fbResult });
  })
);

app.delete(
  "/api/specials/:id",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    await prisma.special.delete({ where: { id: Number(req.params.id) } });
    res.json({ ok: true });
  })
);

// Printer access: admin session OR a shared kitchen key (X-Print-Key header).
function printerAccess(req) {
  const key = req.headers["x-print-key"] || req.query?.key;
  if (key && process.env.PRINT_KEY && key === process.env.PRINT_KEY) return true;
  const s = getSession(req);
  return !!s && s.role === "admin";
}

// -------------------------------------------------------------- Shop config
app.get(
  "/api/shop/social",
  requireAuth,
  requireRole("admin"),
  asyncHandler(async (_req, res) => {
    const row = await prisma.shopConfig.findUnique({ where: { id: 1 } });
    res.json(row || { id: 1, fbPageId: null, fbToken: null, igUserId: null });
  })
);

app.put(
  "/api/shop/social",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const { fbPageId, fbToken, igUserId } = req.body || {};
    const row = await prisma.shopConfig.upsert({
      where: { id: 1 },
      update: {
        fbPageId: fbPageId ? String(fbPageId).trim() : null,
        fbToken: fbToken ? String(fbToken).trim() : null,
        igUserId: igUserId ? String(igUserId).trim() : null,
      },
      create: {
        id: 1,
        fbPageId: fbPageId ? String(fbPageId).trim() : null,
        fbToken: fbToken ? String(fbToken).trim() : null,
        igUserId: igUserId ? String(igUserId).trim() : null,
      },
    });
    res.json(row);
  })
);

// -------------------------------------------------------------- Printers
const printerHeartbeat = { at: null, printers: [], queue: null };

app.get(
  "/api/kitchen/printers",
  asyncHandler(async (req, res) => {
    if (!printerAccess(req)) return res.status(401).json({ error: "unauthorized" });
    const rows = await prisma.printer.findMany({ orderBy: [{ sortOrder: "asc" }, { id: "asc" }] });
    const statusById = new Map((printerHeartbeat.printers || []).map((p) => [p.id, p]));
    res.json({
      printers: rows.map((r) => ({ ...r, status: statusById.get(r.id) || null })),
      heartbeat: printerHeartbeat,
    });
  })
);

app.put(
  "/api/kitchen/printers",
  asyncHandler(async (req, res) => {
    if (!printerAccess(req)) return res.status(401).json({ error: "unauthorized" });
    const list = Array.isArray(req.body?.printers) ? req.body.printers : [];
    // Replace-all strategy.
    await prisma.printer.deleteMany({});
    for (const p of list) {
      await prisma.printer.create({
        data: {
          name: String(p.name || "Printer").trim(),
          type: p.type === "file" ? "file" : "network",
          host: String(p.host || "").trim(),
          port: Number(p.port) || 9100,
          copies: Math.max(1, Number(p.copies) || 1),
          enabled: p.enabled !== false,
          sortOrder: Number(p.sortOrder) || 0,
        },
      });
    }
    const rows = await prisma.printer.findMany({ orderBy: [{ sortOrder: "asc" }, { id: "asc" }] });
    res.json({ printers: rows });
  })
);

app.post(
  "/api/kitchen/heartbeat",
  asyncHandler(async (req, res) => {
    if (!printerAccess(req)) return res.status(401).json({ error: "unauthorized" });
    printerHeartbeat.at = new Date().toISOString();
    printerHeartbeat.printers = Array.isArray(req.body?.printers) ? req.body.printers : printerHeartbeat.printers;
    printerHeartbeat.queue = req.body?.queue || printerHeartbeat.queue;
    res.json({ ok: true });
  })
);

app.post(
  "/api/kitchen/test-printer",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const id = Number(req.body?.id);
    // Signal via heartbeat echo is not enough; store a pending test flag in
    // a setting so the daemon can pick it up on its next poll.
    await prisma.setting.upsert({
      where: { key: "kitchen.testPrinter" },
      update: { value: String(id) },
      create: { key: "kitchen.testPrinter", value: String(id) },
    });
    res.json({ ok: true, id });
  })
);

app.get(
  "/api/kitchen/print-key",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const s = await prisma.setting.findUnique({ where: { key: "kitchen.printKey" } });
    res.json({ key: s?.value || process.env.PRINT_KEY || "" });
  })
);

app.put(
  "/api/kitchen/print-key",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const key = String(req.body?.key || "").trim();
    await prisma.setting.upsert({
      where: { key: "kitchen.printKey" },
      update: { value: key },
      create: { key: "kitchen.printKey", value: key },
    });
    res.json({ ok: true, key });
  })
);

app.post(
  "/api/shop/test-facebook",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const cfg = await prisma.shopConfig.findUnique({ where: { id: 1 } });
    const pageId = req.body?.pageId || cfg?.fbPageId;
    const token = req.body?.token || cfg?.fbToken;
    if (!pageId || !token) return res.status(400).json({ error: "Page ID and access token required" });
    try {
      const r = await fetch(`https://graph.facebook.com/v19.0/${encodeURIComponent(pageId)}?fields=name,id&access_token=${encodeURIComponent(token)}`);
      const data = await r.json();
      if (!r.ok || data.error) return res.status(400).json({ error: data?.error?.message || "Connection failed" });
      res.json({ ok: true, name: data.name, id: data.id });
    } catch (e) {
      res.status(500).json({ error: e.message || "Connection failed" });
    }
  })
);

// -------------------------------------------------------------- Customers
app.get(
  "/api/customers",
  requireAuth,
  requireRole("admin"),
  asyncHandler(async (_req, res) => {
    const rows = await prisma.customer.findMany({
      orderBy: { createdAt: "desc" },
      include: { _count: { select: { orders: true } } },
    });
    res.json(rows.map(publicCustomer));
  })
);

app.post(
  "/api/customers",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const { firstName, lastName, email = null, cellphone = null, username, password, lat = null, lng = null, addressLabel = null } = req.body || {};
    if (!firstName?.trim() || !lastName?.trim()) return res.status(400).json({ error: "firstName and lastName are required" });
    if (!username?.trim()) return res.status(400).json({ error: "username is required" });
    if (!password) return res.status(400).json({ error: "password is required" });
    if (!validContact(email, cellphone)) return res.status(400).json({ error: "email or cellphone is required" });

    const passwordHash = await bcrypt.hash(password, 10);
    try {
      const row = await prisma.customer.create({
        data: {
          firstName: firstName.trim(),
          lastName: lastName.trim(),
          email: email?.trim() || null,
          cellphone: cellphone?.trim() ? canonicalPhone(cellphone) : null,
          username: username.trim(),
          passwordHash,
          lat: lat != null ? Number(lat) : null,
          lng: lng != null ? Number(lng) : null,
          addressLabel,
        },
      });
      res.status(201).json(publicCustomer(row));
    } catch (e) {
      if (isUniqueViolation(e)) return res.status(400).json({ error: "username, email, or cellphone already exists" });
      throw e;
    }
  })
);

app.get(
  "/api/customers/:id",
  requireAuth,
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const row = await prisma.customer.findUnique({
      where: { id: Number(req.params.id) },
      include: {
        orders: {
          orderBy: { createdAt: "desc" },
          include: { items: true },
        },
      },
    });
    if (!row) return res.status(404).json({ error: "customer not found" });
    res.json(publicCustomer(row));
  })
);

app.put(
  "/api/customers/:id",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const { firstName, lastName, email, cellphone, username, password, lat, lng, addressLabel } = req.body || {};
    const existing = await prisma.customer.findUnique({ where: { id } });
    if (!existing) return res.status(404).json({ error: "customer not found" });

    const finalEmail = email !== undefined ? (String(email).trim() || null) : existing.email;
    const finalCell = cellphone !== undefined ? (String(cellphone).trim() ? canonicalPhone(cellphone) : null) : existing.cellphone;
    if (!validContact(finalEmail, finalCell)) return res.status(400).json({ error: "email or cellphone is required" });

    const data = {
      ...(firstName !== undefined ? { firstName: String(firstName).trim() } : {}),
      ...(lastName !== undefined ? { lastName: String(lastName).trim() } : {}),
      ...(email !== undefined ? { email: finalEmail } : {}),
      ...(cellphone !== undefined ? { cellphone: finalCell } : {}),
      ...(username !== undefined ? { username: String(username).trim() } : {}),
      ...(password ? { passwordHash: await bcrypt.hash(password, 10) } : {}),
      ...(lat !== undefined ? { lat: lat != null ? Number(lat) : null } : {}),
      ...(lng !== undefined ? { lng: lng != null ? Number(lng) : null } : {}),
      ...(addressLabel !== undefined ? { addressLabel } : {}),
    };
    try {
      const row = await prisma.customer.update({ where: { id }, data });
      res.json(publicCustomer(row));
    } catch (e) {
      if (isUniqueViolation(e)) return res.status(400).json({ error: "username, email, or cellphone already exists" });
      throw e;
    }
  })
);

app.delete(
  "/api/customers/:id",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    await prisma.customer.delete({ where: { id } });
    revokeCustomerSessions(id);
    res.json({ ok: true });
  })
);

// ------------------------------------------------------------ Delivery config
// Public config for the storefront: radius boundaries + fee in live settings.
app.get(
  "/api/delivery/config",
  asyncHandler(async (_req, res) => {
    const cfg = await getDeliveryConfig();
    res.json({
      enabled: Boolean(cfg.enabled && cfg.shop.lat != null && cfg.shop.lng != null),
      shop: { lat: cfg.shop.lat, lng: cfg.shop.lng },
      freeRadiusKm: cfg.freeRadiusKm,
      maxRadiusKm: cfg.maxRadiusKm,
      feeAmount: cfg.feeAmount,
      beyondFeeAmount: cfg.beyondFeeAmount,
      minOrderAmount: cfg.minOrderAmount,
    });
  })
);

// Zone bands derived from the same settings the order pricing uses.
app.get("/api/delivery/zones", asyncHandler(async (_req, res) => {
  res.json(await getZones());
}));

// Named streets inside the delivery bands (refreshed from OpenStreetMap).
app.get("/api/delivery/streets", asyncHandler(async (req, res) => {
  const zone = String(req.query?.zone || "").trim();
  const rows = await prisma.deliveryStreet.findMany({
    where: zone ? { zoneId: zone } : {},
    orderBy: [{ zoneId: "asc" }, { name: "asc" }],
  });
  res.json(rows.map((r) => ({
    name: r.name, lat: r.lat, lng: r.lng, zoneId: r.zoneId, wayCount: r.wayCount,
  })));
}));

app.get("/api/delivery/streets/status", requireRole("admin"), asyncHandler(async (_req, res) => {
  res.json(await getStreetStatus());
}));

app.post("/api/delivery/streets/refresh", requireRole("admin"), asyncHandler(async (_req, res) => {
  try {
    res.json(await refreshDeliveryStreets());
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
}));

// Same pricing logic as a real order, in the shape the delivery wizard expects.
app.post("/api/delivery/check", asyncHandler(async (req, res) => {
  const { lat, lng, address } = req.body || {};
  const result = await classifyDelivery({ deliveryAddress: address, lat, lng });
  const cfg = await getZones();
  const hasCoords = Number.isFinite(nOr(lat, NaN)) && Number.isFinite(nOr(lng, NaN));
  const zone = hasCoords && result.distanceKm != null
    ? cfg.zones.find((z) => result.distanceKm >= z.minKm && (z.maxKm == null || result.distanceKm < z.maxKm)) || null
    : null;
  const message = result.inArea === false
    ? "Sorry, we don't deliver to this address."
    : result.status === "free" ? "Free delivery"
    : (result.status === "fee" || result.status === "beyond") ? `Delivery fee R${result.fee}`
    : "Address to confirm";
  res.json({
    inArea: result.inArea !== false,
    distanceKm: result.distanceKm,
    fee: result.fee,
    currency: "ZAR",
    zoneId: result.status === "outside" ? "none" : (zone?.id || null),
    label: result.status === "outside" ? "No delivery" : (zone?.label || "Address to confirm"),
    message,
    status: result.status,
  });
}));

// Public shop-hours status for the storefront/home page. Callers can also pass
// ?at=ISO to preview a given moment (used by the admin form).
app.get(
  "/api/shop/status",
  asyncHandler(async (req, res) => {
    const at = req.query?.at ? new Date(String(req.query.at)) : new Date();
    const now = Number.isNaN(at.getTime()) ? new Date() : at;
    res.json(await getShopStatus(now));
  })
);

app.get("/api/settings", requireRole("admin"), asyncHandler(async (_req, res) => {
  const rows = await prisma.setting.findMany();
  res.json({ settings: Object.fromEntries(rows.map((r) => [r.key, r.value])) });
}));

app.put("/api/settings", requireRole("admin"), asyncHandler(async (req, res) => {
  const norm = normalizeSettingsPayload(req.body);
  await prisma.$transaction(
    Object.entries(norm).map(([key, value]) =>
      prisma.setting.upsert({ where: { key }, update: { value }, create: { key, value } })
    )
  );
  checkShopStatusAndNotify().catch(() => {});
  const cfg = await getDeliveryConfig();
  res.json({ ok: true, settings: Object.fromEntries(
    (await prisma.setting.findMany()).map((r) => [r.key, r.value])
  ), delivery: {
    enabled: Boolean(cfg.enabled && cfg.shop.lat != null && cfg.shop.lng != null),
    freeRadiusKm: cfg.freeRadiusKm,
    maxRadiusKm: cfg.maxRadiusKm,
    feeAmount: cfg.feeAmount,
    beyondFeeAmount: cfg.beyondFeeAmount,
    minOrderAmount: cfg.minOrderAmount,
  }, shop: await getShopStatus() });
}));

// Send a claim-invite email to an arbitrary address (admin "test" button).
// Renders with the current invite subject/body settings and the public portal URL.
app.post("/api/mail/test-invite", requireRole("admin"), asyncHandler(async (req, res) => {
  if (!mailEnabled()) return res.status(503).json({ ok: false, error: "SMTP is not configured on this server" });
  const { to = null } = req.body || {};
  if (!to || !String(to).includes("@")) return res.status(400).json({ ok: false, error: "a valid email address is required" });
  if (req.body?.settings) {
    await prisma.$transaction(
      Object.entries(normalizeSettingsPayload({ settings: req.body.settings })).map(([key, value]) =>
        prisma.setting.upsert({ where: { key }, update: { value }, create: { key, value } })
      )
    );
  }
  const subject = await getSetting("mail.inviteSubject", "Your Beluchis account is ready");
  const body = await getSetting("mail.inviteBody", "Hi {firstName},\n\nYour Beluchis account is ready. Set your password to start ordering:\n{url}\n\n— The Beluchis team");
  // Invites must land on the customer claim form, not the staff PIN login.
  const url = `${PUBLIC_ORIGIN}/portal?claim=1`;
  const res2 = await sendMail({
    to,
    subject: fill(subject, { firstName: "there", url }),
    text: fill(body, { firstName: "there", url }),
  });
  res.status(res2.ok ? 200 : 502).json(res2);
}));

// ------------------------------------------------------------ Specials mailer
// The owner picks customers (with checkboxes) and specials, then sends a
// personalised "specials" email to each. Recipients are customers who have an
// email address on file; the total count lets the UI say how many are missing one.
app.get(
  "/api/mailer/recipients",
  requireRole("admin"),
  asyncHandler(async (_req, res) => {
    const [total, rows] = await Promise.all([
      prisma.customer.count(),
      prisma.customer.findMany({
        where: { email: { not: null } },
        orderBy: [{ firstName: "asc" }, { lastName: "asc" }],
        select: {
          id: true, firstName: true, lastName: true, email: true, cellphone: true,
          createdAt: true,
          _count: { select: { orders: true } },
        },
      }),
    ]);
    res.json({ total, emailable: rows.length, recipients: rows });
  })
);

const MAX_MAILER_SUBJECT = 120;
const MAX_MAILER_MESSAGE = 4000;

app.post(
  "/api/mailer/send",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const { customerIds = [], specialIds = [], subject = null, message = null, test = false, testEmail = null } = req.body || {};

    const ids = (Array.isArray(specialIds) ? specialIds : [])
      .map((x) => Number(x))
      .filter((n) => Number.isInteger(n) && n > 0);
    if (!ids.length) return res.status(400).json({ ok: false, error: "Pick at least one special to email about." });

    const subj = String(subject || "").trim();
    const msg = String(message || "").trim();
    if (subj.length > MAX_MAILER_SUBJECT)
      return res.status(400).json({ ok: false, error: `Subject is too long (max ${MAX_MAILER_SUBJECT} characters).` });
    if (msg.length > MAX_MAILER_MESSAGE)
      return res.status(400).json({ ok: false, error: `Message is too long (max ${MAX_MAILER_MESSAGE} characters).` });

    const specials = await prisma.special.findMany({
      where: { id: { in: ids } },
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
      include: specialIncludes,
    });

    const orderUrl = `${PUBLIC_ORIGIN}/order`;

    // Test send: one email to an address of the owner's choosing, no customers.
    if (test) {
      if (!mailEnabled()) return res.status(503).json({ ok: false, error: "SMTP is not configured on this server" });
      const to = String(testEmail || "").trim();
      if (!to || !to.includes("@"))
        return res.status(400).json({ ok: false, error: "A valid test email address is required." });
      const built = buildSpecialsEmail({ firstName: "there", specials, subject: subj, message: msg, orderUrl });
      const out = await sendMail({ to, subject: built.subject, text: built.text, html: built.html });
      if (!out.ok) return res.status(502).json({ ok: false, error: out.error || "Failed to send the test email" });
      return res.json({ ok: true, test: true, to });
    }

    const custIds = (Array.isArray(customerIds) ? customerIds : [])
      .map((x) => Number(x))
      .filter((n) => Number.isInteger(n) && n > 0);
    if (!custIds.length) return res.status(400).json({ ok: false, error: "Pick at least one customer to email." });

    const customers = await prisma.customer.findMany({
      where: { id: { in: custIds }, email: { not: null } },
      select: { id: true, firstName: true, lastName: true, email: true },
    });
    if (!customers.length)
      return res.status(400).json({ ok: false, error: "None of the selected customers have an email address." });

    if (!mailEnabled()) return res.status(503).json({ ok: false, error: "SMTP is not configured on this server" });

    let sent = 0;
    let failed = 0;
    const failures = [];
    for (const customer of customers) {
      const built = buildSpecialsEmail({
        firstName: customer.firstName,
        specials,
        subject: subj,
        message: msg,
        orderUrl,
      });
      const out = await sendMail({ to: customer.email, subject: built.subject, text: built.text, html: built.html });
      if (out.ok) sent += 1;
      else {
        failed += 1;
        failures.push({ email: customer.email, error: out.error });
        console.error(`[mailer] failed ${customer.email}: ${out.error}`);
      }
    }
    res.json({ ok: true, sent, failed, failures });
  })
);

// ------------------------------------------------------------------- Orders
const orderIncludes = {
  customer: true,
  items: true,
  events: { orderBy: { createdAt: "asc" } },
};

// SQLite uses deferred transactions, so two payment callbacks for the same
// order (PayGate notify + the browser return) can both read and then deadlock
// trying to upgrade to a write lock. Serialize the write transactions in this
// process; the callback paths are low-volume and idempotent.
let paymentWriteChain = Promise.resolve();
const serializePaymentWrite = (fn) => {
  const run = paymentWriteChain.then(fn, fn);
  paymentWriteChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
};

// ------------------------------------------------------- PayGate (PayWeb3)
// Step 1: open a PayWeb3 transaction. The order is only persisted after this
// succeeds, so a gateway failure cannot leave an orphan order. The initiate
// response is signed with the same checksum used for the browser redirect.
const paygateInitiate = async ({ reference, amountCents, email = "", returnUrl, notifyUrl }) => {
  if (!PAYGATE_ENABLED) {
    const err = new Error("Online payment is not configured on this server (PAYGATE_ID/PAYGATE_KEY missing)");
    err.status = 503;
    throw err;
  }
  const fields = paygateInitiateFields({
    paygateId: PAYGATE_ID,
    key: PAYGATE_KEY,
    reference,
    amountCents,
    email,
    returnUrl,
    notifyUrl,
  });
  const res = await fetch(`${PAYGATE_ENDPOINT}/payweb3/initiate.trans`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });
  const text = await res.text();
  const params = new URLSearchParams(text);
  const error = params.get("ERROR") || params.get("RESULT_DESC");
  const payRequestId = params.get("PAY_REQUEST_ID");
  if (!res.ok || error || !payRequestId) {
    const err = new Error(`PayGate declined the request: ${error || `HTTP ${res.status}`}`);
    err.status = 502;
    throw err;
  }
  if (
    String(params.get("PAYGATE_ID") || "") !== String(PAYGATE_ID) ||
    String(params.get("REFERENCE") || "") !== String(reference)
  ) {
    const err = new Error("PayGate returned an unexpected merchant or reference");
    err.status = 502;
    throw err;
  }
  const redirectChecksum = paygateRedirectChecksum({
    paygateId: PAYGATE_ID,
    key: PAYGATE_KEY,
    payRequestId,
    reference,
  });
  if (String(params.get("CHECKSUM") || "").toLowerCase() !== redirectChecksum) {
    const err = new Error("PayGate initiate response checksum mismatch");
    err.status = 502;
    throw err;
  }
  return { payRequestId, redirectChecksum };
};

const paygateParamsFromRequest = (req) => {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(req.query || {})) params.set(k, String(v));
  for (const [k, v] of Object.entries(req.body || {})) params.set(k, String(v));
  return params;
};

// Apply a verified PayWeb3 result. Notify is authoritative; a browser return
// is accepted too, but never downgrades an order that is already paid.
const applyPaygateResult = async ({ params, rawBody = null, source }) => {
  const ref = params.get("REFERENCE") || "";
  const payRequestId = params.get("PAY_REQUEST_ID") || "";
  if (!ref && !payRequestId) return { ok: false, reason: "missing reference" };

  const returnedId = params.get("PAYGATE_ID");
  if (source === "notify" && String(returnedId || "") !== String(PAYGATE_ID))
    return { ok: false, reason: "merchant mismatch" };
  if (source === "return" && returnedId != null && String(returnedId) !== String(PAYGATE_ID))
    return { ok: false, reason: "merchant mismatch" };

  const order = await prisma.order.findFirst({
    where: payRequestId ? { payRequestId } : { payRef: ref },
    include: { customer: true },
  });
  if (!order) return { ok: false, reason: "unknown order" };
  if (ref && order.payRef && ref !== order.payRef) return { ok: false, reason: "reference mismatch" };
  if (order.payRequestId && payRequestId && order.payRequestId !== payRequestId)
    return { ok: false, reason: "pay request mismatch" };

  const expected =
    source === "notify"
      ? paygateNotifyChecksum(rawBody || params.toString(), PAYGATE_KEY)
      : paygateReturnChecksum({
          paygateId: PAYGATE_ID,
          key: PAYGATE_KEY,
          payRequestId: payRequestId || order.payRequestId,
          transactionStatus: params.get("TRANSACTION_STATUS") || "",
          reference: ref || order.payRef,
        });
  if (String(params.get("CHECKSUM") || "").toLowerCase() !== expected)
    return { ok: false, reason: "checksum mismatch" };

  // The notify amount is authoritative and must match what we charged.
  if (source === "notify") {
    const amount = Number(params.get("AMOUNT"));
    const expectedAmount = Math.round(Number(order.grandTotal ?? order.total) * 100);
    if (!Number.isFinite(amount) || amount !== expectedAmount) {
      return {
        ok: false,
        reason: `amount mismatch (got ${params.get("AMOUNT")}, expected ${expectedAmount})`,
      };
    }
  }

  const outcome = paygateOutcome(params.get("TRANSACTION_STATUS"));
  const result = await serializePaymentWrite(() => prisma.$transaction(async (tx) => {
    const fresh = await tx.order.findUnique({ where: { id: order.id } });
    if (!fresh) return null;

    const alreadyPaid = fresh.paymentStatus === "paid";
    const paymentStatus = alreadyPaid ? "paid" : outcome;
    let nextStatus = fresh.status;
    let queued = false;
    let latePayment = false;
    let cancelled = false;

    if (!alreadyPaid && outcome === "paid") {
      if (fresh.status === "awaiting_payment") {
        nextStatus = "placed";
        queued = true;
      } else if (fresh.status === "cancelled") {
        // A payment can arrive after the 30-minute expiry. Never drop money:
        // re-queue it and leave a staff-visible note.
        nextStatus = "placed";
        queued = true;
        latePayment = true;
      }
    } else if (!alreadyPaid && outcome === "failed" && fresh.status === "awaiting_payment") {
      nextStatus = "cancelled";
      cancelled = true;
    }

    const updated = await tx.order.update({
      where: { id: fresh.id },
      data: {
        paymentStatus,
        status: nextStatus,
        payRequestId: payRequestId || fresh.payRequestId,
        txnId: params.get("TRANSACTION_ID") || fresh.txnId,
        resultCode: params.get("RESULT_CODE") || fresh.resultCode,
        resultDesc: params.get("RESULT_DESC") || fresh.resultDesc,
      },
      include: orderIncludes,
    });

    if (queued) {
      await tx.orderStatusEvent.create({
        data: {
          orderId: fresh.id,
          status: "placed",
          note: latePayment
            ? "Payment confirmed after order was cancelled - review before preparing"
            : "Payment confirmed",
        },
      });
    } else if (cancelled) {
      await tx.orderStatusEvent.create({
        data: { orderId: fresh.id, status: "cancelled", note: "Payment failed" },
      });
    }

    return { alreadyPaid, justPaid: !alreadyPaid && outcome === "paid", queued, latePayment, updated };
  }));

  if (!result) return { ok: false, reason: "unknown order" };
  const { justPaid, updated } = result;

  // The order-received email is held until an online payment is confirmed.
  // Notify and return can both arrive; the transaction above makes this once.
  if (justPaid && updated.customer?.email && mailEnabled()) {
    const { subject, text, html } = buildOrderConfirmation(updated);
    sendMail({ to: updated.customer.email, subject, text, html }).catch(() => {});
  }

  return {
    ok: true,
    approved: updated.paymentStatus === "paid",
    pending: updated.paymentStatus === "pending",
    latePayment: result.latePayment,
    order: updated,
  };
};

// Customer-facing result page (browser lands here after the gateway redirects).
const renderPaymentResult = (res, { approved, pending = false, resultCode, resultDesc, orderId, amountCents, ref }) => {
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const heading = approved ? "Payment successful" : pending ? "Payment is being confirmed" : "Payment not completed";
  const color = approved ? "#1c7c3e" : pending ? "#a36a00" : "#b3351f";
  const badge = approved ? "\u2713" : pending ? "\u2026" : "\u2717";
  const desc = approved && resultDesc === "Auth Done" ? "Your payment was authorised." : esc(resultDesc || "");
  const refSuffix = ref ? ` &middot; ${esc(ref)}` : "";
  const amount = `R${(Number(amountCents || 0) / 100).toFixed(2)}`;
  const detail = approved
    ? `Order #${esc(orderId)} &middot; ${amount} paid${refSuffix}`
    : pending
      ? `Order #${esc(orderId)} &middot; ${amount} &middot; awaiting confirmation`
      : `Order #${esc(orderId)}`;
  res.type("html").send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${heading} - Beluchis</title>
<style>
  body{margin:0;font-family:system-ui,ui-sans-serif,-apple-system,'Segoe UI',Roboto,sans-serif;background:#faf8f5;color:#2a2520;display:grid;place-items:center;min-height:100vh}
  .card{background:#fff;border:1px solid #e8e0d5;border-radius:14px;box-shadow:0 8px 30px rgba(42,37,32,.08);max-width:420px;width:calc(100% - 40px);padding:32px;text-align:center}
  .badge{width:56px;height:56px;border-radius:50%;background:${color};color:#fff;font-size:28px;line-height:56px;font-weight:700;margin:0 auto 14px}
  h1{font-size:20px;margin:0 0 6px}
  p.sub{color:#6d6d6d;font-size:14px;margin:0 0 4px}
  .id{font-size:13px;color:#9a8f80;margin:14px 0}
  .btn{display:inline-block;margin-top:18px;background:#b3351f;color:#fff;border-radius:8px;padding:11px 22px;text-decoration:none;font-weight:600;font-size:14px}
  .btn.ghost{background:transparent;color:#2a2520;border:1px solid #e8e0d5;margin-left:8px}
</style></head><body><div class="card">
  <div class="badge">${badge}</div>
  <h1>${heading}</h1>
  <p class="sub">${desc}</p>
  <div class="id">${detail}</div>
  <a class="btn" href="/order">Back to menu</a>
  <a class="btn ghost" href="/portal">My orders</a>
</div></body></html>`);
};


app.get(
  "/api/orders",
  requireAuth,
  requireRole("admin", "orders", "kitchen", "cashier", "driver"),
  asyncHandler(async (req, res) => {
    // Unpaid online orders are deliberately kept out of the kitchen/cashier/
    // driver queue - including ones that failed and were cancelled. Admin/orders
    // can opt in to see them for support, but the standalone kitchen poller
    // calls this endpoint without the flag.
    const canSeePending = req.session?.role === "admin" || req.session?.role === "orders";
    const includePending = canSeePending && String(req.query.includePending || "") === "1";
    const showAll = String(req.query.all || "") === "1";
    // Date filter: ?date=YYYY-MM-DD or ?today=1 (CAT). Defaults to no filter
    // (so kitchen/StandAlone polling keeps working). Admin/cashier pass ?today=1.
    let dateFilter = {};
    if (!showAll) {
      let d = req.query.date;
      if (req.query.today === "1" || req.query.today === "true") {
        d = new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Johannesburg" });
      }
      if (d && /^\d{4}-\d{2}-\d{2}$/.test(String(d))) {
        const start = new Date(`${d}T00:00:00+02:00`);
        const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
        dateFilter = { createdAt: { gte: start, lt: end } };
      }
    }
    const whereBase = includePending ? {} : {
      OR: [
        { paymentMethod: { notIn: ["paygate", "payfast"] } },
        { paymentStatus: "paid" },
      ],
    };
    const where = (showAll || Object.keys(dateFilter).length === 0)
      ? whereBase
      : (Object.keys(whereBase).length ? { AND: [whereBase, dateFilter] } : dateFilter);
    const rows = await prisma.order.findMany({
      where,
      orderBy: { createdAt: "desc" },
      include: orderIncludes,
    });
    res.json(rows.map(publicOrder));
  })
);

app.get(
  "/api/orders/:id",
  requireAuth,
  requireRole("admin", "orders", "kitchen", "cashier", "driver"),
  asyncHandler(async (req, res) => {
    const row = await prisma.order.findUnique({
      where: { id: Number(req.params.id) },
      include: orderIncludes,
    });
    if (!row) return res.status(404).json({ error: "order not found" });
    res.json(publicOrder(row));
  })
);

app.get(
  "/api/customers/:id/orders",
  requireAuth,
  requireRole("admin", "orders", "kitchen", "cashier"),
  asyncHandler(async (req, res) => {
    const rows = await prisma.order.findMany({
      where: { customerId: Number(req.params.id) },
      orderBy: { createdAt: "desc" },
      include: orderIncludes,
    });
    res.json(rows.map(publicOrder));
  })
);

// Resolve the items a customer picked for a BOGO / fixed-price deal special.
// Every value is validated against the DB - client prices are ignored. Throws
// a 400 via badRequest() when a pick is not allowed.
const resolvePicks = async (special, picks) => {
  if (!Array.isArray(picks) || picks.length !== special.count)
    throw badRequest(`${special.name} needs exactly ${special.count} items`);

  const resolved = [];
  for (const pick of picks) {
    if (pick.itemId == null) throw badRequest(`each ${special.name} item needs an itemId`);
    const item = await prisma.item.findUnique({ where: { id: Number(pick.itemId) }, include: { sizes: true } });
    if (!item) throw badRequest(`item ${pick.itemId} not found`);
    if (!item.isActive) throw badRequest(`item ${item.id} is not active`);
    if (special.categoryId != null && item.categoryId !== special.categoryId)
      throw badRequest(`${item.name} is not part of ${special.name}`);

    let sizeLabel = pick.sizeLabel ?? null;
    let base = 0;
    if (item.sizes.length) {
      if (!sizeLabel) {
        if (item.sizes.length !== 1) throw badRequest(`sizeLabel is required for item ${item.id}`);
        sizeLabel = item.sizes[0].sizeLabel;
      }
      const size = item.sizes.find((s) => s.sizeLabel === sizeLabel);
      if (!size) throw badRequest(`size "${sizeLabel}" not found for item ${item.id}`);
      sizeLabel = size.sizeLabel;
      base = size.price;
    }
    if (special.sizeLabel && item.sizes.length && sizeLabel !== special.sizeLabel)
      throw badRequest(`${special.name} is only available in ${special.sizeLabel}`);

    const extras = parseOrderExtras(pick.extras);
    resolved.push({ item, sizeLabel, base, extras, extrasTotal: extras.reduce((sum, x) => sum + x.price, 0) });
  }
  return resolved;
};

const resolvePickSpecial = async (special, picks) => {
  const buyCount = special.buyCount || special.count || 3;
  if (!Array.isArray(picks) || picks.length !== buyCount)
    throw badRequest(`${special.name} needs exactly ${buyCount} items`);

  const eligibleIds = special.selectionMode === "items" ? new Set((special.items || []).map((i) => i.itemId)) : null;
  const resolved = [];
  for (const pick of picks) {
    if (pick.itemId == null) throw badRequest(`each ${special.name} item needs an itemId`);
    const item = await prisma.item.findUnique({ where: { id: Number(pick.itemId) }, include: { sizes: true } });
    if (!item) throw badRequest(`item ${pick.itemId} not found`);
    if (!item.isActive) throw badRequest(`item ${item.id} is not active`);
    if (eligibleIds) {
      if (!eligibleIds.has(item.id)) throw badRequest(`${item.name} is not part of ${special.name}`);
    } else if (special.categoryId != null && item.categoryId !== special.categoryId) {
      throw badRequest(`${item.name} is not part of ${special.name}`);
    }

    let sizeLabel = pick.sizeLabel ?? null;
    let base = 0;
    if (item.sizes.length) {
      if (!sizeLabel) {
        if (item.sizes.length !== 1) throw badRequest(`sizeLabel is required for item ${item.id}`);
        sizeLabel = item.sizes[0].sizeLabel;
      }
      const size = item.sizes.find((s) => s.sizeLabel === sizeLabel);
      if (!size) throw badRequest(`size "${sizeLabel}" not found for item ${item.id}`);
      sizeLabel = size.sizeLabel;
      base = size.price;
    }
    if (special.sizeLabel && item.sizes.length && sizeLabel !== special.sizeLabel)
      throw badRequest(`${special.name} is only available in ${special.sizeLabel}`);

    const extras = parseOrderExtras(pick.extras);
    resolved.push({ item, sizeLabel, base, extras, extrasTotal: extras.reduce((sum, x) => sum + x.price, 0) });
  }
  return resolved;
};

const resolveBundleSpecial = async (special, picks) => {
  let groups = [];
  try { groups = typeof special.bundleSpec === "string" ? JSON.parse(special.bundleSpec) : (special.bundleSpec || []); } catch (e) { groups = []; }
  if (!Array.isArray(groups) || !groups.length) throw badRequest(`${special.name} has no bundle groups`);

  const total = groups.reduce((acc, g) => acc + Number(g.count || 0), 0);
  if (!Array.isArray(picks) || picks.length !== total)
    throw badRequest(`${special.name} needs exactly ${total} items`);

  // Resolve each pick.
  const resolved = [];
  for (const pick of picks) {
    if (pick.itemId == null) throw badRequest(`each ${special.name} item needs an itemId`);
    const item = await prisma.item.findUnique({ where: { id: Number(pick.itemId) }, include: { sizes: true } });
    if (!item) throw badRequest(`item ${pick.itemId} not found`);
    if (!item.isActive) throw badRequest(`item ${item.id} is not active`);

    let sizeLabel = pick.sizeLabel ?? null;
    let base = 0;
    if (item.sizes.length) {
      if (!sizeLabel) {
        if (item.sizes.length !== 1) throw badRequest(`sizeLabel is required for item ${item.id}`);
        sizeLabel = item.sizes[0].sizeLabel;
      }
      const size = item.sizes.find((s) => s.sizeLabel === sizeLabel);
      if (!size) throw badRequest(`size "${sizeLabel}" not found for item ${item.id}`);
      sizeLabel = size.sizeLabel;
      base = size.price;
    }

    const extras = parseOrderExtras(pick.extras);
    resolved.push({ item, sizeLabel, base, extras, extrasTotal: extras.reduce((sum, x) => sum + x.price, 0) });
  }

  // Validate group counts.
  for (const g of groups) {
    const cats = new Set((g.categories || []).map(Number));
    const itemIds = Array.isArray(g.itemIds) ? new Set(g.itemIds.map(Number)) : null;
    const sizeLabel = g.sizeLabel;
    const cnt = Number(g.count || 0);
    const matching = resolved.filter((r) => (itemIds ? itemIds.has(r.item.id) : cats.has(r.item.categoryId)) && (!sizeLabel || r.sizeLabel === sizeLabel));
    if (matching.length !== cnt)
      throw badRequest(`${special.name}: expected ${cnt} ${sizeLabel} pizza(s) from the selected categories, got ${matching.length}`);
  }

  // Ensure every pick is claimed by exactly one group (no overlaps/double counting).
  const claimed = new Set();
  for (const g of groups) {
    const cats = new Set((g.categories || []).map(Number));
    const itemIds = Array.isArray(g.itemIds) ? new Set(g.itemIds.map(Number)) : null;
    const sizeLabel = g.sizeLabel;
    const cnt = Number(g.count || 0);
    let n = 0;
    resolved.forEach((r, i) => {
      if (claimed.has(i)) return;
      const ok = itemIds ? itemIds.has(r.item.id) : cats.has(r.item.categoryId);
      if (ok && (!sizeLabel || r.sizeLabel === sizeLabel) && n < cnt) {
        claimed.add(i);
        n++;
      }
    });
  }
  if (claimed.size !== resolved.length)
    throw badRequest(`${special.name}: some selected pizzas do not match the bundle groups`);

  const extrasTotal = resolved.reduce((sum, r) => sum + r.extrasTotal, 0);
  const extrasJson = JSON.stringify(resolved.map((r) => ({ itemId: r.item.id, sizeLabel: r.sizeLabel, extras: r.extras })));
  return { resolved, extrasTotal, extrasJson };
};

app.post(
  "/api/orders",
  asyncHandler(async (req, res) => {
    const {
      customerId = null,
      firstName = null,
      lastName = null,
      cellphone = null,
      email = null,
      items = [],
      deliveryLat = null,
      deliveryLng = null,
      deliveryAddress = null,
      deliveryAddressId = null,
      notes = null,
      status: statusInput = "placed",
      couponCode = null,
      paymentMethod = "cod_cash",
      quote = false,
    } = req.body || {};

    // Only a staff session may choose the starting order state or attach an
    // arbitrary customerId. Public storefront requests always start "placed"
    // and identify the customer by their portal session or guest contact
    // details (prevents a guest from writing into someone else's history).
    const staffSession = getSession(req);
    const status = staffSession ? statusInput : "placed";
    const trustedCustomerId = staffSession ? customerId : null;

    // Legacy field names from the original storefront (lat/lng) are accepted
    // alongside the canonical deliveryLat/deliveryLng.
    let lat = deliveryLat != null ? deliveryLat : req.body?.lat;
    let lng = deliveryLng != null ? deliveryLng : req.body?.lng;
    let resolvedDeliveryAddress = deliveryAddress;
    let resolvedAddressLabel = null;
    const isQuote = quote === true || quote === "true" || quote === 1 || quote === "1";
    // Optional customer tip (delivery only). The storefront sends `tip`;
    // older callers may send `tipAmount`. Rands, whole numbers.
    let tipAmount = Math.max(0, Math.round(Number(req.body?.tip ?? req.body?.tipAmount ?? 0) || 0));

    if (!Array.isArray(items) || items.length === 0) return res.status(400).json({ error: "items are required" });

    const allowedStatuses = ["placed", "preparing", "ReadyToCollect", "out_for_delivery", "delivered", "cancelled"];
    if (!allowedStatuses.includes(status)) return res.status(400).json({ error: `status must be one of ${allowedStatuses.join(", ")}` });
    if (!PAYMENT_METHODS.has(paymentMethod))
      return res.status(400).json({ error: `paymentMethod must be one of ${[...PAYMENT_METHODS].join(", ")}` });

    // Only PayGate may be used for new online orders. PayFast remains parseable
    // for historical callbacks, but is not offered or accepted at checkout.
    const activeOnline = onlinePaymentProvider();
    if ((paymentMethod === "paygate" || paymentMethod === "payfast") && paymentMethod !== activeOnline) {
      return res.status(activeOnline ? 400 : 503).json({
        error: activeOnline
          ? "Online payment is only available through PayGate."
          : "Online payment is not configured on this server. Please choose cash or card on delivery.",
      });
    }

    // "pay_at_counter" is only valid for collection orders — it means the
    // customer will pay when they pick up, so there's nothing to collect on
    // delivery. Reject it for delivery orders.
    if (paymentMethod === "pay_at_counter") {
      const deliveryById = deliveryAddressId != null;
      const deliveryByAddr = Boolean(deliveryAddress?.trim());
      const deliveryByGeo = Number.isFinite(nOr(lat)) || Number.isFinite(nOr(lng));
      if (deliveryById || deliveryByAddr || deliveryByGeo) {
        return res.status(400).json({
          error: "'Pay at counter' is only available for collection orders. Choose cash or card on delivery.",
          code: "pay_at_counter_collection_only",
        });
      }
    }

    // Storefront hours: online ordering pauses outside the owner-set window,
    // unless the owner has forced "still open". Staff orders bypass the check.
    if (!staffSession) {
      const shop = await getShopStatus();
      if (!shop.open) {
        return res.status(403).json({
          error: `Sorry, we're closed for online orders right now. Our hours are ${shop.openTime}-${shop.closeTime}.`,
          code: "shop_closed",
          openTime: shop.openTime,
          closeTime: shop.closeTime,
        });
      }
    }

    // Unregistered (guest) customers may only place collection orders.
    const wantsDeliveryInitial =
      deliveryAddressId != null ||
      Boolean(deliveryAddress?.trim()) ||
      Number.isFinite(nOr(lat)) ||
      Number.isFinite(nOr(lng));
    const sessCustomer = await currentCustomer(req);
    if (wantsDeliveryInitial && !sessCustomer && !trustedCustomerId) {
      return res.status(400).json({
        error: "Unregistered customers can only place collection orders. Please sign in for delivery, or clear the delivery address.",
        code: "guest_collection_only",
      });
    }

    // Customer resolution: a logged-in portal customer wins (guest orders placed
    // while signed in attach to their account), otherwise a staff-supplied
    // customerId, or guest checkout that lazily finds/reuses/creates a Customer
    // by cellphone/email.
    let customer = null;
    if (sessCustomer) {
      customer = sessCustomer;
    } else if (!trustedCustomerId) {
      if (isQuote) {
        // Never create a customer row for a price-only quote.
        customer = null;
      } else {
        if (!firstName?.trim() || !lastName?.trim())
          return res.status(400).json({ error: "customerId or guest firstName/lastName is required" });
        if (!validContact(email, cellphone))
          return res.status(400).json({ error: "email or cellphone is required for guest checkout" });
        const lookupPhone = canonicalPhone(cellphone);
        customer = lookupPhone
          ? await findCustomerByPhone(cellphone)
          : await prisma.customer.findUnique({ where: { email: String(email).trim() } });
        if (!customer) {
          const guestUser = `guest-${String(cellphone || email).replace(/[^a-z0-9]/gi, "").slice(-10) || Math.random().toString(36).slice(2, 8)}`;
          customer = await prisma.customer.create({
            data: {
              firstName: String(firstName).trim(),
              lastName: String(lastName).trim(),
              email: email?.trim() || null,
              cellphone: lookupPhone || null,
              username: guestUser,
              passwordHash: await bcrypt.hash(Math.random().toString(36).slice(2), 10),
            },
          });
        }
      }
    } else {
      customer = await prisma.customer.findUnique({ where: { id: Number(trustedCustomerId) } });
      if (!customer) return res.status(400).json({ error: "customer not found" });
    }

    // Saved locations are the normal path. A signed-in customer may also use a
    // once-off address (from the map wizard) for this order only — it is never
    // written to their saved-location list. A once-off address must carry a pin
    // so the delivery fee is based on real coordinates, not free text.
    if (deliveryAddressId != null) {
      if (!customer) {
        return res.status(400).json({ error: "Unregistered customers can only place collection orders. Please sign in for delivery.", code: "guest_collection_only" });
      }
      const addrRow = await prisma.customerAddress.findFirst({
        where: { id: Number(deliveryAddressId), customerId: customer.id },
      });
      if (!addrRow) {
        return res.status(400).json({
          error: "Choose one of your saved delivery locations.",
          code: "saved_location_required",
        });
      }
      resolvedDeliveryAddress = addrRow.address;
      lat = addrRow.lat;
      lng = addrRow.lng;
      resolvedAddressLabel = addrRow.label;
    } else {
      const wantsDelivery = wantsDeliveryInitial;
      if (wantsDelivery && !customer) {
        return res.status(400).json({
          error: "Unregistered customers can only place collection orders. Please sign in for delivery.",
          code: "guest_collection_only",
        });
      }
      if (wantsDelivery && customer) {
        const addr = String(resolvedDeliveryAddress || "").trim();
        const hasPin = lat != null && lng != null && Number.isFinite(Number(lat)) && Number.isFinite(Number(lng));
        if (!addr || !hasPin) {
          return res.status(400).json({
            error: "Choose one of your saved delivery locations, or use the address finder for a once-off address.",
            code: "saved_location_required",
          });
        }
        if (addr.length > 200) return res.status(400).json({ error: "Delivery address is too long.", code: "address_too_long" });
        resolvedDeliveryAddress = addr;
        resolvedAddressLabel = "Once-off address";
      }
    }

    // Delivery pricing: free inside the free radius only when the food
    // subtotal meets the threshold; otherwise the standard-fee band applies,
    // then a "beyond" fee with no hard cutoff. No GPS captured means
    // "unverified" - the standard fee applies and the restaurant confirms the
    // address and rate with the customer.
    const delivery = await classifyDelivery({ deliveryAddress: resolvedDeliveryAddress, lat, lng });
    if (delivery.inArea === false) {
      return res.status(400).json({
        error: "Sorry, we don't deliver to this address.",
        code: "delivery_out_of_area",
        distanceKm: delivery.distanceKm,
      });
    }

    const wantsDelivery = wantsDeliveryInitial;
    if (!wantsDelivery) tipAmount = 0;
    // Collection-only specials cannot be redeemed on a delivery order. Collect
    // every offender so the customer gets one clear message listing them all.
    const blockedCollectionSpecials = [];

    const rows = [];
    // Regular item lines, remembered so the automatic-deal pass below can
    // price them. BOGO/flat special rows never join this list.
    const itemRows = [];
    // Automatic fixed-price deals (kind === "deal") contribute to this, and
    // are folded into the Order-level discount together with any coupon.
    let dealSaving = 0;
    const dealLabels = new Set();
    const dealApplications = [];
    // Bundles with a free group save money that is invisible on any one line
    // (the free pizza is simply not charged). Gross up the bundle line and
    // record the saving at order level so receipts, emails and staff boards
    // show the promotion by name instead of an unexplained lower total.
    let bundleSaving = 0;
    const bundleLabels = new Set();
    const bundleApplications = [];

    for (const line of items) {
      // Bundle/special line — validated active.
      if (line.specialId != null) {
        const special = await prisma.special.findUnique({
          where: { id: Number(line.specialId) },
          include: { items: { include: { item: true }, orderBy: { id: "asc" } } },
        });
        if (!special) return res.status(400).json({ error: `special ${line.specialId} not found` });
        if (!special.isActive) return res.status(400).json({ error: `special ${special.id} is not active` });
        if (special.collectionOnly && wantsDelivery) blockedCollectionSpecials.push(special.name);

        // Fixed-price deals (kind === "deal") have no line of their own.
        // They are applied server-side off the cart's regular item lines in
        // the "automatic deals" pass further down, so a hand-crafted or
        // stale specialId can never claim one twice.
        if (special.kind === "deal") {
          return res.status(400).json({
            error: `special ${special.id} is an automatic deal - send its pizzas as normal item lines`,
          });
        }

        // BOGO: the customer chooses `count` items from the special's
        // category, optionally at a pinned size. Every price comes from the
        // DB, never the client.
        if (special.kind === "bogo") {
          const resolved = await resolvePicks(special, line.pizzas);
          const quantity = Math.max(1, Number(line.quantity) || 1);
          // Discount the cheaper half of the bases; extras stay payable.
          const cheapest = resolved
            .map((r, i) => ({ i, base: r.base }))
            .sort((a, b) => a.base - b.base)
            .slice(0, special.count / 2)
            .map((o) => o.i);
          const free = new Set(cheapest);
          resolved.forEach((r, i) => {
            const pricedBase = free.has(i) ? 0 : r.base;
            rows.push({
              itemId: r.item.id,
              itemName: r.item.name,
              sizeLabel: r.sizeLabel,
              unitPrice: pricedBase,
              quantity,
              extras: r.extras.length ? JSON.stringify(r.extras) : null,
              total: (pricedBase + r.extrasTotal) * quantity,
            });
          });
          continue;
        }

        // Generic "pick N, pay M" special: customer chooses buyCount items
        // and pays for payCount of them (the most expensive); the rest are free.
        if (special.kind === "pick") {
          const buyCount = special.buyCount || special.count || 3;
          const payCount = special.payCount || Math.max(1, buyCount - 1);
          const resolved = await resolvePickSpecial(special, line.pizzas);
          const quantity = Math.max(1, Number(line.quantity) || 1);
          const paidMap = new Map((special.items || []).map((si) => [si.itemId, si.paid !== false]));
          const free = new Set();
          if (special.payMode === "fixed" && paidMap.size) {
            resolved.forEach((r, i) => {
              if (paidMap.has(r.item.id) && paidMap.get(r.item.id) === false) free.add(i);
            });
            // If fixed mode didn't mark enough free, fall back to cheapest.
            const need = buyCount - payCount;
            if (free.size < need) {
              resolved
                .map((r, i) => ({ i, base: r.base }))
                .filter((o) => !free.has(o.i))
                .sort((a, b) => a.base - b.base)
                .slice(0, need - free.size)
                .forEach((o) => free.add(o.i));
            }
          } else {
            const freeCount = buyCount - payCount;
            resolved
              .map((r, i) => ({ i, base: r.base }))
              .sort((a, b) => a.base - b.base)
              .slice(0, freeCount)
              .forEach((o) => free.add(o.i));
          }
          resolved.forEach((r, i) => {
            const pricedBase = free.has(i) ? 0 : r.base;
            rows.push({
              itemId: r.item.id,
              itemName: r.item.name,
              sizeLabel: r.sizeLabel,
              unitPrice: pricedBase,
              quantity,
              extras: r.extras.length ? JSON.stringify(r.extras) : null,
              total: (pricedBase + r.extrasTotal) * quantity,
            });
          });
          continue;
        }

        // Bundle special: customer chooses items per group.
        if (special.kind === "bundle") {
          const resolved = await resolveBundleSpecial(special, line.pizzas);
          const quantity = Math.max(1, Number(line.quantity) || 1);
          const extrasTotal = resolved.extrasTotal || 0;
          // If any group declares a paid flag, charge only the paid picks;
          // otherwise fall back to the flat special price.
          let groups = [];
          try { groups = typeof special.bundleSpec === "string" ? JSON.parse(special.bundleSpec) : (special.bundleSpec || []); } catch (e) { groups = []; }
          const hasPaidFlag = groups.some((g) => typeof g.paid === "boolean");
          const fixedBundlePrice = String(special.payMode || "").toLowerCase() === "fixed";
          let price = special.price || 0;
          // Map each pick to its group by cumulative count. Needed for pricing
          // and so every pizza can be labelled paid/free on the receipt.
          const groupOf = resolved.resolved.map((_, idx) => {
            let a = 0;
            for (let gi = 0; gi < groups.length; gi++) {
              a += Number(groups[gi].count || 0);
              if (idx < a) return gi;
            }
            return groups.length - 1;
          });
          const freePick = groupOf.map((gi) => hasPaidFlag && (groups[gi] || {}).paid === false);
          if (!fixedBundlePrice && hasPaidFlag) {
            price = 0;
            const picksByGroup = groups.map(() => []);
            resolved.resolved.forEach((r, idx) => picksByGroup[groupOf[idx]].push(r));
            groups.forEach((g, gi) => {
              if (g.paid === false) return;
              const mode = g.priceMode || "value";
              const grpPicks = picksByGroup[gi] || [];
              if (mode === "fixed") {
                price += Number(g.price) || 0;
              } else if (mode === "each") {
                price += (Number(g.price) || 0) * grpPicks.length;
              } else if (mode === "cheapest") {
                // Buy N, cheapest free: charge the most expensive picks only.
                const bases = grpPicks.map((r) => r.base);
                const freeN = Math.min(bases.length, Math.max(1, Number(g.freeCount) || 1));
                const kept = bases.slice().sort((a, b) => b - a).slice(0, Math.max(0, bases.length - freeN));
                price += kept.reduce((a, b) => a + b, 0);
              } else {
                price += grpPicks.reduce((sum, r) => sum + r.base, 0);
              }
            });
          }
          // Human-readable pick list. Stored in OrderItem.extras so receipts,
          // confirmation emails and staff boards never print "[object Object]"
          // for a bundle again, and so the free pizza is explicitly marked.
          const picks = resolved.resolved.map((r, idx) => {
            const free = freePick[idx] === true;
            const label = `${r.item.name}${r.sizeLabel ? ` (${r.sizeLabel})` : ""}`;
            return { name: label, sizeLabel: r.sizeLabel, price: r.base, paid: !free, free, extras: r.extras };
          });
          const gross = resolved.resolved.reduce((sum, r) => sum + r.base, 0);
          const saving = Math.max(0, gross - price);
          if (saving > 0) {
            bundleSaving += saving * quantity;
            bundleLabels.add(special.name);
            bundleApplications.push({ name: special.name, count: quantity, price, normal: gross, saving: saving * quantity });
          }
          const chargeEach = saving > 0 ? gross : price;
          rows.push({
            itemId: null,
            itemName: special.name,
            sizeLabel: null,
            unitPrice: chargeEach,
            quantity,
            extras: JSON.stringify(picks),
            total: (chargeEach + extrasTotal) * quantity,
          });
          continue;
        }

        const quantity = Math.max(1, Number(line.quantity) || 1);
        const specialItems = Array.isArray(special.items) ? special.items : [];
        const picks = specialItems.flatMap((si) => {
          const baseName = si.item?.name || `Item #${si.itemId}`;
          const label = `${baseName}${si.sizeLabel ? ` (${si.sizeLabel})` : ""}`;
          const qty = Math.max(1, Number(si.quantity) || 1);
          const entries = [];
          for (let n = 0; n < qty; n++) {
            const entry = { name: label, sizeLabel: si.sizeLabel || null, paid: true, free: false };
            if (si.extras) {
              try {
                const parsed = JSON.parse(si.extras);
                if (Array.isArray(parsed) && parsed.length) entry.extras = parsed;
              } catch { /* ignore */ }
            }
            entries.push(entry);
          }
          return entries;
        });
        rows.push({
          itemId: null,
          itemName: special.name,
          sizeLabel: null,
          unitPrice: special.price,
          quantity,
          extras: picks.length ? JSON.stringify(picks) : null,
          total: special.price * quantity,
        });
        continue;
      }

      // Regular menu item line.
      if (line.itemId == null) return res.status(400).json({ error: "each line needs itemId or specialId" });
      const item = await prisma.item.findUnique({
        where: { id: Number(line.itemId) },
        include: {
          sizes: true,
          pastaTypes: { include: { pastaType: { include: { prices: true } } } },
          optionSets: { include: { optionSet: { include: { values: true } } } },
        },
      });
      if (!item) return res.status(400).json({ error: `item ${line.itemId} not found` });
      if (!item.isActive) return res.status(400).json({ error: `item ${item.id} is not active` });

      let sizeLabel = line.sizeLabel ?? null;
      if (item.sizes.length) {
        if (!sizeLabel) {
          if (item.sizes.length !== 1) return res.status(400).json({ error: `sizeLabel is required for item ${item.id}` });
          sizeLabel = item.sizes[0].sizeLabel;
        }
        const size = item.sizes.find((s) => s.sizeLabel === sizeLabel);
        if (!size) return res.status(400).json({ error: `size "${sizeLabel}" not found for item ${item.id}` });
        sizeLabel = size.sizeLabel;
      }

      const quantity = Math.max(1, Number(line.quantity) || 1);
      const extras = parseOrderExtras(line.extras);

      // Pasta type: priced from the DB, never the client. The client's copy of
      // the "Pasta: …" display row is replaced so a stale/tampered price cannot
      // survive. Types not linked to the item, inactive, or not sold in this
      // size are rejected.
      if (line.pastaTypeId != null && line.pastaTypeId !== "") {
        const link = (item.pastaTypes || []).find((x) => x.pastaTypeId === Number(line.pastaTypeId));
        if (!link || link.pastaType.isActive === false)
          return res.status(400).json({ error: `pasta type ${line.pastaTypeId} is not available for ${item.name}` });
        const priceRow = (link.pastaType.prices || []).find((p) => p.sizeLabel === sizeLabel);
        if (!priceRow)
          return res.status(400).json({ error: `${link.pastaType.name} is not available for ${item.name} in size ${sizeLabel || "—"}` });
        for (let i = extras.length - 1; i >= 0; i--) {
          if (/^Pasta:\s/i.test(extras[i].name)) extras.splice(i, 1);
        }
        extras.push({ name: "Pasta: " + link.pastaType.name, price: Number(priceRow.price) || 0 });
      }

      // Generic option sets: each chosen value is validated against the sets
      // attached to this item and repriced from the DB. Client prices are
      // discarded, so a stale or tampered price cannot survive.
      const optionIds = [...new Set(
        (Array.isArray(line.optionValueIds) ? line.optionValueIds : [])
          .map(Number).filter((n) => Number.isFinite(n) && n > 0)
      )];
      const seenSets = new Set();
      for (const valueId of optionIds) {
        const link = (item.optionSets || []).find(
          (os) => os.optionSet && (os.optionSet.values || []).some((v) => v.id === valueId)
        );
        if (!link) return res.status(400).json({ error: `option value ${valueId} is not available for ${item.name}` });
        const set = link.optionSet;
        const value = set.values.find((v) => v.id === valueId);
        if (set.isActive === false || value.isActive === false)
          return res.status(400).json({ error: `${set.name} / ${value.name} is not available` });
        if (set.sizeLabel && set.sizeLabel !== sizeLabel)
          return res.status(400).json({ error: `${set.name} is only available in size ${set.sizeLabel}` });
        if (seenSets.has(set.id))
          return res.status(400).json({ error: `only one value per option set (${set.name})` });
        seenSets.add(set.id);
        const label = set.receiptName || set.name;
        const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        for (let i = extras.length - 1; i >= 0; i--) {
          if (new RegExp("^" + escaped + ":\\s", "i").test(extras[i].name || "")) extras.splice(i, 1);
        }
        extras.push({ name: label + ": " + value.name, price: Number(value.price) || 0 });
      }

      const extrasTotal = extras.reduce((sum, x) => sum + x.price, 0);
      const unitPrice = item.sizes.length ? item.sizes.find((s) => s.sizeLabel === sizeLabel).price : 0;
      rows.push({
        itemId: item.id,
        itemName: item.name,
        sizeLabel,
        unitPrice,
        quantity,
        extras: extras.length ? JSON.stringify(extras) : null,
        total: (unitPrice + extrasTotal) * quantity,
      });
      // Remember the base price so the automatic-deal pass can claim units
      // off it. Extras are deliberately not part of a deal group.
      itemRows.push({ key: itemRows.length, item, sizeLabel, base: unitPrice, qty: quantity });
    }

    if (blockedCollectionSpecials.length) {
      return res.status(400).json({
        error:
          blockedCollectionSpecials.join(", ") +
          (blockedCollectionSpecials.length === 1 ? " is" : " are") +
          " only available on collection orders. Remove the special or choose collection.",
        code: "special_collection_only",
        specials: blockedCollectionSpecials,
      });
    }

    // ---- Automatic fixed-price deals (kind === "deal") --------------------------
    // Applied here, server-side, off the real item rows - the same rule the
    // cart previews with Shop.applyDeals(), so what the customer saw is what
    // they are charged. Any `count` items from the special's category, at the
    // special's size, go for a flat price: group the qualifying units by size,
    // take floor(n / count) groups cheapest-first, and only reward a group when
    // the deal actually beats the normal price - so two R90 Margheritas stay at
    // R180 rather than being pushed UP to R200. Extras never qualify, and the
    // units stay billed at full price on their OrderItems.
    if (itemRows.length) {
      const dealSpecials = await prisma.special.findMany({
        where: {
          kind: "deal",
          isActive: true,
          // Collection-only deals never discount a delivery order.
          ...(wantsDelivery ? { collectionOnly: false } : {}),
        },
      });
      // A unit is one individual pizza, so a qty-3 line contributes three.
      // `claimed` stops two overlapping deals from discounting the same pizza.
      const claimed = new Set();
      const reward = (s, chunk) => {
        const normal = chunk.reduce((sum, u) => sum + u.base, 0);
        const saving = Math.max(0, normal - s.price);
        if (saving <= 0) return false;
        chunk.forEach((u) => claimed.add(u.key));
        dealSaving += saving;
        dealLabels.add(s.name);
        dealApplications.push({ name: s.name, count: chunk.length, price: s.price, normal, saving });
        return true;
      };

      for (const s of dealSpecials) {
        if (!(s.count >= 1) || !(s.price > 0)) continue;
        const picks = dealPicks(s);
        if (!picks.length) continue;
        const mode = dealMode(s);

        // A unit can qualify under more than one selected category (overlap),
        // so it carries the index of the pick it matched.
        const units = [];
        for (const r of itemRows) {
          picks.forEach((p, idx) => {
            if (r.item.categoryId !== p.categoryId) return;
            if (p.sizeLabel && r.sizeLabel !== p.sizeLabel) return;
            for (let n = 0; n < r.qty; n++) {
              const key = r.key + ":" + n;
              if (claimed.has(key)) continue;
              units.push({ key, base: r.base, sizeLabel: r.sizeLabel, pickIdx: idx });
            }
          });
        }

        if (mode === "each") {
          // One qualifying item from every selected category = one deal.
          while (true) {
            const chunk = picks.map((_, idx) => units
              .filter((u) => u.pickIdx === idx && !claimed.has(u.key))
              .sort((a, b) => a.base - b.base)[0]);
            if (chunk.some((u) => !u)) break;
            if (!reward(s, chunk)) chunk.forEach((u) => claimed.add(u.key));
          }
        } else {
          const sorted = units.slice().sort((a, b) => a.base - b.base);
          if (sorted.length < s.count) continue;
          if (s.count === 2) {
            let lo = 0, hi = sorted.length - 1;
            while (lo < hi) {
              if (!reward(s, [sorted[lo], sorted[hi]])) { lo++; continue; }
              lo++; hi--;
            }
          } else {
            for (let i = 0; i + s.count <= sorted.length; i += s.count)
              reward(s, sorted.slice(i, i + s.count));
          }
        }
      }
    }

    const foodSubtotal = rows.reduce((sum, r) => sum + r.total, 0);
    // Free delivery needs both: a food subtotal at least minOrderAmount and an
    // address inside the free radius. Below the threshold, the standard fee
    // applies even inside the free radius. There is no minimum-order block.
    if (delivery.status === "free" && delivery.minOrderAmount > 0 && foodSubtotal < delivery.minOrderAmount) {
      delivery.status = "fee";
      delivery.fee = delivery.standardFee;
    }
    const deliveryFee = delivery.fee;
    // "Was" price - what the order costs with no deal and no coupon. Stored as
    // Order.total and shown struck through on every surface.
    const orderTotal = foodSubtotal + deliveryFee;
    // Automatic deals come off the food first, so a coupon applies to the
    // price the customer is actually paying.
    const subtotal = foodSubtotal - dealSaving - bundleSaving + deliveryFee;

    // Coupon: validated server-side only (never trust the client).
    let coupon = null;
    let couponDiscount = 0;
    let couponLabel = null;
    if (couponCode && String(couponCode).trim()) {
      coupon = await prisma.coupon.findUnique({ where: { code: String(couponCode).trim() } });
      if (!coupon) return res.status(400).json({ error: `Coupon "${couponCode}" not found` });
      if (!coupon.isActive) return res.status(400).json({ error: "Coupon is no longer active" });
      if (coupon.usageLimit != null && coupon.usageCount >= coupon.usageLimit)
        return res.status(400).json({ error: "Coupon has already been redeemed" });
      if (coupon.expiresAt && new Date(coupon.expiresAt) < new Date())
        return res.status(400).json({ error: "Coupon has expired" });
      if (coupon.minSpend != null && subtotal < coupon.minSpend)
        return res.status(400).json({ error: `Coupon requires a minimum order of R${coupon.minSpend}` });
      if (coupon.customerId != null) {
        if (!sessCustomer) return res.status(400).json({ error: "Coupon is linked to a specific customer - log in to use it" });
        if (coupon.customerId !== sessCustomer.id) return res.status(400).json({ error: "Coupon does not belong to this account" });
      }
      couponDiscount =
        coupon.kind === "percent"
          ? Math.round((subtotal * Math.min(100, Math.max(0, coupon.value))) / 100)
          : Math.min(coupon.value, subtotal);
      couponLabel = coupon.label || (coupon.kind === "percent" ? `${coupon.value}% off` : `R${coupon.value} off`);
    }

    // Fold automatic deals, bundle free items and the coupon into one markdown -
    // that is what the receipt, cashier board, portal and confirmation email
    // already render, so no display code has to know promotions exist.
    const dealLabel = [...dealLabels, ...bundleLabels].join(", ") || null;
    const discountAmount = dealSaving + bundleSaving + couponDiscount;
    const discountLabel = [dealLabel, couponLabel].filter(Boolean).join(" + ") || null;
    const grandTotal = orderTotal - discountAmount + tipAmount;

    // Price-only quote: validate everything, return totals, never create an
    // order, never touch coupons, never call the payment gateway.
    if (isQuote) {
      return res.status(200).json({
        quote: true,
        lines: rows.map((r) => ({
          name: r.itemName,
          sizeLabel: r.sizeLabel,
          quantity: r.quantity,
          total: r.total,
          extras: r.extras ? JSON.parse(r.extras) : [],
        })),
        foodSubtotal,
        dealSaving,
        couponDiscount,
        discountAmount,
        discountLabel,
        discounts: [
          ...dealApplications,
          ...bundleApplications,
          ...(couponDiscount > 0 ? [{ name: couponLabel || "Coupon", count: 1, price: 0, normal: couponDiscount, saving: couponDiscount }] : []),
        ],
        deliveryFee,
        tipAmount,
        delivery: {
          status: delivery.status,
          distanceKm: delivery.distanceKm,
          fee: delivery.fee,
          minOrderAmount: delivery.minOrderAmount,
          standardFee: delivery.standardFee,
        },
        orderTotal,
        subtotal,
        grandTotal,
        deliveryAddress: resolvedDeliveryAddress,
        deliveryLat: lat != null ? Number(lat) : null,
        deliveryLng: lng != null ? Number(lng) : null,
        addressLabel: resolvedAddressLabel,
      });
    }
    // Build the gateway request BEFORE the order is persisted so a gateway
    // failure leaves no orphan order. A fully-discounted order has nothing to
    // charge: mark it paid.
    const isOnlinePayment = paymentMethod === "paygate" || paymentMethod === "payfast";
    const onlineFree = isOnlinePayment && grandTotal <= 0;
    // A paid online order only joins the kitchen queue after PayGate confirms
    // it. The row must exist before the redirect so callbacks can find it.
    const orderStatus = isOnlinePayment && !onlineFree ? "awaiting_payment" : status;
    let payRef = null;
    let payRequestId = null;
    let payRedirect = null;
    if (paymentMethod === "paygate" && !onlineFree) {
      payRef = `BELU-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
      const payEmail = String(email || customer?.email || "").trim();
      const outcome = await paygateInitiate({
        reference: payRef,
        amountCents: Math.round(grandTotal * 100),
        email: payEmail,
        returnUrl: `${PUBLIC_ORIGIN}/paygate/return`,
        notifyUrl: `${PUBLIC_ORIGIN}/paygate/notify`,
      });
      payRequestId = outcome.payRequestId;
      payRedirect = {
        url: `${PAYGATE_ENDPOINT}/payweb3/process.trans`,
        provider: "paygate",
        fields: {
          PAY_REQUEST_ID: outcome.payRequestId,
          CHECKSUM: outcome.redirectChecksum,
        },
      };
    } else if (paymentMethod === "payfast" && !onlineFree) {
      payRef = `BELU-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
      const payFirstName = String(firstName || customer?.firstName || "").trim();
      const payLastName = String(lastName || customer?.lastName || "").trim();
      const payEmail = String(email || customer?.email || "").trim();
      const fields = payfastCheckoutFields({
        merchantId: PAYFAST_ID,
        merchantKey: PAYFAST_KEY,
        passphrase: payfastPassphrase(),
        returnUrl: `${PUBLIC_ORIGIN}/payfast/return`,
        cancelUrl: `${PUBLIC_ORIGIN}/order?payment=cancelled`,
        notifyUrl: `${PUBLIC_ORIGIN}/payfast/notify`,
        reference: payRef,
        amount: grandTotal,
        firstName: payFirstName,
        lastName: payLastName,
        email: payEmail,
        itemName: `Beluchis order ${payRef}`,
        paymentMethod: PAYFAST_PAYMENT_METHOD,
      });
      payRedirect = {
        url: `${PAYFAST_ENDPOINT}/eng/process`,
        provider: "payfast",
        fields,
      };
    }

    // Daily order numbering: each day starts at 1 (CAT timezone).
    const dayKey = new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Johannesburg" });
    const todayCount = await prisma.order.count({ where: { dayKey } });
    const dailyNumber = todayCount + 1;

    const order = await prisma.$transaction(async (tx) => {
      const created = await tx.order.create({
        data: {
          customerId: customer.id,
          dayKey,
          dailyNumber,
          status: orderStatus,
          paymentMethod,
          paymentStatus: onlineFree ? "paid" : "pending",
          payRef,
          payRequestId,
          total: orderTotal,
          discountCode: coupon ? coupon.code : null,
          discountLabel: discountLabel || null,
          discountAmount,
          grandTotal,
          deliveryLat: lat != null ? Number(lat) : null,
          deliveryLng: lng != null ? Number(lng) : null,
          deliveryAddress: resolvedDeliveryAddress,
          addressLabel: resolvedAddressLabel,
          deliveryDistance: delivery.distanceKm,
          deliveryFee,
          tipAmount,
          deliveryStatus: delivery.status,
          notes,
          items: { create: rows },
          events: {
            create: [orderStatus === "awaiting_payment"
              ? { status: "awaiting_payment", note: "Awaiting online payment" }
              : { status: "placed", note: "Order received" }],
          },
        },
      });
      if (coupon) {
        await tx.coupon.update({
          where: { id: coupon.id },
          data: { usageCount: { increment: 1 }, usedAt: new Date(), usedOrderId: created.id },
        });
      }
      return created;
    });

    // Delivery address is no longer mirrored onto the Customer profile; saved
    // CustomerAddress rows are the source of truth (see /api/customer/addresses).

    const full = await prisma.order.findUnique({ where: { id: order.id }, include: orderIncludes });
    const payload = publicOrder(full);
    // A guest order must not echo a matched customer's profile (email, address
    // pins, etc.) back to the browser that typed the phone number.
    if (!staffSession && !sessCustomer) delete payload.customer;
    if (payRedirect) payload.redirect = payRedirect;
    // Best-effort order confirmation email (never blocks checkout; fire & forget).
    // Online orders wait for payment confirmation so an abandoned PayGate page
    // does not email a customer an "order received" message.
    if (full.customer?.email && mailEnabled() && full.status !== "awaiting_payment") {
      const { subject, text, html } = buildOrderConfirmation(full);
      sendMail({ to: full.customer.email, subject, text, html }).catch(() => {});
    }
    res.status(201).json(payload);
  })
);

// --------------------------------------------------------- PayFast callbacks
const payfastParam = (params, key) =>
  (params?.get ? params.get(key) : params?.[key]) ?? "";

// Rebuild the posted fields in the order PayFast signed them. The global
// urlencoded parser keeps the raw body in req.rawBody, which is the only
// reliable way to preserve that order.
const payfastParamsFromRequest = (req) => {
  if (req.rawBody) return new URLSearchParams(req.rawBody);
  const qs = req.originalUrl && req.originalUrl.includes("?")
    ? req.originalUrl.slice(req.originalUrl.indexOf("?") + 1)
    : "";
  if (qs) return new URLSearchParams(qs);
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(req.body || {})) params.set(k, String(v));
  return params;
};

// PayFast's own server-to-server check. The signature already proves the
// notification came from PayFast; this catches replay/forged payloads that
// reuse a valid signature. Only a definitive "INVALID" rejects the ITN - a
// network failure must not lose a real payment.
const payfastValidateItn = async (rawBody) => {
  try {
    const res = await fetch(`${PAYFAST_ENDPOINT}/eng/query/validate`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: rawBody,
      signal: typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined,
    });
    const text = (await res.text()).trim().toUpperCase();
    if (text === "VALID") return "VALID";
    if (text === "INVALID") return "INVALID";
    console.warn(`[payfast] unexpected validation response: ${res.status} ${text.slice(0, 80)}`);
    return "UNKNOWN";
  } catch (err) {
    console.warn(`[payfast] server validation unavailable: ${err.message}`);
    return "UNKNOWN";
  }
};

// Apply a verified PayFast ITN to the matching order (matched by our reference
// in m_payment_id, stored in Order.payRef).
const applyPayfastResult = async (params, rawBody = null) => {
  if (!PAYFAST_ENABLED) return { ok: false, reason: "PayFast not configured" };
  if (!validPayfastSignature(params, payfastPassphrase())) return { ok: false, reason: "signature mismatch" };
  if (payfastParam(params, "merchant_id") !== PAYFAST_ID) return { ok: false, reason: "merchant mismatch" };

  if (rawBody) {
    const validation = await payfastValidateItn(rawBody);
    if (validation === "INVALID")
      return { ok: false, retry: true, reason: "PayFast server validation failed" };
  }

  const ref = payfastParam(params, "m_payment_id") || payfastParam(params, "custom_str1");
  if (!ref) return { ok: false, reason: "missing m_payment_id" };
  const order = await prisma.order.findFirst({ where: { payRef: ref }, include: { customer: true } });
  if (!order) return { ok: false, reason: "unknown order" };

  // PayFast sends amount_gross in Rand on the ITN; the browser return may use
  // `amount` instead. Reject a notification that does not match what we charged.
  const gross = Number(payfastParam(params, "amount_gross") || payfastParam(params, "amount"));
  const expectedAmount = order.grandTotal ?? order.total;
  if (!Number.isFinite(gross) || Math.abs(gross - expectedAmount) > 0.01) {
    return { ok: false, reason: `amount mismatch (got ${gross}, expected ${expectedAmount})` };
  }

  const status = String(payfastParam(params, "payment_status") || "").toUpperCase();
  const approved = status === "COMPLETE";
  const failed = status === "FAILED" || status === "CANCELLED";

  const result = await serializePaymentWrite(() => prisma.$transaction(async (tx) => {
    const fresh = await tx.order.findUnique({ where: { id: order.id } });
    if (!fresh) return null;
    const wasPaid = fresh.paymentStatus === "paid";
    // Never downgrade a paid order. PayFast may send duplicate or late ITNs;
    // once the money is in, only another COMPLETE may update the txn details.
    const paymentStatus = wasPaid ? "paid" : approved ? "paid" : failed ? "failed" : fresh.paymentStatus || "pending";
    const txnId = (approved || !fresh.txnId) ? (payfastParam(params, "pf_payment_id") || fresh.txnId) : fresh.txnId;
    const resultCode = wasPaid && !approved ? fresh.resultCode : status || fresh.resultCode;
    const resultDesc = wasPaid && !approved ? fresh.resultDesc : `PayFast ${status || "notification"}`;
    let nextStatus = fresh.status;
    let queued = false;
    let cancelled = false;

    if (!wasPaid && approved && (fresh.status === "awaiting_payment" || fresh.status === "cancelled")) {
      nextStatus = "placed";
      queued = true;
    } else if (!wasPaid && failed && fresh.status === "awaiting_payment") {
      nextStatus = "cancelled";
      cancelled = true;
    }

    const updated = await tx.order.update({
      where: { id: fresh.id },
      data: { paymentStatus, status: nextStatus, txnId, resultCode, resultDesc },
      include: orderIncludes,
    });
    if (queued) {
      await tx.orderStatusEvent.create({
        data: { orderId: fresh.id, status: "placed", note: "Payment confirmed" },
      });
    } else if (cancelled) {
      await tx.orderStatusEvent.create({
        data: { orderId: fresh.id, status: "cancelled", note: "Payment failed" },
      });
    }
    return { wasPaid, justPaid: !wasPaid && approved, updated };
  }));

  if (!result) return { ok: false, reason: "unknown order" };
  const { updated } = result;
  // Online order confirmations are held until payment is confirmed.
  if (result.justPaid && updated.customer?.email && mailEnabled()) {
    const { subject, text, html } = buildOrderConfirmation(updated);
    sendMail({ to: updated.customer.email, subject, text, html }).catch(() => {});
  }

  return {
    ok: true,
    approved: updated.paymentStatus === "paid",
    pending: updated.paymentStatus === "pending",
    order: updated,
  };
};

app.post(
  "/payfast/notify",
  asyncHandler(async (req, res) => {
    const params = payfastParamsFromRequest(req);
    let acknowledged = true;
    try {
      const outcome = await applyPayfastResult(params, req.rawBody || null);
      if (!outcome.ok) {
        console.warn(`[payfast] notify rejected: ${outcome.reason}`);
        // A failed PayFast server validation may be transient; let PayFast
        // retry it instead of dropping a possibly real payment.
        if (outcome.retry) acknowledged = false;
      } else
        console.log(`[payfast] notify: order #${outcome.order.id} ${outcome.approved ? "paid" : outcome.pending ? "pending" : "failed"}`);
    } catch (err) {
      // A transient database/network error should make PayFast retry. Expected
      // rejections (bad signature, unknown order, amount mismatch) return 200
      // above so PayFast does not keep retrying a notification we cannot use.
      acknowledged = false;
      console.error(`[payfast] notify failed: ${err.message}`);
    }
    // PayFast only needs a 200; anything else makes it retry the notification.
    if (acknowledged) res.type("text/plain").status(200).send("OK");
    else res.type("text/plain").status(500).send("ERROR");
  })
);

// PayFast redirects the customer's browser here after payment. The ITN may not
// have arrived yet, so show the order's stored status instead of claiming the
// payment failed. If the redirect itself carries a valid signed result, apply it.
async function payfastReturn(req, res) {
  const params = payfastParamsFromRequest(req);
  const ref = payfastParam(params, "m_payment_id") || payfastParam(params, "custom_str1");
  if (!ref) {
    return renderPaymentResult(res, {
      approved: false,
      resultDesc: "We could not match this payment to an order. If you were charged, please contact us.",
      orderId: "?",
      amountCents: 0,
    });
  }

  const existing = await prisma.order.findFirst({ where: { payRef: ref } });
  let outcome = existing
    ? { ok: true, approved: existing.paymentStatus === "paid", pending: existing.paymentStatus !== "paid" && existing.paymentStatus !== "failed", order: existing }
    : null;

  if (!existing) {
    console.warn(`[payfast] return: unknown order for ${ref}`);
  } else if (payfastParam(params, "signature") && payfastParam(params, "payment_status")) {
    const applied = await applyPayfastResult(params, req.rawBody || null);
    if (applied.ok) outcome = applied;
    else console.warn(`[payfast] return not applied: ${applied.reason}`);
  }

  if (!outcome) {
    return renderPaymentResult(res, {
      approved: false,
      resultDesc: "We could not find that order. If you were charged, please contact us.",
      orderId: ref,
      amountCents: 0,
    });
  }

  const order = outcome.order;
  renderPaymentResult(res, {
    approved: Boolean(outcome.approved),
    pending: Boolean(outcome.pending) && !outcome.approved,
    resultDesc: outcome.approved
      ? "Payment received"
      : outcome.pending
        ? "PayFast is confirming your payment. This page will show the final status once the notification arrives."
        : "Payment not completed",
    orderId: order.id,
    amountCents: (order.grandTotal ?? order.total) * 100,
    ref: payfastParam(params, "pf_payment_id") || order.txnId || null,
  });
}

app.post("/payfast/return", asyncHandler(payfastReturn));
app.get("/payfast/return", asyncHandler(payfastReturn));

app.put(
  "/api/orders/:id",
  requireAuth,
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const { status } = req.body || {};
    if (!status || !ALLOWED_STATUSES.includes(status))
      return res.status(400).json({ error: `status must be one of ${ALLOWED_STATUSES.join(", ")}` });

    const role = req.session.role;
    if (role === "kitchen") {
      if (!KITCHEN_STATUSES.has(status)) return res.status(403).json({ error: "kitchen cannot set this status" });
    } else if (role === "cashier") {
      if (!CASHIER_STATUSES.has(status)) return res.status(403).json({ error: "cashier cannot set this status" });
    } else if (role === "driver") {
      if (!DRIVER_STATUSES.has(status)) return res.status(403).json({ error: "driver can only mark orders out for delivery or delivered" });
    } else if (!ORDER_ROLES.has(role)) {
      return res.status(403).json({ error: "insufficient permissions" });
    }

    const existing = await prisma.order.findUnique({ where: { id } });
    if (!existing) return res.status(404).json({ error: "order not found" });

    if (existing.status !== status) {
      await prisma.orderStatusEvent.create({
        data: { orderId: id, status, note: req.session?.name || null },
      });
    }
    await prisma.order.update({ where: { id }, data: { status } });
    const full = await prisma.order.findUnique({ where: { id }, include: orderIncludes });
    res.json(publicOrder(full));
  })
);

// ---------------------------------------------- Customer portal (order history)
const withGrandTotal = (o) => ({ ...o, grandTotal: o.grandTotal ?? o.total });

app.get(
  "/api/customer/orders",
  requireCustomerSession,
  asyncHandler(async (req, res) => {
    const rows = await prisma.order.findMany({
      where: { customerId: req.customerSession.customerId },
      orderBy: { createdAt: "desc" },
      include: { items: true, events: { orderBy: { createdAt: "asc" } } },
    });
    res.json(rows.map(withGrandTotal));
  })
);

app.get(
  "/api/customer/orders/:id",
  requireCustomerSession,
  asyncHandler(async (req, res) => {
    const row = await prisma.order.findUnique({
      where: { id: Number(req.params.id) },
      include: { items: true, events: { orderBy: { createdAt: "asc" } } },
    });
    if (!row || row.customerId !== req.customerSession.customerId)
      return res.status(404).json({ error: "order not found" });
    res.json(withGrandTotal(row));
  })
);

app.get(
  "/api/customer/offers",
  requireCustomerSession,
  asyncHandler(async (req, res) => {
    const rows = await prisma.coupon.findMany({
      where: {
        customerId: req.customerSession.customerId,
        isActive: true,
        usedAt: null,
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
      },
      orderBy: { createdAt: "desc" },
    });
    res.json(rows);
  })
);

// ------------------------------------------------- Customer favorites (portal)
const favoriteIncludes = {
  item: { include: { sizes: true, category: true } },
  special: { include: { category: true } },
};

app.get(
  "/api/customer/favorites",
  requireCustomerSession,
  asyncHandler(async (req, res) => {
    const rows = await prisma.favorite.findMany({
      where: { customerId: req.customerSession.customerId },
      orderBy: { createdAt: "desc" },
      include: favoriteIncludes,
    });
    res.json(rows);
  })
);

// Toggle a favorite. Send exactly one of itemId / specialId; the response says
// whether it is now saved ("liked") so the heart button can render state.
app.post(
  "/api/customer/favorites",
  requireCustomerSession,
  asyncHandler(async (req, res) => {
    const customerId = req.customerSession.customerId;
    const { itemId = null, specialId = null } = req.body || {};
    if ((itemId == null) === (specialId == null))
      return res.status(400).json({ error: "send exactly one of itemId or specialId" });

    if (itemId != null) {
      const item = await prisma.item.findUnique({ where: { id: Number(itemId) }, select: { id: true } });
      if (!item) return res.status(400).json({ error: `item ${itemId} not found` });
      const existing = await prisma.favorite.findUnique({
        where: { customerId_itemId: { customerId, itemId: Number(itemId) } },
      });
      if (existing) {
        await prisma.favorite.delete({ where: { id: existing.id } });
        return res.json({ ok: true, liked: false });
      }
      const row = await prisma.favorite.create({ data: { customerId, itemId: Number(itemId) } });
      return res.json({ ok: true, liked: true, favorite: row });
    }

    const special = await prisma.special.findUnique({ where: { id: Number(specialId) }, select: { id: true } });
    if (!special) return res.status(400).json({ error: `special ${specialId} not found` });
    const existing = await prisma.favorite.findUnique({
      where: { customerId_specialId: { customerId, specialId: Number(specialId) } },
    });
    if (existing) {
      await prisma.favorite.delete({ where: { id: existing.id } });
      return res.json({ ok: true, liked: false });
    }
    const row = await prisma.favorite.create({ data: { customerId, specialId: Number(specialId) } });
    res.json({ ok: true, liked: true, favorite: row });
  })
);

app.delete(
  "/api/customer/favorites/:id",
  requireCustomerSession,
  asyncHandler(async (req, res) => {
    const row = await prisma.favorite.findUnique({ where: { id: Number(req.params.id) } });
    if (!row || row.customerId !== req.customerSession.customerId)
      return res.status(404).json({ error: "favorite not found" });
    await prisma.favorite.delete({ where: { id: row.id } });
    res.json({ ok: true });
  })
);

// ---------------------------------------------------------------- Uploads
// Pictures arrive as a JSON data URL (no multipart dependency) and are written
// under public/uploads/, which express.static already serves at /uploads/*.
const UPLOAD_DIR = path.join(__dirname, "..", "public", "uploads");
const UPLOAD_MAX_BYTES = 6 * 1024 * 1024;
const DATA_URL_RE = /^data:image\/(png|jpe?g|gif|webp);base64,([A-Za-z0-9+/=]+)$/i;
const EXT_BY_MIME = { png: "png", jpg: "jpg", jpeg: "jpg", gif: "gif", webp: "webp" };

app.post(
  "/api/upload",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const { dataUrl } = req.body || {};
    const m = DATA_URL_RE.exec(String(dataUrl || "").trim());
    if (!m) return res.status(400).json({ error: "dataUrl must be a base64 image (png, jpg, gif or webp)" });
    const ext = EXT_BY_MIME[m[1].toLowerCase()];
    const buf = Buffer.from(m[2], "base64");
    if (!buf.length) return res.status(400).json({ error: "image is empty" });
    if (buf.length > UPLOAD_MAX_BYTES) return res.status(400).json({ error: "image must be 6MB or smaller" });
    await fsp.mkdir(UPLOAD_DIR, { recursive: true });
    const name = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}.${ext}`;
    await fsp.writeFile(path.join(UPLOAD_DIR, name), buf);
    res.status(201).json({ ok: true, url: `/uploads/${name}` });
  })
);

// -------------------------------------------------------- Loyalty (admin)
app.get(
  "/api/loyalty/customers",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const q = String(req.query.q || "").trim().toLowerCase();
    const tier = String(req.query.tier || "all").trim().toLowerCase();
    const requestedWindow = String(req.query.window || "365");
    const window = ["30", "90", "365", "lifetime"].includes(requestedWindow) ? requestedWindow : "365";
    const minSpend = req.query.minSpend != null && req.query.minSpend !== "" ? Number(req.query.minSpend) : null;
    const minOrders = req.query.minOrders != null && req.query.minOrders !== "" ? Number(req.query.minOrders) : null;

    // Revenue = payable (grandTotal ?? total) on non-cancelled orders, less
    // driver tips (tips are not shop spend).
    const orders = await prisma.order.findMany({
      where: { status: { not: "cancelled" } },
      select: { customerId: true, total: true, grandTotal: true, tipAmount: true, createdAt: true },
    });
    const customers = await prisma.customer.findMany({
      select: { id: true, firstName: true, lastName: true, cellphone: true, email: true },
    });

    const windows = [30, 90, 365];
    const spend = { 30: new Map(), 90: new Map(), 365: new Map(), lifetime: new Map() };
    const totals = { 30: 0, 90: 0, 365: 0, lifetime: 0 };
    const orderCount = new Map();
    const lastOrder = new Map();
    const now = Date.now();
    for (const o of orders) {
      const pay = Math.max(0, (o.grandTotal ?? o.total) - (o.tipAmount || 0));
      const cid = o.customerId;
      orderCount.set(cid, (orderCount.get(cid) || 0) + 1);
      totals.lifetime += pay;
      spend.lifetime.set(cid, (spend.lifetime.get(cid) || 0) + pay);
      const age = now - new Date(o.createdAt).getTime();
      for (const d of windows) {
        if (age <= d * 864e5) {
          totals[d] += pay;
          spend[d].set(cid, (spend[d].get(cid) || 0) + pay);
        }
      }
      const prev = lastOrder.get(cid);
      if (!prev || new Date(o.createdAt) > new Date(prev)) lastOrder.set(cid, o.createdAt);
    }

    const score = (map, total) => (total > 0 ? Math.round(((map || 0) / total) * 1000) / 10 : 0);

    const rows = [];
    for (const c of customers) {
      const s30 = spend[30].get(c.id) || 0;
      const s90 = spend[90].get(c.id) || 0;
      const s365 = spend[365].get(c.id) || 0;
      const sLife = spend.lifetime.get(c.id) || 0;
      const score365 = score(s365, totals[365]);
      const t = tierFor(score365);
      if (tier !== "all" && t !== tier) continue;
      if (minSpend != null && (window === "lifetime" ? sLife : spend[Number(window)].get(c.id) || 0) < minSpend) continue;
      const count = orderCount.get(c.id) || 0;
      if (minOrders != null && count < minOrders) continue;
      if (q) {
        const hay = `${c.firstName} ${c.lastName} ${c.cellphone || ""} ${c.email || ""}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      rows.push({
        id: c.id,
        name: `${c.firstName} ${c.lastName}`.trim(),
        firstName: c.firstName,
        lastName: c.lastName,
        cellphone: c.cellphone,
        email: c.email,
        orders: count,
        lastOrderAt: lastOrder.get(c.id) || null,
        spend30: s30,
        spend90: s90,
        spend365: s365,
        spendLifetime: sLife,
        score30: score(s30, totals[30]),
        score90: score(s90, totals[90]),
        score365,
        scoreLifetime: score(sLife, totals.lifetime),
        tier: t,
      });
    }

    const sortKey = { 30: "spend30", 90: "spend90", 365: "spend365", lifetime: "spendLifetime" }[window];
    rows.sort((a, b) => (b[sortKey] || 0) - (a[sortKey] || 0));

    res.json({ window, totals, tierBands: TIER_BANDS, total: rows.length, rows });
  })
);

app.get(
  "/api/loyalty/coupons",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const status = String(req.query.status || "all");
    const now = new Date();
    const where =
      status === "active"
        ? { isActive: true, usedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }
        : status === "used"
          ? { usedAt: { not: null } }
          : status === "expired"
            ? { isActive: true, usedAt: null, expiresAt: { lte: now } }
            : {};
    const rows = await prisma.coupon.findMany({
      where,
      include: { customer: { select: { id: true, firstName: true, lastName: true, cellphone: true } } },
      orderBy: { createdAt: "desc" },
    });
    res.json(rows);
  })
);

app.post(
  "/api/loyalty/coupons",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const {
      customerId = null,
      kind = "percent",
      value,
      label = null,
      minSpend = null,
      expiresAt = null,
      note = null,
      usageLimit = null,
    } = req.body || {};

    const kindNorm = kind === "rand" ? "rand" : "percent";
    const v = Number(value);
    if (!Number.isFinite(v) || v <= 0) return res.status(400).json({ error: "value must be a positive number" });
    if (kindNorm === "percent" && v > 100) return res.status(400).json({ error: "percent cannot exceed 100" });
    let customer = null;
    if (customerId != null) {
      customer = await prisma.customer.findUnique({ where: { id: Number(customerId) } });
      if (!customer) return res.status(400).json({ error: "customer not found" });
    }

    const row = await prisma.coupon.create({
      data: {
        code: `BELU-${crypto.randomBytes(4).toString("hex").toUpperCase()}`,
        kind: kindNorm,
        value: Math.round(v),
        label: label?.trim() || (kindNorm === "percent" ? `${Math.round(v)}% off` : `R${Math.round(v)} off`),
        minSpend: minSpend != null && minSpend !== "" ? Number(minSpend) : null,
        expiresAt: expiresAt ? new Date(expiresAt) : null,
        note: note?.trim() || null,
        customerId: customer ? customer.id : null,
        usageLimit: customer ? 1 : usageLimit != null && usageLimit !== "" ? Number(usageLimit) : null,
      },
    });
    res.status(201).json(row);
  })
);

app.put(
  "/api/loyalty/coupons/:id",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const { isActive } = req.body || {};
    if (isActive == null) return res.status(400).json({ error: "isActive is required" });
    const row = await prisma.coupon.update({
      where: { id: Number(req.params.id) },
      data: { isActive: Boolean(isActive) },
    });
    res.json(row);
  })
);

// --------------------------------------------------------------- Categories
app.get(
  "/api/categories",
  asyncHandler(async (_req, res) => {
    const rows = await prisma.category.findMany({
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
      include: { _count: { select: { items: true } } },
    });
    res.json(rows);
  })
);

app.post(
  "/api/categories",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const { name, description = null, dealText = null, sortOrder = 0, isActive = true } = req.body || {};
    if (!name) return res.status(400).json({ error: "name is required" });
    const row = await prisma.category.create({
      data: { name, slug: slugify(name), description, dealText, sortOrder: Number(sortOrder) || 0, isActive },
    });
    res.status(201).json(row);
  })
);

app.put(
  "/api/categories/:id",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const { name, description, dealText, sortOrder, isActive } = req.body || {};
    const row = await prisma.category.update({
      where: { id: Number(req.params.id) },
      data: {
        ...(name !== undefined ? { name, slug: slugify(name) } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(dealText !== undefined ? { dealText } : {}),
        ...(sortOrder !== undefined ? { sortOrder: Number(sortOrder) } : {}),
        ...(isActive !== undefined ? { isActive } : {}),
      },
    });
    res.json(row);
  })
);

app.delete(
  "/api/categories/:id",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    await prisma.category.delete({ where: { id: Number(req.params.id) } });
    res.json({ ok: true });
  })
);

// --------------------------------------------------------------------- Items
const itemIncludes = {
  category: true,
  sizes: true,
  images: { orderBy: { sortOrder: "asc" } },
  toppings: { include: { topping: { include: { prices: true } } } },
  bases: { include: { base: { include: { prices: true } } } },
  pastaTypes: { include: { pastaType: { include: { prices: true } } } },
  optionSets: { include: { optionSet: { include: { values: true } } } },
};

app.get(
  "/api/items",
  asyncHandler(async (_req, res) => {
    const rows = await prisma.item.findMany({
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
      include: itemIncludes,
    });
    res.json(rows);
  })
);

app.post(
  "/api/items",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const { name, description = null, itemType = "menuitem", categoryId = null, imageUrl = null, showOnHome = false, sizes = [], toppingIds = [], baseIds = [], pastaTypeIds = [], optionSetIds = [], images = [], sortOrder = 0 } = req.body || {};
    if (!name) return res.status(400).json({ error: "name is required" });

    const row = await prisma.$transaction(async (tx) => {
      const item = await tx.item.create({
        data: {
          name,
          slug: slugify(name),
          description,
          itemType,
          categoryId: categoryId ? Number(categoryId) : null,
          imageUrl: imageUrl?.trim() || null,
          showOnHome: Boolean(showOnHome),
          sortOrder: Number(sortOrder) || 0,
        },
      });
      if (sizes.length) {
        await tx.itemSize.createMany({
          data: sizes.map((s) => ({ itemId: item.id, sizeLabel: s.sizeLabel, price: Number(s.price) })),
        });
      }
      if (toppingIds.length) {
        await tx.itemTopping.createMany({
          data: toppingIds.map((id) => ({ itemId: item.id, toppingId: Number(id) })),
        });
      }
      if (baseIds.length) {
        await tx.itemBase.createMany({
          data: baseIds.map((id) => ({ itemId: item.id, baseId: Number(id) })),
        });
      }
      if (pastaTypeIds.length) {
        await tx.itemPastaType.createMany({
          data: pastaTypeIds.map((id) => ({ itemId: item.id, pastaTypeId: Number(id) })),
        });
      }
      if (optionSetIds.length) {
        await tx.itemOptionSet.createMany({
          data: optionSetIds.map((id) => ({ itemId: item.id, optionSetId: Number(id) })),
        });
      }
      if (Array.isArray(images) && images.length) {
        await tx.itemImage.createMany({
          data: images.map((im, i) => ({ itemId: item.id, url: (im && im.url) || String(im), alt: (im && im.alt) || null, sortOrder: (im && im.sortOrder) ?? i })),
        });
      }
      return item;
    });
    const full = await prisma.item.findUnique({ where: { id: row.id }, include: itemIncludes });
    res.status(201).json(full);
  })
);

app.put(
  "/api/items/:id",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const { name, description, itemType, categoryId, imageUrl, showOnHome, sizes, toppingIds, baseIds, pastaTypeIds, optionSetIds, images, sortOrder, isActive } = req.body || {};
    const id = Number(req.params.id);
    const row = await prisma.$transaction(async (tx) => {
      const item = await tx.item.update({
        where: { id },
        data: {
          ...(name !== undefined ? { name, slug: slugify(name) } : {}),
          ...(description !== undefined ? { description } : {}),
          ...(itemType !== undefined ? { itemType } : {}),
          ...(categoryId !== undefined ? { categoryId: categoryId ? Number(categoryId) : null } : {}),
          ...(imageUrl !== undefined ? { imageUrl: imageUrl?.trim() || null } : {}),
          ...(showOnHome !== undefined ? { showOnHome: Boolean(showOnHome) } : {}),
          ...(sortOrder !== undefined ? { sortOrder: Number(sortOrder) } : {}),
          ...(isActive !== undefined ? { isActive } : {}),
        },
      });

      if (Array.isArray(sizes)) {
        await tx.itemSize.deleteMany({ where: { itemId: id } });
        if (sizes.length) {
          await tx.itemSize.createMany({
            data: sizes.map((s) => ({ itemId: id, sizeLabel: s.sizeLabel, price: Number(s.price) })),
          });
        }
      }
      if (Array.isArray(toppingIds)) {
        await tx.itemTopping.deleteMany({ where: { itemId: id } });
        if (toppingIds.length) {
          await tx.itemTopping.createMany({
            data: toppingIds.map((tid) => ({ itemId: id, toppingId: Number(tid) })),
          });
        }
      }
      if (Array.isArray(baseIds)) {
        await tx.itemBase.deleteMany({ where: { itemId: id } });
        if (baseIds.length) {
          await tx.itemBase.createMany({
            data: baseIds.map((bid) => ({ itemId: id, baseId: Number(bid) })),
          });
        }
      }
      if (Array.isArray(pastaTypeIds)) {
        await tx.itemPastaType.deleteMany({ where: { itemId: id } });
        if (pastaTypeIds.length) {
          await tx.itemPastaType.createMany({
            data: pastaTypeIds.map((pid) => ({ itemId: id, pastaTypeId: Number(pid) })),
          });
        }
      }
      if (Array.isArray(optionSetIds)) {
        await tx.itemOptionSet.deleteMany({ where: { itemId: id } });
        if (optionSetIds.length) {
          await tx.itemOptionSet.createMany({
            data: optionSetIds.map((sid) => ({ itemId: id, optionSetId: Number(sid) })),
          });
        }
      }
      if (Array.isArray(images)) {
        await tx.itemImage.deleteMany({ where: { itemId: id } });
        if (images.length) {
          await tx.itemImage.createMany({
            data: images.map((im, i) => ({ itemId: id, url: (im && im.url) || String(im), alt: (im && im.alt) || null, sortOrder: (im && im.sortOrder) ?? i })),
          });
        }
      }
      return item;
    });
    const full = await prisma.item.findUnique({ where: { id: row.id }, include: itemIncludes });
    res.json(full);
  })
);

app.delete(
  "/api/items/:id",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    await prisma.item.delete({ where: { id: Number(req.params.id) } });
    res.json({ ok: true });
  })
);

// ------------------------------------------------------------------ Toppings
app.get(
  "/api/toppings",
  asyncHandler(async (_req, res) => {
    const rows = await prisma.topping.findMany({
      orderBy: [{ tier: "asc" }, { sortOrder: "asc" }, { name: "asc" }],
      include: { prices: true, _count: { select: { items: true } } },
    });
    res.json(rows);
  })
);

app.post(
  "/api/toppings",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const { name, tier = 0, isInSeason = true, prices = [], sortOrder = 0 } = req.body || {};
    if (!name) return res.status(400).json({ error: "name is required" });
    const row = await prisma.topping.create({
      data: {
        name,
        slug: slugify(name),
        tier: Number(tier) || 0,
        isInSeason: Boolean(isInSeason),
        sortOrder: Number(sortOrder) || 0,
        prices: prices.length
          ? { create: prices.map((p) => ({ sizeLabel: p.sizeLabel, price: Number(p.price) })) }
          : undefined,
      },
      include: { prices: true },
    });
    res.status(201).json(row);
  })
);

app.put(
  "/api/toppings/:id",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const { name, tier, prices, sortOrder, isActive, isInSeason } = req.body || {};
    const row = await prisma.$transaction(async (tx) => {
      const topping = await tx.topping.update({
        where: { id },
        data: {
          ...(name !== undefined ? { name, slug: slugify(name) } : {}),
          ...(tier !== undefined ? { tier: Number(tier) } : {}),
          ...(sortOrder !== undefined ? { sortOrder: Number(sortOrder) } : {}),
          ...(isActive !== undefined ? { isActive } : {}),
          ...(isInSeason !== undefined ? { isInSeason: Boolean(isInSeason) } : {}),
        },
      });
      if (Array.isArray(prices)) {
        await tx.toppingPrice.deleteMany({ where: { toppingId: id } });
        if (prices.length) {
          await tx.toppingPrice.createMany({
            data: prices.map((p) => ({ toppingId: id, sizeLabel: p.sizeLabel, price: Number(p.price) })),
          });
        }
      }
      return topping;
    });
    const full = await prisma.topping.findUnique({ where: { id }, include: { prices: true } });
    res.json(full);
  })
);

app.delete(
  "/api/toppings/:id",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    await prisma.topping.delete({ where: { id: Number(req.params.id) } });
    res.json({ ok: true });
  })
);

// ---------------------------------------------------------------------- Bases
app.get(
  "/api/bases",
  asyncHandler(async (_req, res) => {
    const rows = await prisma.base.findMany({
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
      include: { prices: true, _count: { select: { items: true } } },
    });
    res.json(rows);
  })
);

app.post(
  "/api/bases",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const { name, description = null, prices = [], sortOrder = 0 } = req.body || {};
    if (!name) return res.status(400).json({ error: "name is required" });
    const row = await prisma.base.create({
      data: {
        name,
        slug: slugify(name),
        description,
        sortOrder: Number(sortOrder) || 0,
        prices: prices.length
          ? { create: prices.map((p) => ({ sizeLabel: p.sizeLabel, price: Number(p.price) })) }
          : undefined,
      },
      include: { prices: true },
    });
    res.status(201).json(row);
  })
);

app.put(
  "/api/bases/:id",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const { name, description, prices, sortOrder, isActive } = req.body || {};
    const row = await prisma.$transaction(async (tx) => {
      const base = await tx.base.update({
        where: { id },
        data: {
          ...(name !== undefined ? { name, slug: slugify(name) } : {}),
          ...(description !== undefined ? { description } : {}),
          ...(sortOrder !== undefined ? { sortOrder: Number(sortOrder) } : {}),
          ...(isActive !== undefined ? { isActive } : {}),
        },
      });
      if (Array.isArray(prices)) {
        await tx.basePrice.deleteMany({ where: { baseId: id } });
        if (prices.length) {
          await tx.basePrice.createMany({
            data: prices.map((p) => ({ baseId: id, sizeLabel: p.sizeLabel, price: Number(p.price) })),
          });
        }
      }
      return base;
    });
    const full = await prisma.base.findUnique({ where: { id }, include: { prices: true } });
    res.json(full);
  })
);

app.delete(
  "/api/bases/:id",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    await prisma.base.delete({ where: { id: Number(req.params.id) } });
    res.json({ ok: true });
  })
);

// ---------------------------------------------------------------- Pasta types
// Mirrors Bases: a named type with a price adjustment per size, linked to
// items. `applyToPastas` is an admin convenience that links the type to every
// item in the "pastas" category so the owner does not have to tick 11 items.
const PASTA_CATEGORY_SLUG = "pastas";

const linkPastaTypeToPastas = async (pastaTypeId) => {
  // Follow the category even if the owner renames it (the slug follows the
  // name on save), with a small fallback for singular "Pasta".
  const cat = await prisma.category.findFirst({
    where: { OR: [{ slug: PASTA_CATEGORY_SLUG }, { name: { in: ["Pastas", "Pasta"] } }, { name: { startsWith: "Pasta" } }] },
  });
  if (!cat) return 0;
  const items = await prisma.item.findMany({ where: { categoryId: cat.id }, select: { id: true } });
  if (!items.length) return 0;
  const existing = await prisma.itemPastaType.findMany({ where: { pastaTypeId }, select: { itemId: true } });
  const have = new Set(existing.map((x) => x.itemId));
  const rows = items.filter((i) => !have.has(i.id)).map((i) => ({ itemId: i.id, pastaTypeId }));
  if (rows.length) await prisma.itemPastaType.createMany({ data: rows });
  return rows.length;
};

app.get(
  "/api/pasta-types",
  asyncHandler(async (_req, res) => {
    const rows = await prisma.pastaType.findMany({
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
      include: { prices: true, _count: { select: { items: true } } },
    });
    res.json(rows);
  })
);

app.post(
  "/api/pasta-types",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const { name, description = null, prices = [], sortOrder = 0, isActive = true, applyToPastas = false } = req.body || {};
    if (!name?.trim()) return res.status(400).json({ error: "name is required" });
    const row = await prisma.pastaType.create({
      data: {
        name: name.trim(),
        slug: slugify(name),
        description,
        sortOrder: Number(sortOrder) || 0,
        isActive: isActive !== false,
        prices: Array.isArray(prices) && prices.length
          ? { create: prices.map((p) => ({ sizeLabel: String(p.sizeLabel).trim(), price: Number(p.price) || 0 })) }
          : undefined,
      },
      include: { prices: true, _count: { select: { items: true } } },
    });
    let linked = 0;
    if (applyToPastas) linked = await linkPastaTypeToPastas(row.id);
    res.status(201).json({ ...row, linked });
  })
);

app.put(
  "/api/pasta-types/:id",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const { name, description, prices, sortOrder, isActive, applyToPastas = false } = req.body || {};
    await prisma.$transaction(async (tx) => {
      await tx.pastaType.update({
        where: { id },
        data: {
          ...(name !== undefined ? { name: String(name).trim(), slug: slugify(name) } : {}),
          ...(description !== undefined ? { description } : {}),
          ...(sortOrder !== undefined ? { sortOrder: Number(sortOrder) || 0 } : {}),
          ...(isActive !== undefined ? { isActive: Boolean(isActive) } : {}),
        },
      });
      if (Array.isArray(prices)) {
        await tx.pastaTypePrice.deleteMany({ where: { pastaTypeId: id } });
        if (prices.length) {
          await tx.pastaTypePrice.createMany({
            data: prices.map((p) => ({ pastaTypeId: id, sizeLabel: String(p.sizeLabel).trim(), price: Number(p.price) || 0 })),
          });
        }
      }
    });
    let linked = 0;
    if (applyToPastas) linked = await linkPastaTypeToPastas(id);
    const full = await prisma.pastaType.findUnique({
      where: { id },
      include: { prices: true, _count: { select: { items: true } } },
    });
    res.json({ ...full, linked });
  })
);

app.delete(
  "/api/pasta-types/:id",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    await prisma.pastaType.delete({ where: { id: Number(req.params.id) } });
    res.json({ ok: true });
  })
);

// ---------------------------------------------------------------- Option sets
// Generic, reusable lists that replace the hard-coded Bases / PastaTypes UI.
// A set has flat-priced values and can be attached to any number of items.
const optionSetInclude = {
  values: { orderBy: [{ sortOrder: "asc" }, { name: "asc" }] },
  _count: { select: { items: true } },
};

const optionSetSlug = (name, sizeLabel) =>
  slugify(`${name}-${sizeLabel || "all"}`);

const cleanOptionValues = (values) =>
  (Array.isArray(values) ? values : [])
    .map((v) => ({
      name: String(v?.name || "").trim(),
      price: Number(v?.price) || 0,
      sortOrder: Number(v?.sortOrder) || 0,
      isActive: v?.isActive !== false,
    }))
    .filter((v) => v.name);

const linkOptionSetToCategory = async (optionSetId, categoryId) => {
  const cid = Number(categoryId);
  if (!cid) return 0;
  const items = await prisma.item.findMany({ where: { categoryId: cid }, select: { id: true } });
  if (!items.length) return 0;
  const existing = await prisma.itemOptionSet.findMany({ where: { optionSetId }, select: { itemId: true } });
  const have = new Set(existing.map((x) => x.itemId));
  const rows = items.filter((i) => !have.has(i.id)).map((i) => ({ itemId: i.id, optionSetId }));
  if (rows.length) await prisma.itemOptionSet.createMany({ data: rows });
  return rows.length;
};

app.get(
  "/api/option-sets",
  asyncHandler(async (_req, res) => {
    const rows = await prisma.optionSet.findMany({
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }, { sizeLabel: "asc" }],
      include: optionSetInclude,
    });
    res.json(rows);
  })
);

app.post(
  "/api/option-sets",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const { name, description = null, receiptName = null, sizeLabel = null, sortOrder = 0, isActive = true, values = [], applyToCategoryId = null } = req.body || {};
    if (!String(name || "").trim()) return res.status(400).json({ error: "name is required" });
    const size = sizeLabel ? String(sizeLabel).trim() : null;
    const row = await prisma.optionSet.create({
      data: {
        name: String(name).trim(),
        slug: optionSetSlug(name, size),
        description: description ? String(description).trim() : null,
        receiptName: receiptName ? String(receiptName).trim() : null,
        sizeLabel: size,
        sortOrder: Number(sortOrder) || 0,
        isActive: isActive !== false,
        values: cleanOptionValues(values).length ? { create: cleanOptionValues(values) } : undefined,
      },
      include: optionSetInclude,
    });
    const linked = applyToCategoryId ? await linkOptionSetToCategory(row.id, applyToCategoryId) : 0;
    res.status(201).json({ ...row, linked });
  })
);

app.put(
  "/api/option-sets/:id",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const { name, description, receiptName, sizeLabel, sortOrder, isActive, values, applyToCategoryId = null } = req.body || {};
    const existing = await prisma.optionSet.findUnique({ where: { id } });
    if (!existing) return res.status(404).json({ error: "option set not found" });
    const finalName = name !== undefined ? String(name).trim() : existing.name;
    const finalSize = sizeLabel !== undefined ? (sizeLabel ? String(sizeLabel).trim() : null) : existing.sizeLabel;
    if (!finalName) return res.status(400).json({ error: "name is required" });
    await prisma.$transaction(async (tx) => {
      await tx.optionSet.update({
        where: { id },
        data: {
          name: finalName,
          slug: optionSetSlug(finalName, finalSize),
          ...(description !== undefined ? { description: description ? String(description).trim() : null } : {}),
          ...(receiptName !== undefined ? { receiptName: receiptName ? String(receiptName).trim() : null } : {}),
          ...(sizeLabel !== undefined ? { sizeLabel: finalSize } : {}),
          ...(sortOrder !== undefined ? { sortOrder: Number(sortOrder) || 0 } : {}),
          ...(isActive !== undefined ? { isActive: Boolean(isActive) } : {}),
        },
      });
      if (Array.isArray(values)) {
        await tx.optionValue.deleteMany({ where: { optionSetId: id } });
        const clean = cleanOptionValues(values);
        if (clean.length) await tx.optionValue.createMany({ data: clean.map((v) => ({ ...v, optionSetId: id })) });
      }
    });
    const linked = applyToCategoryId ? await linkOptionSetToCategory(id, applyToCategoryId) : 0;
    const full = await prisma.optionSet.findUnique({ where: { id }, include: optionSetInclude });
    res.json({ ...full, linked });
  })
);

app.delete(
  "/api/option-sets/:id",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    await prisma.optionSet.delete({ where: { id: Number(req.params.id) } });
    res.json({ ok: true });
  })
);

// --------------------------------------------------------- PayGate callbacks
app.post(
  "/paygate/notify",
  asyncHandler(async (req, res) => {
    const params = paygateParamsFromRequest(req);
    const outcome = await applyPaygateResult({
      params,
      rawBody: req.rawBody || params.toString(),
      source: "notify",
    });
    if (outcome.reason) console.warn(`[paygate] notify rejected: ${outcome.reason}`);
    // PayWeb3 requires a bare "OK" reply to acknowledge the notification.
    res.type("text/plain").send("OK");
  })
);

app.post("/paygate/return", asyncHandler(paygateReturn));
app.get("/paygate/return", asyncHandler(paygateReturn));

async function paygateReturn(req, res) {
  const params = paygateParamsFromRequest(req);
  const outcome = await applyPaygateResult({ params, source: "return" });
  if (!outcome.ok) {
    console.warn(`[paygate] return rejected: ${outcome.reason}`);
    return renderPaymentResult(res, {
      approved: false,
      resultDesc: "We could not verify this payment. Your order was not charged.",
      orderId: params.get("REFERENCE") || params.get("PAY_REQUEST_ID") || "?",
      amountCents: 0,
    });
  }
  renderPaymentResult(res, {
    approved: outcome.approved,
    pending: outcome.pending,
    resultCode: outcome.order.resultCode,
    resultDesc: outcome.order.resultDesc,
    orderId: outcome.order.id,
    amountCents: Math.round(Number(outcome.order.grandTotal ?? outcome.order.total) * 100),
    ref: outcome.order.payRef,
  });
}

// ---------------------------------------------------------------------- Stats
app.get(
  "/api/stats",
  asyncHandler(async (_req, res) => {
    const [items, toppings, bases, pastaTypes, optionSets, categories, links, customers, orders, orderItems, specials, contact, coupons, orderStatusEvents] = await Promise.all([
      prisma.item.count(),
      prisma.topping.count(),
      prisma.base.count(),
      prisma.pastaType.count(),
      prisma.optionSet.count(),
      prisma.category.count(),
      prisma.itemTopping.count(),
      prisma.customer.count(),
      prisma.order.count(),
      prisma.orderItem.count(),
      prisma.special.count(),
      prisma.contactMessage.count(),
      prisma.coupon.count(),
      prisma.orderStatusEvent.count(),
    ]);
    res.json({
      items,
      toppings,
      bases,
      pastaTypes,
      optionSets,
      categories,
      links,
      customers,
      orders,
      orderItems,
      specials,
      contact,
      coupons,
      orderStatusEvents,
    });
  })
);

const HOST = process.env.HOST || "0.0.0.0";
const UNPAID_ORDER_TIMEOUT_MS = 30 * 60 * 1000;

// Unpaid online orders are invisible to the queue and are cancelled after
// 30 minutes. A late PayGate approval still re-queues the order (see
// applyPaygateResult) so a real payment is never lost.
const expireUnpaidOrders = async () => {
  const cutoff = new Date(Date.now() - UNPAID_ORDER_TIMEOUT_MS);
  const stale = await prisma.order.findMany({
    where: {
      createdAt: { lt: cutoff },
      paymentMethod: { in: ["paygate", "payfast"] },
      paymentStatus: { not: "paid" },
      status: { in: ["awaiting_payment", "placed"] },
    },
    select: { id: true },
  });
  let changed = 0;
  for (const { id } of stale) {
    const result = await serializePaymentWrite(() => prisma.$transaction(async (tx) => {
      const fresh = await tx.order.findUnique({ where: { id } });
      if (!fresh || !["awaiting_payment", "placed"].includes(fresh.status)) return null;
      if (fresh.paymentStatus === "paid") {
        if (fresh.status === "awaiting_payment") {
          await tx.order.update({ where: { id }, data: { status: "placed" } });
          await tx.orderStatusEvent.create({ data: { orderId: id, status: "placed", note: "Payment confirmed" } });
        }
        return "placed";
      }
      await tx.order.update({
        where: { id },
        data: {
          status: "cancelled",
          paymentStatus: "failed",
          resultDesc: fresh.resultDesc || "Payment not received within 30 minutes.",
        },
      });
      await tx.orderStatusEvent.create({
        data: { orderId: id, status: "cancelled", note: "Payment not received within 30 minutes" },
      });
      return "cancelled";
    }));
    if (result) changed += 1;
  }
  if (changed) console.log(`[paygate] expired ${changed} unpaid order(s)`);
  return changed;
};

const publicOriginIsHttps = /^https:\/\//i.test(PUBLIC_ORIGIN) && !/localhost|127\.0\.0\.1/i.test(PUBLIC_ORIGIN);
app.listen(PORT, HOST, () => {
  console.log(`Beluchis menu admin running at http://${HOST}:${PORT}`);
  if (PAYGATE_ENABLED) {
    console.log(`[paygate] enabled (${PAYGATE_ENDPOINT})`);
    if (!publicOriginIsHttps) {
      console.warn("[paygate] PUBLIC_BASE_URL is not a public HTTPS origin; PayGate return/notify callbacks will not work.");
    }
  } else {
    console.log("[paygate] disabled (PAYGATE_ID / PAYGATE_KEY not set)");
  }
  if (PAYFAST_ENABLED) {
    console.log(`[payfast] legacy fallback enabled (${PAYFAST_ENDPOINT})`);
    if (!PAYFAST_PASSPHRASE) {
      console.warn("[payfast] PAYFAST_PASSPHRASE is empty; if the PayFast dashboard has a salt passphrase, signatures will be rejected.");
    }
    if (!publicOriginIsHttps) {
      console.warn("[payfast] PUBLIC_BASE_URL is not a public HTTPS origin; PayFast return/notify callbacks will not work.");
    }
  } else {
    console.log("[payfast] disabled (PAYFAST_ID / PAYFAST_KEY not set)");
  }
  expireUnpaidOrders().catch((err) => console.error(`[paygate] expiry sweep failed: ${err.message}`));
  const expiryTimer = setInterval(() => {
    expireUnpaidOrders().catch((err) => console.error(`[paygate] expiry sweep failed: ${err.message}`));
  }, 60_000);
  expiryTimer.unref?.();
});
