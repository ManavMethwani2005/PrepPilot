const pdfjsLib = require('pdfjs-dist/legacy/build/pdf.js');

const XREF_ERROR_PATTERN = /bad xref|xref|startxref|inconsistent generation/i;
const PASSWORD_ERROR_PATTERN = /password|encrypted/i;

/**
 * Prepares a recovery buffer that forces pdf.js to fall back to its full-file
 * object indexer when a PDF's XRef table has shifted or invalid offsets.
 * Returns null if the buffer does not contain valid PDF object definitions.
 *
 * @param {Buffer} buffer
 * @returns {Buffer|null}
 */
const buildXrefRecoveryBuffer = (buffer) => {
  const raw = buffer.toString('latin1');
  if (!/\b\d+\s+\d+\s+obj\b/.test(raw)) {
    return null;
  }

  const lastStartXref = raw.lastIndexOf('startxref');
  const body = lastStartXref !== -1 ? raw.slice(0, lastStartXref) : raw;
  const repaired = `${body.trimEnd()}\nstartxref\n0\n%%EOF\n`;
  return Buffer.from(repaired, 'latin1');
};

const isPasswordError = (err) =>
  err?.name === 'PasswordException' || PASSWORD_ERROR_PATTERN.test(err?.message || '');

/**
 * Parses a PDF buffer using pdfjs-dist and reconstructs line breaks by Y coordinate.
 *
 * @param {Buffer} buffer
 * @returns {Promise<{ text: string, numPages: number }>}
 */
const parseWithPdfJs = async (buffer) => {
  const loadingTask = pdfjsLib.getDocument({
    data: new Uint8Array(buffer),
    verbosity: 0,
    useWorkerFetch: false,
    isEvalSupported: false,
  });

  let doc;
  try {
    doc = await loadingTask.promise;
    const numPages = doc.numPages || 1;
    const pageTexts = [];

    for (let pageNum = 1; pageNum <= numPages; pageNum++) {
      const page = await doc.getPage(pageNum);
      const textContent = await page.getTextContent({
        normalizeWhitespace: false,
        disableCombineTextItems: false,
      });

      let lastY;
      let pageText = '';
      for (const item of textContent.items || []) {
        const str = item.str || '';
        const y = Array.isArray(item.transform) ? item.transform[5] : undefined;

        if (lastY === undefined || (y !== undefined && Math.abs(lastY - y) < 2)) {
          pageText += str;
        } else {
          pageText += '\n' + str;
        }

        if (item.hasEOL) {
          pageText += '\n';
          lastY = undefined;
        } else if (y !== undefined) {
          lastY = y;
        }
      }

      pageTexts.push(pageText);
    }

    return {
      text: pageTexts.join('\n\n'),
      numPages,
    };
  } finally {
    if (doc && typeof doc.destroy === 'function') {
      try {
        await doc.destroy();
      } catch (_) {}
    }
  }
};

/**
 * Extracts plain text from an in-memory PDF Buffer.
 * Never writes to disk. Uses Mozilla pdfjs-dist with automatic XRef recovery and
 * rejects genuinely corrupted, empty, or password-protected PDFs cleanly.
 *
 * @param {Buffer} buffer - In-memory file buffer from multer
 * @returns {Promise<{ text: string, numPages: number, recoveredXref?: boolean }>}
 */
const extractTextFromPdfBuffer = async (buffer) => {
  if (!buffer || !Buffer.isBuffer(buffer)) {
    throw new Error('Invalid PDF file buffer provided.');
  }

  // Basic PDF magic number header validation (%PDF-)
  const header = buffer.subarray(0, 5).toString('ascii');
  if (!header.startsWith('%PDF-')) {
    throw new Error('The uploaded file is not a valid PDF document.');
  }

  let data;
  let recoveredXref = false;

  try {
    data = await parseWithPdfJs(buffer);
  } catch (parseErr) {
    if (isPasswordError(parseErr)) {
      throw new Error('This PDF is password-protected or encrypted. Please remove the password and try again.');
    }

    if (XREF_ERROR_PATTERN.test(parseErr?.message || '')) {
      const recoveryBuffer = buildXrefRecoveryBuffer(buffer);
      if (recoveryBuffer) {
        try {
          console.warn(`[PDF Recovery]: Attempting XRef object-index recovery after error: ${parseErr.message}`);
          data = await parseWithPdfJs(recoveryBuffer);
          recoveredXref = true;
        } catch (retryErr) {
          if (isPasswordError(retryErr)) {
            throw new Error('This PDF is password-protected or encrypted. Please remove the password and try again.');
          }
          throw new Error(`Failed to parse PDF document: ${retryErr.message || parseErr.message || 'Corrupted file structure'}`);
        }
      } else {
        throw new Error(`Failed to parse PDF document: ${parseErr.message || 'Corrupted file structure'}`);
      }
    } else {
      throw new Error(`Failed to parse PDF document: ${parseErr.message || 'Corrupted file structure'}`);
    }
  }

  const rawText = data?.text || '';
  const cleanedText = rawText
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/^[•\-\*]\s*\n+/gm, '• ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (cleanedText.length < 20) {
    throw new Error(
      'The uploaded PDF appears to be empty or contains scanned images without selectable text. Please upload a PDF with readable text or add topics manually.'
    );
  }

  return {
    text: cleanedText,
    numPages: data.numPages || 1,
    recoveredXref,
  };
};

module.exports = { extractTextFromPdfBuffer, buildXrefRecoveryBuffer };
