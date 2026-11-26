/**
 * Communication Controller
 * Issue #20: Migrate to ZeroDB via DatabaseAdapter
 */
const databaseAdapter = require('../services/databaseAdapter');
const { parsePagination } = require('../middleware/pagination');

const { resolveTargetCompanyId, isCompanyScopeSatisfied } = require('../middleware/companyScope');

/**
 * Issue #1043: resolve a communication by id and confirm the caller's company
 * owns it.
 *
 * All three by-ID handlers acted on `req.params.id` with no company term, so a
 * caller at any company could read, edit or delete another tenant's
 * communication records — sender, recipient and full message content.
 *
 * Answers 404 for a foreign record, identical to the not-found these handlers
 * already return, so ids cannot be enumerated across tenants.
 */
const resolveOwnedCommunication = async (req, res) => {
    const communication = await databaseAdapter.findById('Communication', req.params.id);

    if (!communication) {
        res.status(404).json({ message: 'Communication not found' });
        return null;
    }

    // One shared decision (#984), which reads the #970 tenancy aliases, denies
    // indeterminable tenancy, and already reflects #1007's narrowing of `admin`.
    if (!isCompanyScopeSatisfied(communication, req.user)) {
        res.status(404).json({ message: 'Communication not found' });
        return null;
    }

    return communication;
};

// Create a new communication
exports.createCommunication = async (req, res) => {
    const { communicationId, MessageType, Sender, Recipient, Timestamp, Content } = req.body;

    // Check if any required field is missing
    if (!communicationId || !MessageType || !Sender || !Recipient || !Timestamp || !Content) {
        return res.status(400).json({ message: 'Invalid communication data' });
    }

    // Issue #1043: this read `req.user?.companyId || req.body.companyId`, which
    // pins the company for a normal caller but FALLS BACK to the client value
    // for one with no company of their own — so a scopeless token could create
    // a communication inside any company it named. Validation above runs first,
    // so a malformed body still answers 400.
    const resolvedCompanyId = resolveTargetCompanyId(req);
    if (!resolvedCompanyId) {
        return res.status(403).json({ message: 'Access denied: no company scope' });
    }

    try {
        const communicationData = {
            communicationId,
            MessageType,
            Sender,
            Recipient,
            Timestamp,
            Content,
            companyId: resolvedCompanyId,
        };

        const savedCommunication = await databaseAdapter.create('Communication', communicationData);
        return res.status(201).json(savedCommunication);
    } catch (error) {
        return res.status(500).json({ message: error.message });
    }
};

// Get all communications
exports.getCommunications = async (req, res) => {
    try {
        const { limit, skip } = parsePagination(req.query);
        // Issue #1043: the filter was applied only when a company resolved, so
        // a scopeless caller built an unconstrained `{}` — which in ZeroDB
        // matches EVERY tenant (#1033). A falsy company must mean "nothing".
        const companyId = resolveTargetCompanyId(req);
        if (!companyId) {
            return res.status(404).json({ message: 'No communications found' });
        }
        const query = { companyId };
        const found = await databaseAdapter.find('Communication', query, { limit, skip });

        // ZeroDB substring-matches string fields, so the filter alone is not a
        // guarantee of an exact match — 'ainative-studio' also matches
        // 'ainative-studio-team' rows (#875). Assert equality on the way out.
        const communications = (found || []).filter(
            (c) => c && String(c.companyId) === String(companyId)
        );
        if (communications.length === 0) {
            return res.status(404).json({ message: 'No communications found' });
        }
        return res.status(200).json(communications);
    } catch (error) {
        return res.status(500).json({ message: error.message });
    }
};

// Get a communication by ID
exports.getCommunicationById = async (req, res) => {
    const { id } = req.params;

    try {
        const communication = await resolveOwnedCommunication(req, res);
        if (!communication) return undefined;

        return res.status(200).json(communication);
    } catch (error) {
        return res.status(500).json({ message: error.message });
    }
};

// Update a communication by ID
exports.updateCommunication = async (req, res) => {
    const { id } = req.params;
    const { communicationId, MessageType, Sender, Recipient, Timestamp, Content } = req.body;

    try {
        // Authorize BEFORE mutating. The old code wrote first and then checked
        // the return value for existence — too late to deny, and dead code
        // besides: databaseAdapter's findByIdAndUpdate returns the raw ZeroDB
        // result, a count object, which is always truthy.
        //
        // Note the update payload is an explicit field list rather than a
        // spread of req.body, so `companyId` was never writable here — unlike
        // #1021's updateTask and #1102's updateTrigger, which were tenancy
        // reassignment primitives. Worth stating so the difference is not read
        // as an oversight.
        const existing = await resolveOwnedCommunication(req, res);
        if (!existing) return undefined;

        const updatedCommunication = await databaseAdapter.findByIdAndUpdate(
            'Communication',
            id,
            { communicationId, MessageType, Sender, Recipient, Timestamp, Content },
            { new: true, runValidators: true }
        );

        return res.status(200).json(updatedCommunication);
    } catch (error) {
        return res.status(500).json({ message: error.message });
    }
};

// Delete a communication by ID
exports.deleteCommunication = async (req, res) => {
    const { id } = req.params;

    try {
        // Same as update: authorize before destroying, and the old existence
        // check was unreachable because the adapter returns a count object.
        // The 404 here is now real.
        const existing = await resolveOwnedCommunication(req, res);
        if (!existing) return undefined;

        await databaseAdapter.findByIdAndDelete('Communication', id);
        return res.status(200).json({ message: 'Communication deleted' });
    } catch (error) {
        return res.status(500).json({ message: error.message });
    }
};
