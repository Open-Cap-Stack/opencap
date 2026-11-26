/**
 * Regression tests for issue #1117
 *
 * services/documentClassificationService.js is a process-wide singleton
 * (`module.exports = new DocumentClassificationService()`) over three
 * module-level mutable containers —
 *
 *   let classificationStats = { ... };   // aggregate counters + per-item history
 *   let trainingData = [];
 *   let trainingHistory = [];
 *
 * — shared by every request, user and company in the process, none carrying a
 * companyId. A different shape from the usual by-ID ownership gap: there is no
 * row to scope, because the "row" IS the unscoped shared state.
 *
 * Two distinct failures, tested separately below:
 *
 *  1. DISCLOSURE. getClassificationStats and getTrainingHistory returned every
 *     tenant's aggregates and per-item history to any caller in one of the five
 *     route-admitted roles. The history entries are per-document records, so
 *     this is not merely a blurred total.
 *
 *  2. POISONING. submitFeedback and trainClassifier pushed caller-supplied
 *     {text, type} pairs into the shared trainingData that feeds the
 *     classifier, so one tenant could steer every other tenant's future
 *     document classifications. Integrity, not just confidentiality — and the
 *     more serious half, since a poisoned classifier keeps misclassifying long
 *     after the request is gone.
 *
 * The isolation boundary asserted here is the COMPANY, matching every other
 * tenancy decision in this codebase.
 *
 * Note the service is a singleton with persistent state, so each test resets
 * explicitly rather than relying on module re-registration.
 */

process.env.SKIP_DB_SETUP = 'true';

const service = require('../../services/documentClassificationService');

const CO_A = 'company-alpha';
const CO_B = 'company-beta';

// Text that classifies deterministically under the rule-based patterns, so the
// counters below move for a known reason.
const DOC_A = 'This stock option agreement grants the optionee shares under the equity incentive plan with a vesting schedule.';
const DOC_B = 'Board of directors resolution: the shareholders voted unanimously at the meeting per the corporate bylaws.';

describe('documentClassificationService isolates stats by company (#1117)', () => {
  beforeEach(() => {
    service.resetStats({ companyId: CO_A });
    service.resetStats({ companyId: CO_B });
  });

  it("does not report company A's classifications in company B's stats", async () => {
    await service.classifyDocument(DOC_A, { companyId: CO_A });
    await service.classifyDocument(DOC_A, { companyId: CO_A });

    const statsB = await service.getClassificationStats({ companyId: CO_B });

    expect(statsB.totalClassifications).toBe(0);
  });

  it('counts a company own classifications in its own stats', async () => {
    await service.classifyDocument(DOC_A, { companyId: CO_A });
    await service.classifyDocument(DOC_B, { companyId: CO_A });

    const statsA = await service.getClassificationStats({ companyId: CO_A });

    expect(statsA.totalClassifications).toBe(2);
  });

  it("does not leak company A's per-document history to company B", async () => {
    // The history entries are per-item records, so this is a document-level
    // disclosure rather than a blurred aggregate.
    await service.classifyDocument(DOC_A, { companyId: CO_A, groundTruth: 'equity_document' });

    const statsB = await service.getClassificationStats({ companyId: CO_B });
    const serialized = JSON.stringify(statsB);

    expect(statsB.totalClassifications).toBe(0);
    expect(serialized).not.toContain('equity_document');
  });

  it('keeps resetStats scoped to the caller company', async () => {
    // A tenant clearing its own stats must not clear everyone else's — the
    // denial-of-integrity version of the same shared-state bug.
    await service.classifyDocument(DOC_A, { companyId: CO_A });
    await service.classifyDocument(DOC_A, { companyId: CO_B });

    service.resetStats({ companyId: CO_B });

    expect((await service.getClassificationStats({ companyId: CO_A })).totalClassifications).toBe(1);
    expect((await service.getClassificationStats({ companyId: CO_B })).totalClassifications).toBe(0);
  });
});

