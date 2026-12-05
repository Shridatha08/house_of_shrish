import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { getDb, saveResetSnapshot } from './db.js';
import { notifyAdmins, notifyAllCustomers, notifyOrder, notifyUser, pushDiagnostics, registerDeviceToken, removeDeviceToken } from './push.js';

const app = express();
const PORT = process.env.PORT || 4000;
// On Render, X-Forwarded-For arrives as "<client-supplied>, <client>, <Cloudflare>,
// <Render LB>", so the real client is 3 hops back. Trusting fewer puts every
// customer in one rate-limit bucket; trusting more lets clients spoof their IP.
// Render sets RENDER=true on its services.
if (process.env.RENDER) app.set('trust proxy', 3);

// Default receiving UPI ID; the admin can change it under Settings.
const DEFAULT_UPI_ID = 'houseofshrish@ybl';
const UPI_ID_PATTERN = /^[a-zA-Z0-9._-]{2,256}@[a-zA-Z][a-zA-Z0-9]{1,63}$/;
const MERCHANT_NAME = 'House of Shrish';

// Optional self-hosted YouPI-PG V2 gateway (https://github.com/youpi-pg/YouPI-PG).
// Offered to customers only when the gateway URL, merchant ID and webhook
// secret are all set AND the admin has switched online payment on in Settings;
// the manual "I've paid" flow keeps working either way. An observed or reconciled
// UPI payment only moves the order to payment_review with the UTR attached —
// an admin still approves it.
const YOUPI_API_URL = (process.env.YOUPI_API_URL || '').replace(/\/+$/, '');
const YOUPI_MERCHANT_ID = process.env.YOUPI_MERCHANT_ID || '';
const YOUPI_WEBHOOK_SECRET = process.env.YOUPI_WEBHOOK_SECRET || '';
const YOUPI_CONFIGURED = Boolean(YOUPI_API_URL && YOUPI_MERCHANT_ID && YOUPI_WEBHOOK_SECRET);
// The gateway retries a failed delivery for up to an hour with the original
// timestamp, so the freshness window has to outlast that (and a cold start).
const YOUPI_WEBHOOK_MAX_AGE_MS = 2 * 60 * 60 * 1000;
const PUBLIC_SITE_URL = (process.env.PUBLIC_SITE_URL || 'https://house-of-shrish.vercel.app').replace(/\/+$/, '');
const YOUPI_ORDER_PREFIX = 'HOS-';

// Malleshpalya kitchen. Override with env vars to set an exact rooftop pin.
const KITCHEN_LAT = Number(process.env.KITCHEN_LAT ?? 12.9744129);
const KITCHEN_LNG = Number(process.env.KITCHEN_LNG ?? 77.6743533);
const DELIVERY_RADIUS_KM = Number(process.env.DELIVERY_RADIUS_KM ?? 5);
// Ladoos reach beyond the meal radius. Distance from the kitchen picks the
// charge: free up to 5 km, then ₹49 up to 10 km, then ₹99. Meals deliver free.
const LADOO_DELIVERY_TIERS = [
  { upToKm: 5, charge: 0 },
  { upToKm: 10, charge: 49 },
  { upToKm: null, charge: 99 }
];
const LADOO_DELIVERY_CHARGE = LADOO_DELIVERY_TIERS.at(-1).charge;

// What goes into each meal box. "daily" dishes come from the admin's weekly menu.
const MEAL_BOX_CONTENTS = [
  { label: 'Royal Nourish Box', fixedItems: ['3 Roti', 'Curd', 'Vegetable/Fruit Salad'], dailyItems: ['curry', 'rice'] },
  { label: 'Chapati Nourish Box', fixedItems: ['3 Roti', 'Vegetable/Fruit Salad'], dailyItems: ['curry'] },
  { label: 'Rice Nourish Box', fixedItems: ['Vegetable/Fruit Salad'], dailyItems: ['curry', 'rice'] }
];
const WEEKLY_MENU_DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const WEEKLY_MENU_DISH_MAX = 60;

// Always returns every day and service, so clients never see a partial menu.
function normalizeWeeklyMenu(raw) {
  const dish = (value) => (typeof value === 'string' ? value.trim().slice(0, WEEKLY_MENU_DISH_MAX) : '');
  return Object.fromEntries(WEEKLY_MENU_DAYS.map((day) => [day, Object.fromEntries(['lunch', 'dinner'].map((service) => {
    const entry = raw?.[day]?.[service];
    return [service, { curry: dish(entry?.curry), rice: dish(entry?.rice) }];
  }))]));
}

function ladooDeliveryCharge(distanceKm) {
  return LADOO_DELIVERY_TIERS.find((tier) => tier.upToKm === null || distanceKm <= tier.upToKm).charge;
}
const OUT_OF_RANGE_MESSAGE = 'Sorry Unavailable in your area. We are working to deliver soon!';
const ADMIN_KEY = process.env.ADMIN_KEY;
if (!ADMIN_KEY) throw new Error('ADMIN_KEY environment variable is required.');
const ADMIN_KEY_DIGEST = crypto.createHash('sha256').update(ADMIN_KEY).digest();
// Compares digests so the check takes the same time whatever the guess.
function isAdmin(req) {
  const supplied = crypto.createHash('sha256').update(String(req.headers['x-admin-key'] ?? '')).digest();
  return crypto.timingSafeEqual(supplied, ADMIN_KEY_DIGEST);
}

const GSTIN = '29LXJPS8316L1ZC';
// SAC 9963: accommodation, food and beverage services (restaurant service).
const RESTAURANT_HSN = '9963';
const CGST_RATE = 2.5;
const SGST_RATE = 2.5;

// Business details shown on invoices.
const BUSINESS = {
  name: 'House of Shrish',
  address: 'Bengaluru, Karnataka, India',
  gstin: GSTIN,
  state: 'Karnataka',
  stateCode: '29'
};

// Menu prices are exclusive of GST. Worked in whole paise so every client that
// repeats this arithmetic lands on the same figures. The bill is rounded up to
// the next whole rupee and the difference shown as a round-off line.
function gstBreakdown(taxableValue) {
  const basePaise = Math.round(Number(taxableValue) * 100);
  const cgstPaise = Math.round((basePaise * CGST_RATE) / 100);
  const sgstPaise = Math.round((basePaise * SGST_RATE) / 100);
  const grossPaise = basePaise + cgstPaise + sgstPaise;
  const totalPaise = Math.ceil(grossPaise / 100) * 100;
  return {
    taxableValue: basePaise / 100,
    cgst: cgstPaise / 100,
    sgst: sgstPaise / 100,
    roundOff: (totalPaise - grossPaise) / 100,
    total: totalPaise / 100
  };
}

function istDateParts(date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(date);
  const part = (type) => parts.find((value) => value.type === type).value;
  return { dd: part('day'), mm: part('month'), yyyy: part('year') };
}

// Tax invoices are numbered DDMMYYYY_NN by IST issue date, consecutively and
// only once payment is verified, so unpaid or cancelled orders leave no gaps.
// Orders billed before GST was charged keep their original plain invoice.
function issueInvoice(data, order, at = new Date()) {
  if (order.invoiceNumber || order.taxableValue === undefined) return;
  const { dd, mm, yyyy } = istDateParts(at);
  const day = `${dd}${mm}${yyyy}`;
  data.invoiceCounters ||= [];
  let counter = data.invoiceCounters.find((entry) => entry.id === day);
  if (!counter) {
    counter = { id: day, last: 0 };
    data.invoiceCounters.push(counter);
  }
  counter.last += 1;
  order.invoiceNumber = `${day}_${pad(counter.last)}`;
  order.invoiceDate = at.toISOString();
}

function pad(n, len = 2) {
  return String(n).padStart(len, '0');
}

// Builds an order number like #31082026-01, using a sequence that resets each day.
function buildOrderNumber(date, dailySequence) {
  const dd = pad(date.getUTCDate());
  const mm = pad(date.getUTCMonth() + 1);
  const yyyy = date.getUTCFullYear();
  return `${dd}${mm}${yyyy}-${pad(dailySequence)}`;
}

app.use(cors());

function youpiSignature(bytes) {
  return 'sha256=' + crypto.createHmac('sha256', YOUPI_WEBHOOK_SECRET).update(bytes).digest('hex');
}

function sameSignature(given, expected) {
  return given.length === expected.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

// POST /api/payments/youpi/webhook - signed payment outcome from the YouPI gateway.
// Registered before express.json() because the HMAC covers the raw bytes.
// Stays live while the admin toggle is off, so a payment started just before
// it was switched off still reaches the admin.
app.post('/api/payments/youpi/webhook', express.raw({ type: () => true, limit: '64kb' }), async (req, res) => {
  if (!YOUPI_CONFIGURED) return res.status(404).json({ error: 'Not found.' });
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  // The V2 signature binds the delivery timestamp, so a captured delivery
  // cannot be replayed once it falls outside the freshness window.
  const timestamp = String(req.headers['x-gateway-timestamp'] || '');
  const signature = String(req.headers['x-gateway-signature-v2'] || '');
  if (!/^\d{1,16}$/.test(timestamp) || !sameSignature(signature, youpiSignature(Buffer.concat([Buffer.from(`${timestamp}.`), raw])))) {
    return res.status(401).json({ error: 'Invalid webhook signature.' });
  }
  const age = Date.now() - Number(timestamp);
  if (age > YOUPI_WEBHOOK_MAX_AGE_MS || age < -5 * 60 * 1000) {
    return res.status(401).json({ error: 'Stale webhook delivery.' });
  }
  let payload;
  try {
    payload = JSON.parse(raw.toString('utf8'));
  } catch {
    return res.status(400).json({ error: 'Invalid JSON.' });
  }

  // Anything this server cannot act on is still acknowledged, so the gateway
  // does not keep retrying it.
  const ignore = (reason) => res.json({ received: true, ignored: reason });
  const duplicate = () => res.json({ received: true, duplicate: true });
  // SUCCESS is the gateway's cash/counter outcome, never money received over UPI.
  const event = String(payload.event || '');
  if (!['OBSERVED_SUCCESS', 'RECONCILED', 'MANUAL_REVIEW'].includes(event)) return ignore('event');
  if ((payload.method || 'UPI') !== 'UPI') return ignore('method');
  if (event === 'RECONCILED' && payload.settlementState !== 'RECONCILED') return ignore('settlement');
  const ref = String(payload.orderId || '');
  if (!ref.startsWith(YOUPI_ORDER_PREFIX)) return ignore('order');
  const orderId = Number(ref.slice(YOUPI_ORDER_PREFIX.length));

  const db = await getDb();
  const order = db.data.orders.find((o) => o.id === orderId);
  if (!order?.youpi?.paymentIds?.includes(payload.paymentId)) return ignore('order');
  const youpi = order.youpi;
  // The delivery ID is stable across retries, so it catches a redelivery the
  // order state alone would not (a repeated manual-review alert, say).
  const deliveryId = String(payload.deliveryId || req.headers['x-gateway-delivery-id'] || '').slice(0, 64);
  if (deliveryId && youpi.deliveryIds?.includes(deliveryId)) return duplicate();
  const remember = () => {
    if (deliveryId) youpi.deliveryIds = [...(youpi.deliveryIds || []), deliveryId].slice(-20);
  };

  const nowIso = new Date().toISOString();
  const utr = String(payload.utr || '').slice(0, 32);
  const alert = (title, body) => notifyAdmins(db, {
    title,
    body,
    data: { type: 'payment_review', orderId: order.id, orderNumber: order.orderNumber }
  });

  if (event === 'MANUAL_REVIEW') {
    if (youpi.manualReview?.paymentId === payload.paymentId) return duplicate();
    youpi.manualReview = { paymentId: payload.paymentId, utr, at: nowIso };
    remember();
    await db.write();
    await alert(
      'UPI payment needs manual review',
      `#${order.orderNumber} · ₹${order.total}${utr ? ` · UTR ${utr}` : ''} · the gateway could not match this payment with certainty. Check your bank before approving.`
    );
    return res.json({ received: true, manualReview: true });
  }

  // A reconciliation may follow an observation; nothing outranks it. A recorded
  // amount mismatch is kept for the admin but never blocks a correct payment.
  if (youpi.status === 'RECONCILED') return duplicate();
  if (event === 'OBSERVED_SUCCESS' && youpi.status === 'OBSERVED') return duplicate();

  const expectedPaise = Math.round(Number(order.total) * 100);
  if (Number(payload.amountPaise) !== expectedPaise) {
    const seen = youpi.mismatch;
    if (seen?.paymentId === payload.paymentId && seen.amountPaise === Number(payload.amountPaise) && seen.event === event) return duplicate();
    youpi.mismatch = { event, paymentId: payload.paymentId, amountPaise: Number(payload.amountPaise), utr, at: nowIso };
    remember();
    await db.write();
    await alert(
      'UPI amount mismatch',
      `#${order.orderNumber} expected ₹${order.total} but the gateway saw ₹${payload.amount}${utr ? ` (UTR ${utr})` : ''}. Check manually.`
    );
    return res.json({ received: true, mismatch: true });
  }

  const reconciled = event === 'RECONCILED';
  const firstSighting = !youpi.status;
  Object.assign(youpi, {
    status: reconciled ? 'RECONCILED' : 'OBSERVED',
    paymentId: payload.paymentId,
    utr: utr || youpi.utr || '',
    verificationLevel: Number(payload.verificationLevel) || youpi.verificationLevel || 0,
    receivedAt: youpi.receivedAt || nowIso,
    ...(reconciled ? { reconciledAt: nowIso } : {})
  });
  remember();
  const lapsed = order.status === 'pending_payment' && !reservesStock(order);
  const unexpected = !['pending_payment', 'payment_review'].includes(order.status);
  if (order.status === 'pending_payment') {
    order.status = 'payment_review';
    order.paymentStatus = 'awaiting_verification';
    order.paymentSubmittedAt = nowIso;
  }
  await db.write();

  const reference = youpi.utr ? ` · UTR ${youpi.utr}` : '';
  if (!firstSighting) {
    await alert(
      'UPI payment reconciled',
      `#${order.orderNumber} · ₹${order.total}${reference} · matched your bank statement${order.status === 'payment_review' ? ', safe to approve' : ` · order is ${order.status.replaceAll('_', ' ')}`}`
    );
    return res.json({ received: true });
  }
  const note = order.cancelReason === PAYMENT_TIMEOUT_REASON ? ' · arrived after the order timed out and was cancelled, refund or contact the customer'
    : unexpected ? ` · arrived for a ${order.status.replaceAll('_', ' ')} order`
      : lapsed ? ' · arrived after the 30-minute window, check stock'
        : reconciled ? ' · matched your bank statement, approve to confirm'
          : ' · auto-detected, check your bank and approve to confirm';
  await alert(
    unexpected || lapsed ? 'UPI payment needs attention' : 'UPI payment received',
    `#${order.orderNumber} · ₹${order.total} · ${order.customer.name}${reference}${note}`
  );
  res.json({ received: true });
});

app.use(express.json());

const rateLimitBuckets = new Map();
function rateLimit({ windowMs, max, key = (req) => req.ip }) {
  return (req, res, next) => {
    const bucketKey = `${key(req)}:${req.baseUrl || req.path}`;
    const now = Date.now();
    if (rateLimitBuckets.size > 1000) {
      for (const [storedKey, value] of rateLimitBuckets) if (value.resetAt <= now) rateLimitBuckets.delete(storedKey);
    }
    const bucket = rateLimitBuckets.get(bucketKey);
    if (!bucket || bucket.resetAt <= now) {
      rateLimitBuckets.set(bucketKey, { count: 1, resetAt: now + windowMs });
      return next();
    }
    bucket.count += 1;
    if (bucket.count > max) {
      res.set('Retry-After', Math.ceil((bucket.resetAt - now) / 1000));
      return res.status(429).json({ error: 'Too many attempts. Please try again later.' });
    }
    next();
  };
}

app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Content-Security-Policy': "default-src 'self' https:; img-src 'self' data: https:; style-src 'self' 'unsafe-inline' https:; script-src 'self' 'unsafe-inline' https:; connect-src 'self' https:; frame-ancestors 'none'"
  });
  next();
});

const authRateLimit = rateLimit({ windowMs: 15 * 60 * 1000, max: 10 });

// Caps wrong admin-key guesses per address. Requests with the right key are
// not counted: the console loads several lists at once, so counting them locked
// the admin out of their own console. Once an address is blocked even the
// right key is refused, so the lockout cannot be used to test guesses.
function adminKeyLimit({ windowMs, maxFailures }) {
  const failures = new Map();
  return (req, res, next) => {
    const now = Date.now();
    let bucket = failures.get(req.ip);
    if (bucket && bucket.resetAt <= now) {
      failures.delete(req.ip);
      bucket = undefined;
    }
    if (bucket && bucket.count >= maxFailures) {
      res.set('Retry-After', Math.ceil((bucket.resetAt - now) / 1000));
      return res.status(429).json({ error: 'Too many attempts. Please try again later.' });
    }
    if (!isAdmin(req)) {
      if (failures.size > 1000) {
        for (const [ip, value] of failures) if (value.resetAt <= now) failures.delete(ip);
      }
      if (bucket) bucket.count += 1;
      else failures.set(req.ip, { count: 1, resetAt: now + windowMs });
    }
    next();
  };
}
const adminRateLimit = adminKeyLimit({ windowMs: 15 * 60 * 1000, maxFailures: 10 });
// Deliberately loose: Indian mobile carriers put many real customers behind one
// NAT address, so this is only a backstop against a flood. The per-customer cap
// on unsettled orders is what actually protects kitchen capacity.
const orderRateLimit = rateLimit({ windowMs: 15 * 60 * 1000, max: 20 });
const feedbackRateLimit = rateLimit({ windowMs: 60 * 60 * 1000, max: 10 });
const FEEDBACK_TYPES = ['suggestion', 'praise', 'complaint'];
// An unpaid order holds a meal slot, so a handful of them can exhaust the day's
// capacity and lock out paying customers.
const MAX_UNSETTLED_ORDERS = Number(process.env.MAX_UNSETTLED_ORDERS ?? 3);
app.use('/api/admin', adminRateLimit);

async function getUserFromToken(db, req) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return null;
  const session = db.data.sessions.find((s) => s.token === token);
  if (!session) return null;
  if (!session.createdAt || Date.now() - new Date(session.createdAt).getTime() >= 30 * 24 * 60 * 60 * 1000) return null;
  return db.data.users.find((u) => u.id === session.userId) || null;
}

