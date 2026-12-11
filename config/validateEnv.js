/**
 * Environment Variable Validation
 * 
 * Validates that critical environment variables are configured correctly
 * at application startup. In production, missing or insecure values will
 * cause the process to throw. In development/test, warnings are logged.
 * 
 * GitHub Issue #355
 */

function validateEnvironment() {
  const isProd = process.env.NODE_ENV === 'production';
  const warnings = [];
  const errors = [];
  // Informational boot notes: things an operator should SEE in the deploy log
  // but that are not problems — a resolved default, a deliberate fallback, an
  // optional integration left unconfigured. Kept distinct from `warnings` so a
  // quiet note cannot be mistaken for a scary warning (#2251).
  const info = [];

  // JWT_SECRET is always required
  if (!process.env.JWT_SECRET) {
    const msg = 'JWT_SECRET is not set';
    if (isProd) {
      errors.push(msg);
    } else {
      warnings.push(msg);
    }
  } else if (process.env.JWT_SECRET.trim() === '') {
    const msg = 'JWT_SECRET is set but empty';
    if (isProd) {
      errors.push(msg);
    } else {
      warnings.push(msg);
    }
  } else {
    // In production, JWT_SECRET must not be the default test value or common placeholders
    const insecureDefaults = [
      'test-secret',
      'your-secret-key',
      'your_jwt_secret_here',
      'your_jwt_secret_here_minimum_32_chars',
      'secret',
      'changeme',
      'password',
    ];
    if (isProd && insecureDefaults.includes(process.env.JWT_SECRET.toLowerCase())) {
      errors.push('JWT_SECRET must be changed from default/placeholder value in production');
    }

    // JWT_SECRET must be at least 32 characters (Issue #379)
    const MIN_JWT_SECRET_LENGTH = 32;
    if (process.env.JWT_SECRET.length < MIN_JWT_SECRET_LENGTH) {
      const msg = `JWT_SECRET must be at least ${MIN_JWT_SECRET_LENGTH} characters (current length: ${process.env.JWT_SECRET.length}). Generate one with: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`;
      if (isProd) {
        errors.push(msg);
      } else {
        warnings.push(msg);
      }
    }
  }

  // JWT_REFRESH_SECRET is required for login to work
  if (!process.env.JWT_REFRESH_SECRET) {
    const msg = 'JWT_REFRESH_SECRET is not set — login will crash when issuing refresh tokens';
    if (isProd) {
      errors.push(msg);
    } else {
      warnings.push(msg);
    }
  }

  // NODE_ENV should be explicitly set
  if (!process.env.NODE_ENV) {
    warnings.push('NODE_ENV is not explicitly set (defaulting to development behavior)');
  }

  // Issue #1488: #851's email-verification gate fails OPEN, and silently.
  //
  // controllers/authController.js:277-278 computes
  //
  //     const canSendEmail = Boolean(process.env.EMAIL_PASS || process.env.RESEND_API_KEY);
  //     const requireVerification = canSendEmail && !isDevelopment;
  //
  // and then sets `status: requireVerification ? 'pending' : 'active'` with
  // `emailVerified: !requireVerification`. So with no email provider
  // configured, EVERY registration auto-activates and gets a usable token —
  // confirmed live against production, which returned
  // `emailVerificationRequired: false` for a real unauthenticated signup.
  //
  // The dev/test fallback is deliberate and correct (creating accounts nobody
  // can activate is worse than not gating), and that is why this is not an
  // error. The defect is that PRODUCTION was indistinguishable from a
  // misconfigured environment, with nothing logged — the #1062/#947 shape,
  // where a guard's precondition is an env var and its absence fails open
  // quietly.
  //
  // A WARNING, NOT AN ERROR, DELIBERATELY. validateEnvironment throws on
  // production errors, and an unconfigured email provider is not a reason to
  // refuse to boot a running revenue system — that converts a
  // signup-hardening gap into a total outage. Whether verification is
  // mandatory is a decision for whoever owns the environment; this only makes
  // it impossible for that decision to go unnoticed.
  if (isProd && !process.env.EMAIL_PASS && !process.env.RESEND_API_KEY) {
    warnings.push(
      'No email provider configured (RESEND_API_KEY or EMAIL_PASS) — '
      + 'email verification FAILS OPEN: registrations auto-activate as already '
      + 'verified and receive a usable token, so email ownership is never proven '
      + '(see #851, #1488). Set RESEND_API_KEY to enable the gate.'
    );
  }

  // At least one ZeroDB credential must be present
  const hasZeroDBKey = !!process.env.ZERODB_API_KEY;
  const hasAINativeToken = !!process.env.AINATIVE_API_TOKEN;

  if (!hasZeroDBKey && !hasAINativeToken) {
    const msg = 'Neither ZERODB_API_KEY nor AINATIVE_API_TOKEN is set';
    if (isProd) {
      errors.push(msg);
    } else {
      warnings.push(msg);
    }
  }

  // Stripe configuration validation
  if (process.env.STRIPE_SECRET_KEY) {
    if (!process.env.STRIPE_SECRET_KEY.startsWith('sk_') && !process.env.STRIPE_SECRET_KEY.startsWith('rk_')) {
      const msg = 'STRIPE_SECRET_KEY does not have the expected Stripe key format (sk_* or rk_*)';
      if (isProd) {
        errors.push(msg);
      } else {
        warnings.push(msg);
      }
    }
  } else {
    warnings.push('STRIPE_SECRET_KEY is not set - Stripe billing features will be disabled');
  }

  if (isProd && process.env.STRIPE_SECRET_KEY && !process.env.STRIPE_WEBHOOK_SECRET) {
    errors.push('STRIPE_WEBHOOK_SECRET is required in production when Stripe is enabled');
  }

  // Mercury webhook secret (#947 / #1062 / #1336, point 1)
  //
  // POST /api/v1/webhooks/mercury is unauthenticated by design — /webhooks is
  // on app.js's global skip-list for authenticateToken and
  // verifyCompanyAccess, because Mercury posts to it directly. The
  // controller's own HMAC check is therefore the ONLY gate on the endpoint,
  // and that check sits inside `if (webhookSecret)`: with the variable unset
  // there is no signature requirement and no authentication of any kind, so
  // anyone who can reach the URL can post arbitrary Mercury events.
  //
  // This WARNS rather than erroring — a deliberate asymmetry with the Stripe
  // rule immediately above. MERCURY_WEBHOOK_SECRET is currently unset in
  // production, so erroring would fail the next boot: taking the service down
  // in order to fix a hole, which is precisely the trap all three issues
  // document. The required ordering is: operator sets the secret, confirm real
  // webhooks still verify, THEN remove the `if (webhookSecret)` guard so a
  // missing secret fails closed. Only after that first step should this be
  // promoted to an error, alongside that change.
  //
  // Warning rather than staying silent is the whole point: the gap must not
  // persist merely because nothing announces it. #947 asked for exactly this
  // and nothing had implemented it.
  //
  // Gated on Mercury actually being configured — warning when the integration
  // is unused would be noise, and noisy warnings are how real ones get
  // ignored.
  const mercuryConfigured = Boolean(
    process.env.MERCURY_API_KEY || process.env.MERCURY_OWNER_USER_ID
  );
  if (mercuryConfigured && !process.env.MERCURY_WEBHOOK_SECRET) {
    warnings.push(
      'MERCURY_WEBHOOK_SECRET is not set — the Mercury webhook at ' +
      'POST /api/v1/webhooks/mercury accepts UNSIGNED, unauthenticated ' +
      'requests, because its signature verification is skipped entirely when ' +
      'the secret is absent. Set it, confirm real Mercury webhooks still ' +
      'verify, then remove the `if (webhookSecret)` guard so a missing secret ' +
      'fails closed (see #1336 / #947 / #1062 for the required ordering).'
    );
  }

  // Issue #791: production advertises a PLACEHOLDER x402 pay_to address.
  //
  // Confirmed live: GET /.well-known/x402 returns
  // `pay_to: 0x0000000000000000000000000000000000000402`, which is
  // config/x402.js's PLACEHOLDER_WALLET. The feature is live-discoverable and
  // advertises a real price (1 USDC on Base), so an agent that actually paid
  // would send funds to a burn-style address.
  //
  // routes/v1/healthRoutes.js already surfaces this as an `x402_wallet`
  // readiness warning (and it is live). This adds the other half #791 asks
  // for: a STARTUP warning. A readiness probe only tells something that polls
  // it; a boot-time warning puts it in the deploy log, where the person who
  // just deployed sees it.
  //
  // The detector is REUSED rather than reimplemented as a presence check,
  // because `isPlatformWalletConfigured()` compares against the placeholder —
  // so setting the var TO the placeholder is the same condition as not setting
  // it. A hand-rolled `!process.env.X402_...` here would disagree with the 402
  // challenge in exactly that case, and a warning that disagrees with the
  // thing it reports on is worse than none.
  //
  // A WARNING, NOT AN ERROR: the rest of the API is fully usable without agent
  // payments, which is the same reasoning healthRoutes gives for warn-not-fail.
  if (isProd) {
    try {
      // Required lazily: this module is loaded at boot before much else, and a
      // config file should not be able to break startup by failing to import.
      // eslint-disable-next-line global-require
      const { isPlatformWalletConfigured } = require('./x402');
      if (!isPlatformWalletConfigured()) {
        warnings.push(
          'X402_PLATFORM_WALLET_ADDRESS is unset (or set to the placeholder) — '
          + 'GET /.well-known/x402 and the live 402 challenge advertise a real '
          + 'price with a PLACEHOLDER pay_to address, so agent payments cannot '
          + 'be received and anything actually paid is sent to a burn-style '
          + 'address. Set it to a wallet OpenCap Stack controls (see #791).'
        );
      }
    } catch (err) {
      warnings.push(`Could not evaluate x402 wallet configuration: ${err.message}`);
    }
  }

  // Issue #1780: #1751 closed the AINative SSO login-CSRF hole, but gated
  // ENFORCEMENT behind AINATIVE_OAUTH_REQUIRE_STATE — which is unset in
  // production, so both doors still accept an unsigned or absent `state`:
  //
  //   GET  /api/v1/auth/callback/ainative   (authController, ainativeOAuthCallback)
  //   POST /api/v1/auth/exchange-token      (authController, exchangeAINativeToken)
  //
  // The gate is deliberate and must NOT simply be switched on. The live
  // frontend posts code/code_verifier with no state, so requiring one before
  // the frontend routes through `ainativeOAuthStart` would turn a CSRF hole
  // into a total SSO outage — strictly worse, and the #1007/#1688 shape where
  // fail-closed is not automatically safe. Same ordering trap, and the same
  // warn-not-error resolution, as the MERCURY_WEBHOOK_SECRET rule above.
  //
  // A WARNING, NOT AN ERROR, for that reason: erroring would fail the next boot
  // to report a hole that cannot yet be safely closed. The required ordering is
  // recorded on #1780 — frontend first, confirm a real login, then set the flag.
  //
  // Warning rather than staying silent is the point. Without it the residual
  // lives only in a code comment on a CLOSED issue, which is where an
  // unperformed operator step goes to die.
  //
  // THE PREDICATE IS IMPORTED, NOT RE-SPELLED. Both gates parse `=== 'true'`
  // after lowercasing, so REQUIRE_STATE=1 / =yes / =on read as OFF. A
  // hand-rolled `!process.env.AINATIVE_OAUTH_REQUIRE_STATE` here would go
  // SILENT for exactly those values while the gates stayed open — an operator
  // sets `=1`, sees no warning, and concludes it is closed. That is the trap
  // the x402 rule above names: "a warning that disagrees with the thing it
  // reports on is worse than none."
  //
  // Gated on AINative SSO actually being configured, for the reason the Mercury
  // rule gives: warning about an unused integration is noise, and noisy
  // warnings are how real ones get ignored.
  const ainativeSsoConfigured = Boolean(
    process.env.AINATIVE_OAUTH_CLIENT_ID || process.env.AINATIVE_OAUTH_CLIENT_SECRET
  );
  if (ainativeSsoConfigured) {
    try {
      // Required lazily for the same reason as ./x402 above: a config file must
      // not be able to break startup by failing to import.
      // eslint-disable-next-line global-require
      const { isStateEnforced } = require('../utils/oauthState');
      if (!isStateEnforced()) {
        warnings.push(
          'AINATIVE_OAUTH_REQUIRE_STATE is not enabled — GET /api/v1/auth/'
          + 'callback/ainative and POST /api/v1/auth/exchange-token still accept '
          + 'an absent or unsigned OAuth state, so the login-CSRF path #1751 '
          + 'fixed remains open: a victim who loads a crafted URL is issued a '
          + 'real OCS session for the ATTACKER\'s identity. Do NOT just set this '
          + '— the frontend must route through the server-side start endpoint '
          + 'first, or enabling it breaks SSO outright (see #1780 for the '
          + 'required ordering).'
        );
      }
    } catch (err) {
      warnings.push(`Could not evaluate AINative OAuth state enforcement: ${err.message}`);
    }
  }

  // Issue #1985: OPS_ALERT_EMAIL, the recipient for operator alerts.
  //
  // The `payout.failed` webhook handler raises the only operator alert in the
  // repo today — real money that failed to reach someone's bank account. #1985
  // was that alert being a no-op by construction (a call to a `sendAlert` no
  // module defined, behind a `typeof` guard). With that fixed, the remaining way
  // for the alert to go nowhere is an unset recipient, and the point of warning
  // here is that the operator learns it at BOOT rather than from the absence of
  // an email after a payout has already failed.
  //
  // A WARNING, NOT AN ERROR, consistent with the Mercury and x402 rules above:
  // the API is fully usable without operator alerting, and erroring would fail
  // the next boot in order to report a gap, which is the trap those issues
  // document.
  //
  // Gated on Stripe Connect actually being configured, for the reason the
  // Mercury rule gives — warning about an unused integration is noise, and
  // noisy warnings are how real ones get ignored.
  //
  // IT ASKS THE SENDER, rather than testing the variable for presence. A
  // hand-rolled `!process.env.OPS_ALERT_EMAIL` reads a lone `","` or `" "` as
  // configured and stays silent, while the sender parses the same value to zero
  // recipients and delivers nothing — a warning that disagrees with the thing it
  // reports on, which is the trap the x402 rule above names. An operator who
  // typed a stray comma would see no warning and conclude it was done.
  //
  // #2004 landed this rule with the parse DUPLICATED here, because #1985's
  // sender was in flight and the resolver's name was unsettled — coupling the
  // warning to a function not yet on main would have made the warning the thing
  // that broke the boot it exists to inform. #2007 has since merged
  // `resolveOperatorAlertRecipients`, so the duplicate is now collapsed, as
  // that comment said to do. The sibling rules above import their predicate for
  // the same reason: #1938's lesson is that two copies of a default drift until
  // one of them lies.
  if (process.env.STRIPE_CONNECT_WEBHOOK_SECRET) {
    let opsAlertRecipients = [];
    try {
      // Required lazily for the same reason as ./x402 and ../utils/oauthState
      // above: a config file must not break startup by failing to import.
      // eslint-disable-next-line global-require
      opsAlertRecipients = require('../services/emailService').resolveOperatorAlertRecipients();
    } catch (err) {
      warnings.push(`Could not evaluate operator alert configuration: ${err.message}`);
      opsAlertRecipients = null;
    }
    if (opsAlertRecipients && opsAlertRecipients.length === 0) {
      warnings.push(
        'OPS_ALERT_EMAIL is not set — the Stripe Connect payout.failed '
        + 'operator alert has no recipient, so a payout that fails to reach '
        + "an accountant's bank account produces only a console line nobody "
        + 'is paged on (#1985). Set it to one or more comma-separated '
        + 'addresses a human actually reads. Note the sender domain must be '
        + 'Resend-verified or the send is refused outright (#1900).'
      );
    }
  }

  // OAuth configuration validation (Issue #381)
  // If GOOGLE_CLIENT_ID is set, validate it's properly configured
  if (process.env.GOOGLE_CLIENT_ID) {
    // Ensure it's not a placeholder value
    if (process.env.GOOGLE_CLIENT_ID === 'your-google-client-id' ||
        process.env.GOOGLE_CLIENT_ID === 'placeholder' ||
        process.env.GOOGLE_CLIENT_ID.length < 20) {
      const msg = 'GOOGLE_CLIENT_ID appears to be a placeholder or invalid';
      if (isProd) {
        errors.push(msg);
      } else {
        warnings.push(msg);
      }
    }

    // Validate it has the correct format (ends with .apps.googleusercontent.com)
    if (!process.env.GOOGLE_CLIENT_ID.endsWith('.apps.googleusercontent.com')) {
      const msg = 'GOOGLE_CLIENT_ID does not have the expected Google OAuth format';
      // Warn but don't block startup — Google OAuth may use non-standard formats in some configurations
      warnings.push(msg);
    }
  }

  // If OAuth is enabled in production, require proper configuration
  if (isProd && process.env.ENABLE_OAUTH === 'true') {
    if (!process.env.GOOGLE_CLIENT_ID) {
      errors.push('GOOGLE_CLIENT_ID is required when OAuth is enabled in production');
    }
    if (!process.env.FRONTEND_URL) {
      errors.push('FRONTEND_URL is required when OAuth is enabled in production');
    }
  }

  // Plugin OAuth configuration validation (Issue #507)
  const pluginVars = ['PLUGIN_CLIENT_ID', 'PLUGIN_CLIENT_SECRET', 'PLUGIN_REDIRECT_URI'];
  const hasAnyPlugin = pluginVars.some(v => !!process.env[v]);
  if (hasAnyPlugin) {
    // If any plugin var is set, all three should be set
    for (const varName of pluginVars) {
      if (!process.env[varName]) {
        const msg = `${varName} is not set (required when other PLUGIN_* vars are configured)`;
        if (isProd) {
          errors.push(msg);
        } else {
          warnings.push(msg);
        }
      }
    }
  } else if (isProd) {
    // In production, plugin vars are required for plugin store integration
    for (const varName of pluginVars) {
      if (!process.env[varName]) {
        errors.push(`${varName} is required in production for plugin store integration`);
      }
    }
  }

  // ENCRYPTION_KEY — required for Clerk customer key storage (Issue #618)
  if (!process.env.ENCRYPTION_KEY) {
    const msg = 'ENCRYPTION_KEY is not set — Clerk customer key encryption will fail. Generate with: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"';
    if (isProd) {
      errors.push(msg);
    } else {
      warnings.push(msg);
    }
  } else if (process.env.ENCRYPTION_KEY.length !== 64 || !/^[0-9a-f]+$/i.test(process.env.ENCRYPTION_KEY)) {
    const msg = 'ENCRYPTION_KEY must be exactly 64 hex characters (32 bytes)';
    if (isProd) {
      errors.push(msg);
    } else {
      warnings.push(msg);
    }
  }

  // Issue #2241: OpenCapStack Resend marketing-audience sync.
  //
  // OCS users are synced into a dedicated Resend audience ("OpenCapStack") via
  // services/marketingAudienceService.js. That sync needs two things: a Resend
  // API key (RESEND_API_KEY — already carried by the service for transactional
  // mail) and the audience id (OPENCAPSTACK_RESEND_AUDIENCE_ID).
  //
  // BOTH ARE OPTIONAL, and this is a WARNING not an error — consistent with the
  // Mercury/x402/SSO rules above. Audience sync is marketing, not a revenue
  // path: a missing audience id must never fail the boot, and by contract the
  // service no-ops (returns { skipped:true }) when either value is absent, so a
  // signup can never fail because of it. The single warning here is the only
  // signal that the sync is dormant, emitted once at startup rather than per
  // signup (the service stays silent on the no-op path so it does not spam
  // deploy logs).
  //
  // RESEND_API_KEY is not validated for presence on its own elsewhere — the
  // email fail-open rule above only reads it as one of two providers — so the
  // audience-id half is what actually gates this feature. We warn only when the
  // key IS present but the audience id is not, i.e. when someone clearly means
  // to have mail working but has not finished wiring the audience; warning when
  // nothing Resend-related is configured would be noise on a bare dev box.
  if (process.env.RESEND_API_KEY && !process.env.OPENCAPSTACK_RESEND_AUDIENCE_ID) {
    warnings.push(
      'OPENCAPSTACK_RESEND_AUDIENCE_ID is not set — OpenCapStack users will NOT '
      + 'be synced into the dedicated Resend marketing audience. New-signup and '
      + 'SSO-provisioning audience sync is a no-op until it is set, and signups '
      + 'are unaffected either way (see #2241). Create the "OpenCapStack" Resend '
      + 'audience, capture its id, and set this variable to enable the sync.'
    );
  }

  // Issue #2251: QuickBooks integration boot report.
  //
  // The QuickBooks integration (epic #759) is complete and deployed, but none
  // of its env vars were reported here — so a deploy missing credentials looked
  // perfectly healthy at boot and failed only when a user clicked "Connect
  // QuickBooks". This block makes the three states distinguishable in the deploy
  // log: fully configured (quiet), PARTIALLY configured (a loud warning), and
  // not configured at all (a quiet info note, because the integration is
  // optional).
  //
  // A WARNING, NOT AN ERROR, for the partial case, and only a note for the rest:
  // consistent with the Mercury/x402/SSO rules above, QuickBooks is an optional
  // integration and the rest of the API is fully usable without it, so none of
  // this may fail the boot. The partial case is the dangerous one precisely
  // because it does not fail at boot — it fails later, on the user action — and
  // that is what the warning exists to pull forward.
  //
  // THE REPORT IS DERIVED FROM THE SAME VALUES THE CODE USES, not re-spelled.
  // The required set, the state-secret fallback, and the resolved host are each
  // read exactly as services/quickbooksService.js and
  // controllers/quickbooksOAuthController.js resolve them, so the report cannot
  // drift from what it reports on — the x402 rule above: "a warning that
  // disagrees with the thing it reports on is worse than none." A hand-rolled
  // presence check here (e.g. `!process.env.QUICKBOOKS_OAUTH_STATE_SECRET`
  // claiming "unset" while the code happily falls back to JWT_SECRET) is exactly
  // the drift that rule forbids.
  {
    // The vars that signal an intent to configure QuickBooks at all. The OAuth
    // consent/callback flow cannot function without these three, and each is
    // read directly by the connect flow (QUICKBOOKS_CLIENT_ID /
    // QUICKBOOKS_CLIENT_SECRET in clientAuthHeader, QUICKBOOKS_REDIRECT_URI in
    // redirectUri()).
    const qbIdentityVars = {
      QUICKBOOKS_CLIENT_ID: process.env.QUICKBOOKS_CLIENT_ID,
      QUICKBOOKS_CLIENT_SECRET: process.env.QUICKBOOKS_CLIENT_SECRET,
      QUICKBOOKS_REDIRECT_URI: process.env.QUICKBOOKS_REDIRECT_URI,
    };
    const anyQbIntent = Object.values(qbIdentityVars).some(Boolean);

    if (!anyQbIntent) {
      // None of the identity vars set → the integration is simply not
      // configured. A quiet note, not a warning: QuickBooks is optional and an
      // operator who never meant to enable it should not see alarm.
      info.push(
        'QuickBooks integration is not configured (no QUICKBOOKS_CLIENT_ID / '
        + 'QUICKBOOKS_CLIENT_SECRET / QUICKBOOKS_REDIRECT_URI). This is an '
        + 'optional integration; see docs/integrations/QUICKBOOKS_SETUP.md to '
        + 'enable it.'
      );
    } else {
      // Some QB intent is present → every required var must be present, or the
      // integration is half-wired: healthy at boot, failing on "Connect
      // QuickBooks". The required set is the five named in #2251:
      //   - the three identity vars above,
      //   - ENCRYPTION_KEY (token encryption on the callback write — also
      //     validated for its own sake above, so this only adds the QB context),
      //   - and an OAuth-state signing secret, which stateSecret() resolves as
      //     QUICKBOOKS_OAUTH_STATE_SECRET || JWT_SECRET. A dedicated secret is
      //     preferred but JWT_SECRET is an accepted fallback, so the required
      //     condition is "either is present", matching the code rather than
      //     demanding the dedicated one.
      const missing = [];
      for (const [name, value] of Object.entries(qbIdentityVars)) {
        if (!value) missing.push(name);
      }
      if (!process.env.ENCRYPTION_KEY) missing.push('ENCRYPTION_KEY');
      const hasStateSecret = Boolean(
        process.env.QUICKBOOKS_OAUTH_STATE_SECRET || process.env.JWT_SECRET
      );
      if (!hasStateSecret) missing.push('QUICKBOOKS_OAUTH_STATE_SECRET (or JWT_SECRET)');

      if (missing.length > 0) {
        warnings.push(
          'QuickBooks integration is only PARTIALLY configured — some QuickBooks '
          + 'env vars are set but these required ones are missing: '
          + `${missing.join(', ')}. The integration will look healthy at boot and `
          + 'fail only when a user clicks "Connect QuickBooks" (connect throws, or '
          + 'the callback cannot encrypt tokens). Set the missing vars or unset the '
          + 'rest; see docs/integrations/QUICKBOOKS_SETUP.md (#2251).'
        );
      }

      // Surface the OAUTH_STATE_SECRET → JWT_SECRET fallback. It does not fail —
      // it quietly signs OAuth state with the session-signing secret — so it
      // must be VISIBLE rather than only discoverable by reading stateSecret().
      if (!process.env.QUICKBOOKS_OAUTH_STATE_SECRET && process.env.JWT_SECRET) {
        info.push(
          'QUICKBOOKS_OAUTH_STATE_SECRET is not set — QuickBooks OAuth state is '
          + 'being signed with JWT_SECRET (a deliberate, supported fallback). Set '
          + 'QUICKBOOKS_OAUTH_STATE_SECRET to sign it with a dedicated secret '
          + '(#2251).'
        );
      }

      // Report the RESOLVED Intuit host, resolved exactly as
      // services/quickbooksService.js does (QUICKBOOKS_API_BASE_URL wins;
      // otherwise the QUICKBOOKS_ENVIRONMENT switch, defaulting to sandbox). A
      // prod deploy that forgot QUICKBOOKS_ENVIRONMENT reads the sandbox host and
      // finds no data — this line makes that immediate instead of mysterious.
      const resolvedHost = process.env.QUICKBOOKS_API_BASE_URL
        || (process.env.QUICKBOOKS_ENVIRONMENT === 'production'
          ? 'https://quickbooks.api.intuit.com'
          : 'https://sandbox-quickbooks.api.intuit.com');
      const envLabel = process.env.QUICKBOOKS_API_BASE_URL
        ? 'explicit QUICKBOOKS_API_BASE_URL'
        : (process.env.QUICKBOOKS_ENVIRONMENT === 'production' ? 'production' : 'sandbox (default)');
      info.push(
        `QuickBooks Intuit host in use: ${resolvedHost} [${envLabel}]. `
        + 'A production deploy that leaves QUICKBOOKS_ENVIRONMENT unset reads the '
        + 'SANDBOX host and will find no real data (#2251).'
      );
    }
  }

  // Issue #2281: Sila Money (ACH integration phase 1) boot report — SANDBOX ONLY.
  //
  // Three distinguishable states in the deploy log, consistent with the
  // Mercury/x402/QuickBooks rules above (none of this may fail the boot — Sila
  // is an optional integration and the rest of the API is fully usable without
  // it):
  //   - not configured at all → a quiet INFO note,
  //   - partially configured   → a loud WARNING naming the missing vars (the
  //     dangerous case: healthy at boot, failing only when Sila is first called),
  //   - fully configured       → an INFO line reporting the resolved base URL
  //     and that it is the SANDBOX.
  //
  // THE REPORT IS DERIVED FROM THE SAME VALUES services/silaService.js READS,
  // not re-spelled — the x402 rule above: "a warning that disagrees with the
  // thing it reports on is worse than none." The resolved base URL and the
  // sandbox-only guard here match the service's _getBaseUrl() / _assertSandbox()
  // exactly, so the report cannot drift from the code it describes.
  //
  // CRITICAL: the Sila service HARD-REFUSES to run unless SILA_ENV==='sandbox'
  // AND the base URL contains 'sandbox.silamoney.com'. This block reports a
  // production-pointed config as a WARNING so the misconfiguration is loud in
  // the deploy log, but — like Mercury/QuickBooks — does not fail the boot; the
  // refusal happens in the service itself the moment it is required/called.
  {
    // The vars that signal an intent to configure Sila at all. Issue #2295:
    // auth is the OAuth2 JWT flow, so SILA_CLIENT_ID / SILA_CLIENT_SECRET are
    // the identity vars (SILA_PRIVATE_KEY is no longer the auth principal — it
    // is neither required nor an error if still present).
    const silaIdentityVars = {
      SILA_APP_HANDLE: process.env.SILA_APP_HANDLE,
      SILA_CLIENT_ID: process.env.SILA_CLIENT_ID,
      SILA_CLIENT_SECRET: process.env.SILA_CLIENT_SECRET,
      SILA_PRIVATE_KEY: process.env.SILA_PRIVATE_KEY,
      SILA_API_KEY: process.env.SILA_API_KEY,
      SILA_APP_ID: process.env.SILA_APP_ID,
      SILA_ENV: process.env.SILA_ENV,
      SILA_BASE_URL: process.env.SILA_BASE_URL,
    };
    const anySilaIntent = Object.values(silaIdentityVars).some(Boolean);

    if (!anySilaIntent) {
      info.push(
        'Sila Money integration is not configured (no SILA_APP_HANDLE / '
        + 'SILA_CLIENT_ID / SILA_CLIENT_SECRET / SILA_ENV). This is an optional, '
        + 'SANDBOX-ONLY integration (ACH integration phase 1, #2281).'
      );
    } else {
      // Resolve the base URL exactly as services/silaService._getBaseUrl() does.
      const resolvedBaseUrl = process.env.SILA_BASE_URL
        || 'https://sandbox.silamoney.com/0.2';

      // The vars the service requires to mint a JWT and send a request under the
      // OAuth2 flow (#2295): SILA_APP_HANDLE (header + auth_token body),
      // SILA_CLIENT_ID + SILA_CLIENT_SECRET (Basic auth on /auth_token).
      // SILA_PRIVATE_KEY is intentionally NOT required.
      const missing = [];
      if (!process.env.SILA_APP_HANDLE) missing.push('SILA_APP_HANDLE');
      if (!process.env.SILA_CLIENT_ID) missing.push('SILA_CLIENT_ID');
      if (!process.env.SILA_CLIENT_SECRET) missing.push('SILA_CLIENT_SECRET');
      if (missing.length > 0) {
        warnings.push(
          'Sila Money integration is only PARTIALLY configured — some SILA_* '
          + 'env vars are set but these required ones are missing: '
          + `${missing.join(', ')}. The integration will look healthy at boot and `
          + 'fail only when Sila is first called (#2281).'
        );
      }

      // The SANDBOX-ONLY guard, mirrored from silaService._assertSandbox(). A
      // config that is NOT unambiguously sandbox is reported loudly here; the
      // service itself refuses to run in that state.
      const envIsSandbox = process.env.SILA_ENV === 'sandbox';
      const urlIsSandbox = resolvedBaseUrl.includes('sandbox.silamoney.com');
      if (!envIsSandbox || !urlIsSandbox) {
        warnings.push(
          'Sila Money is configured but NOT unambiguously pointed at the '
          + `SANDBOX (SILA_ENV=${process.env.SILA_ENV || 'unset'}, base URL `
          + `${resolvedBaseUrl}). silaService is SANDBOX-ONLY and will REFUSE to `
          + "run unless SILA_ENV==='sandbox' and the base URL contains "
          + "'sandbox.silamoney.com'. It will never touch Sila production or move "
          + 'real money (#2281).'
        );
      } else {
        info.push(
          `Sila Money host in use: ${resolvedBaseUrl} [SANDBOX]. `
          + 'silaService is SANDBOX-ONLY and refuses any non-sandbox target (#2281).'
        );
      }
    }
  }

  // Emit warnings for non-production environments
  if (warnings.length > 0) {
    warnings.forEach(w => console.warn(`WARNING: ${w}`));
  }

  // Emit informational notes (resolved defaults, deliberate fallbacks, optional
  // integrations left off). Not warnings — logged at info level so they read as
  // "here is what is in effect", not "here is a problem".
  if (info.length > 0) {
    info.forEach(n => console.info(`INFO: ${n}`));
  }

  // In production, throw if there are any errors
  if (errors.length > 0) {
    throw new Error(
      `Environment validation failed:\n  - ${errors.join('\n  - ')}`
    );
  }

  return { warnings, errors, info };
}

module.exports = { validateEnvironment };
