/**
 * Task Controller
 *
 * Issue #121: Create Task Management API
 *
 * Handles CRUD operations for tasks using Task model
 * which is backed by ZeroDB.
 */

const Task = require('../models/Task');
const { refuseNonScalarQueryParams } = require('../utils/queryScalars');

const {
  resolveTargetCompanyId,
  isCompanyScopeSatisfied,
  isPlatformRole
} = require('../middleware/companyScope');

/**
 * Issue #1021: resolve a task by id and confirm the caller's company owns it.
 *
 * The four by-ID handlers in this file (getTaskById, updateTask, deleteTask,
 * addComment) had NO company check, while the list and analytics handlers in
 * the same file were correctly hardened by #856/#950/#916. That asymmetry is
 * the most common shape in this audit: a file everyone reasonably assumes is
 * fixed, with the by-ID paths untouched.
 *
 * Reachable by `manager` and `service_provider` — the lowest-privilege roles on
 * `taskRoutes`' hasRole list — with no further gate downstream.
 *
 * Reproduced against the real verifyCompanyAccess rather than reasoning about
 * it, since reading that middleware is how I mis-assessed four issues earlier
 * today. As a manager at COMP-ATTACKER, all four reached the handler:
 *
 *   GET    /api/v1/tasks/TASK-VICTIM            -> 200
 *   PUT    /api/v1/tasks/TASK-VICTIM            -> 200
 *   DELETE /api/v1/tasks/TASK-VICTIM            -> 200
 *   POST   /api/v1/tasks/TASK-VICTIM/comments   -> 200
 *
 * The global gate reads body.companyId, so volunteering the VICTIM's company is
 * a 403 — but that is the one request an attacker has no reason to send, and
 * the natural request carries no companyId at all.
 *
 * Answers 404 rather than 403 for a foreign task so ids cannot be enumerated,
 * matching the "not found" the handlers already return for a missing task.
 */
