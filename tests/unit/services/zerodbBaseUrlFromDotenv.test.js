'use strict';

/**
 * A ZERODB_BASE_URL set only in a `.env` file must reach the ZeroDB client.
 *
 * THE BUG. `app.js` required `services/zerodbService` (directly, and through
 * middleware and routes) before it called `dotenv.config()`. The service is a
 * singleton whose constructor read `process.env.ZERODB_BASE_URL` and baked it
 * into `axios.create({ baseURL })` at require time. So with `.env` pointing at
 * a local ZeroDB, the client silently used the default Cloud URL, while
 * `ZERODB_PROJECT_ID` (read later, in initialize) came from `.env`. Every init
 * call went to api.ainative.studio with a local project id and got
 * 404 "Project not found".
 *
 * Two defences, each tested here:
 *   1. zerodbService resolves its base URL per request, so load order cannot
 *      freeze a stale value into the client.
 *   2. app.js and server.js load dotenv before requiring anything else.
 */

jest.unmock('../../../services/zerodbService');

const fs = require('fs');
const os = require('os');
const path = require('path');

const ENV_KEYS = ['ZERODB_BASE_URL'];
let saved;
let tmpDir;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  ENV_KEYS.forEach((k) => delete process.env[k]);
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zerodb-dotenv-'));
});

afterEach(() => {
  ENV_KEYS.forEach((k) => {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  });
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** Send one request through the service's real axios client and return the URL it would hit. */
async function effectiveUrl(service, urlPath) {
  let seen;
  service.client.defaults.adapter = async (config) => {
    const axios = require('axios');
    seen = axios.getUri(config);
    return { data: {}, status: 200, statusText: 'OK', headers: {}, config };
  };
  await service.client.get(urlPath);
  return seen;
}

describe('ZERODB_BASE_URL supplied only through a dotenv file', () => {
  it('reaches the client even when the service was required BEFORE dotenv.config() ran', async () => {
    fs.writeFileSync(path.join(tmpDir, '.env'), 'ZERODB_BASE_URL=http://localhost:8010/api/v1\n');

    let service;
    jest.isolateModules(() => {
      // The old app.js order: service first...
      service = require('../../../services/zerodbService');
    });
    // ...dotenv second.
    require('dotenv').config({ path: path.join(tmpDir, '.env') });

    expect(process.env.ZERODB_BASE_URL).toBe('http://localhost:8010/api/v1');
    expect(service.baseURL).toBe('http://localhost:8010');
    await expect(effectiveUrl(service, '/api/v1/projects')).resolves.toBe(
      'http://localhost:8010/api/v1/projects'
    );
  });

  it('still defaults to Cloud when no ZERODB_BASE_URL is set anywhere', async () => {
    let service;
    jest.isolateModules(() => {
      service = require('../../../services/zerodbService');
    });

    expect(service.baseURL).toBe('https://api.ainative.studio');
    await expect(effectiveUrl(service, '/api/v1/projects')).resolves.toBe(
      'https://api.ainative.studio/api/v1/projects'
    );
  });

  it('an explicitly assigned baseURL still wins over the environment', async () => {
    process.env.ZERODB_BASE_URL = 'http://localhost:8010/api/v1';
    let service;
    jest.isolateModules(() => {
      service = require('../../../services/zerodbService');
    });
    service.baseURL = 'http://other-host:9000';

    await expect(effectiveUrl(service, '/api/v1/projects')).resolves.toBe(
      'http://other-host:9000/api/v1/projects'
    );
  });
});

describe('entry points load dotenv before requiring anything else', () => {
  /** The first statement in the file that is not a comment, blank or 'use strict'. */
  const firstStatement = (file) => {
    const src = fs.readFileSync(path.join(__dirname, '../../..', file), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '');
    return src.split('\n')
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('//') && !/^['"]use strict['"];?$/.test(l));
  };

  it.each(['app.js', 'server.js'])('%s loads dotenv first', (file) => {
    expect(firstStatement(file)).toMatch(/^require\(['"]dotenv['"]\)\.config\(\);?$/);
  });
});