// Built from the customer's first name so it is easy to say out loud, with a
// numeric tail for uniqueness. Assigned once and then never changes, because a
// code that has already been shared has to keep working.
function buildReferralCode(name, taken) {
  const base = String(name || '')
    .trim()
    .split(/\s+/)[0]
    .toUpperCase()
    .replace(/[^A-Z]/g, '')
    .slice(0, 8) || 'SHRISH';
  for (let attempt = 0; attempt < 50; attempt++) {
    const suffix = String(crypto.randomInt(0, 10000)).padStart(4, '0');
    const code = `${base}${suffix}`;
    if (!taken.has(code)) return code;
  }
  return `${base}${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}

function ensureReferralCode(data, user) {
  if (user.referralCode) return user.referralCode;
  const taken = new Set(data.users.map((entry) => entry.referralCode).filter(Boolean));
  user.referralCode = buildReferralCode(user.name, taken);
  return user.referralCode;
}

const REFERRAL_REWARD = Number(process.env.REFERRAL_REWARD ?? 50);

// Every change to a balance is written to the ledger first, so the balance can
// always be explained and audited against real money owed.
function recordWallet(data, userId, amount, reason, meta = {}) {
  const user = data.users.find((entry) => entry.id === userId);
  if (!user) return null;
  data.walletEntries ||= [];
  const balance = Number(user.walletBalance || 0) + amount;
  user.walletBalance = Number(balance.toFixed(2));
  const entry = {
    id: crypto.randomBytes(8).toString('hex'),
    userId,
    amount,
    reason,
    balanceAfter: user.walletBalance,
    createdAt: new Date().toISOString(),
    ...meta
  };
  data.walletEntries.push(entry);
  return entry;
}

// Paid out once the referred customer's first order is actually verified, not
// at sign-up: registration takes an unverified phone number, so crediting
// earlier would pay out for accounts that never buy anything.
async function settleReferral(db, order) {
  if (!order.userId) return;
  const friend = db.data.users.find((entry) => entry.id === order.userId);
  if (!friend || !friend.referredBy || friend.referralRewardedAt) return;

  const referrer = db.data.users.find((entry) => entry.id === friend.referredBy);
  if (!referrer) return;

  friend.referralRewardedAt = new Date().toISOString();
  recordWallet(db.data, friend.id, REFERRAL_REWARD, 'referral_joined', { orderId: order.id, referrerId: referrer.id });
  recordWallet(db.data, referrer.id, REFERRAL_REWARD, 'referral_reward', { orderId: order.id, friendId: friend.id });

  await notifyUser(db, referrer.id, {
    title: `₹${REFERRAL_REWARD} added to your wallet`,
    body: `${friend.name.split(' ')[0]} placed their first order with your referral code. Use it on your next order.`,
    data: { type: 'wallet_credit', amount: String(REFERRAL_REWARD) }
  });
  await notifyUser(db, friend.id, {
    title: `₹${REFERRAL_REWARD} added to your wallet`,
    body: 'Thanks for joining with a referral code. Use your credit on your next order.',
    data: { type: 'wallet_credit', amount: String(REFERRAL_REWARD) }
  });
}

// Credit spent on an order the customer never received belongs back in their
// wallet, and must only be returned once.
function returnWalletCredit(data, order) {
  if (!order.userId || !(order.walletApplied > 0) || order.walletReturnedAt) return;
  order.walletReturnedAt = new Date().toISOString();
  recordWallet(data, order.userId, order.walletApplied, 'order_cancelled', { orderId: order.id });
}

// A cancelled or refunded order is not a purchase, so the referral it paid out
// is taken back from both sides. Without this, unverified sign-ups could order,
// collect the reward, cancel for a refund and keep the credit. Never drives a
// balance below zero, and lets a later genuine order earn the reward again.
function reverseReferral(data, order) {
  const credits = (data.walletEntries || []).filter((entry) =>
    entry.orderId === order.id && !entry.reversedAt &&
    (entry.reason === 'referral_joined' || entry.reason === 'referral_reward'));
  if (credits.length === 0) return;
  const reversedAt = new Date().toISOString();
  for (const credit of credits) {
    credit.reversedAt = reversedAt;
    const holder = data.users.find((entry) => entry.id === credit.userId);
    const amount = Math.min(credit.amount, Math.max(0, Number(holder?.walletBalance || 0)));
    if (amount > 0) recordWallet(data, credit.userId, -amount, 'referral_reversed', { orderId: order.id });
  }
  const friend = data.users.find((entry) => entry.id === order.userId);
  if (friend) delete friend.referralRewardedAt;
}

function publicUser(user) {
  return {
    id: user.id,
    name: user.name,
    phone: user.phone,
    address: user.address || '',
    flatNumber: user.flatNumber || '',
    pincode: user.pincode || '',
    referralCode: user.referralCode || '',
    walletBalance: Number(user.walletBalance || 0),
    lat: typeof user.lat === 'number' ? user.lat : null,
    lng: typeof user.lng === 'number' ? user.lng : null
  };
}

// Coordinates are optional everywhere; absent is valid, malformed is not.
function readCoordinates(source) {
  const lat = source?.lat;
  const lng = source?.lng;
  if (lat === undefined || lat === null || lng === undefined || lng === null) {
    return { ok: true, lat: null, lng: null };
  }
  if (!Number.isFinite(lat) || Math.abs(lat) > 90 || !Number.isFinite(lng) || Math.abs(lng) > 180) {
    return { ok: false };
  }
  return { ok: true, lat, lng };
}

// Great-circle distance in km.
function distanceFromKitchenKm(lat, lng) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const earthRadiusKm = 6371;
  const dLat = toRad(lat - KITCHEN_LAT);
  const dLng = toRad(lng - KITCHEN_LNG);
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(KITCHEN_LAT)) * Math.cos(toRad(lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * earthRadiusKm * Math.asin(Math.min(1, Math.sqrt(a)));
}

// Meals are range-limited; sweets can go beyond the radius, with a fee for ladoos.
function requiresLocalDelivery(menuItem) {
  return menuItem?.category === 'Pure Veg Meals';
}

function isDryFruitsLadoo(menuItem) {
  return menuItem?.name.trim().toLowerCase() === 'dry fruits ladoo';
}

const SWEETS_DELIVERED = 'Your box of homemade goodness has been delivered! Enjoy the rich, healthy crunch.';

function mealDelivered(what = 'meal') {
  return `Your protein-packed healthy ${what} has been delivered. Time to fuel up!`;
}

// A box of sweets is a gift, not lunch, so it gets its own sign-off.
function isSweetsOnlyOrder(data, order) {
  const items = order?.items || [];
  if (!items.length) return false;
  const menuById = new Map((data.menu || []).map((item) => [item.id, item]));
  return items.every((item) => menuById.get(item.id)?.category === 'Artisanal Sweets');
}

function deliveredNote(data, order) {
  return isSweetsOnlyOrder(data, order) ? SWEETS_DELIVERED : mealDelivered();
}

function getDriverFromToken(data, req) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return null;
  const session = (data.driverSessions || []).find((entry) => entry.token === token);
  if (!session) return null;
  if (Date.now() - new Date(session.createdAt).getTime() >= 30 * 24 * 60 * 60 * 1000) return null;
  const driver = (data.drivers || []).find((entry) => entry.id === session.driverId);
  return driver && driver.active !== false ? driver : null;
}

function publicDriver(driver) {
  return { id: driver.id, name: driver.name, phone: driver.phone, active: driver.active !== false };
}

function distanceBetweenKm(a, b) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const earthRadiusKm = 6371;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * earthRadiusKm * Math.asin(Math.min(1, Math.sqrt(h)));
}

/// Nearest-neighbour from the kitchen, then 2-opt to undo the crossings that
/// greedy ordering leaves behind. Exact TSP is unnecessary at this size.
function optimiseRoute(stops, origin = { lat: KITCHEN_LAT, lng: KITCHEN_LNG }) {
  const located = stops.filter((stop) => stop.lat !== null && stop.lng !== null);
  const unlocated = stops.filter((stop) => stop.lat === null || stop.lng === null);

  const remaining = [...located];
  const route = [];
  let cursor = origin;
  while (remaining.length > 0) {
    let best = 0;
    let bestDistance = Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const d = distanceBetweenKm(cursor, remaining[i]);
      if (d < bestDistance) {
        bestDistance = d;
        best = i;
      }
    }
    cursor = remaining[best];
    route.push(remaining.splice(best, 1)[0]);
  }

  const legLength = (list) => {
    let total = 0;
    let from = origin;
    for (const stop of list) {
      total += distanceBetweenKm(from, stop);
      from = stop;
    }
    return total;
  };

  let improved = true;
  let guard = 0;
  while (improved && guard++ < 50) {
    improved = false;
    for (let i = 0; i < route.length - 1; i++) {
      for (let j = i + 1; j < route.length; j++) {
        const candidate = [...route];
        candidate.splice(i, j - i + 1, ...route.slice(i, j + 1).reverse());
        if (legLength(candidate) < legLength(route) - 1e-9) {
          route.splice(0, route.length, ...candidate);
          improved = true;
        }
      }
    }
  }

  // Stops without coordinates cannot be sequenced, so they go last.
  let from = origin;
  const sequenced = route.map((stop, index) => {
    const legKm = distanceBetweenKm(from, stop);
    from = stop;
    return { ...stop, sequence: index + 1, legKm: Number(legKm.toFixed(2)) };
  });
  return [
    ...sequenced,
    ...unlocated.map((stop, index) => ({ ...stop, sequence: sequenced.length + index + 1, legKm: null }))
  ];
}

// Everything the kitchen owes a customer today: one-off orders plus the day's
// subscription meals, which are delivered without an order being placed.
function buildRunStops(data, today) {
  const usersById = new Map(data.users.map((entry) => [entry.id, entry]));
  const menuById = new Map(data.menu.map((item) => [item.id, item]));
  const isSweet = (item) => menuById.get(item.id)?.category === 'Artisanal Sweets';
  const stops = [];

  for (const order of data.orders) {
    const scheduled = order.scheduledDate || businessDate(order.createdAt);
    if (scheduled !== today) continue;
    if (!['paid', 'preparing', 'out_for_delivery'].includes(order.status)) continue;
    if (paymentStatus(order) !== 'verified') continue;
    const services = order.mealServices?.length
      ? order.mealServices
      : mealServiceSlots(order.mealService);
    for (const service of services.length ? services : [null]) {
      const multipleServices = services.length > 1;
      const delivered = multipleServices
        ? (order.deliveredServices || []).includes(service)
        : order.status === 'delivered';
      const outForDelivery = multipleServices
        ? (order.outForDeliveryServices || []).includes(service)
        : order.status === 'out_for_delivery';
      const items = multipleServices
        ? order.items.filter((item) => {
            if (item.mealService === 'both' || item.mealService === service) return true;
            if (item.mealService) return false;
            const menuItem = menuById.get(item.id);
            const isMeal = menuItem?.category === 'Pure Veg Meals' &&
              !isMealPlan(menuItem.name);
            return !isMeal && service === services[0];
          })
        : order.items;
      stops.push({
        kind: 'order',
        id: multipleServices ? `${order.id}:${service}` : String(order.id),
        reference: `#${order.orderNumber}`,
        customerName: order.customer.name,
        customerPhone: order.customer.phone,
        address: order.customer.address,
        flatNumber: order.customer.flatNumber || '',
        pincode: order.customer.pincode || '',
        lat: order.customer.lat ?? null,
        lng: order.customer.lng ?? null,
        items: items.map((item) => `${item.quantity}× ${item.name}`),
        // Each service gets its own stop when one order spans lunch and dinner.
        group: service || (order.items.every(isSweet) ? 'sweets' : 'other'),
        status: delivered ? 'delivered' : outForDelivery ? 'out_for_delivery' : order.status,
        stage: delivered ? 'delivered' : outForDelivery ? 'out_for_delivery' : 'pending',
        delivered
      });
    }
  }

  for (const subscription of data.subscriptions) {
    if (!subscriptionInService(subscription, data)) continue;
    const schedule = buildSubscriptionSchedule(subscription, subscriptionHolidays(data));
    const dueToday = schedule.schedule.filter((entry) => entry.date === today && entry.status !== 'skipped');
    if (dueToday.length === 0) continue;
    const customer = usersById.get(subscription.userId);
    if (!customer) continue;
    const deliveredMeals = subscription.deliveredMeals || [];
    const enRoute = subscription.outForDeliveryMeals || [];
    for (const meal of dueToday) {
      const alreadyDelivered = deliveredMeals.some((entry) => entry.date === meal.date && entry.meal === meal.meal);
      const alreadyOut = enRoute.some((entry) => entry.date === meal.date && entry.meal === meal.meal);
      stops.push({
        kind: 'subscription',
        id: `${subscription.id}:${meal.date}:${meal.meal}`,
        reference: subscription.itemName,
        customerName: customer.name,
        customerPhone: customer.phone,
        address: customer.address,
        flatNumber: customer.flatNumber || '',
        pincode: customer.pincode || '',
        lat: customer.lat ?? null,
        lng: customer.lng ?? null,
        items: [`1× ${meal.meal === 'dinner' ? 'Dinner' : 'Lunch'}${subscription.customisation ? ` · ${subscription.customisation}` : ''}`],
        group: meal.meal,
        status: alreadyDelivered ? 'delivered' : 'pending',
        stage: alreadyDelivered ? 'delivered' : alreadyOut ? 'out_for_delivery' : 'pending',
        delivered: alreadyDelivered
      });
    }
  }

  return stops;
}

// A driver who has not reported in for this long is treated as offline rather
// than shown frozen on the customer's map.
const DRIVER_FIX_MAX_AGE_MS = Number(process.env.DRIVER_FIX_MAX_AGE_MS ?? 5 * 60 * 1000);
const AVERAGE_SPEED_KMPH = Number(process.env.AVERAGE_SPEED_KMPH ?? 18);
const STOP_SERVICE_MINUTES = Number(process.env.STOP_SERVICE_MINUTES ?? 3);
// Straight-line distance understates road distance; this is the usual city fudge.
const ROAD_DETOUR_FACTOR = Number(process.env.ROAD_DETOUR_FACTOR ?? 1.35);

function driverFix(driver, now = Date.now()) {
  const fix = driver?.location;
  if (!fix || typeof fix.lat !== 'number' || typeof fix.lng !== 'number') return null;
  if (now - new Date(fix.at).getTime() > DRIVER_FIX_MAX_AGE_MS) return null;
  return fix;
}

// Stops are shared across drivers, so an explicit assignment wins and otherwise
// the one driver currently reporting a position is the one out delivering.
function trackingDriver(data, order) {
  const drivers = (data.drivers || []).filter((entry) => entry.active !== false);
  if (order.driverId) {
    const assigned = drivers.find((entry) => entry.id === order.driverId);
    return assigned && driverFix(assigned) ? assigned : null;
  }
  const live = drivers.filter((entry) => driverFix(entry));
  return live.length === 1 ? live[0] : null;
}

function estimateArrival(data, order, fix) {
  const destination = readCoordinates(order.customer);
  const hasDestination = destination.ok && destination.lat !== null;
  const direct = hasDestination ? distanceBetweenKm(fix, destination) : null;

  const route = optimiseRoute(buildRunStops(data, todayISTStr()).filter((stop) => !stop.delivered), fix);
  const index = route.findIndex((stop) => stop.kind === 'order' && stop.id === String(order.id));

  // Not in today's run (or no pin on file): fall back to a direct estimate.
  if (index < 0 || route[index].legKm === null) {
    if (direct === null) return { destination: null, stopsAway: null, distanceKm: null, etaMinutes: null };
    return {
      destination: { lat: destination.lat, lng: destination.lng },
      stopsAway: null,
      distanceKm: Number(direct.toFixed(2)),
      etaMinutes: Math.max(1, Math.round((direct * ROAD_DETOUR_FACTOR) / AVERAGE_SPEED_KMPH * 60))
    };
  }

  const alongRoute = route.slice(0, index + 1).reduce((total, stop) => total + (stop.legKm || 0), 0);
  const driving = (alongRoute * ROAD_DETOUR_FACTOR) / AVERAGE_SPEED_KMPH * 60;
  return {
    destination: { lat: route[index].lat, lng: route[index].lng },
    stopsAway: index,
    distanceKm: Number(alongRoute.toFixed(2)),
    etaMinutes: Math.max(1, Math.round(driving + index * STOP_SERVICE_MINUTES))
  };
}

function validDeliveryDetails(details) {
  return typeof details.flatNumber === 'string' && details.flatNumber.trim().length > 0 && details.flatNumber.length <= 100 &&
    typeof details.pincode === 'string' && /^[1-9]\d{5}$/.test(details.pincode.trim());
}

function businessDate(iso) {
  return new Date(new Date(iso).getTime() + 330 * 60 * 1000).toISOString().slice(0, 10);
}

const PAYMENT_WINDOW_MS = 30 * 60 * 1000;
const PAYMENT_TIMEOUT_REASON = 'payment_timeout';

function paymentWindowLapsed(order, now = Date.now()) {
  return order.status === 'pending_payment' && now - new Date(order.createdAt).getTime() >= PAYMENT_WINDOW_MS;
}

function reservesStock(order) {
  if (['cancelled', 'refund_requested', 'refunded'].includes(order.status)) return false;
  return !paymentWindowLapsed(order);
}

// Cancels unpaid orders once their 30-minute payment window has passed, giving
// back any wallet credit they used. reservesStock already stops them holding
// stock the moment the window closes; this makes the status say so too.
async function cancelLapsedOrders(db, limit = Infinity) {
  const lapsed = db.data.orders.filter((order) => paymentWindowLapsed(order)).slice(0, limit);
  if (lapsed.length === 0) return [];
  const nowIso = new Date().toISOString();
  for (const order of lapsed) {
    order.status = 'cancelled';
    order.paymentStatus = paymentStatus(order);
    order.cancelledAt = nowIso;
    order.statusUpdatedAt = nowIso;
    order.cancelReason = PAYMENT_TIMEOUT_REASON;
    deactivateSubscriptions(db.data, order);
    returnWalletCredit(db.data, order);
  }
  await db.write();
  for (const order of lapsed) {
    await notifyOrder(db, order, {
      title: 'Order cancelled',
      body: `Order #${order.orderNumber} was not paid within 30 minutes, so it has been cancelled.` +
        (order.walletReturnedAt === nowIso ? ` ₹${order.walletApplied} is back in your wallet.` : ''),
      data: { type: 'order_status', orderId: order.id, status: 'cancelled' }
    });
  }
  return lapsed;
}

function subscriptionInService(subscription, data) {
  if (!subscription.approved || subscription.deactivated) return false;
  if (!subscription.orderId) return true;
  const order = data.orders.find((entry) => entry.id === subscription.orderId);
  return Boolean(order && paymentStatus(order) === 'verified' && !['cancelled', 'refund_requested', 'refunded'].includes(order.status));
}

function stockUsed(data, date, itemId) {
  return data.orders.filter((order) => reservesStock(order) && businessDate(order.createdAt) === date)
    .reduce((total, order) => total + order.items.filter((item) => item.id === itemId)
      .reduce((quantity, item) => quantity + item.quantity * (item.mealService === 'both' ? 2 : 1), 0), 0);
}

