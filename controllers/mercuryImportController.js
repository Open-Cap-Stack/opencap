'use strict';

/**
 * Mercury Statement Import Controller
 * Issue #675: Bank statement import endpoint
 *
 * POST /api/v1/integrations/mercury/import-statements
 * Downloads Mercury bank statements as PDFs and stores them
 * as document records in ZeroDB for data room access.
 */

const mercuryService = require('../services/mercuryService');
const zerodbService = require('../services/zerodbService');
// Issue #2026: the company name is resolved through the MODEL layer, not the
// raw service. See the long note at the lookup for the three independent
// reasons the previous raw `queryRows({ _id: companyId })` could never match.
const Company = require('../models/Company');

/**
 * Import Mercury bank statements for a given account and date range.
 *
 * Request body:
 *   { accountId: string, startDate: string, endDate: string }
 *
 * Response:
 *   { imported: [{ documentId, month }], errors: [{ month, error }] }
 */
async function importStatements(req, res) {
    try {
        const { accountId, startDate, endDate } = req.body;

        // Input validation
        if (!accountId) {
            return res.status(400).json({
                error: 'accountId is required',
            });
        }
        if (!startDate) {
            return res.status(400).json({
                error: 'startDate is required',
            });
        }
        if (!endDate) {
            return res.status(400).json({
                error: 'endDate is required',
            });
        }

        const userId = req.user.userId;
        const companyId = req.user.companyId;

        // Fetch statements from Mercury API
        let statementsData;
        try {
            statementsData = await mercuryService.getStatements(
                userId,
                accountId,
                startDate,
                endDate
            );
        } catch (err) {
            console.error(
                '[mercury-import] Failed to fetch statements:',
                err.message
            );
            return res.status(502).json({
                error: `Mercury API error: ${err.message}`,
            });
        }

        const statements = statementsData?.statements || [];

        if (statements.length === 0) {
            return res.status(200).json({ imported: [], errors: [] });
        }

        // Look up company name for document naming.
        //
        // Issue #2026: this was `zerodbService.queryRows('companies',
        // { _id: companyId }, { limit: 1 })`, which could never match a row —
        // so `companyName` ALWAYS stayed at the fallback and every imported
        // statement was named `Mercury_Statement_<month>_Company.pdf`, for
        // every company, every time. The `try/catch` logged "Company lookup
        // failed, using fallback" as though it were an exceptional path when it
        // was the only path, which is what hid this.
        //
        // THREE SEPARATE REASONS it could not work. Each alone is fatal, which
        // is worth stating because fixing only one would leave it broken:
        //
        //   1. WRONG IDENTIFIER SPACE. `req.user.companyId` is a `companyId`
        //      business id (`company_<uuid>`, minted in Company.create and
        //      declared `{ required: true, unique: true }`). `_id` is a
        //      separate client-synthesised field (ZeroDBModel.js:613). The
        //      filter compared a value from one identifier space against a
        //      field from another, so it would match nothing even on a store
        //      that could evaluate it. Same two-identifier-space confusion as
        //      #1618/#1629/#1661 and #1875's share-class join.
        //   2. UNFILTERABLE FIELD. `_id` lives INSIDE `row_data`, and ZeroDB
        //      cannot filter inside `row_data` (documented at
        //      ZeroDBModel._scanPagesFor, which is why findOne/findById carry
        //      a client-side fallback scan at all). `queryRows` sends the
        //      filter straight through as a query-string param with no such
        //      fallback, so the remote path is structurally guaranteed to
        //      return zero rows.
        //   3. SHARED TABLE, NO ROW-TYPE PREDICATE. `companies` is one
        //      physical table behind FOUR models (#1636 item 3): Company
        //      (`companyId`), Migration, integrationModel and
        //      investmentTrackerModel, the latter three stamping a `_type`
        //      discriminator. A raw service-layer read applies no row-type
        //      term, so had the filter ever matched loosely it could have
        //      named a document after a migration record or an integration
        //      module.
        //
        // `Company.findByCompanyId` answers all three at once, which is why it
        // is used rather than a corrected inline filter: it keys on the
        // business id, it goes through `baseModel.findOne` and so inherits the
        // #1222 paginated client-side fallback scan, and it applies
        // `isCompanyRow` so a foreign row on the shared table cannot be
        // returned as a company. Resolving through the model layer rather than
        // reimplementing its three behaviours inline is the #984/#1148 lesson.
        //
        // THE FALLBACK IS KEPT, deliberately. A company legitimately may have
        // no reachable `companies` row — #1104 records exactly that for
        // ainative-studio, the first customer, which has share classes and
        // equity plans but no resolvable company row. The import must still
        // succeed and still produce a usefully-named file in that case: a bank
        // statement the customer can download beats a 500. So this stays
        // non-fatal, and the log line now distinguishes "no row found" from "the
        // lookup threw", because #2026 is the case where those two being
        // indistinguishable cost the real name 100% of the time.
        let companyName = 'Company';
        try {
            const company = await Company.findByCompanyId(companyId);
            if (company?.name) {
                companyName = company.name;
            } else {
                console.warn(
                    '[mercury-import] No company row resolved for',
                    companyId,
                    '— naming statements with the fallback'
                );
            }
        } catch (err) {
            // Non-fatal — use fallback company name
            console.warn(
                '[mercury-import] Company lookup threw, using fallback:',
                err.message
            );
        }

        const imported = [];
        const errors = [];

        for (const statement of statements) {
            try {
                // Download the PDF
                const pdfBuffer = await mercuryService.downloadStatementPdf(
                    userId,
                    statement.url
                );

                // Create document record in ZeroDB
                const docName = `Mercury_Statement_${statement.month}_${companyName}.pdf`;
                const docResult = await zerodbService.insertRow('documents', {
                    category: 'financial',
                    type: 'bank_statement',
                    documentType: 'bank_statement',
                    source: 'mercury',
                    name: docName,
                    fileContentBase64: pdfBuffer.toString('base64'),
                    companyId,
                    mercuryStatementId: statement.id,
                    statementMonth: statement.month,
                    createdAt: new Date().toISOString(),
                });

                const docId =
                    docResult?.data?.[0]?.row_id ||
                    docResult?.data?.[0]?._id ||
                    null;

                imported.push({
                    documentId: docId,
                    month: statement.month,
                    name: docName,
                });
            } catch (err) {
                console.error(
                    `[mercury-import] Failed to import statement ${statement.month}:`,
                    err.message
                );
                errors.push({
                    month: statement.month,
                    error: err.message,
                });
            }
        }

        return res.status(200).json({ imported, errors });
    } catch (err) {
        console.error('[mercury-import] Unexpected error:', err.message);
        return res.status(500).json({
            error: 'Internal server error during statement import',
        });
    }
}

module.exports = { importStatements };
