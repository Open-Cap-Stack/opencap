/**
 * VestingSchedule Controller
 * Issue #78: Implement Automated Vesting Schedules
 *
 * API controller for managing vesting schedules including:
 * - CRUD operations
 * - Vesting calculations
 * - Acceleration handling
 * - Timeline and visualization data
 */
const databaseAdapter = require('../services/databaseAdapter');
const {
  resolveTargetCompanyId,
  assertCompanyOwnership,
  stripTenancyFields,
} = require('../middleware/companyScope');
const VestingCalculatorService = require('../services/vestingCalculatorService');
const { v4: uuidv4 } = require('uuid');

/**
 * Issue #908: resolve a vesting schedule and confirm it belongs to the caller's
 * company before anything reads or mutates it.
 *
 * Every by-id handler in this file previously called
 * `databaseAdapter.findById('VestingSchedule', req.params.id)` and used the
 * result with no companyId comparison whatsoever. The routes are gated on
 * `hasRole(['super_admin','admin','founder','manager'])`, but post-#1007 only
 * `super_admin` acts across companies — `admin`, `founder` and `manager` are
 * company-scoped. So the role gate established that the caller is privileged
 * SOMEWHERE and said nothing about which tenant's record they were reaching
 * for. `models/VestingSchedule.js:50` carries `companyId`; it was simply never
 * checked.
 *
 * The consequence was not only disclosure: `applyAcceleration`,
 * `terminateVestingSchedule`, `pauseVestingSchedule` and
 * `resumeVestingSchedule` rewrite vested/unvested share counts, and
 * `deleteVestingSchedule` removed the row outright — all cross-tenant, by id
 * alone. Those are changes to how many shares a person owns.
 *
 * Returns the schedule when access is allowed, or null after this helper has
 * already sent the 403/404. Centralised rather than repeated per handler
 * because that duplication is precisely how #984's drift happened: a fix to one
 * copy of an ownership comparison never reached the other seven.
 *
 * @param {Object} req
 * @param {Object} res
 * @returns {Promise<Object|null>} the schedule, or null if a response was sent
 */
const resolveOwnedSchedule = async (req, res) => {
  const schedule = await databaseAdapter.findById('VestingSchedule', req.params.id);

  // 404 before the ownership check, keeping this controller's existing message
  // shape, so a genuinely missing id is not reported as a permission problem.
  if (!schedule) {
    res.status(404).json({ message: 'Vesting schedule not found' });
    return null;
  }

  // Shared helper rather than a local comparison: it knows the full tenancy
  // alias list, normalises role casing, and denies rows whose tenancy cannot be
  // determined under any known field (#970) instead of treating them as public.
  // VestingSchedule declares `companyId: { default: null }`, so null-tenancy
  // rows really do exist here and that last point is load-bearing.
  if (!assertCompanyOwnership(req, res, schedule)) {
    return null;
  }

  return schedule;
};

/**
 * Create a new vesting schedule
 */