function kitchenMealCount(data, date) {
  const menuById = new Map(data.menu.map((item) => [item.id, item]));
  const purchases = data.orders.filter((order) => reservesStock(order) && (order.scheduledDate || businessDate(order.createdAt)) === date)
    .reduce((total, order) => total + order.items.filter((item) => menuById.get(item.id)?.category === 'Pure Veg Meals' && !isMealPlan(item.name))
      .reduce((quantity, item) => quantity + item.quantity * (item.mealService === 'both' ? 2 : 1), 0), 0);
  const subscriptions = data.subscriptions.filter((subscription) => subscriptionInService(subscription, data))
    .reduce((total, subscription) => total + buildSubscriptionSchedule(subscription, subscriptionHolidays(data)).schedule
      .filter((entry) => entry.date === date && entry.status !== 'skipped').length, 0);
  return purchases + subscriptions;
}

function getOrderToken(req) {
  return req.headers['x-order-token'] || null;
}

function canAccessOrder(order, user, req) {
  return Boolean((user && order.userId === user.id) || (order.accessToken && order.accessToken === getOrderToken(req)));
}

function paymentStatus(order) {
  return order.paymentStatus || (['paid', 'preparing', 'out_for_delivery', 'delivered', 'refunded'].includes(order.status) ? 'verified' : 'unpaid');
}

function deactivateSubscriptions(data, order) {
  for (const subscription of data.subscriptions.filter((entry) => entry.orderId === order.id)) {
    subscription.approved = false;
    subscription.deactivated = true;
  }
}

function subscriptionHolidays(data) {
  return [...data.holidays, ...getSettings(data).kitchenClosedDates.map((date) => ({ date }))];
}

function isValidDateString(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

// "HH:mm-HH:mm" in IST, ending after it starts.
function isValidTimeSlot(value) {
  const match = typeof value === 'string' && /^(([01]\d|2[0-3]):[0-5]\d)-(([01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  return Boolean(match) && match[1] < match[3];
}

// Clients read the first slot as lunch and the second as dinner, so both
// are required and lunch has to come first.
function validDeliveryTimeSlots(slots) {
  return Array.isArray(slots) && slots.length === 2 && slots.every(isValidTimeSlot) && slots[0] < slots[1];
}

function getSettings(data) {
  return {
    subscriptionWorkingDays: 26,
    announcement: '',
    orderingPaused: false,
    kitchenClosedDates: [],
    dailyOrderCapacity: 50,
    lunchCutoffTime: '11:00',
    dinnerCutoffTime: '18:00',
    deliveryTimeSlots: ['11:00-13:00', '18:00-20:00'],
    onlinePaymentEnabled: false,
    upiId: DEFAULT_UPI_ID,
    ...(data.settings || {})
  };
}

function onlinePaymentActive(settings) {
  return YOUPI_CONFIGURED && settings.onlinePaymentEnabled === true;
}

function upiPaymentUri(settings, amount, orderId) {
  return `upi://pay?pa=${encodeURIComponent(settings.upiId)}&pn=${encodeURIComponent(MERCHANT_NAME)}&am=${amount}&cu=INR&tn=${encodeURIComponent('Order ' + orderId)}`;
}

function isBeforeCutoff(cutoff, now = new Date()) {
  const [hours, minutes] = cutoff.split(':').map(Number);
  const currentTime = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(now);
  const currentHours = Number(currentTime.find((part) => part.type === 'hour').value);
  const currentMinutes = Number(currentTime.find((part) => part.type === 'minute').value);
  return currentHours * 60 + currentMinutes < hours * 60 + minutes;
}

function getOrderMealService(settings, now = new Date()) {
  if (isBeforeCutoff(settings.lunchCutoffTime, now)) return 'lunch';
  if (isBeforeCutoff(settings.dinnerCutoffTime, now)) return 'dinner';
  return null;
}

function mealServiceSlots(service) {
  if (service === 'both') return ['lunch', 'dinner'];
  return ['lunch', 'dinner'].includes(service) ? [service] : [];
}

function mealServiceIsOpen(service, settings, now = new Date()) {
  return mealServiceSlots(service).every((meal) =>
    isBeforeCutoff(settings[`${meal}CutoffTime`], now)
  );
}

function todayStr() {
  return new Date().toISOString().slice(0, 10);
}

function todayISTStr() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date());
  const part = (type) => parts.find((value) => value.type === type).value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}

// Meal packages are recognised by name, as the menu always has been:
// "Monthly (…)" runs for the configured working days (Mon–Sat), "Work Week (…)"
// for 5 days (Mon–Fri) and "Weekly (…)" for 6 days (Mon–Sat). The short plans
// start on any day and cannot be skipped.
const SHORT_PLAN_DAYS = { workweek: 5, weekly: 6 };

function mealPlanKind(name) {
  const lower = String(name || '').toLowerCase();
  if (lower.startsWith('monthly')) return 'monthly';
  if (lower.startsWith('work week')) return 'workweek';
  if (lower.startsWith('weekly')) return 'weekly';
  return null;
}

// A Work Week plan covers one Monday–Friday week. Holidays already set for
// that week are not sold: the customer pays a per-day share for the rest.
const WORK_WEEK_DAYS = 5;

function isMonday(dateStr) {
  return isValidDateString(dateStr) && new Date(`${dateStr}T00:00:00Z`).getUTCDay() === 1;
}

/// Today when it is a Monday, otherwise the coming Monday (IST).
function nextMondayIST() {
  const cursor = new Date(`${todayISTStr()}T00:00:00Z`);
  while (cursor.getUTCDay() !== 1) cursor.setUTCDate(cursor.getUTCDate() + 1);
  return cursor.toISOString().slice(0, 10);
}

function workWeekDates(monday) {
  const cursor = new Date(`${monday}T00:00:00Z`);
  return Array.from({ length: WORK_WEEK_DAYS }, () => {
    const date = cursor.toISOString().slice(0, 10);
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    return date;
  });
}

function workWeekPerDay(fullPrice) {
  return Math.round(Number(fullPrice) / WORK_WEEK_DAYS);
}

// A full week keeps the listed price, so rounding never charges ₹690 for ₹689.
function workWeekPrice(fullPrice, days) {
  return days >= WORK_WEEK_DAYS ? Number(fullPrice) : workWeekPerDay(fullPrice) * days;
}

function isShortPlan(kind) {
  return kind === 'workweek' || kind === 'weekly';
}

// Subscriptions sold before the 6-day Weekly plan were "Weekly" by name but
// ran Mon–Fri, so they keep that unless they record their own kind.
function subscriptionPlanKind(subscription) {
  if (subscription.planKind) return subscription.planKind;
  const kind = mealPlanKind(subscription.itemName);
  return kind === 'weekly' ? 'workweek' : kind;
}

function isMealPlan(name) {
  return mealPlanKind(name) !== null;
}


function planWorkingDays(name, settings) {
  return SHORT_PLAN_DAYS[mealPlanKind(name)] ?? settings.subscriptionWorkingDays;
}

function getSubscriptionMealSlots(itemName) {
  const name = String(itemName || '').toLowerCase();
  if (name.includes('lunch + dinner') || name.includes('lunch and dinner') || name.includes('both')) return ['lunch', 'dinner'];
  if (name.includes('dinner')) return ['dinner'];
  return ['lunch'];
}

function canCancelSubscriptionMeal(date, meal) {
  const today = todayISTStr();
  if (date > today) return true;
  if (date < today) return false;
  const cutoffHour = meal === 'lunch' ? 11 : 18;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(new Date());
  const hour = Number(parts.find((part) => part.type === 'hour').value);
  const minute = Number(parts.find((part) => part.type === 'minute').value);
  return hour * 60 + minute < cutoffHour * 60;
}

// Holidays and kitchen failures both cost the customer delivery days they did
// not choose to lose, so each pushes the deadline out.
function subscriptionCarryForwardDeadline(startDate, originalEndDate, holidays, extraWorkingDays = 0, weekly = false, weekdaysOnly = false) {
  const original = new Date(`${originalEndDate}T00:00:00Z`);
  const monthStart = new Date(Date.UTC(original.getUTCFullYear(), original.getUTCMonth() + 1, 1));
  const lastDay = new Date(Date.UTC(monthStart.getUTCFullYear(), monthStart.getUTCMonth() + 1, 0)).getUTCDate();
  monthStart.setUTCDate(Math.min(original.getUTCDate(), lastDay));
  // Weekly and Work Week plans have no customer skips to make room for. Their
  // end date already steps over holidays, so their only grace is for
  // kitchen-failure days, counted below.
  const baseDeadline = weekly ? originalEndDate : monthStart.toISOString().slice(0, 10);
  const deadline = new Date(`${baseDeadline}T00:00:00Z`);
  if (!weekly) {
    const holidayDates = [...new Set(holidays.map((holiday) => holiday.date))]
      .filter((date) => isValidDateString(date) && date >= startDate)
      .sort();
    for (const date of holidayDates) {
      if (date > deadline.toISOString().slice(0, 10)) break;
      deadline.setUTCDate(deadline.getUTCDate() + 1);
    }
  }
  // Counted in working days: a Sunday on the end would deliver nothing.
  let remaining = Math.max(0, extraWorkingDays);
  let guard = 0;
  while (remaining > 0 && guard++ < 400) {
    deadline.setUTCDate(deadline.getUTCDate() + 1);
    if (isWorkingDay(deadline.toISOString().slice(0, 10), holidays, weekdaysOnly)) remaining--;
  }
  return deadline.toISOString().slice(0, 10);
}

function buildSubscriptionSchedule(subscription, holidays) {
  const today = todayISTStr();
  const requiredDays = Number(subscription.workingDaysRequired);
  const mealSlots = Array.isArray(subscription.mealSlots) && subscription.mealSlots.length
    ? ['lunch', 'dinner'].filter((meal) => subscription.mealSlots.includes(meal))
    : getSubscriptionMealSlots(subscription.itemName);
  const plan = subscriptionPlanKind(subscription) || 'monthly';
  const weekly = isShortPlan(plan);
  // Only the Work Week plan takes Saturdays off.
  const weekdaysOnly = plan === 'workweek';
  if (subscription.deactivated || !isValidDateString(subscription.startDate) || !Number.isInteger(requiredDays) || requiredDays < 1) {
    return { plan, skippable: false, mealSlots, schedule: [], endDate: null, daysRemaining: 0, remainingMeals: 0, expiresToday: false, expired: true };
  }

  const originalEndDate = computeSubscriptionEndDate(subscription.startDate, requiredDays, holidays, weekdaysOnly);
  if (!originalEndDate) {
    return { plan, skippable: false, mealSlots, schedule: [], endDate: null, daysRemaining: 0, remainingMeals: 0, expiresToday: false, expired: true };
  }
  const skipped = new Set((subscription.skippedMeals || []).map((entry) => `${entry.date}:${entry.meal}`));
  const delivered = new Set((subscription.deliveredMeals || []).map((entry) => `${entry.date}:${entry.meal}`));
  // A meal the kitchen could not serve. Carried forward like a skip, but it
  // also buys back the delivery days needed to fit it in.
  const maintenance = new Set((subscription.maintenanceMeals || []).map((entry) => `${entry.date}:${entry.meal}`));
  const carryForwardDeadline = subscriptionCarryForwardDeadline(
    subscription.startDate,
    originalEndDate,
    holidays,
    Math.ceil(maintenance.size / mealSlots.length),
    weekly,
    weekdaysOnly
  );

  const requiredMeals = requiredDays * mealSlots.length;
  // Counts meals placed on the calendar, which is not the same as the meals the
  // driver has actually handed over.
  let scheduledMeals = 0;
  const schedule = [];
  const cursor = new Date(`${subscription.startDate}T00:00:00Z`);
  let endDate = null;
  const maxDays = Math.min(10000, Math.max(730, (requiredDays + skipped.size + 10) * 3));

  for (let offset = 0; offset < maxDays; offset++) {
    const date = cursor.toISOString().slice(0, 10);
    if (date > carryForwardDeadline) break;
    if (isWorkingDay(date, holidays, weekdaysOnly)) {
      for (const meal of mealSlots) {
        if (scheduledMeals >= requiredMeals) break;
        const key = `${date}:${meal}`;
        if (maintenance.has(key)) {
          schedule.push({ date, meal, status: 'maintenance', canCancel: false });
          continue;
        }
        if (skipped.has(key)) {
          schedule.push({ date, meal, status: 'skipped', canCancel: false });
          continue;
        }
        const status = delivered.has(key) ? 'delivered' : date < today ? 'elapsed' : 'upcoming';
        schedule.push({ date, meal, status, canCancel: !weekly && status === 'upcoming' && canCancelSubscriptionMeal(date, meal) });
        scheduledMeals++;
        endDate = date;
      }
      if (scheduledMeals >= requiredMeals) break;
    }
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }

  const upcomingEntries = schedule.filter((entry) => entry.status === 'upcoming');
  const daysRemaining = new Set(upcomingEntries.map((entry) => entry.date)).size;
  const remainingMeals = upcomingEntries.length;
  const mealsBeyondDeadline = Math.max(0, requiredMeals - scheduledMeals);
  if (mealsBeyondDeadline > 0) endDate = carryForwardDeadline;
  const expired = Boolean(endDate) && endDate < today;
  return {
    pendingHolidayChoices: expired || remainingMeals === 0 ? [] : pendingHolidayChoices(subscription, holidays),
    plan,
    skippable: !weekly,
    mealSlots,
    schedule,
    endDate,
    originalEndDate,
    carryForwardDeadline,
    mealsBeyondDeadline,
    daysRemaining,
    remainingMeals,
    expiresToday: endDate === today,
    expired
  };
}

// Holidays added to a Work Week plan's week after it was paid for. Each one
// already moves its meal on; the customer may take a wallet refund instead.
function pendingHolidayChoices(subscription, holidays) {
  if (subscriptionPlanKind(subscription) !== 'workweek' || !subscription.perDayPrice || !isMonday(subscription.startDate)) return [];
  const known = new Set(subscription.knownHolidayDates || []);
  const decided = new Set((subscription.holidayChoices || []).map((entry) => entry.date));
  return workWeekDates(subscription.startDate)
    .filter((date) => !isWorkingDay(date, holidays, true) && !known.has(date) && !decided.has(date))
    .map((date) => ({ date, refundAmount: subscription.perDayPrice }));
}

// Counts a date as a working day when it isn't a Sunday and isn't an admin-added holiday.
// Uses UTC throughout so results don't shift depending on the server's local timezone.
function isWorkingDay(dateStr, holidays, weekdaysOnly = false) {
  const dow = new Date(`${dateStr}T00:00:00Z`).getUTCDay();
  if (dow === 0 || (weekdaysOnly && dow === 6)) return false;
  return !holidays.some((h) => h.date === dateStr);
}

// Finds the date on which the Nth working day (inclusive of the start date) falls.
function computeSubscriptionEndDate(startDate, requiredWorkingDays, holidays, weekdaysOnly = false) {
  let count = 0;
  const cursor = new Date(`${startDate}T00:00:00Z`);
  for (let i = 0; i < requiredWorkingDays * 3 + 14; i++) {
    const dateStr = cursor.toISOString().slice(0, 10);
    if (isWorkingDay(dateStr, holidays, weekdaysOnly)) {
      count++;
      if (count === requiredWorkingDays) return dateStr;
    }
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return null;
}

// Counts remaining working days (meal-delivery days) from `today` through `endDate`, inclusive.
function countWorkingDaysRemaining(today, endDate, holidays) {
  if (!endDate || endDate < today) return 0;
  let count = 0;
  const cursor = new Date(`${today}T00:00:00Z`);
  const end = new Date(`${endDate}T00:00:00Z`);
  while (cursor <= end) {
    const dateStr = cursor.toISOString().slice(0, 10);
    if (isWorkingDay(dateStr, holidays)) count++;
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return count;
}

// POST /api/auth/register - create a new account
// Customer passwords: 8–128 characters with at least one letter and one digit.
// Mirrored in the app and website forms.
function customerPasswordProblem(password) {
  if (typeof password !== 'string' || password.length < 8) return 'Password must be at least 8 characters.';
  if (password.length > 128) return 'Password must be at most 128 characters.';
  if (!/[A-Za-z]/.test(password) || !/\d/.test(password)) return 'Password must include at least one letter and one number.';
  return null;
}

// Same answer and similar timing whether or not the number has an account,
// so the login form cannot be used to discover registered customers.
const LOGIN_FAILED = 'Wrong phone number or password.';
let loginDecoyHash;
async function decoyPasswordHash() {
  loginDecoyHash ||= await bcrypt.hash(crypto.randomBytes(16).toString('hex'), 10);
  return loginDecoyHash;
}

app.post('/api/auth/register', authRateLimit, async (req, res) => {
  const { name, phone, password, address, flatNumber, pincode } = req.body || {};

  if (typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ error: 'Name is required.' });
  }
  if (typeof phone !== 'string' || !/^\d{10}$/.test(phone.trim())) {
    return res.status(400).json({ error: 'A valid 10-digit phone number is required.' });
  }
  const passwordProblem = customerPasswordProblem(password);
  if (passwordProblem) return res.status(400).json({ error: passwordProblem });
  if (typeof address !== 'string' || !address.trim()) {
    return res.status(400).json({ error: 'Address is required.' });
  }

  if (!validDeliveryDetails({ flatNumber, pincode })) return res.status(400).json({ error: 'Enter a flat/door number and valid 6-digit pincode.' });
  const coordinates = readCoordinates(req.body);
  if (!coordinates.ok) return res.status(400).json({ error: 'Invalid delivery coordinates.' });
  const db = await getDb();
  if (db.data.users.some((u) => u.phone === phone.trim())) {
    return res.status(409).json({ error: 'An account with this phone number already exists.' });
  }

  const passwordHash = await bcrypt.hash(password, 10);
  const user = {
    id: crypto.randomBytes(6).readUIntBE(0, 6),
    name: name.trim(),
    phone: phone.trim(),
    address: address.trim(),
    flatNumber: flatNumber.trim(),
    pincode: pincode.trim(),
    lat: coordinates.lat,
    lng: coordinates.lng,
    passwordHash,
    createdAt: new Date().toISOString()
  };
  // Proof of what the customer agreed to, as the DPDP Act requires. Older
  // clients do not send it yet, so its absence is not an error.
  const consentVersion = String((req.body || {}).consentVersion || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(consentVersion)) {
    user.privacyConsent = { version: consentVersion, acceptedAt: user.createdAt };
  }
  db.data.users.push(user);
  ensureReferralCode(db.data, user);

  // Attribution only; the reward is paid when they actually order.
  const referral = String((req.body || {}).referralCode || '').trim().toUpperCase();
  if (referral) {
    const referrer = db.data.users.find((entry) => entry.referralCode === referral && entry.id !== user.id);
    if (!referrer) return res.status(400).json({ error: 'That referral code is not valid.' });
    user.referredBy = referrer.id;
  }

  const token = crypto.randomBytes(24).toString('hex');
  db.data.sessions.push({ token, userId: user.id, createdAt: new Date().toISOString() });
  await db.write();

  // Echoed so the app can confirm attribution instead of failing silently.
  res.status(201).json({ user: publicUser(user), token, referralApplied: Boolean(user.referredBy) });
});

// POST /api/auth/login - authenticate an existing account
app.post('/api/auth/login', authRateLimit, async (req, res) => {
  const { phone, password } = req.body || {};

  if (typeof phone !== 'string' || typeof password !== 'string') {
    return res.status(400).json({ error: 'Phone number and password are required.' });
  }

  const db = await getDb();
  const user = db.data.users.find((u) => u.phone === phone.trim());
  const matches = await bcrypt.compare(password, user?.passwordHash || await decoyPasswordHash());
  if (!user || !matches) return res.status(401).json({ error: LOGIN_FAILED });

  const token = crypto.randomBytes(24).toString('hex');
  db.data.sessions.push({ token, userId: user.id, createdAt: new Date().toISOString() });
  await db.write();

  res.json({ user: publicUser(user), token });
});

// POST /api/auth/password-reset/request - queue an admin-approved reset request
app.post('/api/auth/password-reset/request', authRateLimit, async (req, res) => {
  const phone = typeof req.body?.phone === 'string' ? req.body.phone.trim() : '';
  if (!/^\d{10}$/.test(phone)) return res.status(400).json({ error: 'Enter a valid 10-digit phone number.' });

  const db = await getDb();
  const user = db.data.users.find((candidate) => candidate.phone === phone);
  if (user) {
    db.data.passwordResetRequests ||= [];
    const now = Date.now();
    const activeRequest = db.data.passwordResetRequests.find((entry) =>
      entry.userId === user.id && (entry.status === 'pending' || (entry.status === 'key_issued' && entry.expiresAt > now))
    );
    if (!activeRequest) {
      db.data.passwordResetRequests.push({
        id: crypto.randomBytes(12).toString('hex'),
        userId: user.id,
        phone: user.phone,
        status: 'pending',
        requestedAt: new Date(now).toISOString()
      });
      await db.write();
    }
  }

  res.status(202).json({ message: 'If an account exists for that number, a reset request has been sent to the admin.' });
});

// POST /api/auth/password-reset/complete - consume a one-time key issued by an admin
app.post('/api/auth/password-reset/complete', authRateLimit, async (req, res) => {
  const phone = typeof req.body?.phone === 'string' ? req.body.phone.trim() : '';
  const resetKey = typeof req.body?.resetKey === 'string' ? req.body.resetKey.trim().toUpperCase() : '';
  const { password } = req.body || {};
  if (!/^\d{10}$/.test(phone)) return res.status(400).json({ error: 'Enter a valid 10-digit phone number.' });
  const passwordProblem = customerPasswordProblem(password);
  if (passwordProblem) return res.status(400).json({ error: passwordProblem });

  const db = await getDb();
  db.data.passwordResetRequests ||= [];
  const user = db.data.users.find((candidate) => candidate.phone === phone);
  const now = Date.now();
  const resetRequest = user && db.data.passwordResetRequests
    .filter((entry) => entry.userId === user.id && entry.status === 'key_issued' && entry.expiresAt > now)
    .sort((left, right) => right.issuedAt.localeCompare(left.issuedAt))[0];
  const suppliedHash = crypto.createHash('sha256').update(resetKey).digest();
  const storedHash = resetRequest?.keyHash ? Buffer.from(resetRequest.keyHash, 'hex') : Buffer.alloc(0);
  const keyMatches = storedHash.length === suppliedHash.length && crypto.timingSafeEqual(storedHash, suppliedHash);
  if (!user || !resetRequest || !keyMatches) {
    return res.status(400).json({ error: 'Invalid or expired reset key.' });
  }

  user.passwordHash = await bcrypt.hash(password, 10);
  if (resetRequest.expiresAt <= Date.now()) return res.status(400).json({ error: 'This reset key has expired.' });
  for (const entry of db.data.passwordResetRequests) {
    if (entry.userId === user.id && entry.status !== 'completed') {
      entry.status = 'completed';
      entry.keyHash = null;
      entry.completedAt = new Date(now).toISOString();
    }
  }
  db.data.sessions = db.data.sessions.filter((session) => session.userId !== user.id);
  await db.write();
  res.status(204).end();
});

// GET /api/auth/me - fetch the account for the current session token
app.get('/api/auth/me', async (req, res) => {
  const db = await getDb();
  const user = await getUserFromToken(db, req);
  if (!user) return res.status(401).json({ error: 'Not signed in.' });
  // Backfills customers who registered before referral codes existed.
  if (!user.referralCode) {
    ensureReferralCode(db.data, user);
    await db.write();
  }
  res.json({ user: publicUser(user) });
});

app.post('/api/auth/logout', async (req, res) => {
  const db = await getDb();
  const token = (req.headers.authorization || '').replace(/^Bearer /, '');
  db.data.sessions = db.data.sessions.filter((session) => session.token !== token);
  await db.write();
  res.status(204).end();
});

// Orders stay on the books for accounting, stripped of anything identifying.
function purgeUserData(data, userId) {
  for (const order of data.orders) {
    if (order.userId !== userId) continue;
    order.userId = null;
    delete order.accessToken;
    order.customer = { name: 'Deleted account', phone: '', address: '', flatNumber: '', pincode: '', lat: null, lng: null };
  }
  data.users = data.users.filter((entry) => entry.id !== userId);
  data.sessions = data.sessions.filter((entry) => entry.userId !== userId);
  data.subscriptions = data.subscriptions.filter((entry) => entry.userId !== userId);
  data.deviceTokens = (data.deviceTokens || []).filter((entry) => entry.userId !== userId);
  data.passwordResetRequests = (data.passwordResetRequests || []).filter((entry) => entry.userId !== userId);
  data.walletEntries = (data.walletEntries || []).filter((entry) => entry.userId !== userId);
  // Feedback carries the customer's name and phone, so it goes with them.
  data.feedback = (data.feedback || []).filter((entry) => entry.userId !== userId);
}

// DELETE /api/auth/me - customer-initiated account deletion, required by Play
app.delete('/api/auth/me', async (req, res) => {
  const db = await getDb();
  const user = await getUserFromToken(db, req);
  if (!user) return res.status(401).json({ error: 'Not signed in.' });

  // Deleting mid-delivery would strand food already paid for and in transit.
  const inFlight = db.data.orders.some((order) =>
    order.userId === user.id && ['payment_review', 'paid', 'preparing', 'out_for_delivery'].includes(order.status));
  if (inFlight) {
    return res.status(409).json({ error: 'You have an order in progress. Please wait until it is delivered, or cancel it, before deleting your account.' });
  }

  purgeUserData(db.data, user.id);
  await db.write();
  res.status(204).end();
});

// POST /api/device-token - register this device for customer push notifications
app.post('/api/device-token', async (req, res) => {
  const db = await getDb();
  const user = await getUserFromToken(db, req);

  const { token, platform, orderId } = req.body || {};
  if (typeof token !== 'string' || token.trim().length < 20 || token.length > 4096) {
    return res.status(400).json({ error: 'A valid device token is required.' });
  }

  // Guests have no account, so they prove ownership with the order's access token.
  let boundOrderId = null;
  if (!user) {
    const order = db.data.orders.find((entry) => entry.id === Number(orderId));
    if (!order || !order.accessToken || order.accessToken !== getOrderToken(req)) {
      return res.status(401).json({ error: 'Not signed in.' });
    }
    boundOrderId = order.id;
  }

  registerDeviceToken(db.data, {
    token: token.trim(),
    userId: user?.id ?? null,
    orderId: boundOrderId,
    platform
  });
  await db.write();
  res.status(204).end();
});

// DELETE /api/device-token - stop sending notifications to this device
app.delete('/api/device-token', async (req, res) => {
  const { token } = req.body || {};
  if (typeof token !== 'string' || !token.trim()) {
    return res.status(400).json({ error: 'A device token is required.' });
  }
  const db = await getDb();
  removeDeviceToken(db.data, token.trim());
  await db.write();
  res.status(204).end();
});

// POST /api/admin/device-token - register an admin console device
app.post('/api/admin/device-token', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Invalid admin key.' });
  const { token, platform } = req.body || {};
  if (typeof token !== 'string' || token.trim().length < 20 || token.length > 4096) {
    return res.status(400).json({ error: 'A valid device token is required.' });
  }
  const db = await getDb();
  registerDeviceToken(db.data, { token: token.trim(), isAdmin: true, platform });
  await db.write();
  res.status(204).end();
});

// --- Drivers ---------------------------------------------------------------

// GET /api/admin/drivers - list delivery drivers (requires admin key)
app.get('/api/admin/drivers', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Invalid admin key.' });
  const db = await getDb();
  res.json((db.data.drivers || []).map(publicDriver));
});

