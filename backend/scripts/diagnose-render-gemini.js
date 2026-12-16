/**
 * Read-only diagnostic script for investigating Gemini API location/network behavior
 * locally or on Render:
 *   node scripts/diagnose-render-gemini.js
 *
 * Reuses backend/src/config/gemini.js configuration and environment variable names
 * (GEMINI_API_KEY, GEMINI_MODEL) without modifying production files or printing secrets.
 */
require('dotenv').config({ quiet: true });
const dns = require('dns').promises;
const https = require('https');
const { getGeminiClient, getGeminiModelName } = require('../src/config/gemini');

const sanitizeMessage = (msg = '') =>
  String(msg).replace(/([?&]key=)[^&\s"']+/gi, '$1[REDACTED]');

const fetchJsonWithTimeout = (url, timeoutMs = 8000) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { signal: controller.signal })
    .then(async (res) => {
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch (_) {}
      return { status: res.status, json, text };
    })
    .finally(() => clearTimeout(timer));
};

const postGenerateContentWithFamily = (hostname, path, bodyObj, family) =>
  new Promise((resolve) => {
    const payload = JSON.stringify(bodyObj);
    const req = https.request(
      {
        hostname,
        port: 443,
        path,
        method: 'POST',
        family,
        timeout: 10000,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => (raw += chunk));
        res.on('end', () => {
          let parsed = null;
          try {
            parsed = JSON.parse(raw);
          } catch (_) {}
          resolve({
            status: res.statusCode,
            errorStatus: parsed?.error?.status || null,
            errorMessage: parsed?.error?.message ? sanitizeMessage(parsed.error.message) : null,
            hasCandidates: Array.isArray(parsed?.candidates) && parsed.candidates.length > 0,
          });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('Request timed out'));
    });
    req.on('error', (err) => {
      resolve({
        status: null,
        errorStatus: 'NETWORK_ERROR',
        errorMessage: sanitizeMessage(err.message),
        hasCandidates: false,
      });
    });

    req.write(payload);
    req.end();
  });

async function runDiagnostic() {
  const modelName = getGeminiModelName();
  const geminiClient = getGeminiClient();

  const report = {
    timestamp: new Date().toISOString(),
    nodeVersion: process.version,
    renderRegionEnv: process.env.RENDER_REGION || process.env.REGION || 'not_set',
    outboundIpv4: null,
    ipv6Available: false,
    outboundIpv6: null,
    geolocation: null,
    geminiDns: null,
    geminiModel: modelName,
    geminiKeyConfigured: Boolean(geminiClient),
    geminiDefaultRouting: null,
    geminiForcedIpv4: null,
    geminiForcedIpv6: null,
  };

  // 1. Outbound public IPv4
  try {
    const r4 = await fetchJsonWithTimeout('https://api4.ipify.org?format=json');
    report.outboundIpv4 = r4.json?.ip || r4.text?.trim() || null;
  } catch (e) {
    report.outboundIpv4 = `unavailable (${sanitizeMessage(e.message)})`;
  }

  // 2. IPv6 availability (non-fatal if unavailable)
  try {
    const r6 = await fetchJsonWithTimeout('https://api6.ipify.org?format=json', 5000);
    const ip6 = r6.json?.ip || r6.text?.trim() || null;
    if (ip6 && ip6.includes(':')) {
      report.ipv6Available = true;
      report.outboundIpv6 = ip6;
    } else {
      report.ipv6Available = false;
      report.outboundIpv6 = 'unavailable (IPv4-only response)';
    }
  } catch (e) {
    report.ipv6Available = false;
    report.outboundIpv6 = `unavailable (${sanitizeMessage(e.message)})`;
  }

  // 3. IP geolocation & ASN
  try {
    const geo = await fetchJsonWithTimeout('https://ipinfo.io/json');
    if (geo.json && !geo.json.error) {
      report.geolocation = {
        ip: geo.json.ip,
        city: geo.json.city,
        region: geo.json.region,
        country: geo.json.country,
        asnOrg: geo.json.org,
        timezone: geo.json.timezone,
      };
    } else {
      const fallbackGeo = await fetchJsonWithTimeout('https://ipwho.is/');
      report.geolocation = fallbackGeo.json
        ? {
            ip: fallbackGeo.json.ip,
            city: fallbackGeo.json.city,
            region: fallbackGeo.json.region,
            country: fallbackGeo.json.country_code,
            asnOrg: fallbackGeo.json.connection?.org || fallbackGeo.json.connection?.isp,
          }
        : { error: 'geolocation lookup failed' };
    }
  } catch (e) {
    report.geolocation = { error: sanitizeMessage(e.message) };
  }

  // 4. DNS resolution for generativelanguage.googleapis.com
  try {
    const records = await dns.lookup('generativelanguage.googleapis.com', { all: true });
    report.geminiDns = records.map((r) => ({ address: r.address, family: `IPv${r.family}` }));
  } catch (e) {
    report.geminiDns = { error: sanitizeMessage(e.message) };
  }

  // 5. Gemini generateContent checks (default routing, forced IPv4, and IPv6 if available)
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (geminiClient && apiKey) {
    const apiPath = `/v1beta/models/${encodeURIComponent(modelName)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const body = {
      contents: [{ parts: [{ text: 'Reply with OK' }] }],
      generationConfig: { maxOutputTokens: 10, temperature: 0 },
    };

    report.geminiDefaultRouting = await postGenerateContentWithFamily(
      'generativelanguage.googleapis.com',
      apiPath,
      body,
      0
    );
    report.geminiForcedIpv4 = await postGenerateContentWithFamily(
      'generativelanguage.googleapis.com',
      apiPath,
      body,
      4
    );
    report.geminiForcedIpv6 = await postGenerateContentWithFamily(
      'generativelanguage.googleapis.com',
      apiPath,
      body,
      6
    );
  } else {
    report.geminiDefaultRouting = { skipped: 'GEMINI_API_KEY is not configured' };
    report.geminiForcedIpv4 = { skipped: 'GEMINI_API_KEY is not configured' };
    report.geminiForcedIpv6 = { skipped: 'GEMINI_API_KEY is not configured' };
  }

  console.log('\n=== PrepPilot Render Gemini Diagnostic Report ===');
  console.log(JSON.stringify(report, null, 2));
  console.log('=================================================\n');
}

runDiagnostic().catch((err) => {
  console.error('Diagnostic failed:', sanitizeMessage(err.message));
  process.exit(1);
});
