/**
 * Form 3921 Model
 * Feature: Issue #71 - IRS Form 3921 Generation
 * Form 3921: Exercise of an Incentive Stock Option Under Section 422(b)
 * Migrated: ZeroDB Migration - Issue #175
 */
const { createModel } = require('./base/ZeroDBModel');
const { v4: uuidv4 } = require('uuid');
const { numericField } = require('../utils/numericField');

// Status constants
const FORM_STATUSES = ['draft', 'pending_review', 'approved', 'filed', 'corrected', 'voided'];
const FILING_METHODS = ['electronic', 'paper'];

// Schema definition (for documentation)
const schema = {
    _id: { type: 'string', required: true },
    formId: { type: 'string', unique: true },
    taxYear: { type: 'number', required: true, min: 2020 },
    companyId: { type: 'string', required: true },
    transferor: {
        name: { type: 'string', required: true },
        ein: { type: 'string', required: true },
        address: {
            street: { type: 'string', required: true },
            city: { type: 'string', required: true },
            state: { type: 'string', required: true },
            zipCode: { type: 'string', required: true },
            country: { type: 'string', default: 'US' }
        },
        telephone: { type: 'string' }
    },
    employeeId: { type: 'string', required: true },
    transferee: {
        name: { type: 'string', required: true },
        ssn: { type: 'string', required: true },
        address: {
            street: { type: 'string', required: true },
            city: { type: 'string', required: true },
            state: { type: 'string', required: true },
            zipCode: { type: 'string', required: true },
            country: { type: 'string', default: 'US' }
        },
        accountNumber: { type: 'string' }
    },
    exerciseDetails: {
        grantDate: { type: 'date', required: true },
        exerciseDate: { type: 'date', required: true },
        exercisePrice: { type: 'number', required: true, min: 0 },
        fmvOnExercise: { type: 'number', required: true, min: 0 },
        sharesTransferred: { type: 'number', required: true, min: 1 }
    },
    calculations: {
        totalExerciseCost: { type: 'number' },
        totalFMVAtExercise: { type: 'number' },
        bargainElement: { type: 'number' },
        amtPreference: { type: 'number' }
    },
    optionGrantId: { type: 'string' },
    optionExerciseId: { type: 'string' },
    status: { type: 'string', enum: FORM_STATUSES, default: 'draft' },
    filing: {
        filedDate: { type: 'date' },
        filedBy: { type: 'string' },
        confirmationNumber: { type: 'string' },
        method: { type: 'string', enum: FILING_METHODS }
    },
    isCorrection: { type: 'boolean', default: false },
    correctedFormId: { type: 'string' },
    correctionReason: { type: 'string' },
    copies: {
        copyAFiled: { type: 'boolean', default: false },
        copyBProvided: { type: 'boolean', default: false },
        copy1Filed: { type: 'boolean', default: false },
        copyCSent: { type: 'boolean', default: false }
    },
    createdBy: { type: 'string', required: true },
    updatedBy: { type: 'string' },
    approvedBy: { type: 'string' },
    approvedAt: { type: 'date' },
    notes: { type: 'string' },
    metadata: { type: 'object', default: {} },
    createdAt: { type: 'date' },
    updatedAt: { type: 'date' }
};

/**
 * Issue #1978: decide ABSENCE by shape, then coerce — never one combined step.
 *
 * Returns `null` for a field that is absent, and THROWS for one that is
 * present but not a usable amount. A genuine 0 (number `0`, `'0'`, `'0.00'`)
 * returns 0, which is the case a truthiness check would get wrong.
 *
 * WHY NOT A BARE `numericField`. Its fallback is 0 and `Number(null)`,
 * `Number('')`, `Number('   ')` and `Number([])` are all a **finite 0**, so the
 * finite check inside it never fires for them — see `utils/numericField.js`'s
 * own header, and #1809/#1779/#1952. On this form a 0 `fmvOnExercise` yields
 * `bargainElement: 0` and `amtPreference: 0`: a CONFIDENT $0 of Alternative
 * Minimum Tax preference on a filed federal information return. `null` is
 * visibly missing; `$0` is believed. So the coercion alone would make this
 * worse, not better.
 *
 * Measured in tests/security/form3921FmvAvailability.test.js, which fails if
 * this gate is collapsed into the coercion — that collapse reads as a tidy-up
 * in a diff, which is exactly why the test names the trap.
 *
 * @param {*} value - a stored exercise-detail field
 * @returns {number|null} a finite number, or null when the field is absent
 * @throws {Error} when the field is present but cannot be read as an amount
 */
