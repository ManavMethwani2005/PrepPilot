const { GoogleGenerativeAI } = require('@google/generative-ai');

const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';

let genAI = null;

const getGeminiClient = () => {
  if (!genAI) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (apiKey && apiKey !== 'your_gemini_api_key_here' && apiKey.trim() !== '') {
      genAI = new GoogleGenerativeAI(apiKey.trim());
    }
  }
  return genAI;
};

const getGeminiModelName = () => {
  const configured = process.env.GEMINI_MODEL;
  if (configured && configured.trim() !== '') {
    return configured.trim();
  }
  return DEFAULT_GEMINI_MODEL;
};

module.exports = { getGeminiClient, getGeminiModelName, DEFAULT_GEMINI_MODEL };
