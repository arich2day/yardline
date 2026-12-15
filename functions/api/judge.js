// POST /api/judge
// Server-side Gemini proxy. The API key lives only in Cloudflare Pages
// Secrets as GEMINI_API_KEY. It never ships to the browser.
// The frontend calls this first for unbanked answers, and falls back to
// its built-in offline heuristic judge when this endpoint is unavailable.
const TIERS = ['Incomplete', 'Common', 'Uncommon', 'Rare', 'Very Rare', 'Top Tier'];
const DIFFICULTIES = new Set(['rookie', 'starter', 'probowl', 'allpro', 'hof']);
const MODES = new Set(['standard', 'peewee']);

function normalizeText(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function promptLetter(prompt) {
  const m = String(prompt || '').match(/starting with (?:the letter )?"([A-Za-z])"/i);
  return m ? m[1].toUpperCase() : null;
}

function filterExamples(prompt, items) {
  const letter = promptLetter(prompt);
  const seen = new Set();
  const out = [];
  (Array.isArray(items) ? items : []).forEach((item) => {
    const text = String(item || '').trim();
    if (!text) return;
    const norm = normalizeText(text);
    if (!norm || seen.has(norm)) return;
    if (letter && !norm.startsWith(letter.toLowerCase())) return;
    seen.add(norm);
    out.push(text);
  });
  return out.slice(0, 2);
}


// Lightweight per-isolate guard. This is not distributed rate limiting.
// Add a Cloudflare rate limiting rule on /api/* in the dashboard for
// real cross-isolate protection.
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const windowMs = 60 * 1000;
  const limit = 30;
  const list = (hits.get(ip) || []).filter((t) => now - t < windowMs);
  if (list.length >= limit) return true;
  list.push(now);
  hits.set(ip, list);
  if (hits.size > 1000) {
    for (const [k, v] of hits) {
      if (v.length === 0 || now - v[v.length - 1] > windowMs) hits.delete(k);
    }
  }
  return false;
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

export async function onRequestPost(context) {
  const { request, env } = context;
  try {
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    if (rateLimited(ip)) return json({ error: 'Rate limited. Try again in a minute.' }, 429);

    if (!env.GEMINI_API_KEY) {
      return json({ error: 'Judging is not configured on the server.' }, 503);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: 'Invalid JSON body.' }, 400);
    }

    const prompt = typeof body.prompt === 'string' ? body.prompt.trim().slice(0, 500) : '';
    const answer = typeof body.answer === 'string' ? body.answer.trim().slice(0, 80) : '';
    const mode = typeof body.mode === 'string' ? body.mode : 'standard';
    const difficulty = typeof body.difficulty === 'string' ? body.difficulty : 'starter';

    if (!prompt || !answer) return json({ error: 'prompt and answer are required.' }, 400);
    if (!MODES.has(mode)) return json({ error: 'mode must be standard or peewee.' }, 400);
    if (!DIFFICULTIES.has(difficulty)) return json({ error: 'Unknown difficulty.' }, 400);

    const systemPrompt =
      mode === 'peewee'
        ? 'You are a friendly kids trivia judge for Yardline Pee Wee Mode. Forgive spelling mistakes and kid phrasing. Return JSON only.'
        : 'You are an encyclopedic football-themed trivia judge for Yardline. Strictly verify if the answer fits the prompt. Forgive minor typos. Assign tier from: Incomplete, Common, Uncommon, Rare, Very Rare, Top Tier. common_examples and rare_examples must themselves fit the prompt exactly, including any starting letter or category constraint. Return JSON only.';

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 7000);
    let resp;
    try {
      resp = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash-preview:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`,
        {
          method: 'POST',
          signal: controller.signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemPrompt }] },
            contents: [
              {
                parts: [
                  {
                    text: `Prompt: "${prompt}"\nAnswer: "${answer}"\nReturn JSON with valid (boolean), canonical_name (string), tier (Incomplete|Common|Uncommon|Rare|Very Rare|Top Tier), crowd_percent (string), commentary (1 short sentence), common_examples (2 strings), rare_examples (2 strings). common_examples and rare_examples must themselves fit the prompt exactly, including any starting letter or category constraint.`,
                  },
                ],
              },
            ],
            generationConfig: {
              responseMimeType: 'application/json',
              responseSchema: {
                type: 'OBJECT',
                properties: {
                  valid: { type: 'BOOLEAN' },
                  canonical_name: { type: 'STRING' },
                  tier: { type: 'STRING', enum: TIERS },
                  crowd_percent: { type: 'STRING' },
                  commentary: { type: 'STRING' },
                  common_examples: { type: 'ARRAY', items: { type: 'STRING' } },
                  rare_examples: { type: 'ARRAY', items: { type: 'STRING' } },
                },
                required: ['valid', 'canonical_name', 'tier', 'crowd_percent', 'commentary', 'common_examples', 'rare_examples'],
              },
            },
          }),
        },
      );
    } finally {
      clearTimeout(timeoutId);
    }

    if (!resp.ok) {
      return json({ error: 'Gemini judging failed. Use the offline fallback.' }, 502);
    }

    const payload = await resp.json();
    const rawText = payload?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!rawText) return json({ error: 'Empty judging response.' }, 502);

    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return json({ error: 'Unparseable judging response.' }, 502);
    }

    const tier = parsed.valid && TIERS.includes(parsed.tier) ? parsed.tier : 'Incomplete';
    return json({
      valid: Boolean(parsed.valid) && tier !== 'Incomplete',
      canonical_name: typeof parsed.canonical_name === 'string' && parsed.canonical_name ? parsed.canonical_name : answer,
      tier,
      crowd_percent: typeof parsed.crowd_percent === 'string' ? parsed.crowd_percent : '',
      commentary: typeof parsed.commentary === 'string' ? parsed.commentary : 'Spot measured on the field.',
      common_examples: filterExamples(prompt, parsed.common_examples),
      rare_examples: filterExamples(prompt, parsed.rare_examples),
    });
  } catch (err) {
    if (err && err.name === 'AbortError') {
      return json({ error: 'Judging timed out. Use the offline fallback.' }, 504);
    }
    return json({ error: 'Judging failed.' }, 500);
  }
}

export async function onRequest(context) {
  if (context.request.method === 'POST') return onRequestPost(context);
  return json({ error: 'Method not allowed.' }, 405);
}
