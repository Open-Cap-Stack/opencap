/**
 * Valuation Audit Service
 * Feature: Issue #63 - Implement Valuation Audit Trail
 *
 * Provides comprehensive audit trail and compliance reporting for 409A valuations.
 */
const Valuation409A = require('../models/Valuation409A');
const MaterialEvent = require('../models/MaterialEvent');

// Compliance standards
const COMPLIANCE_STANDARDS = {
  IRS: {
    code: 'IRC_409A',
    name: 'Internal Revenue Code Section 409A',
    requirements: [
      'Independent valuation performed by qualified appraiser',
      'Valuation using appropriate methods (income, market, asset)',
      'Documentation of all material assumptions',
      'Valuation effective for 12 months unless material change',
      'Board approval of FMV determination'
    ]
  },
  GAAP: {
    code: 'ASC_718',
    name: 'ASC 718 Stock Compensation',
    requirements: [
      'Fair value measurement at grant date',
      'Consistent methodology application',
      'Disclosure of valuation methods and assumptions',
      'Volatility and expected term documentation',
      'Risk-free rate and dividend yield documentation'
    ]
  },
  SOC2: {
    code: 'SOC2_TYPE2',
    name: 'SOC 2 Type II',
    requirements: [
      'Access controls for valuation data',
      'Change management documentation',
      'Data integrity verification',
      'Audit trail completeness'
    ]
  }
};

class ValuationAuditService {
  /**
   * Get complete audit trail for a valuation
   * Note: ZeroDB doesn't support populate - returns IDs instead of populated objects
   */
  static async getValuationAuditTrail(valuationId) {
    const valuation = await Valuation409A.findOne({ valuationId });

    if (!valuation) {
      throw new Error('Valuation not found');
    }

    const auditTrail = {
      valuation: {
        valuationId: valuation.valuationId,
        companyId: valuation.companyId,
        status: valuation.status,
        fairMarketValue: valuation.fairMarketValue,
        effectiveDate: valuation.effectiveDate,
        expirationDate: valuation.expirationDate,
        reason: valuation.reason
      },
      timeline: this._buildTimeline(valuation),
      statusHistory: (valuation.statusHistory || []).map(h => ({
        status: h.status,
        changedAt: h.changedAt,
        changedBy: h.changedBy || null,
        reason: h.reason
      })),
      documents: (valuation.documents || []).map(d => ({
        type: d.type,
        name: d.name,
        uploadedAt: d.uploadedAt,
        uploadedBy: d.uploadedBy || null
      })),
      boardApproval: valuation.boardApproval ? {
        approved: valuation.boardApproval.approved,
        approvedAt: valuation.boardApproval.approvedAt,
        approvedBy: valuation.boardApproval.approvedBy || null,
        resolution: valuation.boardApproval.resolution
      } : null,
      valuationFirm: valuation.valuationFirm,
      metadata: {
        createdAt: valuation.createdAt,
        updatedAt: valuation.updatedAt,
        createdBy: valuation.createdBy || null
      }
    };

    return auditTrail;
  }

  /**
   * Build timeline from valuation data
   * Note: ZeroDB doesn't support populate - user IDs are returned instead of populated objects
   */
  static _buildTimeline(valuation) {
    const timeline = [];

    // Add creation
    timeline.push({
      event: 'Valuation Requested',
      date: valuation.requestedAt || valuation.createdAt,
      actor: valuation.requestedBy || 'System',
      details: `Reason: ${valuation.reason}`
    });

    // Add status changes
    (valuation.statusHistory || []).forEach(h => {
      if (h.status !== 'requested') {
        timeline.push({
          event: `Status changed to ${h.status}`,
          date: h.changedAt,
          actor: h.changedBy || 'System',
          details: h.reason
        });
      }
    });

    // Add valuation firm assignment
    if (valuation.valuationFirm?.assignedAt) {
      timeline.push({
        event: 'Valuation Firm Assigned',
        date: valuation.valuationFirm.assignedAt,
        actor: 'System',
        details: valuation.valuationFirm.name
      });
    }

    // Add document uploads
    (valuation.documents || []).forEach(d => {
      timeline.push({
        event: `Document Uploaded: ${d.type}`,
        date: d.uploadedAt,
        actor: d.uploadedBy || 'System',
        details: d.name
      });
    });

    // Add board approval
    if (valuation.boardApproval?.approvedAt) {
      timeline.push({
        event: 'Board Approval',
        date: valuation.boardApproval.approvedAt,
        actor: valuation.boardApproval.approvedBy || 'Board',
        details: valuation.boardApproval.resolution
      });
    }

    // Sort by date
    return timeline.sort((a, b) => new Date(a.date) - new Date(b.date));
  }

