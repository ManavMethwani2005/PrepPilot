const pdfParse = require('pdf-parse');

const XREF_ERROR_PATTERN = /bad xref|xref|startxref|inconsistent generation/i;
const PASSWORD_ERROR_PATTERN = /password|encrypted/i;

/**
 * Prepares a recovery buffer that forces pdf.js to fall back to its full-file
 * object indexer (indexObjects) when the PDF's XRef table has shifted or invalid offsets.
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
 * Extracts plain text from an in-memory PDF Buffer.
 * Never writes to disk. Recovers from malformed XRef tables when safe, and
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
    data = await pdfParse(buffer);
  } catch (parseErr) {
    if (isPasswordError(parseErr)) {
      throw new Error('This PDF is password-protected or encrypted. Please remove the password and try again.');
    }

    if (XREF_ERROR_PATTERN.test(parseErr?.message || '')) {
      const recoveryBuffer = buildXrefRecoveryBuffer(buffer);
      if (recoveryBuffer) {
        try {
          console.warn(`[PDF Recovery]: Attempting XRef object-index recovery after error: ${parseErr.message}`);
          data = await pdfParse(recoveryBuffer);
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
    numPages: data.numpages || 1,
    recoveredXref,
  };
};

module.exports = { extractTextFromPdfBuffer, buildXrefRecoveryBuffer };