// POST /api/admin/drivers - create a driver login (requires admin key)
app.post('/api/admin/drivers', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Invalid admin key.' });
  const { name, phone, password } = req.body || {};
  if (typeof name !== 'string' || !name.trim()) return res.status(400).json({ error: 'Driver name is required.' });
  if (typeof phone !== 'string' || !/^\d{10}$/.test(phone.trim())) {
    return res.status(400).json({ error: 'A valid 10-digit phone number is required.' });
  }
  if (typeof password !== 'string' || password.length < 6) {
    return res.status(400).json({ error: 'Password must be at least 6 characters.' });
  }

  const db = await getDb();
  db.data.drivers ||= [];
  if (db.data.drivers.some((entry) => entry.phone === phone.trim())) {
    return res.status(409).json({ error: 'A driver with this phone number already exists.' });
  }
  const driver = {
    id: crypto.randomBytes(6).readUIntBE(0, 6),
    name: name.trim(),
    phone: phone.trim(),
    passwordHash: await bcrypt.hash(password, 10),
    active: true,
    createdAt: new Date().toISOString()
  };
  db.data.drivers.push(driver);
  await db.write();
  res.status(201).json(publicDriver(driver));
});

// DELETE /api/admin/drivers/:id - revoke a driver and their sessions
app.delete('/api/admin/drivers/:id', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Invalid admin key.' });
  const db = await getDb();
  const driverId = Number(req.params.id);
  const before = (db.data.drivers || []).length;
  db.data.drivers = (db.data.drivers || []).filter((entry) => entry.id !== driverId);
  if (db.data.drivers.length === before) return res.status(404).json({ error: 'Driver not found.' });
  db.data.driverSessions = (db.data.driverSessions || []).filter((entry) => entry.driverId !== driverId);
  await db.write();
  res.status(204).end();
});

// POST /api/driver/login - authenticate a driver
app.post('/api/driver/login', authRateLimit, async (req, res) => {
  const { phone, password } = req.body || {};
  if (typeof phone !== 'string' || typeof password !== 'string') {
    return res.status(400).json({ error: 'Phone number and password are required.' });
  }
  const db = await getDb();
  const driver = (db.data.drivers || []).find((entry) => entry.phone === phone.trim());
  if (!driver || driver.active === false || !(await bcrypt.compare(password, driver.passwordHash))) {
    return res.status(401).json({ error: 'Invalid phone number or password.' });
  }
  const token = crypto.randomBytes(24).toString('hex');
  db.data.driverSessions ||= [];
  db.data.driverSessions.push({ token, driverId: driver.id, createdAt: new Date().toISOString() });
  await db.write();
  res.json({ driver: publicDriver(driver), token });
});

// POST /api/driver/logout - revoke this driver session
app.post('/api/driver/logout', async (req, res) => {
  const db = await getDb();
  const token = (req.headers.authorization || '').replace(/^Bearer /, '');
  db.data.driverSessions = (db.data.driverSessions || []).filter((entry) => entry.token !== token);
  await db.write();
  res.status(204).end();
});

// POST /api/driver/location - the driver app's position ping while on a run
app.post('/api/driver/location', async (req, res) => {
  const db = await getDb();
  const driver = getDriverFromToken(db.data, req);
  if (!driver) return res.status(401).json({ error: 'Not signed in.' });

  const point = readCoordinates(req.body);
  if (!point.ok || point.lat === null) return res.status(400).json({ error: 'A valid latitude and longitude are required.' });

  driver.location = { lat: point.lat, lng: point.lng, at: new Date().toISOString() };
  await db.write();
  res.status(204).end();
});

// DELETE /api/driver/location - stop sharing position when the run ends
app.delete('/api/driver/location', async (req, res) => {
  const db = await getDb();
  const driver = getDriverFromToken(db.data, req);
  if (!driver) return res.status(401).json({ error: 'Not signed in.' });
  delete driver.location;
  await db.write();
  res.status(204).end();
});

// GET /api/driver/deliveries - today's run, sequenced shortest-first
app.get('/api/driver/deliveries', async (req, res) => {
  const db = await getDb();
  const driver = getDriverFromToken(db.data, req);
  if (!driver) return res.status(401).json({ error: 'Not signed in.' });

  const today = todayISTStr();
  const stops = buildRunStops(db.data, today);
  const pending = optimiseRoute(stops.filter((stop) => !stop.delivered));
  const done = stops.filter((stop) => stop.delivered).map((stop) => ({ ...stop, sequence: null, legKm: null }));
  res.json({
    driver: publicDriver(driver),
    date: today,
    kitchen: { lat: KITCHEN_LAT, lng: KITCHEN_LNG },
    stops: [...pending, ...done]
  });
});

// Moves a stop to out-for-delivery and then to delivered. The second step is
// refused until the first has happened, so a stop cannot be closed without the
// customer having been told it was on its way.
async function advanceStop(db, driver, stopId, stage) {
  const [subscriptionId, date, meal] = stopId.split(':');
  const now = new Date().toISOString();
  const mealLabel = meal === 'dinner' ? 'dinner' : 'lunch';

  if (date && meal) {
    const subscription = db.data.subscriptions.find((entry) => entry.id === subscriptionId);
    if (!subscription) return { code: 404, error: 'Delivery not found.' };
    subscription.outForDeliveryMeals ||= [];
    subscription.deliveredMeals ||= [];
    const matches = (entry) => entry.date === date && entry.meal === meal;

    if (subscription.deliveredMeals.some(matches)) {
      return { code: 409, error: 'That meal is already delivered.', alreadyDone: true };
    }

    if (stage === 'out_for_delivery') {
      if (subscription.outForDeliveryMeals.some(matches)) return { code: 204 };
      subscription.outForDeliveryMeals.push({ date, meal, at: now, driverId: driver.id });
      await db.write();
      await notifyUser(db, subscription.userId, {
        title: 'On the way',
        body: `Your ${mealLabel} is out for delivery.`,
        data: { type: 'subscription_status', subscriptionId: subscription.id, date, meal, status: 'out_for_delivery' }
      });
      await notifyAdmins(db, {
        title: 'On the way',
        body: `${subscription.itemName} ${mealLabel} left for its stop.`,
        data: { type: 'delivery_progress', subscriptionId: subscription.id, date, meal, status: 'out_for_delivery' }
      });
      return { code: 204 };
    }

    if (!subscription.outForDeliveryMeals.some(matches)) {
      return { code: 409, error: 'Mark the meal out for delivery first.' };
    }
    subscription.deliveredMeals.push({ date, meal, deliveredAt: now, driverId: driver.id });
    await db.write();
    await notifyUser(db, subscription.userId, {
      title: 'Delivered',
      body: mealDelivered(mealLabel),
      data: { type: 'subscription_status', subscriptionId: subscription.id, date, meal, status: 'delivered' }
    });
    await notifyAdmins(db, {
      title: 'Delivered',
      body: `${subscription.itemName} ${mealLabel} delivered.`,
      data: { type: 'delivery_progress', subscriptionId: subscription.id, date, meal, status: 'delivered' }
    });
    return { code: 204 };
  }

  const [orderIdPart, orderService] = stopId.split(':');
  if (['lunch', 'dinner'].includes(orderService)) {
    const order = db.data.orders.find((entry) => entry.id === Number(orderIdPart));
    if (!order) return { code: 404, error: 'Delivery not found.' };
    const services = order.mealServices?.length
      ? order.mealServices
      : mealServiceSlots(order.mealService);
    if (services.length < 2 || !services.includes(orderService)) {
      return { code: 404, error: 'Delivery not found.' };
    }

    order.outForDeliveryServices ||= [];
    order.deliveredServices ||= [];
    const now = new Date().toISOString();
    if (order.deliveredServices.includes(orderService)) {
      return { code: 409, error: 'That meal is already delivered.', alreadyDone: true };
    }
    if (stage === 'out_for_delivery') {
      if (order.outForDeliveryServices.includes(orderService)) return { code: 204 };
      if (!['paid', 'preparing', 'out_for_delivery'].includes(order.status)) {
        return { code: 409, error: 'This order cannot go out for delivery.' };
      }
      order.outForDeliveryServices.push(orderService);
      order.status = 'out_for_delivery';
    } else {
      if (!order.outForDeliveryServices.includes(orderService)) {
        return { code: 409, error: 'Mark the meal out for delivery first.' };
      }
      order.deliveredServices.push(orderService);
      order.status = services.every((service) =>
        order.deliveredServices.includes(service)
      ) ? 'delivered' : 'out_for_delivery';
    }

    order.statusUpdatedAt = now;
    order.driverId = driver.id;
    await db.write();
    const isDelivered = stage === 'delivered';
    const serviceLabel = orderService === 'dinner' ? 'dinner' : 'lunch';
    const title = isDelivered ? 'Delivered' : 'On the way';
    await notifyOrder(db, order, {
      title,
      body: isDelivered
        ? `Your ${serviceLabel} meal has been delivered.`
        : `Your ${serviceLabel} meal is out for delivery.`,
      data: {
        type: 'order_status',
        orderId: order.id,
        status: order.status,
        mealService: orderService
      }
    });
    await notifyAdmins(db, {
      title,
      body: `#${order.orderNumber} · ${serviceLabel} · ${order.customer.name}`,
      data: {
        type: 'delivery_progress',
        orderId: order.id,
        status: order.status,
        mealService: orderService
      }
    });
    return { code: 204 };
  }

  const order = db.data.orders.find((entry) => entry.id === Number(stopId));
  if (!order) return { code: 404, error: 'Delivery not found.' };

  if (stage === 'out_for_delivery') {
    if (order.status === 'out_for_delivery') return { code: 204 };
    if (!['paid', 'preparing'].includes(order.status)) {
      return { code: 409, error: 'This order cannot go out for delivery.' };
    }
    order.status = 'out_for_delivery';
  } else {
    if (order.status === 'delivered') {
      return { code: 409, error: 'That order is already delivered.', alreadyDone: true };
    }
    if (order.status !== 'out_for_delivery') {
      return { code: 409, error: 'Mark the order out for delivery first.' };
    }
    order.status = 'delivered';
    order.deliveredBy = driver.id;
  }
  order.statusUpdatedAt = now;
  order.driverId = driver.id;
  await db.write();

  const announcement = stage === 'delivered'
    ? ['Delivered', `Order #${order.orderNumber} · ${deliveredNote(db.data, order)}`]
    : ['On the way', `Order #${order.orderNumber} is out for delivery.`];
  await notifyOrder(db, order, {
    title: announcement[0],
    body: announcement[1],
    data: { type: 'order_status', orderId: order.id, status: order.status }
  });
  await notifyAdmins(db, {
    title: announcement[0],
    body: `#${order.orderNumber} · ${order.customer.name}`,
    data: { type: 'delivery_progress', orderId: order.id, status: order.status }
  });
  return { code: 204 };
}