describe('documentClassificationService isolates training data by company (#1117)', () => {
  beforeEach(() => {
    service.resetTraining({ companyId: CO_A });
    service.resetTraining({ companyId: CO_B });
    // submitFeedback also bumps a stats counter, so the stats partitions need
    // clearing too or feedbackCount accumulates across cases in this block.
    service.resetStats({ companyId: CO_A });
    service.resetStats({ companyId: CO_B });
  });

  it("does not expose company A's training history to company B", async () => {
    await service.trainClassifier(
      [{ text: 'alpha confidential sample', type: 'equity_document' }],
      { companyId: CO_A }
    );

    const historyB = await service.getTrainingHistory({ companyId: CO_B });

    expect(historyB).toHaveLength(0);
  });

  it('returns a company own training history', async () => {
    await service.trainClassifier(
      [{ text: 'alpha sample', type: 'equity_document' }],
      { companyId: CO_A }
    );

    const historyA = await service.getTrainingHistory({ companyId: CO_A });

    expect(historyA).toHaveLength(1);
    expect(historyA[0].samplesProcessed).toBe(1);
  });

  it("company A's training does not change company B's training-data size", async () => {
    // The poisoning channel: trainingData feeds the classifier, so a sample
    // landing in another tenant's bucket steers THEIR classifications.
    await service.trainClassifier(
      [
        { text: 'poison one', type: 'equity_document' },
        { text: 'poison two', type: 'equity_document' },
      ],
      { companyId: CO_A }
    );

    const resultB = await service.trainClassifier(
      [{ text: 'beta legitimate sample', type: 'board_document' }],
      { companyId: CO_B }
    );

    // B trained on exactly its own one sample, not three.
    expect(resultB.metrics.totalTrainingData).toBe(1);
  });

  it('keeps incremental training within the caller company', async () => {
    await service.trainClassifier([{ text: 'a1', type: 'equity_document' }], { companyId: CO_A });
    await service.trainClassifier([{ text: 'b1', type: 'board_document' }], { companyId: CO_B });

    const resultA = await service.trainClassifier(
      [{ text: 'a2', type: 'equity_document' }],
      { companyId: CO_A, incremental: true }
    );

    // A's incremental run sees A's one prior sample plus the new one — not B's.
    expect(resultA.metrics.totalTrainingData).toBe(2);
  });

  it('does not let feedback from company A reach company B training data', async () => {
    await service.submitFeedback(
      'cls_1',
      { text: 'poisoned feedback text', actualType: 'equity_document' },
      { companyId: CO_A }
    );

    const resultB = await service.trainClassifier(
      [{ text: 'beta sample', type: 'board_document' }],
      { companyId: CO_B, incremental: true }
    );

    expect(resultB.metrics.totalTrainingData).toBe(1);
  });

  it("does not count company A's feedback in company B's feedback total", async () => {
    await service.submitFeedback('cls_1', { text: 't', actualType: 'equity_document' }, { companyId: CO_A });
    await service.submitFeedback('cls_2', { text: 't', actualType: 'equity_document' }, { companyId: CO_A });

    const statsB = await service.getClassificationStats({ companyId: CO_B });

    expect(statsB.feedbackCount).toBe(0);
  });

  it('records a company own feedback against itself', async () => {
    await service.submitFeedback('cls_1', { text: 't', actualType: 'equity_document' }, { companyId: CO_A });

    const statsA = await service.getClassificationStats({ companyId: CO_A });

    expect(statsA.feedbackCount).toBe(1);
  });
});

describe('an untenanted caller does not share a bucket with a real tenant (#1117)', () => {
  // A scopeless caller must not land in, or be able to read, a real company's
  // bucket — the #996 'default'-tenant pooling bug, which would reintroduce the
  // leak through the back door for exactly the scopeless tokens #1033 says this
  // platform issues.
  beforeEach(() => {
    service.resetStats({ companyId: CO_A });
    service.resetStats({});
    service.resetTraining({ companyId: CO_A });
    service.resetTraining({});
  });

  it('cannot read a real tenant stats with no companyId', async () => {
    await service.classifyDocument(DOC_A, { companyId: CO_A });

    const statsNone = await service.getClassificationStats({});

    expect(statsNone.totalClassifications).toBe(0);
  });

  it('cannot poison a real tenant training data with no companyId', async () => {
    await service.trainClassifier([{ text: 'anon poison', type: 'equity_document' }], {});

    const resultA = await service.trainClassifier(
      [{ text: 'alpha sample', type: 'board_document' }],
      { companyId: CO_A, incremental: true }
    );

    expect(resultA.metrics.totalTrainingData).toBe(1);
  });

  it('cannot read a real tenant training history with no companyId', async () => {
    await service.trainClassifier([{ text: 'alpha', type: 'equity_document' }], { companyId: CO_A });

    expect(await service.getTrainingHistory({})).toHaveLength(0);
  });
});

