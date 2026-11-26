/**
 * EquityPlan Controller
 * Issue #20: Migrate to ZeroDB via DatabaseAdapter
 */
const databaseAdapter = require('../services/databaseAdapter');

const { resolveTargetCompanyId, isCompanyScopeSatisfied } = require('../middleware/companyScope');

/**
 * Issue #894 (equity-plans half): resolve a plan by id and confirm the caller's
 * company owns it.
 *
 * All three by-ID handlers acted on `req.params.id` with no company term while
 * the list handler was correctly scoped — the list-fixed/by-ID-missed asymmetry
 * for the ninth time in this sweep. The valuation-partners half of #894 was
 * closed separately in #1128; this file needed its own audit rather than being
 * assumed equivalent, because whether a null companyId means "global by design"
 * or "indeterminable tenancy" is a per-table judgement. For equity plans it is
 * the latter, so isCompanyScopeSatisfied's #970 deny-on-null is correct here —
 * unlike valuationPartner, where null means a shared platform-wide row.
 *
 * Answers 404 for a foreign plan, identical to the genuinely-missing case, so
 * plan ids cannot be enumerated across tenants.
 */
const resolveOwnedPlan = async (req, res) => {
    const plan = await databaseAdapter.findById('EquityPlan', req.params.id);

    if (!plan) {
        res.status(404).json({ message: 'Equity plan not found' });
        return null;
    }

    if (!isCompanyScopeSatisfied(plan, req.user)) {
        res.status(404).json({ message: 'Equity plan not found' });
        return null;
    }

    return plan;
};
exports.createEquityPlan = async (req, res) => {
    try {
        // Issue #894: this read `req.user?.companyId || req.body.companyId`,
        // which pins the company for a normal caller but FALLS BACK to the
        // client-supplied value for one with no company of their own — so a
        // scopeless token could create an equity plan inside any company it
        // named. Found by auditing every handler rather than the three the
        // issue listed.
        const companyId = resolveTargetCompanyId(req);
        if (!companyId) {
            return res.status(403).json({ error: 'Access denied: no company scope' });
        }
        req.body.companyId = companyId;

        const savedPlan = await databaseAdapter.create('EquityPlan', req.body);
        res.status(201).json(savedPlan);
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
};

exports.getEquityPlans = async (req, res) => {
    try {
        const query = {};
        const companyId = resolveTargetCompanyId(req);
        if (!companyId) return res.status(200).json([]);
        query.companyId = companyId;
        const plans = await databaseAdapter.find('EquityPlan', query);
        res.status(200).json(plans);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
};

exports.getEquityPlanById = async (req, res) => {
    try {
        const plan = await resolveOwnedPlan(req, res);
        if (!plan) return undefined;

        res.status(200).json(plan);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
};

exports.updateEquityPlan = async (req, res) => {
    try {
        // Authorize BEFORE mutating. The old code wrote first and then checked
        // the return value for existence — too late to deny, and dead code
        // besides: databaseAdapter's findByIdAndUpdate returns the raw ZeroDB
        // result, a count object, which is always truthy.
        const existing = await resolveOwnedPlan(req, res);
        if (!existing) return undefined;

        // `req.body` went straight through, so companyId was writable — a
        // tenancy-reassignment primitive, the same shape as #1021's updateTask
        // and #1102's updateTrigger. Stripped rather than validated: there is
        // no legitimate reason for this endpoint to move a plan between
        // companies.
        const updates = { ...req.body };
        delete updates.companyId;
        delete updates._id;
        delete updates.row_id;

        const plan = await databaseAdapter.findByIdAndUpdate('EquityPlan', req.params.id, updates, { new: true });
        res.status(200).json(plan);
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
};

exports.deleteEquityPlan = async (req, res) => {
    try {
        // Same as update: authorize before destroying, and the old existence
        // check was unreachable because the adapter returns a count object. The
        // 404 here is now real for the first time.
        const existing = await resolveOwnedPlan(req, res);
        if (!existing) return undefined;

        await databaseAdapter.findByIdAndDelete('EquityPlan', req.params.id);
        res.status(200).json({ message: 'Equity plan deleted' });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
};