const amountOrNull = (value, label) => {
    const absent = value === undefined
        || value === null
        || (typeof value === 'string' && value.trim() === '');
    if (absent) return null;

    // Only a number or a non-blank string is a plausible stored amount. ZeroDB
    // returns numerics as STRINGS for real rows (#1220) and the schema's
    // declared `type: 'number'` is never enforced (#1189), so the string form
    // is the NORMAL case here, not the exception. An array, object or boolean
    // is refused by shape rather than coerced: `Number([])` is 0 and
    // `Number(false)` is 0, so letting them reach the coercion would put that
    // same believed $0 on the return.
    const usableShape = typeof value === 'number' || typeof value === 'string';
    const n = usableShape ? numericField(value, null) : null;
    if (n === null) {
        throw new Error(
            `Form 3921 ${label} is not a usable amount: ${JSON.stringify(value)}`
        );
    }
    return n;
};

/**
 * Issue #1978: compute the filed figures, or refuse to compute them.
 *
 * Every expression below uses `*` or `-`, which coerce — so the all-string
 * ZeroDB row always computed correctly and a sweep for the concatenation
 * family (#1811/#1892/#1946/#1949) read this file as clean. The defect was the
 * ABSENT and PRESENT-BUT-UNPARSEABLE paths, which produced `NaN` in
 * `totalFMVAtExercise`, `bargainElement` and `amtPreference` while
 * `totalExerciseCost` beside them stayed correct, because it does not read
 * `fmvOnExercise`. A partially correct form is harder to spot than a wholly
 * broken one.
 *
 * `Math.max(0, …)` below reads as the guard on `amtPreference` and is not one:
 * `Math.max(0, NaN)` is `NaN`. It is kept because the non-negative floor is
 * the correct tax rule, but it is no longer load-bearing for validity.
 *
 * `NaN` serialises as `null` through `JSON.stringify`, so the old behaviour put
 * missing numbers on a filed return — `amtPreference` is the figure a
 * taxpayer's AMT liability is computed from, and `bargainElement` is the
 * ordinary-income figure on the same form. A form that cannot be computed is
 * refused loudly here rather than generated with holes or with zeros.
 */
const calculateFormValues = (exerciseDetails) => {
    if (!exerciseDetails || typeof exerciseDetails !== 'object') {
        throw new Error('Form 3921 exerciseDetails is required to compute form values');
    }

    const fields = { exercisePrice: null, fmvOnExercise: null, sharesTransferred: null };
    const missing = [];
    for (const label of Object.keys(fields)) {
        // A present-but-unparseable value throws from here with its own name.
        const value = amountOrNull(exerciseDetails[label], label);
        if (value === null) {
            missing.push(label);
        }
        fields[label] = value;
    }
    if (missing.length > 0) {
        throw new Error(
            `Form 3921 cannot be computed: ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} missing`
        );
    }

    const { exercisePrice, fmvOnExercise, sharesTransferred } = fields;
    const totalSpread = (fmvOnExercise - exercisePrice) * sharesTransferred;

    return {
        totalExerciseCost: exercisePrice * sharesTransferred,
        totalFMVAtExercise: fmvOnExercise * sharesTransferred,
        bargainElement: totalSpread,
        // The non-negative floor is the correct rule for the AMT preference,
        // while `bargainElement` above keeps the true (possibly negative)
        // spread as the ordinary-income figure.
        amtPreference: Math.max(0, totalSpread)
    };
};

