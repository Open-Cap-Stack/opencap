'use strict';

const { requireCompanyScope, assertCompanyOwnership, assertUserOwnership } = require('../../../middleware/companyScope');

// Helper to build a minimal Express-like mock
function mockRes() {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
}

describe('requireCompanyScope middleware', () => {
  it('returns 403 when req.user is undefined', () => {
    const req = {};
    const res = mockRes();
    const next = jest.fn();

    requireCompanyScope(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({ message: 'No company scope — access denied' });
    expect(next).not.toHaveBeenCalled();
  });

  it('returns 403 when req.user exists but companyId is missing', () => {
    const req = { user: { userId: 'u-1', role: 'employee' } };
    const res = mockRes();
    const next = jest.fn();

    requireCompanyScope(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({ message: 'No company scope — access denied' });
    expect(next).not.toHaveBeenCalled();
  });

  it('calls next and sets req.companyId when companyId is present', () => {
    const req = { user: { userId: 'u-1', companyId: 'company-abc' } };
    const res = mockRes();
    const next = jest.fn();

    requireCompanyScope(req, res, next);

    expect(next).toHaveBeenCalled();
    expect(req.companyId).toBe('company-abc');
    expect(res.status).not.toHaveBeenCalled();
  });
});

describe('assertCompanyOwnership', () => {
  it('returns false and sends 404 when resource is null', () => {
    const req = { user: { companyId: 'company-a' } };
    const res = mockRes();

    const result = assertCompanyOwnership(req, res, null);

    expect(result).toBe(false);
    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith({ error: 'Resource not found' });
  });

  it('returns false and sends 403 when resource.companyId differs from user companyId', () => {
    const req = { user: { companyId: 'company-a' } };
    const res = mockRes();
    const resource = { id: 'r-1', companyId: 'company-b' };

    const result = assertCompanyOwnership(req, res, resource);

    expect(result).toBe(false);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({ error: 'Access denied: resource belongs to another company' });
  });

  it('returns true when resource.companyId matches user companyId', () => {
    const req = { user: { companyId: 'company-a' } };
    const res = mockRes();
    const resource = { id: 'r-1', companyId: 'company-a' };

    const result = assertCompanyOwnership(req, res, resource);

    expect(result).toBe(true);
    expect(res.status).not.toHaveBeenCalled();
  });

  // Issue #970: this previously asserted "no restriction — open access", i.e.
  // that a row with no companyId was readable and writable by EVERY
  // authenticated caller regardless of their own company. The test name
  // documented the vulnerability as intended behaviour.
  //
  // Querying production showed the assumption behind it was false: rows without
  // a companyId are not tenant-less, they carry tenancy under a different field
  // name (36 data_rooms use `ownerCompany` — 19 of them spacetime-industries, a
  // real customer; 8 spvs use `ParentCompanyID`). So "no companyId" was never a
  // safe synonym for "public", and tenancy that cannot be determined under any
  // known field is now denied to non-admins.
  it('DENIES a non-admin when the resource tenancy cannot be determined', () => {
    const req = { user: { companyId: 'company-a', role: 'employee' } };
    const res = mockRes();
    const resource = { id: 'r-1' }; // no companyId under any known spelling

    const result = assertCompanyOwnership(req, res, resource);

    expect(result).toBe(false);
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('still allows an admin when tenancy cannot be determined', () => {
    // The escape hatch for any genuinely legacy row that needs recovering.
    const req = { user: { companyId: 'company-a', role: 'super_admin' } };
    const res = mockRes();

    expect(assertCompanyOwnership(req, res, { id: 'r-1' })).toBe(true);
    expect(res.status).not.toHaveBeenCalled();
  });

  // The alias lookup is what makes deny-by-default safe rather than breaking:
  // it resolves 44 of the 48 real null-companyId rows found in production.
  it.each([
    ['ownerCompany', 'data_rooms uses this spelling (36 production rows)'],
    ['company_id', 'snake_case variant'],
    ['ParentCompanyID', 'spvs use this spelling (8 production rows)'],
    ['parentCompanyId', 'camelCase variant'],
    ['ownerCompanyId', 'variant'],
  ])('reads tenancy from %s', (field) => {
    const owner = { user: { companyId: 'company-a', role: 'employee' } };
    const outsider = { user: { companyId: 'company-b', role: 'employee' } };
    const resource = { id: 'r-1', [field]: 'company-a' };

    const okRes = mockRes();
    expect(assertCompanyOwnership(owner, okRes, resource)).toBe(true);
    expect(okRes.status).not.toHaveBeenCalled();

    const denyRes = mockRes();
    expect(assertCompanyOwnership(outsider, denyRes, resource)).toBe(false);
    expect(denyRes.status).toHaveBeenCalledWith(403);
  });

  it('prefers companyId over an alias when both are present', () => {
    const req = { user: { companyId: 'company-a', role: 'employee' } };
    const res = mockRes();
    // companyId is authoritative; the alias must not widen access.
    const resource = { id: 'r-1', companyId: 'company-b', ownerCompany: 'company-a' };

    expect(assertCompanyOwnership(req, res, resource)).toBe(false);
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('treats an empty-string tenancy as indeterminable, not as a match', () => {
    const req = { user: { companyId: '', role: 'employee' } };
    const res = mockRes();

    // Both sides empty must NOT read as "same company".
    expect(assertCompanyOwnership(req, res, { id: 'r-1', companyId: '' })).toBe(false);
    expect(res.status).toHaveBeenCalledWith(403);
  });

  // Issue #1007/#1008: admin is company-scoped now; only super_admin crosses.
  // Re-pointed to super_admin rather than deleted, so the legitimate
  // platform-override path stays covered.
  it('returns true for super_admin role even when resource.companyId differs (platform-wide access)', () => {
    const req = { user: { companyId: 'company-a', role: 'super_admin' } };
    const res = mockRes();
    const resource = { id: 'r-1', companyId: 'company-b' };

    const result = assertCompanyOwnership(req, res, resource);

    expect(result).toBe(true);
    expect(res.status).not.toHaveBeenCalled();
  });

  // Issue #1007/#1008: the other half of the same decision. A plain `admin` is
  // confined to its own company, per the product's permission model
  // (rbacMiddleware reserves `platform:manage_tenants` to super_admin alone).
  // Pinned explicitly so PLATFORM_ROLES cannot silently widen back to `admin`.
  it('does NOT allow a plain admin to cross companies (admin is company-scoped)', () => {
    const req = { user: { companyId: 'company-a', role: 'admin' } };
    const res = mockRes();
    const resource = { id: 'r-1', companyId: 'company-b' };

    const result = assertCompanyOwnership(req, res, resource);

    expect(result).toBe(false);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({ error: 'Access denied: resource belongs to another company' });
  });

  it('returns false and sends 403 when non-admin user has no companyId but resource has one', () => {
    const req = { user: { role: 'employee' } }; // no companyId
    const res = mockRes();
    const resource = { id: 'r-1', companyId: 'company-a' };

    // Deny when the resource has a companyId but the non-admin user does not
    const result = assertCompanyOwnership(req, res, resource);

    expect(result).toBe(false);
    expect(res.status).toHaveBeenCalledWith(403);
  });
});

describe('assertUserOwnership', () => {
  it('returns false and sends 404 when resource is null', () => {
    const req = { user: { userId: 'u-1' } };
    const res = mockRes();

    const result = assertUserOwnership(req, res, null);

    expect(result).toBe(false);
    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith({ error: 'Resource not found' });
  });

  it('returns false and sends 403 when resource userId differs from req.user.userId', () => {
    const req = { user: { userId: 'u-1' } };
    const res = mockRes();
    const resource = { grantId: 'g-1', userId: 'u-2' };

    const result = assertUserOwnership(req, res, resource);

    expect(result).toBe(false);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({ error: 'Access denied: resource belongs to another user' });
  });

  it('returns true when resource userId matches req.user.userId', () => {
    const req = { user: { userId: 'u-1' } };
    const res = mockRes();
    const resource = { grantId: 'g-1', userId: 'u-1' };

    const result = assertUserOwnership(req, res, resource);

    expect(result).toBe(true);
    expect(res.status).not.toHaveBeenCalled();
  });

  it('supports a custom userIdField', () => {
    const req = { user: { userId: 'u-1' } };
    const res = mockRes();
    const resource = { grantId: 'g-1', employeeId: 'u-99' };

    const result = assertUserOwnership(req, res, resource, 'employeeId');

    expect(result).toBe(false);
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('DENIES when the resource has no userIdField set (#1178)', () => {
    // This test previously asserted the vulnerability as intended behaviour —
    // its own name said "no restriction". That is the exact "null matches
    // everything" bug class #970 fixed for assertCompanyOwnership and
    // isCompanyScopeSatisfied in the same file, with the reasoning written
    // down fifteen lines above this sibling helper, which was not updated.
    //
    // A green test naming the vulnerability is stronger evidence than no test
    // at all: it meant the behaviour was pinned as deliberate rather than
    // merely unexamined.
    //
    // Ownership that cannot be established is denied. The only production
    // caller (equityGrantController.getEquityGrantById) runs this branch ONLY
    // for role 'employee', and an employee has no legitimate claim to a grant
    // naming no owner — so denying removes no access any role legitimately
    // had, which is the taxDocumentController/SPV.js trap this check avoids.
    const req = { user: { userId: 'u-1' } };
    const res = mockRes();
    const resource = { grantId: 'g-1' }; // no userId field

    const result = assertUserOwnership(req, res, resource);

    expect(result).toBe(false);
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('DENIES an empty-string ownership field too (#1178)', () => {
    // The falsy family, not just absence: '' passed the old `if (field && ...)`
    // guard exactly the same way `undefined` did.
    const req = { user: { userId: 'u-1' } };
    const res = mockRes();

    expect(assertUserOwnership(req, res, { userId: '' })).toBe(false);
    expect(res.status).toHaveBeenCalledWith(403);
  });
});
