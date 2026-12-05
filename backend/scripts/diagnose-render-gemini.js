/**
 * One-time diagnostic script for Render Shell:
 *   node scripts/diagnose-render-gemini.js
 *
 * Inspects outbound IPv4, IPv6, geolocation/ASN, DNS resolution for Gemini,
 * and runs a minimal generateContent check (default + forced IPv4).
 * Never prints API keys, secrets, or credentials.
 */
require('dotenv').config();
const dns = require('dns').promises;
const https = require('https');
const { getGeminiModelName } = require('../src/config/gemini');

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

const postJsonWithFamily = (hostname, path, bodyObj, family) =>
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
            errorMessage: parsed?.error?.message ? sanitizeMessage(parsed.error.message) : null,
            errorStatus: parsed?.error?.status || null,
            hasCandidates: Array.isArray(parsed?.candidates) && parsed.candidates.length > 0,
          });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('Request timed out'));
    });
    req.on('error', (err) => {
      resolve({ status: null, errorMessage: sanitizeMessage(err.message), errorStatus: 'NETWORK_ERROR', hasCandidates: false });
    });
    req.write(payload);
    req.end();
  });

async function runDiagnostic() {
  const report = {
    timestamp: new Date().toISOString(),
    nodeVersion: process.version,
    renderRegionEnv: process.env.RENDER_REGION || process.env.REGION || 'not_set',
    outboundIpv4: null,
    outboundIpv6: null,
    geolocation: null,
    geminiDns: null,
    geminiModel: getGeminiModelName(),
    geminiKeyConfigured: Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim() !== ''),
    geminiDefaultRouting: null,
    geminiForcedIpv4: null,
    geminiForcedIpv6: null,
  };

  // 1. Outbound IPv4
  try {
    const r4 = await fetchJsonWithTimeout('https://api4.ipify.org?format=json');
    report.outboundIpv4 = r4.json?.ip || r4.text?.trim() || null;
  } catch (e) {
    report.outboundIpv4 = `unavailable (${sanitizeMessage(e.message)})`;
  }

  // 2. Outbound IPv6
  try {
    const r6 = await fetchJsonWithTimeout('https://api6.ipify.org?format=json', 5000);
    report.outboundIpv6 = r6.json?.ip || r6.text?.trim() || null;
  } catch (e) {
    report.outboundIpv6 = `unavailable (${sanitizeMessage(e.message)})`;
  }

  // 3. Geolocation & ASN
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

  // 4. DNS resolution order for generativelanguage.googleapis.com
  try {
    const records = await dns.lookup('generativelanguage.googleapis.com', { all: true });
    report.geminiDns = records.map((r) => ({ address: r.address, family: `IPv${r.family}` }));
  } catch (e) {
    report.geminiDns = { error: sanitizeMessage(e.message) };
  }

  // 5. Minimal Gemini generateContent test (default, forced IPv4, forced IPv6)
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (apiKey) {
    const apiPath = `/v1beta/models/${encodeURIComponent(report.geminiModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const body = {
      contents: [{ parts: [{ text: 'Reply with OK' }] }],
      generationConfig: { maxOutputTokens: 10, temperature: 0 },
    };

    report.geminiDefaultRouting = await postJsonWithFamily('generativelanguage.googleapis.com', apiPath, body, 0);
    report.geminiForcedIpv4 = await postJsonWithFamily('generativelanguage.googleapis.com', apiPath, body, 4);
    report.geminiForcedIpv6 = await postJsonWithFamily('generativelanguage.googleapis.com', apiPath, body, 6);
  }

  console.log(JSON.stringify(report, null, 2));
}

runDiagnostic().catch((err) => {
  console.error('Diagnostic failed:', sanitizeMessage(err.message));
  process.exit(1);
});