  /**
   * Get company valuation history with audit details
   * Note: ZeroDB doesn't support populate - returns IDs instead of populated objects
   */
  static async getCompanyValuationHistory(companyId, options = {}) {
    const query = { companyId };

    if (options.status) query.status = options.status;
    if (options.startDate || options.endDate) {
      query.effectiveDate = {};
      if (options.startDate) query.effectiveDate.$gte = new Date(options.startDate);
      if (options.endDate) query.effectiveDate.$lte = new Date(options.endDate);
    }

    const valuations = await Valuation409A.find(query, { sort: { effectiveDate: -1 } });

    return valuations.map(v => ({
      valuationId: v.valuationId,
      status: v.status,
      fairMarketValue: v.fairMarketValue,
      effectiveDate: v.effectiveDate,
      expirationDate: v.expirationDate,
      reason: v.reason,
      valuationMethod: v.valuationMethod,
      valuationFirm: v.valuationFirm?.name,
      boardApproved: v.boardApproval?.approved || false,
      documentCount: v.documents?.length || 0,
      requestedBy: v.requestedBy || null,
      createdAt: v.createdAt,
      // Issue #1930: was `v.isExpired`. `isExpired` is a STATIC METHOD on the
      // model (Valuation409A.js:387, arity 1, takes the row) and is not in the
      // schema — nothing writes a field by that name anywhere in the repo. So
      // the field read was `undefined` on every row, and `undefined` serialises
      // AWAY in JSON, which is why this was never reported: the key simply was
      // not in the response, so there was no wrong value on screen to doubt.
      //
      // Consequence of the old read: an expired 409A was indistinguishable
      // from a live one in the audit report — the one judgement an auditor
      // reads this section to make.
      isExpired: Valuation409A.isExpired(v)
    }));
  }

  /**
   * Generate IRS compliance report
   * Note: ZeroDB doesn't support populate - uses IDs instead of populated objects
   */
  static async generateIRSComplianceReport(companyId, fiscalYear = null) {
    const year = fiscalYear || new Date().getFullYear();
    const startDate = new Date(year, 0, 1);
    const endDate = new Date(year, 11, 31);

    // ZeroDB doesn't support $or queries the same way - fetch all and filter
    const allValuations = await Valuation409A.find({ companyId });
    const valuations = allValuations.filter(v => {
      const effectiveInRange = v.effectiveDate &&
        new Date(v.effectiveDate) >= startDate &&
        new Date(v.effectiveDate) <= endDate;
      const createdInRange = v.createdAt &&
        new Date(v.createdAt) >= startDate &&
        new Date(v.createdAt) <= endDate;
      return effectiveInRange || createdInRange;
    });

    const complianceChecks = [];

    valuations.forEach(v => {
      const checks = {
        valuationId: v.valuationId,
        effectiveDate: v.effectiveDate,
        fairMarketValue: v.fairMarketValue,
        requirements: {}
      };

      // Check each IRS requirement
      COMPLIANCE_STANDARDS.IRS.requirements.forEach((req, idx) => {
        let compliant = false;
        let evidence = null;

        switch (idx) {
          case 0: // Independent valuation
            compliant = !!v.valuationFirm?.name;
            evidence = v.valuationFirm?.name || 'No valuation firm assigned';
            break;
          case 1: // Appropriate methods
            compliant = ['income', 'market', 'asset', 'hybrid'].includes(v.valuationMethod);
            evidence = v.valuationMethod || 'Method not specified';
            break;
          case 2: // Documentation
            compliant = v.documents?.some(d => d.type === 'valuation_report');
            evidence = compliant ? 'Valuation report on file' : 'No valuation report found';
            break;
          case 3: // 12-month validity
            compliant = v.expirationDate && v.effectiveDate &&
              ((new Date(v.expirationDate) - new Date(v.effectiveDate)) / (1000 * 60 * 60 * 24) <= 366);
            evidence = compliant ? 'Valid for 12 months' : 'Expiration period issue';
            break;
          case 4: // Board approval
            compliant = v.boardApproval?.approved === true;
            evidence = compliant ?
              `Approved by user ${v.boardApproval.approvedBy || 'unknown'}` :
              'Board approval not recorded';
            break;
        }

        checks.requirements[req] = { compliant, evidence };
      });

      checks.overallCompliant = Object.values(checks.requirements).every(r => r.compliant);
      complianceChecks.push(checks);
    });

    return {
      reportType: 'IRS_409A_COMPLIANCE',
      standard: COMPLIANCE_STANDARDS.IRS,
      fiscalYear: year,
      generatedAt: new Date(),
      companyId,
      valuationCount: valuations.length,
      compliantCount: complianceChecks.filter(c => c.overallCompliant).length,
      nonCompliantCount: complianceChecks.filter(c => !c.overallCompliant).length,
      valuations: complianceChecks
    };
  }

