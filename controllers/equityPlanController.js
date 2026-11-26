/**
 * EquityPlan Controller
 * Issue #20: Migrate to ZeroDB via DatabaseAdapter
 */
const databaseAdapter = require('../services/databaseAdapter');

const { resolveTargetCompanyId } = require('../middleware/companyScope');
exports.createEquityPlan = async (req, res) => {
    try {
        req.body.companyId = req.user?.companyId || req.body.companyId;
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
        const plan = await databaseAdapter.findById('EquityPlan', req.params.id);
        if (!plan) {
            return res.status(404).json({ message: 'Equity plan not found' });
        }
        res.status(200).json(plan);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
};

exports.updateEquityPlan = async (req, res) => {
    try {
        const plan = await databaseAdapter.findByIdAndUpdate('EquityPlan', req.params.id, req.body, { new: true });
        if (!plan) {
            return res.status(404).json({ message: 'Equity plan not found' });
        }
        res.status(200).json(plan);
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
};

exports.deleteEquityPlan = async (req, res) => {
    try {
        const plan = await databaseAdapter.findByIdAndDelete('EquityPlan', req.params.id);
        if (!plan) {
            return res.status(404).json({ message: 'Equity plan not found' });
        }
        res.status(200).json({ message: 'Equity plan deleted' });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
};
