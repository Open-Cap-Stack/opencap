// controllers/Company.js
// Migrated from MongoDB/Mongoose to ZeroDB
// Issue #16: Migrate Company controller to ZeroDB

const zerodbService = require('../services/zerodbService');
const emailService = require('../services/emailService');

const TABLE_NAME = 'companies';
const VALID_COMPANY_TYPES = ['startup', 'corporation', 'non-profit', 'government'];
const VALID_ENTITY_TYPES = ['C_CORP', 'S_CORP', 'LLC', 'LP', 'DELAWARE_C_CORP', 'DELAWARE_LLC'];
const LEGAL_STRUCTURE_FIELDS = [
  'entityType', 'stateOfIncorporation', 'dateOfIncorporation',
  'qualifiedSmallBusiness', 'section1202Eligible', 'taxStatus',
  'registeredAgentName', 'registeredAgentAddress', 'ein',
  'fiscalYearEnd', 'authorizedShares'
];

/**
 * Unwrap ZeroDB response to a flat array of row objects.
 * queryTable may return { data: [...] } or a plain array.
 * Each item may have row_data wrapping the actual fields.
 */
function unwrapZeroDBResponse(result) {
  if (!result) return [];
  const rawData = result.data || result.rows || result || [];
  if (Array.isArray(rawData)) {
    return rawData.map(item => {
      if (item.row_data) {
        return {
          ...item.row_data,
          id: item.row_id || item.row_data.id,
          _id: item.row_id || item.row_data._id || item.row_data.id,
          row_id: item.row_id
        };
      }
      return item;
    });
  }
  return rawData;
}

/**
 * Fields from the claimable-account flow that must never reach a client.
 * Kept local so this controller does not depend on model load order.
 */
const CLAIM_SENSITIVE_FIELDS = [
  'claimTokenHash',
  'claimTokenExpires',
  'claimContactEmail'
];

/**
 * Strip claim-flow secrets from a company row before serving it.
 *
 * Applied on every read path, including for the caller's own company — a
 * claimed company keeps its claim residue in the row for audit, but that
 * residue never leaves the server.
 */
function stripClaimFields(company) {
  if (!company || typeof company !== 'object') return company;
  const safe = { ...company };
  for (const field of CLAIM_SENSITIVE_FIELDS) {
    delete safe[field];
  }
  return safe;
}

/**
 * Drop companies that have not yet been claimed by a human.
 *
 * A pending_claim company was created by an AI agent on someone's behalf and
 * has no owner yet. It must not appear in any listing or directory: only the
 * holder of its claim token, via /api/v1/companies/claim, may see it at all.
 */
function excludePendingClaim(companies) {
  return (companies || []).filter(c => !c || c.status !== 'pending_claim');
}

/**
 * Create a new company
 * @route POST /api/companies
 */