// POST /api/driver/deliveries/:id/stage - advance a stop one step
app.post('/api/driver/deliveries/:id/stage', async (req, res) => {
  const db = await getDb();
  const driver = getDriverFromToken(db.data, req);
  if (!driver) return res.status(401).json({ error: 'Not signed in.' });

  const stage = (req.body || {}).stage;
  if (!['out_for_delivery', 'delivered'].includes(stage)) {
    return res.status(400).json({ error: 'Stage must be out_for_delivery or delivered.' });
  }

  const result = await advanceStop(db, driver, String(req.params.id), stage);
  if (result.error) return res.status(result.code).json({ error: result.error });
  res.status(204).end();
});

// POST /api/driver/deliveries/:id/delivered - one-step completion, kept for
// driver builds released before the out-for-delivery step existed.
app.post('/api/driver/deliveries/:id/delivered', async (req, res) => {
  const db = await getDb();
  const driver = getDriverFromToken(db.data, req);
  if (!driver) return res.status(401).json({ error: 'Not signed in.' });

  const stopId = String(req.params.id);
  const enRoute = await advanceStop(db, driver, stopId, 'out_for_delivery');
  if (enRoute.code === 404) return res.status(404).json({ error: enRoute.error });

  const result = await advanceStop(db, driver, stopId, 'delivered');
  // The old endpoint was idempotent; repeating it must stay harmless.
  if (result.alreadyDone) return res.status(204).end();
  if (result.error) return res.status(result.code).json({ error: result.error });
  res.status(204).end();
});

// GET /api/admin/push-status - why notifications are or are not being delivered
app.get('/api/admin/push-status', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Invalid admin key.' });
  const db = await getDb();
  res.json(pushDiagnostics(db.data));
});

// POST /api/admin/broadcast - send a promotional notification to every customer
app.post('/api/admin/broadcast', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Invalid admin key.' });
  const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
  const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
  if (!title || title.length > 60) {
    return res.status(400).json({ error: 'Enter a title of up to 60 characters.' });
  }
  if (!body || body.length > 180) {
    return res.status(400).json({ error: 'Enter a message of up to 180 characters.' });
  }

  const db = await getDb();
  const recipients = await notifyAllCustomers(db, {
    title,
    body,
    data: { type: 'promotion' }
  });
  res.json({ recipients });
});

// PATCH /api/auth/profile - update the current user's personal details
app.patch('/api/auth/profile', async (req, res) => {
  const db = await getDb();
  const user = await getUserFromToken(db, req);
  if (!user) return res.status(401).json({ error: 'Not signed in.' });

  const { name, phone, address, flatNumber, pincode } = req.body || {};
  if (typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ error: 'Name is required.' });
  }
  if (typeof phone !== 'string' || !/^\d{10}$/.test(phone.trim())) {
    return res.status(400).json({ error: 'A valid 10-digit phone number is required.' });
  }
  if (typeof address !== 'string' || !address.trim()) {
    return res.status(400).json({ error: 'Address is required.' });
  }
  if (db.data.users.some((u) => u.id !== user.id && u.phone === phone.trim())) {
    return res.status(409).json({ error: 'Another account already uses this phone number.' });
  }
  if (!validDeliveryDetails({ flatNumber, pincode })) return res.status(400).json({ error: 'Enter a flat/door number and valid 6-digit pincode.' });
  const coordinates = readCoordinates(req.body);
  if (!coordinates.ok) return res.status(400).json({ error: 'Invalid delivery coordinates.' });

  user.name = name.trim();
  user.phone = phone.trim();
  user.address = address.trim();
  user.flatNumber = flatNumber.trim();
  user.pincode = pincode.trim();
  // Omitting coordinates leaves any previously saved pin untouched.
  if (coordinates.lat !== null) {
    user.lat = coordinates.lat;
    user.lng = coordinates.lng;
  }
  await db.write();

  res.json({ user: publicUser(user) });
});

// GET /api/menu - list all menu items
app.get('/api/menu', async (req, res) => {
  const db = await getDb();
  const settings = getSettings(db.data);
  const today = todayISTStr();
  res.json(db.data.menu.map((item) => {
    const remainingStock = Number.isInteger(item.dailyStock) ? Math.max(0, item.dailyStock - stockUsed(db.data, today, item.id)) : null;
    return { ...item, available: item.available !== false && remainingStock !== 0, remainingStock };
  }));
});

// GET /api/store-config - public kitchen and delivery rules
app.get('/api/store-config', async (req, res) => {
  const db = await getDb();
  const settings = getSettings(db.data);
  res.json({
    announcement: settings.announcement,
    orderingPaused: settings.orderingPaused,
    kitchenClosedDates: settings.kitchenClosedDates,
    lunchCutoffTime: settings.lunchCutoffTime,
    dinnerCutoffTime: settings.dinnerCutoffTime,
    deliveryTimeSlots: settings.deliveryTimeSlots,
    dailyOrderCapacity: settings.dailyOrderCapacity,
    kitchenLat: KITCHEN_LAT,
    kitchenLng: KITCHEN_LNG,
    deliveryRadiusKm: DELIVERY_RADIUS_KM,
    // Older apps price the ladoo preview with this single charge.
    ladooDeliveryCharge: LADOO_DELIVERY_CHARGE,
    ladooDeliveryTiers: LADOO_DELIVERY_TIERS,
    singleMealClosedToday: !isWorkingDay(todayISTStr(), subscriptionHolidays(db.data)),
    onlinePayment: onlinePaymentActive(settings),
    upiId: settings.upiId,
    mealBoxes: MEAL_BOX_CONTENTS,
    weeklyMenu: normalizeWeeklyMenu(settings.weeklyMenu)
  });
});

// PUT /api/admin/weekly-menu - set the repeating Mon-Sat curry and rice for lunch and dinner
app.put('/api/admin/weekly-menu', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Invalid admin key.' });
  const input = req.body?.weeklyMenu;
  if (!input || typeof input !== 'object') return res.status(400).json({ error: 'Weekly menu is required.' });
  for (const day of WEEKLY_MENU_DAYS) {
    for (const service of ['lunch', 'dinner']) {
      for (const field of ['curry', 'rice']) {
        const value = input[day]?.[service]?.[field];
        if (value !== undefined && value !== null && typeof value !== 'string') {
          return res.status(400).json({ error: 'Dish names must be text.' });
        }
        if (typeof value === 'string' && value.trim().length > WEEKLY_MENU_DISH_MAX) {
          return res.status(400).json({ error: `Dish names can be at most ${WEEKLY_MENU_DISH_MAX} characters.` });
        }
      }
    }
  }
  const db = await getDb();
  const weeklyMenu = normalizeWeeklyMenu(input);
  db.data.settings = { ...getSettings(db.data), weeklyMenu };
  await db.write();
  res.json({ weeklyMenu });
});

// PATCH /api/admin/menu/:id - update price, availability and daily stock
app.patch('/api/admin/menu/:id', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Invalid admin key.' });
  const db = await getDb();
  const item = db.data.menu.find((candidate) => candidate.id === Number(req.params.id));
  if (!item) return res.status(404).json({ error: 'Menu item not found.' });
  const { available, dailyStock, price, variants } = req.body || {};
  if (typeof available !== 'boolean') return res.status(400).json({ error: 'Availability must be true or false.' });
  if (dailyStock !== null && (!Number.isInteger(Number(dailyStock)) || Number(dailyStock) < 0)) {
    return res.status(400).json({ error: 'Daily stock must be a non-negative number or empty.' });
  }

  const isValidPrice = (value) => Number.isFinite(Number(value)) && Number(value) > 0 && Number(value) <= 100000;
  if (price !== undefined) {
    if (!isValidPrice(price)) return res.status(400).json({ error: 'Price must be between 1 and 100000.' });
    item.price = Number(price);
  }
  // Priced variants are what the customer is actually charged, so they are
  // edited by label rather than replaced wholesale.
  if (variants !== undefined) {
    if (!Array.isArray(variants)) return res.status(400).json({ error: 'Variants must be a list.' });
    for (const entry of variants) {
      const existing = (item.variants || []).find((option) => option.label === entry?.label);
      if (!existing) return res.status(400).json({ error: `Unknown size "${entry?.label}".` });
      if (!isValidPrice(entry.price)) return res.status(400).json({ error: `Price for ${entry.label} must be between 1 and 100000.` });
      existing.price = Number(entry.price);
    }
  }

  item.available = available;
  item.dailyStock = dailyStock === null ? null : Number(dailyStock);
  await db.write();
  res.json(item);
});

// GET /api/holidays - list admin-added holidays
app.get('/api/holidays', async (req, res) => {
  const db = await getDb();
  res.json(db.data.holidays);
});

// GET /api/admin/verify - check whether the supplied admin key is valid, without mutating anything
app.get('/api/admin/verify', (req, res) => {
  if (!isAdmin(req)) {
    return res.status(403).json({ error: 'Invalid admin key.' });
  }
  res.json({ ok: true });
});

// POST /api/holidays - add a holiday (requires admin key)
app.post('/api/holidays', adminRateLimit, async (req, res) => {
  if (!isAdmin(req)) {
    return res.status(403).json({ error: 'Invalid admin key.' });
  }
  const { date, name } = req.body || {};
  if (!isValidDateString(date)) {
    return res.status(400).json({ error: 'Date must be in YYYY-MM-DD format.' });
  }
  if (typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ error: 'Holiday name is required.' });
  }

  const db = await getDb();
  if (db.data.holidays.some((h) => h.date === date)) {
    return res.status(409).json({ error: 'A holiday is already set for this date.' });
  }
  const holiday = { id: Date.now(), date, name: name.trim() };
  db.data.holidays.push(holiday);
  await db.write();

  // Work Week customers already paid for this day; tell them they can choose.
  const affected = db.data.subscriptions.filter((subscription) =>
    subscription.approved && subscriptionInService(subscription, db.data) &&
    pendingHolidayChoices(subscription, subscriptionHolidays(db.data)).some((entry) => entry.date === date));
  for (const subscription of affected) {
    await notifyUser(db, subscription.userId, {
      title: 'Kitchen holiday in your Work Week',
      body: `${holiday.name} on ${date}: we'll move that meal to the next working day, or you can take a wallet refund in the app.`,
      data: { type: 'holiday_choice', subscriptionId: subscription.id }
    });
  }
  res.status(201).json(holiday);
});

// DELETE /api/holidays/:id - remove a holiday (requires admin key)
app.delete('/api/holidays/:id', adminRateLimit, async (req, res) => {
  if (!isAdmin(req)) {
    return res.status(403).json({ error: 'Invalid admin key.' });
  }
  const db = await getDb();
  const before = db.data.holidays.length;
  db.data.holidays = db.data.holidays.filter((h) => h.id !== Number(req.params.id));
  if (db.data.holidays.length === before) {
    return res.status(404).json({ error: 'Holiday not found.' });
  }
  await db.write();
  res.status(204).end();
});

// GET /api/admin/settings - fetch subscription settings (requires admin key)
app.get('/api/admin/settings', async (req, res) => {
  if (!isAdmin(req)) {
    return res.status(403).json({ error: 'Invalid admin key.' });
  }
  const db = await getDb();
  res.json({ ...getSettings(db.data), onlinePaymentAvailable: YOUPI_CONFIGURED });
});

// PATCH /api/admin/settings - update subscription settings (requires admin key)
app.patch('/api/admin/settings', async (req, res) => {
  if (!isAdmin(req)) {
    return res.status(403).json({ error: 'Invalid admin key.' });
  }
  const input = req.body || {};
  const days = Number(input.subscriptionWorkingDays);
  if (!Number.isInteger(days) || days <= 0 || days > 365) {
    return res.status(400).json({ error: 'Subscription working days must be a positive number.' });
  }
  const db = await getDb();
  const settings = getSettings(db.data);
  const lunchCutoffTime = input.lunchCutoffTime ?? settings.lunchCutoffTime;
  const dinnerCutoffTime = input.dinnerCutoffTime ?? settings.dinnerCutoffTime;
  const validTime = /^([01]\d|2[0-3]):[0-5]\d$/;
  if (typeof lunchCutoffTime !== 'string' || typeof dinnerCutoffTime !== 'string' ||
      !validTime.test(lunchCutoffTime) || !validTime.test(dinnerCutoffTime) || lunchCutoffTime >= dinnerCutoffTime) {
    return res.status(400).json({ error: 'Enter valid IST cutoffs, with lunch earlier than dinner.' });
  }
  const deliveryTimeSlots = input.deliveryTimeSlots ?? settings.deliveryTimeSlots;
  if (!validDeliveryTimeSlots(deliveryTimeSlots)) {
    return res.status(400).json({ error: 'Enter lunch and dinner delivery windows, each ending after it starts, with lunch first.' });
  }
  const upiId = input.upiId === undefined ? settings.upiId : String(input.upiId).trim();
  if (!UPI_ID_PATTERN.test(upiId)) {
    return res.status(400).json({ error: 'Enter a valid UPI ID, like name@bank.' });
  }
  const onlinePaymentEnabled = typeof input.onlinePaymentEnabled === 'boolean' ? input.onlinePaymentEnabled : settings.onlinePaymentEnabled;
  // Switching on is refused until the gateway exists; an earlier "on" is left
  // alone so other settings stay saveable if the env vars are later removed.
  if (onlinePaymentEnabled && !settings.onlinePaymentEnabled && !YOUPI_CONFIGURED) {
    return res.status(400).json({ error: 'Online payment cannot be enabled: the YouPI gateway is not configured on the server.' });
  }
  const updates = {
    subscriptionWorkingDays: days,
    announcement: typeof input.announcement === 'string' ? input.announcement.trim().slice(0, 240) : settings.announcement,
    orderingPaused: typeof input.orderingPaused === 'boolean' ? input.orderingPaused : settings.orderingPaused,
    kitchenClosedDates: Array.isArray(input.kitchenClosedDates) && input.kitchenClosedDates.every(isValidDateString) ? input.kitchenClosedDates : settings.kitchenClosedDates,
    dailyOrderCapacity: Number.isInteger(Number(input.dailyOrderCapacity)) && Number(input.dailyOrderCapacity) > 0 ? Number(input.dailyOrderCapacity) : settings.dailyOrderCapacity,
    lunchCutoffTime,
    dinnerCutoffTime,
    deliveryTimeSlots,
    onlinePaymentEnabled,
    upiId
  };
  // The weekly menu has its own endpoint, so keep it when other settings change.
  db.data.settings = settings.weeklyMenu ? { ...updates, weeklyMenu: settings.weeklyMenu } : updates;
  await db.write();
  res.json({ ...updates, onlinePaymentAvailable: YOUPI_CONFIGURED });
});

// GET /api/subscriptions/me - list the current user's admin-approved Monthly and Weekly subscriptions
app.get('/api/subscriptions/me', async (req, res) => {
  const db = await getDb();
  const user = await getUserFromToken(db, req);
  if (!user) return res.status(401).json({ error: 'Not signed in.' });

  const result = db.data.subscriptions
    .filter((s) => s.userId === user.id && subscriptionInService(s, db.data))
    .map((subscription) => ({ ...subscription, ...buildSubscriptionSchedule(subscription, subscriptionHolidays(db.data)) }));

  res.json(result);
});

// POST /api/subscriptions/:id/holiday-choice - carry a holiday's meal forward, or refund it to the wallet
app.post('/api/subscriptions/:id/holiday-choice', async (req, res) => {
  const db = await getDb();
  const user = await getUserFromToken(db, req);
  if (!user) return res.status(401).json({ error: 'Not signed in.' });
  const subscription = db.data.subscriptions.find((entry) => entry.id === req.params.id && entry.userId === user.id);
  if (!subscription || !subscription.approved) return res.status(404).json({ error: 'Active subscription not found.' });
  const { date, choice } = req.body || {};
  if (!['carry', 'refund'].includes(choice)) return res.status(400).json({ error: 'Choose carry forward or refund.' });
  const holidays = subscriptionHolidays(db.data);
  const schedule = buildSubscriptionSchedule(subscription, holidays);
  const pending = schedule.pendingHolidayChoices.find((entry) => entry.date === date);
  if (!pending) return res.status(409).json({ error: 'That holiday has already been sorted out.' });

  subscription.holidayChoices ||= [];
  if (choice === 'refund') {
    subscription.workingDaysRequired = Math.max(0, Number(subscription.workingDaysRequired) - 1);
    recordWallet(db.data, user.id, pending.refundAmount, 'holiday_refund', { subscriptionId: subscription.id, date });
    subscription.holidayChoices.push({ date, choice, amount: pending.refundAmount, at: new Date().toISOString() });
  } else {
    subscription.holidayChoices.push({ date, choice, at: new Date().toISOString() });
  }
  await db.write();
  res.json({ ...subscription, ...buildSubscriptionSchedule(subscription, holidays) });
});

// POST /api/subscriptions/:id/skip - cancel one meal and carry it forward
app.post('/api/subscriptions/:id/skip', async (req, res) => {
  const db = await getDb();
  const user = await getUserFromToken(db, req);
  if (!user) return res.status(401).json({ error: 'Not signed in.' });

  const subscription = db.data.subscriptions.find((entry) => entry.id === req.params.id && entry.userId === user.id);
  if (!subscription || !subscription.approved) return res.status(404).json({ error: 'Active subscription not found.' });
  if (isShortPlan(subscriptionPlanKind(subscription))) {
    return res.status(409).json({ error: 'Weekly and Work Week packages cannot be skipped.' });
  }

  const { date, meal } = req.body || {};
  if (!isValidDateString(date) || !['lunch', 'dinner'].includes(meal)) {
    return res.status(400).json({ error: 'Choose a valid date and meal to skip.' });
  }
  const schedule = buildSubscriptionSchedule(subscription, subscriptionHolidays(db.data));
  if (date > schedule.carryForwardDeadline) {
    return res.status(409).json({ error: 'Cannot be carry forwarded beyond this date' });
  }
  const scheduledMeal = schedule.schedule.find((entry) => entry.date === date && entry.meal === meal);
  if (!scheduledMeal || scheduledMeal.status !== 'upcoming') {
    return res.status(409).json({ error: 'That meal is not an upcoming delivery in this subscription.' });
  }
  if (!canCancelSubscriptionMeal(date, meal)) {
    return res.status(409).json({ error: meal === 'lunch' ? 'Lunch can only be skipped before 11:00 AM IST on the same day.' : 'Dinner can only be skipped before 6:00 PM IST on the same day.' });
  }

  const skippedMeals = [...(subscription.skippedMeals || []), { date, meal, cancelledAt: new Date().toISOString() }];
  const projectedSchedule = buildSubscriptionSchedule({ ...subscription, skippedMeals }, subscriptionHolidays(db.data));
  if (projectedSchedule.mealsBeyondDeadline > 0) {
    return res.status(409).json({ error: 'Cannot be carry forwarded beyond this date' });
  }
  subscription.skippedMeals = skippedMeals;
  await db.write();

  // Only same-day skips change what the kitchen cooks today.
  if (date === todayISTStr()) {
    const customer = db.data.users.find((entry) => entry.id === subscription.userId);
    await notifyAdmins(db, {
      title: 'Meal skipped today',
      body: `${customer?.name || 'A customer'} skipped ${meal} for today (${subscription.itemName}).`,
      data: { type: 'meal_skipped', subscriptionId: subscription.id, date, meal }
    });
  }

  res.json({ ...subscription, ...projectedSchedule });
});

