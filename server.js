'use strict';

const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '127.0.0.1';
const MAX_BODY_BYTES = 64 * 1024;
const MAX_REQUESTS_PER_MINUTE = 20;
const RATE_WINDOW_MS = 60 * 1000;
const MODEL_OPTIONS = {
  groq: new Set(['openai/gpt-oss-20b', 'llama-3.3-70b-versatile', 'llama-3.1-8b-instant']),
  gemini: new Set(['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-pro-preview', 'gemini-3-flash-preview'])
};
const requestCounts = new Map();
const root = __dirname;

function sendJson(response, status, value) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  response.end(JSON.stringify(value));
}

function isSameOrigin(request) {
  const origin = request.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === request.headers.host;
  } catch {
    return false;
  }
}

function isRateLimited(request) {
  const now = Date.now();
  for (const [address, entry] of requestCounts) {
    if (now - entry.startedAt >= RATE_WINDOW_MS) requestCounts.delete(address);
  }

  const address = request.socket.remoteAddress || 'unknown';
  const entry = requestCounts.get(address);
  if (!entry || now - entry.startedAt >= RATE_WINDOW_MS) {
    requestCounts.set(address, { startedAt: now, count: 1 });
    return false;
  }
  entry.count += 1;
  return entry.count > MAX_REQUESTS_PER_MINUTE;
}

async function readJson(request) {
  const declaredLength = Number(request.headers['content-length'] || 0);
  if (declaredLength > MAX_BODY_BYTES) {
    const error = new Error('Request body is too large.');
    error.status = 413;
    throw error;
  }

  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      const error = new Error('Request body is too large.');
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    const error = new Error('Request body must be valid JSON.');
    error.status = 400;
    throw error;
  }
}

function validateChatRequest(body) {
  if (!body || !Object.hasOwn(MODEL_OPTIONS, body.provider)) {
    return 'Choose a supported AI provider.';
  }
  if (typeof body.model !== 'string' || !MODEL_OPTIONS[body.provider].has(body.model)) {
    return 'Choose a supported model for this provider.';
  }
  if (!process.env[body.provider === 'gemini' ? 'GEMINI_API_KEY' : 'GROQ_API_KEY']) {
    return `${body.provider === 'gemini' ? 'Gemini' : 'Groq'} is not configured on the server.`;
  }
  if (typeof body.instruction !== 'string' || !body.instruction.trim() || body.instruction.length > 2000) {
    return 'A valid assistant instruction is required.';
  }
  if (!Array.isArray(body.messages) || body.messages.length < 1 || body.messages.length > 25) {
    return 'Send between 1 and 25 conversation messages.';
  }
  let totalCharacters = body.instruction.length;
  for (const message of body.messages) {
    if (!message || !['user', 'assistant'].includes(message.role) ||
        typeof message.content !== 'string' || !message.content.trim() ||
        message.content.length > 12000) {
      return 'Conversation messages must have a supported role and non-empty text under 12,000 characters.';
    }
    totalCharacters += message.content.length;
  }
  if (totalCharacters > 48000) return 'Conversation is too long. Start a new chat and try again.';
  return '';
}

async function handleChat(request, response) {
  if (!isSameOrigin(request)) {
    sendJson(response, 403, { error: { message: 'Cross-origin requests are not allowed.' } });
    return;
  }
  if (isRateLimited(request)) {
    sendJson(response, 429, { error: { message: 'Too many requests. Wait a minute and try again.' } });
    return;
  }

  let body;
  try {
    body = await readJson(request);
  } catch (error) {
    sendJson(response, error.status || 400, { error: { message: error.message } });
    return;
  }

  const validationError = validateChatRequest(body);
  if (validationError) {
    sendJson(response, 400, { error: { message: validationError } });
    return;
  }

  const provider = body.provider;
  const apiKey = process.env[provider === 'gemini' ? 'GEMINI_API_KEY' : 'GROQ_API_KEY'];
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 60_000);
  response.on('close', () => {
    if (!response.writableEnded) controller.abort();
  });

  try {
    let url;
    let headers;
    let payload;
    if (provider === 'gemini') {
      url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(body.model)}:generateContent`;
      headers = { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey };
      payload = {
        systemInstruction: { parts: [{ text: body.instruction }] },
        contents: body.messages.map(message => ({
          role: message.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: message.content }]
        })),
        generationConfig: { maxOutputTokens: 4096 }
      };
    } else {
      url = 'https://api.groq.com/openai/v1/chat/completions';
      headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` };
      payload = {
        model: body.model,
        messages: [{ role: 'system', content: body.instruction }, ...body.messages],
        temperature: 0.7,
        max_completion_tokens: 2048
      };
    }

    const upstream = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    let data;
    try {
      data = await upstream.json();
    } catch {
      data = {};
    }
    if (!upstream.ok) {
      const message = data && data.error && typeof data.error.message === 'string'
        ? data.error.message
        : `${provider === 'gemini' ? 'Gemini' : 'Groq'} request failed (HTTP ${upstream.status}).`;
      sendJson(response, upstream.status, { error: { message } });
      return;
    }

    let answer = '';
    if (provider === 'gemini') {
      const candidate = (data.candidates || []).find(item => item && item.content && Array.isArray(item.content.parts));
      answer = candidate ? candidate.content.parts.map(part => typeof part.text === 'string' ? part.text : '').join('\n').trim() : '';
      if (!answer && data.promptFeedback && data.promptFeedback.blockReason) {
        sendJson(response, 400, { error: { message: 'Gemini blocked this prompt. Try rephrasing it.' } });
        return;
      }
    } else {
      answer = data && data.choices && data.choices[0] && data.choices[0].message
        ? String(data.choices[0].message.content || '').trim()
        : '';
    }

    if (!answer) {
      sendJson(response, 502, { error: { message: `${provider === 'gemini' ? 'Gemini' : 'Groq'} returned no text. Try again.` } });
      return;
    }
    sendJson(response, 200, { answer });
  } catch (error) {
    if (response.writableEnded) return;
    if (error.name === 'AbortError') {
      sendJson(response, 504, { error: { message: 'The AI provider timed out. Try again.' } });
      return;
    }
    console.error('AI provider request failed:', error.message);
    sendJson(response, 502, { error: { message: 'Could not reach the AI provider. Try again later.' } });
  } finally {
    clearTimeout(timeout);
  }
}

const server = http.createServer(async (request, response) => {
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');

  const pathname = new URL(request.url, 'http://localhost').pathname;
  if (request.method === 'GET' && pathname === '/api/config') {
    sendJson(response, 200, {
      providers: {
        groq: Boolean(process.env.GROQ_API_KEY),
        gemini: Boolean(process.env.GEMINI_API_KEY)
      }
    });
    return;
  }
  if (request.method === 'POST' && pathname === '/api/chat') {
    await handleChat(request, response);
    return;
  }
  if (request.method === 'GET' && (pathname === '/' || pathname === '/index.html' || pathname === '/googleccd0b022c861d979.html')) {
    const filename = pathname === '/googleccd0b022c861d979.html' ? pathname.slice(1) : 'index.html';
    try {
      const content = await fs.readFile(path.join(root, filename));
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      response.end(content);
    } catch (error) {
      console.error('Failed to serve application page:', error.message);
      response.writeHead(500);
      response.end('Unable to load the application.');
    }
    return;
  }
  response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  response.end('Not found');
});

server.listen(PORT, HOST, () => {
  console.log(`SRIDHAR AI server listening at http://${HOST}:${PORT}`);
});
