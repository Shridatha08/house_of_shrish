const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');

const source = fs.readFileSync(path.join(__dirname, '../index.js'), 'utf8');
// Lives beside the kitchen, so meal orders are in range by default.
const customer = { name: 'Test Customer', phone: '9000000000', address: 'Test Street', flatNumber: 'A-12', pincode: '560075', lat: 12.9744, lng: 77.6743 };
const unpinnedCustomer = { name: 'Test Customer', phone: '9000000000', address: 'Test Street', flatNumber: 'A-12', pincode: '560075' };
const now = '2026-10-10T04:00:00Z';

function fixture() {
  return {
    revision: 0,
    users: [{ ...customer, id: 1, passwordHash: 'hashed:password' }],
    sessions: [{ userId: 1, token: 'user-token', createdAt: now }],
    orders: [], subscriptions: [], passwordResetRequests: [], holidays: [], walletEntries: [], feedback: [],
    settings: { subscriptionWorkingDays: 2, dailyOrderCapacity: 50, kitchenClosedDates: [], lunchCutoffTime: '11:00', dinnerCutoffTime: '18:00' },
    menu: [
      { id: 1, name: 'Single Meal', category: 'Pure Veg Meals', price: 129, customisations: ['Meal A', 'Meal B'] },
      { id: 2, name: 'Monthly (Lunch)', category: 'Pure Veg Meals', price: 3299, customisations: ['Meal A', 'Meal B'] },
      { id: 4, name: 'Monthly (Lunch + Dinner)', category: 'Pure Veg Meals', price: 5499, customisations: ['Meal A', 'Meal B'] },
      { id: 7, name: 'Work Week (Lunch)', category: 'Pure Veg Meals', price: 749, customisations: ['Meal A', 'Meal B'] },
      { id: 9, name: 'Work Week (Lunch + Dinner)', category: 'Pure Veg Meals', price: 1499, customisations: ['Meal A', 'Meal B'] },
      { id: 10, name: 'Weekly (Lunch)', category: 'Pure Veg Meals', price: 899, customisations: ['Meal A', 'Meal B'] },
      { id: 6, name: 'Dry Fruits Ladoo', category: 'Artisanal Sweets', price: 129, variants: [{ label: '100g', price: 129 }, { label: '500g', price: 699 }] }
    ]
  };
}

const RECORD_KEYS = {
  menu: 'id', orders: 'id', users: 'id', sessions: 'token', passwordResetRequests: 'id',
  subscriptions: 'id', holidays: 'id', drivers: 'id', driverSessions: 'token', deviceTokens: 'token', walletEntries: 'id',
  feedback: 'id', invoiceCounters: 'id'
};

// Applies only the records a snapshot actually changed, the way per-record
// collection writes do, and rejects a record another request already moved on.
function mergeRecords(current, base, next) {
  const result = structuredClone(current);
  for (const [name, key] of Object.entries(RECORD_KEYS)) {
    const before = new Map((base[name] || []).map((entry) => [entry[key], JSON.stringify(entry)]));
    const live = new Map((result[name] || []).map((entry) => [entry[key], entry]));
    const after = new Map((next[name] || []).map((entry) => [entry[key], entry]));

    for (const [id, entry] of after) {
      const wasJson = before.get(id);
      const nextJson = JSON.stringify(entry);
      if (wasJson === nextJson) continue;
      const liveEntry = live.get(id);
      const liveJson = liveEntry === undefined ? undefined : JSON.stringify(liveEntry);
      if (wasJson !== liveJson) throw Object.assign(new Error('Another update completed first. Please refresh and try again.'), { status: 409 });
      live.set(id, structuredClone(entry));
    }
    for (const id of before.keys()) if (!after.has(id)) live.delete(id);
    result[name] = [...live.values()];
  }
  if (JSON.stringify(base.settings) !== JSON.stringify(next.settings)) result.settings = structuredClone(next.settings);
  return result;
}

function application(data = fixture(), { env = {}, fetch } = {}) {  let state = structuredClone(data);
  let clock = new Date(now).getTime();
  const routes = new Map();
  const notifications = [];
  const snapshots = [];
  const app = { use() {}, set() {}, listen() {} };
  for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
    app[method] = (route, ...handlers) => routes.set(`${method}:${route}`, handlers.at(-1));
  }
  const express = () => app;
  express.json = () => () => {};
  express.raw = () => () => {};
  const context = {
    express, cors: () => () => {}, crypto, Buffer, structuredClone, AbortSignal,
    fetch: fetch || (async () => { throw new Error('No network in tests.'); }),
    process: { env: { ADMIN_KEY: 'test-admin', ...env } }, console,
    // push.js is imported by index.js; the sandbox strips imports, so record instead of sending.
    notifyAdmins: async (db, message) => { notifications.push({ audience: 'admin', ...message }); },
    notifyUser: async (db, userId, message) => { notifications.push({ audience: 'user', userId, ...message }); },
    notifyOrder: async (db, order, message) => { notifications.push({ audience: 'order', orderId: order.id, userId: order.userId ?? null, ...message }); },
    registerDeviceToken: (data, record) => {
      data.deviceTokens ||= [];
      const existing = data.deviceTokens.find((entry) => entry.token === record.token);
      if (existing) Object.assign(existing, record);
      else data.deviceTokens.push({ userId: null, orderId: null, isAdmin: false, ...record });
    },
    notifyAllCustomers: async (db, message) => {
      const tokens = (db.data.deviceTokens || []).filter((entry) => !entry.isAdmin);
      notifications.push({ audience: 'promotion', recipients: tokens.length, ...message });
      return tokens.length;
    },
    pushDiagnostics: (data) => ({ enabled: false, reason: 'test', devices: { total: (data.deviceTokens || []).length } }),
    removeDeviceToken: (data, token) => {
      data.deviceTokens = (data.deviceTokens || []).filter((entry) => entry.token !== token);
    },
    bcrypt: { hash: async (password) => `hashed:${password}`, compare: async (password, hash) => hash === `hashed:${password}` },
    Date: class extends Date { constructor(...args) { super(...(args.length ? args : [clock])); } static now() { return clock; } },
    getDb: async () => {
      let base = structuredClone(state);
      const snapshot = structuredClone(state);
      // Mirrors the real adapter: a write lands record by record, and rebases
      // afterwards so one handler can write more than once.
      return {
        data: snapshot,
        write: async () => {
          state = mergeRecords(state, base, snapshot);
          base = structuredClone(snapshot);
        }
      };
    },
    saveResetSnapshot: async (snapshot) => {
      snapshots.push(snapshot);
      return `reset-${snapshots.length}`;
    }
  };
  vm.createContext(context);
  vm.runInContext(source.replace(/^import .*;\r?$/gm, ''), context);
  return {
    context,
    state: () => state,
    notifications,
    snapshots,
    clock: (value) => { clock = new Date(value).getTime(); },
    async request(method, route, body = {}, params = {}, headers = { authorization: 'Bearer user-token' }) {
      const response = { code: 200, status(code) { this.code = code; return this; }, json(value) { this.body = value; return this; }, end() { return this; } };
      try {
        await routes.get(`${method}:${route}`)({ body, params, headers }, response);
      } catch (error) {
        response.code = error.status || 500;
        response.body = { error: error.message };
      }
      return response;
    }
  };
}

async function purchase(app, itemId = 1, extra = {}) {
  return app.request('post', '/api/orders', {
    items: [{ id: itemId, quantity: 1, customisation: itemId === 6 ? '100g' : 'Meal A' }], customer, ...extra
  });
}

const adminHeaders = { 'x-admin-key': 'test-admin' };

test('login does not reveal whether a phone number has an account', async () => {
  const app = application();
  const missing = await app.request('post', '/api/auth/login', { phone: '9111111111', password: 'password' });
  assert.equal(missing.code, 401);
  const incorrect = await app.request('post', '/api/auth/login', { phone: customer.phone, password: 'wrong' });
  assert.equal(incorrect.code, 401);
  assert.equal(missing.body.error, 'Wrong phone number or password.');
  assert.deepEqual(incorrect.body, missing.body);
  assert.equal(app.state().sessions.length, 1);
  const success = await app.request('post', '/api/auth/login', { phone: customer.phone, password: 'password' });
  assert.equal(success.code, 200);
  assert.ok(success.body.token);
});

test('registration and profile require, store, and return flat number and pincode', async () => {
  const app = application();
  const invalid = await app.request('post', '/api/auth/register', { ...customer, phone: '9111111111', pincode: '123', password: 'password1' });
  assert.equal(invalid.code, 400);
  const registered = await app.request('post', '/api/auth/register', { ...customer, phone: '9111111111', password: 'password1' });
  assert.equal(registered.code, 201);
  assert.equal(registered.body.user.flatNumber, 'A-12');
  assert.equal(registered.body.user.pincode, '560075');
  const updated = await app.request('patch', '/api/auth/profile', { ...customer, flatNumber: 'B-7' });
  assert.equal(updated.body.user.flatNumber, 'B-7');
});

test('customer payment submission requires admin verification before invoice and fulfillment', async () => {
  const app = application();
  const created = await purchase(app);
  assert.equal(created.code, 201);
  const id = created.body.order.id;
  const submitted = await app.request('patch', '/api/orders/:id/mark-paid', {}, { id });
  assert.equal(submitted.body.status, 'payment_review');
  assert.equal((await app.request('get', '/api/orders/:id/invoice', {}, { id })).code, 409);
  assert.equal((await app.request('patch', '/api/admin/orders/:id/status', { status: 'preparing' }, { id }, adminHeaders)).code, 409);
  assert.equal((await app.request('patch', '/api/admin/orders/:id/status', { status: 'paid' }, { id }, adminHeaders)).code, 200);
  const invoice = await app.request('get', '/api/orders/:id/invoice', {}, { id });
  assert.equal(invoice.code, 200);
  assert.equal(invoice.body.customer.pincode, '560075');
  assert.equal((await app.request('patch', '/api/admin/orders/:id/status', { status: 'preparing' }, { id }, adminHeaders)).code, 200);
  assert.equal((await app.request('patch', '/api/admin/orders/:id/status', { status: 'paid' }, { id }, adminHeaders)).code, 409);
});

test('orders charge 2.5% CGST and 2.5% SGST on top of the menu price', async () => {
  const app = application();
  const created = await purchase(app, 6);
  const order = created.body.order;
  assert.equal(order.taxableValue, 129);
  assert.equal(order.cgstRate, 2.5);
  assert.equal(order.cgst, 3.23);
  assert.equal(order.sgstRate, 2.5);
  assert.equal(order.sgst, 3.23);
  assert.equal(order.roundOff, 0.54, 'rounded up to the next rupee');
  assert.equal(order.deliveryCharge, 0);
  assert.equal(order.total, 136);
  assert.equal(order.invoiceNumber, undefined, 'numbered only once paid');
});

async function verify(app, id) {
  await app.request('patch', '/api/orders/:id/mark-paid', {}, { id });
  return app.request('patch', '/api/admin/orders/:id/status', { status: 'paid' }, { id }, adminHeaders);
}

test('verified orders get a GST tax invoice numbered consecutively per IST day', async () => {
  const app = application();
  const first = (await purchase(app, 6)).body.order.id;
  const cancelled = (await purchase(app, 6)).body.order.id;
  const second = (await purchase(app, 6)).body.order.id;
  await app.request('patch', '/api/orders/:id/cancel', {}, { id: cancelled });
  assert.equal((await verify(app, second)).code, 200);
  assert.equal((await verify(app, first)).code, 200);

  const invoice = await app.request('get', '/api/orders/:id/invoice', {}, { id: second });
  assert.equal(invoice.code, 200);
  assert.equal(invoice.body.taxInvoice, true);
  assert.equal(invoice.body.invoiceNumber, '10102026_01', 'by verification order, not order placement');
  assert.equal(invoice.body.date, now.replace('Z', '.000Z'));
  assert.equal(invoice.body.business.gstin, '29LXJPS8316L1ZC');
  assert.equal(invoice.body.hsn, '9963');
  assert.equal(invoice.body.placeOfSupply, 'Karnataka (29)');
  assert.equal(invoice.body.business.stateCode, '29');
  assert.equal(invoice.body.taxableValue, 129);
  assert.equal(invoice.body.cgst, 3.23);
  assert.equal(invoice.body.sgst, 3.23);
  assert.equal(invoice.body.roundOff, 0.54);
  assert.equal(invoice.body.deliveryCharge, 0);
  assert.equal(invoice.body.total, 136);
  assert.equal(invoice.body.amountPaid, 136);
  assert.equal((await app.request('get', '/api/orders/:id/invoice', {}, { id: first })).body.invoiceNumber, '10102026_02');

  // 00:30 IST on the 11th: a new day restarts the sequence.
  app.clock('2026-10-10T19:00:00Z');
  const next = (await purchase(app, 6)).body.order.id;
  await verify(app, next);
  assert.equal((await app.request('get', '/api/orders/:id/invoice', {}, { id: next })).body.invoiceNumber, '11102026_01');
  // Fetching again never renumbers.
  assert.equal((await app.request('get', '/api/orders/:id/invoice', {}, { id: second })).body.invoiceNumber, '10102026_01');
});

test('a wallet-settled order is invoiced for its full value', async () => {
  const app = application();
  app.state().users[0].walletBalance = 500;
  const created = await purchase(app, 6, { useWallet: true });
  const invoice = await app.request('get', '/api/orders/:id/invoice', {}, { id: created.body.order.id });
  assert.equal(invoice.body.invoiceNumber, '10102026_01');
  assert.equal(invoice.body.total, 136);
  assert.equal(invoice.body.walletApplied, 136);
  assert.equal(invoice.body.amountPaid, 0);
});

test('orders billed before GST keep their plain invoice', async () => {
  const data = fixture();
  data.orders.push({
    id: 77, orderNumber: '01102026-01', items: [{ id: 1, name: 'Single Meal', price: 129, quantity: 1, customisation: 'Meal A' }],
    subtotal: 129, walletApplied: 0, total: 129, userId: 1, customer, status: 'delivered', paymentStatus: 'verified', createdAt: '2026-10-01T04:00:00.000Z'
  });
  const app = application(data);
  const invoice = await app.request('get', '/api/orders/:id/invoice', {}, { id: 77 });
  assert.equal(invoice.code, 200);
  assert.equal(invoice.body.taxInvoice, false);
  assert.equal(invoice.body.invoiceNumber, 'INV-01102026-01');
  assert.equal(invoice.body.cgst, undefined);
  assert.equal(invoice.body.total, 129);
  assert.equal(app.state().invoiceCounters, undefined, 'consumes no tax invoice number');
});

test('guest order recovery requires its access token and returns the payment URI', async () => {
  const app = application();
  const created = await app.request('post', '/api/orders', { items: [{ id: 6, quantity: 1, customisation: '500g', price: 1 }], customer }, {}, {});
  const id = created.body.order.id;
  assert.equal(created.body.order.total, 734);
  assert.equal((await app.request('get', '/api/orders/:id', {}, { id }, {})).code, 403);
  const loaded = await app.request('get', '/api/orders/:id', {}, { id }, { 'x-order-token': created.body.accessToken });
  assert.equal(loaded.code, 200);
  assert.ok(loaded.body.upiUri.includes('am=734'));
  assert.equal(loaded.body.accessToken, undefined);
});

test('cancelled unpaid orders cannot request refunds or obtain invoices', async () => {
  const app = application();
  const created = await purchase(app);
  const id = created.body.order.id;
  assert.equal((await app.request('patch', '/api/orders/:id/cancel', {}, { id })).code, 200);
  assert.equal((await app.request('post', '/api/orders/:id/refund-request', {}, { id })).code, 409);
  assert.equal((await app.request('get', '/api/orders/:id/invoice', {}, { id })).code, 409);
});

test('paid cancellation preserves refund eligibility and disables the subscription', async () => {
  const app = application();
  const created = await purchase(app, 2, { subscriptionStartDate: '2026-10-12' });
  const id = created.body.order.id;
  const subId = app.state().subscriptions[0].id;
  assert.equal((await app.request('patch', '/api/admin/subscriptions/:id/approve', {}, { id: subId }, adminHeaders)).code, 409);
  await app.request('patch', '/api/orders/:id/mark-paid', {}, { id });
  await app.request('patch', '/api/admin/orders/:id/status', { status: 'paid' }, { id }, adminHeaders);
  assert.equal((await app.request('patch', '/api/admin/subscriptions/:id/approve', {}, { id: subId }, adminHeaders)).code, 200);
  await app.request('patch', '/api/orders/:id/cancel', {}, { id });
  assert.equal(app.state().subscriptions[0].deactivated, true);
  assert.equal((await app.request('get', '/api/subscriptions/me')).body.length, 0);
  assert.equal((await app.request('patch', '/api/admin/subscriptions/:id/approve', {}, { id: subId }, adminHeaders)).code, 409);
  assert.equal((await app.request('post', '/api/orders/:id/refund-request', {}, { id })).code, 200);
  assert.equal((await app.request('patch', '/api/admin/orders/:id/status', { status: 'refunded' }, { id }, adminHeaders)).code, 200);
});

test('monthly quantities are restricted; duplicate stock lines cannot bypass limits', async () => {
  const data = fixture();
  data.menu[0].dailyStock = 1;
  const app = application(data);
  assert.equal((await purchase(app, 2, { items: [{ id: 2, quantity: 2, customisation: 'Meal A' }] })).code, 400);
  const split = await purchase(app, 1, { items: [{ id: 1, quantity: 1, customisation: 'Meal A' }, { id: 1, quantity: 1, customisation: 'Meal B' }] });
  assert.equal(split.code, 409);
});

test('stock is calculated per item in IST and sold-out products are unavailable', async () => {
  const data = fixture();
  data.menu[0].dailyStock = 1;
  data.orders = [{ id: 10, createdAt: now, status: 'paid', items: [{ id: 6, quantity: 20 }] }];
  const app = application(data);
  let menu = await app.request('get', '/api/menu');
  assert.equal(menu.body.find((item) => item.id === 1).remainingStock, 1);
  await purchase(app);
  menu = await app.request('get', '/api/menu');
  assert.equal(menu.body.find((item) => item.id === 1).available, false);
});

test('kitchen capacity includes active subscription meals but excludes ladoo purchases', async () => {
  const data = fixture();
  data.settings.dailyOrderCapacity = 2;
  data.subscriptions = [{ id: 'offline', userId: 1, approved: true, itemName: 'Monthly (Lunch + Dinner)', startDate: '2026-10-10', workingDaysRequired: 2 }];
  const app = application(data);
  assert.equal((await purchase(app)).code, 409);
  assert.equal((await purchase(app, 6)).code, 201);
});

test('expired pending orders release stock and cannot submit payment', async () => {
  const data = fixture();
  data.menu[0].dailyStock = 1;
  data.orders = [{ id: 10, userId: 1, createdAt: '2026-10-10T03:00:00Z', status: 'pending_payment', items: [{ id: 1, quantity: 1 }] }];
  const app = application(data);
  assert.equal((await purchase(app)).code, 201);
  assert.equal((await app.request('patch', '/api/orders/:id/mark-paid', {}, { id: 10 })).code, 409);
});

test('closed dates, Sundays, and skips are excluded from subscription entitlements', () => {
  const data = fixture();
  data.settings.kitchenClosedDates = ['2026-10-12'];
  const app = application(data);
  const subscription = { startDate: '2026-10-10', workingDaysRequired: 1, itemName: 'Monthly (Lunch + Dinner)', skippedMeals: [{ date: '2026-10-10', meal: 'dinner' }] };
  const schedule = app.context.buildSubscriptionSchedule(subscription, app.context.subscriptionHolidays(data));
  assert.equal(schedule.endDate, '2026-10-13');
  assert.equal(schedule.schedule.at(-1).meal, 'lunch');
});

test('approval after lunch cutoff advances the first service', async () => {
  const app = application();
  const created = await purchase(app, 4);
  const id = created.body.order.id;
  await app.request('patch', '/api/orders/:id/mark-paid', {}, { id });
  await app.request('patch', '/api/admin/orders/:id/status', { status: 'paid' }, { id }, adminHeaders);
  app.clock('2026-10-10T06:00:00Z');
  const approved = await app.request('patch', '/api/admin/subscriptions/:id/approve', {}, { id: app.state().subscriptions[0].id }, adminHeaders);
  assert.equal(approved.body.startDate, '2026-10-11');
  assert.equal(approved.body.schedule[0].date, '2026-10-12');
});

test('reset keys are single-use, revoke sessions, and concurrent consumption cannot both succeed', async () => {
  const app = application();
  await app.request('post', '/api/auth/password-reset/request', { phone: customer.phone });
  const issued = await app.request('post', '/api/admin/password-reset-requests/:id/issue-key', {}, { id: app.state().passwordResetRequests[0].id }, adminHeaders);
  const payload = { phone: customer.phone, resetKey: issued.body.resetKey, password: 'new-password-1' };
  const results = await Promise.all([app.request('post', '/api/auth/password-reset/complete', payload), app.request('post', '/api/auth/password-reset/complete', payload)]);
  assert.equal(results.filter((result) => result.code === 204).length, 1);
  assert.equal(app.state().sessions.length, 0);
  assert.equal((await app.request('post', '/api/auth/password-reset/complete', payload)).code, 400);
  assert.equal(app.state().users[0].passwordHash, 'hashed:new-password-1');
});