// POST /api/subscriptions/:id/skip-range - skip selected meals across a date range
app.post('/api/subscriptions/:id/skip-range', async (req, res) => {
  const db = await getDb();
  const user = await getUserFromToken(db, req);
  if (!user) return res.status(401).json({ error: 'Not signed in.' });

  const subscription = db.data.subscriptions.find((entry) => entry.id === req.params.id && entry.userId === user.id);
  if (!subscription || !subscription.approved) return res.status(404).json({ error: 'Active subscription not found.' });
  if (isShortPlan(subscriptionPlanKind(subscription))) {
    return res.status(409).json({ error: 'Weekly and Work Week packages cannot be skipped.' });
  }

  const { fromDate, toDate, meals } = req.body || {};
  if (!isValidDateString(fromDate) || !isValidDateString(toDate) || fromDate > toDate ||
      !Array.isArray(meals) || meals.length === 0 ||
      meals.some((meal) => !['lunch', 'dinner'].includes(meal)) ||
      new Set(meals).size !== meals.length) {
    return res.status(400).json({ error: 'Choose a valid date range and at least one meal to skip.' });
  }

  const schedule = buildSubscriptionSchedule(subscription, subscriptionHolidays(db.data));
  if (schedule.mealsBeyondDeadline > 0) {
    return res.status(409).json({ error: 'Cannot be carry forwarded beyond this date' });
  }
  if (meals.some((meal) => !schedule.mealSlots.includes(meal))) {
    return res.status(400).json({ error: 'Choose meals included in this subscription.' });
  }
  if (fromDate < todayISTStr()) {
    return res.status(400).json({ error: 'The date range cannot include past dates.' });
  }
  if (toDate > schedule.carryForwardDeadline) {
    return res.status(409).json({ error: 'Cannot be carry forwarded beyond this date' });
  }

  const selectedMeals = schedule.schedule.filter((entry) =>
    entry.date >= fromDate && entry.date <= toDate && meals.includes(entry.meal)
  );
  if (selectedMeals.length === 0) {
    return res.status(409).json({ error: 'No scheduled meals are available to skip in this date range.' });
  }
  if (selectedMeals.some((entry) => entry.status !== 'upcoming' || !entry.canCancel)) {
    return res.status(409).json({ error: 'Every selected meal in this range must still be available to skip.' });
  }

  const cancelledAt = new Date().toISOString();
  const skippedMeals = [
    ...(subscription.skippedMeals || []),
    ...selectedMeals.map(({ date, meal }) => ({ date, meal, cancelledAt }))
  ];
  const projectedSchedule = buildSubscriptionSchedule({ ...subscription, skippedMeals }, subscriptionHolidays(db.data));
  if (projectedSchedule.mealsBeyondDeadline > 0) {
    return res.status(409).json({ error: 'Cannot be carry forwarded beyond this date' });
  }

  subscription.skippedMeals = skippedMeals;
  await db.write();

  const today = todayISTStr();
  const skippedToday = selectedMeals.filter((entry) => entry.date === today);
  if (skippedToday.length > 0) {
    const customer = db.data.users.find((entry) => entry.id === subscription.userId);
    for (const entry of skippedToday) {
      await notifyAdmins(db, {
        title: 'Meal skipped today',
        body: `${customer?.name || 'A customer'} skipped ${entry.meal} for today (${subscription.itemName}).`,
        data: { type: 'meal_skipped', subscriptionId: subscription.id, date: entry.date, meal: entry.meal }
      });
    }
  }

  res.json({ ...subscription, ...projectedSchedule });
});

// GET /api/admin/subscriptions - list every user's Monthly and Weekly subscriptions (requires admin key)
app.get('/api/admin/subscriptions', async (req, res) => {
  if (!isAdmin(req)) {
    return res.status(403).json({ error: 'Invalid admin key.' });
  }
  const db = await getDb();
  const usersById = new Map(db.data.users.map((u) => [u.id, u]));
  const result = db.data.subscriptions.map((subscription) => {
    const schedule = buildSubscriptionSchedule(subscription, subscriptionHolidays(db.data));
    const user = usersById.get(subscription.userId);
    return {
      ...subscription,
      ...schedule,
      inService: subscriptionInService(subscription, db.data),
      customisation: subscription.customisation || db.data.orders.find((order) => order.id === subscription.orderId)?.items.find((item) => item.name === subscription.itemName)?.customisation || '',
      customerName: user?.name || 'Unknown',
      customerPhone: user?.phone || ''
    };
  });

  res.json(result);
});

// POST /api/admin/subscriptions - manually add an already-paid subscription
app.post('/api/admin/subscriptions', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Invalid admin key.' });
  const { userId, itemId, startDate } = req.body || {};
  const db = await getDb();
  const user = db.data.users.find((candidate) => candidate.id === Number(userId));
  if (!user) return res.status(404).json({ error: 'Registered user not found.' });
  const menuItem = db.data.menu.find((item) => item.id === Number(itemId));
  if (!menuItem || !isMealPlan(menuItem.name)) {
    return res.status(400).json({ error: 'Choose a monthly, weekly or work week package.' });
  }
  if (!isValidDateString(startDate)) return res.status(400).json({ error: 'Start date must be a valid YYYY-MM-DD date.' });
  const workWeek = mealPlanKind(menuItem.name) === 'workweek';
  if (workWeek && !isMonday(startDate)) return res.status(400).json({ error: 'Work Week plans start on a Monday.' });
  const holidays = subscriptionHolidays(db.data);
  const weekDates = workWeek ? workWeekDates(startDate) : [];
  const serviceDates = weekDates.filter((date) => isWorkingDay(date, holidays, true));
  if (workWeek && serviceDates.length === 0) return res.status(400).json({ error: 'The kitchen is closed all of that week. Choose another Monday.' });

  const subscription = {
    id: crypto.randomBytes(12).toString('hex'),
    userId: user.id,
    orderId: null,
    itemName: menuItem.name,
    planKind: mealPlanKind(menuItem.name),
    customisation: menuItem.variants?.[0]?.label || menuItem.customisations?.[0] || '',
    mealSlots: getSubscriptionMealSlots(menuItem.name),
    startDate,
    workingDaysRequired: workWeek ? serviceDates.length : planWorkingDays(menuItem.name, getSettings(db.data)),
    ...(workWeek ? {
      perDayPrice: workWeekPerDay(menuItem.variants?.[0]?.price ?? menuItem.price),
      knownHolidayDates: weekDates.filter((date) => !serviceDates.includes(date)),
      holidayChoices: []
    } : {}),
    skippedMeals: [],
    approved: true,
    source: 'admin_manual',
    createdAt: new Date().toISOString()
  };
  db.data.subscriptions.push(subscription);
  await db.write();
  res.status(201).json({
    ...subscription,
    ...buildSubscriptionSchedule(subscription, subscriptionHolidays(db.data)),
    customerName: user.name,
    customerPhone: user.phone
  });
});

// PATCH /api/admin/subscriptions/:id - adjust a subscription's start date or duration (requires admin key)
app.patch('/api/admin/subscriptions/:id', async (req, res) => {
  if (!isAdmin(req)) {
    return res.status(403).json({ error: 'Invalid admin key.' });
  }
  const db = await getDb();
  const subscription = db.data.subscriptions.find((s) => s.id === req.params.id);
  if (!subscription) return res.status(404).json({ error: 'Subscription not found.' });

  const { startDate, workingDaysRequired } = req.body || {};
  if (startDate !== undefined) {
    if (!isValidDateString(startDate)) {
      return res.status(400).json({ error: 'Start date must be in YYYY-MM-DD format.' });
    }
    if (subscriptionPlanKind(subscription) === 'workweek' && !isMonday(startDate)) {
      return res.status(400).json({ error: 'Work Week plans start on a Monday.' });
    }
    subscription.startDate = startDate;
  }
  if (workingDaysRequired !== undefined) {
    const days = Number(workingDaysRequired);
    if (!Number.isInteger(days) || days <= 0 || days > 365) {
      return res.status(400).json({ error: 'Working days must be a positive number.' });
    }
    subscription.workingDaysRequired = days;
  }
  await db.write();

  res.json({ ...subscription, ...buildSubscriptionSchedule(subscription, subscriptionHolidays(db.data)) });
});

// POST /api/admin/subscriptions/:id/meal - correct a past or missed meal.
// A customer's own skip is bound by same-day cutoffs, but the kitchen needs to
// fix a delivery that never happened, and that is always in the past.
app.post('/api/admin/subscriptions/:id/meal', async (req, res) => {
  if (!isAdmin(req)) {
    return res.status(403).json({ error: 'Invalid admin key.' });
  }
  const db = await getDb();
  const subscription = db.data.subscriptions.find((s) => s.id === req.params.id);
  if (!subscription) return res.status(404).json({ error: 'Subscription not found.' });

  const { date, meal, skipped, status } = req.body || {};
  if (!isValidDateString(date) || !['lunch', 'dinner'].includes(meal)) {
    return res.status(400).json({ error: 'Choose a valid date and meal.' });
  }
  // `skipped` is the older two-state form kept for installed admin builds.
  const next = status ?? (skipped === true ? 'skipped' : skipped === false ? 'pending' : undefined);
  if (!['delivered', 'skipped', 'maintenance', 'pending'].includes(next)) {
    return res.status(400).json({ error: 'Set the meal to delivered, skipped, maintenance or pending.' });
  }
  if (date < subscription.startDate) {
    return res.status(400).json({ error: 'That date is before the subscription started.' });
  }
  if (next === 'delivered' && date > todayISTStr()) {
    return res.status(400).json({ error: 'A meal cannot be marked delivered before its date.' });
  }

  const now = new Date().toISOString();
  subscription.skippedMeals = (subscription.skippedMeals || []).filter((entry) => !(entry.date === date && entry.meal === meal));
  subscription.deliveredMeals = (subscription.deliveredMeals || []).filter((entry) => !(entry.date === date && entry.meal === meal));
  subscription.maintenanceMeals = (subscription.maintenanceMeals || []).filter((entry) => !(entry.date === date && entry.meal === meal));
  if (next === 'skipped') {
    subscription.skippedMeals.push({ date, meal, cancelledAt: now, byAdmin: true });
  } else if (next === 'delivered') {
    subscription.deliveredMeals.push({ date, meal, deliveredAt: now, byAdmin: true });
  } else if (next === 'maintenance') {
    subscription.maintenanceMeals.push({ date, meal, recordedAt: now, byAdmin: true });
  }
  await db.write();

  res.json({ ...subscription, ...buildSubscriptionSchedule(subscription, subscriptionHolidays(db.data)) });
});

// POST /api/admin/subscriptions/maintenance - a kitchen-wide failure, applied
// to every subscriber due that meal. Marking them one by one invites missing
// someone on the day it matters most.
app.post('/api/admin/subscriptions/maintenance', async (req, res) => {
  if (!isAdmin(req)) {
    return res.status(403).json({ error: 'Invalid admin key.' });
  }
  const { date, meals } = req.body || {};
  if (!isValidDateString(date)) {
    return res.status(400).json({ error: 'Date must be in YYYY-MM-DD format.' });
  }
  if (!Array.isArray(meals) || meals.length === 0 || !meals.every((meal) => ['lunch', 'dinner'].includes(meal))) {
    return res.status(400).json({ error: 'Choose lunch, dinner or both.' });
  }
  if (date > todayISTStr()) {
    return res.status(400).json({ error: 'A kitchen issue cannot be recorded for a future day.' });
  }

  const db = await getDb();
  const holidays = subscriptionHolidays(db.data);
  const now = new Date().toISOString();
  const affected = [];

  for (const subscription of db.data.subscriptions) {
    if (!subscriptionInService(subscription, db.data)) continue;
    const { schedule } = buildSubscriptionSchedule(subscription, holidays);
    const applied = [];
    for (const meal of meals) {
      const entry = schedule.find((item) => item.date === date && item.meal === meal);
      // Already skipped, delivered or recorded: leave it alone. A customer who
      // skipped today was never expecting the meal.
      if (!entry || !['upcoming', 'elapsed'].includes(entry.status)) continue;
      subscription.maintenanceMeals ||= [];
      subscription.maintenanceMeals.push({ date, meal, recordedAt: now, byAdmin: true });
      applied.push(meal);
    }
    if (applied.length > 0) affected.push({ subscription, meals: applied });
  }

  await db.write();

  for (const { subscription, meals: applied } of affected) {
    const label = applied.length === 2 ? 'meals' : applied[0];
    await notifyUser(db, subscription.userId, {
      title: 'Your meal has been added back',
      body: `We could not deliver today's ${label}. It has been added back to your plan and your end date has moved out.`,
      data: { type: 'subscription_maintenance', subscriptionId: subscription.id, date }
    });
  }

  res.json({ date, meals, subscriptions: affected.length });
});

// PATCH /api/admin/subscriptions/:id/approve - make a pending subscription visible to the user (requires admin key)
app.patch('/api/admin/subscriptions/:id/approve', async (req, res) => {
  if (!isAdmin(req)) {
    return res.status(403).json({ error: 'Invalid admin key.' });
  }
  const db = await getDb();
  const subscription = db.data.subscriptions.find((s) => s.id === req.params.id);
  if (!subscription) return res.status(404).json({ error: 'Subscription not found.' });
  const order = db.data.orders.find((entry) => entry.id === subscription.orderId);
  if (subscription.deactivated || (subscription.orderId && (!order || paymentStatus(order) !== 'verified' || ['cancelled', 'refund_requested', 'refunded'].includes(order.status)))) {
    return res.status(409).json({ error: 'Verify payment for an active order before approving this subscription.' });
  }
  if (!subscription.approved) {
    const today = todayISTStr();
    const slots = getSubscriptionMealSlots(subscription.itemName);
    const start = new Date(`${today}T00:00:00Z`);
    if (slots.some((meal) => !canCancelSubscriptionMeal(today, meal))) start.setUTCDate(start.getUTCDate() + 1);
    const workWeek = subscriptionPlanKind(subscription) === 'workweek';
    // A Work Week plan runs Monday to Friday, so a late approval moves it to
    // the next Monday rather than starting mid-week.
    if (workWeek) {
      while (start.getUTCDay() !== 1) start.setUTCDate(start.getUTCDate() + 1);
    }
    const earliestDate = start.toISOString().slice(0, 10);
    if (subscription.startDate < earliestDate) {
      subscription.startDate = earliestDate;
      // Holidays in the new week weren't priced in, so each one is the
      // customer's to carry forward or refund.
      if (workWeek) subscription.knownHolidayDates = [];
    }
    subscription.approvedAt = new Date().toISOString();
  }
  subscription.approved = true;
  await db.write();

  await notifyUser(db, subscription.userId, {
    title: 'Subscription approved',
    body: `Your ${subscription.itemName} is active from ${subscription.startDate}.`,
    data: { type: 'subscription_approved', subscriptionId: subscription.id }
  });

  res.json({ ...subscription, ...buildSubscriptionSchedule(subscription, subscriptionHolidays(db.data)) });
});

// GET /api/admin/users - list all registered users (requires admin key)
app.get('/api/admin/users', async (req, res) => {
  if (!isAdmin(req)) {
    return res.status(403).json({ error: 'Invalid admin key.' });
  }
  const db = await getDb();
  res.json(db.data.users.map((user) => ({ ...publicUser(user), createdAt: user.createdAt })));
});

// POST /api/admin/users/:id/referrer - attach a referral that was missed at
// sign-up, then settle it if they have already ordered.
app.post('/api/admin/users/:id/referrer', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Invalid admin key.' });
  const db = await getDb();
  const user = db.data.users.find((entry) => entry.id === Number(req.params.id));
  if (!user) return res.status(404).json({ error: 'User not found.' });

  const code = String((req.body || {}).referralCode || '').trim().toUpperCase();
  if (!code) return res.status(400).json({ error: 'Enter the referral code they used.' });

  const referrer = db.data.users.find((entry) => entry.referralCode === code);
  if (!referrer) return res.status(400).json({ error: 'That referral code is not valid.' });
  if (referrer.id === user.id) return res.status(400).json({ error: 'Someone cannot refer themselves.' });
  if (user.referralRewardedAt) return res.status(409).json({ error: 'This customer has already been rewarded.' });
  if (referrer.referredBy === user.id) return res.status(409).json({ error: 'These two cannot refer each other.' });

  user.referredBy = referrer.id;
  await db.write();

  // A cancelled or refunded order is not a purchase worth rewarding.
  const qualifying = db.data.orders.find((order) =>
    order.userId === user.id &&
    paymentStatus(order) === 'verified' &&
    !['cancelled', 'refund_requested', 'refunded'].includes(order.status));
  if (qualifying) {
    await settleReferral(db, qualifying);
    await db.write();
  }

  res.json({
    referrer: publicUser(referrer),
    settled: Boolean(user.referralRewardedAt)
  });
});

// POST /api/admin/users/:id/wallet - adjust a balance by hand (requires admin key)
app.post('/api/admin/users/:id/wallet', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Invalid admin key.' });
  const db = await getDb();
  const user = db.data.users.find((entry) => entry.id === Number(req.params.id));
  if (!user) return res.status(404).json({ error: 'User not found.' });

  const { amount, note } = req.body || {};
  const value = Number(amount);
  if (!Number.isFinite(value) || value === 0 || Math.abs(value) > 100000) {
    return res.status(400).json({ error: 'Enter an amount between -100000 and 100000.' });
  }
  if (Number(user.walletBalance || 0) + value < 0) {
    return res.status(409).json({ error: `That would overdraw the wallet. Balance is ₹${Number(user.walletBalance || 0)}.` });
  }

  const entry = recordWallet(db.data, user.id, value, 'admin_adjustment', {
    note: typeof note === 'string' ? note.trim().slice(0, 140) : ''
  });
  await db.write();

  await notifyUser(db, user.id, {
    title: value > 0 ? `₹${value} added to your wallet` : `₹${Math.abs(value)} removed from your wallet`,
    body: entry.note || 'Your wallet balance has been updated by House of Shrish.',
    data: { type: 'wallet_credit', amount: String(value) }
  });

  res.json({ balance: user.walletBalance, entry });
});

// DELETE /api/admin/users/:id - remove a registered user and their sessions/subscriptions (requires admin key)
app.delete('/api/admin/users/:id', async (req, res) => {
  if (!isAdmin(req)) {
    return res.status(403).json({ error: 'Invalid admin key.' });
  }
  const db = await getDb();
  const userId = Number(req.params.id);
  const before = db.data.users.length;
  purgeUserData(db.data, userId);
  if (db.data.users.length === before) {
    return res.status(404).json({ error: 'User not found.' });
  }
  await db.write();
  res.status(204).end();
});

