# GCP ACE MCQ Trainer

A lightweight, **zero-dependency** local web app to customize your **Google Cloud Certified Associate Cloud Engineer (ACE)** exam preparation.

Generate **30 or 60 exam-style MCQs** on any GCP topic (e.g., *IaaS and PaaS*, *IAM & Least Privilege*, *VPC Firewalls*, *GKE*, *Cloud Run*), grounded directly in **official `cloud.google.com` documentation** and the **4-domain ACE exam blueprint** — completely free using OpenRouter's free tier, or upgraded with paid OpenRouter models if you prefer.

> Built to share with fellow GCP exam candidates. If it helps your prep, feel free to star ⭐, fork, and connect on **[LinkedIn](https://www.linkedin.com/in/sreenath-s-sree34u/)**!

---

## Screenshots

<sub>Captured from a local instance seeded with sample study data.</sub>

### Readiness Command Center, Countdown & Daily Streak Calendar
![Readiness Command Center with live exam countdown, daily goal bar, GitHub-style streak calendar, syllabus readiness snapshot, and Free-Tier LLM Energy bar](docs/screenshots/home-readiness.png)

### Interactive Quiz & Review Mode
![Interactive Review Mode showing a GCP ACE OS Login scenario question, green correct option, detailed explanation with official Google Cloud documentation link, timer, and Question Navigator palette](docs/screenshots/quiz-review.png)

### Dashboard & Insights: Syllabus Radar & Topic Mastery Charts
![Dashboard and Insights showing the 4-domain Syllabus Mastery Radar SVG with 70% benchmark ring, Section Score Breakdown bars, and filterable Topic Performance chart](docs/screenshots/dashboard-charts.png)

---

## Features

- **Exam Countdown & Readiness Command Center** — Set your target exam date/time and daily question goal (`data/study-state.json`). Displays a live countdown with final-stretch urgency highlights (14/7/3 days), syllabus-weighted readiness verdict, and one-click **Practice** recommendations for weak or untested domains.
- **Daily Goal Bar & GitHub-Style Streak Calendar** — Tracks answered questions in local calendar time (deduplicated across sessions even past midnight) from your start date through exam day with red (`0`), orange (`< goal`), and escalating green (`1×`, `1.5×`, `2×`, `3×` goal) states. Uses a labeled day strip for sprints up to 49 days and switches to a 7-row calendar grid for longer horizons.
- **Visual Dashboard & Topic Mastery Charts** — Includes a 4-domain **Syllabus Mastery Radar** SVG, clickable **Section Score Breakdown** bars, filterable/sortable **Performance by Exam Topic** bars (`Weak <60%`, `Developing 60–74%`, `Strong ≥75%`), **Weak vs. Strong** matrix, and a clickable **Score Trend** SVG plotted against the `~70%` study benchmark.
- **Knowledge Block Spaced-Repetition Tracker & Stopwatch** — Monitors built-in ACE concept blocks (plus custom blocks) with accuracy, last-reviewed age, memory freshness decay, overdue/due-soon alerts, recall ratings (`Hard`, `Good`, `Easy`) that adapt intervals as exam day approaches, cumulative study time, and a persistent stopwatch.
- **Custom Topic Practice** — Enter any topic or pick from 16 quick topics mapped across all 4 official GCP ACE exam sections (including current updates such as `Cloud Run functions`, `gcloud storage`, `Artifact Registry`, `Gemini Cloud Assist`, `Workforce Identity Federation`, and `Terraform`).
- **30 or 60 MCQs · 1 hr or 2 hr Timer** — Generated in batches of 10 with automatic de-duplication across batches, live progress tracking, and **Start Now** once batch 1 loads.
- **Review Mode & Exam Mode**
  - **Review Mode:** Immediate right/wrong feedback, hint toggle, full explanation, and official `cloud.google.com` documentation link after every answer.
  - **Exam Mode:** Timed mock exam with zero spoilers until submission or timer expiry.
- **End-of-Quiz Review (both modes)** — Score summary (~70% study benchmark), per-domain breakdown, filters for **Wrong & Skipped**, **All Questions**, and **Flagged**, plus **Retry Wrong Only**.
- **Auto-Saved Test History (`data/history.json`)** — Every completed test is saved locally with questions, choices, explanations, flags, and timing so you can reopen any past attempt later.
- **Keyword & Statement Highlights (`data/keywords.md` & `data/keywords.json`)** — Select any text while answering or reviewing questions (or click **`+ Keyword`**) to immediately save it into a Markdown revision cheat sheet grouped by ACE exam section. Copy or download `.md` anytime.
- **Multi-Test Study Insights & AI Revision Coach** — Identifies **specific GCP concepts to revise** with one-click **Practice →**, plus an optional on-demand **AI Revision Coach** button (1 API call only when clicked).
- **Live Free-Tier LLM Energy Bar** — Displays remaining daily OpenRouter free requests (synced live from OpenRouter's `/api/v1/key`), color-coded health fill, and a live countdown to full recharge at `00:00 UTC` (shown in your local timezone too).
- **Official Docs Grounding ($0)** — Fetches live documentation excerpts directly from `cloud.google.com` / `docs.cloud.google.com` — no paid search API required.
- **Keyboard Shortcuts** — `1–4` or `A–D` answer · `H` hint · `←` / `→` navigate · `F` flag · `Esc` close popovers/modals.
- **Zero Dependencies** — Runs on plain Node.js built-ins + vanilla HTML/CSS/ES modules. No `npm install`, no database, no build step.

---

## Prerequisites

- **Node.js 20+** (tested on Node.js 24)
- **Git** (to clone the repo)
- An **[OpenRouter](https://openrouter.ai/keys)** API key (free account works with no credit card required)

---

## Option A: Run 100% Free ($0 Cost)

No payment method or credits are required. By default, the app runs with **`FREE_TIER_ONLY=true`**, which blocks non-`$0` models and paid plugins.

### 1. Clone the repository
```bash
git clone https://github.com/sree34u/gcp-ace-mcq-trainer.git
cd gcp-ace-mcq-trainer
```

### 2. Get a free OpenRouter API key
1. Sign up at [https://openrouter.ai](https://openrouter.ai) (no credit card needed).
2. Create an API key at [https://openrouter.ai/keys](https://openrouter.ai/keys).
3. *(Optional extra safety)* Set a **`$0` spending limit** on the key in OpenRouter settings.

### 3. Configure your API key
You can either put it in a local `.env` file (recommended):
```bash
cp .env.example .env
```
Then open `.env` and replace `sk-or-v1-your-key-here` with your key:
```env
OPENROUTER_API_KEY=sk-or-v1-your-actual-key
PORT=3000
FREE_TIER_ONLY=true
MAX_REQUESTS_PER_MINUTE=12
MIN_INTERVAL_MS=4000
MAX_REQUESTS_PER_DAY=48
MAX_TOKENS_PER_CALL=12000
```
*(Or skip `.env` and paste your key directly in the browser UI — it stays only in your browser's `localStorage` and is sent only to your local server.)*

### 4. Start the app
```bash
npm start
```
Open **[http://localhost:3000](http://localhost:3000)** in your browser.

### 5. Recommended Free-Tier Settings
- Leave **Free Model** on **`openrouter/free`** (the auto-router picks healthy free models and automatically recovers from temporary upstream `429` errors).
- Keep **Free Official Docs Grounding ($0)** checked.
- OpenRouter's built-in `web` search plugin is **automatically blocked** in free mode because it charges extra even on `:free` models.
- The app sets `reasoning: { effort: "none" }` so reasoning models return clean MCQ JSON quickly instead of burning `max_tokens` on internal thinking.

### Free-Tier Limits to Know
- **50 requests/day** on OpenRouter free accounts (`<$10` lifetime credits), resetting daily at **`00:00 UTC`**.
- **20 requests/minute** global cap (this app throttles to `12 req/min` and `4s` spacing automatically).
- Each **30-question** set takes ~3 API calls (10 Qs/batch); each **60-question** set takes ~6 calls. Watch the **⚡ Free-Tier LLM Energy Bar** at the top of the app to see exactly how many calls remain and when your quota recharges.

---

## Option B: Use Paid / Premium API Keys

This app connects through **OpenRouter**, so a single paid OpenRouter API key gives you access to premium models from Google (Gemini Pro), OpenAI (GPT), Anthropic (Claude), DeepSeek, and more — plus OpenRouter's optional built-in web search plugin.

> **Note:** Direct provider-specific endpoints (e.g., raw OpenAI/Anthropic/Gemini keys without OpenRouter) are not wired directly in `server.mjs`; use an OpenRouter key with credits.

### Option B1: Keep Free Models, Unlock 1,000 Requests/Day
On OpenRouter, purchasing **`$10` in lifetime credits** once increases your `:free` model daily limit from **50/day to 1,000/day** (while still paying `$0/token` for `:free` models). Update `.env`:
```env
FREE_TIER_ONLY=true
MAX_REQUESTS_PER_DAY=950
```

### Option B2: Enable Premium Paid Models + OpenRouter Web Search Plugin
1. Add credits to your OpenRouter account and copy your `sk-or-v1-...` key into `.env` (or paste it in the UI).
2. Update `.env`:
```env
OPENROUTER_API_KEY=sk-or-v1-your-key
PORT=3000
FREE_TIER_ONLY=false
MAX_REQUESTS_PER_MINUTE=30
MIN_INTERVAL_MS=1000
MAX_REQUESTS_PER_DAY=500
MAX_TOKENS_PER_CALL=12000
```
3. Restart `npm start` and refresh [http://localhost:3000](http://localhost:3000).
4. With `FREE_TIER_ONLY=false`:
   - The **Free Model** dropdown expands to include paid OpenRouter models (labeled `(paid)`), such as Gemini, GPT, and Claude.
   - Under **Grounding & Web Search Options**, the **OpenRouter Web Search plugin** checkbox unlocks (note: OpenRouter bills ~$0.007+/request for web search plus snippet tokens; live `cloud.google.com` docs grounding continues to work for free alongside or instead of it).
   - Rate-limit ceilings loosen up to your configured `.env` values.

---

## Configuration Reference (`.env`)

| Variable | Default | Purpose |
| --- | --- | --- |
| `OPENROUTER_API_KEY` | *(empty)* | Your OpenRouter API key (`sk-or-v1-...`). Optional if entered in the UI. |
| `PORT` | `3000` | Local HTTP port for the web app. |
| `HOST` | `127.0.0.1` | Bind address (`127.0.0.1` keeps the app local-only). |
| `FREE_TIER_ONLY` | `true` | Locks app to `$0` models and blocks paid web-search plugins. Set `false` for paid OpenRouter models. |
| `MAX_REQUESTS_PER_MINUTE` | `12` *(free)* / `30` *(paid)* | Smooth request queue cap (clamped to `20` when `FREE_TIER_ONLY=true`). |
| `MIN_INTERVAL_MS` | `4000` | Minimum spacing between outbound OpenRouter requests (ms). |
| `MAX_REQUESTS_PER_DAY` | `48` | Daily UTC request safety cap (buffer below OpenRouter's 50/day free cap). |
| `MAX_TOKENS_PER_CALL` | `12000` | Max completion tokens per batch request (`1000`–`16000`). |

---

## Customizing Your Preparation

Edit [`data/gcp-ace-framework.json`](data/gcp-ace-framework.json) to tailor:
- Exam section objectives & keywords
- Quick topic buttons shown on the Setup screen
- Official `https://cloud.google.com/...` documentation URLs
- Sample question exemplars & style rules

You can also paste any specific `https://cloud.google.com/...` URL under **Grounding & Web Search Options** on the Setup screen to focus a test on that page.

---

## Project Layout

```text
gcp-ace-mcq-trainer/
├── server.mjs                    # Zero-dependency Node.js server, OpenRouter client, rate limiter, analytics & APIs
├── data/
│   └── gcp-ace-framework.json    # Editable ACE syllabus blueprint, doc URLs & sample question guidance
├── public/
│   ├── index.html                # Single-page UI (Setup, Generating, Quiz, Results, Insights) & modals
│   ├── styles.css                # Clean responsive styling & chart/heatmap styles
│   ├── app.js                    # Quiz engine, timer, energy bar, highlights, history & AI coach UI
│   └── dashboard.js              # Exam countdown, streak heatmap, radar/topic charts & spaced-revision tracker
├── docs/
│   └── screenshots/              # README feature screenshots
├── AGENTS.md                     # Guidelines for coding agents working in this repo
├── .env.example                  # Sample configuration for free & paid modes
├── LICENSE                       # MIT License
└── README.md
```

Local runtime files (automatically **gitignored** so your API key and personal study data are never committed):
- `.env` — your API key & settings
- `data/usage.json` — local daily UTC quota tracker
- `data/history.json` — completed tests & answers
- `data/keywords.json` / `data/keywords.md` — saved highlights & Markdown revision sheet
- `data/study-state.json` — exam date/time, daily goal, streak activity, and spaced-repetition tracker state

---

## Privacy & Security

- Your API key is never exposed to frontend responses, logs, or git history (`.env` is gitignored).
- All history, highlights, streak activity, revision logs, and analytics stay locally on your machine in `data/` (written with `0600` file permissions).
- Outbound doc grounding strictly allows only `https://cloud.google.com` and `https://docs.cloud.google.com` URLs.
- The server binds to `127.0.0.1` by default so it is only accessible from your computer.

---

## Disclaimer

This is an independent, community study project and is **not affiliated with or endorsed by Google Cloud**. Questions and explanations are AI-generated from official Google Cloud documentation and should be cross-checked against live [Google Cloud Documentation](https://cloud.google.com/docs) and the official [Associate Cloud Engineer Exam Guide](https://cloud.google.com/learn/certification/cloud-engineer). Google Cloud uses scaled scoring (pass/fail); the ~70% threshold shown in results is only a practical study benchmark.

---

## Author & Connect

Created by **Sreenath S** to help make GCP Associate Cloud Engineer prep more customizable and accessible.

- **LinkedIn:** [https://www.linkedin.com/in/sreenath-s-sree34u/](https://www.linkedin.com/in/sreenath-s-sree34u/)
- **GitHub:** [https://github.com/sree34u](https://github.com/sree34u)

Good luck with your GCP ACE exam — feel free to open an issue, fork it for other certifications (PCA, CDL, Security Engineer, etc.), or drop feedback on LinkedIn!
