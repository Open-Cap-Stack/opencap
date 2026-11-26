/**
 * Access Policy Controller
 *
 * Handles CRUD operations for access policies using ZeroDB
 * Issue #247: Implement Access Policies Endpoints
 *
 * Access policies define granular permissions for different resource types
 * such as documents, share classes, stakeholders, etc.
 */

const zerodbService = require('../services/zerodbService');
// Issue #1326: the shared row unwrap lives in its OWN module, not on
// zerodbService, because 108 test files mock that module with hand-written
// factories — so a pure helper reached through it is absent in any of them.
const rowUnwrap = require('../services/zerodbRowUnwrap');
const { v4: uuidv4 } = require('uuid');

const TABLE_NAME = 'access_policies';

const { assertCompanyOwnership, isPlatformRole } = require('../middleware/companyScope');

/**
 * Resolve the access policy named by :id and confirm the caller's company owns
 * it, before any read or mutation (issue #960).
 *
 * Same severity reasoning as accessGroupController: this is access-control
 * infrastructure, so a cross-tenant write reconfigures another company's RBAC
 * rather than leaking a row. The list and create endpoints were already scoped
 * by req.user.companyId; every by-ID handler was keyed purely on policyId.
 *
 * Returns the policy when access is allowed, or null once a 404/403 has been
 * sent. Delegates to the SHARED assertCompanyOwnership() rather than
 * reimplementing the comparison (#984's drift finding).
 *
 * @param {Object} req - Express request (reads req.params.id)
 * @param {Object} res - Express response
 * @returns {Promise<Object|null>} The authorized policy, or null if refused
 */
const resolveOwnedPolicy = async (req, res) => {
  const { id } = req.params;

  // A falsy id must never reach a ZeroDB filter — an undefined filter value is
  // treated as "match everything" (#818).
  if (!id) {
    res.status(400).json({ error: 'Access policy id is required' });
    return null;
  }

  const result = await zerodbService.queryTable(TABLE_NAME, {
    filter: { policyId: id },
    limit: 1
  });
  const policies = unwrapZeroDBResponse(result) || [];
  // Exact equality: ZeroDB substring-matches string fields, so a prefix of a
  // real id must not resolve a different policy.
  const policy = policies.find((p) => p && p.policyId === id) || null;

  if (!policy) {
    res.status(404).json({ error: 'Access policy not found' });
    return null;
  }
  if (!assertCompanyOwnership(req, res, policy)) return null;

  return policy;
};

/**
 * Helper to unwrap ZeroDB response data
 * ZeroDB returns { data: [{ row_data: {...}, row_id: ... }] }
 */
/**
 * Issue #1326: delegates to the shared rowUnwrap helper, which carries #1082's
 * non-enumerable queryFailed marker across the map. The hand-rolled version
 * here returned a NEW array from `.map(...)`, silently discarding it — so a
 * missing table read as "no rows", which is the exact failure mode #1082 was
 * filed to end. `idFields` preserves this caller's response shape byte for
 * byte; see services/zerodbRowUnwrap.js for why it is its own module.
 */
function unwrapZeroDBResponse(result) {
  return rowUnwrap.unwrapRows(result, undefined, { idFields: ['id', '_id'] });
}

/**
 * Create a new access policy
 * POST /api/v1/access-policies
 *
 * @param {Object} req - Express request object
 * @param {Object} req.body - Policy data
 * @param {string} req.body.name - Policy name
 * @param {string} req.body.description - Policy description
 * @param {string} req.body.resourceType - Type of resource (document, share_class, etc.)
 * @param {Array<string>} req.body.actions - Allowed actions (read, write, delete, etc.)
 * @param {Object} req.body.conditions - Conditions for policy application
 * @param {string} req.body.status - Policy status (active, inactive)
 * @param {Object} res - Express response object
 */