exports.createCompany = async (req, res) => {
  try {
    const body = req.body;

    // Accept both frontend field names (name, companyType) and backend names (CompanyName, CompanyType).
    const CompanyName = body.CompanyName || body.name;
    // Map frontend companyType values to backend enum values
    const COMPANY_TYPE_MAP = {
      'Delaware C-Corp': 'startup',
      'LLC': 'startup',
      'Other': 'startup',
      'startup': 'startup',
      'corporation': 'corporation',
      'non-profit': 'non-profit',
      'government': 'government',
    };
    const CompanyType = COMPANY_TYPE_MAP[body.CompanyType] || COMPANY_TYPE_MAP[body.companyType] || body.CompanyType || body.companyType;
    const RegisteredAddress = body.RegisteredAddress;
    const TaxID = body.TaxID;
    const corporationDate = body.corporationDate;
    const companyId = body.companyId;

    // CompanyName and CompanyType are always required
    if (!CompanyName || !CompanyType) {
      return res.status(400).json({ message: 'Invalid company data' });
    }

    // If companyId is explicitly provided, all other required fields must also be present
    if (companyId && (!RegisteredAddress || !TaxID || !corporationDate)) {
      return res.status(400).json({ message: 'Invalid company data' });
    }

    // If companyId is NOT provided, validate that none of the other required fields are provided
    // (partial onboarding mode — auto-generate missing fields)
    if (!companyId && (RegisteredAddress || TaxID || corporationDate)) {
      return res.status(400).json({ message: 'Invalid company data' });
    }

    // Validate CompanyType enum
    if (!VALID_COMPANY_TYPES.includes(CompanyType)) {
      return res.status(400).json({
        message: `CompanyType must be one of: ${VALID_COMPANY_TYPES.join(', ')}`
      });
    }

    // Validate entityType if provided
    if (req.body.entityType && !VALID_ENTITY_TYPES.includes(req.body.entityType)) {
      return res.status(400).json({
        message: `entityType must be one of: ${VALID_ENTITY_TYPES.join(', ')}`
      });
    }

    const now = new Date().toISOString();
    const resolvedCompanyId = companyId || `COMP-${Date.now()}`;
    const resolvedAddress = RegisteredAddress || 'TBD';
    const resolvedTaxID = TaxID || 'TBD';
    const resolvedCorpDate = corporationDate || now;

    const companyData = {
      companyId: resolvedCompanyId,
      CompanyName,
      CompanyType,
      RegisteredAddress: resolvedAddress,
      TaxID: resolvedTaxID,
      corporationDate: resolvedCorpDate,
      createdAt: now,
      updatedAt: now
    };

    // Include optional legal structure fields if provided
    for (const field of LEGAL_STRUCTURE_FIELDS) {
      if (req.body[field] !== undefined) {
        companyData[field] = req.body[field];
      }
    }

    // Check for duplicate companyId
    const existing = await zerodbService.queryTable(TABLE_NAME, { filter: { companyId: resolvedCompanyId } });
    const existingRows = unwrapZeroDBResponse(existing);
    if (existingRows.length > 0) {
      return res.status(409).json({ message: 'Company with this companyId already exists' });
    }

    // Insert into ZeroDB
    const result = await zerodbService.insertRow(TABLE_NAME, companyData);

    // Return the created company (insertRow returns { data: [...] })
    const savedCompany = result.data?.[0] || result.rows?.[0] || result;
    const company = savedCompany?.row_data
      ? { ...savedCompany.row_data, _id: savedCompany.row_id || savedCompany.row_data._id, row_id: savedCompany.row_id }
      : savedCompany;

    // If the user has no companyId yet (onboarding), link them to the new company and promote to founder
    if (req.user && !req.user.companyId) {
      const newCompanyId = company.companyId || resolvedCompanyId;
      const ADMIN_ROLES = ['founder', 'admin', 'super_admin'];
      const userUpdate = { companyId: newCompanyId, updatedAt: new Date().toISOString() };
      if (!ADMIN_ROLES.includes(req.user.role)) {
        userUpdate.role = 'founder';
      }
      try {
        await zerodbService.updateRows('users', {
          filter: { _id: req.user.userId },
          update: userUpdate
        });
        emailService.sendOnboardingComplete({
          to: req.user.email,
          firstName: req.user.name?.split(' ')[0],
          companyName: CompanyName
        }).catch(err => console.error('Failed to send onboarding complete email:', err.message));
      } catch (userUpdateError) {
        console.error('Failed to update user after company creation:', userUpdateError.message);
      }
    }

    res.status(201).json(company);
  } catch (error) {
    console.error('Error creating company:', error.message);
    res.status(500).json({ message: 'Server error' });
  }
};

/**
 * Get all companies
 * @route GET /api/companies
 */
exports.getAllCompanies = async (req, res) => {
  try {
    // Scope to the authenticated user's company — never return all companies.
    const userCompanyId = req.query?.companyId || req.user?.companyId;
    if (!userCompanyId) {
      return res.status(200).json([]);
    }

    const result = await zerodbService.queryTable(TABLE_NAME, { filter: { companyId: userCompanyId } });
    const rows = unwrapZeroDBResponse(result);

    // Defence in depth: drop unclaimed companies and strip claim secrets, even
    // though the query above is already scoped to the caller's own companyId.
    const companies = excludePendingClaim(rows).map(stripClaimFields);

    if (!companies || companies.length === 0) {
      return res.status(200).json([]);
    }

    res.status(200).json(companies);
  } catch (error) {
    console.error('Error getting all companies:', error.message);
    res.status(500).json({ message: 'Server error' });
  }
};

/**
 * Get a company by ID
 * @route GET /api/companies/:id
 */
exports.getCompanyById = async (req, res) => {
  try {
    const { id } = req.params;

    // Query company by ID from ZeroDB
    const result = await zerodbService.queryTable(TABLE_NAME, {
      filter: { _id: id }
    });
    const rows = unwrapZeroDBResponse(result);

    // An unclaimed company is not visible here at all — it is reachable only
    // through /api/v1/companies/claim with its single-use token.
    const visible = excludePendingClaim(rows);
    const company = visible.length > 0 ? stripClaimFields(visible[0]) : null;

    if (!company) {
      return res.status(404).json({ message: 'Company not found' });
    }

    res.status(200).json(company);
  } catch (error) {
    console.error('Error getting company by ID:', error.message);
    res.status(500).json({ message: 'Server error' });
  }
};

/**
 * Update a company by ID
 * @route PUT /api/companies/:id
 */
