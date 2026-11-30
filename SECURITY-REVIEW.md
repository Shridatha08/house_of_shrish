# Security review: House of Shrish website and API

Date: 30 Nov 2026
Scope: `server/` (API on Render), `client/` (website on Vercel), `render.yaml`, `vercel.json`, and the full git history of this repository (which is public on GitHub).
Result: no critical issues. All findings are fixed, mitigated or explicitly accepted as of 30 Nov 2026 (see Status).

Secret values are deliberately left out of this document.

## Findings

| # | Severity | File | Lines | Issue | Status |
|---|----------|------|-------|-------|--------|
| 1 | 🟠 HIGH | `server/index.js` | holidays routes (history: `4c52d93`–`d1fa916`) | Guessable admin-key fallback in public history; holidays routes allowed unlimited key guesses | Fixed: `ADMIN_KEY` rotated (old key verified rejected live); holidays routes rate-limited; constant-time key comparison (`2810642`) |
| 2 | 🟡 MEDIUM | `server/index.js` | `settleReferral`, cancel/refund routes | Referral rewards never reversed on cancel/refund | Fixed: rewards reversed on cancel or refund, never below zero (`99cb8d3`) |
| 3 | ⚪ LOW | `server/data.json` (deleted, in history at `4c52d93`) | — | Customer bcrypt hash and order details in public history | Accepted: history not rewritten; owner to change the affected password |
| 4 | ⚪ LOW | `server/index.js` | order creation | Delivery charge and radius use customer-sent coordinates | Mitigated: admin order list shows each pin's distance and charge for checking at payment verification (`6c67990`, admin app `dc78cac`) |
| 5 | ⚪ LOW | `vercel.json` | — | No security headers on the website | Fixed: CSP, X-Frame-Options, nosniff, Referrer-Policy, Permissions-Policy (`e62e3cc`), verified live |
| 6 | ⚪ LOW | `server/`, `client/` package-lock.json | — | Vulnerable dependencies | Fixed: `npm audit fix` (`7e52588`) and firebase-admin 14 (`969ecbb`); 0 production advisories (2 moderate remain in dev-only nodemon) |

### 1. Admin key in public history, and the holidays routes can be used to test keys

Commits `4c52d93` (2026-08-31) to `d1fa916` used a hardcoded, guessable fallback for `ADMIN_KEY`. It was removed in `0a08d67`, and the current code refuses to start without `ADMIN_KEY` (`server/index.js:69-70`). However:

- The admin key is the only credential protecting the admin routes. With it, an attacker can list all customers and orders, credit wallets, mark orders paid, issue password-reset keys (and so take over accounts) and reset the database.
- The admin rate limiter only covers `/api/admin/*` (`index.js:327`). `POST /api/holidays` and `DELETE /api/holidays/:id` check the same key outside that path, with no rate limit, and respond differently to a correct key (400/404) than to a wrong one (403).

Fix:

1. Rotate `ADMIN_KEY` in Render to a random value (`openssl rand -hex 32`) and update the admin app.
2. Use a single `requireAdmin` middleware (constant-time comparison) together with the admin rate limiter on every admin-keyed route, including `/api/holidays`.
3. Optionally scrub history with `git filter-repo`. Rotation is the real fix.

### 2. Referral rewards can be farmed

`settleReferral` pays ₹50 to the referrer and ₹50 to the friend when the friend's first order is marked paid. Cancelling (`index.js:3266-3282`) or requesting a refund (`3284-3298`) does not reverse it, and sign-up has no phone verification.

Fix: settle only when the order is `delivered`, reverse the reward if the order is later cancelled or refunded, and consider OTP verification before referral credit.

### 3. Customer data in public history

`server/data.json` (added in `4c52d93`, deleted in `92ef87f`) contains one user's bcrypt hash (cost 10), phone and address, an expired session token, and 7 orders with names, phones and addresses.

Fix: change that password wherever it's used, then scrub the file from history with `git filter-repo --path server/data.json --invert-paths` and force-push.

### 4. Delivery charge uses customer-sent coordinates

`distanceKm` is calculated from `customer.lat`/`customer.lng` in the request body, so the ₹99 ladoo delivery charge and the 5 km meal radius can be bypassed.

Fix: use the pin saved on the profile for logged-in users, and flag orders where the pin and pincode don't match.

### 5. No security headers on the website

`vercel.json` has no `headers` block. Add `Content-Security-Policy` (including `frame-ancestors 'none'`), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin` and `Strict-Transport-Security`. A CSP also limits the damage of any future XSS bug, since the login token is in `localStorage`.

### 6. Dependencies

Run `npm audit fix` in `server/` and `client/`, which upgrades within the current version ranges. Upgrading `firebase-admin` to 14.x clears the moderate transitive issues, but it's a major-version upgrade.

## Deployment checks (Render and Atlas)

- Done: `NODE_ENV=production` set, and `trust proxy` is now 3 hops on Render (`c0684c8`). Verified live that rate limits apply per client IP and ignore forged `X-Forwarded-For`.
- `MONGODB_URI` should be a `mongodb+srv://` connection string (TLS), and the database user should only have `readWrite` on the app's database.

## Checked and clean

- **Secrets:** no secrets in the current code, config, scripts or tests. No `.env` files exist, and `.env*` is gitignored. The client only uses `VITE_API_BASE_URL`, and the built JS contains no server secrets. No other secrets anywhere in history.
- **Authentication:**
  - Passwords use bcrypt (cost 10).
  - Session tokens are random 192-bit values that expire after 30 days and are revoked on logout and password reset.
  - Login doesn't reveal whether a phone number has an account.
  - Reset keys are hashed, valid for 30 minutes, single-use and compared in constant time.
- **Authorization:**
  - Every order route checks that the caller owns the order or holds that order's access token.
  - Wallet, subscription, feedback and profile are tied to the logged-in user.
  - Admin and driver routes are protected, and role, balance and status can't be set from request bodies.
- **Pricing:** prices, GST, totals, wallet use, referrals and holiday refunds are all calculated on the server. There's no wallet double-spend race.
- **Injection and XSS:** no request data goes into MongoDB filters, and there's no `dangerouslySetInnerHTML`, `innerHTML` or `eval`. Checkout URLs and UPI links are validated or encoded, and there's no SSRF.
- **Payment webhook:** the HMAC signature is checked in constant time, and stale, replayed or mismatched deliveries are rejected. A webhook can only move an order to `payment_review`.
- **CORS:** open to all origins, but authentication uses bearer tokens with no cookies, so cross-site requests aren't authenticated.
- **Errors and debug:** a generic error handler, no tokens or personal data in logs, and no seed or debug endpoints. Reset and purge need the admin key plus a typed confirmation, and save a snapshot first.
- **Exposed files:** no source maps, only `client/dist` is served, and `public/` holds only images.
- **Dependencies:** no unused dependencies.