  /**
   * Generate GAAP compliance report (ASC 718)
   */
  static async generateGAAPComplianceReport(companyId, fiscalYear = null) {
    const year = fiscalYear || new Date().getFullYear();
    const startDate = new Date(year, 0, 1);
    const endDate = new Date(year, 11, 31);

    const valuations = await Valuation409A.find({
      companyId,
      effectiveDate: { $gte: startDate, $lte: endDate }
    });

    const methodConsistency = this._checkMethodConsistency(valuations);

    return {
      reportType: 'GAAP_ASC_718_COMPLIANCE',
      standard: COMPLIANCE_STANDARDS.GAAP,
      fiscalYear: year,
      generatedAt: new Date(),
      companyId,
      valuationCount: valuations.length,
      methodologyConsistent: methodConsistency.consistent,
      methodsUsed: methodConsistency.methods,
      disclosureRequirements: {
        valuationMethodsDocumented: valuations.every(v => v.valuationMethod),
        assumptionsDocumented: valuations.every(v => v.documents?.length > 0),
        fmvDeterminations: valuations.map(v => ({
          valuationId: v.valuationId,
          effectiveDate: v.effectiveDate,
          fairMarketValue: v.fairMarketValue,
          method: v.valuationMethod
        }))
      }
    };
  }

  /**
   * Check methodology consistency across valuations
   */
  static _checkMethodConsistency(valuations) {
    const methods = [...new Set(valuations.map(v => v.valuationMethod).filter(Boolean))];
    return {
      consistent: methods.length <= 1,
      methods
    };
  }

