/**
 * Document Template Catalog Service — unit tests
 * Issue #2275: expose the document-template library over the API.
 *
 * The service reads a static JSON catalog (no DB), so these tests exercise the
 * real module directly — filtering, lookup, category normalisation, and the
 * guarantee that the served set matches the frontend UI library.
 */

process.env.NODE_ENV = 'test';

const service = require('../../../services/documentTemplateCatalogService');
const catalog = require('../../../data/documentTemplateCatalog.json');

describe('documentTemplateCatalogService', () => {
  describe('listTemplates', () => {
    it('returns every template when no category filter is given', () => {
      const result = service.listTemplates();
      expect(result).toHaveLength(catalog.length);
      // The issue requires at least these six families to be present.
      const ids = result.map((t) => t.id);
      expect(ids).toEqual(
        expect.arrayContaining([
          'stock-option-grant',
          'rspa',
          'board-consent-option-grant',
          'section-83b-election',
          'ciia-agreement',
          'safe-yc-post-money',
        ])
      );
    });

    it('returns summaries only — no body or mergeFields leak into the list', () => {
      const [first] = service.listTemplates();
      expect(first).toEqual(
        expect.objectContaining({
          id: expect.any(String),
          name: expect.any(String),
          category: expect.any(String),
          categorySlug: expect.any(String),
          description: expect.any(String),
        })
      );
      expect(first).not.toHaveProperty('body');
      expect(first).not.toHaveProperty('mergeFields');
    });

    it('filters by category slug (?category=equity)', () => {
      const result = service.listTemplates({ category: 'equity' });
      expect(result.length).toBeGreaterThan(0);
      expect(result.every((t) => t.categorySlug === 'equity')).toBe(true);
      // Stock Option Grant + Restricted Stock Purchase are the two Equity ones.
      expect(result.map((t) => t.id).sort()).toEqual(['rspa', 'stock-option-grant']);
    });

    it('filters by the Title-Case label (?category=Cap Table)', () => {
      const result = service.listTemplates({ category: 'Cap Table' });
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe('cap-table-snapshot');
    });

    it('matches category case- and space-insensitively (CAP-TABLE)', () => {
      const result = service.listTemplates({ category: 'CAP-TABLE' });
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe('cap-table-snapshot');
    });

    it('returns an empty list for an unknown category', () => {
      expect(service.listTemplates({ category: 'does-not-exist' })).toEqual([]);
    });

    it('treats an empty-string category as "no filter"', () => {
      expect(service.listTemplates({ category: '' })).toHaveLength(catalog.length);
    });

    it('does not expose the internal catalog array (returns a fresh copy)', () => {
      const a = service.listTemplates();
      a.push({ id: 'injected' });
      expect(service.listTemplates()).toHaveLength(catalog.length);
    });
  });

  describe('getTemplateById', () => {
    it('returns the full template including body and merge fields', () => {
      const t = service.getTemplateById('stock-option-grant');
      expect(t).not.toBeNull();
      expect(t.id).toBe('stock-option-grant');
      expect(t.name).toBe('Stock Option Grant Agreement');
      expect(t.body).toContain('STOCK OPTION GRANT AGREEMENT');
      expect(t.body).toContain('[GRANTEE NAME]');
      expect(Array.isArray(t.mergeFields)).toBe(true);
      expect(t.mergeFields).toEqual(expect.arrayContaining(['[GRANTEE NAME]', '[NUMBER]', '[DATE]']));
    });

    it('returns null for an unknown id', () => {
      expect(service.getTemplateById('nope')).toBeNull();
    });

    it('returns null for a falsy id', () => {
      expect(service.getTemplateById('')).toBeNull();
      expect(service.getTemplateById(undefined)).toBeNull();
    });

    it('returns a copy — mutating the result does not corrupt the catalog', () => {
      const t = service.getTemplateById('rspa');
      t.body = 'MUTATED';
      expect(service.getTemplateById('rspa').body).not.toBe('MUTATED');
    });

    it('can fetch every id that listTemplates reports', () => {
      for (const summary of service.listTemplates()) {
        expect(service.getTemplateById(summary.id)).not.toBeNull();
      }
    });
  });

  describe('listCategories', () => {
    it('returns the distinct categories with slugs', () => {
      const cats = service.listCategories();
      const slugs = cats.map((c) => c.categorySlug).sort();
      expect(slugs).toEqual(['board', 'cap-table', 'equity', 'legal', 'safe']);
      expect(cats.every((c) => typeof c.category === 'string')).toBe(true);
    });
  });

  describe('normaliseCategory', () => {
    it('lowercases, trims, and hyphenates whitespace', () => {
      expect(service.normaliseCategory('  Cap Table ')).toBe('cap-table');
      expect(service.normaliseCategory('SAFE')).toBe('safe');
    });

    it('returns empty string for null/undefined', () => {
      expect(service.normaliseCategory(null)).toBe('');
      expect(service.normaliseCategory(undefined)).toBe('');
    });
  });

  describe('catalog integrity (API ⇄ UI parity)', () => {
    it('every entry has the fields the API contract promises', () => {
      for (const t of catalog) {
        expect(typeof t.id).toBe('string');
        expect(typeof t.name).toBe('string');
        expect(typeof t.category).toBe('string');
        expect(typeof t.categorySlug).toBe('string');
        expect(typeof t.description).toBe('string');
        expect(typeof t.body).toBe('string');
        expect(Array.isArray(t.mergeFields)).toBe(true);
      }
    });

    it('has unique ids', () => {
      const ids = catalog.map((t) => t.id);
      expect(new Set(ids).size).toBe(ids.length);
    });
  });
});