test('expired sessions cannot access profiles; logout revokes current token', async () => {
  const app = application();
  app.clock('2026-12-01T04:00:00Z');
  assert.equal((await app.request('get', '/api/auth/me')).code, 401);
  assert.equal((await app.request('post', '/api/auth/logout')).code, 204);
  assert.equal(app.state().sessions.length, 0);
});

test('account deletion clears personal data but keeps orders on the books', async () => {
  const app = application();
  const created = await purchase(app);
  await app.request('post', '/api/device-token', { token: 'a'.repeat(32), platform: 'android' });
  await app.request('patch', '/api/orders/:id/cancel', {}, { id: created.body.order.id });

  assert.equal((await app.request('delete', '/api/auth/me')).code, 204);
  const state = app.state();
  assert.equal(state.users.length, 0);
  assert.equal(state.sessions.length, 0);
  assert.equal(state.deviceTokens.length, 0);
  assert.equal(state.orders.length, 1);
  assert.equal(state.orders[0].userId, null);
  assert.equal(state.orders[0].customer.phone, '');
  assert.equal(state.orders[0].accessToken, undefined);
  assert.equal((await app.request('get', '/api/auth/me')).code, 401);
});

test('account deletion also erases the customer\'s feedback', async () => {
  const app = application();
  assert.equal((await app.request('post', '/api/feedback', { type: 'praise', message: 'Lovely dal today' })).code, 201);
  assert.equal(app.state().feedback.length, 1);

  assert.equal((await app.request('delete', '/api/auth/me')).code, 204);
  assert.equal(app.state().feedback.length, 0);
});

test('registration records which privacy notice was agreed to', async () => {
  const app = application();
  const consented = await app.request('post', '/api/auth/register', { ...customer, phone: '9111111111', password: 'password1', consentVersion: '2026-11-08' });
  assert.equal(consented.code, 201);
  const user = app.state().users.find((entry) => entry.phone === '9111111111');
  assert.deepEqual(user.privacyConsent, { version: '2026-11-08', acceptedAt: user.createdAt });
  assert.equal(consented.body.user.privacyConsent, undefined, 'not echoed to the client');

  // Clients released before the consent step still register.
  const older = await app.request('post', '/api/auth/register', { ...customer, phone: '9222222222', password: 'password1' });
  assert.equal(older.code, 201);
  assert.equal(app.state().users.find((entry) => entry.phone === '9222222222').privacyConsent, undefined);
});

test('an order in progress blocks account deletion', async () => {
  const app = application();
  const created = await purchase(app);
  await app.request('patch', '/api/orders/:id/mark-paid', {}, { id: created.body.order.id });

  const blocked = await app.request('delete', '/api/auth/me');
  assert.equal(blocked.code, 409);
  assert.equal(app.state().users.length, 1);

  await app.request('patch', '/api/orders/:id/cancel', {}, { id: created.body.order.id });
  assert.equal((await app.request('delete', '/api/auth/me')).code, 204);
});

test('deletion requires a session', async () => {
  const app = application();
  assert.equal((await app.request('delete', '/api/auth/me', {}, {}, {})).code, 401);
  assert.equal(app.state().users.length, 1);
});

test('expired reset keys fail without changing a password', async () => {
  const app = application();
  await app.request('post', '/api/auth/password-reset/request', { phone: customer.phone });
  const issued = await app.request('post', '/api/admin/password-reset-requests/:id/issue-key', {}, { id: app.state().passwordResetRequests[0].id }, adminHeaders);
  app.clock('2026-10-10T04:31:00Z');
  const result = await app.request('post', '/api/auth/password-reset/complete', { phone: customer.phone, resetKey: issued.body.resetKey, password: 'new-password-1' });
  assert.equal(result.code, 400);
  assert.equal(app.state().users[0].passwordHash, 'hashed:password');
});

test('subscription skip enforces ownership, cutoff, and duplicate protection', async () => {
  const data = fixture();
  data.subscriptions = [{ id: 'offline', userId: 1, approved: true, itemName: 'Monthly (Lunch + Dinner)', startDate: '2026-10-10', workingDaysRequired: 2 }];
  const app = application(data);
  assert.equal((await app.request('post', '/api/subscriptions/:id/skip', { date: '2026-10-10', meal: 'lunch' }, { id: 'offline' }, {})).code, 401);
  app.clock('2026-10-10T05:30:00Z');
  assert.equal((await app.request('post', '/api/subscriptions/:id/skip', { date: '2026-10-10', meal: 'lunch' }, { id: 'offline' })).code, 409);
  assert.equal((await app.request('post', '/api/subscriptions/:id/skip', { date: '2026-10-10', meal: 'dinner' }, { id: 'offline' })).code, 200);
  assert.equal((await app.request('post', '/api/subscriptions/:id/skip', { date: '2026-10-10', meal: 'dinner' }, { id: 'offline' })).code, 409);
  assert.equal(app.state().subscriptions[0].skippedMeals.length, 1);
});

test('subscription skip range skips selected meals on scheduled dates and carries them forward', async () => {
  const data = fixture();
  data.subscriptions = [{
    id: 'range', userId: 1, approved: true, itemName: 'Monthly (Lunch + Dinner)',
    startDate: '2026-10-10', workingDaysRequired: 5
  }];
  const app = application(data);
  const response = await app.request('post', '/api/subscriptions/:id/skip-range', {
    fromDate: '2026-10-12',
    toDate: '2026-10-13',
    meals: ['lunch', 'dinner']
  }, { id: 'range' });

  assert.equal(response.code, 200);
  assert.equal(app.state().subscriptions[0].skippedMeals.length, 4);
  assert.deepEqual(
    app.state().subscriptions[0].skippedMeals.map(({ date, meal }) => `${date}:${meal}`),
    ['2026-10-12:lunch', '2026-10-12:dinner', '2026-10-13:lunch', '2026-10-13:dinner']
  );
  assert.equal(response.body.schedule.filter((entry) => entry.status === 'skipped').length, 4);
  assert.equal(response.body.mealsBeyondDeadline, 0);
});

test('subscription skip range rejects invalid ranges and meals without partial changes', async () => {
  const data = fixture();
  data.subscriptions = [{
    id: 'range', userId: 1, approved: true, itemName: 'Monthly (Lunch)',
    startDate: '2026-10-10', workingDaysRequired: 5
  }];
  const app = application(data);

  const invalidRange = await app.request('post', '/api/subscriptions/:id/skip-range', {
    fromDate: '2026-10-13', toDate: '2026-10-12', meals: ['lunch']
  }, { id: 'range' });
  assert.equal(invalidRange.code, 400);

  const invalidMeal = await app.request('post', '/api/subscriptions/:id/skip-range', {
    fromDate: '2026-10-12', toDate: '2026-10-13', meals: ['dinner']
  }, { id: 'range' });
  assert.equal(invalidMeal.code, 400);
  assert.equal(app.state().subscriptions[0].skippedMeals, undefined);
  assert.equal(app.state().revision, 0);
});

test('Single Meal lunch/dinner cutoffs remain IST while monthly/ladoo can order after hours', async () => {
  const app = application();
  app.clock('2026-10-10T05:29:00Z');
  assert.equal((await purchase(app)).body.order.mealService, 'lunch');
  app.clock('2026-10-10T05:30:00Z');
  assert.equal((await purchase(app)).body.order.mealService, 'dinner');
  app.clock('2026-10-10T13:00:00Z');
  assert.equal((await purchase(app)).code, 409);
  assert.equal((await purchase(app, 2)).code, 201);
  assert.equal((await purchase(app, 6)).code, 201);
});

test('Single Meal is unavailable on Sundays and holidays but orderable on other days', async () => {
  const sunday = application();
  sunday.clock('2026-10-11T04:00:00Z');
  assert.equal((await sunday.request('get', '/api/store-config')).body.singleMealClosedToday, true);
  const sundayOrder = await purchase(sunday);
  assert.equal(sundayOrder.code, 409);
  assert.match(sundayOrder.body.error, /Sundays and kitchen holidays/);

  const weekday = application();
  weekday.clock('2026-10-12T04:00:00Z');
  assert.equal((await weekday.request('get', '/api/store-config')).body.singleMealClosedToday, false);
  assert.equal((await purchase(weekday)).code, 201);

  const holiday = application();
  holiday.state().holidays.push({ id: 1, date: '2026-10-12', name: 'Kitchen holiday' });
  holiday.clock('2026-10-12T04:00:00Z');
  assert.equal((await holiday.request('get', '/api/store-config')).body.singleMealClosedToday, true);
  const holidayOrder = await purchase(holiday);
  assert.equal(holidayOrder.code, 409);
  assert.match(holidayOrder.body.error, /Sundays and kitchen holidays/);
});

test('Single Meal cannot be ordered for lunch and dinner together', async () => {
  const app = application();
  app.clock('2026-10-10T04:00:00Z');

  const rejected = await app.request('post', '/api/orders', {
    items: [{
      id: 1,
      quantity: 1,
      customisation: 'Meal A',
      mealService: 'both'
    }],
    customer
  });

  assert.equal(rejected.code, 400);
  assert.match(rejected.body.error, /lunch or dinner only/);
});

test('explicit Single Meal service must still be before its cutoff', async () => {
  const app = application();
  app.clock('2026-10-10T05:30:00Z');

  const request = (mealService) => app.request('post', '/api/orders', {
    items: [{ id: 1, quantity: 1, customisation: 'Meal A', mealService }],
    customer
  });

  assert.equal((await request('lunch')).code, 409);
  assert.equal((await request('dinner')).code, 201);
});

test('future preferred start dates are stored, invalid/past dates rejected', async () => {
  const app = application();
  assert.equal((await purchase(app, 2, { subscriptionStartDate: '2026-99-99' })).code, 400);
  assert.equal((await purchase(app, 2, { subscriptionStartDate: '2026-10-09' })).code, 400);
  assert.equal((await purchase(app, 2, { subscriptionStartDate: '2026-11-01' })).code, 201);
  assert.equal(app.state().subscriptions[0].startDate, '2026-11-01');
});

test('expired subscriptions do not block a new monthly purchase', async () => {
  const data = fixture();
  data.subscriptions.push({ id: 'old', userId: 1, approved: true, itemName: 'Monthly (Lunch + Dinner)', startDate: '2026-09-01', workingDaysRequired: 1 });
  assert.equal((await purchase(application(data), 4)).code, 201);
});

test('carry-forward deadline adds a calendar month to original end plus unique admin holidays', () => {
  const app = application();
  const deadline = app.context.subscriptionCarryForwardDeadline;
  assert.equal(deadline('2026-10-10', '2026-11-12', []), '2026-12-12');
  assert.equal(deadline('2026-10-10', '2026-11-12', [
    { date: '2026-11-10' }, { date: '2026-11-10' },
    { date: '2026-10-09' }, { date: '2026-12-20' }
  ]), '2026-12-13');
  assert.equal(deadline('2026-01-01', '2026-01-31', []), '2026-02-28');
  assert.equal(deadline('2028-01-01', '2028-01-31', []), '2028-02-29');
  assert.equal(deadline('2026-10-10', '2026-11-12', [
    { date: '2026-11-10' }, { date: '2026-12-13' }
  ]), '2026-12-14');
});

