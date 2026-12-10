import { esopTools } from '../../src/tools/esop.js';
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

const tool = (name: string) => esopTools.find((t) => t.name === name)!;

describe('get_import_template', () => {
  it('GETs the template as text', async () => {
    const csv = 'firstName,lastName,email,role\nJane,Doe,jane@x.com,employee';
    const client = makeClient({ get: jest.fn().mockResolvedValue({ data: csv }) });

    const result = await tool('get_import_template').handler({}, client);

    expect(client.get).toHaveBeenCalledWith('/api/v1/stakeholders/import/template', {
      responseType: 'text',
    });
    expect(firstText(result)).toContain('firstName,lastName,email,role');
  });
});

describe('import_stakeholders', () => {
  const csv = 'firstName,lastName,email,role\nJane,Doe,jane@x.com,employee\nJohn,Roe,john@x.com,employee';

  it('refuses without confirm and names the row count, posting nothing', async () => {
    const post = jest.fn();
    const client = makeClient({ post });

    const result = await tool('import_stakeholders').handler({ csvContent: csv }, client);

    expect(post).not.toHaveBeenCalled();
    expect(firstText(result)).toContain('CONFIRMATION REQUIRED');
    // 3 lines, 1 header -> 2 data rows
    expect(firstText(result)).toContain('2 stakeholder row(s)');
  });

  it('names the target company in the refusal when companyId is given', async () => {
    const post = jest.fn();
    const client = makeClient({ post });
    const result = await tool('import_stakeholders').handler(
      { csvContent: csv, companyId: 'co-9' },
      client
    );
    expect(post).not.toHaveBeenCalled();
    expect(firstText(result)).toContain('into company co-9');
  });

  it('reads the jobId from a { data: { jobId } } envelope', async () => {
    const post = jest.fn().mockResolvedValue({ data: { data: { jobId: 'nested-7' } } });
    const client = makeClient({ post });
    const result = await tool('import_stakeholders').handler(
      { confirm: true, csvContent: csv },
      client
    );
    expect(firstText(result)).toContain('nested-7');
  });

  it('still reports success when the response carries no jobId', async () => {
    const post = jest.fn().mockResolvedValue({ data: { status: 'queued' } });
    const client = makeClient({ post });
    const result = await tool('import_stakeholders').handler(
      { confirm: true, csvContent: csv },
      client
    );
    expect(firstText(result)).toContain('Import job accepted');
    expect(firstText(result)).not.toContain('jobId:');
  });

  it('with confirm, POSTs multipart to /stakeholders/import and surfaces the jobId', async () => {
    const post = jest
      .fn()
      .mockResolvedValue({ data: { jobId: 'job-123', status: 'queued', total: 2 } });
    const client = makeClient({ post });

    const result = await tool('import_stakeholders').handler(
      { confirm: true, csvContent: csv, companyId: 'co-1' },
      client
    );

    expect(post).toHaveBeenCalledTimes(1);
    const [url, body, config] = post.mock.calls[0];
    expect(url).toBe('/api/v1/stakeholders/import');
    expect(body).toBeInstanceOf(FormData);
    expect((body as FormData).has('file')).toBe(true);
    expect((body as FormData).get('companyId')).toBe('co-1');
    // Content-Type overridden to undefined so axios computes the boundary
    expect(config.headers['Content-Type']).toBeUndefined();
    expect(firstText(result)).toContain('job-123');
    expect(firstText(result)).toContain('Poll get_import_status');
  });
});

describe('get_import_status', () => {
  it('GETs /stakeholders/import/status/:jobId', async () => {
    const client = makeClient({
      get: jest.fn().mockResolvedValue({ data: { jobId: 'job-9', status: 'completed' } }),
    });

    const result = await tool('get_import_status').handler({ jobId: 'job-9' }, client);

    expect(client.get).toHaveBeenCalledWith('/api/v1/stakeholders/import/status/job-9');
    expect(firstText(result)).toContain('completed');
  });
});

