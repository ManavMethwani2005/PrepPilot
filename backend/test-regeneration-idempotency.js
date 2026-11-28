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
const StudyPlan = require('./src/models/StudyPlan');
const Session = require('./src/models/Session');
const { generatePlan } = require('./src/controllers/planController');
const { getSubjects } = require('./src/controllers/subjectController');

console.log('=====================================================');
console.log('   PREPPILOT REGENERATION IDEMPOTENCY AUDIT SUITE    ');
console.log('=====================================================\n');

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

function createMockReqRes(userId) {
  let statusCode = 200;
  let responseData = null;
  const req = {
    user: { userId: userId.toString() },
    body: {},
  };
  const res = {
    status(code) {
      statusCode = code;
      return this;
    },
    json(data) {
      responseData = data;
      return this;
    },
  };
  const next = (err) => {
    if (err) throw err;
  };
  return {
    req,
    res,
    getStatusCode: () => statusCode,
    getData: () => responseData,
    next,
  };
}

async function runIdempotencyTests() {
  await connectDB();

  // 1. Create temporary test student
  const testEmail = `regen_idempotency_${Date.now()}@example.com`;
  const testUser = await User.create({
    fullName: 'Regeneration Idempotency Tester',
    email: testEmail,
    passwordHash: 'dummy_hash_for_test',
    preferences: {
      dailyAvailableHours: 3,
      preferredPeriod: 'MORNING',
      energyPeakTime: 'EARLY_DAY',
      sessionDurationMinutes: 50,
      breakDurationMinutes: 10,
    },
  });

  const now = new Date();
  const dsaExamDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 10);
  const nlpExamDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 20);

  // 2. Create 2 Subjects: DSA and NLP
  console.log('--- 1. Baseline Subject & Topic Setup ---');
  const dsaSubject = await Subject.create({
    userId: testUser._id,
    name: 'DSA',
    color: '#4f46e5',
    examDate: dsaExamDate,
    priorityWeight: 4,
  });

  const dsaTopic1 = await Topic.create({
    userId: testUser._id,
    subjectId: dsaSubject._id,
    title: 'Binary Search & Sorting',
    estimatedHours: 4,
    difficulty: 4,
    confidenceLevel: 2,
    status: 'PENDING',
  });

  const dsaTopic2 = await Topic.create({
    userId: testUser._id,
    subjectId: dsaSubject._id,
    title: 'Trees & Graphs',
    estimatedHours: 5,
    difficulty: 5,
    confidenceLevel: 1,
    status: 'PENDING',
  });

  const nlpSubject = await Subject.create({
    userId: testUser._id,
    name: 'Natural Language Processing',
    color: '#10b981',
    examDate: nlpExamDate,
    priorityWeight: 3,
  });

  const nlpTopic1 = await Topic.create({
    userId: testUser._id,
    subjectId: nlpSubject._id,
    title: 'Tokenization & Text Preprocessing',
    estimatedHours: 3,
    difficulty: 2,
    confidenceLevel: 3,
    status: 'PENDING',
  });

  const nlpTopic2 = await Topic.create({
    userId: testUser._id,
    subjectId: nlpSubject._id,
    title: 'Transformer Models & Attention',
    estimatedHours: 6,
    difficulty: 5,
    confidenceLevel: 2,
    status: 'PENDING',
  });

  // Snapshot expected metadata
  const baseline = {
    dsa: {
      id: dsaSubject._id.toString(),
      name: dsaSubject.name,
      color: dsaSubject.color,
      examDate: dsaSubject.examDate.toISOString(),
      priorityWeight: dsaSubject.priorityWeight,
      topics: [
        { id: dsaTopic1._id.toString(), title: 'Binary Search & Sorting', hours: 4, diff: 4, conf: 2 },
        { id: dsaTopic2._id.toString(), title: 'Trees & Graphs', hours: 5, diff: 5, conf: 1 },
      ],
    },
    nlp: {
      id: nlpSubject._id.toString(),
      name: nlpSubject.name,
      color: nlpSubject.color,
      examDate: nlpSubject.examDate.toISOString(),
      priorityWeight: nlpSubject.priorityWeight,
      topics: [
        { id: nlpTopic1._id.toString(), title: 'Tokenization & Text Preprocessing', hours: 3, diff: 2, conf: 3 },
        { id: nlpTopic2._id.toString(), title: 'Transformer Models & Attention', hours: 6, diff: 5, conf: 2 },
      ],
    },
  };

  assert(Boolean(dsaSubject._id && nlpSubject._id), 'Two subjects (DSA and NLP) successfully persisted to MongoDB');

  // Verify initial getSubjects response
  const initialMock = createMockReqRes(testUser._id);
  await getSubjects(initialMock.req, initialMock.res, initialMock.next);
  const initialSubs = initialMock.getData().data;
  assert(initialSubs.length === 2, `Initial GET /api/subjects returns exactly 2 subjects (found ${initialSubs.length})`);
  assert(
    initialSubs.some((s) => s.name === 'DSA') && initialSubs.some((s) => s.name === 'Natural Language Processing'),
    'Both DSA and NLP are present in initial API response'
  );

  try {
    // ---------------------------------------------------------
    // 3. GENERATION 1x
    // ---------------------------------------------------------
    console.log('\n--- 2. Generation Round 1x ---');
    const gen1 = createMockReqRes(testUser._id);
    await generatePlan(gen1.req, gen1.res, gen1.next);
    assert(gen1.getStatusCode() === 201, 'Generation 1 completed with HTTP 201 Created');
    assert(gen1.getData().success === true, 'Generation 1 response has success: true');
    assert(gen1.getData().data.totalSessions > 0, `Generation 1 scheduled ${gen1.getData().data.totalSessions} sessions`);

    // Verify after Generation 1
    const subCheck1 = createMockReqRes(testUser._id);
    await getSubjects(subCheck1.req, subCheck1.res, subCheck1.next);
    const subsAfterGen1 = subCheck1.getData().data;
    assert(subsAfterGen1.length === 2, `After Gen 1: Exactly 2 subjects returned by API (found ${subsAfterGen1.length})`);

    const dsaAfter1 = subsAfterGen1.find((s) => s.name === 'DSA');
    const nlpAfter1 = subsAfterGen1.find((s) => s.name === 'Natural Language Processing');
    assert(Boolean(dsaAfter1), 'After Gen 1: DSA is intact and present in API response');
    assert(Boolean(nlpAfter1), 'After Gen 1: NLP is intact and present in API response');
    assert(dsaAfter1._id.toString() === baseline.dsa.id, 'After Gen 1: DSA _id is identical to baseline');
    assert(nlpAfter1._id.toString() === baseline.nlp.id, 'After Gen 1: NLP _id is identical to baseline');
    assert(dsaAfter1.topics.length === 2, 'After Gen 1: DSA retains exactly 2 topics');
    assert(nlpAfter1.topics.length === 2, 'After Gen 1: NLP retains exactly 2 topics');

    // ---------------------------------------------------------
    // 4. GENERATION 2x (Regeneration)
    // ---------------------------------------------------------
    console.log('\n--- 3. Generation Round 2x (Regeneration Test) ---');
    const gen2 = createMockReqRes(testUser._id);
    await generatePlan(gen2.req, gen2.res, gen2.next);
    assert(gen2.getStatusCode() === 201, 'Generation 2 completed with HTTP 201 Created');
    assert(gen2.getData().success === true, 'Generation 2 response has success: true');

    // Verify active plan replaced
    const activePlansAfterGen2 = await StudyPlan.find({ userId: testUser._id, status: 'ACTIVE' });
    const archivedPlansAfterGen2 = await StudyPlan.find({ userId: testUser._id, status: 'ARCHIVED' });
    assert(activePlansAfterGen2.length === 1, 'Exactly 1 active plan exists after Gen 2');
    assert(archivedPlansAfterGen2.length === 1, 'Previous plan was properly archived without cascading deletes');

    // Verify after Generation 2
    const subCheck2 = createMockReqRes(testUser._id);
    await getSubjects(subCheck2.req, subCheck2.res, subCheck2.next);
    const subsAfterGen2 = subCheck2.getData().data;
    assert(subsAfterGen2.length === 2, `After Gen 2: Exactly 2 subjects returned by API (DSA did NOT disappear)`);

    const dsaAfter2 = subsAfterGen2.find((s) => s.name === 'DSA');
    const nlpAfter2 = subsAfterGen2.find((s) => s.name === 'Natural Language Processing');
    assert(Boolean(dsaAfter2), 'After Gen 2: DSA is still present (verified NOT deleted or dropped)');
    assert(Boolean(nlpAfter2), 'After Gen 2: NLP is still present');
    assert(dsaAfter2._id.toString() === baseline.dsa.id, 'After Gen 2: DSA _id unchanged');
    assert(nlpAfter2._id.toString() === baseline.nlp.id, 'After Gen 2: NLP _id unchanged');
    assert(dsaAfter2.priorityWeight === baseline.dsa.priorityWeight, 'After Gen 2: DSA priorityWeight preserved');
    assert(nlpAfter2.priorityWeight === baseline.nlp.priorityWeight, 'After Gen 2: NLP priorityWeight preserved');
    assert(dsaAfter2.topics.length === 2, 'After Gen 2: DSA topics array fully preserved (length: 2)');
    assert(nlpAfter2.topics.length === 2, 'After Gen 2: NLP topics array fully preserved (length: 2)');

    // ---------------------------------------------------------
    // 5. GENERATION 3x (Triple Regeneration Test)
    // ---------------------------------------------------------
    console.log('\n--- 4. Generation Round 3x (Triple Idempotency Verification) ---');
    const gen3 = createMockReqRes(testUser._id);
    await generatePlan(gen3.req, gen3.res, gen3.next);
    assert(gen3.getStatusCode() === 201, 'Generation 3 completed with HTTP 201 Created');
    assert(gen3.getData().success === true, 'Generation 3 response has success: true');

    const subCheck3 = createMockReqRes(testUser._id);
    await getSubjects(subCheck3.req, subCheck3.res, subCheck3.next);
    const subsAfterGen3 = subCheck3.getData().data;
    assert(subsAfterGen3.length === 2, `After Gen 3: Exactly 2 subjects returned by API (full idempotency holds)`);

    // Verify direct MongoDB state
    const dbSubjects = await Subject.find({ userId: testUser._id }).sort({ examDate: 1 }).lean();
    assert(dbSubjects.length === 2, `Direct DB query: Exactly 2 Subject documents exist in MongoDB`);

    const dbDsa = dbSubjects.find((s) => s.name === 'DSA');
    const dbNlp = dbSubjects.find((s) => s.name === 'Natural Language Processing');
    assert(Boolean(dbDsa && dbNlp), 'Direct DB query: Both DSA and NLP documents exist in MongoDB');
    assert(dbDsa._id.toString() === baseline.dsa.id, 'Direct DB query: DSA ObjectId is unaltered');
    assert(dbNlp._id.toString() === baseline.nlp.id, 'Direct DB query: NLP ObjectId is unaltered');
    assert(dbDsa.examDate.toISOString() === baseline.dsa.examDate, 'Direct DB query: DSA examDate is unaltered');
    assert(dbNlp.examDate.toISOString() === baseline.nlp.examDate, 'Direct DB query: NLP examDate is unaltered');

    // Verify direct MongoDB topics
    const dbTopics = await Topic.find({ userId: testUser._id }).lean();
    assert(dbTopics.length === 4, `Direct DB query: Exactly 4 Topic documents exist in MongoDB`);

    const dsaDbTopics = dbTopics.filter((t) => t.subjectId.toString() === baseline.dsa.id);
    const nlpDbTopics = dbTopics.filter((t) => t.subjectId.toString() === baseline.nlp.id);
    assert(dsaDbTopics.length === 2, 'Direct DB query: DSA retains all 2 topics in MongoDB');
    assert(nlpDbTopics.length === 2, 'Direct DB query: NLP retains all 2 topics in MongoDB');

    // Verify topic metadata integrity
    for (const expectedTopic of baseline.dsa.topics) {
      const found = dsaDbTopics.find((t) => t._id.toString() === expectedTopic.id);
      assert(Boolean(found), `Direct DB query: DSA topic "${expectedTopic.title}" exists with original _id`);
      assert(found.estimatedHours === expectedTopic.hours, `Topic "${expectedTopic.title}" estimatedHours intact (${found.estimatedHours}h)`);
      assert(found.difficulty === expectedTopic.diff, `Topic "${expectedTopic.title}" difficulty intact (${found.difficulty})`);
      assert(found.confidenceLevel === expectedTopic.conf, `Topic "${expectedTopic.title}" confidenceLevel intact (${found.confidenceLevel})`);
    }

    for (const expectedTopic of baseline.nlp.topics) {
      const found = nlpDbTopics.find((t) => t._id.toString() === expectedTopic.id);
      assert(Boolean(found), `Direct DB query: NLP topic "${expectedTopic.title}" exists with original _id`);
      assert(found.estimatedHours === expectedTopic.hours, `Topic "${expectedTopic.title}" estimatedHours intact (${found.estimatedHours}h)`);
      assert(found.difficulty === expectedTopic.diff, `Topic "${expectedTopic.title}" difficulty intact (${found.difficulty})`);
      assert(found.confidenceLevel === expectedTopic.conf, `Topic "${expectedTopic.title}" confidenceLevel intact (${found.confidenceLevel})`);
    }

    // Sessions verification: Scheduled sessions exist for both subjects in latest plan
    const latestPlan = await StudyPlan.findOne({ userId: testUser._id, status: 'ACTIVE' });
    const latestSessions = await Session.find({ planId: latestPlan._id }).lean();
    const dsaSessions = latestSessions.filter((s) => s.subjectId && s.subjectId.toString() === baseline.dsa.id);
    const nlpSessions = latestSessions.filter((s) => s.subjectId && s.subjectId.toString() === baseline.nlp.id);
    assert(dsaSessions.length > 0, `Active plan contains ${dsaSessions.length} study sessions for DSA`);
    assert(nlpSessions.length > 0, `Active plan contains ${nlpSessions.length} study sessions for NLP`);
  } finally {
    // Clean up test data
    await Session.deleteMany({ userId: testUser._id });
    await Topic.deleteMany({ userId: testUser._id });
    await Subject.deleteMany({ userId: testUser._id });
    await StudyPlan.deleteMany({ userId: testUser._id });
    await User.deleteOne({ _id: testUser._id });
  }

  console.log('\n=====================================================');
  console.log(`   IDEMPOTENCY AUDIT COMPLETE: ${passedTests}/${totalTests} TESTS PASSED (100% SUCCESS)`);
  console.log('=====================================================\n');
}

runIdempotencyTests()
  .then(() => {
    process.exit(0);
  })
  .catch((err) => {
    console.error('[Regression Audit Failed]:', err);
    process.exit(1);
  });