// POST /api/admin/reset - erase customer, driver and order history (requires admin key)
app.post('/api/admin/reset', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Invalid admin key.' });
  if ((req.body || {}).confirm !== 'ERASE') {
    return res.status(400).json({ error: 'Type ERASE to confirm this cannot be undone.' });
  }

  const db = await getDb();
  const counts = {
    orders: db.data.orders.length,
    subscriptions: db.data.subscriptions.length,
    users: db.data.users.length,
    drivers: (db.data.drivers || []).length
  };

  const snapshotId = await saveResetSnapshot({
    takenAt: new Date().toISOString(),
    orders: db.data.orders,
    subscriptions: db.data.subscriptions,
    users: db.data.users,
    drivers: db.data.drivers || [],
    deviceTokens: db.data.deviceTokens || [],
    walletEntries: db.data.walletEntries || []
  });

  db.data.orders = [];
  db.data.subscriptions = [];
  db.data.users = [];
  db.data.sessions = [];
  db.data.passwordResetRequests = [];
  db.data.drivers = [];
  db.data.driverSessions = [];
  // Admin devices keep their registration, or this console would go silent
  // until someone reopened it.
  db.data.deviceTokens = (db.data.deviceTokens || []).filter((entry) => entry.isAdmin);
  db.data.walletEntries = [];

  await db.write();
  res.json({ ...counts, snapshotId });
});

// POST /api/admin/purge-test-data - remove every customer except the phones kept, with their orders
app.post('/api/admin/purge-test-data', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Invalid admin key.' });
  const { keepPhones, confirm } = req.body || {};
  if (confirm !== 'DELETE') return res.status(400).json({ error: 'Type DELETE to confirm this cannot be undone.' });
  const phones = Array.isArray(keepPhones) ? [...new Set(keepPhones.map((phone) => String(phone).trim()))] : [];
  if (phones.length === 0 || phones.some((phone) => !/^\d{10}$/.test(phone))) {
    return res.status(400).json({ error: 'Enter the 10-digit phone number of every customer to keep.' });
  }

  const db = await getDb();
  const kept = db.data.users.filter((user) => phones.includes(user.phone));
  // A mistyped number would otherwise delete the very customer it meant to keep.
  const missing = phones.filter((phone) => !kept.some((user) => user.phone === phone));
  if (missing.length > 0) return res.status(400).json({ error: `No customer has the number ${missing.join(', ')}.` });

  const keptIds = new Set(kept.map((user) => user.id));
  const keepsUser = (entry) => keptIds.has(entry.userId);
  const keepsOrder = (order) => (order.userId ? keptIds.has(order.userId) : phones.includes(order.customer?.phone));
  const orders = db.data.orders.filter(keepsOrder);
  const keptOrderIds = new Set(orders.map((order) => order.id));

  const snapshotId = await saveResetSnapshot({
    takenAt: new Date().toISOString(),
    kind: 'purge-test-data',
    keepPhones: phones,
    orders: db.data.orders,
    subscriptions: db.data.subscriptions,
    users: db.data.users,
    deviceTokens: db.data.deviceTokens || [],
    walletEntries: db.data.walletEntries || [],
    feedback: db.data.feedback || []
  });

  const removed = {
    orders: db.data.orders.length - orders.length,
    users: db.data.users.length - kept.length,
    subscriptions: db.data.subscriptions.filter((entry) => !keepsUser(entry)).length
  };
  db.data.orders = orders;
  db.data.users = kept;
  db.data.sessions = db.data.sessions.filter(keepsUser);
  db.data.subscriptions = db.data.subscriptions.filter(keepsUser);
  db.data.passwordResetRequests = (db.data.passwordResetRequests || []).filter(keepsUser);
  db.data.walletEntries = (db.data.walletEntries || []).filter(keepsUser);
  db.data.feedback = (db.data.feedback || []).filter(keepsUser);
  db.data.deviceTokens = (db.data.deviceTokens || []).filter((entry) =>
    entry.isAdmin || keepsUser(entry) || (!entry.userId && keptOrderIds.has(entry.orderId)));
  // A referrer who was test data can no longer be rewarded.
  for (const user of kept) {
    if (user.referredBy && !keptIds.has(user.referredBy)) delete user.referredBy;
  }

  await db.write();
  res.json({ ...removed, kept: kept.map((user) => user.name), snapshotId });
});

// GET /api/admin/password-reset-requests - list open reset requests
app.get('/api/admin/password-reset-requests', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Invalid admin key.' });
  const db = await getDb();
  const usersById = new Map(db.data.users.map((user) => [user.id, user]));
  const now = Date.now();
  const requests = (db.data.passwordResetRequests || [])
    .filter((entry) => entry.status !== 'completed')
    .sort((left, right) => right.requestedAt.localeCompare(left.requestedAt))
    .map(({ keyHash, ...entry }) => ({
      ...entry,
      status: entry.status === 'key_issued' && entry.expiresAt <= now ? 'expired' : entry.status,
      customerName: usersById.get(entry.userId)?.name || 'Unknown',
      phone: usersById.get(entry.userId)?.phone || entry.phone
    }));
  res.json(requests);
});

// POST /api/admin/password-reset-requests/:id/issue-key - issue a one-time key for the user
app.post('/api/admin/password-reset-requests/:id/issue-key', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Invalid admin key.' });
  const db = await getDb();
  db.data.passwordResetRequests ||= [];
  const resetRequest = db.data.passwordResetRequests.find((entry) => entry.id === req.params.id);
  if (!resetRequest || resetRequest.status === 'completed') return res.status(404).json({ error: 'Open reset request not found.' });

  const now = Date.now();
  const resetKey = crypto.randomBytes(12).toString('hex').toUpperCase();
  const expiresAt = now + 30 * 60 * 1000;
  resetRequest.status = 'key_issued';
  resetRequest.keyHash = crypto.createHash('sha256').update(resetKey).digest('hex');
  resetRequest.issuedAt = new Date(now).toISOString();
  resetRequest.expiresAt = expiresAt;
  await db.write();
  res.json({ resetKey, expiresAt });
});

// GET /api/admin/orders - operational order queue
app.get('/api/admin/orders', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Invalid admin key.' });
  const db = await getDb();
  res.json(db.data.orders
    .slice()
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    // The pin is customer-supplied and sets the delivery charge and radius
    // check, so admins see its distance to compare with the written address.
    .map(({ accessToken, ...order }) => {
      const { lat, lng } = order.customer || {};
      const hasPin = Number.isFinite(lat) && Number.isFinite(lng);
      return { ...order, pinDistanceKm: hasPin ? Number(distanceFromKitchenKm(lat, lng).toFixed(1)) : null };
    }));
});

// PATCH /api/admin/orders/:id/status - update fulfillment or refund status
app.patch('/api/admin/orders/:id/status', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Invalid admin key.' });
  const allowedStatuses = ['paid', 'preparing', 'out_for_delivery', 'delivered', 'cancelled', 'refund_requested', 'refunded'];
  const { status } = req.body || {};
  if (!allowedStatuses.includes(status)) return res.status(400).json({ error: 'Invalid order status.' });
  const db = await getDb();
  const order = db.data.orders.find((candidate) => candidate.id === Number(req.params.id));
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  const transitions = {
    pending_payment: ['cancelled'],
    payment_review: ['paid', 'cancelled'],
    paid: ['preparing', 'cancelled', 'refund_requested'],
    preparing: ['out_for_delivery', 'cancelled'],
    out_for_delivery: ['delivered'],
    delivered: ['refund_requested'],
    cancelled: ['refund_requested'],
    refund_requested: ['refunded'],
    refunded: []
  };
  if (!(transitions[order.status] || []).includes(status)) return res.status(409).json({ error: 'Invalid order status transition.' });
  if (['preparing', 'out_for_delivery', 'delivered', 'refund_requested', 'refunded'].includes(status) && paymentStatus(order) !== 'verified') {
    return res.status(409).json({ error: 'Verified payment is required for this action.' });
  }
  if (['preparing', 'out_for_delivery', 'delivered'].includes(status) && order.items.every((item) => isMealPlan(item.name))) {
    return res.status(409).json({ error: 'Meal package purchases use subscription approval, not delivery stages.' });
  }
  if (status === 'paid') {
    order.paymentStatus = 'verified';
    order.paymentVerifiedAt = new Date().toISOString();
    issueInvoice(db.data, order);
  }
  // Settled on any verified-payment stage, not just the moment of verification,
  // so an order verified before referrals existed still pays out. The reward is
  // guarded against repeating.
  if (['paid', 'preparing', 'out_for_delivery', 'delivered'].includes(status)) {
    await settleReferral(db, order);
  }
  if (['cancelled', 'refund_requested', 'refunded'].includes(status)) {
    order.paymentStatus = paymentStatus(order);
    deactivateSubscriptions(db.data, order);
    returnWalletCredit(db.data, order);
    reverseReferral(db.data, order);
  }
  order.status = status;
  order.statusUpdatedAt = new Date().toISOString();
  if (status === 'refunded') order.refundedAt = order.statusUpdatedAt;
  await db.write();

  const announcements = {
    paid: ['Payment confirmed', `We have verified your payment for order #${order.orderNumber}.`],
    preparing: ['Order being prepared', `Order #${order.orderNumber} is now being prepared.`],
    out_for_delivery: ['Out for delivery', `Order #${order.orderNumber} is on its way.`],
    delivered: ['Delivered', `Order #${order.orderNumber} · ${deliveredNote(db.data, order)}`]
  };
  const announcement = announcements[status];
  if (announcement) {
    await notifyOrder(db, order, {
      title: announcement[0],
      body: announcement[1],
      data: { type: 'order_status', orderId: order.id, status }
    });
  }

  const { accessToken, ...safeOrder } = order;
  res.json(safeOrder);
});

// Orders that are still holding stock without having been paid for. A signed-in
// customer is matched on their account; a guest on the phone number they gave.
function unsettledOrders(data, user, phone) {
  return data.orders.filter((order) => {
    if (!['pending_payment', 'payment_review'].includes(order.status)) return false;
    if (!reservesStock(order)) return false;
    return user ? order.userId === user.id : !order.userId && order.customer?.phone === phone;
  });
}

// POST /api/orders - place a new order
app.post('/api/orders', orderRateLimit, async (req, res) => {
  const { items, customer, subscriptionStartDate, useWallet } = req.body || {};

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'Order must include at least one item.' });
  }
  if (!customer || typeof customer.name !== 'string' || !customer.name.trim()) {
    return res.status(400).json({ error: 'Customer name is required.' });
  }
  if (typeof customer.phone !== 'string' || !/^\d{10}$/.test(customer.phone.trim())) {
    return res.status(400).json({ error: 'A valid 10-digit phone number is required.' });
  }
  if (typeof customer.address !== 'string' || !customer.address.trim()) {
    return res.status(400).json({ error: 'Delivery address is required.' });
  }
  if (!validDeliveryDetails(customer)) return res.status(400).json({ error: 'Enter a flat/door number and valid 6-digit pincode.' });
  if ((customer.lat != null && (!Number.isFinite(customer.lat) || Math.abs(customer.lat) > 90)) ||
      (customer.lng != null && (!Number.isFinite(customer.lng) || Math.abs(customer.lng) > 180))) return res.status(400).json({ error: 'Invalid delivery coordinates.' });
  const db = await getDb();
  const settings = getSettings(db.data);
  if (settings.orderingPaused) return res.status(409).json({ error: 'Ordering is temporarily paused.' });
  const today = todayISTStr();
  if (settings.kitchenClosedDates.includes(today)) return res.status(409).json({ error: 'The kitchen is closed today.' });
  const menuById = new Map(db.data.menu.map((item) => [item.id, item]));
  const includesSingleMeal = items.some((line) =>
    menuById.get(Number(line.id))?.name.trim().toLowerCase() === 'single meal'
  );
  if (includesSingleMeal && !isWorkingDay(today, subscriptionHolidays(db.data))) {
    return res.status(409).json({ error: 'Single Meal is unavailable on Sundays and kitchen holidays.' });
  }

  // Meals are limited by distance; ladoos need a pin to calculate any
  // applicable delivery charge. Other sweets can still be ordered without one.
  const needsLocalDelivery = items.some((line) => requiresLocalDelivery(menuById.get(Number(line.id))));
  const hasDryFruitsLadoo = items.some((line) => isDryFruitsLadoo(menuById.get(Number(line.id))));
  let distanceKm = 0;
  if (needsLocalDelivery || hasDryFruitsLadoo) {
    if (customer.lat == null || customer.lng == null) {
      return res.status(400).json({
        error: needsLocalDelivery
          ? 'Pin your delivery location on the map to order meals.'
          : 'Pin your delivery location on the map to calculate the Dry Fruits Ladoo delivery charge.'
      });
    }
    distanceKm = distanceFromKitchenKm(customer.lat, customer.lng);
    if (needsLocalDelivery && distanceKm > DELIVERY_RADIUS_KM) {
      return res.status(409).json({ error: OUT_OF_RANGE_MESSAGE });
    }
  }
  const deliveryCharge = hasDryFruitsLadoo ? ladooDeliveryCharge(distanceKm) : 0;
  const cutoffExempt = items.every((line) => {
    const menuItem = menuById.get(Number(line.id));
    return menuItem && (isMealPlan(menuItem.name) || menuItem.id === 6);
  });
  const mealService = cutoffExempt ? null : getOrderMealService(settings);
  if (!cutoffExempt && !mealService) {
    return res.status(409).json({ error: `Single Meal orders close at ${settings.dinnerCutoffTime} IST. Lunch cutoff is ${settings.lunchCutoffTime} IST.` });
  }
  for (const line of items) {
    const menuItem = menuById.get(Number(line.id));
    if (line.mealService !== undefined) {
      if (menuItem?.name.toLowerCase() !== 'single meal' ||
          !['lunch', 'dinner'].includes(line.mealService)) {
        return res.status(400).json({ error: 'Single Meal is for lunch or dinner only. Remove it from your cart and add it again.' });
      }
      if (!mealServiceIsOpen(line.mealService, settings)) {
        return res.status(409).json({ error: 'That meal service has passed its cutoff.' });
      }
    }
  }
  const requestedMeals = items.reduce((total, line) => {
    const item = menuById.get(Number(line.id));
    if (item?.category !== 'Pure Veg Meals' ||
        isMealPlan(item.name)) return total;
    const service = item.name.toLowerCase() === 'single meal'
      ? line.mealService || mealService
      : mealService;
    return total + Number(line.quantity) * (service === 'both' ? 2 : 1);
  }, 0);
  if (requestedMeals > 0 && kitchenMealCount(db.data, today) + requestedMeals > settings.dailyOrderCapacity) return res.status(409).json({ error: 'Kitchen capacity for today has been reached.' });

  const user = await getUserFromToken(db, req);

  const unsettled = unsettledOrders(db.data, user, customer.phone.trim());
  if (unsettled.length >= MAX_UNSETTLED_ORDERS) {
    return res.status(429).json({ error: `You have ${unsettled.length} orders still awaiting payment. Please pay or cancel one before placing another.` });
  }

  const requiresAccount = items.some((line) => {
    const menuItem = menuById.get(Number(line.id));
    return menuItem && isMealPlan(menuItem.name);
  });
  if (requiresAccount && !user) {
    return res.status(401).json({ error: 'Please sign up or log in to order meal packages.' });
  }
  const preferredStartDate = subscriptionStartDate ?? todayISTStr();
  if (requiresAccount && (!isValidDateString(preferredStartDate) || preferredStartDate < todayISTStr())) {
    return res.status(400).json({ error: 'Choose a valid subscription start date from today onward (IST).' });
  }

  let total = 0;
  const orderItems = [];
  const workWeekLines = new Map();
  for (const line of items) {
    const menuItem = menuById.get(Number(line.id));
    const quantity = Number(line.quantity);
    if (!menuItem || !Number.isInteger(quantity) || quantity <= 0 || quantity > 50) {
      return res.status(400).json({ error: 'Invalid item in cart.' });
    }
    if (menuItem.available === false) return res.status(409).json({ error: `${menuItem.name} is currently unavailable.` });
    const requestedForItem = items.filter((item) => Number(item.id) === menuItem.id).reduce((total, item) => total + Number(item.quantity), 0);
    if (isMealPlan(menuItem.name) && requestedForItem !== 1) return res.status(400).json({ error: 'Order one subscription per meal package at a time.' });
    if (Number.isInteger(menuItem.dailyStock)) {
      const requestedStock = items.filter((item) => Number(item.id) === menuItem.id)
        .reduce((sum, item) => sum + Number(item.quantity) * (item.mealService === 'both' ? 2 : 1), 0);
      if (stockUsed(db.data, today, menuItem.id) + requestedStock > menuItem.dailyStock) return res.status(409).json({ error: `${menuItem.name} has reached its daily stock limit.` });
    }
    let customisation = '';
    let unitPrice = menuItem.price;
    if (Array.isArray(menuItem.variants) && menuItem.variants.length > 0) {
      const variant = menuItem.variants.find((option) => option.label === line.customisation);
      if (!variant) {
        const what = menuItem.category === 'Pure Veg Meals' ? 'meal box' : 'size';
        return res.status(400).json({ error: `That ${what} for ${menuItem.name} has changed. Remove it from your cart and add it again.` });
      }
      customisation = variant.label;
      unitPrice = variant.price;
    } else if (Array.isArray(menuItem.customisations) && menuItem.customisations.length > 0) {
      if (!menuItem.customisations.includes(line.customisation)) {
        return res.status(400).json({ error: `Invalid customisation for ${menuItem.name}.` });
      }
      customisation = line.customisation;
    }
    const isMeal = menuItem.category === 'Pure Veg Meals' &&
      !isMealPlan(menuItem.name);
    const lineMealService = isMeal
      ? menuItem.name.toLowerCase() === 'single meal'
        ? line.mealService || mealService
        : mealService
      : null;
    let workWeek = null;
    if (mealPlanKind(menuItem.name) === 'workweek') {
      const monday = line.startDate ?? subscriptionStartDate ?? nextMondayIST();
      if (!isMonday(monday) || monday < todayISTStr()) {
        return res.status(400).json({ error: 'Work Week plans start on a Monday. Choose a Monday from today onward.' });
      }
      const holidays = subscriptionHolidays(db.data);
      const dates = workWeekDates(monday);
      const serviceDates = dates.filter((date) => isWorkingDay(date, holidays, true));
      if (serviceDates.length === 0) {
        return res.status(400).json({ error: 'The kitchen is closed all of that week. Choose another Monday.' });
      }
      workWeek = {
        startDate: monday,
        days: serviceDates.length,
        perDayPrice: workWeekPerDay(unitPrice),
        knownHolidayDates: dates.filter((date) => !serviceDates.includes(date) && new Date(`${date}T00:00:00Z`).getUTCDay() !== 0)
      };
      unitPrice = workWeekPrice(unitPrice, workWeek.days);
    }
    // Each plan may carry its own start date; older clients send one per order.
    let planStart = workWeek?.startDate ?? null;
    if (!workWeek && isMealPlan(menuItem.name)) {
      planStart = line.startDate ?? preferredStartDate;
      if (!isValidDateString(planStart) || planStart < todayISTStr()) {
        return res.status(400).json({ error: `Choose a start date from today onward for ${menuItem.name}.` });
      }
    }
    const portionCount = lineMealService === 'both' ? 2 : 1;
    const orderPrice = unitPrice * portionCount;
    total += orderPrice * quantity;
    orderItems.push({
      id: menuItem.id,
      name: menuItem.name,
      price: orderPrice,
      quantity,
      customisation,
      ...(lineMealService ? { mealService: lineMealService } : {}),
      ...(planStart ? { startDate: planStart } : {}),
      ...(workWeek ? { days: workWeek.days } : {})
    });
    if (workWeek) workWeekLines.set(menuItem.id, workWeek);
  }

  const requestedMealServices = new Set(orderItems.flatMap((item) =>
    mealServiceSlots(item.mealService)
  ));
  const mealServices = ['lunch', 'dinner'].filter((service) =>
    requestedMealServices.has(service)
  );
  const orderMealService = mealServices.length > 1
    ? 'both'
    : mealServices[0] || mealService;

  const orderId = crypto.randomBytes(6).readUIntBE(0, 6);
  const accessToken = crypto.randomBytes(24).toString('hex');
  const now = new Date();
  const todayKey = now.toISOString().slice(0, 10);
  const ordersToday = db.data.orders.filter((o) => o.createdAt.slice(0, 10) === todayKey).length;

  const tax = gstBreakdown(total);
  // The bill including GST, before any wallet credit is applied.
  const subtotal = tax.total + deliveryCharge;
  total = subtotal;
  let walletApplied = 0;
  if (useWallet && user) {
    walletApplied = Math.min(Number(user.walletBalance || 0), subtotal);
    total = Number((subtotal - walletApplied).toFixed(2));
  }

  const order = {
    id: orderId,
    orderNumber: buildOrderNumber(now, ordersToday + 1),
    items: orderItems,
    taxableValue: tax.taxableValue,
    cgstRate: CGST_RATE,
    cgst: tax.cgst,
    sgstRate: SGST_RATE,
    sgst: tax.sgst,
    roundOff: tax.roundOff,
    deliveryCharge,
    subtotal,
    walletApplied,
    total,
    userId: user?.id || null,
    accessToken,
    mealService: orderMealService,
    mealServices,
    scheduledDate: mealServices.length > 0 ? today : null,
    timeSlot: orderMealService,
    ...(mealServices.length > 1 ? {
      outForDeliveryServices: [],
      deliveredServices: []
    } : {}),
    customer: {
      name: customer.name.trim(),
      phone: customer.phone.trim(),
      address: customer.address.trim(),
      flatNumber: customer.flatNumber.trim(),
      pincode: customer.pincode.trim(),
      lat: Number.isFinite(customer.lat) ? customer.lat : null,
      lng: Number.isFinite(customer.lng) ? customer.lng : null
    },
    status: 'pending_payment',
    paymentStatus: 'unpaid',
    createdAt: new Date().toISOString()
  };

  db.data.orders.push(order);

  if (walletApplied > 0) {
    recordWallet(db.data, user.id, -walletApplied, 'order_payment', { orderId: order.id });
    // Nothing is owed, so there is no payment for an admin to verify.
    if (total === 0) {
      order.status = 'paid';
      order.paymentStatus = 'verified';
      order.paymentVerifiedAt = new Date().toISOString();
      order.settledFromWallet = true;
      issueInvoice(db.data, order);
    }
  }

  if (user) {
    const startDate = preferredStartDate;
    for (const item of orderItems) {
      if (isMealPlan(item.name)) {
        const workWeek = workWeekLines.get(item.id);
        db.data.subscriptions.push({
          id: `${order.id}-${item.id}`,
          userId: user.id,
          orderId: order.id,
          itemName: item.name,
          planKind: mealPlanKind(item.name),
          customisation: item.customisation,
          mealSlots: getSubscriptionMealSlots(item.name),
          startDate: item.startDate ?? startDate,
          workingDaysRequired: workWeek ? workWeek.days : planWorkingDays(item.name, settings),
          ...(workWeek ? { perDayPrice: workWeek.perDayPrice, knownHolidayDates: workWeek.knownHolidayDates, holidayChoices: [] } : {}),
          skippedMeals: [],
          approved: false,
          createdAt: new Date().toISOString()
        });
      }
    }
  }

  await db.write();

  const upiUri = upiPaymentUri(getSettings(db.data), total, order.id);

  const newSubscriptions = orderItems.filter((item) => isMealPlan(item.name));
  await notifyAdmins(db, {
    title: newSubscriptions.length > 0 ? 'New subscription order' : 'New order',
    body: `#${order.orderNumber} · ₹${total} · ${order.customer.name}` +
      (newSubscriptions.length > 0 ? ` · ${newSubscriptions.map((item) => item.name).join(', ')} awaiting approval` : ''),
    data: {
      type: newSubscriptions.length > 0 ? 'new_subscription' : 'new_order',
      orderId: order.id,
      orderNumber: order.orderNumber
    }
  });

  res.status(201).json({ order: { ...order, accessToken: undefined }, upiUri, accessToken });
});

