const { getGeminiClient, getGeminiModelName } = require('../config/gemini');

const TRANSIENT_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);
const PERMANENT_HTTP_STATUSES = new Set([400, 401, 403, 404]);
const DEFAULT_MAX_RETRY_ATTEMPTS = 3;
const DEFAULT_RETRY_BASE_DELAY_MS = 2000;

const sanitizeGeminiLogMessage = (msg = '') =>
  String(msg).replace(/([?&]key=)[^&\s"']+/gi, '$1[REDACTED]');

const extractHttpStatus = (error) => {
  const direct = Number(error?.status ?? error?.statusCode ?? error?.response?.status);
  if (Number.isInteger(direct) && direct >= 100 && direct <= 599) {
    return direct;
  }
  const msg = String(error?.message || '');
  const bracketMatch = /\[(\d{3})\b/.exec(msg);
  if (bracketMatch) return Number(bracketMatch[1]);
  const httpMatch = /\bHTTP\s+(\d{3})\b/i.exec(msg);
  if (httpMatch) return Number(httpMatch[1]);
  return null;
};

const isTransientGeminiError = (error) => {
  const status = extractHttpStatus(error);
  if (status !== null) {
    if (PERMANENT_HTTP_STATUSES.has(status)) return false;
    if (TRANSIENT_HTTP_STATUSES.has(status)) return true;
  }

  const msg = String(error?.message || '').toLowerCase();
  if (
    msg.includes('api_key_invalid') ||
    msg.includes('api key not valid') ||
    msg.includes('invalid api key') ||
    msg.includes('permission denied') ||
    msg.includes('unauthorized') ||
    msg.includes('forbidden') ||
    msg.includes('user location is not supported')
  ) {
    return false;
  }

  const code = String(error?.code || '').toUpperCase();
  if (['ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN', 'ECONNREFUSED'].includes(code)) {
    return true;
  }

  return (
    msg.includes('high demand') ||
    msg.includes('temporarily unavailable') ||
    msg.includes('service unavailable') ||
    msg.includes('rate limit') ||
    msg.includes('timed out')
  );
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Generates personalized strategic advice for a generated study plan.
 * Cost-effective: Uses configured Gemini Flash model (GEMINI_MODEL), strictly capped token count, and robust fallback templates.
 */
const generatePlanAdvice = async ({ totalSessions, totalHours, subjectSummaries, preferences }) => {
  const fallbackAdvice = {
    summary: `Structured ${totalHours} hours across ${totalSessions} sessions aligned with your exam dates and peak energy hours.`,
    strategicTip: `Tackle your highest-difficulty chapters early in your ${preferences?.preferredPeriod?.toLowerCase() || 'morning'} sessions. Follow the 50/10 Pomodoro cadence to avoid cognitive fatigue before exams.`,
  };

  const client = getGeminiClient();
  if (!client) {
    console.log('[Gemini Service]: API key not configured. Using rule-based fallback advice.');
    return fallbackAdvice;
  }

  try {
    const model = client.getGenerativeModel({
      model: getGeminiModelName(),
      generationConfig: {
        maxOutputTokens: 200,
        temperature: 0.7,
      },
    });

    const prompt = `You are an expert academic study strategist.
A student has a generated study timetable with these metrics:
- Total Scheduled Hours: ${totalHours} hrs over ${totalSessions} sessions
- Preferred Study Period: ${preferences?.preferredPeriod || 'Morning'}
- Subjects Breakdown: ${JSON.stringify(subjectSummaries)}

Provide a concise, encouraging study plan summary and one specific high-impact strategic tip.
Return ONLY valid raw JSON without markdown code blocks, using this exact format:
{"summary": "2 sentences summarizing the study roadmap", "strategicTip": "1 actionable technique recommendation (e.g., active recall, Feynman technique)"}`;

    const result = await model.generateContent(prompt);
    const response = await result.response;
    const text = response.text().trim();

    // Clean any accidental markdown quotes
    const cleanedText = text.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
    const parsed = JSON.parse(cleanedText);

    return {
      summary: parsed.summary || fallbackAdvice.summary,
      strategicTip: parsed.strategicTip || fallbackAdvice.strategicTip,
    };
  } catch (error) {
    console.warn(`[Gemini Service Warning]: ${error.message}. Returning fallback advice.`);
    return fallbackAdvice;
  }
};

/**
 * Generates a brief study technique advice for an individual topic on demand
 */
const getTopicStudyTip = async (topicTitle, difficulty) => {
  const fallbackTip = `Use active recall: Read a sub-section of "${topicTitle}", close your notes, and write down the key concepts from memory.`;
  const client = getGeminiClient();
  if (!client) return fallbackTip;

  try {
    const model = client.getGenerativeModel({
      model: getGeminiModelName(),
      generationConfig: { maxOutputTokens: 80, temperature: 0.6 },
    });

    const prompt = `Give a 1-sentence actionable study tip for mastering the topic: "${topicTitle}" (Difficulty: ${difficulty}/5). Focus on memory retention or problem solving. No greetings.`;
    const result = await model.generateContent(prompt);
    return result.response.text().trim() || fallbackTip;
  } catch (error) {
    return fallbackTip;
  }
};

/**
 * Deterministic regex-based syllabus extraction fallback
 * Deterministic regex-based syllabus extraction fallback
 * Used when Gemini API is unconfigured, rate-limited, or unavailable.
 */
const fallbackExtractSyllabus = (text, subjectName = 'Course') => {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const units = [];
  let currentUnit = null;
  let nextIsTopic = false;

  const unitRegex = /^(?:unit|module|chapter|section|part|week|lecture|lesson|block|theme)\s*(\d+|[ivxlcdm]+)?[\s:\-—\.]*(.*)/i;
  const sectionHeaderRegex = /^(?:topics|important\s*\/\s*exam\s*focus|curriculum|syllabus|course\s*outline|contents|course\s*content)[\s:\-—\.]*$/i;

  // Supports Unicode bullets, hyphens, en/em dashes, and arrows
  const bulletRegex = /^[\u2022\u2023\u2043\u2219\u25cb\u25cf\u25aa\u25ab\u25b8\u25ba\uf0a7\uf0b7\uf0d8•*—–>~o\-]\s*(.+)/;
  const numberRegex = /^(\(?\d+(?:\.\d+)*\)?|[a-gA-G]\)|\(?[a-gA-G]\.|\(?[ivxlcdmIVXLCDM]+\)?)\s*[\.\-—\)]?\s+(.+)/;

  const ensureUnit = (name) => {
    if (!currentUnit) {
      const cleanName = name || `${subjectName} Core Topics`;
      currentUnit = { unitName: cleanName, title: cleanName, topics: [] };
      units.push(currentUnit);
    }
    return currentUnit;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Skip pagination, single digit lines, or generic syllabus title lines
    if (/^page\s*\d+(\s*(of|\/)\s*\d+)?$/i.test(line) || /^\d+$/.test(line)) continue;
    if (/^(course\s*(syllabus|outline)|sample\s*(syllabus|notes)|syllabus)$/i.test(line)) continue;

    // Single-character bullet indicator on its own line
    if (['•', '-', '*', '—', '–', '\u2022'].includes(line)) {
      nextIsTopic = true;
      continue;
    }

    if (unitRegex.test(line) || sectionHeaderRegex.test(line)) {
      const cleanUnitName = line.replace(/[:\-—\.\s]+$/, '').trim();
      currentUnit = { unitName: cleanUnitName, title: cleanUnitName, topics: [] };
      units.push(currentUnit);
      nextIsTopic = false;
      continue;
    }

    let topicCandidate = '';
    if (nextIsTopic) {
      topicCandidate = line;
      nextIsTopic = false;
    } else if (bulletRegex.test(line)) {
      topicCandidate = line.replace(bulletRegex, '$1').trim();
    } else if (numberRegex.test(line)) {
      topicCandidate = line.replace(numberRegex, '$2').trim();
    } else if (currentUnit && line.length >= 4 && line.length <= 120 && !line.toLowerCase().includes('sample syllabus') && !line.toLowerCase().includes('sample notes')) {
      // Lines under a unit without explicit bullets
      topicCandidate = line;
    } else if (!currentUnit && line.length >= 4 && line.length <= 100 && !/syllabus/i.test(line)) {
      // Plain lines before any unit header
      topicCandidate = line;
    }

    if (
      topicCandidate &&
      topicCandidate.length >= 2 &&
      !topicCandidate.toLowerCase().includes('sample syllabus') &&
      !topicCandidate.toLowerCase().includes('sample notes')
    ) {
      ensureUnit();

      // Check if candidate contains semicolon-separated items
      if (topicCandidate.includes(';')) {
        const subParts = topicCandidate.split(';').map((p) => p.trim()).filter((p) => p.length >= 2);
        if (subParts.length > 1 && subParts.length <= 5) {
          for (const sp of subParts) {
            currentUnit.topics.push({
              title: sp.slice(0, 100).trim(),
              estimatedHours: 2,
              difficulty: 3,
            });
          }
          continue;
        }
      }

      currentUnit.topics.push({
        title: topicCandidate.slice(0, 100).trim(),
        estimatedHours: 2,
        difficulty: 3,
      });
    }
  }

  // Ensure dual naming compatibility (unitName and title) on all units
  units.forEach((u) => {
    if (!u.title) u.title = u.unitName;
    if (!u.unitName) u.unitName = u.title;
  });

  const validUnits = units.filter((u) => u.topics && u.topics.length > 0);
  if (validUnits.length === 0) {
    throw new Error(
      'Could not identify structured chapters or topics from the syllabus text. Please check the PDF content or add topics manually.'
    );
  }

  return validUnits;
};

/**
 * Extracts structured units and topics from syllabus text using the configured Gemini Flash model.
 * Falls back to deterministic pattern-matching if Gemini is unavailable or quota is exceeded.
 *
 * @param {string} syllabusText - Plain text extracted from syllabus PDF
 * @param {string} subjectName - Subject title for context
 * @param {Object} [options] - Optional retry configuration
 * @returns {Promise<{ units: Array<{ unitName: string, title: string, topics: Array<{ title: string, estimatedHours: number, difficulty: number }> }>, source: string, model?: string, warning?: string }>}
 */
const extractSyllabusTopics = async (syllabusText, subjectName = 'Course', options = {}) => {
  if (!syllabusText || typeof syllabusText !== 'string' || syllabusText.trim().length < 10) {
    throw new Error('The uploaded PDF appears to be empty or contains too little readable text.');
  }

  const client = getGeminiClient();

  if (!client) {
    console.log('[Gemini Service]: API key not configured. Using deterministic syllabus fallback parser.');
    const fallbackUnits = fallbackExtractSyllabus(syllabusText, subjectName);
    return {
      units: fallbackUnits,
      source: 'fallback',
      warning: 'Gemini AI is not configured. Topics were extracted using PrepPilot pattern-matching.',
    };
  }

  const modelName = getGeminiModelName();
  const maxAttempts = Math.max(1, Number(options.maxAttempts) || DEFAULT_MAX_RETRY_ATTEMPTS);
  const baseDelayMs = options.retryBaseDelayMs !== undefined ? Number(options.retryBaseDelayMs) : DEFAULT_RETRY_BASE_DELAY_MS;
  const sleepFn = typeof options.sleepFn === 'function' ? options.sleepFn : sleep;

  try {
    const model = client.getGenerativeModel({
      model: modelName,
      generationConfig: {
        responseMimeType: 'application/json',
        maxOutputTokens: 4096,
        temperature: 0.2,
      },
    });

    // Truncate to reasonable token limit (approx 25,000 characters)
    const truncatedText = syllabusText.length > 25000 ? syllabusText.slice(0, 25000) : syllabusText;

    const prompt = `You are an academic curriculum parser for PrepPilot, an adaptive AI study planner.
Analyze the following course syllabus text for the subject: "${subjectName}".
Extract the curriculum into structured units/chapters and individual topics.

Rules:
1. Group topics under their respective Unit, Module, Chapter, or Section name (e.g. "Unit 1 — Introduction to NLP", "Unit 2 — Text Representation"). If no unit headers exist, group them under a sensible unit name like "${subjectName} Fundamentals".
2. Under each unit, list the individual study topics.
3. For each topic:
   - "title": Clean, concise topic title (max 80 characters, no bullet points, no unit prefix).
   - "estimatedHours": Realistic study hours (between 1.0 and 4.0, default 2.0).
   - "difficulty": Integer difficulty rating from 1 (Very Easy) to 5 (Very Hard), default 3.
4. Return ONLY a valid JSON object conforming strictly to this JSON schema:
{
  "units": [
    {
      "unitName": "Unit 1 — Name",
      "topics": [
        {
          "title": "Topic title",
          "estimatedHours": 2,
          "difficulty": 3
        }
      ]
    }
  ]
}

Syllabus Text:
${truncatedText}`;

    let result;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        result = await model.generateContent(prompt);
        break;
      } catch (attemptErr) {
        const status = extractHttpStatus(attemptErr);
        const safeMsg = sanitizeGeminiLogMessage(attemptErr?.message || 'Unknown error');

        if (!isTransientGeminiError(attemptErr)) {
          console.warn(
            `[Gemini Syllabus Extraction]: Attempt ${attempt}/${maxAttempts} hit non-retryable error (status=${status ?? 'N/A'}): ${safeMsg}`
          );
          throw attemptErr;
        }

        if (attempt >= maxAttempts) {
          console.warn(
            `[Gemini Syllabus Extraction]: Attempt ${attempt}/${maxAttempts} failed (status=${status ?? 'N/A'}). Exhausted all retry attempts.`
          );
          throw attemptErr;
        }

        const delayMs = baseDelayMs * Math.pow(2, attempt - 1);
        console.warn(
          `[Gemini Syllabus Extraction]: Attempt ${attempt}/${maxAttempts} failed (status=${status ?? 'N/A'}). Retrying in ${delayMs}ms...`
        );
        await sleepFn(delayMs);
      }
    }
    const response = await result.response;
    const rawText = (response.text() || '').trim();
    const cleanedJson = rawText.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/```$/i, '').trim();

    if (!cleanedJson) {
      throw new Error('Gemini returned an empty response.');
    }

    const parsed = JSON.parse(cleanedJson);
    const rawUnits = Array.isArray(parsed) ? parsed : parsed?.units;

    if (!Array.isArray(rawUnits) || rawUnits.length === 0) {
      throw new Error('Gemini returned an invalid units structure.');
    }

    // Sanitize and validate extracted units
    const sanitizedUnits = rawUnits
      .map((unit) => {
        const unitName = (unit?.unitName || unit?.title || 'Core Topics').toString().trim();
        const validTopics = (Array.isArray(unit?.topics) ? unit.topics : [])
          .map((t) => {
            const rawTitle = typeof t === 'string' ? t : t?.title || t?.name || '';
            const title = rawTitle.toString().trim().replace(/^[\u2022•\-\*—]\s*/, '');
            if (!title || title.length < 2) return null;
            return {
              title: title.slice(0, 100),
              estimatedHours: Math.min(10, Math.max(0.5, Number(t?.estimatedHours) || 2)),
              difficulty: Math.min(5, Math.max(1, Math.round(Number(t?.difficulty) || 3))),
            };
          })
          .filter(Boolean);

        return {
          unitName,
          title: unitName,
          topics: validTopics,
        };
      })
      .filter((u) => u.topics.length > 0);

    if (sanitizedUnits.length === 0) {
      throw new Error('No valid topics parsed from Gemini output.');
    }

    return {
      units: sanitizedUnits,
      source: 'ai',
      model: modelName,
    };
  } catch (error) {
    const status = extractHttpStatus(error);
    console.warn(
      `[Gemini Syllabus Extraction Error]: ${sanitizeGeminiLogMessage(error.message)} (status=${status ?? 'N/A'}). Falling back to pattern-matching parser.`
    );
    const fallbackUnits = fallbackExtractSyllabus(syllabusText, subjectName);
    return {
      units: fallbackUnits,
      source: 'fallback',
      warning: 'Gemini AI extraction was unavailable for this request. Topics were extracted using pattern-matching.',
    };
  }
};

module.exports = {
  generatePlanAdvice,
  getTopicStudyTip,
  extractSyllabusTopics,
  fallbackExtractSyllabus,
  extractHttpStatus,
  isTransientGeminiError,
};

