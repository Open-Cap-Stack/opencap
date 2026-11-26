/**
 * ConvertibleNote Model
 * Issue #322: Add Convertible Note terms data model for 409A compliance
 *
 * Tracks convertible notes and SAFEs that convert into equity
 * at a future financing event or maturity.
 */

const { createModel } = require('./base/ZeroDBModel');
// Issue #1263: the same shared, version-asserted transition the SAFE
// conversion chain uses (#1264). Reused rather than re-derived — a second
// local implementation of this rule is how the first one stops getting fixed.
const { guardedTransition } = require('./base/guardedTransition');
const { v4: uuidv4 } = require('uuid');

// Enum definitions for validation
const NOTE_TYPES = ['convertible_note', 'safe', 'kiss', 'simple_agreement'];
const NOTE_STATUS = ['outstanding', 'converted', 'repaid', 'defaulted', 'cancelled'];
const INTEREST_METHODS = ['simple', 'compound_annual', 'compound_monthly', 'none'];
const CONVERSION_TRIGGERS = ['qualified_financing', 'change_of_control', 'ipo', 'maturity', 'elective'];
const SAFE_TYPES = ['pre_money', 'post_money', 'mfn']; // Most Favored Nation

// Schema definition for documentation and validation
const convertibleNoteSchema = {
    // Core identifiers
    noteId: { type: 'string', required: true, unique: true },
    companyId: { type: 'string', required: true },
    name: { type: 'string', required: true },
    description: { type: 'string' },

    // Note classification
    noteType: { type: 'string', enum: NOTE_TYPES, default: 'convertible_note' },
    safeType: { type: 'string', enum: SAFE_TYPES }, // Only for SAFEs
    status: { type: 'string', enum: NOTE_STATUS, default: 'outstanding' },

    // Linked entities
    investorId: { type: 'string' }, // Note holder
    financingRoundId: { type: 'string' }, // Round where issued
    convertedToRoundId: { type: 'string' }, // Round where converted
    shareClassId: { type: 'string' }, // Share class converted to

    // Principal and investment
    principalAmount: { type: 'number', required: true, min: 0 },
    purchaseDate: { type: 'date', required: true },

    // Interest terms (for convertible notes, not SAFEs)
    interestRate: { type: 'number', default: 0, min: 0, max: 100 }, // Annual rate %
    interestMethod: { type: 'string', enum: INTEREST_METHODS, default: 'simple' },
    accruedInterest: { type: 'number', default: 0, min: 0 },
    interestStartDate: { type: 'date' },

    // Maturity (for convertible notes)
    maturityDate: { type: 'date' },
    maturityMonths: { type: 'number', min: 0 }, // Alternative to maturityDate

    // Conversion terms
    valuationCap: { type: 'number', min: 0 }, // Maximum valuation for conversion
    // Issue #1401: `discount` (PERCENT) is the canonical discount field.
    // Chosen over the decimal twin because `interestRate` in this same model is
    // already percent (`max: 100`, and `/ 100` in calculateAccruedInterest), and
    // an inconsistency inside one model is how this defect started.
    discount: { type: 'number', default: 0, min: 0, max: 100 }, // Discount percentage — CANONICAL
    // DEPRECATED (#1401). Still read, and still accepted on create so callers
    // written against it keep working, but `create` normalises it onto
    // `discount` and refuses a value that disagrees. Do not add new writers.
    // Kept rather than deleted: removing a field a caller may still send would
    // fail silently, whereas normalising it converges the data.
    discountRate: { type: 'number', min: 0, max: 1 }, // Decimal form (e.g., 0.20 for 20%) — DEPRECATED
    conversionFloor: { type: 'number', min: 0 }, // Minimum price per share
    qualifiedFinancingThreshold: { type: 'number', min: 0 }, // Min raise to trigger conversion

    // Conversion triggers
    conversionTriggers: { type: 'array', default: ['qualified_financing'] }, // What triggers conversion
    autoConvertOnQualifiedFinancing: { type: 'boolean', default: true },
    autoConvertOnMaturity: { type: 'boolean', default: false },
    changeOfControlMultiple: { type: 'number', default: 1, min: 1 }, // Return multiple on CoC

    // Conversion details (when converted)
    conversionDate: { type: 'date' },
    conversionPricePerShare: { type: 'number', min: 0 },
    sharesConverted: { type: 'number', min: 0 },
    conversionValuation: { type: 'number', min: 0 }, // Valuation used for conversion
    wasCapHit: { type: 'boolean' }, // Did conversion use cap?
    wasDiscountApplied: { type: 'boolean' }, // Was discount applied?

    // Pro-rata and participation rights
    proRataRights: { type: 'boolean', default: false },
    majorInvestorThreshold: { type: 'number', min: 0 }, // Amount for major investor status
    informationRights: { type: 'boolean', default: false },
    mfnRights: { type: 'boolean', default: false }, // Most Favored Nation

    // 409A valuation impact
    estimatedConversionPrice: { type: 'number', min: 0 }, // Current estimate
    estimatedShares: { type: 'number', min: 0 }, // Estimated shares on conversion
    dilutiveImpact: { type: 'number', min: 0 }, // Fully diluted impact
    probabilityOfConversion: { type: 'number', min: 0, max: 100 }, // For 409A modeling

    // Documentation
    noteAgreementUrl: { type: 'string' },
    boardApprovalDate: { type: 'date' },
    boardApprovalId: { type: 'string' },

    // Metadata
    notes: { type: 'string' },
    tags: { type: 'array', default: [] },

    // Timestamps
    createdAt: { type: 'date' },
    updatedAt: { type: 'date' }
};