exports.createVestingSchedule = async (req, res) => {
  try {
    // Issue #908: the companyId came straight from `...req.body`, so a caller
    // could plant a vesting schedule inside ANOTHER company by naming it — the
    // write-side mirror of the read leak this issue is about, and worse, since
    // the row then legitimately belongs to the victim's tenant and shows up on
    // their cap table.
    //
    // `resolveTargetCompanyId` pins it server-side: a company-scoped caller
    // always gets their own JWT companyId regardless of what the body says,
    // while a platform role may still name a target company (the multi-company
    // and MCP operator path).
    const targetCompanyId = resolveTargetCompanyId(req);
    if (!targetCompanyId) {
      return res.status(403).json({ message: 'No company scope — access denied' });
    }

    const scheduleData = {
      ...req.body,
      companyId: targetCompanyId,
      scheduleId: req.body.scheduleId || `VS-${uuidv4().slice(0, 8).toUpperCase()}`,
      vestedShares: 0,
      unvestedShares: req.body.totalShares,
      status: 'active'
    };

    // Calculate initial next vesting date
    const nextEvent = VestingCalculatorService.getNextVestingEvent(scheduleData, new Date());
    if (nextEvent) {
      scheduleData.nextVestingDate = nextEvent.eventDate;
    }

    const savedSchedule = await databaseAdapter.create('VestingSchedule', scheduleData);
    res.status(201).json(savedSchedule);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

/**
 * Get all vesting schedules with optional filters
 */
exports.getVestingSchedules = async (req, res) => {
  try {
    const { stakeholderId, equityPlanId, status } = req.query;
    const query = {};

    // Issue #1126: the query param won, so a caller could list another
    // company's vesting schedules by naming it.
    const effectiveCompanyId = resolveTargetCompanyId(req);
    if (effectiveCompanyId) query.companyId = effectiveCompanyId;
    if (stakeholderId) query.stakeholderId = stakeholderId;
    if (equityPlanId) query.equityPlanId = equityPlanId;
    if (status) query.status = status;

    const schedules = await databaseAdapter.find('VestingSchedule', query);
    res.status(200).json(schedules);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Get vesting schedule by ID
 */
exports.getVestingScheduleById = async (req, res) => {
  try {
    const schedule = await resolveOwnedSchedule(req, res);
    if (!schedule) return undefined;
    res.status(200).json(schedule);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Update vesting schedule
 */
exports.updateVestingSchedule = async (req, res) => {
  try {
    // Issue #908: this wrote FIRST and only then looked at the result, so there
    // was no fetched record to compare ownership against — and no point at
    // which a check could have run before the mutation. Resolve and authorize
    // before writing.
    const existing = await resolveOwnedSchedule(req, res);
    if (!existing) return undefined;

    // Issue #908: `req.body` went into the write verbatim, including
    // `companyId`. The ownership check above answers "may this caller touch
    // this record?" and never "may this caller change which company owns it?".
    // Those are different questions, and an ownership check immediately above
    // the write is exactly what makes a handler read as complete so the payload
    // never gets a second look — the recurring gap behind
    // #1021/#1102/#1140/#894/#1145/#1161/#1162/#1168.
    //
    // Retenanting is self-legitimising: after the move every subsequent
    // ownership comparison agrees the new owner owns the row, so there is no
    // later refusal to notice. `stripTenancyFields` removes the full alias list
    // rather than just `companyId`, because `resourceCompanyId` READS any of
    // those spellings — writing any one of them is enough to move the row.
    // Platform roles keep the ability, which is a legitimate operator action.
    const updates = stripTenancyFields(req.body, req.user);

    const schedule = await databaseAdapter.findByIdAndUpdate(
      'VestingSchedule',
      req.params.id,
      updates,
      { new: true }
    );
    if (!schedule) {
      return res.status(404).json({ message: 'Vesting schedule not found' });
    }
    res.status(200).json(schedule);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

/**
 * Delete vesting schedule
 */
exports.deleteVestingSchedule = async (req, res) => {
  try {
    // Issue #908: the sharpest case in this file. The delete ran FIRST and the
    // handler only inspected the result afterwards, so the row was already gone
    // before any ownership check could have existed — a cross-tenant
    // destructive operation reachable by id alone, with no recovery path.
    const existing = await resolveOwnedSchedule(req, res);
    if (!existing) return undefined;

    const schedule = await databaseAdapter.findByIdAndDelete('VestingSchedule', req.params.id);
    if (!schedule) {
      return res.status(404).json({ message: 'Vesting schedule not found' });
    }
    res.status(200).json({ message: 'Vesting schedule deleted' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Calculate current vesting status for a schedule
 */
exports.calculateVesting = async (req, res) => {
  try {
    const schedule = await resolveOwnedSchedule(req, res);
    if (!schedule) return undefined;

    const calculationDate = req.query.date ? new Date(req.query.date) : new Date();
    const vestingResult = VestingCalculatorService.calculateVestedShares(schedule, calculationDate);

    // Get next vesting event
    const nextEvent = VestingCalculatorService.getNextVestingEvent(schedule, calculationDate);

    res.status(200).json({
      scheduleId: schedule.scheduleId,
      calculationDate: calculationDate.toISOString(),
      ...vestingResult,
      nextVestingEvent: nextEvent
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Apply acceleration to a vesting schedule
 */
exports.applyAcceleration = async (req, res) => {
  try {
    const schedule = await resolveOwnedSchedule(req, res);
    if (!schedule) return undefined;

    const accelerationEvent = {
      type: req.body.type,
      date: req.body.date ? new Date(req.body.date) : new Date(),
      changeOfControlDate: req.body.changeOfControlDate ? new Date(req.body.changeOfControlDate) : null,
      terminationDate: req.body.terminationDate ? new Date(req.body.terminationDate) : null,
      terminationType: req.body.terminationType
    };

    const accelerationResult = VestingCalculatorService.calculateAcceleration(
      schedule,
      accelerationEvent.date,
      accelerationEvent
    );

    // Check if acceleration is applicable
    if (accelerationResult.acceleratedShares === 0 || !accelerationResult.accelerationType) {
      return res.status(400).json({ message: 'Acceleration not applicable' });
    }

    // Update the schedule with acceleration
    const updateData = {
      vestedShares: accelerationResult.newVestedShares,
      unvestedShares: schedule.totalShares - accelerationResult.newVestedShares,
      status: accelerationResult.newVestedShares >= schedule.totalShares ? 'accelerated' : 'active',
      accelerationDate: accelerationEvent.date,
      accelerationType: accelerationResult.accelerationType,
      acceleratedShares: accelerationResult.acceleratedShares - accelerationResult.previousVestedShares
    };

    const updatedSchedule = await databaseAdapter.findByIdAndUpdate(
      'VestingSchedule',
      req.params.id,
      updateData,
      { new: true }
    );

    res.status(200).json({
      schedule: updatedSchedule,
      accelerationDetails: accelerationResult
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Get vesting timeline for a schedule
 */
exports.getVestingTimeline = async (req, res) => {
  try {
    const schedule = await resolveOwnedSchedule(req, res);
    if (!schedule) return undefined;

    const timeline = VestingCalculatorService.generateVestingTimeline(schedule);

    res.status(200).json({
      scheduleId: schedule.scheduleId,
      timeline
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Get visualization data for charts
 */
exports.getVisualizationData = async (req, res) => {
  try {
    const schedule = await resolveOwnedSchedule(req, res);
    if (!schedule) return undefined;

    const visualData = VestingCalculatorService.getVisualizationData(schedule);

    res.status(200).json(visualData);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Pause a vesting schedule
 */
exports.pauseVestingSchedule = async (req, res) => {
  try {
    const schedule = await resolveOwnedSchedule(req, res);
    if (!schedule) return undefined;

    if (schedule.status !== 'active') {
      return res.status(400).json({ message: 'Cannot pause a non-active schedule' });
    }

    const updatedSchedule = await databaseAdapter.findByIdAndUpdate(
      'VestingSchedule',
      req.params.id,
      {
        status: 'paused',
        pausedAt: new Date()
      },
      { new: true }
    );

    res.status(200).json(updatedSchedule);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Resume a paused vesting schedule
 */
exports.resumeVestingSchedule = async (req, res) => {
  try {
    const schedule = await resolveOwnedSchedule(req, res);
    if (!schedule) return undefined;

    if (schedule.status !== 'paused') {
      return res.status(400).json({ message: 'Cannot resume a non-paused schedule' });
    }

    // Calculate paused duration
    const pausedDays = schedule.pausedAt
      ? Math.floor((new Date() - new Date(schedule.pausedAt)) / (1000 * 60 * 60 * 24))
      : 0;

    const updatedSchedule = await databaseAdapter.findByIdAndUpdate(
      'VestingSchedule',
      req.params.id,
      {
        status: 'active',
        pausedAt: null,
        pausedDays: (schedule.pausedDays || 0) + pausedDays
      },
      { new: true }
    );

    res.status(200).json(updatedSchedule);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Terminate a vesting schedule
 */
exports.terminateVestingSchedule = async (req, res) => {
  try {
    const schedule = await resolveOwnedSchedule(req, res);
    if (!schedule) return undefined;

    if (schedule.status === 'terminated' || schedule.status === 'completed') {
      return res.status(400).json({ message: 'Schedule is already terminated or completed' });
    }

    // Calculate final vesting as of termination date
    const terminationDate = req.body.terminationDate ? new Date(req.body.terminationDate) : new Date();
    const finalVesting = VestingCalculatorService.calculateVestedShares(schedule, terminationDate);

    const updatedSchedule = await databaseAdapter.findByIdAndUpdate(
      'VestingSchedule',
      req.params.id,
      {
        status: 'terminated',
        terminationDate,
        terminationType: req.body.terminationType || 'voluntary',
        vestedShares: finalVesting.vestedShares,
        unvestedShares: schedule.totalShares - finalVesting.vestedShares,
        nextVestingDate: null
      },
      { new: true }
    );

    res.status(200).json({
      schedule: updatedSchedule,
      finalVesting
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Get vesting schedules due for vesting today
 */
exports.getSchedulesDueForVesting = async (req, res) => {
  try {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);

    // Issue #908: this queried only on status and date, with no companyId at
    // all, so GET /vesting-schedules/due-today returned EVERY company's
    // schedules vesting today — stakeholder ids, total/vested/unvested share
    // counts, across all tenants — to any caller holding one of the route's
    // roles at any single company. The same "null matches everything" list
    // leak already fixed at #845/#846/#848/#849 elsewhere, and the sibling
    // `getVestingSchedules` ten lines up was already scoped correctly, which
    // made the gap easy to miss.
    const effectiveCompanyId = resolveTargetCompanyId(req);
    if (!effectiveCompanyId) {
      // Denied rather than unconstrained. A scopeless token is precisely the
      // case where an unfiltered query would return everything.
      return res.status(403).json({ message: 'No company scope — access denied' });
    }

    const schedules = await databaseAdapter.find('VestingSchedule', {
      companyId: effectiveCompanyId,
      status: 'active',
      nextVestingDate: { $gte: today, $lt: tomorrow }
    });

    res.status(200).json(schedules);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Get upcoming vesting events for a schedule
 */
exports.getUpcomingVestingEvents = async (req, res) => {
  try {
    const schedule = await resolveOwnedSchedule(req, res);
    if (!schedule) return undefined;

    const count = req.query.count ? parseInt(req.query.count, 10) : 10;
    const fromDate = req.query.from ? new Date(req.query.from) : new Date();

    const upcomingEvents = VestingCalculatorService.getUpcomingVestingEvents(
      schedule,
      fromDate,
      count
    );

    res.status(200).json({
      scheduleId: schedule.scheduleId,
      fromDate: fromDate.toISOString(),
      count,
      upcomingEvents
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};
