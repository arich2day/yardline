#!/usr/bin/env node
// YARDLINE offline answer-bank CLI.
// Grow public/data/prompts.json with static pre-scored answer banks.
//
//   node scripts/score-bank.mjs ingest <file> [--prompt "..."] [--category geo] [--mode standard] [--prompt-id geo-xxx-001] [--out draft.json]
//   node scripts/score-bank.mjs score <file> --mode frequency|llm [--out scored.json]
//   node scripts/score-bank.mjs validate <file>
//
// ingest reads CSV, TXT, or JSON answer lists, normalizes and
// deduplicates entries, and groups aliases under canonical_name.
// score assigns tiers: Common 15, Uncommon 30, Rare 50, Very Rare 75,
// Top Tier 99, Too Obscure 0. Frequency mode uses a small built-in
// word-frequency lookup. LLM mode calls Gemini with GEMINI_API_KEY.
// validate checks schema, duplicate aliases, tier enums, and
// is_curated_top_tier flags before merging into prompts.json.
import fs from 'node:fs';

const TIERS = ['Too Obscure', 'Incomplete', 'Common', 'Uncommon', 'Rare', 'Very Rare', 'Top Tier'];
const SCORABLE_TIERS = ['Common', 'Uncommon', 'Rare', 'Very Rare', 'Top Tier', 'Too Obscure'];
const TIER_YARDS = { Common: 15, Uncommon: 30, Rare: 50, 'Very Rare': 75, 'Top Tier': 99, 'Too Obscure': 0 };

function fail(msg) {
  console.error(`score-bank: ${msg}`);
  process.exit(1);
}

function normalize(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function titleCase(str) {
  return String(str || '')
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        out[key] = next;
        i += 1;
      } else {
        out[key] = true;
      }
    } else {
      out._.push(a);
    }
  }
  return out;
}

function readInput(file) {
  if (!fs.existsSync(file)) fail(`file not found: ${file}`);
  return fs.readFileSync(file, 'utf8');
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 1; }
        else inQuotes = false;
      } else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field); field = '';
      if (row.some((v) => v.trim() !== '')) rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

function extractNames(file, text) {
  const lower = file.toLowerCase();
  if (lower.endsWith('.json')) {
    const data = JSON.parse(text);
    const list = Array.isArray(data) ? data : data.answers || data.names || data.items || [];
    return list.map((v) => (typeof v === 'string' ? v : v.canonical_name || v.name || v.answer || '')).filter(Boolean);
  }
  if (lower.endsWith('.csv')) {
    const rows = parseCsv(text);
    if (!rows.length) return [];
    const header = rows[0].map((h) => normalize(h));
    const nameIdx = header.findIndex((h) => ['name', 'canonical_name', 'answer', 'canonical'].includes(h));
    const aliasIdx = header.findIndex((h) => ['aliases', 'alias', 'aka'].includes(h));
    const start = nameIdx >= 0 ? 1 : 0;
    const names = [];
    for (const r of rows.slice(start)) {
      const idx = nameIdx >= 0 ? nameIdx : 0;
      if (r[idx]) names.push(r[idx].trim());
      if (aliasIdx >= 0 && r[aliasIdx]) {
        for (const a of String(r[aliasIdx]).split(/[;|]/)) {
          if (a.trim()) names.push(a.trim());
        }
      }
    }
    return names;
  }
  return text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
}

function groupAliases(names) {
  const byNorm = new Map();
  for (const raw of names) {
    const name = titleCase(raw);
    const norm = normalize(name);
    if (!norm || norm.length < 2) continue;
    if (!byNorm.has(norm)) byNorm.set(norm, { canonical_name: name, aliases: [] });
  }
  // Second pass: short forms that normalize to a prefix of a longer
  // canonical name are kept as separate entries unless they exactly
  // match an existing canonical. Aliases are only added when the
  // input explicitly lists them, via CSV alias columns or
  // "Canonical (alias)" notation.
  const out = [];
  for (const raw of names) {
    const m = String(raw).match(/^(.+?)\s*\(([^)]+)\)\s*$/);
    if (!m) continue;
    const canon = titleCase(m[1]);
    const alias = normalize(m[2]);
    const entry = byNorm.get(normalize(canon));
    if (entry && alias && alias !== normalize(canon) && !entry.aliases.includes(alias)) {
      entry.aliases.push(alias);
    }
  }
  for (const e of byNorm.values()) out.push(e);
  return out;
}

