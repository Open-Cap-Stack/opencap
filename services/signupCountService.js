/**
 * core#12459: how many accounts exist only in OpenCapStack (no AINative link).
 * AINative's admin dashboard shows this number; no user data leaves here.
 */
const User = require('../models/User');

const PAGE_SIZE = 200;

async function countUnlinkedAccounts() {
  let count = 0;
  // ZeroDB cannot filter on a missing field, so the match is made here.
  for (let skip = 0; ; skip += PAGE_SIZE) {
    // eslint-disable-next-line no-await-in-loop
    const page = await User.find({}, { skip, limit: PAGE_SIZE });
    if (page.queryFailed) {
      throw new Error('users table could not be read');
    }
    count += page.filter((user) => !user.ainativeId && !user.deletedAt).length;
    if (page.length < PAGE_SIZE) return count;
  }
}

module.exports = { countUnlinkedAccounts };
