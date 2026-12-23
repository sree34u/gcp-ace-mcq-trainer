# AGENTS.md

Guidelines for coding agents working in **GCP ACE MCQ Trainer** — a zero-dependency, local-only web app for practicing Google Cloud Certified Associate Cloud Engineer (ACE) MCQs grounded in official `cloud.google.com` documentation via OpenRouter.

## Core Constraints & Tech Stack

- **Zero dependencies**: Plain Node.js 20+ built-ins (`node:http`, `node:fs`, `node:path`, `node:url`, global `fetch`) and ESM (`"type": "module"`). Do **not** add `node_modules`, bundlers, build steps, or databases unless explicitly requested.
- **Vanilla frontend**: Plain HTML/CSS and native ES modules (`public/app.js` imports `public/dashboard.js`, loaded via `<script type="module">`).
- **Commands**:
  - `npm start` — runs `node server.mjs` (default `http://127.0.0.1:3000`)
  - `npm run dev` — runs `node --watch server.mjs`
  - No automated test suite or linter is configured yet.

## Repository Layout

| Path | Role |
| --- | --- |
| `server.mjs` | Entire backend: `.env` loader, HTTP router, static file server, OpenRouter client, serialized rate limiter/quota tracker, `cloud.google.com` doc fetcher, history/keywords persistence, analytics, streak calendar, and spaced-repetition engine. |
| `data/gcp-ace-framework.json` | Tracked exam blueprint: 4 sections (`section-1`..`section-4`), objectives, keywords, `quickTopics`, `officialDocs` URLs/tags, `sampleQuestions`, and `styleRules`. Loaded once at server startup (restart server after edits). |
| `public/index.html` | Single-page UI with 5 views (`view-setup`, `view-generating`, `view-quiz`, `view-results`, `view-insights`), modals (`kw-modal`, `exam-settings-modal`, `custom-block-modal`), highlight popover, tooltip, and toast. |
| `public/app.js` | Main UI controller: setup, batched generation (10 Qs/batch), quiz engine & timer, review/exam modes, results, text-selection highlights/keywords, test history, AI Revision Coach tips, and keyboard shortcuts. |
| `public/dashboard.js` | Dashboard module: exam countdown, daily goal bar, GitHub-style streak heatmap, home readiness command center, syllabus radar SVG, section/topic charts, score trend SVG, and knowledge-block spaced-repetition tracker/stopwatch. |
| `public/styles.css` | Stylesheet using `:root` CSS custom properties (`--primary`, `--correct`, `--wrong`, `--warn`, `--surface`, `--border`, etc.) and reusable classes (`.card`, `.btn`, `.pill`, `.badge`, `.modal-backdrop`). |
| `.env.example` | Config template for free-tier (`FREE_TIER_ONLY=true`) and paid OpenRouter modes. |

### Gitignored Local Runtime Files (Never Commit)

- `.env` — user's `OPENROUTER_API_KEY` and overrides. **Do not read or print `.env`.**
- `data/usage.json` — UTC daily request counter and last request timestamp.
- `data/history.json` — completed tests, answers, flags, and timing.
- `data/keywords.json` / `data/keywords.md` — saved highlights and auto-synced Markdown revision sheet.
- `data/study-state.json` — exam date/time, daily goal, `planStartDate`, `dailyActivity`, `knowledgeBlocks`, and `customBlocks`.

## Architecture & Data Contracts

### HTTP API (`server.mjs`)

- **Config & OpenRouter**: `GET /api/config`, `GET /api/usage` (`?refresh=1`), `GET /api/models` (`?refresh=1`), `POST /api/ground`, `POST /api/generate-batch`
- **Study state & spaced repetition**: `PUT /api/study-settings`, `POST /api/activity`, `POST /api/revision/log`, `POST /api/revision/blocks`, `DELETE /api/revision/blocks/:key`
- **History**: `GET /api/history` (`?id=...`), `POST /api/history` (5 MB body limit), `DELETE /api/history/:id`
- **Keywords**: `GET /api/keywords` (`?format=md` downloads Markdown), `POST /api/keywords`, `DELETE /api/keywords/:id`
- **Analytics**: `GET /api/analytics`, `POST /api/analytics/tips` (hardcodes `openrouter/free` and consumes 1 API call)
- **Static fallback**: `GET`/`HEAD` serves files from `public/`.

### Browser `localStorage` Keys

- `public/app.js`: `gcp_ace_openrouter_key`, `gcp_ace_openrouter_model`, `gcp_ace_active_session`
- `public/dashboard.js`: `gcp_ace_active_revision_timer`

### Key Domain Conventions & Gotchas

