/**
 * AINative Agent Service
 * Issue #625: Shared AINative chat completion service for AI agent pipeline
 *
 * Wraps the AINative OpenAI-compatible chat/completions endpoint with:
 * - Model fallback chain on overload (5xx / 429 / 402)
 * - 120-second timeout
 * - JSON response parsing with fence stripping
 */

const axios = require('axios');
const JSON5 = require('json5');

const AINATIVE_BASE = 'https://api.ainative.studio/v1';
// Issue #2339: llama-3.1-8b reached end-of-life on 2026-08-26 and every
// model in the old FALLBACK_CHAIN (deepseek-v3, mistral-large) was ALSO
// dead/unavailable -- confirmed live, every one of them returns a 400/403/503
// from api.ainative.studio right now, not a 429/402/503/529 the retry loop
// below recognizes. That combination meant every feature built on this
// service (data room reconstruction, 409A valuations, Clerky parsing, deal
// room chat) had been silently 100% broken, discovered only by actually
// running the pipeline end-to-end rather than by reading the code. Replaced
// with three models confirmed live against the real API.
const DEFAULT_MODEL = 'llama-3.3-70b';
const DEFAULT_TEMPERATURE = 0.3;
const DEFAULT_MAX_TOKENS = 8192;
const REQUEST_TIMEOUT_MS = 120000;

// Fallback chain: primary → alternates tried in order on a retriable status
const FALLBACK_CHAIN = [
  'llama-3.3-70b',
  'claude-sonnet-4.5',
  'gpt-oss-120b'
];

/**
 * Send a chat completion request to AINative's OpenAI-compatible endpoint.
 * Retries down the fallback chain on rate-limit / overload errors.
 *
 * @param {Array<{role:string, content:string}>} messages
 * @param {Object} [options]
 * @param {string} [options.model]        - Override primary model
 * @param {number} [options.temperature]  - Sampling temperature
 * @param {number} [options.max_tokens]   - Maximum output tokens
 * @param {string} [options.system]       - Optional system prompt injected as first message
 * @returns {Promise<string>} The assistant's text content
 */
async function ainativeChat(messages, options = {}) {
  const primaryModel = options.model || DEFAULT_MODEL;

  // Build the fallback list: primary first, then the rest of the chain (deduplicated)
  const modelsToTry = [
    primaryModel,
    ...FALLBACK_CHAIN.filter(m => m !== primaryModel)
  ];

  const temperature = options.temperature !== undefined ? options.temperature : DEFAULT_TEMPERATURE;
  const max_tokens  = options.max_tokens  !== undefined ? options.max_tokens  : DEFAULT_MAX_TOKENS;

  // If a system prompt was supplied, inject it as a leading system message
  const finalMessages = options.system
    ? [{ role: 'system', content: options.system }, ...messages]
    : messages;

  const apiToken = process.env.AINATIVE_API_TOKEN;
  if (!apiToken) {
    throw new Error('AINATIVE_API_TOKEN environment variable is not set');
  }

  let lastErr;

  for (const model of modelsToTry) {
    try {
      if (model !== primaryModel) {
        console.log(`[AINative] Falling back to ${model} (${primaryModel} unavailable)`);
      }

      const response = await axios.post(
        `${AINATIVE_BASE}/chat/completions`,
        {
          model,
          messages:    finalMessages,
          temperature,
          max_tokens
        },
        {
          headers: {
            Authorization:  `Bearer ${apiToken}`,
            'Content-Type': 'application/json'
          },
          timeout: REQUEST_TIMEOUT_MS
        }
      );

      const content = response?.data?.choices?.[0]?.message?.content;
      if (!content) {
        throw new Error('Empty response from AINative chat/completions');
      }
      return content;

    } catch (err) {
      const status = err.response?.status;
      // Retriable: rate-limited, overloaded, payment required, service
      // unavailable -- and 500, which api.ainative.studio uses as its generic
      // envelope for a provider-side failure (e.g. a deprecated/retired model,
      // confirmed live: a 410-Gone from the underlying provider arrives here
      // as a 500). Without 500 in this list a single dead model in the chain
      // never falls through to the next one; it just throws immediately.
      if (status === 429 || status === 402 || status === 500 || status === 503 || status === 529) {
        lastErr = err;
        continue;
      }
      // Non-retriable — surface immediately
      throw err;
    }
  }

  throw lastErr;
}

/**
 * Parse JSON from an LLM response that may be wrapped in markdown code fences
 * or prefixed/suffixed with prose.
 *
 * Handles:
 *   - ```json ... ``` fences
 *   - ``` ... ``` fences
 *   - <thinking>...</thinking> chain-of-thought blocks
 *   - Raw JSON
 *   - JSON embedded inside prose (extracts outermost object or array)
 *
 * @param {string} content - Raw string from ainativeChat()
 * @returns {*} Parsed JavaScript value
 * @throws {Error} If no valid JSON can be extracted
 */