  /**
   * Generate comprehensive audit report
   */
  static async generateAuditReport(companyId, options = {}) {
    const [
      valuationHistory,
      irsCompliance,
      gaapCompliance,
      materialEvents
    ] = await Promise.all([
      this.getCompanyValuationHistory(companyId, options),
      this.generateIRSComplianceReport(companyId, options.fiscalYear),
      this.generateGAAPComplianceReport(companyId, options.fiscalYear),
      // Issue #1930: this was `.find({...}).sort({ eventDate: -1 }).limit(20)`.
      // `ZeroDBModel.find` is `async find(query, options)` — it returns a
      // Promise of an array, not a chainable query builder — so `.sort` threw
      // synchronously inside this Promise.all and made BOTH auditor-facing
      // endpoints an unconditional HTTP 500.
      //
      // Measured, not inferred: `typeof find(...).sort` is `undefined`, and the
      // chain raises `TypeError: r.sort is not a function`.
      //
      // The sort and the limit are carried into the options argument rather
      // than dropped, because dropping them would trade the crash for a quiet
      // wrong answer — events in storage order, unbounded. `{ sort, limit }`
      // is the second parameter `find` already destructures
      // (ZeroDBModel.js:723-726) and is the convention in this very file
      // (`getCompanyValuationHistory` below) and in
      // materialEventController.js:245. A chainable builder does exist at
      // ZeroDBModel.js:1668, but it is NOT reachable from a model: measured,
      // `MaterialEvent.lean()` returns a plain object with no `.find`.
      MaterialEvent.find(
        { companyId, triggersValuation: true },
        { sort: { eventDate: -1 }, limit: 20 }
      )
    ]);

    const currentValuation = await Valuation409A.findCurrentValuation(companyId);

    return {
      reportType: 'COMPREHENSIVE_AUDIT_REPORT',
      generatedAt: new Date(),
      companyId,
      reportPeriod: {
        fiscalYear: options.fiscalYear || new Date().getFullYear(),
        startDate: options.startDate,
        endDate: options.endDate
      },
      executiveSummary: {
        totalValuations: valuationHistory.length,
        currentValuation: currentValuation ? {
          valuationId: currentValuation.valuationId,
          fairMarketValue: currentValuation.fairMarketValue,
          effectiveDate: currentValuation.effectiveDate,
          expirationDate: currentValuation.expirationDate,
          // Issue #1930: was `currentValuation.daysUntilExpiration`, wrong on
          // both counts — the model exposes a STATIC METHOD and its name is
          // `getDaysUntilExpiration` (Valuation409A.js:397), so the old read
          // was a field access AND a name that does not exist. The only
          // `daysUntilExpiration:` write anywhere is on the unrelated
          // ExerciseRequest model (:64), set to null.
          //
          // Returns null for a row with no expirationDate, which is kept as
          // null rather than coerced to 0 — a 0 reads as "expires today",
          // a false alarm on a compliance report.
          daysUntilExpiration: Valuation409A.getDaysUntilExpiration(currentValuation)
        } : null,
        irsCompliance: {
          compliant: irsCompliance.compliantCount === irsCompliance.valuationCount,
          compliantCount: irsCompliance.compliantCount,
          totalCount: irsCompliance.valuationCount
        },
        gaapCompliance: {
          methodologyConsistent: gaapCompliance.methodologyConsistent
        },
        materialEventsCount: materialEvents.length,
        unresolvedMaterialEvents: materialEvents.filter(e =>
          !['resolved', 'dismissed'].includes(e.status)
        ).length
      },
      valuationHistory,
      irsComplianceReport: irsCompliance,
      gaapComplianceReport: gaapCompliance,
      materialEvents: materialEvents.map(e => ({
        eventId: e.eventId,
        eventType: e.eventType,
        eventDate: e.eventDate,
        status: e.status,
        // Issue #1930: was a bare `e.impactSeverity`. MaterialEvent declares
        // `severity` (MaterialEvent.js:137, enum low|medium|high|critical) and
        // never `impactSeverity` — verified against the schema, and verified
        // to have no writer anywhere in the repo in that spelling.
        //
        // The rename direction is settled by the write path:
        // materialEventController.js:198 accepts `impactSeverity` from the
        // request body and stores it as `severity`, and `MaterialEvent.create`
        // (:359) always fills `severity` via `determineSeverity` when the
        // caller omits it — measured: that helper returns a value for every
        // event type including unknown ones, so a model-created row ALWAYS has
        // `severity`.
        //
        // The outward key stays `impactSeverity`, which is the API's own
        // outward convention — materialEventController.js:657 already re-maps
        // the other direction as `impactSeverity: e.severity`. Renaming the
        // response key instead would be a breaking change to an auditor-facing
        // payload for no gain.
        //
        // No `|| e.impactSeverity` fallback, unlike
        // valuation409AExportController.js:486/:661. Those two read as
        // defensive, but nothing in the repo writes that spelling, so the
        // fallback can only ever be satisfied by stray caller data riding the
        // `...data` spread in MaterialEvent.create — which is not a source an
        // audit report should prefer over the stored, enum-validated field.
        impactSeverity: e.severity
      })),
      complianceStandards: COMPLIANCE_STANDARDS
    };
  }

  /**
   * Export audit report as structured data for external systems
   */
  static async exportAuditData(companyId, format = 'json') {
    const auditReport = await this.generateAuditReport(companyId);

    if (format === 'json') {
      return auditReport;
    }

    // Could add CSV, XML, or other formats here
    return auditReport;
  }
}

module.exports = ValuationAuditService;