const resolveOwnedTask = async (req, res) => {
  const task = await Task.findById(req.params.id);

  if (!task) {
    res.status(404).json({ message: 'Task not found' });
    return null;
  }

  // isCompanyScopeSatisfied is the single shared decision (#984), and it reads
  // the #970 tenancy aliases and denies when tenancy is indeterminable. Asking
  // it rather than comparing inline means the #1007 admin narrowing already
  // applies here with no local role list to go stale.
  if (!isCompanyScopeSatisfied(task, req.user)) {
    res.status(404).json({ message: 'Task not found' });
    return null;
  }

  return task;
};
/**
 * Create a new task
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.createTask = async (req, res) => {
  try {
    // Issue #1021 (not in the report; found by auditing the whole file rather
    // than the four named handlers). This read
    //   req.user?.companyId || req.body.companyId
    // which pins the company for a normal caller but FALLS BACK to the
    // client-supplied value for a caller with no company of their own — so a
    // scopeless token could create a task inside any company it named. The
    // global gate does not catch it: body.companyId matching nothing in the
    // JWT takes its "user has no companyId" branch, which only blocks
    // mutations when the request also carries no company.
    //
    // resolveTargetCompanyId honours a client-supplied target for platform
    // callers only, and returns the JWT company otherwise.
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) {
      return res.status(403).json({ error: 'Access denied: no company scope' });
    }
    req.body.companyId = companyId;

    const task = await Task.create(req.body);
    res.status(201).json(task);
  } catch (error) {
    if (error.message.includes('Validation failed')) {
      res.status(400).json({ error: error.message });
    } else {
      res.status(500).json({ error: error.message });
    }
  }
};

/**
 * Get all tasks with optional filtering and pagination
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.getTasks = async (req, res) => {
  try {
    // Build filter object from query parameters
    const filter = {};
    // Issue #1442: Express parses `?status[$ne]=x` into an OBJECT, and these
    // filters forward req.query straight into the query. Refuse non-scalars
    // rather than stripping the operator — stripping leaves an empty object
    // behind, which constrains nothing and WIDENS the result set (#1033).
    if (refuseNonScalarQueryParams(req, res, ['status', 'priority', 'assigneeId'])) return;

    if (req.query.status) {
      filter.status = req.query.status;
    }

    if (req.query.priority) {
      filter.priority = req.query.priority;
    }

    if (req.query.assigneeId) {
      filter.assigneeId = req.query.assigneeId;
    }

    // A falsy companyId must mean "return nothing" — applying it only when the
    // caller supplied it left an unconstrained filter that returned every
    // company's tasks (#856).
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) {
      return res.status(200).json({ tasks: [] });
    }
    filter.companyId = companyId;

    const tasks = await Task.find(filter);

    // Return 200 with empty array for consistent REST API behavior
    res.status(200).json({ tasks: tasks || [] });
  } catch (error) {
    console.error('Error fetching tasks:', error);
    res.status(500).json({ error: 'Error fetching tasks' });
  }
};

/**
 * Get task by ID
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.getTaskById = async (req, res) => {
  try {
    const task = await resolveOwnedTask(req, res);
    if (!task) return undefined;

    res.status(200).json(task);
  } catch (error) {
    res.status(500).json({ error: 'Error fetching task' });
  }
};

/**
 * Update task by ID
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.updateTask = async (req, res) => {
  try {
    // Resolve and authorize BEFORE mutating. The old code wrote first and then
    // checked the return value for existence, which could not express ownership
    // at all — by the time it had a task to inspect, the write had happened.
    const existing = await resolveOwnedTask(req, res);
    if (!existing) return undefined;

    // Issue #1021: `req.body` went straight through, so `companyId` was
    // writable. That made this a tenancy-REASSIGNMENT primitive, not just an
    // unguarded edit: a manager could move another company's task into their
    // own. Confirmed against the real gate — it blocks `companyId: VICTIM`
    // (which an attacker has no reason to send) but ALLOWS
    // `companyId: ATTACKER`, since that matches the caller, so the theft
    // direction was the one left open.
    //
    // Stripped rather than validated: there is no legitimate reason for this
    // endpoint to move a task between companies, and a field that cannot be
    // set cannot be set wrongly.
    const { companyId, _id, row_id: rowId, ...updates } = req.body || {};

    const task = await Task.findByIdAndUpdate(
      req.params.id,
      updates,
      { new: true }
    );
    if (!task) {
      return res.status(404).json({ message: 'Task not found' });
    }
    res.status(200).json(task);
  } catch (error) {
    if (error.message.includes('Invalid') || error.message.includes('cannot exceed')) {
      res.status(400).json({ error: error.message });
    } else {
      res.status(500).json({ error: error.message });
    }
  }
};

/**
 * Delete task by ID
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.deleteTask = async (req, res) => {
  try {
    // Authorize before destroying. Checking the delete's return value, as the
    // old code did, is too late to deny.
    const existing = await resolveOwnedTask(req, res);
    if (!existing) return undefined;

    const task = await Task.findByIdAndDelete(req.params.id);
    if (!task) {
      return res.status(404).json({ message: 'Task not found' });
    }
    res.status(200).json({ message: 'Task deleted successfully' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Add a comment to a task
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.addComment = async (req, res) => {
  try {
    const { text, authorId } = req.body;

    // Validate required fields
    if (!text) {
      return res.status(400).json({ error: 'Comment text is required' });
    }

    if (!authorId) {
      return res.status(400).json({ error: 'Author ID is required' });
    }

    // Validation above runs FIRST so a malformed comment still answers 400
    // rather than having the scope check turn it into a 404. Ordering a scope
    // refusal before validation broke legitimate SPV creation earlier in this
    // sweep, and it also misreports genuine 400s to the client.
    const existing = await resolveOwnedTask(req, res);
    if (!existing) return undefined;

    const task = await Task.addComment(req.params.id, { text, authorId });
    res.status(201).json(task);
  } catch (error) {
    if (error.message.includes('not found')) {
      res.status(404).json({ message: 'Task not found' });
    } else if (error.message.includes('Validation failed')) {
      res.status(400).json({ error: error.message });
    } else {
      res.status(500).json({ error: error.message });
    }
  }
};

/**
 * Get task analytics and metrics
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.getAnalytics = async (req, res) => {
  try {
    // Build filter from query parameters
    const filter = {};

    // Issue #916/#950: this applied companyId ONLY when the caller supplied it,
    // with no user fallback at all — so omitting the param produced an
    // unconstrained read of every tenant's tasks, and supplying another
    // company's id read theirs. Worse than the `||` form swept in #950, and
    // invisible to that pass because of the if/else spelling. Found by widening
    // the override guard's pattern in this commit.
    // Issue #1021: this carried a LOCAL `['admin','superadmin','super_admin']`
    // literal — a stale copy of the platform tier, left behind when the
    // decision was centralised. #1007 (d29647d) then narrowed `admin` to its
    // own company centrally, and this copy did not change, so a plain admin
    // kept an unfiltered cross-tenant read of every company's tasks. That is
    // the #984 drift pattern exactly, and it is why the structural test in
    // tests/security/byIdOwnershipTaskAuditBulk.test.js matches the role
    // literal by VALUE rather than by variable name.
    //
    // Now asks the shared predicate, so the next change to the platform tier
    // reaches this handler with no edit here.
    const companyId = resolveTargetCompanyId(req);
    const isPlatformCaller = isPlatformRole(req.user?.role);
    if (!companyId && !isPlatformCaller) {
      return res.status(403).json({ error: 'Access denied: no company scope' });
    }
    if (companyId) {
      filter.companyId = companyId;
    }

    if (req.query.assigneeId) {
      filter.assigneeId = req.query.assigneeId;
    }

    // Fetch all tasks matching the filter
    const tasks = await Task.find(filter);

    // Calculate analytics
    const analytics = {
      total: tasks.length,
      byStatus: {
        pending: 0,
        in_progress: 0,
        completed: 0,
        cancelled: 0
      },
      byPriority: {
        low: 0,
        medium: 0,
        high: 0,
        urgent: 0
      },
      overdue: 0
    };

    const now = new Date();

    tasks.forEach(task => {
      // Count by status
      if (analytics.byStatus.hasOwnProperty(task.status)) {
        analytics.byStatus[task.status]++;
      }

      // Count by priority
      if (analytics.byPriority.hasOwnProperty(task.priority)) {
        analytics.byPriority[task.priority]++;
      }

      // Count overdue tasks (or use the computed isOverdue field)
      if (task.isOverdue || (task.dueDate && new Date(task.dueDate) < now &&
          task.status !== 'completed' && task.status !== 'cancelled')) {
        analytics.overdue++;
      }
    });

    res.status(200).json(analytics);
  } catch (error) {
    console.error('Error fetching analytics:', error);
    res.status(500).json({ error: 'Error fetching analytics' });
  }
};
