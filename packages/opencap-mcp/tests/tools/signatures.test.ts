import { signatureTools } from '../../src/tools/signatures.js';
import { type AxiosInstance } from 'axios';
import { type ToolResult } from '../../src/types.js';

function makeClient(overrides: Partial<AxiosInstance> = {}): AxiosInstance {
  return {
    get: jest.fn(),
    post: jest.fn(),
    put: jest.fn(),
    delete: jest.fn(),
    ...overrides,
  } as unknown as AxiosInstance;
}

function firstText(result: ToolResult): string {
  const item = result.content[0];
  if (item.type !== 'text') throw new Error(`Expected text content, got ${item.type}`);
  return item.text;
}

const tool = (name: string) => signatureTools.find((t) => t.name === name)!;

describe('list_signature_requests', () => {
  it('GETs /api/v1/digital-signatures', async () => {
    const client = makeClient({
      get: jest.fn().mockResolvedValue({ data: [{ id: 's1', status: 'sent' }] }),
    });
    const result = await tool('list_signature_requests').handler({ limit: 50 }, client);
    expect(client.get).toHaveBeenCalledWith('/api/v1/digital-signatures', {
      params: { limit: 50 },
    });
    expect(firstText(result)).toContain('s1');
  });
});

describe('request_signature', () => {
  it('refuses without confirm and names the document + signer', async () => {
    const post = jest.fn();
    const client = makeClient({ post });
    const result = await tool('request_signature').handler(
      { documentId: 'doc-1', signerEmail: 'sign@x.com' },
      client
    );
    expect(post).not.toHaveBeenCalled();
    expect(firstText(result)).toContain('CONFIRMATION REQUIRED');
    expect(firstText(result)).toContain('doc-1');
    expect(firstText(result)).toContain('sign@x.com');
  });

  it('with confirm, POSTs to /digital-signatures without the confirm flag', async () => {
    const post = jest
      .fn()
      .mockResolvedValue({ data: { row_id: 'sig-1', signerEmail: 'sign@x.com', status: 'created' } });
    const client = makeClient({ post });
    const result = await tool('request_signature').handler(
      { confirm: true, documentId: 'doc-1', signerEmail: 'sign@x.com', signerName: 'Signer' },
      client
    );
    expect(post).toHaveBeenCalledWith('/api/v1/digital-signatures', {
      documentId: 'doc-1',
      signerEmail: 'sign@x.com',
      signerName: 'Signer',
    });
    expect(firstText(result)).toContain('Signature request created');
    expect(firstText(result)).toContain('sig-1');
  });

  it('names the signer by email alone when no name is given (refusal branch)', async () => {
    const client = makeClient({ post: jest.fn() });
    const result = await tool('request_signature').handler(
      { documentId: 'doc-7', signerEmail: 'solo@x.com' },
      client
    );
    // signerName absent -> the "<email>" sub-branch is NOT taken
    expect(firstText(result)).toContain('signed by solo@x.com');
    expect(firstText(result)).not.toContain('<solo@x.com>');
  });

  it('falls back to input values when the API returns an empty record', async () => {
    const post = jest.fn().mockResolvedValue({ data: {} });
    const client = makeClient({ post });
    const result = await tool('request_signature').handler(
      { confirm: true, documentId: 'doc-1', signerEmail: 'sign@x.com' },
      client
    );
    // no id in response -> the `id ?` line is skipped; signer/status fall back
    expect(firstText(result)).toContain('signer: sign@x.com');
    expect(firstText(result)).toContain('status: created');
  });

  it('rejects a non-email signer', () => {
    const parsed = tool('request_signature').inputSchema.safeParse({
      documentId: 'doc-1',
      signerEmail: 'nope',
    });
    expect(parsed.success).toBe(false);
  });
});

describe('send_signature_request', () => {
  it('refuses without confirm', async () => {
    const post = jest.fn();
    const client = makeClient({ post });
    const result = await tool('send_signature_request').handler({ id: 'sig-1' }, client);
    expect(post).not.toHaveBeenCalled();
    expect(firstText(result)).toContain('CONFIRMATION REQUIRED');
    expect(firstText(result)).toContain('sig-1');
  });

  it('with confirm, POSTs to /digital-signatures/:id/send', async () => {
    const post = jest.fn().mockResolvedValue({ data: { status: 'sent' } });
    const client = makeClient({ post });
    const result = await tool('send_signature_request').handler(
      { confirm: true, id: 'sig-1' },
      client
    );
    expect(post).toHaveBeenCalledWith('/api/v1/digital-signatures/sig-1/send', {});
    expect(firstText(result)).toContain('sent');
  });
});

describe('get_signature_status', () => {
  it('GETs /digital-signatures/:id/status', async () => {
    const client = makeClient({
      get: jest.fn().mockResolvedValue({ data: { status: 'viewed' } }),
    });
    const result = await tool('get_signature_status').handler({ id: 'sig-1' }, client);
    expect(client.get).toHaveBeenCalledWith('/api/v1/digital-signatures/sig-1/status');
    expect(firstText(result)).toContain('viewed');
  });
});

describe('get_signature_audit_trail', () => {
  it('GETs /digital-signatures/:id/audit-trail', async () => {
    const client = makeClient({
      get: jest.fn().mockResolvedValue({ data: [{ event: 'created' }] }),
    });
    const result = await tool('get_signature_audit_trail').handler({ id: 'sig-1' }, client);
    expect(client.get).toHaveBeenCalledWith('/api/v1/digital-signatures/sig-1/audit-trail');
    expect(firstText(result)).toContain('created');
  });
});
