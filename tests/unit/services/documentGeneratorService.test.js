'use strict';

/**
 * Document Generator Service Tests
 * Issue #666: Document generation engine with RSPA, stock certificate, and 83(b) templates
 */

const {
  generateRSPA,
  generateStockCertificate,
  generate83bElection,
  validateRequired,
  REQUIRED_RSPA_FIELDS,
  REQUIRED_CERT_FIELDS,
  REQUIRED_83B_FIELDS,
} = require('../../../services/documentGeneratorService');

const design = require('../../../config/documentDesign');

// PDFKit embeds subset fonts with a 6-char tag prefix, e.g.
// "AAAAAA+SourceSerif4-Regular". The family name is always present in the
// (latin1-decoded) byte stream once the font is embedded.
const EMBEDDED_FONT_FAMILIES = ['SourceSerif4', 'Archivo', 'JetBrainsMono'];
function assertThemeFontsEmbedded(buf) {
  const bytes = buf.toString('latin1');
  for (const family of EMBEDDED_FONT_FAMILIES) {
    expect(bytes).toContain(family);
  }
}

// ── Fixtures ────────────────────────────────────────────────────────────────

const rspaParams = {
  companyName: 'Acme Corp',
  companyState: 'Delaware',
  purchaserName: 'Jane Doe',
  purchaserAddress: '123 Main St, San Francisco, CA 94105',
  shares: 100000,
  pricePerShare: 0.001,
  totalPrice: 100,
  paymentForm: 'Cash',
  vestingSchedule: '4-year vesting with 1-year cliff',
  vestingMonths: 48,
  cliffMonths: 12,
  effectiveDate: '2026-01-15',
  accelerationProvisions: '100% single-trigger acceleration on Change of Control',
};

const certParams = {
  companyName: 'Acme Corp',
  companyState: 'Delaware',
  holderName: 'Jane Doe',
  shares: 100000,
  certificateNumber: '0001',
  date: '2026-01-15',
  officerName: 'John Smith',
  officerTitle: 'CEO',
};

const election83bParams = {
  taxpayerName: 'Jane Doe',
  companyName: 'Acme Corp',
  shares: 100000,
  transferDate: '2026-01-15',
  taxYear: 2026,
  fairMarketValue: 10000,
  amountPaid: 100,
  restrictions: 'Shares are subject to a 4-year vesting schedule with a 1-year cliff.',
};

// ── Tests ───────────────────────────────────────────────────────────────────

