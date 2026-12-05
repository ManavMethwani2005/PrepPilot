const path = require('path');
const dotenv = require('dotenv');
dotenv.config({ path: path.join(__dirname, '.env') });

const dns = require('dns');
try {
  dns.setServers(['8.8.8.8', '8.8.4.4']);
} catch (_) {}

const mongoose = require('mongoose');
const connectDB = require('./src/config/db');
const User = require('./src/models/User');
const Subject = require('./src/models/Subject');
const Topic = require('./src/models/Topic');
const Session = require('./src/models/Session');
const StudyPlan = require('./src/models/StudyPlan');
const {
  resolveExamCutoffDate,
  cleanupExpiredExamSubjects,
} = require('./src/services/examCleanupService');
const { getSubjects } = require('./src/controllers/subjectController');
const { getPlanStats } = require('./src/controllers/planController');

let passedTests = 0;
let totalTests = 0;

function assert(condition, message) {
  totalTests++;
  if (condition) {
    console.log(`  ✓ [PASS] ${message}`);
    passedTests++;
  } else {
    console.error(`  ✗ [FAIL] ${message}`);
    throw new Error(`Assertion failed: ${message}`);
  }
}

function createMockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

function formatUtcDate(date) {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(
    date.getUTCDate()
  ).padStart(2, '0')}`;
}

async function runExamCleanupTests() {
  console.log('\n=====================================================');
  console.log('   PREPPILOT AUTO-DELETE COMPLETED EXAMS TEST SUITE  ');
  console.log('=====================================================\n');

  await connectDB();

  // Clean up any leftover test users
  const emails = ['cleanup-user-a@preppilot.local', 'cleanup-user-b@preppilot.local'];
  const existingUsers = await User.find({ email: { $in: emails } });
  for (const u of existingUsers) {
    await Session.deleteMany({ userId: u._id });
    await StudyPlan.deleteMany({ userId: u._id });
    await Topic.deleteMany({ userId: u._id });
    await Subject.deleteMany({ userId: u._id });
    await User.deleteOne({ _id: u._id });
  }

  const userA = await User.create({
    fullName: 'Cleanup User A',
    email: emails[0],
    passwordHash: 'hashed_placeholder',
  });
  const userB = await User.create({
    fullName: 'Cleanup User B',
    email: emails[1],
    passwordHash: 'hashed_placeholder',
  });

  // Reference calendar day: 2026-09-25
  const todayLocalStr = '2026-09-25';
  const yesterdayDate = new Date('2026-09-24T00:00:00.000Z');
  const todayDate = new Date('2026-09-25T00:00:00.000Z');
  const futureDate = new Date('2026-09-28T00:00:00.000Z');

  // Create subjects for User A
  const expiredSubjA = await Subject.create({
    userId: userA._id,
    name: 'DSA (Expired Yesterday)',
    studyGoal: 'exam',
    examDate: yesterdayDate,
    priorityWeight: 5,
  });
  const todaySubjA = await Subject.create({
    userId: userA._id,
    name: 'OS (Exam Today)',
    studyGoal: 'exam',
    examDate: todayDate,
    priorityWeight: 4,
  });
  const futureSubjA = await Subject.create({
    userId: userA._id,
    name: 'NLP (Exam Future)',
    studyGoal: 'exam',
    examDate: futureDate,
    priorityWeight: 3,
  });
  const generalSubjA = await Subject.create({
    userId: userA._id,
    name: 'System Design (General Study)',
    studyGoal: 'general',
    examDate: null,
    priorityWeight: 3,
  });

  // Create an expired subject for User B to test multi-user isolation
  const expiredSubjB = await Subject.create({
    userId: userB._id,
    name: 'DBMS User B (Expired Yesterday)',
    studyGoal: 'exam',
    examDate: yesterdayDate,
    priorityWeight: 4,
  });

  // Create associated topics & sessions for User A's expired subject + kept subjects
  const expiredTopicA = await Topic.create({
    userId: userA._id,
    subjectId: expiredSubjA._id,
    title: 'Trees & Graphs',
    estimatedHours: 4,
    difficulty: 4,
    confidenceLevel: 2,
  });
  const generalTopicA = await Topic.create({
    userId: userA._id,
    subjectId: generalSubjA._id,
    title: 'Consistent Hashing',
    estimatedHours: 3,
    difficulty: 3,
    confidenceLevel: 3,
  });
  const planA = await StudyPlan.create({
    userId: userA._id,
    startDate: yesterdayDate,
    endDate: futureDate,
    status: 'ACTIVE',
  });
  await Session.create({
    userId: userA._id,
    planId: planA._id,
    subjectId: expiredSubjA._id,
    topicId: expiredTopicA._id,
    date: yesterdayDate,
    startTime: '09:00',
    endTime: '10:00',
    durationMinutes: 60,
    status: 'SCHEDULED',
  });
  await Session.create({
    userId: userA._id,
    planId: planA._id,
    subjectId: generalSubjA._id,
    topicId: generalTopicA._id,
    date: todayDate,
    startTime: '10:00',
    endTime: '11:00',
    durationMinutes: 60,
    status: 'SCHEDULED',
  });

  // 1-6. Run cleanup scoped to User A with localDate = '2026-09-25'
  console.log('--- 1-6. Core Cleanup, Isolation & Cascade Tests ---');
  const firstRun = await cleanupExpiredExamSubjects({
    userId: userA._id,
    localDate: todayLocalStr,
  });

  assert(firstRun.deletedSubjects === 1, `Deleted exactly 1 expired subject for User A (got ${firstRun.deletedSubjects})`);
  assert(firstRun.deletedTopics === 1, `Deleted 1 associated topic for expired subject (got ${firstRun.deletedTopics})`);
  assert(firstRun.deletedSessions === 1, `Deleted 1 associated session for expired subject (got ${firstRun.deletedSessions})`);

  assert((await Subject.findById(expiredSubjA._id)) === null, 'Test 2: Exam date yesterday IS deleted');
  assert((await Subject.findById(todaySubjA._id)) !== null, 'Test 1: Exam date is today is NOT deleted');
  assert((await Subject.findById(futureSubjA._id)) !== null, 'Test 3: Exam date in future is NOT deleted');
  assert((await Subject.findById(generalSubjA._id)) !== null, 'Test 4: General Study subject is NEVER deleted');
  assert((await Subject.findById(expiredSubjB._id)) !== null, 'Test 5: User B subject is NOT deleted by User A cleanup');
  assert((await Topic.findById(generalTopicA._id)) !== null, 'General Study topics remain intact');

  // 7. Idempotency: Running cleanup repeatedly does not error
  console.log('\n--- 7. Idempotency Test ---');
  const secondRun = await cleanupExpiredExamSubjects({
    userId: userA._id,
    localDate: todayLocalStr,
  });
  assert(secondRun.deletedSubjects === 0, 'Test 7: Repeated cleanup is idempotent (0 deleted, no errors)');

  // 8. Dashboard & Subjects API safeguard
  console.log('\n--- 8. Dashboard & Subjects Endpoint Safeguard Tests ---');
  const expiredViaApi = await Subject.create({
    userId: userA._id,
    name: 'Temp Expired Exam',
    studyGoal: 'exam',
    examDate: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000),
    priorityWeight: 3,
  });
  const realTodayStr = formatUtcDate(new Date());

  const statsRes = createMockRes();
  await getPlanStats(
    { user: { userId: userA._id }, query: { localDate: realTodayStr } },
    statsRes,
    (err) => {
      throw err;
    }
  );
  assert(statsRes.statusCode === 200, 'Dashboard stats endpoint returned 200');
  assert((await Subject.findById(expiredViaApi._id)) === null, 'Test 8: Dashboard load deleted expired exam subject');

  const subjectsRes = createMockRes();
  await getSubjects(
    { user: { userId: userA._id }, query: { localDate: realTodayStr } },
    subjectsRes,
    (err) => {
      throw err;
    }
  );
  assert(subjectsRes.statusCode === 200, 'Subjects endpoint returned 200');
  assert(
    subjectsRes.body.data.some((s) => s._id.toString() === generalSubjA._id.toString()),
    'Subjects endpoint still returns General Study subject'
  );
  assert(
    !subjectsRes.body.data.some((s) => s._id.toString() === expiredSubjA._id.toString()),
    'Subjects endpoint does not return deleted expired subject'
  );

  // 9. Timezone boundary tests
  console.log('\n--- 9. Timezone Boundary Tests ---');
  // At 2026-09-25T03:00:00Z, a user in UTC-5 (tzOffsetMinutes = 300) is still at 2026-09-24 22:00 local time!
  const utcEarlyMorning = new Date('2026-09-25T03:00:00.000Z');
  const cutoffUtcMinus5 = resolveExamCutoffDate({
    referenceDate: utcEarlyMorning,
    tzOffsetMinutes: 300,
  });
  assert(
    cutoffUtcMinus5.toISOString().startsWith('2026-09-24'),
    `UTC-5 at 2026-09-25T03:00Z resolves cutoff to 2026-09-24 (got ${cutoffUtcMinus5.toISOString()})`
  );

  // Meanwhile a user in UTC+5:30 (tzOffsetMinutes = -330) at 2026-09-24T20:00:00Z is already at 2026-09-25 01:30 local time!
  const utcNight = new Date('2026-09-24T20:00:00.000Z');
  const cutoffIst = resolveExamCutoffDate({
    referenceDate: utcNight,
    tzOffsetMinutes: -330,
  });
  assert(
    cutoffIst.toISOString().startsWith('2026-09-25'),
    `UTC+5:30 at 2026-09-24T20:00Z resolves cutoff to 2026-09-25 (got ${cutoffIst.toISOString()})`
  );

  // Clean up test data
  for (const u of [userA, userB]) {
    await Session.deleteMany({ userId: u._id });
    await StudyPlan.deleteMany({ userId: u._id });
    await Topic.deleteMany({ userId: u._id });
    await Subject.deleteMany({ userId: u._id });
    await User.deleteOne({ _id: u._id });
  }

  await mongoose.connection.close();

  console.log(`\n=====================================================`);
  console.log(`  EXAM CLEANUP AUDIT: ${passedTests}/${totalTests} TESTS PASSED (100%)`);
  console.log(`=====================================================\n`);
}

runExamCleanupTests().catch(async (err) => {
  console.error('\nExam cleanup test suite failed:', err);
  try {
    await mongoose.connection.close();
  } catch (_) {}
  process.exit(1);
});
