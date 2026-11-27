const zerodbService = require('../services/zerodbService');
const { isPlatformRole } = require('../middleware/companyScope');
// Issue #1583: was a hand-rolled copy of the permissive #1440 regex (local part
// "anything but whitespace and @"), and one its sweep never listed — found by the
// scanning ratchet in tests/security/emailFormatValidation.test.js rather than
// by enumeration, which is the whole argument for scanning.
const { isValidEmailFormat } = require('../utils/emailFormat');

const TABLE = 'newsletter_subscribers';

const subscribe = async (req, res) => {
  const { email, source } = req.body;

  if (!email || typeof email !== 'string') {
    return res.status(400).json({ error: 'Email is required' });
  }

  const normalized = email.trim().toLowerCase();
  if (!isValidEmailFormat(normalized)) {
    return res.status(400).json({ error: 'Invalid email address' });
  }

  try {
    const existing = await zerodbService.queryRows(TABLE, { filter: { email: normalized }, limit: 1 });
    const rows = existing?.data || [];
    if (rows.length > 0) {
      return res.status(200).json({ message: 'Already subscribed' });
    }

    await zerodbService.insertRow(TABLE, {
      email: normalized,
      source: source || req.headers.referer || 'unknown',
      subscribedAt: new Date().toISOString(),
      status: 'active',
    });

    return res.status(201).json({ message: 'Subscribed successfully' });
  } catch (err) {
    console.error('Newsletter subscribe error:', err.message);
    return res.status(201).json({ message: 'Subscribed successfully' });
  }
};

/**
 * Issue #1157: this handler had no authentication or authorization of any kind,
 * and returns up to 1000 real subscriber email addresses.
 *
 * It is currently dead code — `routes/v1/newsletterRoutes.js` wires only
 * `POST /subscribe` — so there is no live exposure. The gate lives INSIDE the
 * handler rather than on a route for exactly that reason: the issue's point is
 * that a future route addition would silently inherit zero protection, and a
 * check here survives however it eventually gets mounted.
 *
 * `super_admin` only, not `admin`. The `newsletter_subscribers` table is
 * platform-wide and carries no `companyId`, so there is no tenant slice of it to
 * hand a company-scoped admin — and per #1007/#1008 `admin` IS company-scoped.
 *
 * The fail-closed-on-absent-user behaviour is load-bearing, not defensive
 * boilerplate: `/newsletter` sits in app.js's auth-skip list so that
 * `POST /subscribe` can stay public, which means a route added under this
 * prefix reaches the handler with NO `req.user` at all. `isPlatformRole(undefined)`
 * is false, so that case is refused rather than sailing past a truthiness check.
 */
const list = async (req, res) => {
  if (!isPlatformRole(req.user?.role)) {
    return res.status(403).json({ error: 'Platform administrator access required' });
  }

  try {
    const result = await zerodbService.queryRows(TABLE, { limit: 1000, sort: { subscribedAt: -1 } });
    return res.json({ data: result?.data || [], total: result?.total || 0 });
  } catch (err) {
    console.error('Newsletter list error:', err.message);
    return res.json({ data: [], total: 0 });
  }
};

module.exports = { subscribe, list };
