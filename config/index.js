// config/index.js
//
// Issue #1180: JWT_SECRET no longer carries a `|| 'test-secret'` fallback.
// `financialReportingController.validateApiKey` reads `config.JWT_SECRET` and
// guards on it being falsy — that guard was dead while the fallback existed, so
// a deploy that lost JWT_SECRET would have verified API keys against the public
// literal 'test-secret' instead of returning 500. Leaving it undefined makes the
// existing guard live.
//
// Resolved via a getter rather than at module load so the value tracks
// process.env (dotenv may load after this module is first required).
module.exports = {
  get JWT_SECRET() {
    return process.env.JWT_SECRET;
  },
  MONGODB_URI: process.env.MONGODB_URI || 'mongodb://mongo:27017/opencap',
  API_VERSION: 'v1',
  AUTH: {
    TOKEN_EXPIRATION: '24h',
    REFRESH_TOKEN_EXPIRATION: '7d',
    SALT_ROUNDS: 10
  },
  PERMISSIONS: {
    GET: 'read:reports',
    POST: 'create:reports',
    PUT: 'update:reports',
    PATCH: 'update:reports',
    DELETE: 'delete:reports'
  }
};