/**
 * Calculate spread per share (virtual).
 *
 * Issue #1978: this read the same two fields with a bare `-` and reported
 * `NaN` for an absent or unparseable one. Unlike `calculateFormValues` it must
 * NOT throw: it runs from `toJSON` on every read, so one corrupted row would
 * 500 a whole list endpoint. It returns `null` — unavailable, and visibly so —
 * rather than fabricating a number, and still returns a genuine 0 as 0.
 */
const getSpreadPerShare = (doc) => {
    if (!doc || !doc.exerciseDetails) return 0;

    let fmv;
    let price;
    try {
        fmv = amountOrNull(doc.exerciseDetails.fmvOnExercise, 'fmvOnExercise');
        price = amountOrNull(doc.exerciseDetails.exercisePrice, 'exercisePrice');
    } catch {
        // Present but unparseable: unavailable, not a number.
        return null;
    }
    if (fmv === null || price === null) return null;

    return fmv - price;
};

// Create base model
const baseModel = createModel('form3921', schema);

// Extended model with custom methods
const Form3921 = {
    ...baseModel,

    // Expose constants
    FORM_STATUSES,
    FILING_METHODS,

    // Issue #1978: exposed so the filed-figure arithmetic is directly
    // assertable. It is the function that decides what goes on an IRS return,
    // and it was previously only reachable through `create`/`findOneAndUpdate`,
    // which meant the NaN could only be observed after a write.
    calculateFormValues,

    /**
     * Create a new Form 3921 with auto-generated ID and calculations
     * @param {Object} data - Form data
     * @returns {Object} Created form
     */
    async create(data) {
        const formId = data.formId || `f3921_${uuidv4()}`;

        // Calculate values from exercise details
        const calculations = calculateFormValues(data.exerciseDetails);

        // Prepare document
        const formData = {
            ...data,
            formId,
            calculations,
            status: data.status || 'draft',
            isCorrection: data.isCorrection || false,
            copies: data.copies || {
                copyAFiled: false,
                copyBProvided: false,
                copy1Filed: false,
                copyCSent: false
            },
            metadata: data.metadata || {},
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
        };

        return baseModel.create(formData);
    },

    /**
     * Update a form and recalculate values if needed
     * @param {Object} query - Query filter
     * @param {Object} update - Update data
     * @param {Object} options - Update options
     * @returns {Object} Update result
     */
    async findOneAndUpdate(query, update, options = {}) {
        const updateData = update.$set || update;

        // Recalculate if exercise details changed
        if (updateData.exerciseDetails) {
            const existingDoc = await baseModel.findOne(query);
            if (existingDoc) {
                const mergedExerciseDetails = {
                    ...existingDoc.exerciseDetails,
                    ...updateData.exerciseDetails
                };
                updateData.calculations = calculateFormValues(mergedExerciseDetails);
            }
        }

        updateData.updatedAt = new Date().toISOString();

        return baseModel.findOneAndUpdate(query, { $set: updateData }, options);
    },

    /**
     * Approve a form
     * @param {string} formId - Form ID or _id
     * @param {string} userId - Approving user ID
     * @returns {Object} Updated form
     */
    async approve(formId, userId) {
        const doc = await baseModel.findOne({ $or: [{ _id: formId }, { formId }] });

        if (!doc) {
            throw new Error('Form not found');
        }

        if (doc.status !== 'pending_review') {
            throw new Error('Form must be in pending_review status to approve');
        }

        const updateData = {
            status: 'approved',
            approvedBy: userId,
            approvedAt: new Date().toISOString(),
            updatedBy: userId,
            updatedAt: new Date().toISOString()
        };

        await baseModel.updateOne({ _id: doc._id }, { $set: updateData });

        return { ...doc, ...updateData };
    },

    /**
     * Mark a form as filed
     * @param {string} formId - Form ID or _id
     * @param {string} userId - Filing user ID
     * @param {Object} filingData - Filing details
     * @returns {Object} Updated form
     */
    async markFiled(formId, userId, filingData = {}) {
        const doc = await baseModel.findOne({ $or: [{ _id: formId }, { formId }] });

        if (!doc) {
            throw new Error('Form not found');
        }

        if (doc.status !== 'approved') {
            throw new Error('Form must be approved before filing');
        }

        const updateData = {
            status: 'filed',
            filing: {
                filedDate: new Date().toISOString(),
                filedBy: userId,
                ...filingData
            },
            updatedBy: userId,
            updatedAt: new Date().toISOString()
        };

        await baseModel.updateOne({ _id: doc._id }, { $set: updateData });

        return { ...doc, ...updateData };
    },

    /**
     * Create a correction for an existing form
     * @param {string} formId - Original form ID or _id
     * @param {string} userId - User creating correction
     * @param {string} correctionReason - Reason for correction
     * @returns {Object} New correction form
     */
    async createCorrection(formId, userId, correctionReason) {
        const originalDoc = await baseModel.findOne({ $or: [{ _id: formId }, { formId }] });

        if (!originalDoc) {
            throw new Error('Original form not found');
        }

        // Create correction document
        const correctionData = {
            ...originalDoc,
            _id: undefined,
            formId: `f3921_${uuidv4()}`,
            status: 'draft',
            isCorrection: true,
            correctedFormId: originalDoc._id,
            correctionReason,
            createdBy: userId,
            updatedBy: null,
            approvedBy: null,
            approvedAt: null,
            filing: {},
            copies: {
                copyAFiled: false,
                copyBProvided: false,
                copy1Filed: false,
                copyCSent: false
            },
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
        };

        const correction = await baseModel.create(correctionData);

        // Mark original as corrected
        await baseModel.updateOne(
            { _id: originalDoc._id },
            {
                $set: {
                    status: 'corrected',
                    updatedBy: userId,
                    updatedAt: new Date().toISOString()
                }
            }
        );

        return correction;
    },

    /**
     * Find forms by company and tax year
     * @param {string} companyId - Company ID
     * @param {number} taxYear - Tax year
     * @returns {Array} Forms matching criteria
     */
    async findByCompanyAndYear(companyId, taxYear) {
        const results = await baseModel.find({ companyId, taxYear });
        return results.sort((a, b) => {
            const nameA = a.transferee?.name || '';
            const nameB = b.transferee?.name || '';
            return nameA.localeCompare(nameB);
        });
    },

    /**
     * Issue #1763: every Form 3921 filed for one ISO exercise.
     *
     * The invariant is "at most one", so this normally returns 0 or 1 rows —
     * but it deliberately returns an ARRAY, because the whole reason it exists
     * is that duplicates were reachable and some may already be stored. A
     * `findOne` here would hide exactly the rows this is for.
     *
     * Before this, `Form3921` could only be looked up by company+year or
     * employee+year, so a duplicate was unreachable from the exercise it
     * reported: the exercise records ONE `form3921Id`, leaving the second row
     * referenced by nothing and invisible to the guard meant to prevent it.
     *
     * `optionExerciseId` is the exercise's BUSINESS id
     * (`exerciseRequest.exerciseRequestId`) — the link #1700 fixed when it was
     * being written as `_id`, which is `undefined` on a ZeroDB row. So no
     * schema change was needed for this; the data was already stored and
     * simply never read.
     *
     * @param {string} optionExerciseId - the exercise's exerciseRequestId
     * @returns {Array} every form row filed against that exercise
     */
    async findByExercise(optionExerciseId) {
        // A falsy id must match NOTHING rather than scanning the table. An
        // `undefined` term serialises away and matches every row (#1033), and
        // on this table that would report another tenant's filing as this
        // exercise's.
        if (!optionExerciseId) return [];

        const results = await baseModel.find({ optionExerciseId });
        // #979: ZeroDB substring-matches string fields, so the filter alone is
        // not the boundary — an exercise id that is a prefix of another's
        // would pull in its forms.
        return (Array.isArray(results) ? results : []).filter(
            (r) => String(r?.optionExerciseId ?? '') === String(optionExerciseId)
        );
    },

    /**
     * Find forms by employee and tax year
     * @param {string} employeeId - Employee ID
     * @param {number} taxYear - Tax year
     * @returns {Array} Forms matching criteria
     */
    async findByEmployeeAndYear(employeeId, taxYear) {
        const results = await baseModel.find({ employeeId, taxYear });
        return results.sort((a, b) => {
            const dateA = new Date(a.exerciseDetails?.exerciseDate || 0);
            const dateB = new Date(b.exerciseDetails?.exerciseDate || 0);
            return dateA - dateB;
        });
    },

    /**
     * Get forms pending filing
     * @param {string} companyId - Company ID
     * @param {number} taxYear - Tax year
     * @returns {Array} Approved forms awaiting filing
     */
    async getPendingFiling(companyId, taxYear) {
        return baseModel.find({
            companyId,
            taxYear,
            status: 'approved'
        });
    },

    /**
     * Get filing summary for a company and year
     * @param {string} companyId - Company ID
     * @param {number} taxYear - Tax year
     * @returns {Object} Filing summary statistics
     */
    async getFilingSummary(companyId, taxYear) {
        const forms = await baseModel.find({ companyId, taxYear });

        const byStatus = {};
        let totalBargainElement = 0;
        let totalShares = 0;
        // Issue #1978: rows written BEFORE this fix can carry a NaN-as-`null`
        // bargainElement, and #1409 means no live read is available to confirm
        // whether any do, so no migration is guessed here.
        let unavailableBargainElementCount = 0;
        const employeeIds = new Set();

        for (const form of forms) {
            byStatus[form.status] = (byStatus[form.status] || 0) + 1;

            // Issue #1978: was `form.calculations?.bargainElement || 0`, which
            // had two defects at once. A STRING bargainElement — the normal
            // ZeroDB read shape (#1220) — made `+=` CONCATENATE, the
            // #1811/#1892 family. And `||` turned a corrupted `null`/`NaN` row
            // into a silent 0, quietly understating a company's total reported
            // ordinary income rather than admitting the total is not
            // trustworthy.
            const bargain = form.calculations?.bargainElement;
            const bargainIsAbsent = bargain === undefined
                || bargain === null
                || (typeof bargain === 'string' && bargain.trim() === '');
            if (bargainIsAbsent) {
                unavailableBargainElementCount += 1;
            } else {
                totalBargainElement += numericField(bargain, 0);
            }

            totalShares += numericField(form.exerciseDetails?.sharesTransferred, 0);

            if (form.employeeId) {
                employeeIds.add(form.employeeId);
            }
        }

        return {
            total: forms.length,
            byStatus,
            // A total computed over rows with holes in it is not a total. Say
            // so, rather than reporting a confident sum that is short by an
            // unknown amount — the caller can act on `null` and cannot act on
            // a number that merely looks low.
            totalBargainElement: unavailableBargainElementCount > 0 ? null : totalBargainElement,
            unavailableBargainElementCount,
            totalShares,
            employeeCount: employeeIds.size
        };
    },

    /**
     * Get spread per share (virtual property)
     * @param {Object} doc - Form document
     * @returns {number} Spread per share
     */
    getSpreadPerShare(doc) {
        return getSpreadPerShare(doc);
    },

    /**
     * Transform document for JSON response with virtuals
     * @param {Object} doc - Document to transform
     * @returns {Object} Transformed document
     */
    toJSON(doc) {
        if (!doc) return null;
        return {
            ...doc,
            spreadPerShare: getSpreadPerShare(doc),
            isQualifyingDisposition: null // Can only be determined at sale time
        };
    }
};

module.exports = Form3921;
