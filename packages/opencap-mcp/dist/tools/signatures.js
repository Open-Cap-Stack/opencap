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
import { z } from 'zod';
import { coerceInt } from '../schema.js';
import { confirmField, confirmationRequired, RISK } from '../confirm.js';
export const signatureTools = [
    {
        name: 'list_signature_requests',
        description: 'List digital-signature requests for the company — document, signer, and status. '
            + 'The ID field for follow-up calls is `row_id` (or `id`).',
        inputSchema: z.object({
            limit: coerceInt('Max results to return').optional().default(50),
        }),
        handler: async (input, client) => {
            const { data } = await client.get('/api/v1/digital-signatures', { params: input });
            const requests = data.signatureRequests ?? data.requests ?? data;
            return { content: [{ type: 'text', text: JSON.stringify(requests, null, 2) }] };
        },
    },
    {
        name: 'request_signature',
        description: 'Create a digital-signature request for a document (e.g. a grant letter). '
            + 'This does NOT yet dispatch it — use send_signature_request to email the signer. '
            + 'Creating a signature request records a legal workflow against a real person, '
            + 'so it requires explicit user confirmation: call with confirm: true only after '
            + 'the user has approved this specific request.',
        inputSchema: z.object({
            confirm: confirmField,
            documentId: z.string().describe('ID of the document to be signed'),
            signerEmail: z.string().email().describe('Email address of the person who must sign'),
            signerName: z.string().optional().describe('Full name of the signer'),
            title: z.string().optional().describe('Title/subject for the signature request'),
            expiresAt: z
                .string()
                .optional()
                .describe('Expiry date for the request in ISO 8601 format (YYYY-MM-DD)'),
        }),
        handler: async (input, client) => {
            if (input.confirm !== true) {
                return confirmationRequired(`create a signature request for document ${input.documentId}, to be signed by `
                    + `${input.signerName ? `${input.signerName} <${input.signerEmail}>` : input.signerEmail}`, RISK.ATTESTATION);
            }
            const { confirm: _confirm, ...payload } = input;
            const { data } = await client.post('/api/v1/digital-signatures', payload);
            const record = data?.data ?? data;
            const id = record?.row_id ?? record?.id ?? record?._id;
            return {
                content: [
                    {
                        type: 'text',
                        text: `Signature request created:\n`
                            + (id ? `id: ${id}\n` : '')
                            + `signer: ${record?.signerEmail ?? input.signerEmail}\n`
                            + `status: ${record?.status ?? 'created'}\n`
                            + `Use send_signature_request to dispatch it.\n\n`
                            + JSON.stringify(record, null, 2),
                    },
                ],
            };
        },
    },
    {
        name: 'send_signature_request',
        description: 'Dispatch (email) a previously-created signature request to its signer. '
            + 'Use the `row_id`/`id` from request_signature or list_signature_requests. '
            + 'This SENDS AN EXTERNAL EMAIL asking a person to sign, so it requires explicit '
            + 'user confirmation: call with confirm: true only after the user has approved sending it.',
        inputSchema: z.object({
            confirm: confirmField,
            id: z.string().describe('Signature request ID — the `row_id`/`id` from request_signature'),
        }),
        handler: async (input, client) => {
            if (input.confirm !== true) {
                return confirmationRequired(`send signature request ${input.id} to its signer (emails the signing link)`, RISK.SENDS_EMAIL);
            }
            const { data } = await client.post(`/api/v1/digital-signatures/${input.id}/send`, {});
            return {
                content: [
                    {
                        type: 'text',
                        text: `Signature request ${input.id} sent.\n\n${JSON.stringify(data?.data ?? data, null, 2)}`,
                    },
                ],
            };
        },
    },
    {
        name: 'get_signature_status',
        description: 'Get the current status of a digital-signature request (sent / viewed / signed / '
            + 'declined / expired). Use the `row_id`/`id` from request_signature.',
        inputSchema: z.object({
            id: z.string().describe('Signature request ID — the `row_id`/`id` from request_signature'),
        }),
        handler: async (input, client) => {
            const { data } = await client.get(`/api/v1/digital-signatures/${input.id}/status`);
            return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
        },
    },
    {
        name: 'get_signature_audit_trail',
        description: 'Get the full audit trail for a digital-signature request — every event '
            + '(created, sent, viewed, signed, declined) with timestamps. '
            + 'Use the `row_id`/`id` from request_signature.',
        inputSchema: z.object({
            id: z.string().describe('Signature request ID — the `row_id`/`id` from request_signature'),
        }),
        handler: async (input, client) => {
            const { data } = await client.get(`/api/v1/digital-signatures/${input.id}/audit-trail`);
            return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
        },
    },
];
//# sourceMappingURL=signatures.js.map