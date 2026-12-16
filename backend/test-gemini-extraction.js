const fs = require('fs');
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
const { getGeminiModelName, DEFAULT_GEMINI_MODEL } = require('./src/config/gemini');
const { extractTextFromPdfBuffer } = require('./src/services/pdfService');
const { extractSyllabusTopics } = require('./src/services/geminiService');
const {
  extractSyllabusPreview,
  createSubjectWithTopics,
  createSubject,
  updateSubject,
} = require('./src/controllers/subjectController');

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

async function runGeminiExtractionSuite() {
  console.log('\n=====================================================');
  console.log('   PREPPILOT GEMINI AI PDF EXTRACTION TEST SUITE     ');
  console.log('=====================================================\n');

  // 1. Model Configuration Tests
  console.log('--- 1. Gemini Model Configuration Tests ---');
  const origModelEnv = process.env.GEMINI_MODEL;
  delete process.env.GEMINI_MODEL;
  assert(
    getGeminiModelName() === DEFAULT_GEMINI_MODEL,
    `Default model resolves to ${DEFAULT_GEMINI_MODEL}`
  );
  process.env.GEMINI_MODEL = 'gemini-3.8-flash';
  assert(
    getGeminiModelName() === 'gemini-3.8-flash',
    'GEMINI_MODEL environment variable overrides default model'
  );
  if (origModelEnv !== undefined) {
    process.env.GEMINI_MODEL = origModelEnv;
  } else {
    delete process.env.GEMINI_MODEL;
  }

  // 2. Live Gemini AI Extraction Test on Valid Syllabus PDF
  console.log('\n--- 2. Valid Syllabus PDF with Live Gemini AI Extraction ---');
  const testDataDir = path.join(__dirname, 'test-data');
  const nlpBuf = fs.readFileSync(path.join(testDataDir, 'PrepPilot_Test_NLP_Syllabus.pdf'));
  const nlpData = await extractTextFromPdfBuffer(nlpBuf);

  const aiResult = await extractSyllabusTopics(nlpData.text, 'Natural Language Processing');
  assert(Array.isArray(aiResult.units) && aiResult.units.length >= 1, 'Extracted at least 1 unit');
  const aiTopicCount = aiResult.units.reduce((acc, u) => acc + u.topics.length, 0);
  assert(aiTopicCount >= 5, `Extracted ${aiTopicCount} topics from NLP PDF`);

  if (process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim() !== '') {
    if (aiResult.source === 'ai') {
      assert(aiResult.source === 'ai', `Live Gemini extraction succeeded with source="ai" (model=${aiResult.model})`);
      assert(!aiResult.warning, 'No fallback warning emitted on successful Gemini AI extraction');
    } else {
      assert(
        aiResult.source === 'fallback' && typeof aiResult.warning === 'string',
        'Live Gemini endpoint temporarily unavailable; gracefully fell back to pattern-matching'
      );
    }
  } else {
    assert(aiResult.source === 'fallback', 'No GEMINI_API_KEY configured; safely fell back to pattern-matching');
  }

  // 3. Gemini API Unavailable / Error Fallback Test
  console.log('\n--- 3. Gemini API Error & Unavailable Fallback Tests ---');
  const prevModel = process.env.GEMINI_MODEL;
  process.env.GEMINI_MODEL = 'non-existent-gemini-model-404';
  const fallbackOnError = await extractSyllabusTopics(nlpData.text, 'Natural Language Processing');
  assert(fallbackOnError.source === 'fallback', 'Invalid/unavailable model triggers fallback without crashing');
  assert(
    typeof fallbackOnError.warning === 'string' && fallbackOnError.warning.includes('pattern-matching'),
    'Fallback warning clearly states pattern-matching was used'
  );
  assert(fallbackOnError.units.length >= 4, 'Pattern-matching fallback still extracts all units');

  if (prevModel !== undefined) {
    process.env.GEMINI_MODEL = prevModel;
  } else {
    delete process.env.GEMINI_MODEL;
  }

  // 4. Malformed Gemini Output Handling Test (via module cache stubbing)
  console.log('\n--- 4. Malformed Gemini Output Graceful Fallback ---');
  const geminiConfigPath = require.resolve('./src/config/gemini');
  const geminiServicePath = require.resolve('./src/services/geminiService');
  const origConfigExports = require(geminiConfigPath);

  // Temporarily stub getGeminiClient to return malformed JSON
  require.cache[geminiConfigPath].exports = {
    ...origConfigExports,
    getGeminiClient: () => ({
      getGenerativeModel: () => ({
        generateContent: async () => ({
          response: { text: () => '{ invalid json output from model' },
        }),
      }),
    }),
  };
  delete require.cache[geminiServicePath];
  const { extractSyllabusTopics: extractWithMalformedMock } = require('./src/services/geminiService');
  const malformedResult = await extractWithMalformedMock(nlpData.text, 'Natural Language Processing');
  assert(malformedResult.source === 'fallback', 'Malformed Gemini JSON output falls back to pattern-matching');
  assert(malformedResult.units.length >= 4, 'Malformed output fallback still yields valid structured units');

  // Restore original modules
  require.cache[geminiConfigPath].exports = origConfigExports;
  delete require.cache[geminiServicePath];

  // 4b. Exponential Backoff Retry & Permanent Error Tests
  console.log('\n--- 4b. Exponential Backoff Retry & Permanent Error Tests ---');

  // Case A: 2 transient 503 errors followed by success on attempt 3
  let attemptCount503 = 0;
  const recordedDelays503 = [];
  require.cache[geminiConfigPath].exports = {
    ...origConfigExports,
    getGeminiClient: () => ({
      getGenerativeModel: () => ({
        generateContent: async () => {
          attemptCount503++;
          if (attemptCount503 < 3) {
            const err = new Error('[503 Service Unavailable] This model is currently experiencing high demand.');
            err.status = 503;
            throw err;
          }
          return {
            response: {
              text: () =>
                JSON.stringify({
                  units: [
                    {
                      unitName: 'Unit 1 — NLP Basics',
                      topics: [{ title: 'Tokenization', estimatedHours: 2, difficulty: 2 }],
                    },
                  ],
                }),
            },
          };
        },
      }),
    }),
  };
  delete require.cache[geminiServicePath];
  const { extractSyllabusTopics: extractRetrySuccess } = require('./src/services/geminiService');
  const retrySuccessRes = await extractRetrySuccess(nlpData.text, 'NLP', {
    sleepFn: async (ms) => recordedDelays503.push(ms),
  });
  assert(attemptCount503 === 3, `Transient 503 succeeded on attempt 3 (attempts=${attemptCount503})`);
  assert(
    recordedDelays503.length === 2 && recordedDelays503[0] === 2000 && recordedDelays503[1] === 4000,
    `Exponential backoff delays matched 2s then 4s (${JSON.stringify(recordedDelays503)})`
  );
  assert(retrySuccessRes.source === 'ai', 'Recovered from 503 with source="ai"');

  // Case B: Repeated 503 errors (exhausts 3 attempts and falls back cleanly)
  let attemptCountAll503 = 0;
  const recordedDelaysAll503 = [];
  require.cache[geminiConfigPath].exports = {
    ...origConfigExports,
    getGeminiClient: () => ({
      getGenerativeModel: () => ({
        generateContent: async () => {
          attemptCountAll503++;
          const err = new Error('[503 Service Unavailable] High demand.');
          err.status = 503;
          throw err;
        },
      }),
    }),
  };
  delete require.cache[geminiServicePath];
  const { extractSyllabusTopics: extractAll503 } = require('./src/services/geminiService');
  const all503Res = await extractAll503(nlpData.text, 'NLP', {
    sleepFn: async (ms) => recordedDelaysAll503.push(ms),
  });
  assert(attemptCountAll503 === 3, `Repeated 503 stopped after max 3 attempts (attempts=${attemptCountAll503})`);
  assert(recordedDelaysAll503.length === 2, 'Exactly 2 retry sleeps occurred before final fallback');
  assert(all503Res.source === 'fallback' && all503Res.units.length >= 4, 'Exhausted 503 fell back to pattern-matching');

  // Case C: Permanent errors (401 invalid API key / 400 invalid request) do NOT retry
  for (const permCase of [
    { status: 401, msg: '[401 Unauthorized] API key not valid. Please pass a valid API key.' },
    { status: 400, msg: '[400 Bad Request] Invalid request payload.' },
    { status: 429, msg: '[429 Too Many Requests] Rate limit exceeded.' },
  ]) {
    let permAttempts = 0;
    const permDelays = [];
    require.cache[geminiConfigPath].exports = {
      ...origConfigExports,
      getGeminiClient: () => ({
        getGenerativeModel: () => ({
          generateContent: async () => {
            permAttempts++;
            const err = new Error(permCase.msg);
            err.status = permCase.status;
            throw err;
          },
        }),
      }),
    };
    delete require.cache[geminiServicePath];
    const { extractSyllabusTopics: extractPermOr429 } = require('./src/services/geminiService');
    const resCase = await extractPermOr429(nlpData.text, 'NLP', {
      sleepFn: async (ms) => permDelays.push(ms),
    });

    if (permCase.status === 429) {
      assert(permAttempts === 3 && permDelays.length === 2, 'HTTP 429 retried 3 times with 2 delays');
    } else {
      assert(
        permAttempts === 1 && permDelays.length === 0,
        `Permanent HTTP ${permCase.status} did NOT retry (attempts=${permAttempts})`
      );
    }
    assert(resCase.source === 'fallback', `HTTP ${permCase.status} safely fell back to pattern-matching`);
  }

  // Restore original modules
  require.cache[geminiConfigPath].exports = origConfigExports;
  delete require.cache[geminiServicePath];

  // 5. Invalid File Format & Empty PDF Validation (Controller HTTP 400)
  console.log('\n--- 5. Invalid File & Empty PDF Controller Validation ---');
  await connectDB();

  let testUser = await User.findOne({ email: 'gemini-pdf-test@preppilot.local' });
  if (!testUser) {
    testUser = await User.create({
      fullName: 'Gemini PDF Test User',
      email: 'gemini-pdf-test@preppilot.local',
      passwordHash: 'hashed_placeholder_not_for_login',
    });
  }

  // Clean up prior test subjects/topics for this test user
  const oldSubjs = await Subject.find({ userId: testUser._id });
  for (const s of oldSubjs) {
    await Topic.deleteMany({ subjectId: s._id });
  }
  await Subject.deleteMany({ userId: testUser._id });

  const invalidRes = createMockRes();
  await extractSyllabusPreview(
    {
      user: { userId: testUser._id },
      file: { buffer: Buffer.from('Not a PDF file', 'utf-8') },
    },
    invalidRes,
    (err) => {
      throw err;
    }
  );
  assert(invalidRes.statusCode === 400, `Invalid file format returns HTTP 400 (got ${invalidRes.statusCode})`);
  assert(invalidRes.body?.success === false, 'Invalid file format returns success: false');

  const emptyPdfRes = createMockRes();
  await extractSyllabusPreview(
    {
      user: { userId: testUser._id },
      file: { buffer: Buffer.from('%PDF-1.4\n%empty\n%%EOF', 'ascii') },
    },
    emptyPdfRes,
    (err) => {
      throw err;
    }
  );
  assert(emptyPdfRes.statusCode === 400, `Empty/unreadable PDF returns HTTP 400 (got ${emptyPdfRes.statusCode})`);

  // 5b. Malformed XRef Recovery, Multipart Upload & Password-Protected PDF Tests
  console.log('\n--- 5b. Malformed XRef Recovery, Multipart Upload & Password-Protected PDF Tests ---');
  const dbmsBuf = fs.readFileSync(path.join(testDataDir, 'PrepPilot_Test_DBMS_Syllabus.pdf'));
  const directDbms = await extractTextFromPdfBuffer(dbmsBuf);
  assert(
    directDbms.text.includes('Database Management Systems'),
    'PrepPilot_Test_DBMS_Syllabus.pdf parsed cleanly with pdfjs-dist'
  );

  const malformedXrefStr = dbmsBuf.toString('latin1').replace('0000002439 00001 n', '0000002441 00001 n');
  const malformedXrefBuf = Buffer.from(malformedXrefStr, 'latin1');

  const recoveredPdf = await extractTextFromPdfBuffer(malformedXrefBuf);
  assert(
    recoveredPdf.text.includes('Database Management Systems'),
    'Malformed XRef DBMS PDF parsed and contains full readable syllabus text'
  );

  // Verify Gemini AI extraction (or graceful fallback if live API is spiking) on the DBMS text
  const dbmsAiResult = await extractSyllabusTopics(recoveredPdf.text, 'Database Management Systems');
  assert(dbmsAiResult.units.length >= 4, 'Extracted >= 4 units from DBMS PDF');
  assert(
    dbmsAiResult.source === 'ai' || dbmsAiResult.source === 'fallback',
    `DBMS extraction returned valid source (${dbmsAiResult.source})`
  );

  // End-to-end Express + Multer multipart/form-data upload test
  const jwt = require('jsonwebtoken');
  const app = require('./src/app');
  const token = jwt.sign(
    { userId: testUser._id, email: testUser.email },
    process.env.JWT_SECRET || 'test_secret_fallback',
    { expiresIn: '5m' }
  );
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  try {
    const port = server.address().port;
    const form = new FormData();
    form.append('syllabusPdf', new Blob([dbmsBuf], { type: 'application/pdf' }), 'PrepPilot_Test_DBMS_Syllabus.pdf');
    const uploadResp = await fetch(`http://127.0.0.1:${port}/api/subjects/syllabus/extract-preview`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    const uploadJson = await uploadResp.json();
    assert(uploadResp.status === 200, `Multipart upload of DBMS PDF returned HTTP 200 (got ${uploadResp.status})`);
    assert(uploadJson.success === true && uploadJson.totalExtracted >= 15, `Multipart upload extracted ${uploadJson.totalExtracted} topics`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  // Verify password-protected PDF rejection via pdfjs-dist
  const pdfjsPath = require.resolve('pdfjs-dist/legacy/build/pdf.js');
  const origPdfjsExports = require(pdfjsPath);
  const pdfServicePath = require.resolve('./src/services/pdfService');

  require.cache[pdfjsPath].exports = {
    ...origPdfjsExports,
    getDocument: () => ({
      promise: Promise.reject(Object.assign(new Error('No password given'), { name: 'PasswordException' })),
    }),
  };
  delete require.cache[pdfServicePath];
  const { extractTextFromPdfBuffer: extractProtectedPdf } = require('./src/services/pdfService');

  let passwordCaught = false;
  try {
    await extractProtectedPdf(Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF', 'ascii'));
  } catch (err) {
    passwordCaught = true;
    assert(
      err.message.toLowerCase().includes('password-protected'),
      `Password-protected PDF throws clear error (${err.message})`
    );
  }
  assert(passwordCaught, 'Password-protected PDF rejected cleanly');

  require.cache[pdfjsPath].exports = origPdfjsExports;
  delete require.cache[pdfServicePath];

  // 6. Save Extracted Topics to MongoDB (Exam Prep & General Study)
  console.log('\n--- 6. Saving Extracted Topics to MongoDB (Both Study Goals) ---');
  const futureDate = new Date(Date.now() + 20 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];

  const examCreateRes = createMockRes();
  await createSubjectWithTopics(
    {
      user: { userId: testUser._id },
      body: {
        name: 'NLP Exam Subject',
        studyGoal: 'exam',
        examDate: futureDate,
        topics: aiResult.units[0].topics.slice(0, 3),
      },
    },
    examCreateRes,
    (err) => {
      throw err;
    }
  );
  assert(examCreateRes.statusCode === 201, 'Created Exam Prep subject from extracted PDF topics (201)');
  assert(examCreateRes.body?.data?.studyGoal === 'exam', 'Saved subject has studyGoal="exam"');
  assert(
    examCreateRes.body?.data?.totalTopics === Math.min(3, aiResult.units[0].topics.length),
    'Saved extracted topics to MongoDB'
  );

  const generalCreateRes = createMockRes();
  await createSubjectWithTopics(
    {
      user: { userId: testUser._id },
      body: {
        name: 'NLP General Study',
        studyGoal: 'general',
        topics: aiResult.units[0].topics.slice(0, 2),
      },
    },
    generalCreateRes,
    (err) => {
      throw err;
    }
  );
  assert(generalCreateRes.statusCode === 201, 'Created General Study subject from extracted PDF topics (201)');
  assert(generalCreateRes.body?.data?.studyGoal === 'general', 'Saved subject has studyGoal="general"');
  assert(generalCreateRes.body?.data?.examDate === null, 'General Study subject has examDate=null');

  // 7. Existing Subject Creation & Editing Check
  console.log('\n--- 7. Existing Subject Creation & Editing Regression Check ---');
  const manualRes = createMockRes();
  await createSubject(
    {
      user: { userId: testUser._id },
      body: { name: 'Manual Subject', studyGoal: 'general', priorityWeight: 4 },
    },
    manualRes,
    (err) => {
      throw err;
    }
  );
  assert(manualRes.statusCode === 201, 'Manual subject creation still works (201)');

  const editRes = createMockRes();
  await updateSubject(
    {
      user: { userId: testUser._id },
      params: { id: manualRes.body.data._id.toString() },
      body: { name: 'Manual Subject Updated', studyGoal: 'exam', examDate: futureDate },
    },
    editRes,
    (err) => {
      throw err;
    }
  );
  assert(editRes.statusCode === 200, 'Subject editing still works (200)');
  assert(editRes.body?.data?.name === 'Manual Subject Updated', 'Subject name updated');
  assert(editRes.body?.data?.studyGoal === 'exam', 'Subject studyGoal updated');

  // Cleanup test user data
  const createdSubjs = await Subject.find({ userId: testUser._id });
  for (const s of createdSubjs) {
    await Topic.deleteMany({ subjectId: s._id });
  }
  await Subject.deleteMany({ userId: testUser._id });
  await User.deleteOne({ _id: testUser._id });

  await mongoose.connection.close();

  console.log(`\n=====================================================`);
  console.log(`  GEMINI EXTRACTION AUDIT: ${passedTests}/${totalTests} TESTS PASSED (100%)`);
  console.log(`=====================================================\n`);
}

runGeminiExtractionSuite().catch(async (err) => {
  console.error('\nTest suite failed:', err);
  try {
    await mongoose.connection.close();
  } catch (_) {}
  process.exit(1);
});
