// Verifies the judge prompt catalog in functions/api/judge.js matches the
// client prompt sources in public/index.html (classic deck, peewee extras,
// and the procedural letter templates). Run after touching either side:
//   node scripts/check-prompt-catalog.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const client = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
const judge = fs.readFileSync(path.join(root, 'functions/api/judge.js'), 'utf8');

function fail(msg) {
  console.error(`CATALOG MISMATCH: ${msg}`);
  process.exit(1);
}

function blockPrompts(src, startMarker) {
  const start = src.indexOf(startMarker);
  if (start < 0) fail(`missing ${startMarker}`);
  const end = src.indexOf('];', start);
  const block = src.slice(start, end);
  return [...block.matchAll(/prompt: '((?:[^'\\]|\\.)*)'/g)].map((m) => m[1]);
}

function templates(src, marker) {
  const start = src.indexOf(marker);
  if (start < 0) fail(`missing ${marker}`);
  const end = src.indexOf('];', start);
  const block = src.slice(start, end);
  return [...block.matchAll(/`([^`]*\$\{l\}[^`]*)`/g)].map((m) => m[1]);
}

function letters(src, marker) {
  const m = src.match(new RegExp(`${marker} = '([A-Z]+)'`));
  if (!m) fail(`missing letters ${marker}`);
  return m[1].split('');
}

const expected = new Map();
blockPrompts(client, 'const extraGeneral = [').forEach((prompt, i) => {
  expected.set(`gen-classic-${i + 1}`, { mode: 'standard', prompt });
});
blockPrompts(client, 'const extraPeeWee = [').forEach((prompt, i) => {
  expected.set(`pw-extra-${i + 1}`, { mode: 'peewee', prompt });
});
{
  const clientLetters = letters(client, 'const letters');
  const clientTemplates = templates(client, 'const templates = [');
  let seq = 1;
  for (const letter of clientLetters) {
    for (const tpl of clientTemplates) {
      expected.set(`proc-${seq++}`, { mode: 'standard', prompt: tpl.replaceAll('${l}', letter) });
    }
  }
}

const actual = new Map();
for (const m of judge.matchAll(/\['((?:gen-classic|pw-extra)-\d+)', \{ mode: '(\w+)', prompt: '((?:[^'\\]|\\.)*)' \}\]/g)) {
  actual.set(m[1], { mode: m[2], prompt: m[3] });
}
{
  const judgeLetters = letters(judge, 'const PROC_LETTERS');
  const judgeTemplates = templates(judge, 'const PROC_TEMPLATES = [');
  let seq = 1;
  for (const letter of judgeLetters) {
    for (const tpl of judgeTemplates) {
      actual.set(`proc-${seq++}`, { mode: 'standard', prompt: tpl.replaceAll('${l}', letter) });
    }
  }
}

if (expected.size !== actual.size) {
  fail(`size differs: client ${expected.size}, judge ${actual.size}`);
}
for (const [id, want] of expected) {
  const got = actual.get(id);
  if (!got) fail(`judge catalog missing ${id}`);
  if (got.mode !== want.mode || got.prompt !== want.prompt) {
    fail(`${id}: client "${want.prompt}" (${want.mode}) vs judge "${got.prompt}" (${got.mode})`);
  }
}
console.log(`Prompt catalog in sync: ${expected.size} prompts match.`);