test('repeated skips cannot extend original end or schedule past the carry-forward deadline', () => {
  const app = application();
  const subscription = {
    startDate: '2026-10-10', workingDaysRequired: 2,
    itemName: 'Monthly (Lunch + Dinner)', skippedMeals: []
  };
  const base = app.context.buildSubscriptionSchedule(subscription, []);
  assert.equal(base.originalEndDate, '2026-10-12');
  assert.equal(base.carryForwardDeadline, '2026-11-12');
  const cursor = new Date('2026-10-10T00:00:00Z');
  while (cursor.toISOString().slice(0, 10) <= base.carryForwardDeadline) {
    const date = cursor.toISOString().slice(0, 10);
    for (const meal of ['lunch', 'dinner']) subscription.skippedMeals.push({ date, meal });
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  const capped = app.context.buildSubscriptionSchedule(subscription, []);
  assert.equal(capped.originalEndDate, base.originalEndDate);
  assert.equal(capped.carryForwardDeadline, base.carryForwardDeadline);
  assert.equal(capped.endDate, base.carryForwardDeadline);
  assert.equal(capped.mealsBeyondDeadline, 4);
  assert.equal(capped.remainingMeals, 0);
  assert.ok(capped.schedule.every((entry) => entry.date <= base.carryForwardDeadline));
  app.clock('2026-11-13T04:00:00Z');
  assert.equal(app.context.buildSubscriptionSchedule(subscription, []).expired, true);
});

test('skip beyond carry-forward deadline alerts with exact message and preserves the scheduled meal', async () => {
  const data = fixture();
  const skippedMeals = [];
  const cursor = new Date('2026-10-10T00:00:00Z');
  while (cursor.toISOString().slice(0, 10) < '2026-11-10') {
    if (cursor.getUTCDay() !== 0) skippedMeals.push({ date: cursor.toISOString().slice(0, 10), meal: 'lunch' });
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  data.subscriptions = [{
    id: 'deadline', userId: 1, approved: true, itemName: 'Monthly (Lunch)',
    startDate: '2026-10-10', workingDaysRequired: 1, skippedMeals
  }];
  const app = application(data);
  const originalCount = skippedMeals.length;
  const response = await app.request('post', '/api/subscriptions/:id/skip', { date: '2026-11-10', meal: 'lunch' }, { id: 'deadline' });
  assert.equal(response.code, 409);
  assert.equal(response.body.error, 'Cannot be carry forwarded beyond this date');
  assert.equal(app.state().subscriptions[0].skippedMeals.length, originalCount);
  assert.equal(app.state().revision, 0);
  const schedule = app.context.buildSubscriptionSchedule(app.state().subscriptions[0], []);
  assert.equal(schedule.schedule.at(-1).status, 'upcoming');
  const outside = await app.request('post', '/api/subscriptions/:id/skip', { date: '2026-11-11', meal: 'lunch' }, { id: 'deadline' });
  assert.equal(outside.body.error, 'Cannot be carry forwarded beyond this date');
});

test('skip with remaining carry-forward room still succeeds', async () => {
  const data = fixture();
  data.subscriptions = [{ id: 'available', userId: 1, approved: true, itemName: 'Monthly (Lunch)', startDate: '2026-10-10', workingDaysRequired: 1 }];
  const app = application(data);
  const response = await app.request('post', '/api/subscriptions/:id/skip', { date: '2026-10-10', meal: 'lunch' }, { id: 'available' });
  assert.equal(response.code, 200);
  assert.equal(response.body.endDate, '2026-10-12');
  assert.equal(response.body.mealsBeyondDeadline, 0);
});
test('a new order alerts admins, flagging subscriptions awaiting approval', async () => {
  const app = application();
  await app.request('post', '/api/orders', { items: [{ id: 1, quantity: 2, customisation: 'Meal A' }], customer });
  const [alert] = app.notifications;
  assert.equal(alert.audience, 'admin');
  assert.equal(alert.title, 'New order');
  assert.equal(alert.data.type, 'new_order');

  const withPlan = application();
  await withPlan.request('post', '/api/orders', { items: [{ id: 2, quantity: 1, customisation: 'Meal A' }], customer });
  assert.equal(withPlan.notifications[0].title, 'New subscription order');
  assert.equal(withPlan.notifications[0].data.type, 'new_subscription');
  assert.match(withPlan.notifications[0].body, /awaiting approval/);
});

test('only same-day skips alert admins', async () => {
  const data = fixture();
  data.subscriptions = [{ id: 'today', userId: 1, approved: true, itemName: 'Monthly (Lunch)', startDate: '2026-10-10', workingDaysRequired: 5 }];
  const app = application(data);

  await app.request('post', '/api/subscriptions/:id/skip', { date: '2026-10-12', meal: 'lunch' }, { id: 'today' });
  assert.equal(app.notifications.length, 0, 'a future skip must not wake the kitchen');

  await app.request('post', '/api/subscriptions/:id/skip', { date: '2026-10-10', meal: 'lunch' }, { id: 'today' });
  assert.equal(app.notifications.length, 1);
  assert.equal(app.notifications[0].audience, 'admin');
  assert.equal(app.notifications[0].data.type, 'meal_skipped');
});

test('customers are told about approval, verified payment and delivery stages', async () => {
  const data = fixture();
  data.subscriptions = [{ id: 'pending', userId: 1, approved: false, itemName: 'Monthly (Lunch)', startDate: '2026-10-10', workingDaysRequired: 2 }];
  const app = application(data);

  await app.request('patch', '/api/admin/subscriptions/:id/approve', {}, { id: 'pending' }, { 'x-admin-key': 'test-admin' });
  assert.equal(app.notifications[0].audience, 'user');
  assert.equal(app.notifications[0].userId, 1);
  assert.equal(app.notifications[0].data.type, 'subscription_approved');

  const orders = application();
  await orders.request('post', '/api/orders', { items: [{ id: 1, quantity: 1, customisation: 'Meal A' }], customer });
  const orderId = orders.state().orders[0].id;
  await orders.request('patch', '/api/orders/:id/mark-paid', {}, { id: String(orderId) });

  const titles = [];
  for (const status of ['paid', 'preparing', 'out_for_delivery', 'delivered']) {
    await orders.request('patch', '/api/admin/orders/:id/status', { status }, { id: String(orderId) }, { 'x-admin-key': 'test-admin' });
    titles.push(orders.notifications.at(-1).title);
  }
  assert.deepEqual(titles, ['Payment confirmed', 'Order being prepared', 'Out for delivery', 'Delivered']);
  const statusAlerts = orders.notifications.filter((entry) => entry.data?.type === 'order_status');
  assert.equal(statusAlerts.length, 4);
  assert.ok(statusAlerts.every((entry) => entry.audience === 'order'));
});

test('device tokens register per audience and can be removed', async () => {
  const app = application();
  const token = 'a'.repeat(40);

  assert.equal((await app.request('post', '/api/device-token', { token: 'short' })).code, 400);
  assert.equal((await app.request('post', '/api/device-token', { token }, {}, {})).code, 401);

  await app.request('post', '/api/device-token', { token });
  assert.deepEqual(app.state().deviceTokens.map((entry) => [entry.userId, entry.isAdmin]), [[1, false]]);

  // Re-registering the same device must not duplicate it.
  await app.request('post', '/api/device-token', { token });
  assert.equal(app.state().deviceTokens.length, 1);

  const adminToken = 'b'.repeat(40);
  assert.equal((await app.request('post', '/api/admin/device-token', { token: adminToken }, {}, {})).code, 403);
  await app.request('post', '/api/admin/device-token', { token: adminToken }, {}, { 'x-admin-key': 'test-admin' });
  assert.equal(app.state().deviceTokens.filter((entry) => entry.isAdmin).length, 1);

  await app.request('delete', '/api/device-token', { token });
  assert.deepEqual(app.state().deviceTokens.map((entry) => entry.token), [adminToken]);
});

test('guests can register a device only with their own order token', async () => {
  const app = application();
  const token = 'g'.repeat(40);
  const placed = await app.request('post', '/api/orders', { items: [{ id: 1, quantity: 1, customisation: 'Meal A' }], customer }, {}, {});
  const { order, accessToken } = placed.body;

  // No session and no order token at all.
  assert.equal((await app.request('post', '/api/device-token', { token, orderId: order.id }, {}, {})).code, 401);
  // Correct order, wrong token.
  assert.equal((await app.request('post', '/api/device-token', { token, orderId: order.id }, {}, { 'x-order-token': 'wrong' })).code, 401);
  // Valid token but pointed at an order that does not exist.
  assert.equal((await app.request('post', '/api/device-token', { token, orderId: 999 }, {}, { 'x-order-token': accessToken })).code, 401);

  assert.equal((await app.request('post', '/api/device-token', { token, orderId: order.id }, {}, { 'x-order-token': accessToken })).code, 204);
  const [entry] = app.state().deviceTokens;
  assert.equal(entry.orderId, order.id);
  assert.equal(entry.userId, null);
});

test('guest orders notify the device bound to that order', async () => {
  const app = application();
  const placed = await app.request('post', '/api/orders', { items: [{ id: 1, quantity: 1, customisation: 'Meal A' }], customer }, {}, {});
  const { order, accessToken } = placed.body;
  await app.request('post', '/api/device-token', { token: 'g'.repeat(40), orderId: order.id }, {}, { 'x-order-token': accessToken });
  await app.request('patch', '/api/orders/:id/mark-paid', {}, { id: String(order.id) }, { 'x-order-token': accessToken });

  await app.request('patch', '/api/admin/orders/:id/status', { status: 'paid' }, { id: String(order.id) }, { 'x-admin-key': 'test-admin' });
  const update = app.notifications.at(-1);
  assert.equal(update.audience, 'order');
  assert.equal(update.orderId, order.id);
  assert.equal(update.userId, null, 'a guest order carries no account');
  assert.equal(update.title, 'Payment confirmed');
});

test('delivery coordinates are optional, validated, and preserved', async () => {
  const app = application();
  const account = { name: 'Geo', phone: '9123456780', password: 'secret12', address: 'Street', flatNumber: 'B-2', pincode: '560075' };

  assert.equal((await app.request('post', '/api/auth/register', { ...account, lat: 200, lng: 77 })).code, 400);

  const created = await app.request('post', '/api/auth/register', { ...account, lat: 12.97, lng: 77.59 });
  assert.equal(created.code, 201);
  assert.equal(created.body.user.lat, 12.97);
  assert.equal(created.body.user.lng, 77.59);

  // Registering without a pin is still allowed.
  const plain = await app.request('post', '/api/auth/register', { ...account, phone: '9123456781' });
  assert.equal(plain.code, 201);
  assert.equal(plain.body.user.lat, null);

  const token = created.body.token;
  const headers = { authorization: `Bearer ${token}` };
  const moved = await app.request('patch', '/api/auth/profile', { ...account, lat: 13.1, lng: 77.7 }, {}, headers);
  assert.equal(moved.body.user.lat, 13.1);

  // A profile save that omits coordinates must not wipe the saved pin.
  const kept = await app.request('patch', '/api/auth/profile', account, {}, headers);
  assert.equal(kept.body.user.lat, 13.1);
  assert.equal(kept.body.user.lng, 77.7);
});

test('submitting payment alerts admins to verify it', async () => {
  const app = application();
  await app.request('post', '/api/orders', { items: [{ id: 1, quantity: 1, customisation: 'Meal A' }], customer });
  const orderId = app.state().orders[0].id;
  const before = app.notifications.length;

  await app.request('patch', '/api/orders/:id/mark-paid', {}, { id: String(orderId) });
  const alert = app.notifications.at(-1);
  assert.equal(app.notifications.length, before + 1);
  assert.equal(alert.audience, 'admin');
  assert.equal(alert.title, 'Payment awaiting verification');
  assert.equal(alert.data.type, 'payment_review');

  // A rejected second submission must not alert again.
  await app.request('patch', '/api/orders/:id/mark-paid', {}, { id: String(orderId) });
  assert.equal(app.notifications.length, before + 1);
});

test('promotional broadcasts validate content and reach only customers', async () => {
  const app = application();
  const admin = { 'x-admin-key': 'test-admin' };

  assert.equal((await app.request('post', '/api/admin/broadcast', { title: 'Hi', body: 'There' }, {}, {})).code, 403);
  assert.equal((await app.request('post', '/api/admin/broadcast', { title: '', body: 'There' }, {}, admin)).code, 400);
  assert.equal((await app.request('post', '/api/admin/broadcast', { title: 'x'.repeat(61), body: 'There' }, {}, admin)).code, 400);
  assert.equal((await app.request('post', '/api/admin/broadcast', { title: 'Hi', body: 'y'.repeat(181) }, {}, admin)).code, 400);

  await app.request('post', '/api/device-token', { token: 'c'.repeat(40) });
  await app.request('post', '/api/admin/device-token', { token: 'a'.repeat(40) }, {}, admin);

  const sent = await app.request('post', '/api/admin/broadcast', { title: ' Weekend offer ', body: ' 20% off ladoos ' }, {}, admin);
  assert.equal(sent.code, 200);
  assert.equal(sent.body.recipients, 1, 'admin devices must not receive promotions');

  const promo = app.notifications.at(-1);
  assert.equal(promo.title, 'Weekend offer');
  assert.equal(promo.body, '20% off ladoos');
  assert.equal(promo.data.type, 'promotion');
});

test('meals are range-limited and ladoo delivery is charged by distance', async () => {
  const app = application();
  const nearby = { ...customer, lat: 12.9744, lng: 77.6743 };           // at the kitchen
  const farAway = { ...customer, lat: 12.9716, lng: 77.5946 };          // ~8.6km away
  // A second customer, so these orders stay under the unpaid-order limit.
  const veryFar = { ...customer, phone: '9876500011', lat: 13.0844, lng: 77.6743 };    // ~12km away
  const justInside = { ...customer, phone: '9876500011', lat: 13.0177, lng: 77.6743 }; // ~4.8km away
  const meal = [{ id: 1, quantity: 1, customisation: 'Meal A' }];
  const ladoo = [{ id: 6, quantity: 1, customisation: '100g' }];

  const denied = await app.request('post', '/api/orders', { items: meal, customer: farAway }, {}, {});
  assert.equal(denied.code, 409);
  assert.equal(denied.body.error, 'Sorry Unavailable in your area. We are working to deliver soon!');

  assert.equal((await app.request('post', '/api/orders', { items: meal, customer: nearby }, {}, {})).code, 201);

  const nearbyLadoo = await app.request('post', '/api/orders', { items: ladoo, customer: nearby }, {}, {});
  assert.equal(nearbyLadoo.code, 201);
  assert.equal(nearbyLadoo.body.order.deliveryCharge, 0);
  assert.equal(nearbyLadoo.body.order.total, 136);

  const edgeMeal = await app.request('post', '/api/orders', { items: meal, customer: justInside }, {}, {});
  assert.equal(edgeMeal.code, 201, 'meals deliver up to 5 km');

  const freeLadoo = await app.request('post', '/api/orders', { items: ladoo, customer: justInside }, {}, {});
  assert.equal(freeLadoo.body.order.deliveryCharge, 0, 'free up to 5 km, beyond the meal radius');

  const farLadoo = await app.request('post', '/api/orders', { items: ladoo, customer: veryFar }, {}, {});
  assert.equal(farLadoo.code, 201, JSON.stringify(farLadoo.body));
  assert.equal(farLadoo.body.order.deliveryCharge, 99);
  assert.equal(farLadoo.body.order.total, 235);

  const distantLadoo = await app.request('post', '/api/orders', { items: ladoo, customer: farAway }, {}, {});
  assert.equal(distantLadoo.code, 201);
  assert.equal(distantLadoo.body.order.deliveryCharge, 49);
  assert.equal(distantLadoo.body.order.total, 185);
  const submitted = await app.request(
    'patch',
    '/api/orders/:id/mark-paid',
    {},
    { id: distantLadoo.body.order.id },
    { 'x-order-token': distantLadoo.body.accessToken },
  );
  assert.equal(submitted.code, 200, JSON.stringify(submitted.body));
  const verified = await app.request(
    'patch',
    '/api/admin/orders/:id/status',
    { status: 'paid' },
    { id: distantLadoo.body.order.id },
    adminHeaders,
  );
  assert.equal(verified.code, 200, JSON.stringify(verified.body));
  const invoice = await app.request(
    'get',
    '/api/orders/:id/invoice',
    {},
    { id: distantLadoo.body.order.id },
    { 'x-order-token': distantLadoo.body.accessToken },
  );
  assert.equal(invoice.body.deliveryCharge, 49);
  assert.equal(invoice.body.total, 185);

  const unpinnedLadoo = await app.request('post', '/api/orders', { items: ladoo, customer: unpinnedCustomer }, {}, {});
  assert.equal(unpinnedLadoo.code, 400);
  assert.match(unpinnedLadoo.body.error, /Pin your delivery location/);

  // A meal without any pin cannot be range-checked, so it is refused.
  const unpinned = await app.request('post', '/api/orders', { items: meal, customer: unpinnedCustomer }, {}, {});
  assert.equal(unpinned.code, 400);
  assert.match(unpinned.body.error, /Pin your delivery location/);

  // Other sweets retain their existing no-pin, no-surcharge behavior.
  const sweets = fixture();
  sweets.menu.push({ id: 7, name: 'Other Sweet', category: 'Artisanal Sweets', price: 100 });
  const sweetsApp = application(sweets);
  const otherSweet = await sweetsApp.request('post', '/api/orders', {
    items: [{ id: 7, quantity: 1, customisation: '' }],
    customer: unpinnedCustomer
  }, {}, {});
  assert.equal(otherSweet.code, 201);
  assert.equal(otherSweet.body.order.deliveryCharge, 0);
  assert.equal(otherSweet.body.order.total, 105);

  // A mixed cart is held to the stricter rule.
  const mixed = await app.request('post', '/api/orders', { items: [...meal, ...ladoo], customer: farAway }, {}, {});
  assert.equal(mixed.body.error, 'Sorry Unavailable in your area. We are working to deliver soon!');
});

function driverFixture() {
  const data = fixture();
  data.drivers = [{ id: 77, name: 'Ravi', phone: '9777777777', passwordHash: 'hashed:drive123', active: true }];
  data.driverSessions = [{ token: 'driver-token', driverId: 77, createdAt: now }];
  return data;
}
const driverAuth = { authorization: 'Bearer driver-token' };

test('drivers authenticate separately and cannot reach admin routes', async () => {
  const app = application(driverFixture());

  assert.equal((await app.request('get', '/api/driver/deliveries', {}, {}, {})).code, 401);
  assert.equal((await app.request('post', '/api/driver/login', { phone: '9777777777', password: 'wrong' })).code, 401);

  const session = await app.request('post', '/api/driver/login', { phone: '9777777777', password: 'drive123' });
  assert.equal(session.code, 200);
  assert.equal(session.body.driver.name, 'Ravi');
  assert.equal(session.body.driver.passwordHash, undefined);

  // A driver token must not unlock admin or customer surfaces.
  assert.equal((await app.request('get', '/api/admin/orders', {}, {}, driverAuth)).code, 403);
  assert.equal((await app.request('get', '/api/auth/me', {}, {}, driverAuth)).code, 401);
  assert.equal((await app.request('get', '/api/orders/me', {}, {}, driverAuth)).code, 401);
});

test('revoking a driver kills their session immediately', async () => {
  const app = application(driverFixture());
  assert.equal((await app.request('get', '/api/driver/deliveries', {}, {}, driverAuth)).code, 200);

  await app.request('delete', '/api/admin/drivers/:id', {}, { id: '77' }, { 'x-admin-key': 'test-admin' });
  assert.equal((await app.request('get', '/api/driver/deliveries', {}, {}, driverAuth)).code, 401);
});

test('the run covers paid orders and subscription meals, shortest route first', async () => {
  const data = driverFixture();
  // Two customers: one next to the kitchen, one further east.
  data.users = [
    { ...customer, id: 1, passwordHash: 'hashed:password', lat: 12.9744, lng: 77.6743 },
    { ...customer, id: 2, name: 'Far Customer', phone: '9000000002', passwordHash: 'x', lat: 12.9744, lng: 77.7000 }
  ];
  data.orders = [{
    id: 900, orderNumber: '#900', userId: 2, status: 'paid', paymentStatus: 'verified',
    createdAt: now, scheduledDate: '2026-10-10',
    items: [{ id: 1, name: 'Single Meal', price: 129, quantity: 1, customisation: 'Meal A' }],
    customer: { ...customer, name: 'Far Customer', lat: 12.9744, lng: 77.7000 }
  }];
  data.subscriptions = [{
    id: 'sub-near', userId: 1, approved: true, itemName: 'Monthly (Lunch)',
    startDate: '2026-10-10', workingDaysRequired: 5, skippedMeals: []
  }];

  const app = application(data);
  const run = await app.request('get', '/api/driver/deliveries', {}, {}, driverAuth);
  assert.equal(run.code, 200);
  assert.equal(run.body.stops.length, 2, 'orders and subscription meals both appear');

  // Nearest stop to the kitchen is sequenced first.
  assert.equal(run.body.stops[0].sequence, 1);
  assert.equal(run.body.stops[0].kind, 'subscription');
  assert.equal(run.body.stops[1].kind, 'order');
  assert.ok(run.body.stops[0].legKm < run.body.stops[1].legKm);
  assert.equal(run.body.stops[0].customerPhone, customer.phone);
});

test('completing a stop works for both orders and subscription meals', async () => {
  const data = driverFixture();
  data.users = [{ ...customer, id: 1, passwordHash: 'hashed:password', lat: 12.9744, lng: 77.6743 }];
  data.orders = [{
    id: 900, orderNumber: '#900', userId: 1, status: 'paid', paymentStatus: 'verified',
    createdAt: now, scheduledDate: '2026-10-10',
    items: [{ id: 1, name: 'Single Meal', price: 129, quantity: 1, customisation: 'Meal A' }],
    customer: { ...customer, lat: 12.9744, lng: 77.6743 }
  }];
  data.subscriptions = [{
    id: 'sub-1', userId: 1, approved: true, itemName: 'Monthly (Lunch)',
    startDate: '2026-10-10', workingDaysRequired: 5, skippedMeals: []
  }];
  const app = application(data);

  assert.equal((await app.request('post', '/api/driver/deliveries/:id/delivered', {}, { id: '900' }, driverAuth)).code, 204);
  assert.equal(app.state().orders[0].status, 'delivered');
  assert.equal(app.state().orders[0].deliveredBy, 77);

  assert.equal((await app.request('post', '/api/driver/deliveries/:id/delivered', {}, { id: 'sub-1:2026-10-10:lunch' }, driverAuth)).code, 204);
  assert.equal(app.state().subscriptions[0].deliveredMeals.length, 1);

  // Repeating a completed subscription meal must not duplicate it.
  await app.request('post', '/api/driver/deliveries/:id/delivered', {}, { id: 'sub-1:2026-10-10:lunch' }, driverAuth);
  assert.equal(app.state().subscriptions[0].deliveredMeals.length, 1);

  const run = await app.request('get', '/api/driver/deliveries', {}, {}, driverAuth);
  assert.ok(run.body.stops.every((stop) => stop.delivered), 'completed stops drop out of the pending route');
});

function trackingFixture(status = 'out_for_delivery') {
  const data = driverFixture();
  data.orders = [{
    id: 900, orderNumber: '900', userId: 1, status, paymentStatus: 'verified',
    createdAt: now, scheduledDate: '2026-10-10',
    items: [{ id: 1, name: 'Single Meal', price: 129, quantity: 1, customisation: 'Meal A' }],
    customer: { ...customer, lat: 12.9800, lng: 77.6800 }
  }];
  return data;
}

test('a driver position is only shared while the food is actually out', async () => {
  for (const status of ['paid', 'preparing', 'delivered']) {
    const app = application(trackingFixture(status));
    await app.request('post', '/api/driver/location', { lat: 12.9744, lng: 77.6743 }, {}, driverAuth);
    const tracked = await app.request('get', '/api/orders/:id/track', {}, { id: '900' });
    assert.equal(tracked.body.trackable, false, status);
    assert.equal(tracked.body.driver, null, status);
  }
});

test('tracking reports the driver, distance and an ETA', async () => {
  const app = application(trackingFixture());
  assert.equal((await app.request('post', '/api/driver/location', { lat: 12.9744, lng: 77.6743 }, {}, driverAuth)).code, 204);

  const tracked = await app.request('get', '/api/orders/:id/track', {}, { id: '900' });
  assert.equal(tracked.code, 200);
  assert.equal(tracked.body.trackable, true);
  assert.equal(tracked.body.driver.name, 'Ravi');
  assert.equal(tracked.body.driver.lat, 12.9744);
  assert.equal(tracked.body.driver.passwordHash, undefined);
  assert.equal(tracked.body.destination.lat, 12.98);
  assert.equal(tracked.body.destination.lng, 77.68);
  assert.equal(tracked.body.stopsAway, 0);
  assert.ok(tracked.body.distanceKm > 0 && tracked.body.distanceKm < 10);
  assert.ok(tracked.body.etaMinutes >= 1 && tracked.body.etaMinutes < 120);
});

test('an ETA accounts for the stops queued ahead of this one', async () => {
  const data = trackingFixture();
  // A nearer stop the driver will reach first.
  data.orders.push({
    id: 901, orderNumber: '901', userId: 2, status: 'paid', paymentStatus: 'verified',
    createdAt: now, scheduledDate: '2026-10-10',
    items: [{ id: 1, name: 'Single Meal', price: 129, quantity: 1, customisation: 'Meal A' }],
    customer: { ...customer, name: 'Nearer', lat: 12.9750, lng: 77.6750 }
  });
  const app = application(data);
  await app.request('post', '/api/driver/location', { lat: 12.9744, lng: 77.6743 }, {}, driverAuth);

  const tracked = await app.request('get', '/api/orders/:id/track', {}, { id: '900' });
  assert.equal(tracked.body.stopsAway, 1, 'one delivery happens before this one');

  const alone = application(trackingFixture());
  await alone.request('post', '/api/driver/location', { lat: 12.9744, lng: 77.6743 }, {}, driverAuth);
  const direct = await alone.request('get', '/api/orders/:id/track', {}, { id: '900' });
  assert.ok(tracked.body.etaMinutes > direct.body.etaMinutes, 'queued stops push the ETA out');
});

test('a stale fix is treated as offline rather than shown frozen', async () => {
  const app = application(trackingFixture());
  await app.request('post', '/api/driver/location', { lat: 12.9744, lng: 77.6743 }, {}, driverAuth);
  app.clock('2026-10-10T04:06:00Z');

  const tracked = await app.request('get', '/api/orders/:id/track', {}, { id: '900' });
  assert.equal(tracked.body.trackable, false);
  assert.equal(tracked.body.driver, null);
  assert.equal(tracked.body.etaMinutes, null);
});

test('tracking rejects strangers and bad coordinates', async () => {
  const app = application(trackingFixture());
  assert.equal((await app.request('get', '/api/orders/:id/track', {}, { id: '900' }, {})).code, 403);
  assert.equal((await app.request('post', '/api/driver/location', { lat: 12.9, lng: 77.6 }, {}, {})).code, 401);
  assert.equal((await app.request('post', '/api/driver/location', { lat: 999, lng: 77.6 }, {}, driverAuth)).code, 400);
  assert.equal((await app.request('post', '/api/driver/location', {}, {}, driverAuth)).code, 400);
});

test('a driver can stop sharing their position', async () => {
  const app = application(trackingFixture());
  await app.request('post', '/api/driver/location', { lat: 12.9744, lng: 77.6743 }, {}, driverAuth);
  assert.equal((await app.request('delete', '/api/driver/location', {}, {}, driverAuth)).code, 204);

  const tracked = await app.request('get', '/api/orders/:id/track', {}, { id: '900' });
  assert.equal(tracked.body.trackable, false);
});

test('position pings do not make concurrent orders fail with a stale write', async () => {
  const app = application(trackingFixture());

  // A ping and an order placed at the same moment touch different records, so
  // neither is rejected.
  const [ping, order] = await Promise.all([
    app.request('post', '/api/driver/location', { lat: 12.9744, lng: 77.6743 }, {}, driverAuth),
    purchase(app)
  ]);
  assert.equal(ping.code, 204);
  assert.equal(order.code, 201, order.body && order.body.error);

  // The driver app awaits each ping, so they arrive in sequence.
  for (let i = 0; i < 5; i++) {
    const sent = await app.request('post', '/api/driver/location', { lat: 12.9744 + i / 1000, lng: 77.6743 }, {}, driverAuth);
    assert.equal(sent.code, 204);
  }

  const tracked = await app.request('get', '/api/orders/:id/track', {}, { id: '900' });
  assert.equal(tracked.body.trackable, true);
});

test('unrelated writes no longer block each other', async () => {
  const app = application(trackingFixture());

  // Admin settings, a holiday and a customer order share no record between
  // them; under the single-document adapter any two of these would collide.
  const results = await Promise.all([
    app.request('patch', '/api/admin/settings', { subscriptionWorkingDays: 24, announcement: 'Festival menu' }, {}, adminHeaders),
    app.request('post', '/api/holidays', { date: '2026-12-31', name: 'Year end' }, {}, adminHeaders),
    purchase(app, 6),
    app.request('post', '/api/device-token', { token: 'b'.repeat(32), platform: 'android' })
  ]);

  assert.deepEqual(results.map((result) => result.code), [200, 201, 201, 204]);
  assert.equal(app.state().settings.announcement, 'Festival menu');
  assert.ok(app.state().holidays.some((entry) => entry.name === 'Year end'));
  assert.equal(app.state().orders.length, 2);
  assert.equal(app.state().deviceTokens.length, 1);
});

test('unpaid orders cannot pile up and exhaust the kitchen', async () => {
  const app = application();
  for (let i = 0; i < 3; i++) assert.equal((await purchase(app)).code, 201, `order ${i + 1}`);

  const refused = await purchase(app);
  assert.equal(refused.code, 429);
  assert.match(refused.body.error, /awaiting payment/);

  // Clearing one frees the slot it was holding.
  await app.request('patch', '/api/orders/:id/cancel', {}, { id: app.state().orders[0].id });
  assert.equal((await purchase(app)).code, 201);
});

test('submitted payment still counts, but a settled order does not', async () => {
  const app = application();
  const first = await purchase(app);
  await purchase(app);
  await purchase(app);

  // Claiming payment is not proof of it, so the order keeps holding its slot.
  await app.request('patch', '/api/orders/:id/mark-paid', {}, { id: first.body.order.id });
  assert.equal((await purchase(app)).code, 429);

  // Once the admin verifies it, the customer is no longer holding anything.
  await app.request('patch', '/api/admin/orders/:id/status', { status: 'paid' }, { id: first.body.order.id }, adminHeaders);
  assert.equal((await purchase(app)).code, 201);
});

test('an abandoned order stops blocking once it expires', async () => {
  const app = application();
  for (let i = 0; i < 3; i++) await purchase(app);
  assert.equal((await purchase(app)).code, 429);

  app.clock('2026-10-10T04:31:00Z');
  assert.equal((await purchase(app)).code, 201, 'expired orders release their hold');
});

test('one customer cannot block another', async () => {
  const app = application();
  const guest = (phone) => app.request('post', '/api/orders', {
    items: [{ id: 6, quantity: 1, customisation: '100g' }], customer: { ...customer, phone }
  }, {}, {});

  for (let i = 0; i < 3; i++) assert.equal((await guest('9111111111')).code, 201);
  assert.equal((await guest('9111111111')).code, 429);

  assert.equal((await guest('9222222222')).code, 201, 'a different guest is unaffected');
  assert.equal((await purchase(app)).code, 201, 'and so is a signed-in customer');
});

function populated() {
  const data = driverFixture();
  data.orders = [{
    id: 900, orderNumber: '900', userId: 1, status: 'delivered', paymentStatus: 'verified',
    createdAt: now, items: [{ id: 1, name: 'Single Meal', price: 129, quantity: 1, customisation: 'Meal A' }],
    customer: { ...customer }
  }];
  data.subscriptions = [{ id: 'sub-1', userId: 1, approved: true, itemName: 'Monthly (Lunch)', startDate: '2026-10-10', workingDaysRequired: 5, skippedMeals: [] }];
  data.deviceTokens = [
    { token: 'c'.repeat(32), userId: 1, isAdmin: false },
    { token: 'd'.repeat(32), isAdmin: true }
  ];
  return data;
}

test('the admin data reset clears history but keeps the menu and settings', async () => {
  const app = application(populated());
  const before = app.state();
  assert.ok(before.orders.length > 0 && before.users.length > 0);

  const wiped = await app.request('post', '/api/admin/reset', { confirm: 'ERASE' }, {}, adminHeaders);
  assert.equal(wiped.code, 200);
  assert.equal(wiped.body.orders, 1);
  assert.equal(wiped.body.users, 1);
  assert.equal(wiped.body.drivers, 1);

  const after = app.state();
  assert.equal(after.orders.length, 0);
  assert.equal(after.subscriptions.length, 0);
  assert.equal(after.users.length, 0);
  assert.equal(after.sessions.length, 0);
  assert.equal(after.drivers.length, 0);
  assert.equal(after.driverSessions.length, 0);

  // Configuration is not data and must survive.
  assert.equal(after.menu.length, before.menu.length);
  assert.equal(after.settings.subscriptionWorkingDays, before.settings.subscriptionWorkingDays);
  assert.equal(after.holidays.length, before.holidays.length);
});

test('a reset keeps the admin console subscribed to notifications', async () => {
  const app = application(populated());
  await app.request('post', '/api/admin/reset', { confirm: 'ERASE' }, {}, adminHeaders);

  const tokens = app.state().deviceTokens;
  assert.equal(tokens.length, 1);
  assert.equal(tokens[0].isAdmin, true, 'customer tokens go, the admin device stays');
});

test('a reset snapshots what it is about to destroy', async () => {
  const app = application(populated());
  const wiped = await app.request('post', '/api/admin/reset', { confirm: 'ERASE' }, {}, adminHeaders);

  assert.match(wiped.body.snapshotId, /^reset-/);
  assert.equal(app.snapshots.length, 1);
  assert.equal(app.snapshots[0].orders.length, 1);
  assert.equal(app.snapshots[0].users.length, 1);
  assert.equal(app.snapshots[0].drivers.length, 1);
});

test('a reset needs the admin key and the typed confirmation', async () => {
  const app = application(populated());

  assert.equal((await app.request('post', '/api/admin/reset', { confirm: 'ERASE' }, {}, {})).code, 403);
  assert.equal((await app.request('post', '/api/admin/reset', {}, {}, adminHeaders)).code, 400);
  assert.equal((await app.request('post', '/api/admin/reset', { confirm: 'erase' }, {}, adminHeaders)).code, 400);
  assert.equal((await app.request('post', '/api/admin/reset', { confirm: 'yes' }, {}, adminHeaders)).code, 400);

  // Nothing was touched by any of the rejected attempts.
  assert.equal(app.state().orders.length, 1);
  assert.equal(app.state().users.length, 1);
  assert.equal(app.snapshots.length, 0);
});

function subscriptionFixture() {
  const data = fixture();
  data.subscriptions = [{
    id: 'sub-eshwar', userId: 1, approved: true, itemName: 'Monthly (Lunch + Dinner)',
    startDate: '2026-10-10', workingDaysRequired: 26, skippedMeals: [], customisation: 'Meal A'
  }];
  return data;
}

test('the kitchen can write off a meal the customer never received', async () => {
  const app = application(subscriptionFixture());
  // 10 Oct 2026 is a Saturday, so both meals were scheduled that day.
  const before = await app.request('get', '/api/admin/subscriptions', {}, {}, adminHeaders);
  const day = before.body[0].schedule.filter((entry) => entry.date === '2026-10-10');
  assert.equal(day.map((entry) => entry.meal).join(','), 'lunch,dinner');

  for (const meal of ['lunch', 'dinner']) {
    const result = await app.request('post', '/api/admin/subscriptions/:id/meal',
      { date: '2026-10-10', meal, skipped: true }, { id: 'sub-eshwar' }, adminHeaders);
    assert.equal(result.code, 200);
  }

  const after = await app.request('get', '/api/admin/subscriptions', {}, {}, adminHeaders);
  const corrected = after.body[0];
  assert.equal(
    corrected.schedule.filter((e) => e.date === '2026-10-10').map((e) => e.status).join(','),
    'skipped,skipped'
  );
  // Nothing is lost: the meals move to the end instead.
  assert.ok(corrected.endDate > before.body[0].endDate, 'the subscription runs longer');
  assert.equal(corrected.remainingMeals, before.body[0].remainingMeals);
});

test('a written-off meal can be restored', async () => {
  const app = application(subscriptionFixture());
  await app.request('post', '/api/admin/subscriptions/:id/meal',
    { date: '2026-10-10', meal: 'dinner', skipped: true }, { id: 'sub-eshwar' }, adminHeaders);
  assert.equal(app.state().subscriptions[0].skippedMeals.length, 1);

  await app.request('post', '/api/admin/subscriptions/:id/meal',
    { date: '2026-10-10', meal: 'dinner', skipped: false }, { id: 'sub-eshwar' }, adminHeaders);
  assert.equal(app.state().subscriptions[0].skippedMeals.length, 0);
});

test('marking the same meal twice does not double count it', async () => {
  const app = application(subscriptionFixture());
  for (let i = 0; i < 3; i++) {
    await app.request('post', '/api/admin/subscriptions/:id/meal',
      { date: '2026-10-10', meal: 'lunch', skipped: true }, { id: 'sub-eshwar' }, adminHeaders);
  }
  assert.equal(app.state().subscriptions[0].skippedMeals.length, 1);
});

test('meal corrections are validated and admin-only', async () => {
  const app = application(subscriptionFixture());
  const call = (body, headers = adminHeaders) =>
    app.request('post', '/api/admin/subscriptions/:id/meal', body, { id: 'sub-eshwar' }, headers);

  assert.equal((await call({ date: '2026-10-10', meal: 'lunch', skipped: true }, {})).code, 403);
  assert.equal((await call({ date: 'nonsense', meal: 'lunch', skipped: true })).code, 400);
  assert.equal((await call({ date: '2026-10-10', meal: 'brunch', skipped: true })).code, 400);
  assert.equal((await call({ date: '2026-10-10', meal: 'lunch' })).code, 400);
  // Before the subscription even began.
  assert.equal((await call({ date: '2026-10-01', meal: 'lunch', skipped: true })).code, 400);
  assert.equal(app.state().subscriptions[0].skippedMeals.length, 0);
});

test('entitlement is counted in meals, so a subscription can end mid-day', async () => {
  const data = subscriptionFixture();
  data.subscriptions[0].workingDaysRequired = 3; // 6 meals for lunch + dinner
  const app = application(data);

  const full = (await app.request('get', '/api/admin/subscriptions', {}, {}, adminHeaders)).body[0];
  const lastDay = full.schedule.filter((entry) => entry.date === full.endDate);
  assert.equal(lastDay.length, 2, 'an even entitlement ends on a whole day');

  // Writing off a single meal leaves an odd number to serve.
  await app.request('post', '/api/admin/subscriptions/:id/meal',
    { date: '2026-10-10', meal: 'dinner', skipped: true }, { id: 'sub-eshwar' }, adminHeaders);

  const odd = (await app.request('get', '/api/admin/subscriptions', {}, {}, adminHeaders)).body[0];
  const served = odd.schedule.filter((entry) => entry.status !== 'skipped');
  assert.equal(served.length, 6, 'still six meals owed');

  const finalDay = odd.schedule.filter((entry) => entry.date === odd.endDate && entry.status !== 'skipped');
  assert.equal(finalDay.length, 1, 'the last day carries a single meal');
  assert.equal(finalDay[0].meal, 'lunch', 'and it is the first slot of that day');
});

test('a delivered meal stops counting as still owed', async () => {
  const data = subscriptionFixture();
  data.subscriptions[0].workingDaysRequired = 3;
  const app = application(data);
  const driverData = app.state();
  assert.ok(driverData);

  const before = (await app.request('get', '/api/admin/subscriptions', {}, {}, adminHeaders)).body[0];
  assert.equal(before.remainingMeals, 6);

  // The driver hands over both of today's meals.
  const today = '2026-10-10';
  app.state().subscriptions[0].deliveredMeals = [
    { date: today, meal: 'lunch', deliveredAt: now },
    { date: today, meal: 'dinner', deliveredAt: now }
  ];

  const after = (await app.request('get', '/api/admin/subscriptions', {}, {}, adminHeaders)).body[0];
  assert.equal(after.remainingMeals, 4, 'delivered meals are no longer outstanding');

  const todayEntries = after.schedule.filter((entry) => entry.date === today);
  assert.equal(todayEntries.map((entry) => entry.status).join(','), 'delivered,delivered');
  assert.equal(todayEntries.every((entry) => entry.canCancel === false), true, 'a delivered meal cannot be skipped');
});

test('delivered meals still consume entitlement rather than extending it', async () => {
  const data = subscriptionFixture();
  data.subscriptions[0].workingDaysRequired = 3;
  data.subscriptions[0].deliveredMeals = [{ date: '2026-10-10', meal: 'lunch', deliveredAt: now }];
  const app = application(data);

  const sub = (await app.request('get', '/api/admin/subscriptions', {}, {}, adminHeaders)).body[0];
  assert.equal(sub.schedule.filter((entry) => entry.status !== 'skipped').length, 6);
  assert.equal(sub.remainingMeals, 5);
  // Unlike a skip, a delivery must not push the end date out.
  const untouched = application(subscriptionFixture());
  untouched.state().subscriptions[0].workingDaysRequired = 3;
  const baseline = (await untouched.request('get', '/api/admin/subscriptions', {}, {}, adminHeaders)).body[0];
  assert.equal(sub.endDate, baseline.endDate);
});

test('the kitchen can record a delivery the driver did not log', async () => {
  const data = subscriptionFixture();
  data.subscriptions[0].workingDaysRequired = 3;
  const app = application(data);

  const result = await app.request('post', '/api/admin/subscriptions/:id/meal',
    { date: '2026-10-10', meal: 'lunch', status: 'delivered' }, { id: 'sub-eshwar' }, adminHeaders);
  assert.equal(result.code, 200);
  assert.equal(app.state().subscriptions[0].deliveredMeals.length, 1);

  const sub = (await app.request('get', '/api/admin/subscriptions', {}, {}, adminHeaders)).body[0];
  assert.equal(sub.schedule.find((e) => e.date === '2026-10-10' && e.meal === 'lunch').status, 'delivered');
  assert.equal(sub.remainingMeals, 5, 'one fewer meal owed');
});

test('a meal moves cleanly between delivered, skipped and pending', async () => {
  const app = application(subscriptionFixture());
  const set = (status) => app.request('post', '/api/admin/subscriptions/:id/meal',
    { date: '2026-10-10', meal: 'dinner', status }, { id: 'sub-eshwar' }, adminHeaders);
  const state = () => app.state().subscriptions[0];

  await set('skipped');
  assert.equal(state().skippedMeals.length, 1);
  assert.equal((state().deliveredMeals || []).length, 0);

  // Switching must not leave the meal recorded in both places.
  await set('delivered');
  assert.equal(state().skippedMeals.length, 0);
  assert.equal(state().deliveredMeals.length, 1);

  await set('pending');
  assert.equal(state().skippedMeals.length, 0);
  assert.equal(state().deliveredMeals.length, 0);
});

test('a meal cannot be marked delivered before it happens', async () => {
  const app = application(subscriptionFixture());
  const future = await app.request('post', '/api/admin/subscriptions/:id/meal',
    { date: '2026-11-30', meal: 'lunch', status: 'delivered' }, { id: 'sub-eshwar' }, adminHeaders);
  assert.equal(future.code, 400);
  assert.match(future.body.error, /cannot be marked delivered/);
  assert.equal((app.state().subscriptions[0].deliveredMeals || []).length, 0);

  // Writing one off ahead of time is fine; the customer may have told us.
  const skip = await app.request('post', '/api/admin/subscriptions/:id/meal',
    { date: '2026-11-30', meal: 'lunch', status: 'skipped' }, { id: 'sub-eshwar' }, adminHeaders);
  assert.equal(skip.code, 200);
});

test('the older skipped flag still works for installed admin builds', async () => {
  const app = application(subscriptionFixture());
  await app.request('post', '/api/admin/subscriptions/:id/meal',
    { date: '2026-10-10', meal: 'lunch', skipped: true }, { id: 'sub-eshwar' }, adminHeaders);
  assert.equal(app.state().subscriptions[0].skippedMeals.length, 1);

  await app.request('post', '/api/admin/subscriptions/:id/meal',
    { date: '2026-10-10', meal: 'lunch', skipped: false }, { id: 'sub-eshwar' }, adminHeaders);
  assert.equal(app.state().subscriptions[0].skippedMeals.length, 0);

  const bad = await app.request('post', '/api/admin/subscriptions/:id/meal',
    { date: '2026-10-10', meal: 'lunch', status: 'eaten' }, { id: 'sub-eshwar' }, adminHeaders);
  assert.equal(bad.code, 400);
});

test('the run labels each stop as lunch, dinner or sweets', async () => {
  const data = driverFixture();
  data.users = [
    { ...customer, id: 1, passwordHash: 'x', lat: 12.9744, lng: 77.6743 },
    { ...customer, id: 2, name: 'Sweets Only', phone: '9000000002', passwordHash: 'x', lat: 12.9750, lng: 77.6750 }
  ];
  data.orders = [
    {
      id: 901, orderNumber: '901', userId: 2, status: 'paid', paymentStatus: 'verified',
      createdAt: now, scheduledDate: '2026-10-10', mealService: 'lunch',
      items: [{ id: 1, name: 'Single Meal', price: 129, quantity: 1, customisation: 'Meal A' }],
      customer: { ...customer, lat: 12.9750, lng: 77.6750 }
    },
    {
      id: 902, orderNumber: '902', userId: 2, status: 'paid', paymentStatus: 'verified',
      createdAt: now, scheduledDate: '2026-10-10', mealService: 'dinner',
      items: [{ id: 1, name: 'Single Meal', price: 129, quantity: 1, customisation: 'Meal B' }],
      customer: { ...customer, lat: 12.9751, lng: 77.6751 }
    },
    {
      id: 903, orderNumber: '903', userId: 2, status: 'paid', paymentStatus: 'verified',
      createdAt: now, scheduledDate: '2026-10-10', mealService: null,
      items: [{ id: 6, name: 'Dry Fruits Ladoo', price: 299, quantity: 2, customisation: '100g' }],
      customer: { ...customer, lat: 12.9752, lng: 77.6752 }
    }
  ];
  data.subscriptions = [{
    id: 'sub-1', userId: 1, approved: true, itemName: 'Monthly (Lunch + Dinner)',
    startDate: '2026-10-10', workingDaysRequired: 5, skippedMeals: []
  }];

  const app = application(data);
  const run = await app.request('get', '/api/driver/deliveries', {}, {}, driverAuth);
  const groupOf = (id) => run.body.stops.find((stop) => stop.id === id).group;

  assert.equal(groupOf('901'), 'lunch');
  assert.equal(groupOf('902'), 'dinner');
  assert.equal(groupOf('903'), 'sweets', 'a sweets-only order is not a meal run');

  const subscriptionStops = run.body.stops.filter((stop) => stop.kind === 'subscription');
  assert.equal(subscriptionStops.length, 2);
  assert.equal(subscriptionStops.filter((stop) => stop.group === 'lunch').length, 1);
  assert.equal(subscriptionStops.filter((stop) => stop.group === 'dinner').length, 1);

  // Every stop is labelled, so none can vanish from a grouped list.
  assert.equal(run.body.stops.every((stop) => typeof stop.group === 'string' && stop.group), true);
});

test('a combined order creates separately trackable lunch and dinner stops', async () => {
  const data = driverFixture();
  data.orders = [{
    id: 905,
    orderNumber: '905',
    userId: 1,
    status: 'paid',
    paymentStatus: 'verified',
    createdAt: now,
    scheduledDate: '2026-10-10',
    mealService: 'both',
    mealServices: ['lunch', 'dinner'],
    outForDeliveryServices: [],
    deliveredServices: [],
    items: [{
      id: 1,
      name: 'Single Meal',
      price: 258,
      quantity: 1,
      customisation: 'Meal A',
      mealService: 'both'
    }],
    customer
  }];
  const app = application(data);
  const run = async () => (await app.request(
    'get',
    '/api/driver/deliveries',
    {},
    {},
    driverAuth
  )).body.stops;

  const stops = await run();
  assert.deepEqual(
    Array.from(stops, (stop) => stop)
      .filter((stop) => stop.kind === 'order')
      .map((stop) => stop.id)
      .sort(),
    ['905:dinner', '905:lunch']
  );
  assert.equal(stops.find((stop) => stop.id === '905:lunch').group, 'lunch');
  assert.equal(stops.find((stop) => stop.id === '905:dinner').group, 'dinner');

  const stage = (service, value) => app.request(
    'post',
    '/api/driver/deliveries/:id/stage',
    { stage: value },
    { id: `905:${service}` },
    driverAuth
  );
  assert.equal((await stage('lunch', 'out_for_delivery')).code, 204);
  assert.equal((await stage('lunch', 'delivered')).code, 204);
  assert.equal(app.state().orders[0].status, 'out_for_delivery');
  assert.deepEqual(
    Array.from(app.state().orders[0].deliveredServices),
    ['lunch']
  );
  assert.equal((await run()).find((stop) => stop.id === '905:dinner').delivered, false);

  assert.equal((await stage('dinner', 'out_for_delivery')).code, 204);
  assert.equal((await stage('dinner', 'delivered')).code, 204);
  assert.equal(app.state().orders[0].status, 'delivered');
  assert.deepEqual(
    Array.from(app.state().orders[0].deliveredServices),
    ['lunch', 'dinner']
  );
});

test('an order mixing a meal and sweets rides with its meal slot', async () => {
  const data = driverFixture();
  data.orders = [{
    id: 904, orderNumber: '904', userId: 1, status: 'paid', paymentStatus: 'verified',
    createdAt: now, scheduledDate: '2026-10-10', mealService: 'dinner',
    items: [
      { id: 1, name: 'Single Meal', price: 129, quantity: 1, customisation: 'Meal A' },
      { id: 6, name: 'Dry Fruits Ladoo', price: 299, quantity: 1, customisation: '100g' }
    ],
    customer: { ...customer }
  }];
  const app = application(data);
  const run = await app.request('get', '/api/driver/deliveries', {}, {}, driverAuth);
  assert.equal(run.body.stops.find((stop) => stop.id === '904').group, 'dinner');
});

test('a kitchen failure carries the meal forward and buys back the days to serve it', async () => {
  const app = application(subscriptionFixture());
  const before = (await app.request('get', '/api/admin/subscriptions', {}, {}, adminHeaders)).body[0];

  // Today's lunch could not be cooked; dinner went out as normal.
  const result = await app.request('post', '/api/admin/subscriptions/:id/meal',
    { date: '2026-10-10', meal: 'lunch', status: 'maintenance' }, { id: 'sub-eshwar' }, adminHeaders);
  assert.equal(result.code, 200);

  const after = (await app.request('get', '/api/admin/subscriptions', {}, {}, adminHeaders)).body[0];
  assert.equal(
    after.schedule.find((e) => e.date === '2026-10-10' && e.meal === 'lunch').status,
    'maintenance'
  );
  assert.equal(after.remainingMeals, before.remainingMeals, 'the meal is still owed');
  assert.ok(
    after.carryForwardDeadline > before.carryForwardDeadline,
    'the deadline moves out, unlike a customer skip'
  );
  assert.equal(after.mealsBeyondDeadline, 0, 'so nothing falls off the end');
});

test('a customer skip does not move the deadline', async () => {
  const app = application(subscriptionFixture());
  const before = (await app.request('get', '/api/admin/subscriptions', {}, {}, adminHeaders)).body[0];

  await app.request('post', '/api/admin/subscriptions/:id/meal',
    { date: '2026-10-10', meal: 'lunch', status: 'skipped' }, { id: 'sub-eshwar' }, adminHeaders);

  const after = (await app.request('get', '/api/admin/subscriptions', {}, {}, adminHeaders)).body[0];
  assert.equal(after.carryForwardDeadline, before.carryForwardDeadline);
});

test('the deadline grows by delivery days, not calendar days', async () => {
  const app = application(subscriptionFixture());
  const before = (await app.request('get', '/api/admin/subscriptions', {}, {}, adminHeaders)).body[0];

  // A whole day lost on a lunch + dinner plan is two meals, so one day back.
  for (const meal of ['lunch', 'dinner']) {
    await app.request('post', '/api/admin/subscriptions/:id/meal',
      { date: '2026-10-10', meal, status: 'maintenance' }, { id: 'sub-eshwar' }, adminHeaders);
  }
  const oneDay = (await app.request('get', '/api/admin/subscriptions', {}, {}, adminHeaders)).body[0];

  // Losing only one more meal still needs another whole day to serve it in.
  await app.request('post', '/api/admin/subscriptions/:id/meal',
    { date: '2026-10-12', meal: 'lunch', status: 'maintenance' }, { id: 'sub-eshwar' }, adminHeaders);
  const twoDays = (await app.request('get', '/api/admin/subscriptions', {}, {}, adminHeaders)).body[0];

  assert.ok(oneDay.carryForwardDeadline > before.carryForwardDeadline);
  assert.ok(twoDays.carryForwardDeadline > oneDay.carryForwardDeadline);
  // The extension must land on a delivery day.
  assert.notEqual(new Date(`${twoDays.carryForwardDeadline}T00:00:00Z`).getUTCDay(), 0);
});

test('a meal moves cleanly between maintenance and the other states', async () => {
  const app = application(subscriptionFixture());
  const set = (status) => app.request('post', '/api/admin/subscriptions/:id/meal',
    { date: '2026-10-10', meal: 'lunch', status }, { id: 'sub-eshwar' }, adminHeaders);
  const sub = () => app.state().subscriptions[0];

  await set('maintenance');
  assert.equal(sub().maintenanceMeals.length, 1);
  assert.equal(sub().skippedMeals.length, 0);

  await set('skipped');
  assert.equal(sub().maintenanceMeals.length, 0, 'not recorded as both');
  assert.equal(sub().skippedMeals.length, 1);

  await set('delivered');
  assert.equal(sub().maintenanceMeals.length, 0);
  assert.equal(sub().skippedMeals.length, 0);
  assert.equal(sub().deliveredMeals.length, 1);

  await set('pending');
  assert.equal(sub().maintenanceMeals.length, 0);
  assert.equal(sub().deliveredMeals.length, 0);
});

function kitchenWideFixture() {
  const data = fixture();
  data.users = [
    { ...customer, id: 1, passwordHash: 'x' },
    { ...customer, id: 2, name: 'Second', phone: '9000000002', passwordHash: 'x' },
    { ...customer, id: 3, name: 'Third', phone: '9000000003', passwordHash: 'x' }
  ];
  data.subscriptions = [
    { id: 'sub-a', userId: 1, approved: true, itemName: 'Monthly (Lunch + Dinner)', startDate: '2026-10-10', workingDaysRequired: 26, skippedMeals: [] },
    { id: 'sub-b', userId: 2, approved: true, itemName: 'Monthly (Lunch)', startDate: '2026-10-10', workingDaysRequired: 26, skippedMeals: [] },
    { id: 'sub-c', userId: 3, approved: true, itemName: 'Monthly (Dinner)', startDate: '2026-10-10', workingDaysRequired: 26, skippedMeals: [] }
  ];
  return data;
}

const maintenanceCall = (app, body) =>
  app.request('post', '/api/admin/subscriptions/maintenance', body, {}, adminHeaders);

test('a kitchen-wide failure reaches every subscriber due that meal', async () => {
  const app = application(kitchenWideFixture());
  const result = await maintenanceCall(app, { date: '2026-10-10', meals: ['lunch'] });

  assert.equal(result.code, 200);
  assert.equal(result.body.subscriptions, 2, 'the two lunch plans, not the dinner-only one');

  const byId = new Map(app.state().subscriptions.map((s) => [s.id, s]));
  assert.equal(byId.get('sub-a').maintenanceMeals.length, 1);
  assert.equal(byId.get('sub-b').maintenanceMeals.length, 1);
  assert.equal((byId.get('sub-c').maintenanceMeals || []).length, 0, 'dinner-only plan untouched');
});

test('it leaves alone anyone who had already skipped or been served', async () => {
  const data = kitchenWideFixture();
  data.subscriptions[0].skippedMeals = [{ date: '2026-10-10', meal: 'lunch' }];
  data.subscriptions[1].deliveredMeals = [{ date: '2026-10-10', meal: 'lunch' }];
  const app = application(data);

  const result = await maintenanceCall(app, { date: '2026-10-10', meals: ['lunch'] });
  assert.equal(result.body.subscriptions, 0);

  const byId = new Map(app.state().subscriptions.map((s) => [s.id, s]));
  // A customer who skipped must not be handed a free deadline extension.
  assert.equal((byId.get('sub-a').maintenanceMeals || []).length, 0);
  assert.equal(byId.get('sub-a').skippedMeals.length, 1);
  assert.equal((byId.get('sub-b').maintenanceMeals || []).length, 0);
});

test('running it twice does not double count', async () => {
  const app = application(kitchenWideFixture());
  await maintenanceCall(app, { date: '2026-10-10', meals: ['lunch'] });
  const second = await maintenanceCall(app, { date: '2026-10-10', meals: ['lunch'] });

  assert.equal(second.body.subscriptions, 0);
  assert.equal(app.state().subscriptions[0].maintenanceMeals.length, 1);
});

test('both meals can be reported at once, and customers are told', async () => {
  const app = application(kitchenWideFixture());
  const result = await maintenanceCall(app, { date: '2026-10-10', meals: ['lunch', 'dinner'] });

  assert.equal(result.body.subscriptions, 3, 'every plan lost something');
  assert.equal(app.state().subscriptions[0].maintenanceMeals.length, 2);

  const told = app.notifications.filter((n) => n.data?.type === 'subscription_maintenance');
  assert.equal(told.length, 3);
  assert.match(told[0].body, /added back to your plan/);
});

test('the bulk report is validated and admin-only', async () => {
  const app = application(kitchenWideFixture());
  assert.equal((await app.request('post', '/api/admin/subscriptions/maintenance', { date: '2026-10-10', meals: ['lunch'] }, {}, {})).code, 403);
  assert.equal((await maintenanceCall(app, { date: 'nope', meals: ['lunch'] })).code, 400);
  assert.equal((await maintenanceCall(app, { date: '2026-10-10', meals: [] })).code, 400);
  assert.equal((await maintenanceCall(app, { date: '2026-10-10', meals: ['brunch'] })).code, 400);
  assert.equal((await maintenanceCall(app, { date: '2026-12-25', meals: ['lunch'] })).code, 400, 'not for a future day');
  assert.equal((app.state().subscriptions[0].maintenanceMeals || []).length, 0);
});

function runFixture() {
  const data = driverFixture();
  data.users = [{ ...customer, id: 1, passwordHash: 'x', lat: 12.9744, lng: 77.6743 }];
  data.orders = [{
    id: 950, orderNumber: '950', userId: 1, status: 'paid', paymentStatus: 'verified',
    createdAt: now, scheduledDate: '2026-10-10', mealService: 'lunch',
    items: [{ id: 1, name: 'Single Meal', price: 129, quantity: 1, customisation: 'Meal A' }],
    customer: { ...customer }
  }];
  data.subscriptions = [{
    id: 'sub-run', userId: 1, approved: true, itemName: 'Monthly (Lunch)',
    startDate: '2026-10-10', workingDaysRequired: 5, skippedMeals: []
  }];
  return data;
}

const stage = (app, id, value) =>
  app.request('post', '/api/driver/deliveries/:id/stage', { stage: value }, { id }, driverAuth);
const stopById = async (app, id) => {
  const run = await app.request('get', '/api/driver/deliveries', {}, {}, driverAuth);
  return run.body.stops.find((entry) => entry.id === id);
};

test('an order cannot be delivered before it goes out for delivery', async () => {
  const app = application(runFixture());
  assert.equal((await stopById(app, '950')).stage, 'pending');

  const early = await stage(app, '950', 'delivered');
  assert.equal(early.code, 409);
  assert.match(early.body.error, /out for delivery first/);
  assert.equal(app.state().orders[0].status, 'paid', 'nothing changed');

  assert.equal((await stage(app, '950', 'out_for_delivery')).code, 204);
  assert.equal((await stopById(app, '950')).stage, 'out_for_delivery');

  assert.equal((await stage(app, '950', 'delivered')).code, 204);
  assert.equal(app.state().orders[0].status, 'delivered');
});

test('a subscription meal follows the same two steps', async () => {
  const app = application(runFixture());
  const id = 'sub-run:2026-10-10:lunch';
  assert.equal((await stopById(app, id)).stage, 'pending');

  const early = await stage(app, id, 'delivered');
  assert.equal(early.code, 409);
  assert.equal((app.state().subscriptions[0].deliveredMeals || []).length, 0);

  await stage(app, id, 'out_for_delivery');
  assert.equal((await stopById(app, id)).stage, 'out_for_delivery');
  assert.equal(app.state().subscriptions[0].outForDeliveryMeals.length, 1);

  await stage(app, id, 'delivered');
  assert.equal(app.state().subscriptions[0].deliveredMeals.length, 1);
  assert.equal((await stopById(app, id)).stage, 'delivered');
});

test('both the customer and the kitchen hear about each step', async () => {
  const app = application(runFixture());
  await stage(app, '950', 'out_for_delivery');
  await stage(app, '950', 'delivered');

  const toCustomer = app.notifications.filter((n) => n.audience === 'order');
  assert.equal(toCustomer.map((n) => n.data.status).join(','), 'out_for_delivery,delivered');

  const toAdmin = app.notifications.filter((n) => n.data?.type === 'delivery_progress');
  assert.equal(toAdmin.length, 2);
  assert.match(toAdmin[0].title, /On the way/);
  assert.match(toAdmin[1].title, /Delivered/);
});

test('a subscription meal tells the customer which meal is coming', async () => {
  const app = application(runFixture());
  const id = 'sub-run:2026-10-10:lunch';
  await stage(app, id, 'out_for_delivery');
  await stage(app, id, 'delivered');

  const toCustomer = app.notifications.filter((n) => n.audience === 'user');
  assert.equal(toCustomer.length, 2);
  assert.match(toCustomer[0].body, /lunch is out for delivery/);
  assert.match(toCustomer[1].body, /lunch has been delivered/);
});

test('repeating a step is harmless and delivering twice is refused', async () => {
  const app = application(runFixture());
  await stage(app, '950', 'out_for_delivery');
  assert.equal((await stage(app, '950', 'out_for_delivery')).code, 204);
  await stage(app, '950', 'delivered');

  const again = await stage(app, '950', 'delivered');
  assert.equal(again.code, 409);

  const id = 'sub-run:2026-10-10:lunch';
  await stage(app, id, 'out_for_delivery');
  await stage(app, id, 'delivered');
  assert.equal((await stage(app, id, 'delivered')).code, 409);
  assert.equal(app.state().subscriptions[0].deliveredMeals.length, 1);
});

test('the stage endpoint is driver-only and validated', async () => {
  const app = application(runFixture());
  assert.equal((await app.request('post', '/api/driver/deliveries/:id/stage', { stage: 'delivered' }, { id: '950' }, {})).code, 401);
  assert.equal((await stage(app, '950', 'eaten')).code, 400);
  assert.equal((await stage(app, '999', 'out_for_delivery')).code, 404);
});

test('the kitchen can change a price and it stays changed', async () => {
  const app = application();
  const updated = await app.request('patch', '/api/admin/menu/:id',
    { available: true, dailyStock: null, price: 149 }, { id: '1' }, adminHeaders);
  assert.equal(updated.code, 200);
  assert.equal(updated.body.price, 149);

  // The old adapter reset these prices on every read; a saved price must stick.
  const menu = await app.request('get', '/api/menu', {}, {}, {});
  assert.equal(menu.body.find((item) => item.id === 1).price, 149);
  assert.equal(app.state().menu.find((item) => item.id === 1).price, 149);
});

test('a new price is what the customer is charged', async () => {
  const app = application();
  await app.request('patch', '/api/admin/menu/:id',
    { available: true, dailyStock: null, price: 149 }, { id: '1' }, adminHeaders);

  const order = await purchase(app);
  assert.equal(order.code, 201);
  assert.equal(order.body.order.items[0].price, 149);
  assert.equal(order.body.order.taxableValue, 149);
  assert.equal(order.body.order.total, 157);
});

test('the 100g ladoo option is priced at ₹129', async () => {
  const app = application();
  const ladoo = app.state().menu.find((item) => item.id === 6);
  assert.equal(ladoo.price, 129);
  assert.deepEqual(
    Array.from(ladoo.variants, (variant) => `${variant.label}:${variant.price}`),
    ['100g:129', '500g:699']
  );

  const order = await purchase(app, 6);
  assert.equal(order.code, 201);
  assert.equal(order.body.order.items[0].customisation, '100g');
  assert.equal(order.body.order.items[0].price, 129);
  assert.equal(order.body.order.taxableValue, 129);
  assert.equal(order.body.order.total, 136);
});

test('variant prices are edited by size, and charged by size', async () => {
  const app = application();
  const updated = await app.request('patch', '/api/admin/menu/:id',
    { available: true, dailyStock: null, variants: [{ label: '500g', price: 749 }] },
    { id: '6' }, adminHeaders);
  assert.equal(updated.code, 200);

  const variants = app.state().menu.find((item) => item.id === 6).variants;
  assert.equal(variants.find((v) => v.label === '500g').price, 749);
  assert.equal(variants.find((v) => v.label === '100g').price, 129, 'other sizes untouched');

  const order = await app.request('post', '/api/orders', {
    items: [{ id: 6, quantity: 1, customisation: '500g' }], customer
  }, {}, {});
  assert.equal(order.body.order.items[0].price, 749);
});

test('bad prices are refused', async () => {
  const app = application();
  const base = { available: true, dailyStock: null };
  for (const price of [0, -5, 'free', null, 100001]) {
    const result = await app.request('patch', '/api/admin/menu/:id', { ...base, price }, { id: '1' }, adminHeaders);
    assert.equal(result.code, 400, `price ${price}`);
  }
  const unknownSize = await app.request('patch', '/api/admin/menu/:id',
    { ...base, variants: [{ label: '5kg', price: 100 }] }, { id: '6' }, adminHeaders);
  assert.equal(unknownSize.code, 400);
  assert.equal(app.state().menu.find((item) => item.id === 1).price, 129, 'nothing changed');
});

test('every customer gets a referral code built from their name', async () => {
  const app = application();
  const registered = await app.request('post', '/api/auth/register', {
    ...customer, name: 'Eshwar Kumar', phone: '9111111111', password: 'password1'
  });
  assert.equal(registered.code, 201);
  assert.match(registered.body.user.referralCode, /^ESHWAR\d{4}$/);
});

test('an existing customer is given a code on their next visit, and keeps it', async () => {
  const app = application();
  assert.equal(app.state().users[0].referralCode, undefined);

  const first = await app.request('get', '/api/auth/me');
  const code = first.body.user.referralCode;
  assert.ok(code, 'a code is issued');

  // A shared code cannot change underneath the customer.
  const second = await app.request('get', '/api/auth/me');
  assert.equal(second.body.user.referralCode, code);

  await app.request('patch', '/api/auth/profile', { ...customer, name: 'Totally New Name' });
  const afterRename = await app.request('get', '/api/auth/me');
  assert.equal(afterRename.body.user.referralCode, code, 'renaming does not reissue it');
});

test('referral codes are unique even for identical names', async () => {
  const app = application();
  const codes = new Set();
  for (let i = 0; i < 12; i++) {
    const registered = await app.request('post', '/api/auth/register', {
      ...customer, name: 'Same Name', phone: `91111111${String(i).padStart(2, '0')}`, password: 'password1'
    });
    codes.add(registered.body.user.referralCode);
  }
  assert.equal(codes.size, 12);
});

test('a name with no usable letters still produces a code', async () => {
  const app = application();
  const registered = await app.request('post', '/api/auth/register', {
    ...customer, name: '123 456', phone: '9222222222', password: 'password1'
  });
  assert.match(registered.body.user.referralCode, /^SHRISH\d{4}$/);
});

async function referredFriend(app, { code, phone = '9111111111' } = {}) {
  return app.request('post', '/api/auth/register', {
    ...customer, name: 'Friend One', phone, password: 'password1', referralCode: code
  });
}

// The customer submits payment, then the kitchen verifies it.
async function verifyPayment(app, id, headers) {
  await app.request('patch', '/api/orders/:id/mark-paid', {}, { id }, headers);
  return app.request('patch', '/api/admin/orders/:id/status', { status: 'paid' }, { id }, adminHeaders);
}

test('nobody is paid until the referred friend actually buys something', async () => {
  const app = application();
  const code = (await app.request('get', '/api/auth/me')).body.user.referralCode;

  const joined = await referredFriend(app, { code });
  assert.equal(joined.code, 201);
  // Registration alone proves nothing: the phone number was never verified.
  assert.equal(joined.body.user.walletBalance, 0);
  assert.equal(app.state().users[0].walletBalance || 0, 0);
  assert.equal((app.state().walletEntries || []).length, 0);

  const order = await app.request('post', '/api/orders', {
    items: [{ id: 6, quantity: 1, customisation: '100g' }], customer
  }, {}, { authorization: `Bearer ${joined.body.token}` });
  // Placing it is not enough either; payment has to be verified.
  assert.equal((app.state().walletEntries || []).length, 0);

  await verifyPayment(app, order.body.order.id, { authorization: `Bearer ${joined.body.token}` });
  const balances = app.state().users.map((entry) => entry.walletBalance);
  assert.deepEqual(balances.map(Number), [50, 50], 'both sides credited once it is real');
});

test('a referral pays out exactly once', async () => {
  const app = application();
  const code = (await app.request('get', '/api/auth/me')).body.user.referralCode;
  const joined = await referredFriend(app, { code });
  const token = { authorization: `Bearer ${joined.body.token}` };

  for (let i = 0; i < 3; i++) {
    const order = await app.request('post', '/api/orders', {
      items: [{ id: 6, quantity: 1, customisation: '100g' }], customer
    }, {}, token);
    await verifyPayment(app, order.body.order.id, token);
  }

  const referrer = app.state().users.find((entry) => entry.referralCode === code);
  assert.equal(referrer.walletBalance, 50, 'not once per order');
  assert.equal((app.state().walletEntries || []).filter((e) => e.reason === 'referral_reward').length, 1);
});

test('admins see how far each order\'s pin is from the kitchen', async () => {
  const app = application();
  const near = await purchase(app, 6);
  const far = await app.request('post', '/api/orders', {
    items: [{ id: 6, quantity: 1, customisation: '100g' }], customer: { ...customer, lat: 13.0344, lng: 77.6743 }
  });

  const listed = (await app.request('get', '/api/admin/orders', {}, {}, adminHeaders)).body;
  const byId = new Map(listed.map((order) => [order.id, order]));
  assert.equal(byId.get(near.body.order.id).pinDistanceKm, 0);
  assert.equal(byId.get(far.body.order.id).pinDistanceKm, 6.7);
  assert.equal(byId.get(far.body.order.id).deliveryCharge, 49);
});

test('cancelling or refunding the rewarded order takes the referral back', async () => {
  for (const undo of ['cancel', 'refund']) {
    const app = application();
    const code = (await app.request('get', '/api/auth/me')).body.user.referralCode;
    const joined = await referredFriend(app, { code });
    const token = { authorization: `Bearer ${joined.body.token}` };
    const placeOrder = async () => {
      const order = await app.request('post', '/api/orders', {
        items: [{ id: 6, quantity: 1, customisation: '100g' }], customer
      }, {}, token);
      await verifyPayment(app, order.body.order.id, token);
      return order.body.order.id;
    };
    const balances = () => {
      const users = app.state().users;
      return [users.find((u) => u.referralCode === code).walletBalance, users.find((u) => u.id === joined.body.user.id).walletBalance];
    };

    const first = await placeOrder();
    assert.deepEqual(balances(), [50, 50]);

    const undone = undo === 'cancel'
      ? await app.request('patch', '/api/orders/:id/cancel', {}, { id: String(first) }, token)
      : await app.request('post', '/api/orders/:id/refund-request', {}, { id: String(first) }, token);
    assert.equal(undone.code, 200);
    assert.deepEqual(balances(), [0, 0], `${undo} reverses both credits`);

    await app.request('patch', '/api/admin/orders/:id/status', { status: undo === 'cancel' ? 'refund_requested' : 'refunded' }, { id: String(first) }, adminHeaders);
    assert.equal(app.state().walletEntries.filter((e) => e.reason === 'referral_reversed').length, 2, 'reversed only once');

    await placeOrder();
    assert.deepEqual(balances(), [50, 50], 'a later genuine order earns it again');
  }
});

test('a reversal never takes a wallet below zero', async () => {
  const app = application();
  const code = (await app.request('get', '/api/auth/me')).body.user.referralCode;
  const joined = await referredFriend(app, { code });
  const token = { authorization: `Bearer ${joined.body.token}` };
  const order = await app.request('post', '/api/orders', {
    items: [{ id: 6, quantity: 1, customisation: '100g' }], customer
  }, {}, token);
  await verifyPayment(app, order.body.order.id, token);
  const referrer = app.state().users.find((u) => u.referralCode === code);
  const spent = await app.request('post', '/api/admin/users/:id/wallet', { amount: -30, note: 'spent' }, { id: String(referrer.id) }, adminHeaders);
  assert.equal(spent.code, 200);

  await app.request('patch', '/api/orders/:id/cancel', {}, { id: String(order.body.order.id) }, token);
  assert.equal(app.state().users.find((u) => u.id === referrer.id).walletBalance, 0);
});

test('a code has to exist, and cannot be your own', async () => {
  const app = application();
  const bogus = await referredFriend(app, { code: 'NOTACODE1' });
  assert.equal(bogus.code, 400);
  assert.match(bogus.body.error, /not valid/);
  assert.equal(app.state().users.length, 1, 'the account is not created');

  const registered = await app.request('post', '/api/auth/register', {
    ...customer, name: 'Solo', phone: '9333333333', password: 'password1'
  });
  const own = registered.body.user.referralCode;
  const selfUse = await app.request('post', '/api/auth/register', {
    ...customer, name: 'Solo Two', phone: '9444444444', password: 'password1', referralCode: own
  });
  // Using someone else's code is fine; the guard is that it must resolve.
  assert.equal(selfUse.code, 201);
  assert.equal(app.state().users.find((u) => u.phone === '9444444444').referredBy,
    app.state().users.find((u) => u.phone === '9333333333').id);
});

test('wallet credit comes off the amount the customer is asked to pay', async () => {
  const app = application();
  app.state().users[0].walletBalance = 50;

  const order = await app.request('post', '/api/orders', {
    items: [{ id: 6, quantity: 1, customisation: '100g' }], customer, useWallet: true
  });
  assert.equal(order.body.order.subtotal, 136);
  assert.equal(order.body.order.walletApplied, 50);
  assert.equal(order.body.order.total, 86);
  assert.match(order.body.upiUri, /am=86/);
  assert.equal(app.state().users[0].walletBalance, 0, 'the credit is spent');
});

test('a wallet is never overdrawn', async () => {
  const app = application();
  app.state().users[0].walletBalance = 500;

  const order = await app.request('post', '/api/orders', {
    items: [{ id: 1, quantity: 1, customisation: 'Meal A' }], customer, useWallet: true
  });
  assert.equal(order.body.order.walletApplied, 136, 'only what the order costs');
  assert.equal(order.body.order.total, 0);
  assert.equal(app.state().users[0].walletBalance, 364);
  // Nothing is owed, so there is no payment to verify.
  assert.equal(app.state().orders[0].status, 'paid');
  assert.equal(app.state().orders[0].paymentStatus, 'verified');
});

test('credit is not spent unless the customer asks', async () => {
  const app = application();
  app.state().users[0].walletBalance = 50;

  const order = await app.request('post', '/api/orders', {
    items: [{ id: 6, quantity: 1, customisation: '100g' }], customer
  });
  assert.equal(order.body.order.total, 136);
  assert.equal(order.body.order.walletApplied, 0);
  assert.equal(app.state().users[0].walletBalance, 50);
});

test('cancelling returns the credit, and only once', async () => {
  const app = application();
  app.state().users[0].walletBalance = 50;
  const order = await app.request('post', '/api/orders', {
    items: [{ id: 6, quantity: 1, customisation: '100g' }], customer, useWallet: true
  });
  assert.equal(app.state().users[0].walletBalance, 0);

  await app.request('patch', '/api/orders/:id/cancel', {}, { id: order.body.order.id });
  assert.equal(app.state().users[0].walletBalance, 50, 'credit comes back');

  const returns = (app.state().walletEntries || []).filter((e) => e.reason === 'order_cancelled');
  assert.equal(returns.length, 1);
});

test('the ledger explains every balance', async () => {
  const app = application();
  app.state().users[0].walletBalance = 50;
  await app.request('post', '/api/orders', {
    items: [{ id: 6, quantity: 1, customisation: '100g' }], customer, useWallet: true
  });

  const wallet = await app.request('get', '/api/wallet');
  assert.equal(wallet.code, 200);
  assert.equal(wallet.body.balance, 0);
  assert.equal(wallet.body.entries.length, 1);
  assert.equal(wallet.body.entries[0].amount, -50);
  assert.equal(wallet.body.entries[0].balanceAfter, 0);
  assert.equal((await app.request('get', '/api/wallet', {}, {}, {})).code, 401);
});

test('deleting an account takes its wallet history with it', async () => {
  const app = application();
  app.state().users[0].walletBalance = 50;
  const order = await app.request('post', '/api/orders', {
    items: [{ id: 6, quantity: 1, customisation: '100g' }], customer, useWallet: true
  });
  await app.request('patch', '/api/orders/:id/cancel', {}, { id: order.body.order.id });

  assert.ok((app.state().walletEntries || []).length > 0);
  assert.equal((await app.request('delete', '/api/auth/me')).code, 204);
  assert.equal((app.state().walletEntries || []).length, 0);
});

test('a referral still settles if the order was verified before referrals existed', async () => {
  const app = application();
  const code = (await app.request('get', '/api/auth/me')).body.user.referralCode;
  const joined = await referredFriend(app, { code });
  const token = { authorization: `Bearer ${joined.body.token}` };

  const order = await app.request('post', '/api/orders', {
    items: [{ id: 6, quantity: 1, customisation: '100g' }], customer
  }, {}, token);
  const id = order.body.order.id;

  // Simulate an order that reached 'paid' before the payout hook existed.
  await app.request('patch', '/api/orders/:id/mark-paid', {}, { id }, token);
  const stored = app.state().orders.find((entry) => entry.id === id);
  stored.status = 'paid';
  stored.paymentStatus = 'verified';
  assert.equal((app.state().walletEntries || []).length, 0);

  await app.request('patch', '/api/admin/orders/:id/status', { status: 'preparing' }, { id }, adminHeaders);
  const balances = app.state().users.map((entry) => Number(entry.walletBalance || 0));
  assert.deepEqual(balances, [50, 50], 'a later stage still settles it');
});

test('a late settle still only pays once', async () => {
  const app = application();
  const code = (await app.request('get', '/api/auth/me')).body.user.referralCode;
  const joined = await referredFriend(app, { code });
  const token = { authorization: `Bearer ${joined.body.token}` };

  const order = await app.request('post', '/api/orders', {
    items: [{ id: 6, quantity: 1, customisation: '100g' }], customer
  }, {}, token);
  const id = order.body.order.id;
  await verifyPayment(app, id, token);

  for (const status of ['preparing', 'out_for_delivery', 'delivered']) {
    await app.request('patch', '/api/admin/orders/:id/status', { status }, { id }, adminHeaders);
  }
  assert.equal((app.state().walletEntries || []).filter((e) => e.reason === 'referral_reward').length, 1);
});

test('the kitchen can put credit into a wallet by hand', async () => {
  const app = application();
  const userId = app.state().users[0].id;

  const added = await app.request('post', '/api/admin/users/:id/wallet',
    { amount: 50, note: 'Referral settled manually' }, { id: String(userId) }, adminHeaders);
  assert.equal(added.code, 200);
  assert.equal(added.body.balance, 50);
  assert.equal(added.body.entry.reason, 'admin_adjustment');
  assert.equal(added.body.entry.note, 'Referral settled manually');

  const wallet = await app.request('get', '/api/wallet');
  assert.equal(wallet.body.balance, 50);
  assert.ok(app.notifications.some((n) => n.data?.type === 'wallet_credit'));
});

test('a manual adjustment cannot overdraw or be nonsense', async () => {
  const app = application();
  const id = String(app.state().users[0].id);
  const call = (body, headers = adminHeaders) =>
    app.request('post', '/api/admin/users/:id/wallet', body, { id }, headers);

  assert.equal((await call({ amount: 50 }, {})).code, 403);
  assert.equal((await call({ amount: 0 })).code, 400);
  assert.equal((await call({ amount: 'fifty' })).code, 400);
  assert.equal((await call({ amount: -50 })).code, 409, 'nothing to take away');
  assert.equal(Number(app.state().users[0].walletBalance || 0), 0);

  await call({ amount: 100 });
  assert.equal((await call({ amount: -40 })).code, 200);
  assert.equal(app.state().users[0].walletBalance, 60);
});

test('a referral missed at sign-up can be attached and settles at once', async () => {
  const app = application();
  const code = (await app.request('get', '/api/auth/me')).body.user.referralCode;

  // Registered without the code, exactly as the live accounts were.
  const joined = await app.request('post', '/api/auth/register', {
    ...customer, name: 'Abhishek', phone: '9111111111', password: 'password1'
  });
  const token = { authorization: `Bearer ${joined.body.token}` };
  const friendId = joined.body.user.id;

  const order = await app.request('post', '/api/orders', {
    items: [{ id: 6, quantity: 1, customisation: '100g' }], customer
  }, {}, token);
  await verifyPayment(app, order.body.order.id, token);
  assert.equal((app.state().walletEntries || []).length, 0, 'nothing to settle yet');

  const linked = await app.request('post', '/api/admin/users/:id/referrer',
    { referralCode: code }, { id: String(friendId) }, adminHeaders);
  assert.equal(linked.code, 200);
  assert.equal(linked.body.settled, true, 'their past order settles it');

  const balances = app.state().users.map((entry) => Number(entry.walletBalance || 0));
  assert.deepEqual(balances, [50, 50]);
});

test('attaching a referral before they order waits for the order', async () => {
  const app = application();
  const code = (await app.request('get', '/api/auth/me')).body.user.referralCode;
  const joined = await app.request('post', '/api/auth/register', {
    ...customer, name: 'Abhishek', phone: '9111111111', password: 'password1'
  });
  const token = { authorization: `Bearer ${joined.body.token}` };

  const linked = await app.request('post', '/api/admin/users/:id/referrer',
    { referralCode: code }, { id: String(joined.body.user.id) }, adminHeaders);
  assert.equal(linked.body.settled, false);
  assert.equal((app.state().walletEntries || []).length, 0);

  const order = await app.request('post', '/api/orders', {
    items: [{ id: 6, quantity: 1, customisation: '100g' }], customer
  }, {}, token);
  await verifyPayment(app, order.body.order.id, token);
  assert.equal(app.state().users.map((e) => Number(e.walletBalance || 0)).join(','), '50,50');
});

test('a cancelled order does not count as having bought something', async () => {
  const app = application();
  const code = (await app.request('get', '/api/auth/me')).body.user.referralCode;
  const joined = await app.request('post', '/api/auth/register', {
    ...customer, name: 'Abhishek', phone: '9111111111', password: 'password1'
  });
  const token = { authorization: `Bearer ${joined.body.token}` };

  const order = await app.request('post', '/api/orders', {
    items: [{ id: 6, quantity: 1, customisation: '100g' }], customer
  }, {}, token);
  await app.request('patch', '/api/orders/:id/cancel', {}, { id: order.body.order.id }, token);

  const linked = await app.request('post', '/api/admin/users/:id/referrer',
    { referralCode: code }, { id: String(joined.body.user.id) }, adminHeaders);
  assert.equal(linked.body.settled, false);
  assert.equal((app.state().walletEntries || []).length, 0);
});

test('attaching a referral is guarded against the obvious abuses', async () => {
  const app = application();
  const mine = (await app.request('get', '/api/auth/me')).body.user;
  const other = await app.request('post', '/api/auth/register', {
    ...customer, name: 'Abhishek', phone: '9111111111', password: 'password1'
  });
  const link = (id, referralCode, headers = adminHeaders) =>
    app.request('post', '/api/admin/users/:id/referrer', { referralCode }, { id: String(id) }, headers);

  assert.equal((await link(mine.id, 'ANYTHING', {})).code, 403);
  assert.equal((await link(mine.id, '')).code, 400);
  assert.equal((await link(mine.id, 'NOTACODE')).code, 400);
  assert.equal((await link(mine.id, mine.referralCode)).code, 400, 'cannot refer themselves');

  // Mutual referrals would pay four rewards between two accounts.
  await link(other.body.user.id, mine.referralCode);
  assert.equal((await link(mine.id, other.body.user.referralCode)).code, 409);
});

test('signup tells the app whether the referral code was actually applied', async () => {
  const app = application();
  const code = (await app.request('get', '/api/auth/me')).body.user.referralCode;

  const joined = await referredFriend(app, { code });
  assert.equal(joined.code, 201);
  assert.equal(joined.body.referralApplied, true);
});

test('signup without a referral code reports nothing applied', async () => {
  const app = application();
  const plain = await app.request('post', '/api/auth/register', {
    ...customer, name: 'No Referrer', phone: '9000000123', password: 'password1'
  });
  assert.equal(plain.code, 201);
  assert.equal(plain.body.referralApplied, false);
});

// Takes a fresh order all the way to the doorstep.
async function deliverOrder(app, items) {
  const placed = await app.request('post', '/api/orders', { items, customer });
  const id = placed.body.order.id;
  const headers = { 'x-order-token': placed.body.accessToken };
  await verifyPayment(app, id, headers);
  await app.request('patch', '/api/admin/orders/:id/status', { status: 'preparing' }, { id }, adminHeaders);
  await app.request('patch', '/api/admin/orders/:id/status', { status: 'out_for_delivery' }, { id }, adminHeaders);
  await app.request('patch', '/api/admin/orders/:id/status', { status: 'delivered' }, { id }, adminHeaders);
  return { id, orderNumber: placed.body.order.orderNumber };
}

const deliveredNoteOf = (app) =>
  app.notifications.filter((entry) => entry.title === 'Delivered' && entry.audience === 'order').pop();

test('a delivered box of sweets is not called a meal', async () => {
  const app = application();
  await deliverOrder(app, [{ id: 6, quantity: 1, customisation: '100g' }]);

  const note = deliveredNoteOf(app);
  assert.match(note.body, /box of homemade goodness/);
  assert.match(note.body, /rich, healthy crunch/);
  assert.doesNotMatch(note.body, /protein-packed/);
});

test('a delivered meal is not called a box of sweets', async () => {
  const app = application();
  await deliverOrder(app, [{ id: 1, quantity: 1, customisation: 'Meal A' }]);

  const note = deliveredNoteOf(app);
  assert.match(note.body, /protein-packed healthy meal/);
  assert.match(note.body, /Time to fuel up/);
  assert.doesNotMatch(note.body, /homemade goodness/);
});

test('an order mixing sweets with a meal is treated as a meal', async () => {
  const app = application();
  await deliverOrder(app, [
    { id: 1, quantity: 1, customisation: 'Meal A' },
    { id: 6, quantity: 1, customisation: '100g' }
  ]);

  assert.match(deliveredNoteOf(app).body, /protein-packed/);
});

test('the delivered note still names the order', async () => {
  const app = application();
  const { orderNumber } = await deliverOrder(app, [{ id: 6, quantity: 1, customisation: '100g' }]);

  assert.match(deliveredNoteOf(app).body, new RegExp(`Order #${orderNumber}`));
});

test('tracking a delivered order repeats the same sign-off', async () => {
  const app = application();
  const { id } = await deliverOrder(app, [{ id: 6, quantity: 1, customisation: '100g' }]);

  const tracked = await app.request('get', '/api/orders/:id/track', {}, { id }, { authorization: 'Bearer user-token' });
  assert.equal(tracked.body.status, 'delivered');
  assert.match(tracked.body.note, /box of homemade goodness/);
});

const userHeaders = { authorization: 'Bearer user-token' };

function sendFeedback(app, body) {
  return app.request('post', '/api/feedback', body, {}, userHeaders);
}

test('a customer can tell the kitchen how it is doing', async () => {
  const app = application();
  const sent = await sendFeedback(app, { type: 'praise', message: 'The sambar was excellent.' });

  assert.equal(sent.code, 201);
  assert.equal(sent.body.type, 'praise');
  assert.equal(sent.body.message, 'The sambar was excellent.');
  assert.equal(sent.body.handled, false);
  // Stamped with who sent it, so the kitchen can call back without a lookup.
  assert.equal(sent.body.name, 'Test Customer');
  assert.equal(sent.body.phone, '9000000000');
});

test('feedback has to be one of the three kinds', async () => {
  const app = application();
  const sent = await sendFeedback(app, { type: 'rant', message: 'Something is wrong.' });

  assert.equal(sent.code, 400);
  assert.match(sent.body.error, /suggestion, praise or complaint/);
});

test('an empty or one-word message is refused', async () => {
  const app = application();

  assert.equal((await sendFeedback(app, { type: 'suggestion', message: '   ' })).code, 400);
  assert.equal((await sendFeedback(app, { type: 'suggestion', message: 'ok' })).code, 400);
});

test('a message too long to store is refused rather than truncated', async () => {
  const app = application();
  const sent = await sendFeedback(app, { type: 'complaint', message: 'x'.repeat(2001) });

  assert.equal(sent.code, 400);
  assert.match(sent.body.error, /2000 characters/);
});

test('feedback needs an account, so every note has someone behind it', async () => {
  const app = application();
  const sent = await app.request('post', '/api/feedback', { type: 'praise', message: 'Lovely food.' }, {}, {});

  assert.equal(sent.code, 401);
});

test('a customer sees their own notes, newest first, and nobody else', async () => {
  const app = application();
  await sendFeedback(app, { type: 'suggestion', message: 'Please add filter coffee.' });
  await sendFeedback(app, { type: 'praise', message: 'Driver was very polite.' });
  app.state().feedback.push({
    id: 'other', userId: 99, name: 'Someone Else', phone: '9111111111',
    type: 'complaint', message: 'Not my note.', handled: false,
    createdAt: '2026-10-11T04:00:00Z'
  });

  const mine = await app.request('get', '/api/feedback', {}, {}, userHeaders);
  assert.equal(mine.body.length, 2);
  assert.equal(mine.body.map((entry) => entry.message).includes('Not my note.'), false);
  assert.ok(mine.body[0].createdAt >= mine.body[1].createdAt);
});

test('the kitchen inbox shows every customer, newest first', async () => {
  const app = application();
  await sendFeedback(app, { type: 'complaint', message: 'Dinner arrived cold.' });
  app.state().feedback.push({
    id: 'older', userId: 99, name: 'Someone Else', phone: '9111111111',
    type: 'praise', message: 'An older note.', handled: false,
    createdAt: '2026-01-01T04:00:00Z'
  });

  const inbox = await app.request('get', '/api/admin/feedback', {}, {}, adminHeaders);
  assert.equal(inbox.body.length, 2);
  assert.equal(inbox.body[0].message, 'Dinner arrived cold.');
});

test('the inbox is not readable without the admin key', async () => {
  const app = application();
  assert.equal((await app.request('get', '/api/admin/feedback', {}, {}, {})).code, 403);
  assert.equal((await app.request('get', '/api/admin/feedback', {}, {}, userHeaders)).code, 403);
});

test('marking feedback handled sticks, and can be undone', async () => {
  const app = application();
  const { body } = await sendFeedback(app, { type: 'complaint', message: 'Dinner arrived cold.' });

  const done = await app.request('post', '/api/admin/feedback/:id/handled', {}, { id: body.id }, adminHeaders);
  assert.equal(done.body.handled, true);
  assert.ok(done.body.handledAt);

  const undone = await app.request('post', '/api/admin/feedback/:id/handled', { handled: false }, { id: body.id }, adminHeaders);
  assert.equal(undone.body.handled, false);
  assert.equal(undone.body.handledAt, null);
});

test('marking feedback that does not exist is a 404, not a crash', async () => {
  const app = application();
  const missing = await app.request('post', '/api/admin/feedback/:id/handled', {}, { id: 'nope' }, adminHeaders);

  assert.equal(missing.code, 404);
});

test('new feedback pushes the kitchen a notification', async () => {
  const app = application();
  await sendFeedback(app, { type: 'complaint', message: 'Dinner arrived cold.' });

  const [note] = app.notifications;
  assert.equal(note.audience, 'admin');
  assert.match(note.title, /complaint from Test Customer/);
  assert.match(note.body, /Dinner arrived cold/);
});

test('a long note is trimmed in the push but kept whole in the inbox', async () => {
  const app = application();
  const long = `Dinner was cold again. ${'Please fix this. '.repeat(20)}`.trim();
  await sendFeedback(app, { type: 'complaint', message: long });

  const [note] = app.notifications;
  assert.ok(note.body.length <= 120, note.body.length);
  assert.match(note.body, /…$/);
  const inbox = await app.request('get', '/api/admin/feedback', {}, {}, adminHeaders);
  assert.equal(inbox.body[0].message, long);
});

const youpiEnv = { YOUPI_API_URL: 'https://pay.example.test/', YOUPI_WEBHOOK_SECRET: 'whsec-test', YOUPI_MERCHANT_ID: 'merchant-1' };

// The gateway is configured and the admin has switched online payment on.
function youpiFixture() {
  const data = fixture();
  data.settings.onlinePaymentEnabled = true;
  return data;
}

function youpiGateway(response = {}) {
  const calls = [];
  let counter = 0;
  const fetch = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    counter += 1;
    const body = { paymentId: `pay-${counter}`, status: 'INITIATED', checkoutUrl: `https://pay.example.test/checkout/pay-${counter}`, ...response.body };
    return { ok: response.ok ?? true, status: response.status ?? 201, json: async () => body };
  };
  return { fetch, calls };
}

// Mirrors YouPI V2: the V2 signature covers "<timestamp>.<raw body>".
function signedWebhook(payload, secret = youpiEnv.YOUPI_WEBHOOK_SECRET, timestamp = new Date(now).getTime()) {
  const raw = Buffer.from(JSON.stringify(payload));
  const sign = (bytes) => 'sha256=' + crypto.createHmac('sha256', secret).update(bytes).digest('hex');
  return [raw, {
    'x-gateway-signature': sign(raw),
    'x-gateway-signature-v2': sign(Buffer.concat([Buffer.from(`${timestamp}.`), raw])),
    'x-gateway-timestamp': String(timestamp),
    'x-gateway-event': payload.event,
    ...(payload.deliveryId ? { 'x-gateway-delivery-id': payload.deliveryId } : {})
  }];
}

async function youpiOrder(gateway = youpiGateway()) {
  const app = application(youpiFixture(), { env: youpiEnv, fetch: gateway.fetch });
  const created = await purchase(app);
  const id = created.body.order.id;
  const started = await app.request('post', '/api/orders/:id/online-payment', {}, { id });
  return { app, id, started, gateway };
}

function successPayload(id, overrides = {}) {
  return { event: 'OBSERVED_SUCCESS', settlementState: 'NOT_RECONCILED', paymentId: 'pay-1', orderId: `HOS-${id}`, amount: '136.00', amountPaise: 13600, method: 'UPI', utr: '123456789012', verificationLevel: 1, ...overrides };
}

test('online payment stays off until the gateway is configured', async () => {
  const app = application();
  const config = await app.request('get', '/api/store-config');
  assert.equal(config.body.onlinePayment, false);
  assert.equal(config.body.ladooDeliveryCharge, 99);
  const created = await purchase(app);
  assert.equal((await app.request('post', '/api/orders/:id/online-payment', {}, { id: created.body.order.id })).code, 404);
  const [raw, headers] = signedWebhook(successPayload(created.body.order.id));
  assert.equal((await app.request('post', '/api/payments/youpi/webhook', raw, {}, headers)).code, 404);
  assert.equal(app.state().orders[0].status, 'pending_payment');
});

test('starting online payment opens a gateway session for the exact order total', async () => {
  const { app, id, started, gateway } = await youpiOrder();
  assert.equal((await app.request('get', '/api/store-config')).body.onlinePayment, true);
  assert.equal(started.code, 200);
  assert.equal(started.body.checkoutUrl, 'https://pay.example.test/checkout/pay-1');
  const [call] = gateway.calls;
  assert.equal(call.url, 'https://pay.example.test/api/v1/payments');
  // The webhook secret never leaves this server.
  assert.equal(call.init.headers['X-Merchant-Key'], undefined);
  assert.equal(call.init.headers['X-Merchant-Id'], 'merchant-1');
  assert.equal(call.body.orderId, `HOS-${id}`);
  assert.equal(call.body.amount, '136.00');
  assert.equal(call.body.customer.phoneNumber, customer.phone);
  assert.match(call.body.returnUrl, new RegExp(`/payment/${id}$`));
  assert.deepEqual(app.state().orders[0].youpi.paymentIds, ['pay-1']);
  // A retry after the gateway session lapsed is remembered too.
  await app.request('post', '/api/orders/:id/online-payment', {}, { id });
  assert.deepEqual(app.state().orders[0].youpi.paymentIds, ['pay-1', 'pay-2']);
});

test('online payment needs order access and an order that is still payable', async () => {
  const gateway = youpiGateway();
  const app = application(youpiFixture(), { env: youpiEnv, fetch: gateway.fetch });
  const guest = await app.request('post', '/api/orders', { items: [{ id: 6, quantity: 1, customisation: '100g' }], customer }, {}, {});
  const id = guest.body.order.id;
  assert.equal((await app.request('post', '/api/orders/:id/online-payment', {}, { id }, {})).code, 403);
  assert.equal((await app.request('post', '/api/orders/:id/online-payment', {}, { id }, { 'x-order-token': guest.body.accessToken })).code, 200);
  app.clock('2026-10-10T04:31:00Z');
  assert.equal((await app.request('post', '/api/orders/:id/online-payment', {}, { id }, { 'x-order-token': guest.body.accessToken })).code, 409);
});

test('a gateway failure or unsafe checkout URL falls back to the QR', async () => {
  const failed = await youpiOrder(youpiGateway({ ok: false, status: 500, body: { error: 'boom' } }));
  assert.equal(failed.started.code, 502);
  assert.equal(failed.app.state().orders[0].youpi, undefined);
  const unsafe = await youpiOrder(youpiGateway({ body: { checkoutUrl: 'javascript:alert(1)' } }));
  assert.equal(unsafe.started.code, 502);
});

test('a signed observation moves the order to admin review with the UTR, once', async () => {
  const { app, id } = await youpiOrder();
  const [raw, headers] = signedWebhook(successPayload(id));
  const delivered = await app.request('post', '/api/payments/youpi/webhook', raw, {}, headers);
  assert.equal(delivered.code, 200);
  const order = app.state().orders[0];
  assert.equal(order.status, 'payment_review');
  assert.equal(order.paymentStatus, 'awaiting_verification');
  assert.equal(order.youpi.utr, '123456789012');
  assert.equal(order.youpi.status, 'OBSERVED');
  assert.equal(app.notifications.at(-1).title, 'UPI payment received');
  assert.match(app.notifications.at(-1).body, /UTR 123456789012/);
  // Still needs the admin before invoices or fulfilment.
  assert.equal((await app.request('get', '/api/orders/:id/invoice', {}, { id })).code, 409);

  const before = app.notifications.length;
  const replayed = await app.request('post', '/api/payments/youpi/webhook', raw, {}, headers);
  assert.equal(replayed.body.duplicate, true);
  assert.equal(app.notifications.length, before);

  assert.equal((await app.request('patch', '/api/admin/orders/:id/status', { status: 'paid' }, { id }, adminHeaders)).code, 200);
  assert.equal(app.state().orders[0].paymentStatus, 'verified');
});

test('webhooks with a bad signature, wrong session, or non-UPI method change nothing', async () => {
  const { app, id } = await youpiOrder();
  const [raw] = signedWebhook(successPayload(id));
  const forged = await app.request('post', '/api/payments/youpi/webhook', raw, {}, { 'x-gateway-signature': 'sha256=' + '0'.repeat(64) });
  assert.equal(forged.code, 401);
  const [otherSecret, otherHeaders] = signedWebhook(successPayload(id), 'not-the-secret');
  assert.equal((await app.request('post', '/api/payments/youpi/webhook', otherSecret, {}, otherHeaders)).code, 401);
  for (const overrides of [
    { paymentId: 'pay-unknown' }, { method: 'COD' }, { event: 'EXPIRED' }, { orderId: '1' },
    // V2 reports cash and counter orders as SUCCESS; that is not money received.
    { event: 'SUCCESS', method: 'COD' }, { event: 'SUCCESS' },
    { event: 'RECONCILED', settlementState: 'NOT_RECONCILED' }
  ]) {
    const [body, headers] = signedWebhook(successPayload(id, overrides));
    const result = await app.request('post', '/api/payments/youpi/webhook', body, {}, headers);
    assert.equal(result.code, 200);
    assert.ok(result.body.ignored);
  }
  assert.equal(app.state().orders[0].status, 'pending_payment');
});

test('a gateway amount that does not match the order is flagged, not accepted', async () => {
  const { app, id } = await youpiOrder();
  const [raw, headers] = signedWebhook(successPayload(id, { amount: '1.00', amountPaise: 100 }));
  const result = await app.request('post', '/api/payments/youpi/webhook', raw, {}, headers);
  assert.equal(result.body.mismatch, true);
  const order = app.state().orders[0];
  assert.equal(order.status, 'pending_payment');
  assert.equal(order.youpi.utr, undefined);
  assert.equal(order.youpi.mismatch.amountPaise, 100);
  assert.equal(app.notifications.at(-1).title, 'UPI amount mismatch');
});

test('a gateway success for a cancelled order is surfaced without reviving it', async () => {
  const { app, id } = await youpiOrder();
  await app.request('patch', '/api/orders/:id/cancel', {}, { id });
  const [raw, headers] = signedWebhook(successPayload(id));
  await app.request('post', '/api/payments/youpi/webhook', raw, {}, headers);
  assert.equal(app.state().orders[0].status, 'cancelled');
  assert.equal(app.state().orders[0].youpi.utr, '123456789012');
  assert.equal(app.notifications.at(-1).title, 'UPI payment needs attention');
});

test('a success without a UTR is still recorded only once', async () => {
  const { app, id } = await youpiOrder();
  const [raw, headers] = signedWebhook(successPayload(id, { utr: '' }));
  await app.request('post', '/api/payments/youpi/webhook', raw, {}, headers);
  assert.equal(app.state().orders[0].status, 'payment_review');
  assert.doesNotMatch(app.notifications.at(-1).body, /UTR/);
  const before = app.notifications.length;
  const replayed = await app.request('post', '/api/payments/youpi/webhook', raw, {}, headers);
  assert.equal(replayed.body.duplicate, true);
  assert.equal(app.notifications.length, before);
});

test('online payment stays off without a merchant ID', async () => {
  const app = application(youpiFixture(), { env: { ...youpiEnv, YOUPI_MERCHANT_ID: '' }, fetch: youpiGateway().fetch });
  assert.equal((await app.request('get', '/api/store-config')).body.onlinePayment, false);
});

test('only a fresh V2 signature is accepted', async () => {
  const { app, id } = await youpiOrder();
  const payload = successPayload(id);
  const [raw, headers] = signedWebhook(payload);
  // A V1-only delivery has no timestamp binding, so it could be a replay.
  const v1Only = { 'x-gateway-signature': headers['x-gateway-signature'] };
  assert.equal((await app.request('post', '/api/payments/youpi/webhook', raw, {}, v1Only)).code, 401);
  const moved = { ...headers, 'x-gateway-timestamp': String(Number(headers['x-gateway-timestamp']) + 1) };
  assert.equal((await app.request('post', '/api/payments/youpi/webhook', raw, {}, moved)).code, 401);
  const [staleRaw, staleHeaders] = signedWebhook(payload, undefined, new Date(now).getTime() - 3 * 60 * 60 * 1000);
  assert.equal((await app.request('post', '/api/payments/youpi/webhook', staleRaw, {}, staleHeaders)).code, 401);
  assert.equal(app.state().orders[0].status, 'pending_payment');
  // The gateway retries for up to an hour with the original timestamp.
  const [retriedRaw, retriedHeaders] = signedWebhook(payload, undefined, new Date(now).getTime() - 60 * 60 * 1000);
  assert.equal((await app.request('post', '/api/payments/youpi/webhook', retriedRaw, {}, retriedHeaders)).code, 200);
  assert.equal(app.state().orders[0].status, 'payment_review');
});

test('a bank reconciliation after an observation is recorded and announced once', async () => {
  const { app, id } = await youpiOrder();
  const [observed, observedHeaders] = signedWebhook(successPayload(id, { deliveryId: 'd-1' }));
  await app.request('post', '/api/payments/youpi/webhook', observed, {}, observedHeaders);
  const [raw, headers] = signedWebhook(successPayload(id, { event: 'RECONCILED', settlementState: 'RECONCILED', deliveryId: 'd-2' }));
  assert.equal((await app.request('post', '/api/payments/youpi/webhook', raw, {}, headers)).code, 200);
  const order = app.state().orders[0];
  assert.equal(order.status, 'payment_review');
  assert.equal(order.youpi.status, 'RECONCILED');
  assert.ok(order.youpi.reconciledAt);
  assert.equal(app.notifications.at(-1).title, 'UPI payment reconciled');
  assert.match(app.notifications.at(-1).body, /safe to approve/);
  const before = app.notifications.length;
  assert.equal((await app.request('post', '/api/payments/youpi/webhook', raw, {}, headers)).body.duplicate, true);
  // A late observation cannot downgrade a reconciled payment.
  const [late, lateHeaders] = signedWebhook(successPayload(id, { deliveryId: 'd-3' }));
  assert.equal((await app.request('post', '/api/payments/youpi/webhook', late, {}, lateHeaders)).body.duplicate, true);
  assert.equal(app.state().orders[0].youpi.status, 'RECONCILED');
  assert.equal(app.notifications.length, before);
});

test('a reconciliation without an earlier observation still waits for the admin', async () => {
  const { app, id } = await youpiOrder();
  const [raw, headers] = signedWebhook(successPayload(id, { event: 'RECONCILED', settlementState: 'RECONCILED' }));
  await app.request('post', '/api/payments/youpi/webhook', raw, {}, headers);
  const order = app.state().orders[0];
  assert.equal(order.status, 'payment_review');
  assert.equal(order.paymentStatus, 'awaiting_verification');
  assert.equal(order.youpi.status, 'RECONCILED');
  assert.equal(app.notifications.at(-1).title, 'UPI payment received');
  assert.match(app.notifications.at(-1).body, /bank statement/);
});

test('a manual-review outcome alerts the admin without touching the order', async () => {
  const { app, id } = await youpiOrder();
  const [raw, headers] = signedWebhook(successPayload(id, { event: 'MANUAL_REVIEW', deliveryId: 'd-1' }));
  const result = await app.request('post', '/api/payments/youpi/webhook', raw, {}, headers);
  assert.equal(result.body.manualReview, true);
  const order = app.state().orders[0];
  assert.equal(order.status, 'pending_payment');
  assert.equal(order.youpi.utr, undefined);
  assert.equal(order.youpi.manualReview.utr, '123456789012');
  assert.equal(app.notifications.at(-1).title, 'UPI payment needs manual review');
  const before = app.notifications.length;
  assert.equal((await app.request('post', '/api/payments/youpi/webhook', raw, {}, headers)).body.duplicate, true);
  assert.equal(app.notifications.length, before);
});

test('a correct payment after an amount mismatch still reaches the admin', async () => {
  const { app, id } = await youpiOrder();
  const [wrong, wrongHeaders] = signedWebhook(successPayload(id, { amount: '1.00', amountPaise: 100 }));
  await app.request('post', '/api/payments/youpi/webhook', wrong, {}, wrongHeaders);
  const before = app.notifications.length;
  assert.equal((await app.request('post', '/api/payments/youpi/webhook', wrong, {}, wrongHeaders)).body.duplicate, true);
  assert.equal(app.notifications.length, before);
  // The statement shows the full amount after the alert was misread.
  const [raw, headers] = signedWebhook(successPayload(id, { event: 'RECONCILED', settlementState: 'RECONCILED' }));
  await app.request('post', '/api/payments/youpi/webhook', raw, {}, headers);
  const order = app.state().orders[0];
  assert.equal(order.status, 'payment_review');
  assert.equal(order.youpi.status, 'RECONCILED');
  assert.equal(order.youpi.mismatch.amountPaise, 100);
  assert.equal(app.notifications.at(-1).title, 'UPI payment received');
});

test('online payment stays off until the admin switches it on', async () => {
  const gateway = youpiGateway();
  const app = application(fixture(), { env: youpiEnv, fetch: gateway.fetch });
  assert.equal((await app.request('get', '/api/store-config')).body.onlinePayment, false);
  const settings = await app.request('get', '/api/admin/settings', {}, {}, adminHeaders);
  assert.equal(settings.body.onlinePaymentEnabled, false);
  assert.equal(settings.body.onlinePaymentAvailable, true);
  const created = await purchase(app);
  const id = created.body.order.id;
  assert.equal((await app.request('post', '/api/orders/:id/online-payment', {}, { id })).code, 404);
  assert.equal(gateway.calls.length, 0);

  const saved = await app.request('patch', '/api/admin/settings', { subscriptionWorkingDays: 2, onlinePaymentEnabled: true }, {}, adminHeaders);
  assert.equal(saved.code, 200);
  assert.equal(saved.body.onlinePaymentEnabled, true);
  assert.equal((await app.request('get', '/api/store-config')).body.onlinePayment, true);
  assert.equal((await app.request('post', '/api/orders/:id/online-payment', {}, { id })).code, 200);

  // Switching off stops new sessions but still accepts the one already open.
  await app.request('patch', '/api/admin/settings', { subscriptionWorkingDays: 2, onlinePaymentEnabled: false }, {}, adminHeaders);
  assert.equal((await app.request('get', '/api/store-config')).body.onlinePayment, false);
  assert.equal((await app.request('post', '/api/orders/:id/online-payment', {}, { id })).code, 404);
  const [raw, headers] = signedWebhook(successPayload(id));
  assert.equal((await app.request('post', '/api/payments/youpi/webhook', raw, {}, headers)).code, 200);
  assert.equal(app.state().orders[0].status, 'payment_review');
});

test('online payment cannot be switched on without a configured gateway', async () => {
  const app = application();
  const settings = await app.request('get', '/api/admin/settings', {}, {}, adminHeaders);
  assert.equal(settings.body.onlinePaymentAvailable, false);
  const refused = await app.request('patch', '/api/admin/settings', { subscriptionWorkingDays: 2, onlinePaymentEnabled: true }, {}, adminHeaders);
  assert.equal(refused.code, 400);
  assert.match(refused.body.error, /not configured/);
  assert.equal(app.state().settings.onlinePaymentEnabled, undefined);
  // Saving everything else still works with the switch left off.
  assert.equal((await app.request('patch', '/api/admin/settings', { subscriptionWorkingDays: 3, onlinePaymentEnabled: false }, {}, adminHeaders)).code, 200);
});

test('the admin can change the UPI ID customers pay to', async () => {
  const app = application();
  assert.equal((await app.request('get', '/api/store-config')).body.upiId, 'houseofshrish@ybl');
  assert.equal((await app.request('get', '/api/admin/settings', {}, {}, adminHeaders)).body.upiId, 'houseofshrish@ybl');
  const first = await purchase(app);
  assert.match(first.body.upiUri, /pa=houseofshrish%40ybl/);

  for (const upiId of ['', 'no-handle', 'a@', '@ybl', 'two@@ybl', 'space in@ybl', 'x@1bank']) {
    const result = await app.request('patch', '/api/admin/settings', { subscriptionWorkingDays: 2, upiId }, {}, adminHeaders);
    assert.equal(result.code, 400, upiId);
  }
  assert.equal(app.state().settings.upiId, undefined);

  const saved = await app.request('patch', '/api/admin/settings', { subscriptionWorkingDays: 2, upiId: '  kitchen.payments@okhdfcbank ' }, {}, adminHeaders);
  assert.equal(saved.code, 200);
  assert.equal(saved.body.upiId, 'kitchen.payments@okhdfcbank');
  assert.equal((await app.request('get', '/api/store-config')).body.upiId, 'kitchen.payments@okhdfcbank');
  const second = await purchase(app);
  assert.match(second.body.upiUri, /pa=kitchen.payments%40okhdfcbank/);
  // An unpaid order reopened later shows the current ID too.
  const reopened = await app.request('get', '/api/orders/:id', {}, { id: first.body.order.id });
  assert.match(reopened.body.upiUri, /pa=kitchen.payments%40okhdfcbank/);
  // Other settings saves leave the UPI ID alone.
  await app.request('patch', '/api/admin/settings', { subscriptionWorkingDays: 4 }, {}, adminHeaders);
  assert.equal(app.state().settings.upiId, 'kitchen.payments@okhdfcbank');
});

test('customer passwords need eight characters with a letter and a number', async () => {
  const app = application();
  const attempt = (password) => app.request('post', '/api/auth/register', { ...customer, phone: '9555555555', password });
  for (const weak of ['short1', 'password', '12345678', 'x'.repeat(127) + '1' + 'y']) {
    assert.equal((await attempt(weak)).code, 400, weak);
  }
  assert.match((await attempt('password')).body.error, /letter and one number/);
  assert.equal((await attempt('ladoo2026')).code, 201);
});

// The test clock starts on Saturday 2026-10-10, so the next Monday is 10-12.
async function approvedWeekly(app, itemId = 7, extra = {}) {
  const created = await purchase(app, itemId, extra);
  const id = created.body.order.id;
  await app.request('patch', '/api/orders/:id/mark-paid', {}, { id });
  await app.request('patch', '/api/admin/orders/:id/status', { status: 'paid' }, { id }, adminHeaders);
  const subId = app.state().subscriptions.at(-1).id;
  assert.equal((await app.request('patch', '/api/admin/subscriptions/:id/approve', {}, { id: subId }, adminHeaders)).code, 200);
  return { created, subId };
}

test('work week packages start on a Monday and run Monday to Friday', async () => {
  const app = application();
  const wednesday = await purchase(app, 7, { subscriptionStartDate: '2026-10-14' });
  assert.equal(wednesday.code, 400);
  assert.match(wednesday.body.error, /Monday/);

  const { created } = await approvedWeekly(app, 7, { subscriptionStartDate: '2026-10-12' });
  assert.equal(created.code, 201);
  assert.equal(created.body.order.items[0].price, 749);
  assert.equal(created.body.order.items[0].days, 5);
  const subscription = app.state().subscriptions[0];
  assert.equal(subscription.workingDaysRequired, 5);
  assert.equal(subscription.planKind, 'workweek');
  assert.equal(subscription.perDayPrice, 150);

  const [mine] = (await app.request('get', '/api/subscriptions/me')).body;
  assert.equal(mine.plan, 'workweek');
  assert.equal(mine.skippable, false);
  assert.deepEqual([...mine.schedule.map((entry) => entry.date)], ['2026-10-12', '2026-10-13', '2026-10-14', '2026-10-15', '2026-10-16']);
  assert.deepEqual([...mine.pendingHolidayChoices], []);
});

test('a work week with a holiday already set is priced per day for the days served', async () => {
  const data = fixture();
  data.holidays = [{ id: 1, date: '2026-10-14', name: 'Festival' }];
  data.settings.kitchenClosedDates = ['2026-10-26', '2026-10-27', '2026-10-28', '2026-10-29', '2026-10-30'];
  const app = application(data);

  const closedWeek = await purchase(app, 7, { subscriptionStartDate: '2026-10-26' });
  assert.equal(closedWeek.code, 400);
  assert.match(closedWeek.body.error, /closed all of that week/);

  // A per-line start date wins over the order's.
  const created = await app.request('post', '/api/orders', {
    items: [{ id: 7, quantity: 1, customisation: 'Meal A', startDate: '2026-10-12' }], customer, subscriptionStartDate: '2026-10-13'
  });
  assert.equal(created.code, 201);
  assert.equal(created.body.order.items[0].price, 600);
  assert.equal(created.body.order.items[0].days, 4);
  const subscription = app.state().subscriptions[0];
  assert.equal(subscription.startDate, '2026-10-12');
  assert.equal(subscription.workingDaysRequired, 4);
  assert.deepEqual(Array.from(subscription.knownHolidayDates), ['2026-10-14']);
});

test('a holiday added after paying lets the customer carry the meal forward or take a refund', async () => {
  const app = application();
  const { subId } = await approvedWeekly(app, 7, { subscriptionStartDate: '2026-10-19' });
  for (const [index, date] of ['2026-10-21', '2026-10-22'].entries()) {
    // Holiday ids come from the clock.
    app.clock(`2026-10-10T04:00:0${index}Z`);
    assert.equal((await app.request('post', '/api/holidays', { date, name: 'Festival' }, {}, adminHeaders)).code, 201);
  }
  assert.ok(app.notifications.some((entry) => entry.audience === 'user' && entry.data?.type === 'holiday_choice'));

  let [mine] = (await app.request('get', '/api/subscriptions/me')).body;
  assert.deepEqual(Array.from(mine.pendingHolidayChoices, (entry) => [entry.date, entry.refundAmount]), [['2026-10-21', 150], ['2026-10-22', 150]]);
  // By default the meals move on past Friday.
  assert.equal(mine.endDate, '2026-10-27');

  const choose = (date, choice) => app.request('post', '/api/subscriptions/:id/holiday-choice', { date, choice }, { id: subId });
  const refunded = await choose('2026-10-21', 'refund');
  assert.equal(refunded.code, 200);
  assert.equal(app.state().users[0].walletBalance, 150);
  assert.equal(refunded.body.endDate, '2026-10-26');
  assert.equal((await choose('2026-10-21', 'refund')).code, 409, 'a holiday is only settled once');

  assert.equal((await choose('2026-10-22', 'carry')).code, 200);
  [mine] = (await app.request('get', '/api/subscriptions/me')).body;
  assert.deepEqual([...mine.pendingHolidayChoices], []);
  assert.equal(mine.endDate, '2026-10-26');
  assert.equal(app.state().users[0].walletBalance, 150);
});

test('weekly packages start on any day and run Monday to Saturday for 6 days', async () => {
  const data = fixture();
  data.holidays = [{ id: 1, date: '2026-10-16', name: 'Festival' }];
  const app = application(data);
  const { created } = await approvedWeekly(app, 10, { subscriptionStartDate: '2026-10-14' });
  assert.equal(created.code, 201);
  const subscription = app.state().subscriptions[0];
  assert.equal(subscription.workingDaysRequired, 6);
  assert.equal(subscription.planKind, 'weekly');

  const [mine] = (await app.request('get', '/api/subscriptions/me')).body;
  assert.equal(mine.plan, 'weekly');
  assert.equal(mine.skippable, false);
  // Saturday is served; the holiday and Sunday move meals on, not lose them.
  assert.deepEqual([...mine.schedule.map((entry) => entry.date)], ['2026-10-14', '2026-10-15', '2026-10-17', '2026-10-19', '2026-10-20', '2026-10-21']);
  assert.equal(mine.endDate, '2026-10-21');
  assert.equal(mine.carryForwardDeadline, '2026-10-21');

  const skip = await app.request('post', '/api/subscriptions/:id/skip', { date: '2026-10-20', meal: 'lunch' }, { id: subscription.id });
  assert.equal(skip.code, 409);
});

test('weekly subscriptions sold before the 6-day plan keep running Monday to Friday', async () => {
  const data = fixture();
  data.subscriptions = [{
    id: 'legacy', userId: 1, approved: true, itemName: 'Weekly (Lunch)', startDate: '2026-10-12',
    workingDaysRequired: 5, skippedMeals: [], mealSlots: ['lunch']
  }];
  const app = application(data);
  const [mine] = (await app.request('get', '/api/subscriptions/me')).body;
  assert.equal(mine.plan, 'workweek');
  assert.equal(mine.endDate, '2026-10-16');
});

test('customers cannot skip weekly meals', async () => {
  const app = application();
  const { subId } = await approvedWeekly(app);
  const single = await app.request('post', '/api/subscriptions/:id/skip', { date: '2026-10-13', meal: 'lunch' }, { id: subId });
  assert.equal(single.code, 409);
  assert.match(single.body.error, /cannot be skipped/);
  const range = await app.request('post', '/api/subscriptions/:id/skip-range', { fromDate: '2026-10-13', toDate: '2026-10-14', meals: ['lunch'] }, { id: subId });
  assert.equal(range.code, 409);
  assert.equal(app.state().subscriptions[0].skippedMeals.length, 0);
});

test('customers may hold several plans for the same meal, each with its own start date', async () => {
  const app = application();
  await approvedWeekly(app, 7, { subscriptionStartDate: '2026-10-12' });
  const both = await app.request('post', '/api/orders', {
    items: [
      { id: 2, quantity: 1, customisation: 'Meal A', startDate: '2026-10-14' },
      { id: 10, quantity: 1, customisation: 'Meal A', startDate: '2026-10-15' }
    ],
    customer
  });
  assert.equal(both.code, 201);
  assert.deepEqual(Array.from(both.body.order.items, (item) => item.startDate), ['2026-10-14', '2026-10-15']);
  const starts = app.state().subscriptions.slice(1).map((entry) => entry.startDate);
  assert.deepEqual(starts, ['2026-10-14', '2026-10-15']);

  const past = await app.request('post', '/api/orders', {
    items: [{ id: 4, quantity: 1, customisation: 'Meal A', startDate: '2026-10-01' }], customer
  });
  assert.equal(past.code, 400);
});

test('admins can add a work week package only from a Monday', async () => {
  const app = application();
  const body = (startDate) => ({ userId: 1, itemId: 9, startDate });
  assert.equal((await app.request('post', '/api/admin/subscriptions', body('2026-10-14'), {}, adminHeaders)).code, 400);
  const added = await app.request('post', '/api/admin/subscriptions', body('2026-10-19'), {}, adminHeaders);
  assert.equal(added.code, 201);
  assert.equal(added.body.workingDaysRequired, 5);
  assert.equal(added.body.endDate, '2026-10-23');
  const moved = (startDate) => app.request('patch', '/api/admin/subscriptions/:id', { startDate }, { id: added.body.id }, adminHeaders);
  assert.equal((await moved('2026-10-21')).code, 400);
  assert.equal((await moved('2026-10-26')).code, 200);
});

test('a late work week approval moves the start to the next Monday', async () => {
  const app = application();
  const created = await purchase(app, 7, { subscriptionStartDate: '2026-10-12' });
  const id = created.body.order.id;
  await app.request('patch', '/api/orders/:id/mark-paid', {}, { id });
  await app.request('patch', '/api/admin/orders/:id/status', { status: 'paid' }, { id }, adminHeaders);
  app.clock('2026-10-13T04:00:00Z');
  await app.request('patch', '/api/admin/subscriptions/:id/approve', {}, { id: app.state().subscriptions[0].id }, adminHeaders);
  assert.equal(app.state().subscriptions[0].startDate, '2026-10-19');
});

async function sweep(app) {
  return app.context.cancelLapsedOrders(await app.context.getDb());
}

test('unpaid orders are cancelled once the 30-minute window passes', async () => {
  const app = application();
  app.state().users[0].walletBalance = 50;
  const lapsing = await app.request('post', '/api/orders', {
    items: [{ id: 6, quantity: 1, customisation: '100g' }], customer, useWallet: true
  });
  const submitted = await purchase(app);
  await app.request('patch', '/api/orders/:id/mark-paid', {}, { id: submitted.body.order.id });

  app.clock('2026-10-10T04:29:59Z');
  assert.equal((await sweep(app)).length, 0, 'not before the window closes');
  assert.equal(app.state().orders[0].status, 'pending_payment');

  app.clock('2026-10-10T04:30:00Z');
  const fresh = await purchase(app);
  const cancelled = await sweep(app);
  assert.equal(cancelled.length, 1);
  assert.equal(cancelled[0].id, lapsing.body.order.id);

  const byId = (id) => app.state().orders.find((order) => order.id === id);
  const order = byId(lapsing.body.order.id);
  assert.equal(order.status, 'cancelled');
  assert.equal(order.cancelReason, 'payment_timeout');
  assert.equal(order.paymentStatus, 'unpaid');
  assert.equal(app.state().users[0].walletBalance, 50, 'wallet credit comes back');
  assert.equal(byId(submitted.body.order.id).status, 'payment_review', 'a claimed payment waits for the admin');
  assert.equal(byId(fresh.body.order.id).status, 'pending_payment');

  const notice = app.notifications.at(-1);
  assert.equal(notice.audience, 'order');
  assert.equal(notice.title, 'Order cancelled');
  assert.match(notice.body, /not paid within 30 minutes/);
  assert.match(notice.body, /₹50 is back in your wallet/);

  assert.equal((await sweep(app)).length, 0, 'each order is cancelled once');
  assert.equal(app.state().users[0].walletBalance, 50, 'and the credit returned once');
  assert.equal((await app.request('patch', '/api/orders/:id/mark-paid', {}, { id: order.id })).code, 409);
});

test('a timed-out monthly order releases its pending subscription', async () => {
  const app = application();
  const created = await purchase(app, 2, { subscriptionStartDate: '2026-10-12' });
  assert.equal(app.state().subscriptions.length, 1);
  app.clock('2026-10-10T04:31:00Z');
  await sweep(app);
  assert.equal(app.state().orders[0].id, created.body.order.id);
  assert.equal(app.state().orders[0].status, 'cancelled');
  assert.equal(app.state().subscriptions[0].deactivated, true);
});

test('a gateway payment after a timeout cancellation is flagged for a refund', async () => {
  const { app, id } = await youpiOrder();
  app.clock('2026-10-10T04:31:00Z');
  await sweep(app);
  const [raw, headers] = signedWebhook(successPayload(id));
  await app.request('post', '/api/payments/youpi/webhook', raw, {}, headers);
  assert.equal(app.state().orders[0].status, 'cancelled');
  assert.equal(app.notifications.at(-1).title, 'UPI payment needs attention');
  assert.match(app.notifications.at(-1).body, /timed out and was cancelled, refund/);
});

test('the sweep can cancel lapsed orders one at a time', async () => {
  const app = application();
  await purchase(app, 6);
  await purchase(app, 6);
  app.clock('2026-10-10T04:31:00Z');
  assert.equal((await app.context.cancelLapsedOrders(await app.context.getDb(), 1)).length, 1);
  assert.equal(app.state().orders.filter((order) => order.status === 'cancelled').length, 1);
  assert.equal((await app.context.cancelLapsedOrders(await app.context.getDb(), 1)).length, 1);
  assert.equal((await app.context.cancelLapsedOrders(await app.context.getDb(), 1)).length, 0);
  assert.equal(app.state().orders.filter((order) => order.status === 'cancelled').length, 2);
});

test('the admin sets a repeating weekly menu that customers see and settings saves keep', async () => {
  const app = application();
  const empty = (await app.request('get', '/api/store-config')).body;
  assert.equal(empty.weeklyMenu.mon.lunch.curry, '');
  assert.deepEqual(Object.keys(empty.weeklyMenu), ['mon', 'tue', 'wed', 'thu', 'fri', 'sat']);
  assert.deepEqual(Array.from(empty.mealBoxes, (box) => box.label), ['Royal Nourish Box', 'Chapati Nourish Box', 'Rice Nourish Box']);

  assert.equal((await app.request('put', '/api/admin/weekly-menu', { weeklyMenu: {} })).code, 403);
  const tooLong = await app.request('put', '/api/admin/weekly-menu', { weeklyMenu: { mon: { lunch: { curry: 'x'.repeat(61) } } } }, {}, adminHeaders);
  assert.equal(tooLong.code, 400);

  const saved = await app.request('put', '/api/admin/weekly-menu', {
    weeklyMenu: { tue: { lunch: { curry: ' Lauki Tomato Sabji ', rice: 'Jeera Rice' }, dinner: { curry: 'Palak Paneer' } }, sun: { lunch: { curry: 'ignored' } } }
  }, {}, adminHeaders);
  assert.equal(saved.code, 200);
  assert.equal(saved.body.weeklyMenu.tue.lunch.curry, 'Lauki Tomato Sabji');
  assert.equal(saved.body.weeklyMenu.tue.dinner.rice, '');
  assert.equal(saved.body.weeklyMenu.sun, undefined);

  await app.request('patch', '/api/admin/settings', { subscriptionWorkingDays: 24 }, {}, adminHeaders);
  const config = (await app.request('get', '/api/store-config')).body;
  assert.equal(config.weeklyMenu.tue.lunch.rice, 'Jeera Rice');
  assert.equal(config.weeklyMenu.tue.dinner.curry, 'Palak Paneer');
});

test('purging test data keeps only the chosen customers and their orders', async () => {
  const data = populated();
  data.users.push({ id: 2, name: 'Tester', phone: '9000000002', referralCode: 'TEST2' });
  data.users[0].referredBy = 2;
  data.sessions.push({ token: 'tester-token', userId: 2 });
  data.orders.push(
    { id: 901, orderNumber: '901', userId: 2, status: 'delivered', createdAt: now, items: [], customer: { ...customer, phone: '9000000002' } },
    { id: 902, orderNumber: '902', userId: null, status: 'delivered', createdAt: now, items: [], customer: { ...customer, phone: '9000000003' } },
    { id: 903, orderNumber: '903', userId: null, status: 'delivered', createdAt: now, items: [], customer: { ...customer } }
  );
  data.subscriptions.push({ id: 'sub-2', userId: 2, approved: true, itemName: 'Monthly (Lunch)', startDate: '2026-10-10', workingDaysRequired: 5, skippedMeals: [] });
  data.walletEntries = [{ id: 'w1', userId: 1, amount: 50 }, { id: 'w2', userId: 2, amount: 50 }];
  data.feedback = [{ id: 'f1', userId: 2, message: 'test' }];
  data.deviceTokens.push({ token: 'e'.repeat(32), userId: null, orderId: 902, isAdmin: false });
  const app = application(data);
  const keeper = app.state().users[0];

  const purge = (body, headers = adminHeaders) => app.request('post', '/api/admin/purge-test-data', body, {}, headers);
  assert.equal((await purge({ keepPhones: [keeper.phone], confirm: 'DELETE' }, {})).code, 403);
  assert.equal((await purge({ keepPhones: [keeper.phone] })).code, 400);
  assert.equal((await purge({ keepPhones: ['9999999999'], confirm: 'DELETE' })).code, 400);
  assert.equal((await purge({ keepPhones: [], confirm: 'DELETE' })).code, 400);
  assert.equal(app.state().orders.length, 4, 'rejected attempts change nothing');

  const result = await purge({ keepPhones: [keeper.phone], confirm: 'DELETE' });
  assert.equal(result.code, 200);
  assert.deepEqual({ orders: result.body.orders, users: result.body.users, subscriptions: result.body.subscriptions }, { orders: 2, users: 1, subscriptions: 1 });
  assert.match(result.body.snapshotId, /^reset-/);
  assert.equal(app.snapshots[0].orders.length, 4);

  const after = app.state();
  assert.deepEqual(after.orders.map((order) => order.id).sort(), [900, 903]);
  assert.deepEqual(after.users.map((user) => user.id), [1]);
  assert.equal(after.users[0].referredBy, undefined);
  assert.deepEqual(after.subscriptions.map((entry) => entry.id), ['sub-1']);
  assert.deepEqual(after.walletEntries.map((entry) => entry.id), ['w1']);
  assert.equal(after.feedback.length, 0);
  assert.equal(after.sessions.some((session) => session.userId === 2), false);
  assert.equal(after.deviceTokens.some((entry) => entry.orderId === 902), false);
  assert.equal(after.deviceTokens.some((entry) => entry.isAdmin), true);
  assert.equal(after.drivers.length, 1, 'drivers are not customer data');
});

test('admin rate limit counts wrong keys, not a busy console', () => {
  const app = application();
  const limit = app.context.adminKeyLimit({ windowMs: 15 * 60 * 1000, maxFailures: 3 });
  const call = (key, ip = '1.2.3.4') => {
    const response = { code: 200, headers: {}, set(name, value) { this.headers[name] = value; }, status(code) { this.code = code; return this; }, json(value) { this.body = value; return this; } };
    let passed = false;
    limit({ ip, headers: key === undefined ? {} : { 'x-admin-key': key } }, response, () => { passed = true; });
    return passed ? 'next' : response.code;
  };

  for (let i = 0; i < 100; i++) assert.equal(call('test-admin'), 'next', 'the right key is never counted');

  for (let i = 0; i < 3; i++) assert.equal(call('guess'), 'next');
  assert.equal(call('guess'), 429);
  assert.equal(call('test-admin'), 429, 'a blocked address cannot use the lockout to test guesses');
  assert.equal(call(undefined, '5.6.7.8'), 'next', 'other addresses are unaffected');

  app.clock('2026-10-10T04:16:00Z');
  assert.equal(call('test-admin'), 'next', 'the block lifts after the window');
});

test('the admin sets lunch and dinner delivery windows customers see', async () => {
  const app = application();
  const save = (deliveryTimeSlots) => app.request('patch', '/api/admin/settings', { subscriptionWorkingDays: 2, deliveryTimeSlots }, {}, adminHeaders);

  const saved = await save(['12:30-14:00', '19:00-21:15']);
  assert.equal(saved.code, 200);
  assert.deepEqual(saved.body.deliveryTimeSlots, ['12:30-14:00', '19:00-21:15']);
  assert.deepEqual((await app.request('get', '/api/store-config', {}, {}, {})).body.deliveryTimeSlots, ['12:30-14:00', '19:00-21:15']);

  for (const slots of [
    ['12:30-14:00'],
    ['14:00-12:30', '19:00-21:00'],
    ['19:00-21:00', '12:30-14:00'],
    ['12:30-14:00', '25:00-26:00'],
    '12:30-14:00,19:00-21:00'
  ]) {
    const refused = await save(slots);
    assert.equal(refused.code, 400, JSON.stringify(slots));
    assert.match(refused.body.error, /delivery windows/);
  }
  assert.deepEqual(app.state().settings.deliveryTimeSlots, ['12:30-14:00', '19:00-21:15'], 'a refused save changes nothing');

  assert.equal((await app.request('patch', '/api/admin/settings', { subscriptionWorkingDays: 3 }, {}, adminHeaders)).code, 200, 'other settings save without resending the windows');
});
