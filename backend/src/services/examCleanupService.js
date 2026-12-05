const mongoose = require('mongoose');
const Subject = require('../models/Subject');
const Topic = require('../models/Topic');
const Session = require('../models/Session');

let isPeriodicCleanupRunning = false;
let cleanupIntervalId = null;

/**
 * Resolves the UTC midnight cutoff Date representing the start of the target calendar day.
 * Any Exam Preparation subject with examDate < cutoffDate is strictly in the past (yesterday or earlier).
 *
 * @param {Object} [options]
 * @param {string} [options.localDate] - Optional 'YYYY-MM-DD' calendar date in the user's local timezone
 * @param {Date} [options.referenceDate] - Optional reference Date (defaults to now)
 * @param {number} [options.tzOffsetMinutes] - Optional timezone offset in minutes (like Date.getTimezoneOffset())
 * @returns {Date}
 */
const resolveExamCutoffDate = ({ localDate, referenceDate, tzOffsetMinutes } = {}) => {
  if (typeof localDate === 'string') {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(localDate.trim());
    if (match) {
      const year = Number(match[1]);
      const month = Number(match[2]) - 1;
      const day = Number(match[3]);
      return new Date(Date.UTC(year, month, day, 0, 0, 0, 0));
    }
  }

  const base = referenceDate ? new Date(referenceDate) : new Date();
  if (typeof tzOffsetMinutes === 'number' && !Number.isNaN(tzOffsetMinutes)) {
    const shifted = new Date(base.getTime() - tzOffsetMinutes * 60 * 1000);
    return new Date(Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate(), 0, 0, 0, 0));
  }

  return new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate(), 0, 0, 0, 0));
};

/**
 * Automatically deletes Exam Preparation subjects (and their associated topics and sessions)
 * whose exam date is strictly earlier than the current calendar day.
 * General Study subjects and subjects whose exam is today or in the future are NEVER deleted.
 *
 * @param {Object} [options]
 * @param {string|Object} [options.userId] - Restrict cleanup to a single user when provided
 * @param {string} [options.localDate] - Optional 'YYYY-MM-DD' user local date
 * @param {Date} [options.referenceDate] - Optional reference date
 * @param {number} [options.tzOffsetMinutes] - Optional timezone offset in minutes
 * @returns {Promise<{ deletedSubjects: number, deletedTopics: number, deletedSessions: number }>}
 */
const cleanupExpiredExamSubjects = async ({ userId, localDate, referenceDate, tzOffsetMinutes } = {}) => {
  if (mongoose.connection.readyState !== 1) {
    return { deletedSubjects: 0, deletedTopics: 0, deletedSessions: 0 };
  }

  const cutoffDate = resolveExamCutoffDate({ localDate, referenceDate, tzOffsetMinutes });

  const filter = {
    studyGoal: { $ne: 'general' },
    examDate: { $ne: null, $lt: cutoffDate },
  };
  if (userId) {
    filter.userId = userId;
  }

  const expiredSubjects = await Subject.find(filter).select('_id userId').lean();
  if (!expiredSubjects.length) {
    return { deletedSubjects: 0, deletedTopics: 0, deletedSessions: 0 };
  }

  const expiredIds = expiredSubjects.map((s) => s._id);

  const topicDeleteFilter = { subjectId: { $in: expiredIds } };
  const sessionDeleteFilter = { subjectId: { $in: expiredIds } };
  const subjectDeleteFilter = {
    _id: { $in: expiredIds },
    studyGoal: { $ne: 'general' },
    examDate: { $ne: null, $lt: cutoffDate },
  };

  if (userId) {
    topicDeleteFilter.userId = userId;
    sessionDeleteFilter.userId = userId;
    subjectDeleteFilter.userId = userId;
  }

  const [topicResult, sessionResult, subjectResult] = await Promise.all([
    Topic.deleteMany(topicDeleteFilter),
    Session.deleteMany(sessionDeleteFilter),
    Subject.deleteMany(subjectDeleteFilter),
  ]);

  const summary = {
    deletedSubjects: subjectResult?.deletedCount || 0,
    deletedTopics: topicResult?.deletedCount || 0,
    deletedSessions: sessionResult?.deletedCount || 0,
  };

  if (summary.deletedSubjects > 0) {
    console.log(
      `[Exam Cleanup]: Removed ${summary.deletedSubjects} expired exam subject(s), ${summary.deletedTopics} topic(s), and ${summary.deletedSessions} session(s).`
    );
  }

  return summary;
};

/**
 * Runs a single global periodic cleanup pass with an overlap lock.
 * Uses a 12-hour safety margin so subjects are never deleted globally while it is still
 * the exam day in any timezone; user-facing endpoints apply the user's exact localDate.
 */
const runPeriodicExamCleanup = async () => {
  if (isPeriodicCleanupRunning) {
    return { deletedSubjects: 0, deletedTopics: 0, deletedSessions: 0, skipped: true };
  }

  isPeriodicCleanupRunning = true;
  try {
    const safeGlobalReference = new Date(Date.now() - 12 * 60 * 60 * 1000);
    return await cleanupExpiredExamSubjects({ referenceDate: safeGlobalReference });
  } catch (err) {
    console.error(`[Exam Cleanup Error]: ${err.message}`);
    return { deletedSubjects: 0, deletedTopics: 0, deletedSessions: 0, error: true };
  } finally {
    isPeriodicCleanupRunning = false;
  }
};

/**
 * Starts the periodic background cleanup job (idempotent; prevents duplicate timers).
 * @param {number} [intervalMs=3600000] - Defaults to 1 hour
 */
const startPeriodicExamCleanup = (intervalMs = 60 * 60 * 1000) => {
  if (cleanupIntervalId) {
    return cleanupIntervalId;
  }

  // Initial pass shortly after startup once MongoDB connection settles
  const startupTimer = setTimeout(() => {
    runPeriodicExamCleanup();
  }, 5000);
  if (typeof startupTimer.unref === 'function') {
    startupTimer.unref();
  }

  cleanupIntervalId = setInterval(() => {
    runPeriodicExamCleanup();
  }, intervalMs);
  if (typeof cleanupIntervalId.unref === 'function') {
    cleanupIntervalId.unref();
  }

  return cleanupIntervalId;
};

const stopPeriodicExamCleanup = () => {
  if (cleanupIntervalId) {
    clearInterval(cleanupIntervalId);
    cleanupIntervalId = null;
  }
};

module.exports = {
  resolveExamCutoffDate,
  cleanupExpiredExamSubjects,
  runPeriodicExamCleanup,
  startPeriodicExamCleanup,
  stopPeriodicExamCleanup,
};
