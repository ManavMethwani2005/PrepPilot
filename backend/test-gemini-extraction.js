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
    assert(aiResult.source === 'ai', `Live Gemini extraction succeeded with source="ai" (model=${aiResult.model})`);
    assert(!aiResult.warning, 'No fallback warning emitted on successful Gemini AI extraction');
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

  // Verify Gemini AI extraction succeeds on the DBMS text
  const dbmsAiResult = await extractSyllabusTopics(recoveredPdf.text, 'Database Management Systems');
  assert(dbmsAiResult.units.length >= 4, 'Extracted >= 4 units from DBMS PDF');
  if (process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim() !== '') {
    assert(dbmsAiResult.source === 'ai', 'Gemini AI extraction succeeded on DBMS PDF');
  }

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
