import { equityGrantTools } from '../../src/tools/equityGrants.js';
import { type AxiosInstance } from 'axios';
import { type ToolResult } from '../../src/types.js';

function makeClient(overrides: Partial<AxiosInstance> = {}): AxiosInstance {
  return {
    get: jest.fn(),
    post: jest.fn(),
    put: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
    ...overrides,
  } as unknown as AxiosInstance;
}

function firstText(result: ToolResult): string {
  const item = result.content[0];
  if (item.type !== 'text') throw new Error(`Expected text content, got ${item.type}`);
  return item.text;
}

const tool = (name: string) => equityGrantTools.find((t) => t.name === name)!;

// ---------------------------------------------------------------------------
// Issue #2276 P1 lifecycle tools added to equityGrants.ts.
// ---------------------------------------------------------------------------

describe('list_grant_templates', () => {
  it('GETs /api/v1/equity-grants/templates', async () => {
    const client = makeClient({
      get: jest.fn().mockResolvedValue({ data: [{ name: 'Standard ISO - 4 Year Vesting' }] }),
    });
    const result = await tool('list_grant_templates').handler({}, client);
    expect(client.get).toHaveBeenCalledWith('/api/v1/equity-grants/templates');
    expect(firstText(result)).toContain('Standard ISO');
  });
});

describe('create_grant_from_template', () => {
  const base = {
    templateName: 'Standard ISO - 4 Year Vesting',
    companyId: 'co-1',
    employeeId: 'stk-1',
    equityPlanId: 'plan-1',
    numberOfShares: 1000,
    grantDate: '2026-01-01',
  };

  it('refuses without confirm, posting nothing', async () => {
    const post = jest.fn();
    const client = makeClient({ post });
    const result = await tool('create_grant_from_template').handler(base, client);
    expect(post).not.toHaveBeenCalled();
    expect(firstText(result)).toContain('CONFIRMATION REQUIRED');
    expect(firstText(result)).toContain('1,000 shares');
    expect(firstText(result)).toContain('Standard ISO');
  });

  it('with confirm, POSTs to /from-template without the confirm flag', async () => {
    const post = jest
      .fn()
      .mockResolvedValue({ data: { grantId: 'G-1', status: 'pending' } });
    const client = makeClient({ post });
    const result = await tool('create_grant_from_template').handler(
      { ...base, confirm: true },
      client
    );
    expect(post).toHaveBeenCalledWith('/api/v1/equity-grants/from-template', {
      templateName: base.templateName,
      companyId: 'co-1',
      employeeId: 'stk-1',
      equityPlanId: 'plan-1',
      numberOfShares: 1000,
      grantDate: '2026-01-01',
    });
    expect(firstText(result)).toContain('G-1');
  });
});

describe('exercise_grant', () => {
  it('refuses without confirm and names the share count', async () => {
    const post = jest.fn();
    const client = makeClient({ post });
    const result = await tool('exercise_grant').handler(
      { id: 'G-1', sharesToExercise: 500 },
      client
    );
    expect(post).not.toHaveBeenCalled();
    expect(firstText(result)).toContain('CONFIRMATION REQUIRED');
    expect(firstText(result)).toContain('500 shares');
    expect(firstText(result)).toContain('G-1');
  });

  it('with confirm, POSTs to /equity-grants/:id/exercise without id or confirm in the body', async () => {
    const post = jest.fn().mockResolvedValue({ data: { exercisedShares: 500 } });
    const client = makeClient({ post });
    const result = await tool('exercise_grant').handler(
      { confirm: true, id: 'G-1', sharesToExercise: 500, paymentMethod: 'cash' },
      client
    );
    expect(post).toHaveBeenCalledWith('/api/v1/equity-grants/G-1/exercise', {
      sharesToExercise: 500,
      paymentMethod: 'cash',
    });
    expect(firstText(result)).toContain('Exercise recorded');
  });
});

describe('get_exercise_request', () => {
  it('GETs /api/v1/exercise-requests/:id', async () => {
    const client = makeClient({
      get: jest.fn().mockResolvedValue({ data: { id: 'ex-1', status: 'pending' } }),
    });
    const result = await tool('get_exercise_request').handler({ id: 'ex-1' }, client);
    expect(client.get).toHaveBeenCalledWith('/api/v1/exercise-requests/ex-1');
    expect(firstText(result)).toContain('ex-1');
  });
});

describe('list_exercise_requests', () => {
  it('GETs /api/v1/exercise-requests/company/:companyId', async () => {
    const client = makeClient({
      get: jest.fn().mockResolvedValue({ data: [{ id: 'ex-1' }] }),
    });
    const result = await tool('list_exercise_requests').handler({ companyId: 'co-1' }, client);
    expect(client.get).toHaveBeenCalledWith('/api/v1/exercise-requests/company/co-1');
    expect(firstText(result)).toContain('ex-1');
  });
});

describe('get_employee_grants', () => {
  it('GETs /api/v1/equity-grants/employee/:employeeId', async () => {
    const client = makeClient({
      get: jest.fn().mockResolvedValue({ data: [{ grantId: 'G-1' }] }),
    });
    const result = await tool('get_employee_grants').handler({ employeeId: 'stk-1' }, client);
    expect(client.get).toHaveBeenCalledWith('/api/v1/equity-grants/employee/stk-1');
    expect(firstText(result)).toContain('G-1');
  });
});

describe('get_employee_grant_summary', () => {
  it('GETs /api/v1/equity-grants/employee/:employeeId/summary', async () => {
    const client = makeClient({
      get: jest.fn().mockResolvedValue({ data: { totalGranted: 1000, vested: 250 } }),
    });
    const result = await tool('get_employee_grant_summary').handler(
      { employeeId: 'stk-1' },
      client
    );
    expect(client.get).toHaveBeenCalledWith('/api/v1/equity-grants/employee/stk-1/summary');
    expect(firstText(result)).toContain('totalGranted');
  });
});