function cmdIngest(args) {
  const file = args._[0];
  if (!file) fail('usage: score-bank.mjs ingest <file> [--prompt "..."] [--category geo] [--mode standard] [--prompt-id id] [--out draft.json]');
  const text = readInput(file);
  let names;
  try {
    names = extractNames(file, text);
  } catch (e) {
    fail(`could not parse ${file}: ${e.message}`);
  }
  const answers = groupAliases(names).map((a) => ({ ...a, tier: 'Uncommon' }));
  const prompt = {
    prompt_id: args['prompt-id'] || `draft-${Date.now().toString(36)}`,
    cat: args.category || 'geo',
    category: args.category || 'geo',
    mode: args.mode || 'standard',
    prompt: args.prompt || 'Name an answer for this prompt',
    hint: args.hint || '',
    common: answers.slice(0, 2).map((a) => a.canonical_name),
    rare: answers.slice(-2).map((a) => a.canonical_name),
    answers,
  };
  const out = JSON.stringify(prompt, null, 2) + '\n';
  if (args.out) fs.writeFileSync(args.out, out);
  else process.stdout.write(out);
  console.error(`ingest: ${answers.length} unique answers from ${file}`);
}

const COMMON_WORDS = new Set(
  'united states japan australia canada mexico china france germany italy spain brazil india earth mars guitar violin piano dog cat lion tiger shark dolphin pizza apple banana'.split(' '),
);
const RARE_WORDS = new Set(
  'kiribati nauru tuvalu palau lesotho eswatini kakapo takahe oganesson theodolite otoscope hurdy-gurdy kora nyckelharpa loquat jujube solaris aniara'.split(' '),
);

function frequencyTier(name) {
  const norm = normalize(name);
  if (RARE_WORDS.has(norm)) return 'Top Tier';
  if (COMMON_WORDS.has(norm)) return 'Common';
  if (norm.length >= 12) return 'Very Rare';
  if (norm.length >= 9) return 'Rare';
  if (norm.length >= 6) return 'Uncommon';
  return 'Common';
}

