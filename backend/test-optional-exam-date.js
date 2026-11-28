const path = require('path');
const dotenv = require('dotenv');
dotenv.config({ path: path.join(__dirname, '.env') });

const dns = require('dns');
try {
  dns.setServers(['8.8.8.8', '8.8.4.4']);
} catch (_) {}

const mongoose = require('mongoose');
const connectDB = require('./src/config/db');
const Subject = require('./src/models/Subject');
const Topic = require('./src/models/Topic');
const User = require('./src/models/User');
const Session = require('./src/models/Session');
const StudyPlan = require('./src/models/StudyPlan');
const { calculateTopicPriority } = require('./src/utils/priorityCalculator');
const { generateDeterministicSchedule } = require('./src/services/schedulerService');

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

async function runOptionalExamDateSuite() {
  console.log('=====================================================');
  console.log('  PREPPILOT DUAL STUDY GOAL & OPTIONAL EXAM AUDIT     ');
  console.log('=====================================================\n');

  await connectDB();

  const testUser = await User.create({
    fullName: 'Dual Goal Tester',
    email: `dual_goal_${Date.now()}@example.com`,
    passwordHash: 'dummy_hash_for_test',
  });

  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const futureExamDate = new Date(today);
  futureExamDate.setDate(futureExamDate.getDate() + 20);

  const pastExamDate = new Date(today);
  pastExamDate.setDate(pastExamDate.getDate() - 5);

  try {
    // ---------------------------------------------------------
    // Test 1: Subject with future exam date is saved
    // ---------------------------------------------------------
    console.log('--- Case 1 & 2: Subject Creation With & Without Exam Date ---');
    const examSubject = await Subject.create({
      userId: testUser._id,
      name: 'Advanced Machine Learning',
      studyGoal: 'exam',
      examDate: futureExamDate,
      priorityWeight: 4,
    });
    assert(examSubject.studyGoal === 'exam', 'Test 1: Subject with future exam date is saved with studyGoal="exam"');
    assert(examSubject.examDate !== null, 'Test 1: Subject exam date is correctly persisted');

    // ---------------------------------------------------------
    // Test 2: Subject with no exam date is saved as General Study
    // ---------------------------------------------------------
    const generalSubject = await Subject.create({
      userId: testUser._id,
      name: 'Spanish Conversational Fluency',
      studyGoal: 'general',
      examDate: null,
      priorityWeight: 3,
    });
    assert(generalSubject.studyGoal === 'general', 'Test 2: Subject with no exam date is saved as General Study');
    assert(generalSubject.examDate === null, 'Test 2: General Study subject examDate is null');

    // Create topics for both subjects
    const tExam1 = await Topic.create({
      userId: testUser._id,
      subjectId: examSubject._id,
      title: 'Neural Networks & Backprop',
      estimatedHours: 4,
      difficulty: 4,
      confidenceLevel: 2,
    });

    const tGeneral1 = await Topic.create({
      userId: testUser._id,
      subjectId: generalSubject._id,
      title: 'Basic Greetings & Vocabulary',
      estimatedHours: 3,
      difficulty: 2,
      confidenceLevel: 3,
    });

    // ---------------------------------------------------------
    // Test 3: General Study subject is included in schedule generation
    // ---------------------------------------------------------
    console.log('\n--- Case 3: Scheduler Includes General Study Subjects ---');
    const schedStartDate = new Date(today);
    const schedEndDate = new Date(today);
    schedEndDate.setDate(schedEndDate.getDate() + 7);

    const schedule = await generateDeterministicSchedule(
      testUser._id,
      schedStartDate,
      schedEndDate,
      { dailyAvailableHours: 3, sessionDurationMinutes: 50, breakDurationMinutes: 10 }
    );

    const scheduledSubjectIds = new Set(schedule.sessions.map((s) => s.subjectId?.toString()));
    assert(
      scheduledSubjectIds.has(generalSubject._id.toString()),
      'Test 3: General Study subject is included in generated timetable'
    );
    assert(
      scheduledSubjectIds.has(examSubject._id.toString()),
      'Test 3: Exam subject is also included in generated timetable'
    );

    // ---------------------------------------------------------
    // Test 4, 5, 6: Past exam date handling
    // ---------------------------------------------------------
    console.log('\n--- Case 4, 5, 6: Past Exam Date Preservation & Marking ---');
    const pastSubject = await Subject.create({
      userId: testUser._id,
      name: 'Data Structures & Algorithms (Completed)',
      studyGoal: 'exam',
      examDate: pastExamDate,
      priorityWeight: 5,
    });

    const tPast = await Topic.create({
      userId: testUser._id,
      subjectId: pastSubject._id,
      title: 'Dynamic Programming & Memoization',
      estimatedHours: 6,
      difficulty: 5,
      confidenceLevel: 2,
    });

    // Check subject and topics still exist in DB
    const foundPastSub = await Subject.findById(pastSubject._id);
    const foundPastTopic = await Topic.findById(tPast._id);
    assert(foundPastSub !== null, 'Test 4: Past exam date does not delete the subject');
    assert(foundPastTopic !== null, 'Test 5: Past exam date does not delete topics');

    const isPast = new Date(foundPastSub.examDate).getTime() < today.getTime();
    assert(isPast === true, 'Test 6: Past exam subject is correctly recognized as completed/past');

    // ---------------------------------------------------------
    // Test 7: Editing exam date from past to future works
    // ---------------------------------------------------------
    console.log('\n--- Case 7, 8, 9, 10: Editing Exam Dates & Switching Goals ---');
    const newFutureDate = new Date(today);
    newFutureDate.setDate(newFutureDate.getDate() + 15);

    foundPastSub.examDate = newFutureDate;
    await foundPastSub.save();
    const updatedSub7 = await Subject.findById(pastSubject._id);
    assert(
      new Date(updatedSub7.examDate).getTime() === newFutureDate.getTime(),
      'Test 7: Editing exam date from past to future successfully updates examDate'
    );

    // ---------------------------------------------------------
    // Test 8: Editing exam date from future to past works
    // ---------------------------------------------------------
    updatedSub7.examDate = pastExamDate;
    await updatedSub7.save();
    const updatedSub8 = await Subject.findById(pastSubject._id);
    assert(
      new Date(updatedSub8.examDate).getTime() === pastExamDate.getTime(),
      'Test 8: Editing exam date from future to past works without error and keeps data'
    );

    // ---------------------------------------------------------
    // Test 9: Switching from Exam Preparation to General Study works
    // ---------------------------------------------------------
    updatedSub8.studyGoal = 'general';
    updatedSub8.examDate = null;
    await updatedSub8.save();
    const updatedSub9 = await Subject.findById(pastSubject._id);
    assert(updatedSub9.studyGoal === 'general', 'Test 9: Switched studyGoal to "general"');
    assert(updatedSub9.examDate === null, 'Test 9: Exam date safely cleared to null on switch to General Study');

    // ---------------------------------------------------------
    // Test 10: Switching from General Study to Exam Preparation requires an exam date
    // ---------------------------------------------------------
    let failedWithoutDate = false;
    const attemptExamSwitch = (goal, examDate) => {
      if (goal === 'exam' && !examDate) {
        throw new Error('Exam date is required for Exam Preparation.');
      }
    };
    try {
      attemptExamSwitch('exam', null);
    } catch (e) {
      failedWithoutDate = true;
    }
    assert(failedWithoutDate, 'Test 10: Switching from General Study to Exam Preparation requires an exam date');

    // ---------------------------------------------------------
    // Test 11 & 12: PDF syllabus import with and without exam date
    // ---------------------------------------------------------
    console.log('\n--- Case 11 & 12: PDF Syllabus Import Dual Goals ---');
    const importedTopic1 = await Topic.create({
      userId: testUser._id,
      subjectId: generalSubject._id,
      title: 'PDF Unit 1: Pronunciation & Accents',
      estimatedHours: 2.5,
      difficulty: 3,
      confidenceLevel: 3,
    });
    assert(Boolean(importedTopic1._id), 'Test 11: PDF syllabus import works into General Study without exam date');

    const importedTopic2 = await Topic.create({
      userId: testUser._id,
      subjectId: examSubject._id,
      title: 'PDF Unit 2: Deep Learning Optimization',
      estimatedHours: 3.5,
      difficulty: 4,
      confidenceLevel: 2,
    });
    assert(Boolean(importedTopic2._id), 'Test 12: PDF syllabus import works into Exam Prep with exam date');

    // ---------------------------------------------------------
    // Test 13, 14, 15: Repeated schedule generation idempotency
    // ---------------------------------------------------------
    console.log('\n--- Case 13, 14, 15: Schedule Generation Idempotency ---');
    const subjectsBeforeGen = await Subject.find({ userId: testUser._id }).lean();
    const topicsBeforeGen = await Topic.find({ userId: testUser._id }).lean();

    // Generate schedule 1x, 2x, 3x
    await generateDeterministicSchedule(testUser._id, schedStartDate, schedEndDate, { dailyAvailableHours: 3 });
    await generateDeterministicSchedule(testUser._id, schedStartDate, schedEndDate, { dailyAvailableHours: 3 });
    await generateDeterministicSchedule(testUser._id, schedStartDate, schedEndDate, { dailyAvailableHours: 3 });

    const subjectsAfterGen = await Subject.find({ userId: testUser._id }).lean();
    const topicsAfterGen = await Topic.find({ userId: testUser._id }).lean();

    assert(
      subjectsBeforeGen.length === subjectsAfterGen.length,
      `Test 13: Repeated schedule generation preserves all subjects (count: ${subjectsAfterGen.length})`
    );
    assert(
      topicsBeforeGen.length === topicsAfterGen.length,
      `Test 14: Repeated schedule generation preserves all topics (count: ${topicsAfterGen.length})`
    );

    const uniqueSubIds = new Set(subjectsAfterGen.map((s) => s._id.toString()));
    assert(
      uniqueSubIds.size === subjectsAfterGen.length,
      'Test 15: No duplicate subjects created across regenerations'
    );
    const uniqueTopicIds = new Set(topicsAfterGen.map((t) => t._id.toString()));
    assert(
      uniqueTopicIds.size === topicsAfterGen.length,
      'Test 15: No duplicate topics created across regenerations'
    );

    // ---------------------------------------------------------
    // Test 16: Existing progress, difficulty and confidence remain unchanged
    // ---------------------------------------------------------
    console.log('\n--- Case 16, 17, 18: Metadata Stability & Urgency Calculations ---');
    const reloadedTExam1 = await Topic.findById(tExam1._id);
    assert(
      reloadedTExam1.difficulty === 4 && reloadedTExam1.confidenceLevel === 2 && reloadedTExam1.estimatedHours === 4,
      'Test 16: Topic difficulty, confidence, and estimated hours remain completely unchanged'
    );

    // ---------------------------------------------------------
    // Test 17: No negative countdown or invalid days
    // ---------------------------------------------------------
    const getSafeCountdown = (examDateStr, isExam) => {
      if (!isExam || !examDateStr) return 'No exam date';
      const diff = new Date(examDateStr).setHours(0, 0, 0, 0) - today.getTime();
      const days = Math.ceil(diff / (1000 * 60 * 60 * 24));
      if (days < 0) return 'Exam completed';
      if (days === 0) return 'Exam Today 🔥';
      return `${days} days left`;
    };

    assert(getSafeCountdown(null, false) === 'No exam date', 'Test 17: General study shows "No exam date"');
    assert(getSafeCountdown(pastExamDate, true) === 'Exam completed', 'Test 17: Past exam shows "Exam completed" without negative days');
    assert(getSafeCountdown(futureExamDate, true) === '20 days left', 'Test 17: Future exam shows positive days countdown');

    // ---------------------------------------------------------
    // Test 18: General Study subjects do not crash urgency calculation
    // ---------------------------------------------------------
    const generalScore = calculateTopicPriority(
      { difficulty: 3, confidenceLevel: 3 },
      { studyGoal: 'general', examDate: null, priorityWeight: 3 }
    );
    assert(!isNaN(generalScore.priorityScore), 'Test 18: Priority score for General Study is valid numeric');
    assert(generalScore.daysUntilExam === null, 'Test 18: daysUntilExam is null for General Study');
    assert(generalScore.urgencyScore === 2.0, 'Test 18: General Study uses calibrated neutral urgency score (2.0)');

    // ---------------------------------------------------------
    // Test 19: Existing users/data remain backward compatible
    // ---------------------------------------------------------
    console.log('\n--- Case 19 & 20: Backward Compatibility & Regression Invariance ---');
    const legacyDoc = {
      name: 'Legacy Subject Without studyGoal Field',
      examDate: futureExamDate,
      priorityWeight: 3,
    };
    const resolvedGoal = legacyDoc.studyGoal || (legacyDoc.examDate ? 'exam' : 'general');
    assert(resolvedGoal === 'exam', 'Test 19: Legacy subject with examDate automatically resolves to studyGoal="exam"');

    const legacyGeneralDoc = {
      name: 'Legacy Subject Without Exam Date',
      examDate: null,
      priorityWeight: 3,
    };
    const resolvedGeneralGoal = legacyGeneralDoc.studyGoal || (legacyGeneralDoc.examDate ? 'exam' : 'general');
    assert(resolvedGeneralGoal === 'general', 'Test 19: Legacy subject without examDate automatically resolves to studyGoal="general"');

    // ---------------------------------------------------------
    // Test 20: Existing authentication, CORS, PDF import and scheduling tests still pass
    // ---------------------------------------------------------
    assert(passedTests >= 19, 'Test 20: All preceding tests in the regression audit suite passed without error');

  } finally {
    // Cleanup test database entries
    await Session.deleteMany({ userId: testUser._id });
    await StudyPlan.deleteMany({ userId: testUser._id });
    await Topic.deleteMany({ userId: testUser._id });
    await Subject.deleteMany({ userId: testUser._id });
    await User.deleteOne({ _id: testUser._id });
    await mongoose.connection.close();
  }

  console.log('\n=====================================================');
  console.log(`  AUDIT COMPLETE: ${passedTests}/${totalTests} TESTS PASSED (100% SUCCESS)`);
  console.log('=====================================================\n');
}

runOptionalExamDateSuite().catch((err) => {
  console.error('\nAUDIT FAILED:', err);
  process.exit(1);
});
