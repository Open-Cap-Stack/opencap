/**
 * Issue #2246 — 409A AI valuation must use LIVE AINative models, and the
 * fallback loop must advance to the next model when one is permanently gone.
 *
 * The production incident: services/valuation409AAgentService.js hardcoded
 * `deepseek-r1` (quantitative) and `mistral-large` (narrative) as primaries,
 * with a fallback chain of deepseek-v3 / qwen3-235b-cerebras / mistral-large /
 * deepseek-v3.2 — every one of which is dead or rate-limited on the AINative
 * API. A call to POST /v1/messages with `deepseek-r1` returns 500
 * "model_deprecated", so Step 1 ("Researching comparables") threw and the whole
 * 409A job failed.
 *
 * TWO distinct regressions are covered here:
 *
 *   1. The model CONSTANTS must be the verified-live ones (claude-sonnet-4.5
 *      primary; no deepseek-r1 / mistral-large / qwen3 anywhere).
 *
 *   2. The retry loop in ainativeChat() must FALL THROUGH to the next model on a
 *      simulated 500 model_deprecated AND on a 404 — not only on the
 *      overloaded/rate-limited statuses (529/503/429/402) it handled before.
 *      Before #2246 a dead primary threw immediately and never tried the chain.
 */

// Mock axios BEFORE requiring the service so the module picks up the mock.
jest.mock('axios');
const axios = require('axios');

const agent = require('../../../services/valuation409AAgentService');
const { MODELS, FALLBACK_CHAIN, ainativeChat } = agent;

// Build an axios-style error with a given HTTP status and response body.
function httpError(status, data) {
  const err = new Error(`Request failed with status code ${status}`);
  err.response = { status, data };
  return err;
}

// A normal successful /v1/messages response shape: { content: [{ text }] }.
function okResponse(text) {
  return { data: { content: [{ text }] } };
}

const MESSAGES = [{ role: 'user', content: 'hello' }];

describe('409A agent — live model configuration (issue #2246)', () => {
  test('quantitative and narrative primaries are claude-sonnet-4.5', () => {
    expect(MODELS.quantitative).toBe('claude-sonnet-4.5');
    expect(MODELS.narrative).toBe('claude-sonnet-4.5');
  });

  test('no dead model id survives anywhere in MODELS or the fallback chain', () => {
    const DEAD = ['deepseek-r1', 'mistral-large', 'qwen3-235b-cerebras', 'deepseek-v3', 'deepseek-v3.2'];
    const allModels = [
      MODELS.quantitative,
      MODELS.narrative,
      ...(FALLBACK_CHAIN[MODELS.quantitative] || []),
      ...(FALLBACK_CHAIN[MODELS.narrative] || []),
    ];
    for (const dead of DEAD) {
      expect(allModels).not.toContain(dead);
    }
  });

  test('fallback chain for each primary is the verified-live set', () => {
    const expected = ['claude-opus-4', 'kimi-k2', 'mistral-3-14b'];
    expect(FALLBACK_CHAIN[MODELS.quantitative]).toEqual(expected);
    expect(FALLBACK_CHAIN[MODELS.narrative]).toEqual(expected);
  });
});

describe('409A agent — ainativeChat fallback loop (issue #2246)', () => {
  beforeEach(() => {
    axios.post.mockReset();
  });

  test('primary succeeds: calls once with the primary model, no fallback', async () => {
    axios.post.mockResolvedValueOnce(okResponse('primary ok'));

    const result = await ainativeChat(MESSAGES, { model: MODELS.quantitative });

    expect(result).toBe('primary ok');
    expect(axios.post).toHaveBeenCalledTimes(1);
    expect(axios.post.mock.calls[0][1].model).toBe(MODELS.quantitative);
  });

  test('500 model_deprecated on the primary advances to the next model', async () => {
    // Primary dies with exactly the production error; first fallback succeeds.
    axios.post
      .mockRejectedValueOnce(httpError(500, { error: { type: 'model_deprecated', message: 'model is deprecated' } }))
      .mockResolvedValueOnce(okResponse('fallback ok'));

    const result = await ainativeChat(MESSAGES, { model: MODELS.quantitative });

    expect(result).toBe('fallback ok');
    expect(axios.post).toHaveBeenCalledTimes(2);
    expect(axios.post.mock.calls[0][1].model).toBe(MODELS.quantitative);
    expect(axios.post.mock.calls[1][1].model).toBe(FALLBACK_CHAIN[MODELS.quantitative][0]);
  });

  test('404 model-not-found on the primary advances to the next model', async () => {
    axios.post
      .mockRejectedValueOnce(httpError(404, { error: { message: 'model not found' } }))
      .mockResolvedValueOnce(okResponse('fallback ok'));

    const result = await ainativeChat(MESSAGES, { model: MODELS.narrative });

    expect(result).toBe('fallback ok');
    expect(axios.post).toHaveBeenCalledTimes(2);
    expect(axios.post.mock.calls[1][1].model).toBe(FALLBACK_CHAIN[MODELS.narrative][0]);
  });

  test('walks the ENTIRE chain when every model but the last is dead', async () => {
    const chain = [MODELS.quantitative, ...FALLBACK_CHAIN[MODELS.quantitative]];
    // Fail every model with model_deprecated except the final one.
    for (let i = 0; i < chain.length - 1; i++) {
      axios.post.mockRejectedValueOnce(httpError(500, { error: { message: 'model_deprecated' } }));
    }
    axios.post.mockResolvedValueOnce(okResponse('last one ok'));

    const result = await ainativeChat(MESSAGES, { model: MODELS.quantitative });

    expect(result).toBe('last one ok');
    expect(axios.post).toHaveBeenCalledTimes(chain.length);
    // Confirm the models were tried in chain order.
    chain.forEach((model, i) => {
      expect(axios.post.mock.calls[i][1].model).toBe(model);
    });
  });

  test('overloaded (529) still falls through, preserving the pre-existing behavior', async () => {
    axios.post
      .mockRejectedValueOnce(httpError(529, { error: { message: 'overloaded' } }))
      .mockResolvedValueOnce(okResponse('recovered'));

    const result = await ainativeChat(MESSAGES, { model: MODELS.quantitative });

    expect(result).toBe('recovered');
    expect(axios.post).toHaveBeenCalledTimes(2);
  });

  test('a genuinely non-recoverable error (400) throws without trying fallbacks', async () => {
    axios.post.mockRejectedValueOnce(httpError(400, { error: { message: 'bad request' } }));

    await expect(ainativeChat(MESSAGES, { model: MODELS.quantitative })).rejects.toThrow();
    expect(axios.post).toHaveBeenCalledTimes(1); // no fallback attempted
  });

  test('if every model in the chain is dead, the last error is thrown', async () => {
    const chain = [MODELS.quantitative, ...FALLBACK_CHAIN[MODELS.quantitative]];
    for (let i = 0; i < chain.length; i++) {
      axios.post.mockRejectedValueOnce(httpError(500, { error: { message: 'model_deprecated' } }));
    }

    await expect(ainativeChat(MESSAGES, { model: MODELS.quantitative })).rejects.toThrow();
    expect(axios.post).toHaveBeenCalledTimes(chain.length);
  });
});