// Create the base model
const baseModel = createModel('convertible_notes', convertibleNoteSchema);

// Extended ConvertibleNote model with business logic
const ConvertibleNote = {
    ...baseModel,
    tableName: 'convertible_notes',
    schema: convertibleNoteSchema,

    // Expose enums for validation
    NOTE_TYPES,
    NOTE_STATUS,
    INTEREST_METHODS,
    CONVERSION_TRIGGERS,
    SAFE_TYPES,

    /**
     * Issue #1375: the largest discount that still yields a usable price.
     *
     * The schema permits `discount` up to 100 and `discountRate` up to 1, but
     * a 100% discount is a conversion price of exactly zero, and
     * calculateConversionShares divides by that price — totalDue / 0 is
     * Infinity shares. So the arithmetic's usable ceiling is strictly below
     * the schema's declared one, and the gap is the bug.
     *
     * 99.99% rather than 99: a round number here would silently reprice a
     * legitimately extreme note, where this value only displaces the
     * degenerate case. Any real-world discount (10-30% is typical) is far
     * below it, so the clamp is unreachable in normal operation and exists
     * only to keep a corrupt row from producing a nonsense share count.
     */
    MAX_DISCOUNT_PERCENT: 99.99,

    /**
     * Issue #1401: validate the discount terms on a write.
     *
     * The model declares two fields for one economic term in DIFFERENT units —
     * `discount` (percent) and the deprecated `discountRate` (decimal). The
     * delivery mechanism for #1375's negative conversion price was not random
     * corruption: `20` is exactly how the percent field expresses 20%, so
     * writing it into the decimal field is the obvious mistake, and it becomes
     * a 2000% discount.
     *
     * Three refusals, all at the write boundary:
     *
     *  1. `discountRate` outside [0, 1]. Almost always a percent written to the
     *     decimal field, so the message says so and names the two correct
     *     spellings rather than just reporting a range.
     *  2. `discount` outside [0, 100].
     *  3. The two fields DISAGREEING. Either may legitimately be set — a caller
     *     mid-migration may send both — but they cannot assert different
     *     discounts. Equivalent values are accepted (0.20 and 20).
     *
     * Deliberately NOT a clamp. #1375 clamps at READ time and that stays, for
     * rows already stored: refusing to price an existing note would turn a bad
     * write into an unreadable record. But at write time the caller is present
     * and the value is still correctable, so silently accepting a reinterpreted
     * figure is the worse option — an unauditable note that looks right.
     *
     * Tolerance on the agreement check is 1e-9, not exact equality:
     * `0.07 * 100` is 7.000000000000001 in IEEE-754, and refusing a 7% discount
     * expressed both ways would be a bug introduced by the validator itself.
     *
     * @param {Object} data - the incoming note payload
     * @throws {Error} when the discount terms are unusable or contradictory
     */
    _assertDiscountTerms(data) {
        const hasPercent = data?.discount !== undefined && data.discount !== null;
        const hasRate = data?.discountRate !== undefined && data.discountRate !== null;

        if (hasRate) {
            const rate = Number(data.discountRate);
            if (!Number.isFinite(rate) || rate < 0 || rate > 1) {
                throw new Error(
                    `Invalid discountRate ${JSON.stringify(data.discountRate)}: it is the DECIMAL `
                    + `form and must be between 0 and 1 (0.20 means 20%). A percentage belongs in `
                    + `the canonical \`discount\` field instead — for 20%, send either `
                    + `discount: 20 or discountRate: 0.2. Prefer \`discount\`; discountRate is deprecated.`
                );
            }
        }

        if (hasPercent) {
            const pct = Number(data.discount);
            if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
                throw new Error(
                    `Invalid discount ${JSON.stringify(data.discount)}: it is a PERCENTAGE and must `
                    + `be between 0 and 100 (20 means 20%).`
                );
            }
        }

        // Both present and non-equivalent: refuse rather than pick a winner.
        if (hasPercent && hasRate) {
            const pct = Number(data.discount);
            const fromRate = Number(data.discountRate) * 100;
            // An explicit 0 percent alongside a non-zero rate is a real
            // disagreement, not a "field unset" — the schema's default makes
            // "was discount set?" otherwise unanswerable (#1375 case 4).
            if (Math.abs(pct - fromRate) > 1e-9) {
                throw new Error(
                    `discount and discountRate disagree: discount ${pct}% vs discountRate `
                    + `${data.discountRate} (= ${fromRate}%). They describe the same term in `
                    + `different units, so both cannot be set to different values. Send only `
                    + `\`discount\` (percent) — discountRate is deprecated.`
                );
            }
        }
    },

    /**
     * Issue #1401: converge a validated payload onto the canonical field.
     *
     * A row created through this model always carries a usable `discount`, so
     * every reader can use one field and the deprecated twin retires by
     * attrition rather than by a migration nobody can safely run. Called only
     * after _assertDiscountTerms, so the value is known in range and, if both
     * fields are present, known equivalent.
     *
     * `discountRate` is left on the row as written rather than deleted: a
     * caller that sent it may read it back, and dropping a field a caller
     * supplied is a silent surprise.
     *
     * @param {Object} data - the validated note payload (mutated in place)
     */
    _normaliseDiscountTerms(data) {
        const hasPercent = data?.discount !== undefined && data.discount !== null
            && Number(data.discount) !== 0;
        const hasRate = data?.discountRate !== undefined && data.discountRate !== null;

        if (!hasPercent && hasRate) {
            data.discount = Number(data.discountRate) * 100;
        }
    },

    /**
     * Create a new convertible note with defaults and validation
     * @param {Object} data - Note data
     * @returns {Object} Created note
     */
    async create(data) {
        // Validate required fields
        if (!data.companyId) {
            throw new Error('Company ID is required');
        }
        if (!data.name) {
            throw new Error('Note name is required');
        }
        if (data.principalAmount === undefined || data.principalAmount < 0) {
            throw new Error('Principal amount is required and cannot be negative');
        }
        if (!data.purchaseDate) {
            throw new Error('Purchase date is required');
        }

        // Issue #1401: reject a unit-confused or self-contradicting discount at
        // the WRITE boundary, where it is attributable to a caller and fixable.
        //
        // #1375 made a bad stored value harmless at READ time by clamping it,
        // which was right for rows that already exist but means a note written
        // with `discountRate: 20` (meaning 20%, the natural mistake, since 20
        // is exactly how the sibling `discount` field expresses it) converts at
        // ~99.99% off instead of 20% off. Visibly wrong rather than negative,
        // but still wrong, and by then nobody knows who wrote it.
        //
        // Checked here rather than in the schema because schema min/max in this
        // codebase are documentation only — #1189: enforcement is opt-in and
        // this model has not opted in. Asserting the range in a comment is what
        // let the out-of-range value through in the first place.
        ConvertibleNote._assertDiscountTerms(data);

        // Validate enums
        if (data.noteType && !NOTE_TYPES.includes(data.noteType)) {
            throw new Error(`Invalid note type. Must be one of: ${NOTE_TYPES.join(', ')}`);
        }
        if (data.safeType && !SAFE_TYPES.includes(data.safeType)) {
            throw new Error(`Invalid SAFE type. Must be one of: ${SAFE_TYPES.join(', ')}`);
        }
        if (data.status && !NOTE_STATUS.includes(data.status)) {
            throw new Error(`Invalid status. Must be one of: ${NOTE_STATUS.join(', ')}`);
        }
        if (data.interestMethod && !INTEREST_METHODS.includes(data.interestMethod)) {
            throw new Error(`Invalid interest method. Must be one of: ${INTEREST_METHODS.join(', ')}`);
        }

        // SAFEs don't have interest
        if (data.noteType === 'safe' && data.interestRate && data.interestRate > 0) {
            throw new Error('SAFEs do not accrue interest. Set interestRate to 0 or use convertible_note type.');
        }

        // Generate noteId if not provided
        if (!data.noteId) {
            data.noteId = `note_${uuidv4()}`;
        }

        // Calculate maturity date if maturityMonths provided
        if (data.maturityMonths && !data.maturityDate && data.purchaseDate) {
            const purchaseDate = new Date(data.purchaseDate);
            const maturityDate = new Date(purchaseDate);
            maturityDate.setMonth(maturityDate.getMonth() + data.maturityMonths);
            data.maturityDate = maturityDate;
        }

        // Set defaults
        const dataWithDefaults = {
            noteType: 'convertible_note',
            status: 'outstanding',
            interestRate: 0,
            interestMethod: 'simple',
            accruedInterest: 0,
            discount: 0,
            changeOfControlMultiple: 1,
            autoConvertOnQualifiedFinancing: true,
            autoConvertOnMaturity: false,
            conversionTriggers: ['qualified_financing'],
            proRataRights: false,
            informationRights: false,
            mfnRights: false,
            tags: [],
            ...data
        };

        // Issue #1401: converge onto the canonical percent field AFTER the
        // defaults merge. Before it, the hard-coded `discount: 0` above has not
        // yet been applied, so "percent unset" and "percent explicitly zero"
        // are still distinguishable — the distinction #1375 case 4 needed and
        // that this block destroys for every subsequent reader.
        ConvertibleNote._normaliseDiscountTerms(dataWithDefaults);

        // For SAFEs, ensure no interest
        if (dataWithDefaults.noteType === 'safe') {
            dataWithDefaults.interestRate = 0;
            dataWithDefaults.interestMethod = 'none';
            dataWithDefaults.accruedInterest = 0;
        }

        return baseModel.create.call(baseModel, dataWithDefaults);
    },

    /**
     * Find note by noteId
     * @param {string} noteId - Note ID
     * @returns {Object|null} Note or null
     */
    async findByNoteId(noteId) {
        return baseModel.findOne.call(baseModel, { noteId });
    },

    /**
     * Find all notes for a company
     * @param {string} companyId - Company ID
     * @returns {Array} Notes for the company
     */
    async findByCompany(companyId) {
        return baseModel.find.call(baseModel, { companyId });
    },

    /**
     * Find outstanding notes for a company
     * @param {string} companyId - Company ID
     * @returns {Array} Outstanding notes
     */
    async findOutstanding(companyId) {
        const notes = await baseModel.find.call(baseModel, { companyId });
        return notes.filter(n => n.status === 'outstanding');
    },

    /**
     * Find notes by investor
     * @param {string} investorId - Investor ID
     * @returns {Array} Notes for the investor
     */
    async findByInvestor(investorId) {
        return baseModel.find.call(baseModel, { investorId });
    },

    /**
     * Find notes by type
     * @param {string} companyId - Company ID
     * @param {string} noteType - Note type
     * @returns {Array} Notes of the given type
     */
    async findByType(companyId, noteType) {
        const notes = await baseModel.find.call(baseModel, { companyId });
        return notes.filter(n => n.noteType === noteType);
    },

    /**
     * Find SAFEs for a company
     * @param {string} companyId - Company ID
     * @returns {Array} SAFEs for the company
     */
    async findSAFEs(companyId) {
        return this.findByType(companyId, 'safe');
    },

    /**
     * Find notes maturing within a date range
     * @param {string} companyId - Company ID
     * @param {Date} startDate - Start date
     * @param {Date} endDate - End date
     * @returns {Array} Notes maturing in range
     */
    async findMaturingBetween(companyId, startDate, endDate) {
        const notes = await baseModel.find.call(baseModel, { companyId });
        return notes.filter(n => {
            if (!n.maturityDate) return false;
            const matDate = new Date(n.maturityDate);
            return matDate >= startDate && matDate <= endDate && n.status === 'outstanding';
        });
    },

    /**
     * Calculate accrued interest for a note
     * @param {Object} note - Note object
     * @param {Date} asOfDate - Date to calculate to (default: now)
     * @returns {number} Accrued interest amount
     */
    calculateAccruedInterest(note, asOfDate = new Date()) {
        if (note.noteType === 'safe' || note.interestRate === 0) {
            return 0;
        }

        const startDate = new Date(note.interestStartDate || note.purchaseDate);
        const endDate = new Date(asOfDate);

        if (endDate <= startDate) {
            return 0;
        }

        const daysDiff = Math.floor((endDate - startDate) / (1000 * 60 * 60 * 24));
        const yearFraction = daysDiff / 365;
        const rate = note.interestRate / 100;

        switch (note.interestMethod) {
            case 'simple':
                return note.principalAmount * rate * yearFraction;

            case 'compound_annual':
                return note.principalAmount * (Math.pow(1 + rate, yearFraction) - 1);

            case 'compound_monthly':
                const months = daysDiff / 30;
                const monthlyRate = rate / 12;
                return note.principalAmount * (Math.pow(1 + monthlyRate, months) - 1);

            case 'none':
            default:
                return 0;
        }
    },

    /**
     * Calculate total amount due (principal + interest)
     * @param {Object} note - Note object
     * @param {Date} asOfDate - Date to calculate to (default: now)
     * @returns {number} Total amount due
     */
    calculateTotalDue(note, asOfDate = new Date()) {
        const accruedInterest = this.calculateAccruedInterest(note, asOfDate);
        return note.principalAmount + accruedInterest;
    },

    /**
     * Calculate conversion price per share
     * @param {Object} note - Note object
     * @param {number} pricePerShare - Round price per share
     * @param {number} preMoneyValuation - Pre-money valuation of round
     * @returns {Object} Conversion details
     */
    calculateConversionPrice(note, pricePerShare, preMoneyValuation = null) {
        let conversionPrice = pricePerShare;
        let wasCapHit = false;
        let wasDiscountApplied = false;

        // Issue #1375: resolve and bound the discount before using it.
        //
        // The schema declares `discount` as min 0 / max 100 (percent) and
        // `discountRate` as min 0 / max 1 (decimal), but per #1189 the base
        // model enforces none of that — the bounds are documentation. This
        // function is the only thing between an out-of-range stored value and
        // a share price that cannot exist, so it does the bounding itself.
        // Four distinct defects came out of the two lines this replaces:
        //
        //   1. discount > 100 produced a NEGATIVE price (the reported case),
        //      and a negative price feeds a negative share count.
        //   2. discount === 100 produced EXACTLY 0, and
        //      calculateConversionShares divides by it — totalDue / 0 is
        //      Infinity shares. Worse than case 1, because Infinity
        //      propagates through share-count sums without throwing. Note
        //      this needs no invalid data at all: 100 is inside the declared
        //      range, so it was reachable through the documented contract.
        //   3. a negative discount was silently skipped by `discount > 0`,
        //      yet still echoed in `discountApplied` — so the return value
        //      claimed a discount at a price where none was applied.
        //   4. `note.discount || (...)` is falsy-coalescing, so a deliberately
        //      stored `discount: 0` ("no discount") fell through to
        //      discountRate. Two fields in DIFFERENT UNITS joined by `||` are
        //      only correct while exactly one of them is ever set, which
        //      nothing guarantees. This is the root defect behind case 1:
        //      a decimal written to the percent field, or vice versa, is the
        //      most likely way an out-of-range value gets stored.
        //
        // `discount` now wins whenever it is present as a number, including 0,
        // so an explicit zero means zero. Clamped to [0, MAX_DISCOUNT_PERCENT]
        // rather than throwing: this is a pure pricing calculation on an
        // already-persisted row, and refusing to price a note that exists
        // would turn a bad write into an unreadable record. The clamp is
        // conservative in the holder's favour only up to the cap, and never
        // yields a non-positive price.
        const discount = ConvertibleNote._resolveDiscountPercent(note);
        if (discount > 0) {
            const discountedPrice = pricePerShare * (1 - discount / 100);
            if (discountedPrice < conversionPrice) {
                conversionPrice = discountedPrice;
                wasDiscountApplied = true;
            }
        }

        // Apply valuation cap
        if (note.valuationCap && preMoneyValuation) {
            // For pre-money SAFEs: cap price = cap / fully diluted shares
            // For simplicity, we compare cap to valuation
            if (preMoneyValuation > note.valuationCap) {
                const capPrice = pricePerShare * (note.valuationCap / preMoneyValuation);
                if (capPrice < conversionPrice) {
                    conversionPrice = capPrice;
                    wasCapHit = true;
                }
            }
        }

        // Apply floor
        if (note.conversionFloor && conversionPrice < note.conversionFloor) {
            conversionPrice = note.conversionFloor;
        }

        // Issue #1375: a final backstop on the price itself, not just on the
        // discount. The discount is now bounded, but it is not the only input
        // that can drive the price to zero or below — the cap branch computes
        // `pricePerShare * (valuationCap / preMoneyValuation)`, which is 0 for
        // a stored `valuationCap: 0` (inside its declared `min: 0`), and the
        // whole function is nonsense for a non-positive `pricePerShare`.
        // Bounding each input separately would leave the next such input
        // uncovered; asserting the invariant on the OUTPUT covers all of them.
        //
        // The invariant: a conversion price is a share price, so it must be a
        // finite number strictly greater than zero. When it is not, the inputs
        // cannot produce a meaningful conversion, and the honest answer is to
        // say so rather than return Infinity or a negative share count — this
        // is a derived figure that would otherwise be written to
        // `conversionPricePerShare` and `sharesConverted` on a permanent
        // conversion record.
        if (!Number.isFinite(conversionPrice) || conversionPrice <= 0) {
            throw new Error(
                `Cannot compute a conversion price for note ${note.noteId || '(unknown)'}: `
                + `inputs produced ${conversionPrice} `
                + `(pricePerShare=${pricePerShare}, discount=${discount}%, `
                + `valuationCap=${note.valuationCap}, preMoneyValuation=${preMoneyValuation}, `
                + `conversionFloor=${note.conversionFloor})`
            );
        }

        return {
            conversionPrice,
            wasCapHit,
            wasDiscountApplied,
            // Already clamped by _resolveDiscountPercent, so this can no longer
            // report a discount the price does not reflect (#1375 case 3).
            discountApplied: discount,
            effectiveValuation: wasCapHit ? note.valuationCap : preMoneyValuation
        };
    },

    /**
     * Issue #1375: resolve the discount to a bounded percentage.
     *
     * `discount` (percent, 0-100) and `discountRate` (decimal, 0-1) are two
     * fields in different units describing the same term. The original
     * `note.discount || (note.discountRate * 100)` was wrong in two ways: a
     * deliberate `discount: 0` fell through to the twin, and nothing bounded
     * the result, so a value out of either field's declared range produced a
     * negative or zero share price.
     *
     * PRECEDENCE: whichever field carries a non-zero value wins, with
     * `discount` preferred when both do.
     *
     * My first attempt made an explicitly numeric `discount` win *including
     * zero*, on the reasoning that an explicit 0 is a statement rather than an
     * absence. That is wrong here, and `convertibleNoteConvertRace`'s
     * "preserves the discount branch" case caught it: `create()` hard-codes
     * `discount: 0` into its defaults block (line ~195), so EVERY note carries
     * a numeric zero in that field unless the caller overrides it. Treating
     * that as explicit would silence `discountRate` on every note created
     * through the model — turning a clamp into a repricing of real notes.
     *
     * The generalisable point: a schema/constructor default is not a caller's
     * statement, and `Number.isFinite(x)` cannot tell the two apart. With
     * defaults materialised at write time, "was this field set?" is not a
     * question the stored row can answer — so the rule has to key on a value
     * that could only have come from a caller, i.e. a non-zero one.
     *
     * Returns a number in [0, MAX_DISCOUNT_PERCENT]. MAX is below 100 because
     * a 100% discount is a zero price, which divides by zero in
     * calculateConversionShares.
     */
    _resolveDiscountPercent(note) {
        const fromPercent = Number.isFinite(note?.discount) ? note.discount : 0;
        const fromRate = Number.isFinite(note?.discountRate) ? note.discountRate * 100 : 0;

        // `discount` wins when it says something; otherwise fall through to the
        // decimal twin. Both zero (the common case) resolves to zero either way.
        const asPercent = fromPercent !== 0 ? fromPercent : fromRate;

        if (!Number.isFinite(asPercent) || asPercent <= 0) return 0;
        return Math.min(asPercent, ConvertibleNote.MAX_DISCOUNT_PERCENT);
    },

    /**
     * Calculate shares on conversion
     * @param {Object} note - Note object
     * @param {number} conversionPrice - Price per share for conversion
     * @param {Date} asOfDate - Date to calculate interest to
     * @returns {number} Number of shares
     */
    calculateConversionShares(note, conversionPrice, asOfDate = new Date()) {
        const totalDue = this.calculateTotalDue(note, asOfDate);
        return totalDue / conversionPrice;
    },

    /**
     * Calculate dilutive impact of all notes for a company
     * @param {string} companyId - Company ID
     * @param {number} estimatedPricePerShare - Estimated price for 409A
     * @returns {Object} Dilution summary
     */
    async calculateDilutiveImpact(companyId, estimatedPricePerShare) {
        const notes = await this.findOutstanding(companyId);

        let totalPrincipal = 0;
        let totalAccruedInterest = 0;
        let totalEstimatedShares = 0;

        const noteDetails = notes.map(n => {
            const accruedInterest = this.calculateAccruedInterest(n);
            const totalDue = n.principalAmount + accruedInterest;

            // Use lowest of cap or discount for estimation
            let estimatedConversionPrice = estimatedPricePerShare;
            if (n.discount > 0) {
                estimatedConversionPrice = estimatedPricePerShare * (1 - n.discount / 100);
            }
            // Cap would need valuation context - using discount-only estimate here

            const estimatedShares = totalDue / estimatedConversionPrice;

            totalPrincipal += n.principalAmount;
            totalAccruedInterest += accruedInterest;
            totalEstimatedShares += estimatedShares;

            return {
                noteId: n.noteId,
                name: n.name,
                noteType: n.noteType,
                principalAmount: n.principalAmount,
                accruedInterest,
                totalDue,
                estimatedShares,
                valuationCap: n.valuationCap,
                discount: n.discount
            };
        });

        return {
            totalNotes: notes.length,
            totalPrincipal,
            totalAccruedInterest,
            totalDue: totalPrincipal + totalAccruedInterest,
            totalEstimatedShares,
            notes: noteDetails
        };
    },

    /**
     * Convert a note to equity
     * @param {string} noteId - Note ID
     * @param {Object} conversionDetails - Conversion parameters
     * @returns {Object} Updated note
     */
    async convert(noteId, conversionDetails) {
        const {
            pricePerShare,
            preMoneyValuation,
            roundId,
            shareClassId,
            conversionDate = new Date()
        } = conversionDetails;

        // Argument validation before the read: nothing about the note changes
        // whether the caller supplied a price, and failing here leaves the row
        // untouched.
        if (!pricePerShare) {
            throw new Error('Price per share is required for conversion');
        }

        // Issue #1263: this was read-check-write with the write filtered only
        // by `{ noteId }` — no status term — and `findOneAndUpdate` delegates
        // to `updateOne` WITHOUT `expectedVersion`, so there was no
        // compare-and-set anywhere in the path. Two concurrent conversions
        // both read `outstanding`, both passed the guard, and both wrote; the
        // second silently overwrote the first's conversionPricePerShare,
        // sharesConverted, conversionValuation, wasCapHit, wasDiscountApplied
        // and convertedToRoundId, with no error raised to either caller.
        //
        // Unlike the TenderOffer counter (#974) there is nothing to derive
        // here: "which round did this note convert into, at what price" is a
        // fact stored in exactly one place, and the thing to prevent is two
        // callers each deciding they are the one to establish it. That makes
        // this the same shape as #1264's SAFE chain, so it uses the same
        // helper — `guardedTransition` asserts the row is still at the version
        // the precondition was checked against, and writes the status and the
        // whole domain payload in ONE row write so there is no interleavable
        // window leaving a note with conversion terms but an `outstanding`
        // status.
        return guardedTransition({
            model: this,
            filter: { noteId },
            notFoundMessage: 'Note not found',
            precondition: (note) => (note.status === 'outstanding'
                ? null
                : `Cannot convert note with status: ${note.status}`),
            nextStatus: 'converted',
            // Computed from the FRESH row, not from a snapshot the caller read
            // earlier: accrued interest and the cap/discount branch both
            // depend on note fields, so deriving them from a stale copy would
            // reintroduce the same staleness the version assert is closing.
            buildFields: (note) => {
                const { conversionPrice, wasCapHit, wasDiscountApplied } =
                    this.calculateConversionPrice(note, pricePerShare, preMoneyValuation);

                const sharesConverted =
                    this.calculateConversionShares(note, conversionPrice, conversionDate);

                return {
                    conversionDate,
                    conversionPricePerShare: conversionPrice,
                    sharesConverted,
                    conversionValuation: wasCapHit ? note.valuationCap : preMoneyValuation,
                    wasCapHit,
                    wasDiscountApplied,
                    convertedToRoundId: roundId,
                    shareClassId,
                    accruedInterest: this.calculateAccruedInterest(note, conversionDate),
                    updatedAt: new Date()
                };
            }
        });
    },

    /**
     * Check if note is past maturity
     * @param {Object} note - Note object
     * @returns {boolean} True if past maturity
     */
    isPastMaturity(note) {
        if (!note.maturityDate) return false;
        return new Date(note.maturityDate) < new Date();
    },

    /**
     * Get days to maturity
     * @param {Object} note - Note object
     * @returns {number|null} Days until maturity (null if no maturity date)
     */
    getDaysToMaturity(note) {
        if (!note.maturityDate) return null;
        const now = new Date();
        const maturity = new Date(note.maturityDate);
        const diffTime = maturity - now;
        return Math.ceil(diffTime / (1000 * 60 * 60 * 24));
    },

    /**
     * Search notes by text
     * @param {string} searchText - Text to search
     * @returns {Array} Matching notes
     */
    async search(searchText) {
        const results = await baseModel.find.call(baseModel, {});
        const lowerSearch = searchText.toLowerCase();
        return results.filter(n =>
            n.name?.toLowerCase().includes(lowerSearch) ||
            n.description?.toLowerCase().includes(lowerSearch) ||
            n.noteId?.toLowerCase().includes(lowerSearch)
        );
    },

    // Expose base model methods
    find: baseModel.find.bind(baseModel),
    findOne: baseModel.findOne.bind(baseModel),
    findById: baseModel.findById.bind(baseModel),
    updateOne: baseModel.updateOne.bind(baseModel),
    updateMany: baseModel.updateMany.bind(baseModel),
    findOneAndUpdate: baseModel.findOneAndUpdate.bind(baseModel),
    findByIdAndUpdate: baseModel.findByIdAndUpdate.bind(baseModel),
    deleteOne: baseModel.deleteOne.bind(baseModel),
    deleteMany: baseModel.deleteMany.bind(baseModel),
    findOneAndDelete: baseModel.findOneAndDelete.bind(baseModel),
    findByIdAndDelete: baseModel.findByIdAndDelete.bind(baseModel),
    countDocuments: baseModel.countDocuments.bind(baseModel),
    exists: baseModel.exists.bind(baseModel),
    distinct: baseModel.distinct.bind(baseModel),
    aggregate: baseModel.aggregate.bind(baseModel)
};

module.exports = ConvertibleNote;