- **UTC vs local dates**:
  - OpenRouter quota (`usage.json`, `utcDayKey()`) uses **UTC** and resets at `00:00 UTC`.
  - Exam countdown and streak calendar (`study-state.json`, `history.json` `localDate`, `toLocalDateKey()` / `localDateKey()`) use **local calendar time**. Keep them separate.
  - Live question activity deduplicates by `(sessionId, questionKey)` across all days so resuming past midnight never double-counts.
- **Duplicated defaults**: `DEFAULT_EXAM_DATE` (`2027-01-20`), `DEFAULT_EXAM_TIME` (`23:59`), and `DEFAULT_DAILY_GOAL` (`30`) appear in both `server.mjs` and `public/dashboard.js` (plus fallback/reset text in `public/index.html`). Keep them in sync when changing defaults.
- **Scoring & blueprint weights**:
  - `SECTION_WEIGHTS` in `server.mjs`: `section-1: 0.215`, `section-2: 0.30`, `section-3: 0.285`, `section-4: 0.20`.
  - Accuracy bands: Strong `>= 75%`, Developing `60–74%`, Weak `< 60%`. Study benchmark is `~70%` (`approximatePassingPercent` in `data/gcp-ace-framework.json`).
  - `CONCEPT_TAXONOMY` in `server.mjs` drives both `conceptsToRevise`/`strongConcepts` and built-in `knowledgeBlocks`.
- **GCP exam content standards** (when editing `data/gcp-ace-framework.json` or prompts in `server.mjs`): use current product names (`Cloud Run functions`, `gcloud storage`, `Artifact Registry`, `Google Cloud Observability`), least privilege (Google Groups + predefined roles over primitive roles), exactly 4 options with varied `correctIndex` `0–3`, concise conceptual hints, explanations covering distractors, and valid `cloud.google.com` URLs.

## Security, Privacy & Free-Tier Guardrails (Preserve These)

- **Local-only & secret hygiene**: Keep default `HOST=127.0.0.1`. Never expose `OPENROUTER_API_KEY` in API responses, logs, or client code. Keep `mode: 0o600` when writing runtime files under `data/`.
- **Strict free-tier lock (`FREE_TIER_ONLY`, default `true`)**:
  - Block non-`$0` models via `ensureFreeModelAllowed()` (checks live OpenRouter pricing and rejects `:online`, `:nitro`, `:floor`, `:exacto`).
  - Block OpenRouter's paid `web` plugin with HTTP 403 when `FREE_TIER_ONLY=true`.
  - Clamp `MAX_REQUESTS_PER_MINUTE` to `<= 20` and enforce `MAX_REQUESTS_PER_DAY` (default `48`).
- **Rate limiting & reasoning tokens**: Route all outbound OpenRouter generation calls through `acquireRateLimitSlot()` (`rateQueue`) after checking `/api/v1/key` (cached, 0 quota cost). Keep `reasoning: { effort: 'none' }` with its HTTP 400 retry fallback so reasoning models do not burn `max_tokens` on internal thinking.
- **Doc URL allowlist**: Both server `isAllowedDocUrl()` and client `safeDocUrl()` must allow **only** `https://cloud.google.com` and `https://docs.cloud.google.com`. Keep them in sync.
- **XSS & path traversal**: Always pass dynamic strings through `escapeHtml()` or `formatRichText()` (escapes HTML first, then renders inline backticks as `<code>`) before using `innerHTML`. Preserve the `PUBLIC_DIR + path.sep` containment check in `serveStatic()`.

## Code Style & Conventions

- 2-space indentation, single quotes, semicolons, trailing commas in multiline literals.
- DOM lookups use `const $ = (id) => document.getElementById(id);`.
- Prefer reusing existing `:root` CSS variables and component classes in `public/styles.css` instead of hardcoding duplicate colors or layouts.
- When adding files, views, or `.env` variables, update `README.md` if relevant.

## Verification

- **Syntax check after JS changes**:
  ```bash
  node --check server.mjs && node --check public/app.js && node --check public/dashboard.js
  ```
- **JSON validation after editing `data/gcp-ace-framework.json`**:
  ```bash
  node --input-type=module -e "import fs from 'node:fs'; JSON.parse(fs.readFileSync('data/gcp-ace-framework.json','utf8')); console.log('OK')"
  ```
- **Safe runtime checks**:
  - Test read-only endpoints (`GET /api/config`, `GET /api/analytics`, `GET /api/models`) and static serving when verifying server changes.
  - Do **not** call `POST /api/generate-batch` or `POST /api/analytics/tips` during routine checks (they consume daily OpenRouter free-tier quota) unless explicitly asked.
  - Do **not** overwrite or leave test entries in the user's live `data/history.json`, `data/keywords.json`, `data/keywords.md`, `data/study-state.json`, or `data/usage.json`.