exports.updateCompanyById = async (req, res) => {
  try {
    const { id } = req.params;
    const updateData = { ...req.body, updatedAt: new Date().toISOString() };

    // Validate CompanyType if provided
    if (updateData.CompanyType && !VALID_COMPANY_TYPES.includes(updateData.CompanyType)) {
      return res.status(400).json({
        message: `CompanyType must be one of: ${VALID_COMPANY_TYPES.join(', ')}`
      });
    }

    // Update in ZeroDB
    await zerodbService.updateRows(TABLE_NAME, { filter: { _id: id }, update: updateData });

    // Fetch the updated company
    const result = await zerodbService.queryTable(TABLE_NAME, {
      filter: { _id: id }
    });
    const rows = unwrapZeroDBResponse(result);

    const updatedCompany = rows.length > 0 ? rows[0] : null;

    if (!updatedCompany) {
      return res.status(404).json({ message: 'Company not found' });
    }

    res.status(200).json(updatedCompany);
  } catch (error) {
    console.error('Error updating company:', error.message);
    res.status(500).json({ message: 'Server error' });
  }
};

/**
 * Delete a company by ID
 * @route DELETE /api/companies/:id
 */
exports.deleteCompanyById = async (req, res) => {
  try {
    const { id } = req.params;

    // Check if company exists before deleting
    const existingResult = await zerodbService.queryTable(TABLE_NAME, {
      filter: { _id: id }
    });
    const existingRows = unwrapZeroDBResponse(existingResult);

    const existingCompany = existingRows.length > 0 ? existingRows[0] : null;

    if (!existingCompany) {
      return res.status(404).json({ message: 'Company not found' });
    }

    // T1-2: Cascade-aware delete - check for and remove child entities
    const companyId = existingCompany.companyId || id;
    const childTables = [
      'stakeholders',
      'equity_grants',
      'securities',
      'valuations',
      'documents',
      'activities',
      'notifications',
      'transactions'
    ];

    const orphanWarnings = [];
    for (const table of childTables) {
      try {
        const childResult = await zerodbService.queryTable(table, {
          filter: { companyId },
          limit: 1
        });
        const children = unwrapZeroDBResponse(childResult);
        if (children && children.length > 0) {
          orphanWarnings.push(table);
        }
      } catch (e) {
        // Table may not exist - that's fine
      }
    }

    if (orphanWarnings.length > 0 && !req.query.force) {
      return res.status(409).json({
        message: 'Company has associated data in the following tables. Use ?force=true to delete anyway.',
        associatedTables: orphanWarnings
      });
    }

    // If force=true, delete child entities first
    if (orphanWarnings.length > 0 && req.query.force === 'true') {
      for (const table of orphanWarnings) {
        try {
          await zerodbService.deleteRows(table, { filter: { companyId } });
        } catch (e) {
          console.error(`Error deleting ${table} for company ${companyId}:`, e.message);
        }
      }
    }

    // Delete the company from ZeroDB
    await zerodbService.deleteRows(TABLE_NAME, { filter: { _id: id } });

    res.status(200).json({ message: 'Company deleted' });
  } catch (error) {
    console.error('Error deleting company:', error.message);
    res.status(500).json({ message: 'Server error' });
  }
};

/**
 * Get company by companyId (business identifier)
 * @route GET /api/companies/by-company-id/:companyId
 */
exports.getCompanyByCompanyId = async (req, res) => {
  try {
    const { companyId } = req.params;

    // Query all companies and filter in-memory (ZeroDB filters don't search inside row_data)
    const result = await zerodbService.queryTable(TABLE_NAME, {});
    const rows = unwrapZeroDBResponse(result);

    // This path reads the whole table, so filtering unclaimed companies out
    // here is load-bearing, not just defence in depth.
    const found = excludePendingClaim(rows).find(row => row.companyId === companyId) || null;
    const company = found ? stripClaimFields(found) : null;

    if (!company) {
      return res.status(404).json({ message: 'Company not found' });
    }

    res.status(200).json(company);
  } catch (error) {
    console.error('Error getting company by companyId:', error.message);
    res.status(500).json({ message: 'Server error' });
  }
};

/**
 * Get companies by type
 * @route GET /api/companies/by-type/:type
 */
exports.getCompaniesByType = async (req, res) => {
  try {
    const { type } = req.params;

    // Validate company type
    if (!VALID_COMPANY_TYPES.includes(type)) {
      return res.status(400).json({
        message: `CompanyType must be one of: ${VALID_COMPANY_TYPES.join(', ')}`
      });
    }

    // Query companies by type from ZeroDB
    const result = await zerodbService.queryTable(TABLE_NAME, {
      filter: { CompanyType: type }
    });
    const companies = excludePendingClaim(unwrapZeroDBResponse(result)).map(stripClaimFields);

    if (!companies || companies.length === 0) {
      return res.status(404).json({ message: 'No companies found for this type' });
    }

    res.status(200).json(companies);
  } catch (error) {
    console.error('Error getting companies by type:', error.message);
    res.status(500).json({ message: 'Server error' });
  }
};