function parseJsonFromResponse(content) {
  if (typeof content !== 'string') {
    throw new Error('parseJsonFromResponse: input must be a string');
  }

  let clean = content
    .replace(/<thinking>[\s\S]*?<\/thinking>/g, '')
    .replace(/```json\n?/g, '')
    .replace(/```\n?/g, '')
    .trim();

  // Direct parse
  try {
    return JSON.parse(clean);
  } catch { /* fall through */ }

  // Determine whether an object or array appears first
  const objStart = clean.indexOf('{');
  const arrStart = clean.indexOf('[');
  const hasObj = objStart !== -1;
  const hasArr = arrStart !== -1;
  const objFirst = hasObj && (!hasArr || objStart < arrStart);

  if (objFirst) {
    // Try full-span object extraction first
    const objEnd = clean.lastIndexOf('}');
    if (objEnd > objStart) {
      try {
        return JSON.parse(clean.slice(objStart, objEnd + 1));
      } catch { /* fall through — LLM may have returned multiple objects */ }
    }

    // Multiple JSON objects in response: scan forward matching braces to find first complete object
    let depth = 0;
    let inStr = false;
    let escape = false;
    for (let i = objStart; i < clean.length; i++) {
      const ch = clean[i];
      if (escape) { escape = false; continue; }
      if (ch === '\\' && inStr) { escape = true; continue; }
      if (ch === '"') { inStr = !inStr; continue; }
      if (inStr) continue;
      if (ch === '{') depth++;
      if (ch === '}') {
        depth--;
        if (depth === 0) {
          try {
            return JSON.parse(clean.slice(objStart, i + 1));
          } catch { break; }
        }
      }
    }
  }

  // Extract outermost array [ ... ]
  if (hasArr) {
    const arrEnd = clean.lastIndexOf(']');
    if (arrEnd > arrStart) {
      try {
        return JSON.parse(clean.slice(arrStart, arrEnd + 1));
      } catch { /* fall through */ }
    }
  }

  // Object appeared after array — try it as fallback
  if (hasObj && !objFirst) {
    const objEnd = clean.lastIndexOf('}');
    if (objEnd > objStart) {
      try {
        return JSON.parse(clean.slice(objStart, objEnd + 1));
      } catch { /* fall through */ }
    }
  }

  // Last resort: JSON5 lenient parser handles trailing commas, duplicate keys, comments
  try {
    if (hasObj) {
      const objEnd = clean.lastIndexOf('}');
      if (objEnd > objStart) return JSON5.parse(clean.slice(objStart, objEnd + 1));
    }
    if (hasArr) {
      const arrEnd = clean.lastIndexOf(']');
      if (arrEnd > arrStart) return JSON5.parse(clean.slice(arrStart, arrEnd + 1));
    }
    return JSON5.parse(clean);
  } catch { /* fall through */ }

  const err = new Error(
    `parseJsonFromResponse: could not extract valid JSON from response: ${clean.slice(0, 300)}`
  );
  err.rawContent = content;
  throw err;
}

/**
 * ainativeChatWithRetry — wraps ainativeChat with tracewright-style retry loop.
 * On JSON parse failure, injects the bad response + error back into context.
 * Up to maxRetries attempts.
 *
 * @param {Array<{role:string, content:string}>} messages
 * @param {Object} [options] - same options as ainativeChat
 * @param {number} [maxRetries=3] - maximum number of attempts
 * @returns {Promise<{ content: string, parsed: * }>}
 */
async function ainativeChatWithRetry(messages, options = {}, maxRetries = 3) {
  let lastError;
  let contextMessages = [...messages];

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    let content;
    try {
      content = await ainativeChat(contextMessages, options);
    } catch (err) {
      // ainativeChat already exhausted its own fallback chain across every
      // configured model before this throws -- re-prompting "respond with
      // valid JSON" below is nonsensical here, since no model ever actually
      // responded. Surface the real failure immediately instead of burning
      // the remaining retry attempts on a misdiagnosed JSON error (this is
      // exactly what happened live when every model was simultaneously
      // dead: 3 retries, each re-prompting the model about invalid JSON,
      // for an error that was never about JSON at all).
      throw err;
    }

    try {
      const parsed = parseJsonFromResponse(content);
      return { content, parsed };
    } catch (err) {
      lastError = err;
      if (attempt < maxRetries) {
        // Inject error context for next attempt (tracewright pattern)
        contextMessages = [
          ...contextMessages,
          { role: 'assistant', content: err.rawContent || '' },
          {
            role: 'user',
            content: `Your previous response could not be parsed as JSON. Error: ${err.message}. Please respond with valid JSON only, no markdown fences.`
          }
        ];
      }
    }
  }
  throw lastError;
}

module.exports = { ainativeChat, parseJsonFromResponse, ainativeChatWithRetry };
