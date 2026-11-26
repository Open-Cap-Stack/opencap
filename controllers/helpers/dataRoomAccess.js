'use strict';

/**
 * Shared data-room ownership resolution.
 *
 * Issue #1048: dataRoomExtractController and dataRoomAnalyzeController both
 * loaded a data room by id and checked only that it EXISTED, never that the
 * caller's company owned it. Both needed the same fix, so the resolution lives
 * here rather than being written twice — writing it twice is precisely the
 * drift #984 documents, where eight files each carried their own copy of a
 * tenancy comparison and none inherited #970's correction.
 *
 * Tenancy for data rooms is `ownerCompany`, NOT `companyId`. That is one of the
 * aliases #970 had to add to resourceCompanyId after production showed 19 real
 * spacetime-industries data rooms were readable by every authenticated caller
 * — the old rule assumed a missing `companyId` meant "belongs to no tenant".
 * So this delegates to isCompanyScopeSatisfied rather than comparing a field
 * name directly: assuming the field name is the mistake #970 exists to prevent.
 */

const DataRoom = require('../../models/DataRoom');
const { isCompanyScopeSatisfied } = require('../../middleware/companyScope');

/**
 * Resolve a data room by id and authorize it against the caller's company.
 *
 * Answers 404 rather than 403 on a foreign room, so data room ids cannot be
 * enumerated — the existence of a company's data room is itself a signal, and
 * these ids appear in URLs that get shared.
 *
 * @param {Object} req - Express request (uses req.user)
 * @param {Object} res - Express response; a refusal is sent through it
 * @param {string} id - dataRoomId from the route
 * @returns {Promise<Object|null>} the data room, or null once a response was sent
 */
const resolveOwnedDataRoom = async (req, res, id) => {
  const dataRoom = await DataRoom.findByDataRoomId(id);

  if (!dataRoom) {
    res.status(404).json({ message: 'Data room not found' });
    return null;
  }

  if (!isCompanyScopeSatisfied(dataRoom, req.user)) {
    res.status(404).json({ message: 'Data room not found' });
    return null;
  }

  return dataRoom;
};

/**
 * The company that owns a data room, for attributing records derived from it.
 *
 * Issue #1048: extractRecords used to attribute extracted records to
 * `req.user.companyId`, falling back to the data room's company only when the
 * caller had none. That is backwards: a record derived from a data room's
 * documents belongs to the company whose documents produced it, never to
 * whoever happened to run the extraction. The old order turned a cross-company
 * READ into a durable cross-company WRITE once the extraction was approved.
 *
 * Returns null when the room carries no determinable tenancy, so callers can
 * refuse rather than silently attributing the records to the caller (#970).
 *
 * @param {Object} dataRoom
 * @returns {string|null}
 */
const dataRoomCompanyId = (dataRoom) =>
  dataRoom?.ownerCompany || dataRoom?.companyId || null;

module.exports = { resolveOwnedDataRoom, dataRoomCompanyId };