describe('list_invites', () => {
  it('GETs /api/v1/invites with limit', async () => {
    const client = makeClient({
      get: jest.fn().mockResolvedValue({ data: [{ email: 'a@x.com', role: 'employee' }] }),
    });

    const result = await tool('list_invites').handler({ limit: 50 }, client);

    expect(client.get).toHaveBeenCalledWith('/api/v1/invites', { params: { limit: 50 } });
    expect(firstText(result)).toContain('a@x.com');
  });

  it('handles the { invites } envelope', async () => {
    const client = makeClient({
      get: jest.fn().mockResolvedValue({ data: { invites: [{ email: 'b@x.com' }] } }),
    });
    const result = await tool('list_invites').handler({ limit: 50 }, client);
    expect(firstText(result)).toContain('b@x.com');
  });
});

describe('invite_employee', () => {
  it('refuses without confirm and names the invitee + role', async () => {
    const post = jest.fn();
    const client = makeClient({ post });

    const result = await tool('invite_employee').handler(
      { email: 'new@x.com', role: 'employee' },
      client
    );

    expect(post).not.toHaveBeenCalled();
    expect(firstText(result)).toContain('CONFIRMATION REQUIRED');
    expect(firstText(result)).toContain('new@x.com');
    expect(firstText(result)).toContain('employee');
  });

  it('with confirm, POSTs to /api/v1/invites without the confirm flag', async () => {
    const post = jest
      .fn()
      .mockResolvedValue({ data: { email: 'new@x.com', role: 'employee', status: 'pending' } });
    const client = makeClient({ post });

    const result = await tool('invite_employee').handler(
      { confirm: true, email: 'new@x.com', role: 'employee', firstName: 'New' },
      client
    );

    expect(post).toHaveBeenCalledWith('/api/v1/invites', {
      email: 'new@x.com',
      role: 'employee',
      firstName: 'New',
    });
    expect(firstText(result)).toContain('Invitation sent');
  });

  it('names the target company in the refusal when companyId is given', async () => {
    const client = makeClient({ post: jest.fn() });
    const result = await tool('invite_employee').handler(
      { email: 'new@x.com', role: 'investor', companyId: 'co-3' },
      client
    );
    expect(firstText(result)).toContain('to company co-3');
  });

  it('falls back to input values when the API returns an empty record', async () => {
    const post = jest.fn().mockResolvedValue({ data: {} });
    const client = makeClient({ post });
    const result = await tool('invite_employee').handler(
      { confirm: true, email: 'fallback@x.com', role: 'employee' },
      client
    );
    expect(firstText(result)).toContain('email: fallback@x.com');
    expect(firstText(result)).toContain('status: pending');
  });

  it('rejects a role outside the invite enum', () => {
    const parsed = tool('invite_employee').inputSchema.safeParse({
      email: 'x@x.com',
      role: 'ceo',
    });
    expect(parsed.success).toBe(false);
  });

  it('rejects a non-email', () => {
    const parsed = tool('invite_employee').inputSchema.safeParse({
      email: 'not-an-email',
      role: 'employee',
    });
    expect(parsed.success).toBe(false);
  });
});

describe('get_my_equity', () => {
  it('GETs /api/v1/me/equity', async () => {
    const client = makeClient({
      get: jest.fn().mockResolvedValue({ data: [{ grantId: 'G1', numberOfShares: 1000 }] }),
    });

    const result = await tool('get_my_equity').handler({}, client);

    expect(client.get).toHaveBeenCalledWith('/api/v1/me/equity');
    expect(firstText(result)).toContain('G1');
  });
});

describe('get_my_documents', () => {
  it('GETs /api/v1/me/documents', async () => {
    const client = makeClient({
      get: jest.fn().mockResolvedValue({ data: [{ id: 'doc-1', name: 'Grant Letter' }] }),
    });

    const result = await tool('get_my_documents').handler({}, client);

    expect(client.get).toHaveBeenCalledWith('/api/v1/me/documents');
    expect(firstText(result)).toContain('Grant Letter');
  });
});
