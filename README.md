# YARDLINE

YARDLINE is a deep cut football trivia game that runs in the browser. Rarer answers throw deeper. You get 7 plays to score.

## How it plays

Each snap asks for one answer. Common answers gain a little yardage. Rare answers gain a lot. Reach 99 yards in 7 plays for a touchdown.

Play the daily slate or practice. Daily slates reset at midnight UTC. Your streak grows when you reach 100 yards in 7 plays.

## Modes

Starter is the default. Rookie has no clock. Pro Bowl, All Pro, and Hall of Fame tighten the clock and add sack penalties.

Pee Wee Mode is for kids. It uses kid friendly prompts, no clock, and forgiving spelling.

Head to head links let you challenge a friend to beat your yardage.

## How to play

Open public/index.html in a browser, or run the Cloudflare Pages site. No build step is needed for the game itself.

## Layout

public/index.html is the game. It loads prompts from public/data/prompts.json and the daily slate from public/daily_schedule.json. A small inline fallback stays in the page if those files fail to load.

public/data/prompts.json holds the curated pre scored answer banks. scripts/score-bank.mjs grows that file offline. Run node scripts/score-bank.mjs validate public/data/prompts.json before merging a new bank.

functions/api/judge.js is the server side Gemini proxy. It reads GEMINI_API_KEY from Cloudflare Pages Secrets. No key ships to the browser.

functions/api/leaderboard.js serves the Daily Drive leaderboards from Cloudflare D1. The schema lives in migrations/0001_init.sql.

wrangler.toml configures Cloudflare Pages with the public folder and the D1 binding named DB.

## Cloudflare setup

Create the database, then paste its id into wrangler.toml:

npx wrangler d1 create yardline-d1
npx wrangler d1 migrations apply yardline-d1 --remote

Set the judging key as a secret, never in code:

npx wrangler pages secret put GEMINI_API_KEY --project-name yardline

Connect Cloudflare Pages to this repo, set the build output directory to public, and bind D1 database yardline-d1 as DB. Local dev uses a gitignored .dev.vars file for GEMINI_API_KEY.
