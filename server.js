require('dotenv').config();
const { exec } = require('child_process');
const os = require('os');
const express = require('express');
const cors = require('cors');
const fetch = require('node-fetch');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3002;
const API_KEY = process.env.POLLINATIONS_API_KEY;
const POLLINATIONS_URL_PRIMARY = process.env.POLLINATIONS_URL_PRIMARY || 'https://gen.pollinations.ai/image/{prompt}';
const POLLINATIONS_URL_SECONDARY = process.env.POLLINATIONS_URL_SECONDARY || 'https://image.pollinations.ai/prompt/{prompt}';
const SHOULD_OPEN_BROWSER = process.env.NODE_ENV !== 'production';
const APP_ROOT = __dirname;

function getLocalIpv4Addresses() {
  const networks = os.networkInterfaces();
  const addresses = [];

  for (const interfaceEntries of Object.values(networks)) {
    for (const entry of interfaceEntries || []) {
      if (entry && entry.family === 'IPv4' && !entry.internal) {
        addresses.push(entry.address);
      }
    }
  }

  return Array.from(new Set(addresses));
}

function getPreferredAppUrls(port) {
  const localIps = getLocalIpv4Addresses();
  const urls = [
    `http://localhost:${port}`,
    `http://127.0.0.1:${port}`,
    ...localIps.map(ip => `http://${ip}:${port}`),
  ];

  return Array.from(new Set(urls));
}

app.use(cors());
app.use(express.static(APP_ROOT));

// Middleware for request logging
app.use((req, res, next) => {
  const timestamp = new Date().toISOString();
  console.log(`[${timestamp}] ${req.method} ${req.path}`);
  next();
});

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, port: PORT, timestamp: new Date().toISOString() });
});

app.get('/api/connection-info', (_req, res) => {
  const urls = getPreferredAppUrls(PORT);
  res.json({
    ok: true,
    port: PORT,
    urls,
    preferredUrl: urls.find(url => !url.includes('localhost') && !url.includes('127.0.0.1')) || urls[0],
    timestamp: new Date().toISOString(),
  });
});

app.get('/', (_req, res) => {
  res.sendFile(path.join(APP_ROOT, 'index.html'));
});

function openAppInBrowser(url) {
  const commands = {
    win32: `start "" "${url}"`,
    darwin: `open "${url}"`,
    linux: `xdg-open "${url}"`,
  };
  const command = commands[process.platform];

  if (!command) return;

  exec(command, error => {
    if (error) {
      console.warn(`Could not open browser automatically: ${error.message}`);
    }
  });
}

async function fetchImageFromPollinations(params) {
  const { prompt, width, height, model, seed, nologo, enhance, negative } = params;
  const encodedPrompt = encodeURIComponent(prompt);
  const query = new URLSearchParams({
    width,
    height,
    model,
    nologo,
    enhance,
  });

  if (seed) query.set('seed', seed);
  if (negative) query.set('negative', negative);
  if (API_KEY) query.set('key', API_KEY);

  const headers = API_KEY ? { Authorization: `Bearer ${API_KEY}` } : {};
  const candidateTemplates = [POLLINATIONS_URL_PRIMARY, POLLINATIONS_URL_SECONDARY]
    .filter(Boolean);
  const candidates = [
    ...candidateTemplates.map(template =>
      `${template.replace('{prompt}', encodedPrompt)}?${query.toString()}`
    ),
  ];
  const failures = [];

  for (const url of candidates) {
    const upstream = await fetch(url, { headers });
    const contentType = upstream.headers.get('content-type') || '';
    if (upstream.ok && contentType.startsWith('image/')) {
      return { upstream, url };
    }

    let details = '';
    try {
      details = (await upstream.text()).slice(0, 200);
    } catch (_err) {
      details = '';
    }

    failures.push({
      status: upstream.status,
      url,
      details,
      contentType,
    });
  }

  const error = new Error('Pollinations image request failed');
  error.failures = failures;
  throw error;
}

app.get('/api/generate', async (req, res) => {
  const requestId = Math.random().toString(36).substr(2, 9);
  const timestamp = new Date().toISOString();
  const { prompt, width = '1024', height = '1024', model = 'flux', seed, nologo = 'true', enhance = 'true', negative } = req.query;

  console.log(`[${timestamp}] [${requestId}] Generate request: prompt="${String(prompt).substring(0, 50)}..."`);

  if (!prompt) {
    console.warn(`[${timestamp}] [${requestId}] Error: Missing prompt`);
    return res.status(400).json({ error: 'prompt is required' });
  }
  if (!API_KEY) {
    console.error(`[${timestamp}] [${requestId}] Error: API key not configured`);
    return res.status(500).json({ error: 'API key not configured on server' });
  }

  try {
    const { upstream, url } = await fetchImageFromPollinations({
      prompt,
      width,
      height,
      model,
      seed,
      nologo,
      enhance,
      negative,
    });

    console.log(`[${timestamp}] [${requestId}] Success: Image fetched from ${url}`);
    res.setHeader('Content-Type', upstream.headers.get('content-type') || 'image/jpeg');
    res.setHeader('X-Upstream-Url', url);
    upstream.body.pipe(res);
  } catch (err) {
    console.error(`[${timestamp}] [${requestId}] Error: ${err.message}`);
    const failures = Array.isArray(err.failures) ? err.failures : [];
    const summary = failures.length
      ? failures.map(item => `${item.status} from ${item.url}${item.details ? `: ${item.details}` : ''}`).join(' | ')
      : (err.message || 'Failed to fetch image');
    res.status(502).json({ error: summary });
  }
});

const server = app.listen(PORT, '0.0.0.0', () => {
  const [appUrl, fallbackUrl] = getPreferredAppUrls(PORT);
  console.log(`VISIO backend running at ${appUrl}`);
  if (fallbackUrl && fallbackUrl !== appUrl) {
    console.log(`VISIO alternate URL: ${fallbackUrl}`);
  }
  console.log(`[${new Date().toISOString()}] Backend started successfully`);
  console.log(`[${new Date().toISOString()}] API Key configured: ${API_KEY ? 'Yes' : 'No'}`);
  console.log(`[${new Date().toISOString()}] Listening on 0.0.0.0:${PORT}`);
  if (SHOULD_OPEN_BROWSER) {
    setTimeout(() => openAppInBrowser(fallbackUrl || appUrl), 400);
  }
});

server.keepAliveTimeout = 75 * 1000;
server.headersTimeout = 80 * 1000;

// Handle graceful shutdown
process.on('SIGTERM', () => {
  console.log('[SIGTERM] Graceful shutdown initiated');
  server.close(() => {
    console.log('Server closed');
    process.exit(0);
  });
});

process.on('SIGINT', () => {
  console.log('[SIGINT] Graceful shutdown initiated');
  server.close(() => {
    console.log('Server closed');
    process.exit(0);
  });
});

// Handle uncaught errors
process.on('uncaughtException', (err) => {
  console.error('[ERROR] Uncaught Exception:', err);
  process.exit(1);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('[ERROR] Unhandled Rejection at:', promise, 'reason:', reason);
});