describe('classification itself is unchanged by the partitioning (#1117)', () => {
  // The fix must isolate state without altering what the classifier decides —
  // otherwise it is a behaviour change dressed as a security fix.
  it('still classifies a document the same way for any tenant', async () => {
    const a = await service.classifyDocument(DOC_A, { companyId: CO_A });
    const b = await service.classifyDocument(DOC_A, { companyId: CO_B });

    expect(a.type).toBe(b.type);
    expect(a.confidence).toBe(b.confidence);
    expect(a.type).not.toBe('unknown');
  });
});

/**
 * Issue #1117, controller half.
 *
 * Partitioning the service is only enforcement if the companyId that reaches it
 * is server-resolved. Three of these handlers read their `options` straight out
 * of `req.body`, so a client-supplied `options.companyId` would reopen the very
 * hole the partition closes — the client-supplied-companyId shape of #1203.
 *
 * These cases go through the controller rather than the service, so they fail if
 * the wiring is missing OR if the body is allowed to win.
 */
describe('documentClassificationController pins the company server-side (#1117)', () => {
  const controller = require('../../controllers/documentClassificationController');

  const mkRes = () => {
    const res = { statusCode: null, body: null };
    res.status = jest.fn((c) => { res.statusCode = c; return res; });
    res.json = jest.fn((b) => { res.body = b; return res; });
    return res;
  };

  const callerIn = (companyId) => ({ userId: 'u1', role: 'founder', companyId });

  beforeEach(() => {
    service.resetStats({ companyId: CO_A });
    service.resetStats({ companyId: CO_B });
    service.resetTraining({ companyId: CO_A });
    service.resetTraining({ companyId: CO_B });
  });

  it('ignores options.companyId in the body when reading stats', async () => {
    // A is busy; B asks for A's numbers by naming A in the body.
    await service.classifyDocument(DOC_A, { companyId: CO_A });

    const res = mkRes();
    await controller.getClassificationStats(
      { query: {}, body: {}, user: callerIn(CO_B) },
      res
    );

    expect(res.statusCode).toBe(200);
    expect(res.body.totalClassifications).toBe(0);
  });

  it('ignores options.companyId in the body when classifying', async () => {
    const res = mkRes();
    await controller.classifyDocument(
      { query: {}, body: { text: DOC_A, options: { companyId: CO_A } }, user: callerIn(CO_B) },
      res
    );

    expect(res.statusCode).toBe(200);
    // The classification must be counted against B, who made the call — not A,
    // whom the body named.
    expect((await service.getClassificationStats({ companyId: CO_A })).totalClassifications).toBe(0);
    expect((await service.getClassificationStats({ companyId: CO_B })).totalClassifications).toBe(1);
  });

  it('ignores options.companyId in the body when training (the poisoning route)', async () => {
    const res = mkRes();
    await controller.trainClassifier(
      {
        query: {},
        body: {
          trainingData: [{ text: 'poison', type: 'equity_document' }],
          options: { companyId: CO_A },
        },
        user: callerIn(CO_B),
      },
      res
    );

    expect(res.statusCode).toBe(200);

    // A's training data must be untouched: a subsequent incremental train by A
    // sees only A's own single sample.
    const resultA = await service.trainClassifier(
      [{ text: 'alpha legitimate', type: 'board_document' }],
      { companyId: CO_A, incremental: true }
    );
    expect(resultA.metrics.totalTrainingData).toBe(1);
  });

  it('scopes training history to the calling company', async () => {
    await service.trainClassifier([{ text: 'alpha', type: 'equity_document' }], { companyId: CO_A });

    const res = mkRes();
    await controller.getTrainingHistory({ query: {}, body: {}, user: callerIn(CO_B) }, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.history).toHaveLength(0);
  });

  it('scopes feedback to the calling company', async () => {
    const res = mkRes();
    await controller.submitFeedback(
      {
        query: {},
        body: {
          classificationId: 'cls_1',
          feedback: { text: 'poison', actualType: 'equity_document' },
          options: { companyId: CO_A },
        },
        user: callerIn(CO_B),
      },
      res
    );

    expect(res.statusCode).toBe(200);
    expect((await service.getClassificationStats({ companyId: CO_A })).feedbackCount).toBe(0);
    expect((await service.getClassificationStats({ companyId: CO_B })).feedbackCount).toBe(1);
  });

  it('does not place a scopeless caller into a real tenant bucket', async () => {
    await service.classifyDocument(DOC_A, { companyId: CO_A });

    const res = mkRes();
    await controller.getClassificationStats(
      { query: {}, body: {}, user: { userId: 'u1', role: 'founder' } },
      res
    );

    expect(res.body.totalClassifications).toBe(0);
  });
});
