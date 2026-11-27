/**
 * Email Template Controller
 *
 * CRUD operations for custom email templates.
 * Templates are stored in the 'notifications' ZeroDB table with type='email_template'.
 * Scoped per company via req.user.companyId.
 */

const zerodbService = require('../services/zerodbService');

const TABLE = 'notifications';
const TYPE_FILTER = 'email_template';

// Helper: extract flat record from ZeroDB row
function flattenRow(row) {
  if (!row) return null;
  if (row.row_data) {
    return { ...row.row_data, id: row.row_id, row_id: row.row_id };
  }
  return { ...row, id: row.row_id || row._id || row.id };
}

/**
 * Issue #1055: resolve a template by id, within the caller's own company only.
 *
 * `updateTemplate` and `deleteTemplate` both opened with
 *
 *     const companyId = req.user?.companyId;
 *     if (!companyId) return res.status(400).json({ error: 'Company context required' });
 *
 * and then never referenced `companyId` again. The write was
 * `updateRows(TABLE, { filter: { row_id: req.params.id } })` and the delete was
 * `deleteRowById(TABLE, req.params.id)` — neither carrying any company term. So
 * the handler checked that the caller HAD a company and never checked that the
 * template was theirs: the "presence checked, never compared" shape of
 * #961/#963/#1030.
 *
 * It reads as scoped, which is the whole problem. A reviewer sees a companyId
 * guard at the top of the function and a 400 beneath it and moves on.
 *
 * `getTemplate` already did this correctly — query the caller's company, then
 * match the id within that result set — so the rule existed in this file and
 * the two mutating handlers simply did not use it. Extracted here so there is
 * one definition rather than a correct copy and two absent ones (#984).
 *
 * Returns the template when it exists and belongs to the caller; otherwise
 * null, and the caller should 404. 404 rather than 403 is deliberate: a
 * template id belonging to another company is indistinguishable from one that
 * does not exist, which is the anti-enumeration behaviour the rest of this
 * codebase uses for by-id lookups.
 */
async function findOwnTemplate(companyId, id) {
  if (!companyId || !id) return null;

  const result = await zerodbService.queryRows(TABLE, {
    filters: { companyId, type: TYPE_FILTER }
  });
  const rows = (result?.data || []).map(flattenRow).filter(Boolean);
  const template = rows.find(r => r.id === id || r.row_id === id);
  if (!template) return null;

  // The filter above is asserted rather than trusted: ZeroDB substring-matches
  // string fields (#979), so a companyId that is a prefix of another company's
  // would otherwise pull that company's rows into this result set.
  if (String(template.companyId || '') !== String(companyId)) return null;

  return template;
}

/**
 * List all email templates for the authenticated user's company.
 */
exports.listTemplates = async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return res.status(400).json({ error: 'Company context required' });

    const result = await zerodbService.queryRows(TABLE, {
      filters: { companyId, type: TYPE_FILTER }
    });

    const rows = result?.data || result?.rows || [];
    const templates = rows.map(flattenRow).filter(Boolean);
    res.status(200).json(templates);
  } catch (error) {
    console.error('Error listing email templates:', error);
    res.status(500).json({ error: 'Failed to list email templates' });
  }
};

/**
 * Create a new email template.
 */
exports.createTemplate = async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return res.status(400).json({ error: 'Company context required' });

    const { name, subject, body } = req.body;
    if (!name || !name.trim()) return res.status(400).json({ error: 'Template name is required' });
    if (!subject || !subject.trim()) return res.status(400).json({ error: 'Template subject is required' });
    if (!body || !body.trim()) return res.status(400).json({ error: 'Template body is required' });

    const now = new Date().toISOString();
    const result = await zerodbService.insertRow(TABLE, {
      companyId,
      type: TYPE_FILTER,
      name: name.trim(),
      subject: subject.trim(),
      body: body.trim(),
      createdAt: now,
      updatedAt: now,
    });

    const rows = result?.data || [];
    const template = flattenRow(rows[0]);
    res.status(201).json(template || { name, subject, body, companyId });
  } catch (error) {
    console.error('Error creating email template:', error);
    res.status(500).json({ error: 'Failed to create email template' });
  }
};

/**
 * Get a single email template by ID.
 */