// PATCH /api/orders/:id/mark-paid - mark an order as paid (called once user confirms payment)
app.patch('/api/orders/:id/mark-paid', async (req, res) => {
  const db = await getDb();
  const order = db.data.orders.find((o) => o.id === Number(req.params.id));
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  const user = await getUserFromToken(db, req);
  if (!canAccessOrder(order, user, req)) return res.status(403).json({ error: 'You cannot update this order.' });
  if (order.status !== 'pending_payment') return res.status(409).json({ error: 'This order is no longer awaiting payment.' });
  if (!reservesStock(order)) return res.status(409).json({ error: 'This unpaid order has expired. Please place a new order.' });
  order.status = 'payment_review';
  order.paymentStatus = 'awaiting_verification';
  order.paymentSubmittedAt = new Date().toISOString();
  await db.write();

  // Nothing moves until an admin verifies this, so it has to be announced.
  await notifyAdmins(db, {
    title: 'Payment awaiting verification',
    body: `#${order.orderNumber} · ₹${order.total} · ${order.customer.name} submitted payment.`,
    data: { type: 'payment_review', orderId: order.id, orderNumber: order.orderNumber }
  });

  const { accessToken, ...safeOrder } = order;
  res.json(safeOrder);
});

// POST /api/orders/:id/online-payment - open a YouPI checkout session for an unpaid order
app.post('/api/orders/:id/online-payment', orderRateLimit, async (req, res) => {
  const db = await getDb();
  if (!onlinePaymentActive(getSettings(db.data))) return res.status(404).json({ error: 'Online payment is not available.' });
  const order = db.data.orders.find((o) => o.id === Number(req.params.id));
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  const user = await getUserFromToken(db, req);
  if (!canAccessOrder(order, user, req)) return res.status(403).json({ error: 'You cannot update this order.' });
  if (order.status !== 'pending_payment') return res.status(409).json({ error: 'This order is no longer awaiting payment.' });
  if (!reservesStock(order)) return res.status(409).json({ error: 'This unpaid order has expired. Please place a new order.' });
  if (!(Number(order.total) > 0)) return res.status(409).json({ error: 'Nothing is owed on this order.' });

  let session;
  try {
    const response = await fetch(`${YOUPI_API_URL}/api/v1/payments`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Merchant-Id': YOUPI_MERCHANT_ID
      },
      body: JSON.stringify({
        orderId: `${YOUPI_ORDER_PREFIX}${order.id}`,
        amount: Number(order.total).toFixed(2),
        currency: 'INR',
        description: `${MERCHANT_NAME} order #${order.orderNumber}`,
        returnUrl: `${PUBLIC_SITE_URL}/payment/${order.id}`,
        customer: { name: order.customer.name, fullName: order.customer.name, phoneNumber: order.customer.phone },
        metadata: { orderNumber: order.orderNumber }
      }),
      signal: AbortSignal.timeout(10000)
    });
    session = await response.json().catch(() => null);
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${session?.error || ''}`);
    // Clients navigate straight to this URL, so only a web address is accepted.
    if (!session?.paymentId || !/^https?:\/\//i.test(String(session.checkoutUrl || ''))) throw new Error('Malformed gateway response.');
  } catch (err) {
    console.error('YouPI create payment failed:', err.message);
    return res.status(502).json({ error: 'Online payment is unavailable right now. Please scan the UPI QR instead.' });
  }

  order.youpi ||= { paymentIds: [] };
  if (!order.youpi.paymentIds.includes(session.paymentId)) order.youpi.paymentIds = [...order.youpi.paymentIds, session.paymentId].slice(-20);
  order.youpi.checkoutUrl = session.checkoutUrl;
  order.youpi.startedAt = new Date().toISOString();
  await db.write();
  res.json({ paymentId: session.paymentId, checkoutUrl: session.checkoutUrl });
});

// GET /api/orders/me - authenticated customer's order history
app.get('/api/orders/me', async (req, res) => {
  const db = await getDb();
  const user = await getUserFromToken(db, req);
  if (!user) return res.status(401).json({ error: 'Not signed in.' });
  res.json(db.data.orders.filter((order) => order.userId === user.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(({ accessToken, ...order }) => order));
});

// GET /api/orders/:id - fetch a single order's status
app.get('/api/orders/:id', async (req, res) => {
  const db = await getDb();
  const order = db.data.orders.find((o) => o.id === Number(req.params.id));
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  const user = await getUserFromToken(db, req);
  if (!canAccessOrder(order, user, req)) return res.status(403).json({ error: 'You cannot access this order.' });
  const { accessToken, ...safeOrder } = order;
  res.json({ ...safeOrder, upiUri: upiPaymentUri(getSettings(db.data), order.total, order.id) });
});

// GET /api/orders/:id/track - live driver position and ETA for the customer
app.get('/api/orders/:id/track', async (req, res) => {
  const db = await getDb();
  const order = db.data.orders.find((o) => o.id === Number(req.params.id));
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  const user = await getUserFromToken(db, req);
  if (!canAccessOrder(order, user, req)) return res.status(403).json({ error: 'You cannot track this order.' });

  // A driver's position is only ever exposed while they are actually carrying
  // this customer's food.
  if (order.status !== 'out_for_delivery') {
    return res.json({ status: order.status, trackable: false, note: order.status === 'delivered' ? deliveredNote(db.data, order) : null, driver: null, destination: null, stopsAway: null, distanceKm: null, etaMinutes: null });
  }

  const driver = trackingDriver(db.data, order);
  const fix = driverFix(driver);
  if (!fix) {
    return res.json({ status: order.status, trackable: false, driver: driver ? { name: driver.name, phone: driver.phone } : null, destination: null, stopsAway: null, distanceKm: null, etaMinutes: null });
  }

  const estimate = estimateArrival(db.data, order, fix);
  res.json({
    status: order.status,
    trackable: true,
    driver: { name: driver.name, phone: driver.phone, lat: fix.lat, lng: fix.lng, updatedAt: fix.at },
    ...estimate
  });
});

// GET /api/wallet - balance and the entries behind it
app.get('/api/wallet', async (req, res) => {
  const db = await getDb();
  const user = await getUserFromToken(db, req);
  if (!user) return res.status(401).json({ error: 'Not signed in.' });

  const entries = (db.data.walletEntries || [])
    .filter((entry) => entry.userId === user.id)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, 50);
  res.json({ balance: Number(user.walletBalance || 0), reward: REFERRAL_REWARD, entries });
});

// POST /api/feedback - a signed-in customer tells us how we are doing
app.post('/api/feedback', feedbackRateLimit, async (req, res) => {
  const db = await getDb();
  const user = await getUserFromToken(db, req);
  if (!user) return res.status(401).json({ error: 'Not signed in.' });

  const { type, message } = req.body || {};
  if (!FEEDBACK_TYPES.includes(type)) {
    return res.status(400).json({ error: 'Pick suggestion, praise or complaint.' });
  }
  const text = String(message || '').trim();
  if (text.length < 4) return res.status(400).json({ error: 'Please tell us a little more.' });
  if (text.length > 2000) return res.status(400).json({ error: 'Please keep it under 2000 characters.' });

  db.data.feedback ||= [];
  const entry = {
    id: crypto.randomBytes(8).toString('hex'),
    userId: user.id,
    name: user.name,
    phone: user.phone,
    type,
    message: text,
    handled: false,
    createdAt: new Date().toISOString()
  };
  db.data.feedback.push(entry);
  await db.write();

  await notifyAdmins(db, {
    title: `New ${type} from ${user.name}`,
    body: text.length > 120 ? `${text.slice(0, 117)}…` : text,
    data: { type: 'feedback', feedbackId: entry.id }
  });

  res.status(201).json(entry);
});

// GET /api/feedback - what this customer has sent us before
app.get('/api/feedback', async (req, res) => {
  const db = await getDb();
  const user = await getUserFromToken(db, req);
  if (!user) return res.status(401).json({ error: 'Not signed in.' });

  res.json(
    (db.data.feedback || [])
      .filter((entry) => entry.userId === user.id)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 20)
  );
});

// GET /api/admin/feedback - the kitchen's inbox
app.get('/api/admin/feedback', async (req, res) => {
  if (!isAdmin(req)) {
    return res.status(403).json({ error: 'Invalid admin key.' });
  }
  const db = await getDb();
  res.json(
    (db.data.feedback || [])
      .slice()
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 200)
  );
});

// POST /api/admin/feedback/:id/handled - mark one as dealt with
app.post('/api/admin/feedback/:id/handled', async (req, res) => {
  if (!isAdmin(req)) {
    return res.status(403).json({ error: 'Invalid admin key.' });
  }
  const db = await getDb();
  const entry = (db.data.feedback || []).find((item) => item.id === req.params.id);
  if (!entry) return res.status(404).json({ error: 'Feedback not found.' });

  entry.handled = req.body?.handled !== false;
  entry.handledAt = entry.handled ? new Date().toISOString() : null;
  await db.write();
  res.json(entry);
});

// PATCH /api/orders/:id/cancel - customer cancellation before fulfillment
app.patch('/api/orders/:id/cancel', async (req, res) => {
  const db = await getDb();
  const order = db.data.orders.find((o) => o.id === Number(req.params.id));
  const user = await getUserFromToken(db, req);
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  if (!canAccessOrder(order, user, req)) return res.status(403).json({ error: 'You cannot update this order.' });
  if (!['pending_payment', 'payment_review', 'paid'].includes(order.status)) return res.status(409).json({ error: 'This order can no longer be cancelled.' });
  order.paymentStatus = paymentStatus(order);
  order.status = 'cancelled';
  deactivateSubscriptions(db.data, order);
  returnWalletCredit(db.data, order);
  reverseReferral(db.data, order);
  order.cancelledAt = new Date().toISOString();
  await db.write();
  const { accessToken, ...safeOrder } = order;
  res.json(safeOrder);
});

// POST /api/orders/:id/refund-request - request a refund for an eligible paid order
app.post('/api/orders/:id/refund-request', async (req, res) => {
  const db = await getDb();
  const order = db.data.orders.find((o) => o.id === Number(req.params.id));
  const user = await getUserFromToken(db, req);
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  if (!canAccessOrder(order, user, req)) return res.status(403).json({ error: 'You cannot update this order.' });
  if (paymentStatus(order) !== 'verified' || !['paid', 'cancelled', 'delivered'].includes(order.status)) return res.status(409).json({ error: 'This order is not eligible for a refund request.' });
  order.paymentStatus = 'verified';
  order.status = 'refund_requested';
  deactivateSubscriptions(db.data, order);
  reverseReferral(db.data, order);
  order.refundRequestedAt = new Date().toISOString();
  await db.write();
  const { accessToken, ...safeOrder } = order;
  res.json(safeOrder);
});

// GET /api/orders/:id/invoice - invoice breakdown for an authorized paid order
app.get('/api/orders/:id/invoice', async (req, res) => {
  const db = await getDb();
  const order = db.data.orders.find((o) => o.id === Number(req.params.id));
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  const user = await getUserFromToken(db, req);
  if (!canAccessOrder(order, user, req)) return res.status(403).json({ error: 'You cannot access this invoice.' });
  if (paymentStatus(order) !== 'verified') return res.status(409).json({ error: 'Invoice is available after admin payment verification.' });

  const taxInvoice = order.taxableValue !== undefined;
  if (taxInvoice && !order.invoiceNumber) {
    // Verified before numbering existed on this path; number it on first request.
    issueInvoice(db.data, order);
    await db.write();
  }

  const items = order.items.map((item) => ({ ...item, lineTotal: item.price * item.quantity }));
  const invoiceTotal = Number(order.subtotal ?? order.total);
  const common = {
    orderNumber: order.orderNumber || String(order.id),
    status: order.status,
    scheduledDate: order.scheduledDate,
    timeSlot: order.timeSlot,
    business: BUSINESS,
    customer: order.customer,
    items,
    walletApplied: Number(order.walletApplied || 0),
    amountPaid: Number(order.total),
    deliveryCharge: Number(order.deliveryCharge || 0),
    total: invoiceTotal
  };

  if (!taxInvoice) {
    return res.json({
      ...common,
      taxInvoice: false,
      invoiceNumber: `INV-${order.orderNumber || order.id}`,
      date: order.createdAt
    });
  }

  res.json({
    ...common,
    taxInvoice: true,
    invoiceNumber: order.invoiceNumber,
    date: order.invoiceDate,
    hsn: RESTAURANT_HSN,
    // Deliveries are local to the Bengaluru kitchen, so supply is always intra-state.
    placeOfSupply: `${BUSINESS.state} (${BUSINESS.stateCode})`,
    taxableValue: order.taxableValue,
    cgstRate: order.cgstRate,
    cgst: order.cgst,
    sgstRate: order.sgstRate,
    sgst: order.sgst,
    roundOff: Number(order.roundOff || 0)
  });
});

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  res.status(error.status || 500).json({ error: error.status ? error.message : 'The request could not be completed. Please try again.' });
});

const LAPSED_ORDER_SWEEP_MS = 60 * 1000;
async function sweepLapsedOrders() {
  let count = 0;
  try {
    // One order per write, so without Mongo transactions a clash can never
    // leave one order cancelled while another's wallet refund is lost.
    while (count < 500 && (await cancelLapsedOrders(await getDb(), 1)).length > 0) count += 1;
  } catch (err) {
    // A clash with a request writing the same order is retried next sweep.
    console.error('Lapsed order sweep failed:', err.message);
  }
  if (count > 0) console.log(`Cancelled ${count} unpaid order(s) after the payment window.`);
}

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
  // Render's free plan sleeps when idle, so sweep on boot as well as on a timer.
  sweepLapsedOrders();
  setInterval(sweepLapsedOrders, LAPSED_ORDER_SWEEP_MS).unref();
});
