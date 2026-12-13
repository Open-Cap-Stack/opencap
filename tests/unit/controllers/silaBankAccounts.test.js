/**
 * Who may link, list and attach Sila bank accounts (#2288).
 */
process.env.SKIP_DB_SETUP = 'true';
process.env.SILA_ENV = 'sandbox';
process.env.SILA_BASE_URL = 'https://sandbox.silamoney.com/0.2';
process.env.SILA_APP_HANDLE = 'ainative';

jest.mock('../../../services/silaService');
jest.mock('../../../models/SPV', () => ({ findBySPVID: jest.fn(), findById: jest.fn() }));

const httpMocks = require('node-mocks-http');
const sila = require('../../../services/silaService');
const SPV = require('../../../models/SPV');
const accounts = require('../../../controllers/silaController');
const funding = require('../../../controllers/spvFundingAccount');

const user = { userId: 'u1', companyId: 'c1', role: 'founder' };
const run = async (handler, options) => {
  const req = httpMocks.createRequest(options);
  req.user = options.user || user;
  const res = httpMocks.createResponse();
  await handler(req, res);
  return res;
};

beforeEach(() => {
  jest.resetAllMocks();
  sila.getEntity.mockImplementation(async (handle, filter) => (filter?.userId === 'u1' ? { userId: 'u1' } : null));
  sila.getAccounts.mockResolvedValue([{ accountName: 'ops' }]);
  SPV.findBySPVID.mockResolvedValue({ SPVID: 'spv-1', ParentCompanyID: 'c1' });
});

describe('bank accounts', () => {
  it('links an account on an entity the caller owns', async () => {
    sila.linkAccount.mockResolvedValue({ account_name: 'ops', status: 'SUCCESS' });
    const res = await run(accounts.linkAccount, { body: { user_handle: 'h', mode: 'direct', account_name: 'ops' } });
    expect(res.statusCode).toBe(201);
  });

  it.each(['linkAccount', 'listAccounts'])('%s refuses another user\'s handle', async (name) => {
    const res = await run(accounts[name], { user: { ...user, userId: 'u2' }, body: { user_handle: 'h' }, params: { handle: 'h' } });
    expect(res.statusCode).toBe(404);
    expect(sila.linkAccount).not.toHaveBeenCalled();
    expect(sila.getAccounts).not.toHaveBeenCalled();
  });

  it('will not let a second user register a recorded handle', async () => {
    sila.getEntity.mockResolvedValue({ userId: 'someone-else' });
    const res = await run(accounts.registerEntity, { body: { user_handle: 'h', type: 'individual' } });
    expect(res.statusCode).toBe(409);
    expect(sila.registerUser).not.toHaveBeenCalled();
    expect(sila.persistEntity).not.toHaveBeenCalled();
  });

  it('records nothing when Sila refuses a registration', async () => {
    sila.getEntity.mockResolvedValue(null);
    sila.registerUser.mockResolvedValue({ response: { success: false, message: 'taken' }, userHandle: 'h', wallet: {} });
    const res = await run(accounts.registerEntity, { body: { user_handle: 'h', type: 'individual' } });
    expect(res.statusCode).toBe(422);
    expect(sila.persistEntity).not.toHaveBeenCalled();
  });
});

describe('SPV funding account', () => {
  const attach = (extra = {}) => run(funding.attachFundingAccount, {
    params: { id: 'spv-1' }, body: { user_handle: 'h', account_name: 'ops' }, ...extra,
  });

  it('attaches a linked account to the caller\'s own SPV', async () => {
    sila.saveFundingAccount.mockResolvedValue({ spvId: 'spv-1' });
    const res = await attach();
    expect(res.statusCode).toBe(200);
    expect(sila.saveFundingAccount).toHaveBeenCalledWith(expect.objectContaining({ spvId: 'spv-1', companyId: 'c1', accountName: 'ops' }));
  });

  it('refuses another company\'s SPV', async () => {
    const res = await attach({ user: { ...user, companyId: 'c2' } });
    expect(res.statusCode).toBe(403);
    expect(sila.saveFundingAccount).not.toHaveBeenCalled();
  });

  it('refuses a handle the caller does not own', async () => {
    const res = await attach({ user: { ...user, userId: 'u2' } });
    expect(res.statusCode).toBe(404);
    expect(sila.saveFundingAccount).not.toHaveBeenCalled();
  });

  it('refuses an account that is not linked', async () => {
    sila.getAccounts.mockResolvedValue([]);
    const res = await attach();
    expect(res.statusCode).toBe(404);
  });

  it('reads back, and answers 404 when there is none', async () => {
    sila.getFundingAccount.mockResolvedValueOnce({ accountName: 'ops' }).mockResolvedValueOnce(null);
    expect((await run(funding.getFundingAccount, { params: { id: 'spv-1' } })).statusCode).toBe(200);
    expect((await run(funding.getFundingAccount, { params: { id: 'spv-1' } })).statusCode).toBe(404);
  });
});