exports.getTemplate = async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return res.status(400).json({ error: 'Company context required' });

    // Issue #1055: this handler was already correct; it now shares the one
    // definition rather than being the correct copy of three.
    const template = await findOwnTemplate(companyId, req.params.id);
    if (!template) return res.status(404).json({ error: 'Email template not found' });

    res.status(200).json({ template });
  } catch (error) {
    console.error('Error fetching email template:', error);
    res.status(500).json({ error: 'Failed to fetch email template' });
  }
};

/**
 * Update an email template by ID.
 */
exports.updateTemplate = async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return res.status(400).json({ error: 'Company context required' });

    // Issue #1055: confirm the template is this company's BEFORE writing.
    const existing = await findOwnTemplate(companyId, req.params.id);
    if (!existing) return res.status(404).json({ error: 'Email template not found' });

    const { name, subject, body } = req.body;
    const updates = { updatedAt: new Date().toISOString() };
    if (name !== undefined) updates.name = name.trim();
    if (subject !== undefined) updates.subject = subject.trim();
    if (body !== undefined) updates.body = body.trim();

    // Issue #1623: this write NEVER LANDED, and answered 200.
    //
    // The filter was `{ row_id: ..., companyId }`. `row_id` is a top-level
    // ZeroDB column, not a `row_data` key, so `queryTable` cannot match on it.
    // `zerodbService.updateRows` handles that with a fast path — but the fast
    // path is gated on the filter's ARITY (services/zerodbService.js:1327):
    //
    //     if (filter && filter.row_id && Object.keys(filter).length === 1)
    //
    // The second key made it two, so the call fell through to a `row_data`
    // query that can never match `row_id`: zero rows, zero PUTs,
    // `{ modified_count: 0 }` — and then a 200 with the submitted fields echoed
    // back, so the UI showed the edit as saved while the template was
    // unchanged.
    //
    // WHY DROPPING THE COMPANY TERM IS SAFE, NOT A REGRESSION OF #1055.
    // #1055 fixed a real tenancy bug here and added `companyId` as "belt and
    // braces". The instinct was right; the belt took the write offline. The
    // protection #1055 actually needed is `findOwnTemplate` above, which is
    // STRICTLY STRONGER than a filter term: it 404s a foreign template and
    // asserts `String(template.companyId) === String(companyId)` explicitly
    // (:65), precisely because ZeroDB substring-matches string fields (#979).
    // A `companyId` filter term would have been the weaker of the two checks
    // even if it had worked.
    //
    // So `row_id` must be this filter's ONLY key. Do not add a second
    // constraint here, however defensible it looks — that is the exact change
    // that caused this bug. Pinned by
    // tests/security/emailTemplateUpdateWriteLands.test.js.
    const writeResult = await zerodbService.updateRows(TABLE, {
      filter: { row_id: existing.row_id || req.params.id },
      update: updates
    });

    // Issue #1623: assert the write LANDED rather than assuming it did.
    //
    // This half matters more than the filter fix above. The row was resolved
    // and its ownership confirmed moments earlier, so zero modifications cannot
    // mean "nothing to do" — it means the write failed. Answering 200 is what
    // made this bug invisible, and it is what would hide the next arity mistake
    // too. A silent no-op on a write path is worse than an error, because the
    // caller believes their edit is saved.
    if (!writeResult || !writeResult.modified_count) {
      console.error('Email template update matched no rows', {
        templateId: req.params.id,
        rowId: existing.row_id
      });
      return res.status(500).json({ error: 'Failed to update email template' });
    }

    return res.status(200).json({ template: { id: req.params.id, ...updates } });
  } catch (error) {
    console.error('Error updating email template:', error);
    res.status(500).json({ error: 'Failed to update email template' });
  }
};

/**
 * Delete an email template by ID.
 */
exports.deleteTemplate = async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) return res.status(400).json({ error: 'Company context required' });

    // Issue #1055: confirm ownership BEFORE an irreversible delete. This
    // previously deleted by raw id with no company term anywhere.
    const existing = await findOwnTemplate(companyId, req.params.id);
    if (!existing) return res.status(404).json({ error: 'Email template not found' });

    await zerodbService.deleteRowById(TABLE, existing.row_id || req.params.id);
    res.status(200).json({ message: 'Email template deleted' });
  } catch (error) {
    console.error('Error deleting email template:', error);
    res.status(500).json({ error: 'Failed to delete email template' });
  }
};
