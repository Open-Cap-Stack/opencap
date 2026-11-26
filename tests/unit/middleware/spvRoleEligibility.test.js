/**
 * Regression tests for #788 — requireSPVRoleEligibility contradicted the route.
 *
 * `requireSPVRoleEligibility` allowed 'investor', but the only route using it
 * (POST /api/v1/spv) runs hasRole([...]) first with a list that excludes it.
 * The investor branch was therefore dead code — unreachable on the one route
 * that calls this middleware.
 *
 * Resolved by removing 'investor' from the middleware rather than adding it to
 * the route: SPV creation is a deal-lead action, per the founder-led SPV work
 * (#789/#790). Investors still reach the SPV read routes, which list them in
 * their own hasRole() gates.
 *
 * The issue asked for a test asserting the two checks agree. That is the point
 * of this file — it reads the real route file so the assertion cannot drift
 * from reality.
 */

const fs = require('fs');
const path = require('path');

const {
  requireSPVRoleEligibility,
  SPV_CREATE_ELIGIBLE_ROLES,
} = require('../../../middleware/kycVerification');

const ROUTES_PATH = path.join(__dirname, '../../../routes/v1/spvRoutes.js');

/**
 * Pull the hasRole([...]) list off the POST / route in the real route file.
 * Reading the source rather than hard-coding the list is deliberate: if
 * someone edits the route, this test notices.
 */
function rolesOnCreateRoute() {
  const src = fs.readFileSync(ROUTES_PATH, 'utf8');
  const line = src
    .split('\n')
    .find((l) => /router\.post\(\s*'\/'/.test(l) && l.includes('hasRole'));
  if (!line) throw new Error('Could not find the POST / route in spvRoutes.js');

  const match = line.match(/hasRole\(\[([^\]]*)\]/);
  if (!match) throw new Error('Could not parse hasRole([...]) on the POST / route');

  return match[1]
    .split(',')
    .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
    .filter(Boolean);
}

const makeRes = () => ({
  status: jest.fn().mockReturnThis(),
  json: jest.fn().mockReturnThis(),
});

describe('#788 — SPV create role checks must agree', () => {
  it('the middleware allow-list matches the route hasRole list exactly', () => {
    // The contradiction this issue was filed for: a role allowed by one check
    // and refused by the other on the same route.
    expect([...SPV_CREATE_ELIGIBLE_ROLES].sort()).toEqual([...rolesOnCreateRoute()].sort());
  });

  it('does not allow investor, which the route refuses first', () => {
    expect(SPV_CREATE_ELIGIBLE_ROLES).not.toContain('investor');
    expect(rolesOnCreateRoute()).not.toContain('investor');
  });

  it.each(['super_admin', 'admin', 'founder', 'manager', 'service_provider'])(
    'allows %s through',
    (role) => {
      const next = jest.fn();
      const res = makeRes();

      requireSPVRoleEligibility({ user: { userId: 'u1', role } }, res, next);

      expect(next).toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalled();
    }
  );

  it.each(['investor', 'employee', 'client', 'accountant', 'stakeholder'])(
    'refuses %s with 403',
    (role) => {
      const next = jest.fn();
      const res = makeRes();

      requireSPVRoleEligibility({ user: { userId: 'u1', role } }, res, next);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(next).not.toHaveBeenCalled();
    }
  );

  it('401s an unauthenticated caller rather than 403', () => {
    const next = jest.fn();
    const res = makeRes();

    requireSPVRoleEligibility({}, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });

  it('refuses a user with no role at all', () => {
    const next = jest.fn();
    const res = makeRes();

    requireSPVRoleEligibility({ user: { userId: 'u1' } }, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });
});