describe('documentGeneratorService', () => {
  // ------------------------------------------------------------------
  // generateRSPA
  // ------------------------------------------------------------------
  describe('generateRSPA', () => {
    it('should return a valid PDF buffer', async () => {
      const buf = await generateRSPA(rspaParams);
      expect(Buffer.isBuffer(buf)).toBe(true);
      // PDF files start with %PDF
      expect(buf.slice(0, 5).toString()).toMatch(/^%PDF-/);
    });

    it('should produce a non-trivially sized PDF', async () => {
      const buf = await generateRSPA(rspaParams);
      // Even a minimal PDFKit doc is > 1 KB
      expect(buf.length).toBeGreaterThan(1000);
    });

    it('should work without optional vesting/acceleration params', async () => {
      const minimal = {
        companyName: 'Beta Inc',
        companyState: 'California',
        purchaserName: 'Bob Builder',
        purchaserAddress: '456 Elm St',
        shares: 5000,
        pricePerShare: 0.01,
        totalPrice: 50,
        paymentForm: 'Promissory Note',
        effectiveDate: '2026-06-01',
      };
      const buf = await generateRSPA(minimal);
      expect(Buffer.isBuffer(buf)).toBe(true);
      expect(buf.slice(0, 5).toString()).toMatch(/^%PDF-/);
    });
  });

  // ------------------------------------------------------------------
  // generateStockCertificate
  // ------------------------------------------------------------------
  describe('generateStockCertificate', () => {
    it('should return a valid PDF buffer', async () => {
      const buf = await generateStockCertificate(certParams);
      expect(Buffer.isBuffer(buf)).toBe(true);
      expect(buf.slice(0, 5).toString()).toMatch(/^%PDF-/);
    });

    it('should produce a non-trivially sized PDF', async () => {
      const buf = await generateStockCertificate(certParams);
      expect(buf.length).toBeGreaterThan(1000);
    });
  });

  // ------------------------------------------------------------------
  // generate83bElection
  // ------------------------------------------------------------------
  describe('generate83bElection', () => {
    it('should return a valid PDF buffer', async () => {
      const buf = await generate83bElection(election83bParams);
      expect(Buffer.isBuffer(buf)).toBe(true);
      expect(buf.slice(0, 5).toString()).toMatch(/^%PDF-/);
    });

    it('should produce a non-trivially sized PDF', async () => {
      const buf = await generate83bElection(election83bParams);
      expect(buf.length).toBeGreaterThan(1000);
    });

    it('should use default restriction text when none provided', async () => {
      const params = { ...election83bParams };
      delete params.restrictions;
      const buf = await generate83bElection(params);
      expect(Buffer.isBuffer(buf)).toBe(true);
      expect(buf.slice(0, 5).toString()).toMatch(/^%PDF-/);
    });
  });

  // ------------------------------------------------------------------
  // validateRequired
  // ------------------------------------------------------------------
  describe('validateRequired', () => {
    it('should return empty array when all required fields are present', () => {
      const missing = validateRequired(REQUIRED_RSPA_FIELDS, rspaParams);
      expect(missing).toEqual([]);
    });

    it('should return missing field names for RSPA', () => {
      const missing = validateRequired(REQUIRED_RSPA_FIELDS, { companyName: 'X' });
      expect(missing).toContain('companyState');
      expect(missing).toContain('purchaserName');
      expect(missing).toContain('shares');
    });

    it('should return missing field names for stock certificate', () => {
      const missing = validateRequired(REQUIRED_CERT_FIELDS, {});
      expect(missing.length).toBe(REQUIRED_CERT_FIELDS.length);
    });

    it('should return missing field names for 83(b) election', () => {
      const missing = validateRequired(REQUIRED_83B_FIELDS, { taxpayerName: 'X', companyName: 'Y' });
      expect(missing).toContain('shares');
      expect(missing).toContain('transferDate');
      expect(missing).not.toContain('taxpayerName');
    });

    it('should treat empty string as missing', () => {
      const missing = validateRequired(['companyName'], { companyName: '' });
      expect(missing).toContain('companyName');
    });

    it('should treat null as missing', () => {
      const missing = validateRequired(['shares'], { shares: null });
      expect(missing).toContain('shares');
    });
  });

  // ------------------------------------------------------------------
  // Required field constants
  // ------------------------------------------------------------------
  describe('required field constants', () => {
    it('REQUIRED_RSPA_FIELDS should include key fields', () => {
      expect(REQUIRED_RSPA_FIELDS).toContain('companyName');
      expect(REQUIRED_RSPA_FIELDS).toContain('shares');
      expect(REQUIRED_RSPA_FIELDS).toContain('effectiveDate');
    });

    it('REQUIRED_CERT_FIELDS should include key fields', () => {
      expect(REQUIRED_CERT_FIELDS).toContain('holderName');
      expect(REQUIRED_CERT_FIELDS).toContain('certificateNumber');
    });

    it('REQUIRED_83B_FIELDS should include key fields', () => {
      expect(REQUIRED_83B_FIELDS).toContain('taxpayerName');
      expect(REQUIRED_83B_FIELDS).toContain('fairMarketValue');
    });
  });

  // ------------------------------------------------------------------
  // Design system (issue #2297): theme module + bundled fonts
  // ------------------------------------------------------------------
  describe('document design system', () => {
    describe('theme module (config/documentDesign)', () => {
      it('exposes the neutral palette tokens verbatim from the spec', () => {
        expect(design.PALETTE.ink).toBe('#17160F');
        expect(design.PALETTE.paper).toBe('#FEFDFB');
        expect(design.PALETTE.rule).toBe('#D3CDC2');
        expect(design.PALETTE.seal).toBe('#4A453D');
      });

      it('keeps company docs neutral: accent and strong rule are near-black ink, not a brand hue', () => {
        // Company documents carry no brand color of their own.
        expect(design.PALETTE.accent).toBe(design.PALETTE.ink);
        expect(design.PALETTE.ruleStrong).toBe(design.PALETTE.ink);
      });

      it('maps the three OFL font families to bundled .ttf files', () => {
        const files = Object.values(design.FONT_FILES).join(' ');
        expect(files).toMatch(/SourceSerif4/);
        expect(files).toMatch(/Archivo/);
        expect(files).toMatch(/JetBrainsMono/);
      });

      it('resolves every bundled font path on disk (would throw at generate-time otherwise)', () => {
        for (const filename of Object.values(design.FONT_FILES)) {
          // fontPath throws if the file is missing — no throw means it ships.
          expect(() => design.fontPath(filename)).not.toThrow();
        }
      });

      it('fontPath throws loudly for a missing font file', () => {
        expect(() => design.fontPath('DoesNotExist.ttf')).toThrow(/font not found/i);
      });
    });

    describe('fonts are embedded in generated PDFs', () => {
      it('embeds all three families in the RSPA', async () => {
        assertThemeFontsEmbedded(await generateRSPA(rspaParams));
      });

      it('embeds all three families in the stock certificate', async () => {
        assertThemeFontsEmbedded(await generateStockCertificate(certParams));
      });

      it('embeds all three families in the 83(b) election', async () => {
        assertThemeFontsEmbedded(await generate83bElection(election83bParams));
      });

      it('produces meaningfully larger PDFs now that real fonts embed (> 10 KB)', async () => {
        // Helvetica-only docs were a couple of KB; embedding subsetted OFL
        // fonts across three families lands every document well above 10 KB.
        const [rspa, cert, e83] = await Promise.all([
          generateRSPA(rspaParams),
          generateStockCertificate(certParams),
          generate83bElection(election83bParams),
        ]);
        expect(rspa.length).toBeGreaterThan(10000);
        expect(cert.length).toBeGreaterThan(10000);
        expect(e83.length).toBeGreaterThan(10000);
      });
    });

    describe('logo slot with graceful no-logo fallback (issue #2298 wires the real logo)', () => {
      // 1x1 transparent PNG — a valid image stand-in for an uploaded logo.
      const tinyPng = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        'base64'
      );

      it('generates a valid PDF when a logo image is supplied to the RSPA', async () => {
        const buf = await generateRSPA({ ...rspaParams, logo: tinyPng });
        expect(buf.slice(0, 5).toString()).toMatch(/^%PDF-/);
      });

      it('generates a valid PDF when a logo image is supplied to the certificate', async () => {
        const buf = await generateStockCertificate({ ...certParams, logo: tinyPng });
        expect(buf.slice(0, 5).toString()).toMatch(/^%PDF-/);
      });

      it('generates a valid PDF when a logo image is supplied to the 83(b) election', async () => {
        const buf = await generate83bElection({ ...election83bParams, logo: tinyPng });
        expect(buf.slice(0, 5).toString()).toMatch(/^%PDF-/);
      });

      it('falls back gracefully (no throw) when no logo is supplied', async () => {
        const buf = await generateRSPA(rspaParams);
        expect(buf.slice(0, 5).toString()).toMatch(/^%PDF-/);
      });

      it('falls back gracefully when the logo path is invalid rather than throwing', async () => {
        const buf = await generateStockCertificate({ ...certParams, logo: '/no/such/logo.png' });
        expect(buf.slice(0, 5).toString()).toMatch(/^%PDF-/);
      });
    });

    describe('number/currency formatting helpers', () => {
      const { formatNumber, formatCurrency } = require('../../../services/documentGeneratorService');

      it('formats numbers with thousands separators', () => {
        expect(formatNumber(1000000)).toBe('1,000,000');
        expect(formatNumber(null)).toBe('0');
      });

      it('formats currency with two decimals', () => {
        expect(formatCurrency(1500.5)).toBe('$1,500.50');
        expect(formatCurrency(null)).toBe('$0.00');
      });
    });
  });
});
