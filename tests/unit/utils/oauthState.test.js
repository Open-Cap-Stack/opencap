'use strict';

/**
 * Issue #1751 — unit tests for the signed-OAuth-state primitive.
 *
 * Separate from tests/security/ainativeOAuthState.test.js on purpose: that
 * suite pins the HANDLER behaviour (is the attack refused, does a real login
 * still work), this one pins the CRYPTO contract. A weakness in the primitive
 * that the handler happens not to exercise today would otherwise be invisible
 * until a second caller adopts it — and the whole reason this module exists as
 * a shared utility is that a second caller is expected.
 */

const path = require('path');

const REPO = path.join(__dirname, '../../..');
const { createState, verifyState, DEFAULT_TTL_MS } =
  require(path.join(REPO, 'utils/oauthState'));

const ENV = 'TEST_OAUTH_STATE_SECRET';

const withSecret = (secret, fn) => {
  const saved = { [ENV]: process.env[ENV], JWT_SECRET: process.env.JWT_SECRET };
  if (secret === null) {
    delete process.env[ENV];
    delete process.env.JWT_SECRET;
  } else {
    process.env[ENV] = secret;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
};

describe('Issue #1751 — utils/oauthState', () => {
  describe('round trip', () => {
    it('verifies a state it minted and returns the payload', () => {
      withSecret('s3cret', () => {
        const state = createState({ codeVerifier: 'v1', flow: 'login' }, { envVar: ENV });
        const payload = verifyState(state, { envVar: ENV });

        expect(payload).not.toBeNull();
        expect(payload.codeVerifier).toBe('v1');
        expect(payload.flow).toBe('login');
        expect(typeof payload.issuedAt).toBe('number');
      });
    });

    it('two states for an identical payload differ (replay)', () => {
      withSecret('s3cret', () => {
        const a = createState({ codeVerifier: 'v' }, { envVar: ENV });
        const b = createState({ codeVerifier: 'v' }, { envVar: ENV });
        expect(a).not.toBe(b);
        // Both still verify — the nonce must not break validity.
        expect(verifyState(a, { envVar: ENV })).not.toBeNull();
        expect(verifyState(b, { envVar: ENV })).not.toBeNull();
      });
    });
  });

  describe('forgery is refused', () => {
    it('a state signed with a DIFFERENT secret does not verify', () => {
      const forged = withSecret('attacker-secret', () =>
        createState({ codeVerifier: 'evil' }, { envVar: ENV }));

      withSecret('real-secret', () => {
        expect(verifyState(forged, { envVar: ENV })).toBeNull();
      });
    });

    it('a swapped payload keeping a valid signature does not verify', () => {
      withSecret('s3cret', () => {
        const good = createState({ codeVerifier: 'mine' }, { envVar: ENV });
        const sig = good.split('.')[1];
        const evil = Buffer.from(JSON.stringify({
          codeVerifier: 'theirs', issuedAt: Date.now(), nonce: 'x'
        })).toString('base64url');

        expect(verifyState(`${evil}.${sig}`, { envVar: ENV })).toBeNull();
      });
    });

    it('a THREE-segment state does not verify against the first segment', () => {
      // A permissive `split('.')` destructure would let `a.b.c` validate
      // against the signature of `a` while carrying other data in `c`.
      withSecret('s3cret', () => {
        const good = createState({ codeVerifier: 'v' }, { envVar: ENV });
        expect(verifyState(`${good}.extra`, { envVar: ENV })).toBeNull();
      });
    });

    it('a signature of a different LENGTH is refused without throwing', () => {
      // `crypto.timingSafeEqual` THROWS on a length mismatch, so an uncaught
      // call would turn hostile input into a 500 and leak a distinguishing
      // oracle. The length pre-check is what prevents that.
      withSecret('s3cret', () => {
        const good = createState({ codeVerifier: 'v' }, { envVar: ENV });
        const short = `${good.split('.')[0]}.AAA`;
        expect(() => verifyState(short, { envVar: ENV })).not.toThrow();
        expect(verifyState(short, { envVar: ENV })).toBeNull();
      });
    });
  });

  describe('malformed input is null, never a throw', () => {
    it.each([
      ['undefined', undefined],
      ['null', null],
      ['a number', 12345],
      ['an object', { a: 1 }],
      ['an empty string', ''],
      ['no separator', 'abcdef'],
      ['empty payload', '.sig'],
      ['empty signature', 'payload.'],
      ['the legacy verifier format', 'x:ATTACKER_VERIFIER']
    ])('%s -> null', (_label, input) => {
      withSecret('s3cret', () => {
        expect(() => verifyState(input, { envVar: ENV })).not.toThrow();
        expect(verifyState(input, { envVar: ENV })).toBeNull();
      });
    });

    it('a validly-signed NON-OBJECT payload is refused', () => {
      // A bare number or string would pass `&&` checks on absent fields
      // further up the stack.
      withSecret('s3cret', () => {
        const crypto = require('crypto');
        const payloadB64 = Buffer.from(JSON.stringify(42)).toString('base64url');
        const sig = crypto.createHmac('sha256', 's3cret').update(payloadB64).digest('base64url');
        expect(verifyState(`${payloadB64}.${sig}`, { envVar: ENV })).toBeNull();
      });
    });

    it('a validly-signed ARRAY payload is refused', () => {
      withSecret('s3cret', () => {
        const crypto = require('crypto');
        const payloadB64 = Buffer.from(JSON.stringify([1, 2])).toString('base64url');
        const sig = crypto.createHmac('sha256', 's3cret').update(payloadB64).digest('base64url');
        expect(verifyState(`${payloadB64}.${sig}`, { envVar: ENV })).toBeNull();
      });
    });
  });

  describe('time bounds', () => {
    it('a state older than the TTL is refused', () => {
      withSecret('s3cret', () => {
        const stale = createState({ codeVerifier: 'v' }, {
          envVar: ENV,
          issuedAt: Date.now() - (DEFAULT_TTL_MS + 1000)
        });
        expect(verifyState(stale, { envVar: ENV })).toBeNull();
      });
    });

    it('a state just inside the TTL still verifies', () => {
      withSecret('s3cret', () => {
        const fresh = createState({ codeVerifier: 'v' }, {
          envVar: ENV,
          issuedAt: Date.now() - (DEFAULT_TTL_MS - 5000)
        });
        expect(verifyState(fresh, { envVar: ENV })).not.toBeNull();
      });
    });

    it('a FUTURE-dated state beyond the TTL is refused', () => {
      // Unreachable by an attacker (it needs the signing key), but a
      // clock-skewed instance can mint one, and such a state would otherwise
      // never expire — which is the one thing the TTL exists to prevent.
      withSecret('s3cret', () => {
        const future = createState({ codeVerifier: 'v' }, {
          envVar: ENV,
          issuedAt: Date.now() + (DEFAULT_TTL_MS + 60000)
        });
        expect(verifyState(future, { envVar: ENV })).toBeNull();
      });
    });

    it('a small clock skew in either direction is tolerated', () => {
      withSecret('s3cret', () => {
        const skewed = createState({ codeVerifier: 'v' }, {
          envVar: ENV, issuedAt: Date.now() + 2000
        });
        expect(verifyState(skewed, { envVar: ENV })).not.toBeNull();
      });
    });

    it('a NaN or Infinity issuedAt is refused', () => {
      withSecret('s3cret', () => {
        const crypto = require('crypto');
        for (const bad of ['null', '"x"']) {
          const payloadB64 = Buffer
            .from(`{"codeVerifier":"v","issuedAt":${bad},"nonce":"n"}`)
            .toString('base64url');
          const sig = crypto.createHmac('sha256', 's3cret').update(payloadB64).digest('base64url');
          expect(verifyState(`${payloadB64}.${sig}`, { envVar: ENV })).toBeNull();
        }
      });
    });
  });

  describe('a missing secret fails LOUDLY, never open', () => {
    it('createState throws', () => {
      withSecret(null, () => {
        expect(() => createState({ a: 1 }, { envVar: ENV })).toThrow(/required to sign/);
      });
    });

    it('verifyState throws rather than accepting everything', () => {
      // The critical one. An empty-keyed HMAC still produces a stable
      // signature, so a silent fallback would make every state verify while
      // looking like the control worked — #1062/#1336's fail-open shape.
      const state = withSecret('s3cret', () => createState({ a: 1 }, { envVar: ENV }));
      withSecret(null, () => {
        expect(() => verifyState(state, { envVar: ENV })).toThrow(/required to sign/);
      });
    });

    it('falls back to JWT_SECRET when the specific var is unset', () => {
      const saved = { [ENV]: process.env[ENV], JWT_SECRET: process.env.JWT_SECRET };
      try {
        delete process.env[ENV];
        process.env.JWT_SECRET = 'jwt-fallback';
        const state = createState({ a: 1 }, { envVar: ENV });
        expect(verifyState(state, { envVar: ENV })).not.toBeNull();
      } finally {
        for (const [k, v] of Object.entries(saved)) {
          if (v === undefined) delete process.env[k]; else process.env[k] = v;
        }
      }
    });
  });
});

describe('#2157 browser binding', () => {
  const { createBrowserBinding, checkBrowserBinding } = require('../../../utils/oauthState');

  it('a fresh binding matches its own nonce', () => {
    const b = createBrowserBinding();
    expect(checkBrowserBinding({ bind: b.hash }, b.nonce)).toBe('ok');
  });

  it('the hash does not reveal the nonce', () => {
    const b = createBrowserBinding();
    expect(b.hash).not.toBe(b.nonce);
    expect(b.hash).not.toContain(b.nonce);
  });

  it('another browser\'s nonce is a mismatch', () => {
    const mine = createBrowserBinding();
    const theirs = createBrowserBinding();
    expect(checkBrowserBinding({ bind: mine.hash }, theirs.nonce)).toBe('mismatch');
  });

  it('no cookie is missing, no claim is unbound', () => {
    const b = createBrowserBinding();
    expect(checkBrowserBinding({ bind: b.hash }, undefined)).toBe('missing');
    expect(checkBrowserBinding({ bind: b.hash }, '')).toBe('missing');
    expect(checkBrowserBinding({ codeVerifier: 'v' }, b.nonce)).toBe('unbound');
    expect(checkBrowserBinding(null, b.nonce)).toBe('unbound');
  });

  it('never throws on a hostile cookie or claim (length mismatch, non-string)', () => {
    expect(checkBrowserBinding({ bind: 'short' }, 'x'.repeat(500))).toBe('mismatch');
    expect(checkBrowserBinding({ bind: { evil: 1 } }, 'x')).toBe('unbound');
    expect(checkBrowserBinding({ bind: 'abc' }, ['a'])).toBe('missing');
  });
});
