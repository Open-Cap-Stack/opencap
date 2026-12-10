/**
 * Employee-equity LIFECYCLE tools — issue #2276.
 *
 * The package already covers founder-side grant SETUP (create/list/get/update
 * grants, plans, computed vesting, 83(b)). This file adds the employee-facing
 * and onboarding half that the REST API has always exposed but that the README
 * explicitly listed as "Not MCP tools":
 *
 *   - bulk stakeholder import      POST /api/v1/stakeholders/import  (async: 202 + jobId)
 *                                  GET  /api/v1/stakeholders/import/status/:jobId
 *                                  GET  /api/v1/stakeholders/import/template
 *   - employee invitations         POST /api/v1/invites
 *                                  GET  /api/v1/invites
 *   - employee self-service        GET  /api/v1/me/equity
 *                                  GET  /api/v1/me/documents
 *
 * Only `invite_employee` and `import_stakeholders` are writes. The import is a
 * bulk onboarding operation that mints stakeholder rows, and the invite mints a
 * User/invitation that sends an external email — both get the confirmation gate
 * (issue #1532) so an agent cannot onboard a whole team or email people on its
 * own initiative. The read tools (status, template, list_invites, get_my_equity,
 * get_my_documents) are ungated.
 */
import { type ToolDefinition } from '../types.js';
export declare const esopTools: ToolDefinition[];
//# sourceMappingURL=esop.d.ts.map