exports.createAccessPolicy = async (req, res) => {
  try {
    const {
      name,
      description,
      resourceType,
      actions,
      conditions,
      status
    } = req.body;

    // Validation
    if (!name || !resourceType || !actions || !Array.isArray(actions) || actions.length === 0) {
      return res.status(400).json({
        error: 'Name, resourceType, and actions are required'
      });
    }

    // Prepare policy data
    const policyData = {
      policyId: `POL-${uuidv4().split('-')[0].toUpperCase()}`,
      name,
      description: description || '',
      resourceType,
      actions,
      conditions: conditions || {},
      status: status || 'active',
      createdBy: req.user?.userId || 'system',
      companyId: req.user?.companyId || null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    // Insert into ZeroDB
    const result = await zerodbService.insertRow(TABLE_NAME, policyData);

    // Extract the saved policy from ZeroDB response
    const insertedRow = result.data?.[0] || result.rows?.[0] || result;
    const createdPolicy = {
      ...policyData,
      ...insertedRow.row_data,
      id: insertedRow.row_id || insertedRow.id,
      _id: insertedRow.row_id || insertedRow.id,
      row_id: insertedRow.row_id
    };

    res.status(201).json(createdPolicy);
  } catch (error) {
    console.error('Error creating access policy:', error);
    res.status(500).json({ error: 'Error creating access policy' });
  }
};

/**
 * Get all access policies
 * GET /api/v1/access-policies
 *
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.getAllAccessPolicies = async (req, res) => {
  try {
    const companyId = req.user?.companyId;

    // Issue #1255: this was `companyId ? { companyId } : {}`, and an empty
    // filter is "match everything" to zerodbService.queryTable (#834/#1033).
    // So a scopeless caller in any of the five route-admitted roles received
    // every tenant's access-policy configuration — resourceType, actions,
    // conditions — in one call. That is reconnaissance against access-control
    // infrastructure itself, the severity class #960 assigned to the by-ID
    // IDORs it fixed in this same file. #960 asserted this list handler was
    // already safe; its sibling accessGroupController.getAllAccessGroups is,
    // this one was not.
    //
    // The predicate is "platform role OR has a companyId", NOT simply "has a
    // companyId": a super_admin's platform-wide view is a real two-tier
    // feature here, granted by assertCompanyOwnership's isPlatformRole bypass
    // on every by-ID handler in this file. Denying on a falsy companyId alone
    // would have cut off a legitimate super_admin, who need not belong to any
    // company. isPlatformRole (not a bare Set.has) because role casing comes
    // from a stored user record rather than a validated enum (#1007).
    if (!companyId && !isPlatformRole(req.user?.role)) {
      return res.status(200).json([]);
    }

    // A platform caller reads unconstrained by design; everyone else is pinned
    // to their own company.
    const filter = companyId ? { companyId } : {};

    const result = await zerodbService.queryTable(TABLE_NAME, {
      filter,
      limit: 1000
    });

    const policies = unwrapZeroDBResponse(result);
    res.status(200).json(policies);
  } catch (error) {
    console.error('Error fetching access policies:', error);
    res.status(500).json({ error: 'Error fetching access policies' });
  }
};

/**
 * Get access policy by ID
 * GET /api/v1/access-policies/:id
 *
 * @param {Object} req - Express request object
 * @param {string} req.params.id - Policy ID
 * @param {Object} res - Express response object
 */
exports.getAccessPolicyById = async (req, res) => {
  try {
    const { id } = req.params;

    const policy = await resolveOwnedPolicy(req, res);
    if (!policy) return;

    res.status(200).json(policy);
  } catch (error) {
    console.error('Error fetching access policy:', error);
    res.status(500).json({ error: 'Error fetching access policy' });
  }
};

/**
 * Update access policy by ID
 * PUT /api/v1/access-policies/:id
 *
 * @param {Object} req - Express request object
 * @param {string} req.params.id - Policy ID
 * @param {Object} req.body - Updated policy data
 * @param {Object} res - Express response object
 */
exports.updateAccessPolicy = async (req, res) => {
  try {
    const { id } = req.params;

    // Issue #960: authorize BEFORE the write — the previous code updated first
    // and inferred not-found from modified_count afterwards.
    if (!(await resolveOwnedPolicy(req, res))) return;

    const updateData = {
      ...req.body,
      updatedAt: new Date().toISOString()
    };

    // Remove fields that shouldn't be updated. companyId is added here:
    // letting it through would let a caller move a policy between tenants.
    delete updateData.policyId;
    delete updateData.createdAt;
    delete updateData.createdBy;
    delete updateData.companyId;

    const result = await zerodbService.updateRows(TABLE_NAME, {
      filter: { policyId: id },
      update: updateData
    });

    if (!result || result.modified_count === 0) {
      return res.status(404).json({ error: 'Access policy not found' });
    }

    // Fetch the updated policy
    const fetchResult = await zerodbService.queryTable(TABLE_NAME, {
      filter: { policyId: id },
      limit: 1
    });

    const policies = unwrapZeroDBResponse(fetchResult);
    const updatedPolicy = policies[0] || null;

    res.status(200).json(updatedPolicy);
  } catch (error) {
    console.error('Error updating access policy:', error);
    res.status(500).json({ error: 'Error updating access policy' });
  }
};

/**
 * Delete access policy by ID
 * DELETE /api/v1/access-policies/:id
 *
 * @param {Object} req - Express request object
 * @param {string} req.params.id - Policy ID
 * @param {Object} res - Express response object
 */
exports.deleteAccessPolicy = async (req, res) => {
  try {
    const { id } = req.params;

    // Issue #960: authorize before destroying another company's policy.
    if (!(await resolveOwnedPolicy(req, res))) return;

    const result = await zerodbService.deleteRows(TABLE_NAME, {
      filter: { policyId: id }
    });

    if (!result || result.deleted_count === 0) {
      return res.status(404).json({ error: 'Access policy not found' });
    }

    res.status(200).json({ message: 'Access policy deleted successfully' });
  } catch (error) {
    console.error('Error deleting access policy:', error);
    res.status(500).json({ error: 'Error deleting access policy' });
  }
};

/**
 * Get predefined access policy templates
 * GET /api/v1/access-policies/templates
 *
 * Returns a list of common access policy templates that can be used
 * as starting points for creating new policies.
 *
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.getAccessPolicyTemplates = async (req, res) => {
  try {
    // No company scoping here, deliberately (issue #960): these are static
    // predefined templates, identical for every tenant, read from code rather
    // than from the database. There is no stored record and so no tenant to
    // compare against. Stated explicitly so a later sweep does not read the
    // absence of a check as the same bug.
    const templates = [
      {
        id: 'TPL-DOCUMENT-READ',
        name: 'Document Read Access',
        description: 'Allows read-only access to documents',
        resourceType: 'document',
        actions: ['read', 'download'],
        conditions: {
          roleRequired: 'investor',
          documentType: null
        },
        status: 'active',
        category: 'documents'
      },
      {
        id: 'TPL-DOCUMENT-FULL',
        name: 'Document Full Access',
        description: 'Allows full access to documents including upload and delete',
        resourceType: 'document',
        actions: ['read', 'write', 'delete', 'download', 'upload'],
        conditions: {
          roleRequired: 'admin',
          documentType: null
        },
        status: 'active',
        category: 'documents'
      },
      {
        id: 'TPL-SHARECLASS-READ',
        name: 'Share Class View Access',
        description: 'Allows viewing share class information',
        resourceType: 'share_class',
        actions: ['read'],
        conditions: {
          roleRequired: 'investor',
          shareClassType: null
        },
        status: 'active',
        category: 'equity'
      },
      {
        id: 'TPL-SHARECLASS-MANAGE',
        name: 'Share Class Management',
        description: 'Allows full management of share classes',
        resourceType: 'share_class',
        actions: ['read', 'write', 'delete', 'issue'],
        conditions: {
          roleRequired: 'admin',
          shareClassType: null
        },
        status: 'active',
        category: 'equity'
      },
      {
        id: 'TPL-STAKEHOLDER-VIEW',
        name: 'Stakeholder View Access',
        description: 'Allows viewing stakeholder information',
        resourceType: 'stakeholder',
        actions: ['read'],
        conditions: {
          roleRequired: 'employee',
          stakeholderType: null
        },
        status: 'active',
        category: 'stakeholders'
      },
      {
        id: 'TPL-STAKEHOLDER-MANAGE',
        name: 'Stakeholder Management',
        description: 'Allows full management of stakeholders',
        resourceType: 'stakeholder',
        actions: ['read', 'write', 'delete', 'invite'],
        conditions: {
          roleRequired: 'admin',
          stakeholderType: null
        },
        status: 'active',
        category: 'stakeholders'
      },
      {
        id: 'TPL-FINANCIAL-READ',
        name: 'Financial Data Read Access',
        description: 'Allows read-only access to financial data',
        resourceType: 'financial_data',
        actions: ['read', 'export'],
        conditions: {
          roleRequired: 'investor',
          dataType: null
        },
        status: 'active',
        category: 'financials'
      },
      {
        id: 'TPL-FINANCIAL-FULL',
        name: 'Financial Data Full Access',
        description: 'Allows full access to financial data',
        resourceType: 'financial_data',
        actions: ['read', 'write', 'delete', 'export', 'import'],
        conditions: {
          roleRequired: 'admin',
          dataType: null
        },
        status: 'active',
        category: 'financials'
      },
      {
        id: 'TPL-DATAROOM-GUEST',
        name: 'Data Room Guest Access',
        description: 'Limited access for data room guests',
        resourceType: 'data_room',
        actions: ['read', 'download'],
        conditions: {
          roleRequired: 'guest',
          dataRoomId: null,
          expiresAt: null
        },
        status: 'active',
        category: 'data_room'
      },
      {
        id: 'TPL-DATAROOM-ADMIN',
        name: 'Data Room Admin Access',
        description: 'Full administrative access to data room',
        resourceType: 'data_room',
        actions: ['read', 'write', 'delete', 'manage_permissions', 'download', 'upload'],
        conditions: {
          roleRequired: 'admin',
          dataRoomId: null
        },
        status: 'active',
        category: 'data_room'
      }
    ];

    res.status(200).json({ templates });
  } catch (error) {
    console.error('Error fetching access policy templates:', error);
    res.status(500).json({ error: 'Error fetching access policy templates' });
  }
};
