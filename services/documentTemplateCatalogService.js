/**
 * Document Template Catalog Service
 * Issue #2275: expose the document-template library over the API.
 *
 * The grant-letter / legal document template library (Stock Option Grant
 * Agreement, Restricted Stock Purchase Agreement, Board Consent, Section 83(b)
 * Election, CIIAA, SAFE variants, …) previously lived ONLY as static data in
 * the opencap-frontend "Documents → Templates" tab. This service serves that
 * SAME catalog from the backend so programmatic integrators (e.g. Gcore) can
 * list and fetch the templates — including the drafted body text and the
 * bracketed merge fields ([GRANTEE NAME], [NUMBER], [DATE], …).
 *
 * This is a GLOBAL, read-only, shared catalog — it is not tenant-scoped and is
 * identical for every company (the templates are boilerplate legal forms, not
 * company data). Compare with documentTemplateService.js (Issue #193), which
 * is the per-company, CRUD-able, ZeroDB-backed user template store — a
 * DIFFERENT thing. Do not conflate the two.
 *
 * The source of truth is data/documentTemplateCatalog.json, extracted
 * verbatim from the frontend TEMPLATES array so the API and UI cannot diverge.
 * A follow-up frontend issue can switch the UI to consume this endpoint.
 */

const catalog = require('../data/documentTemplateCatalog.json');

/**
 * Normalise a category value for matching. Accepts the UI's Title-Case label
 * ("Cap Table"), the slug the UI filter tabs use ("cap-table"), or any casing
 * in between, and collapses them to the slug form so `?category=` is
 * forgiving. e.g. "Cap Table" / "cap table" / "cap-table" / "CAP-TABLE" all
 * normalise to "cap-table".
 *
 * @param {string} value
 * @returns {string} the normalised slug, or '' for a falsy input
 */
const normaliseCategory = (value) => {
  if (value === undefined || value === null) return '';
  return String(value).trim().toLowerCase().replace(/\s+/g, '-');
};

/**
 * The shallow (list) shape of a template — metadata only, no body/mergeFields.
 * Listing deliberately omits the (large) body text; callers fetch one template
 * by id to get its content.
 *
 * @param {Object} t - a full catalog entry
 * @returns {{id:string,name:string,category:string,categorySlug:string,description:string}}
 */
const toSummary = (t) => ({
  id: t.id,
  name: t.name,
  category: t.category,
  categorySlug: t.categorySlug,
  description: t.description,
});

/**
 * List the document-template catalog (metadata only), optionally filtered by
 * category. The filter matches the Title-Case label or the slug, case- and
 * space-insensitively.
 *
 * @param {Object} [options]
 * @param {string} [options.category] - category label or slug to filter by
 * @returns {Array<Object>} matching template summaries
 */
const listTemplates = ({ category } = {}) => {
  const wanted = normaliseCategory(category);
  const items = wanted
    ? catalog.filter((t) => t.categorySlug === wanted)
    : catalog.slice();
  return items.map(toSummary);
};

/**
 * Fetch a single template by id, including its body and merge fields.
 *
 * @param {string} id - the template id (e.g. 'stock-option-grant')
 * @returns {Object|null} the full template, or null if no such id exists
 */
const getTemplateById = (id) => {
  if (!id) return null;
  const found = catalog.find((t) => t.id === id);
  return found ? { ...found } : null;
};

/**
 * The distinct category slugs present in the catalog, in first-seen order.
 * Useful for the UI's filter tabs.
 *
 * @returns {Array<{category:string,categorySlug:string}>}
 */
const listCategories = () => {
  const seen = new Set();
  const out = [];
  for (const t of catalog) {
    if (!seen.has(t.categorySlug)) {
      seen.add(t.categorySlug);
      out.push({ category: t.category, categorySlug: t.categorySlug });
    }
  }
  return out;
};

module.exports = {
  listTemplates,
  getTemplateById,
  listCategories,
  normaliseCategory,
};