async function scoreWithGemini(promptObj) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) fail('LLM mode needs GEMINI_API_KEY in the environment.');
  const names = promptObj.answers.map((a) => a.canonical_name).join(', ');
  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash-preview:generateContent?key=${encodeURIComponent(key)}`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: 'You score trivia answers by how many people would say them. Return JSON only.' }] },
      contents: [{ parts: [{ text: `Prompt: "${promptObj.prompt}"\nAnswers: ${names}\nReturn JSON {"scores":[{"canonical_name":"...","tier":"Common|Uncommon|Rare|Very Rare|Top Tier|Too Obscure","note":"..."}]}. Use Too Obscure only for answers that do not fit the prompt or are not real answers.` }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'OBJECT',
          properties: {
            scores: {
              type: 'ARRAY',
              items: {
                type: 'OBJECT',
                properties: {
                  canonical_name: { type: 'STRING' },
                  tier: { type: 'STRING', enum: SCORABLE_TIERS },
                  note: { type: 'STRING' },
                },
                required: ['canonical_name', 'tier'],
              },
            },
          },
          required: ['scores'],
        },
      },
    }),
  });
  if (!resp.ok) fail(`Gemini request failed: ${resp.status}`);
  const payload = await resp.json();
  const raw = payload?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!raw) fail('Gemini returned no text.');
  return JSON.parse(raw).scores || [];
}

async function cmdScore(args) {
  const file = args._[0];
  if (!file) fail('usage: score-bank.mjs score <file> --mode frequency|llm [--out scored.json]');
  const mode = args.mode || 'frequency';
  if (!['frequency', 'llm'].includes(mode)) fail('--mode must be frequency or llm');
  const data = JSON.parse(readInput(file));
  const promptObj = Array.isArray(data) ? { prompt: 'Name an answer', answers: data } : data.prompts ? data.prompts[0] : data;
  if (!Array.isArray(promptObj.answers)) fail('input must contain an answers array');
  if (mode === 'frequency') {
    for (const a of promptObj.answers) a.tier = frequencyTier(a.canonical_name);
  } else {
    const scores = await scoreWithGemini(promptObj);
    const byNorm = new Map(scores.map((s) => [normalize(s.canonical_name), s.tier]));
    for (const a of promptObj.answers) {
      const tier = byNorm.get(normalize(a.canonical_name));
      a.tier = tier && SCORABLE_TIERS.includes(tier) ? tier : 'Uncommon';
      if (a.tier === 'Top Tier') a.is_curated_top_tier = false;
    }
  }
  const out = JSON.stringify(promptObj, null, 2) + '\n';
  if (args.out) fs.writeFileSync(args.out, out);
  else process.stdout.write(out);
  const counts = {};
  for (const a of promptObj.answers) counts[a.tier] = (counts[a.tier] || 0) + 1;
  console.error(`score (${mode}): ${JSON.stringify(counts)}`);
}

function validatePrompt(promptObj, errors, fileLabel) {
  const label = fileLabel || promptObj.prompt_id || 'prompt';
  if (!promptObj.prompt_id || typeof promptObj.prompt_id !== 'string') errors.push(`${label}: missing prompt_id`);
  if (!promptObj.prompt || typeof promptObj.prompt !== 'string') errors.push(`${label}: missing prompt`);
  if (!promptObj.mode || !['standard', 'peewee'].includes(promptObj.mode)) errors.push(`${label}: mode must be standard or peewee`);
  if (!Array.isArray(promptObj.answers) || !promptObj.answers.length) {
    errors.push(`${label}: answers must be a non-empty array`);
    return;
  }
  const seenAlias = new Map();
  for (const a of promptObj.answers) {
    if (!a.canonical_name || typeof a.canonical_name !== 'string') errors.push(`${label}: answer missing canonical_name`);
    if (!TIERS.includes(a.tier)) errors.push(`${label}: ${a.canonical_name || '?'} has invalid tier ${a.tier}`);
    if (a.is_curated_top_tier !== undefined && typeof a.is_curated_top_tier !== 'boolean') {
      errors.push(`${label}: ${a.canonical_name} is_curated_top_tier must be a boolean`);
    }
    if (a.is_curated_top_tier === true && a.tier !== 'Top Tier') {
      errors.push(`${label}: ${a.canonical_name} is marked curated Top Tier but tier is ${a.tier}`);
    }
    const canonNorm = normalize(a.canonical_name);
    const names = [canonNorm, ...((a.aliases || []).map(normalize).filter((n) => n && n !== canonNorm))];
    for (const n of names) {
      if (!n) continue;
      if (seenAlias.has(n)) errors.push(`${label}: duplicate alias "${n}" on ${a.canonical_name} and ${seenAlias.get(n)}`);
      else seenAlias.set(n, a.canonical_name);
    }
    if (Array.isArray(a.aliases) && new Set(a.aliases.map(normalize)).size !== a.aliases.length) {
      errors.push(`${label}: ${a.canonical_name} has duplicate aliases`);
    }
  }
  if (Array.isArray(promptObj.common)) {
    for (const c of promptObj.common) {
      const nc = normalize(c);
      if (!promptObj.answers.some((a) => normalize(a.canonical_name) === nc || (a.aliases || []).some((al) => normalize(al) === nc))) {
        errors.push(`${label}: common example "${c}" is not in answers`);
      }
    }
  }
  if (Array.isArray(promptObj.rare)) {
    for (const c of promptObj.rare) {
      const nc = normalize(c);
      if (!promptObj.answers.some((a) => normalize(a.canonical_name) === nc || (a.aliases || []).some((al) => normalize(al) === nc))) {
        errors.push(`${label}: rare example "${c}" is not in answers`);
      }
    }
  }
}

function cmdValidate(args) {
  const file = args._[0];
  if (!file) fail('usage: score-bank.mjs validate <file>');
  const data = JSON.parse(readInput(file));
  const prompts = Array.isArray(data) ? data : data.prompts || [data];
  const errors = [];
  const seenIds = new Set();
  for (const p of prompts) {
    if (seenIds.has(p.prompt_id)) errors.push(`duplicate prompt_id ${p.prompt_id}`);
    seenIds.add(p.prompt_id);
    validatePrompt(p, errors, p.prompt_id);
  }
  if (errors.length) {
    for (const e of errors) console.error(`validate: ${e}`);
    console.error(`validate: FAILED with ${errors.length} error(s)`);
    process.exit(1);
  }
  console.log(`validate: OK, ${prompts.length} prompt(s), ${prompts.reduce((n, p) => n + (p.answers || []).length, 0)} answer(s)`);
}

const [cmd, ...rest] = process.argv.slice(2);
const args = parseArgs(rest);
if (cmd === 'ingest') cmdIngest(args);
else if (cmd === 'score') await cmdScore(args);
else if (cmd === 'validate') cmdValidate(args);
else {
  console.error('usage: score-bank.mjs <ingest|score|validate> <file> [options]');
  process.exit(1);
}
