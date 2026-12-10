/**
 * Digital-signature tools — issue #2276 (P1).
 *
 * Wraps the live /api/v1/digital-signatures/* suite so an ESOP flow can send a
 * grant letter (or any document) out for signature from an MCP client and track
 * it through to completion:
 *
 *   request_signature         POST /api/v1/digital-signatures            (create request)
 *   send_signature_request    POST /api/v1/digital-signatures/:id/send   (dispatch to signer)
 *   get_signature_status      GET  /api/v1/digital-signatures/:id/status
 *   get_signature_audit_trail GET  /api/v1/digital-signatures/:id/audit-trail
 *   list_signature_requests   GET  /api/v1/digital-signatures
 *
 * The two writes send/create a legally-operative signature request to a real
 * person, so both carry the confirmation gate (issue #1532): an agent must not
 * email someone a document to sign on its own initiative.
 */
import { type ToolDefinition } from '../types.js';
export declare const signatureTools: ToolDefinition[];
//# sourceMappingURL=signatures.d.ts.map