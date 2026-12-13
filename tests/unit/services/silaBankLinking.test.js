/**
 * Sila bank account linking (#2288). Sandbox only; all HTTP and storage mocked.
 */
process.env.SKIP_DB_SETUP = 'true';
process.env.SILA_ENV = 'sandbox';
process.env.SILA_BASE_URL = 'https://sandbox.silamoney.com/0.2';
process.env.SILA_APP_HANDLE = 'ainative';
process.env.SILA_CLIENT_ID = 'test-client';
process.env.SILA_CLIENT_SECRET = 'test-client-value';

jest.mock('axios');
jest.mock('../../../services/zerodbService', () => ({ queryRows: jest.fn(), insertRow: jest.fn(), updateRows: jest.fn() }));

const axios = require('axios');
const zerodbService = require('../../../services/zerodbService');
const sila = require('../../../services/silaService');

const direct = { mode: 'direct', accountName: 'ops', accountNumber: '123456789012', routingNumber: '021000021' };

function silaAnswers(data) {
  axios.post.mockImplementation((url) => Promise.resolve({
    data: url.endsWith('/auth_token')
      ? { access_token: { token: 'jwt', expiration: Math.floor(Date.now() / 1000) + 28800 } }
      : data,
  }));
}
const lastCall = () => axios.post.mock.calls[axios.post.mock.calls.length - 1];

beforeEach(() => {
  jest.clearAllMocks();
  sila._resetAuthToken();
  delete process.env.PLAID_CLIENT_ID;
  delete process.env.PLAID_SECRET;
  delete process.env.PLAID_ENV;
  silaAnswers({ success: true, account_name: 'ops', status: 'SUCCESS' });
});

describe('linkAccount', () => {
  it('sends account and routing numbers in direct mode', async () => {
    await sila.linkAccount('handle-1', direct);
    const [url, body] = lastCall();
    expect(url).toBe('https://sandbox.silamoney.com/0.2/link_account');
    expect(body).toMatchObject({ account_number: '123456789012', routing_number: '021000021', account_type: 'CHECKING', account_name: 'ops' });
    expect(body.header.user_handle).toBe('handle-1');
  });

  it('sends a processor token in Plaid mode', async () => {
    Object.assign(process.env, { PLAID_CLIENT_ID: 'a', PLAID_SECRET: 'b', PLAID_ENV: 'sandbox' });
    await sila.linkAccount('handle-1', { mode: 'plaid', accountName: 'ops', processorToken: 'processor-abc' });
    expect(lastCall()[1]).toMatchObject({ provider: 'plaid', provider_token: 'processor-abc', provider_token_type: 'processor' });
  });

  it('says so when Plaid is not configured, without calling Sila', async () => {
    await expect(sila.linkAccount('handle-1', { mode: 'plaid', accountName: 'ops', processorToken: 'p' }))
      .rejects.toMatchObject({ status: 503, message: expect.stringMatching(/Plaid sandbox not configured/) });
    expect(axios.post).not.toHaveBeenCalled();
  });

  it.each([
    [{ ...direct, mode: 'wire' }],
    [{ ...direct, accountName: '' }],
    [{ ...direct, routingNumber: '1234' }],
    [{ ...direct, accountNumber: 'abc' }],
    [{ ...direct, accountType: 'BROKERAGE' }],
  ])('rejects bad input %#', async (input) => {
    await expect(sila.linkAccount('handle-1', input)).rejects.toMatchObject({ status: 400 });
    expect(axios.post).not.toHaveBeenCalled();
  });

  it('treats success:false as a failure', async () => {
    silaAnswers({ success: false, message: 'manual review' });
    await expect(sila.linkAccount('handle-1', direct)).rejects.toMatchObject({ status: 422 });
  });

  it('still refuses anything but the sandbox', async () => {
    process.env.SILA_ENV = 'production';
    try {
      await expect(sila.linkAccount('handle-1', direct)).rejects.toThrow(/sandbox/);
      expect(axios.post).not.toHaveBeenCalled();
    } finally {
      process.env.SILA_ENV = 'sandbox';
    }
  });
});

describe('getAccounts and capabilities', () => {
  it('returns only the last four digits of an account number', async () => {
    silaAnswers([{ account_name: 'ops', account_number: '123456789012', account_type: 'CHECKING', secret_extra: 'x' }]);
    const accounts = await sila.getAccounts('handle-1');
    expect(accounts[0].accountNumberLast4).toBe('9012');
    expect(JSON.stringify(accounts)).not.toMatch(/123456789012|secret_extra/);
  });

  it('asks about one payment instrument', async () => {
    await sila.checkBankAccountCapabilities('handle-1', 'pi-1');
    expect(lastCall()[1]).toMatchObject({ bank_account_id: 'pi-1' });
  });
});

describe('funding account storage', () => {
  const input = { spvId: 'spv-1', companyId: 'c1', userId: 'u1', userHandle: 'h', accountName: 'ops' };

  it('inserts the first time', async () => {
    zerodbService.queryRows.mockResolvedValue({ data: [] });
    await sila.saveFundingAccount(input);
    expect(zerodbService.insertRow).toHaveBeenCalledWith('integrations', expect.objectContaining({ provider: 'sila_funding_account', spvId: 'spv-1' }));
    expect(zerodbService.updateRows).not.toHaveBeenCalled();
  });

  it('replaces an existing one', async () => {
    zerodbService.queryRows.mockResolvedValue({ data: [{ row_data: { ...input } }] });
    await sila.saveFundingAccount({ ...input, accountName: 'new' });
    expect(zerodbService.updateRows).toHaveBeenCalledWith('integrations', expect.objectContaining({
      filter: { provider: 'sila_funding_account', spvId: 'spv-1' },
    }));
    expect(zerodbService.insertRow).not.toHaveBeenCalled();
  });
});
