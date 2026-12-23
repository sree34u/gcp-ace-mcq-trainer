import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load .env if present (simple zero-dependency loader)
function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  const raw = fs.readFileSync(filePath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) process.env[key] = val;
  }
}

loadEnvFile(path.join(__dirname, '.env'));

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, 'public');
const FRAMEWORK_PATH = path.join(__dirname, 'data', 'gcp-ace-framework.json');
const USAGE_PATH = path.join(__dirname, 'data', 'usage.json');
const HISTORY_PATH = path.join(__dirname, 'data', 'history.json');
const KEYWORDS_JSON_PATH = path.join(__dirname, 'data', 'keywords.json');
const KEYWORDS_MD_PATH = path.join(__dirname, 'data', 'keywords.md');
const STUDY_STATE_PATH = path.join(__dirname, 'data', 'study-state.json');

const DEFAULT_EXAM_DATE = '2027-01-20';
const DEFAULT_EXAM_TIME = '23:59';
const DEFAULT_DAILY_GOAL = 30;
const SECTION_WEIGHTS = {
  'section-1': 0.215,
  'section-2': 0.30,
  'section-3': 0.285,
  'section-4': 0.20,
};

// Strict free-tier guardrails (ON by default)
const FREE_TIER_ONLY = String(process.env.FREE_TIER_ONLY || 'true').toLowerCase() !== 'false';
const MAX_REQUESTS_PER_MINUTE = FREE_TIER_ONLY
  ? Math.min(Math.max(Number(process.env.MAX_REQUESTS_PER_MINUTE || 12), 1), 20)
  : Math.min(Math.max(Number(process.env.MAX_REQUESTS_PER_MINUTE || 30), 1), 120);
const MIN_INTERVAL_MS = Math.max(Number(process.env.MIN_INTERVAL_MS || 4000), 500);
const MAX_REQUESTS_PER_DAY = Math.max(Number(process.env.MAX_REQUESTS_PER_DAY || 48), 1);
const MAX_TOKENS_PER_CALL = Math.min(Math.max(Number(process.env.MAX_TOKENS_PER_CALL || 12000), 1000), 16000);

const framework = JSON.parse(fs.readFileSync(FRAMEWORK_PATH, 'utf8'));

// ==================== RATE LIMITER & DAILY QUOTA ====================
function utcDayKey() {
  return new Date().toISOString().slice(0, 10);
}

function loadUsageState() {
  const today = utcDayKey();
  try {
    if (fs.existsSync(USAGE_PATH)) {
      const saved = JSON.parse(fs.readFileSync(USAGE_PATH, 'utf8'));
      if (saved && saved.date === today && typeof saved.count === 'number') {
        return { date: today, count: saved.count, lastRequestAt: Number(saved.lastRequestAt || 0) };
      }
    }
  } catch {
    // start fresh if corrupt
  }
  return { date: today, count: 0, lastRequestAt: 0 };
}

function saveUsageState(usage) {
  try {
    fs.writeFileSync(USAGE_PATH, JSON.stringify(usage, null, 2), { mode: 0o600 });
  } catch {
    // ignore disk errors
  }
}

let usageState = loadUsageState();
const minuteTimestamps = [];
let rateQueue = Promise.resolve();
let keyQuotaCache = { fetchedAt: 0, data: null };

async function fetchOpenRouterKeyQuota(apiKey, forceRefresh = false) {
  if (!apiKey) return null;
  if (!forceRefresh && keyQuotaCache.fetchedAt > 0 && Date.now() - keyQuotaCache.fetchedAt < 25_000) {
    return keyQuotaCache.data;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const resp = await fetch('https://openrouter.ai/api/v1/key', {
      signal: controller.signal,
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    if (!resp.ok) return null;
    const json = await resp.json();
    const daily = json?.data?.free_model_daily_requests;
    const info = daily
      ? {
          source: 'openrouter_live',
          usedToday: Number(daily.used || 0),
          limitPerDay: Number(daily.limit || 50),
          remainingToday: Number(daily.remaining ?? Math.max(0, (daily.limit || 50) - (daily.used || 0))),
          isFreeTier: Boolean(json?.data?.is_free_tier),
          spendUsd: Number(json?.data?.effective_budget?.spend_usd ?? json?.data?.usage ?? 0),
          keyLimitUsd: json?.data?.limit ?? null,
        }
      : null;
    keyQuotaCache = { fetchedAt: Date.now(), data: info };
    return info;
  } catch {
    return keyQuotaCache.data;
  } finally {
    clearTimeout(timer);
  }
}

async function getLiveQuotaSnapshot(apiKey, forceRefresh = false) {
  const local = getQuotaSnapshot();
  const remote = await fetchOpenRouterKeyQuota(apiKey || (process.env.OPENROUTER_API_KEY || '').trim(), forceRefresh);
  if (!remote) return local;
  const pct = remote.limitPerDay > 0 ? Math.round((remote.remainingToday / remote.limitPerDay) * 100) : 0;
  return {
    ...local,
    source: 'openrouter_live',
    usedToday: remote.usedToday,
    limitPerDay: remote.limitPerDay,
    remainingToday: remote.remainingToday,
    percentRemaining: Math.max(0, Math.min(100, pct)),
    safetyCapPerDay: MAX_REQUESTS_PER_DAY,
    isFreeTier: remote.isFreeTier,
    spendUsd: remote.spendUsd,
    keyLimitUsd: remote.keyLimitUsd,
  };
}

function getQuotaSnapshot() {
  const today = utcDayKey();
  if (usageState.date !== today) {
    usageState = { date: today, count: 0, lastRequestAt: 0 };
    saveUsageState(usageState);
  }
  const now = Date.now();
  while (minuteTimestamps.length > 0 && now - minuteTimestamps[0] >= 60_000) {
    minuteTimestamps.shift();
  }
  const nowDate = new Date(now);
  const nextResetMs = Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate() + 1, 0, 0, 0);
  const secondsUntilReset = Math.max(0, Math.floor((nextResetMs - now) / 1000));
  const remainingToday = Math.max(0, MAX_REQUESTS_PER_DAY - usageState.count);
  return {
    source: 'local',
    freeTierOnly: FREE_TIER_ONLY,
    dateUtc: usageState.date,
    usedToday: usageState.count,
    limitPerDay: MAX_REQUESTS_PER_DAY,
    remainingToday,
    percentRemaining: Math.round((remainingToday / MAX_REQUESTS_PER_DAY) * 100),
    resetsAtIso: new Date(nextResetMs).toISOString(),
    secondsUntilReset,
    usedLastMinute: minuteTimestamps.length,
    limitPerMinute: MAX_REQUESTS_PER_MINUTE,
    minIntervalMs: MIN_INTERVAL_MS,
  };
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Serializes all outbound OpenRouter generation calls so concurrent requests
// never burst past OpenRouter's free-tier rate limits.
function acquireRateLimitSlot(remoteUsedToday = null, remoteLimitPerDay = null) {
  const run = async () => {
    const snap = getQuotaSnapshot();
    const effectiveUsed = typeof remoteUsedToday === 'number' ? Math.max(snap.usedToday, remoteUsedToday) : snap.usedToday;
    const effectiveLimit = typeof remoteLimitPerDay === 'number'
      ? Math.min(MAX_REQUESTS_PER_DAY, remoteLimitPerDay)
      : MAX_REQUESTS_PER_DAY;
    if (effectiveUsed >= effectiveLimit) {
      const err = new Error(
        `Daily free-tier safety limit reached (${effectiveUsed}/${remoteLimitPerDay || MAX_REQUESTS_PER_DAY} UTC requests today). Resets at 00:00 UTC.`
      );
      err.status = 429;
      err.errorSource = 'local_daily_cap';
      err.retryAfterSec = 3600;
      throw err;
    }

    const now = Date.now();
    // Prune timestamps older than 60s
    while (minuteTimestamps.length > 0 && now - minuteTimestamps[0] >= 60_000) {
      minuteTimestamps.shift();
    }

    let waitMs = 0;
    if (minuteTimestamps.length >= MAX_REQUESTS_PER_MINUTE) {
      waitMs = Math.max(waitMs, 60_000 - (now - minuteTimestamps[0]) + 250);
    }
    const sinceLast = now - usageState.lastRequestAt;
    if (usageState.lastRequestAt > 0 && sinceLast < MIN_INTERVAL_MS) {
      waitMs = Math.max(waitMs, MIN_INTERVAL_MS - sinceLast);
    }

    if (waitMs > 0) {
      // Wait up to 65s automatically so bursts smooth out cleanly instead of failing
      await sleepMs(Math.min(waitMs, 65_000));
    }

    const ts = Date.now();
    const today = utcDayKey();
    if (usageState.date !== today) {
      usageState = { date: today, count: 0, lastRequestAt: 0 };
    }
    usageState.count += 1;
    usageState.lastRequestAt = ts;
    minuteTimestamps.push(ts);
    saveUsageState(usageState);
    return getQuotaSnapshot();
  };

  const result = rateQueue.then(run, run);
  rateQueue = result.catch(() => {});
  return result;
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const FALLBACK_FREE_MODELS = [
  { id: 'openrouter/free', name: 'OpenRouter Free Auto-Router (Recommended)', context_length: 128000 },
  { id: 'google/gemma-4-26b-a4b-it:free', name: 'Gemma 4 26B IT (free)', context_length: 128000 },
  { id: 'nvidia/nemotron-3-ultra-550b-a55b:free', name: 'NVIDIA Nemotron 3 Ultra (free)', context_length: 131072 },
  { id: 'nvidia/nemotron-3.5-lightning:free', name: 'NVIDIA Nemotron 3.5 Lightning (free)', context_length: 131072 },
  { id: 'z-ai/glm-5.3:free', name: 'Z.ai GLM 5.3 (free)', context_length: 131072 },
];

let modelsCache = { fetchedAt: 0, models: FALLBACK_FREE_MODELS, live: false };

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error('Invalid JSON request body'));
      }
    });
    req.on('error', reject);
  });
}

function isAllowedDocUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:') return false;
    return u.hostname === 'cloud.google.com' || u.hostname === 'docs.cloud.google.com';
  } catch {
    return false;
  }
}

const CONCEPT_TAXONOMY = [
  { key: 'iam', sectionId: 'section-4', label: 'IAM Roles & Least Privilege', docUrl: 'https://cloud.google.com/iam/docs/overview', terms: ['iam', 'role', 'roles/', 'least privilege', 'primitive', 'predefined', 'custom role', 'policy binding', 'add-iam-policy-binding', 'deny policy', 'iam condition'] },
  { key: 'service-accounts', sectionId: 'section-4', label: 'Service Accounts & OS Login', docUrl: 'https://cloud.google.com/iam/docs/overview', terms: ['service account', 'impersonat', 'os login', 'oslogin', 'osadminlogin', 'ssh key', 'workload identity', 'json key'] },
  { key: 'hierarchy-billing', sectionId: 'section-1', label: 'Billing, Budgets & Hierarchy', docUrl: 'https://cloud.google.com/billing/docs/how-to/budgets', terms: ['billing', 'budget', 'alert', 'folder', 'organization policy', 'org policy', 'resource hierarchy', 'constraint', 'quota', 'asset inventory', 'cloud identity'] },
  { key: 'compute', sectionId: 'section-2', label: 'Compute Engine, MIGs & Disks', docUrl: 'https://cloud.google.com/compute/docs/overview', terms: ['compute engine', 'vm ', 'instance group', 'mig', 'autoscal', 'persistent disk', 'pd-standard', 'pd-ssd', 'snapshot', 'startup script', 'spot vm', 'preemptible', 'machine type', 'disks resize'] },
  { key: 'gke', sectionId: 'section-3', label: 'GKE, Kubernetes & kubectl', docUrl: 'https://cloud.google.com/kubernetes-engine/docs/overview', terms: ['gke', 'kubernetes', 'kubectl', 'node pool', 'pod', 'deployment', 'autopilot', 'helm', 'ingress', 'cluster'] },
  { key: 'serverless', sectionId: 'section-2', label: 'Cloud Run & Cloud Run functions', docUrl: 'https://cloud.google.com/run/docs', terms: ['cloud run', 'cloud function', 'serverless', 'revision', 'traffic split', 'eventarc', 'scale to zero', 'app engine', 'paas'] },
  { key: 'storage', sectionId: 'section-3', label: 'Cloud Storage & gcloud storage', docUrl: 'https://cloud.google.com/storage/docs/overview', terms: ['cloud storage', 'bucket', 'gcloud storage', 'gsutil', 'nearline', 'coldline', 'archive', 'lifecycle', 'object versioning', 'retention', 'uniform bucket'] },
  { key: 'databases', sectionId: 'section-2', label: 'Databases (SQL, Spanner, Firestore, Bigtable)', docUrl: 'https://cloud.google.com/sql/docs/mysql/introduction', terms: ['cloud sql', 'spanner', 'firestore', 'bigtable', 'alloydb', 'relational', 'nosql', 'read replica', 'mysql', 'postgresql'] },
  { key: 'bigquery', sectionId: 'section-2', label: 'BigQuery & Analytics', docUrl: 'https://cloud.google.com/bigquery/docs/introduction', terms: ['bigquery', 'bq ', 'data warehouse', 'partition', 'dataset', 'clustering', 'analytics'] },
  { key: 'vpc', sectionId: 'section-2', label: 'VPC, Subnets, Firewalls & Hybrid', docUrl: 'https://cloud.google.com/vpc/docs/overview', terms: ['vpc', 'subnet', 'cidr', 'rfc 1918', 'firewall', 'ngfw', 'cloud nat', 'peering', 'shared vpc', 'vpn', 'interconnect', 'route'] },
  { key: 'lb-dns', sectionId: 'section-2', label: 'Cloud Load Balancing & DNS', docUrl: 'https://cloud.google.com/load-balancing/docs', terms: ['load balanc', 'health check', 'backend service', 'cloud dns', 'forwarding rule', 'private zone', 'ssl certificate'] },
  { key: 'observability', sectionId: 'section-3', label: 'Logging, Monitoring & Observability', docUrl: 'https://cloud.google.com/logging/docs', terms: ['cloud logging', 'cloud monitoring', 'log sink', 'log-based metric', 'uptime check', 'ops agent', 'dashboard', 'audit log', 'observability', 'serial port'] },
  { key: 'security', sectionId: 'section-4', label: 'Cloud KMS, Secret Manager & SCC', docUrl: 'https://cloud.google.com/kms/docs/key-management-service', terms: ['kms', 'cmek', 'csek', 'encryption', 'secret manager', 'secret', 'security command center', 'rotation', 'hsm'] },
  { key: 'containers-iac', sectionId: 'section-2', label: 'Artifact Registry, Pub/Sub & Terraform', docUrl: 'https://cloud.google.com/artifact-registry/docs', terms: ['artifact registry', 'container registry', 'docker', 'pub/sub', 'pubsub', 'terraform', 'hcl', 'infrastructure as code'] },
];

function readJsonArray(filePath) {
  try {
    if (!fs.existsSync(filePath)) return [];
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeJsonFile(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), { mode: 0o600 });
}

// ==================== LOCAL DATE & STUDY STATE HELPERS ====================
function toLocalDateKey(input = new Date()) {
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  }
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function isValidDateKey(str) {
  if (typeof str !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
  const [y, m, d] = str.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}

function isValidTimeHHMM(str) {
  if (typeof str !== 'string' || !/^\d{2}:\d{2}$/.test(str)) return false;
  const [hh, mm] = str.split(':').map(Number);
  return hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59;
}

function addDaysToDateKey(dateKey, deltaDays) {
  const [y, m, d] = dateKey.split('-').map(Number);
  const utc = Date.UTC(y, m - 1, d + deltaDays);
  const dt = new Date(utc);
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

function diffCalendarDays(fromKey, toKey) {
  const [fy, fm, fd] = fromKey.split('-').map(Number);
  const [ty, tm, td] = toKey.split('-').map(Number);
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86_400_000);
}

function buildExamTargetIso(examDate, examTime) {
  const [y, m, d] = examDate.split('-').map(Number);
  const [hh, mm] = (isValidTimeHHMM(examTime) ? examTime : DEFAULT_EXAM_TIME).split(':').map(Number);
  return new Date(y, m - 1, d, hh, mm, 59, 0).toISOString();
}

function loadStudyState() {
  const today = toLocalDateKey();
  const defaults = {
    examDate: DEFAULT_EXAM_DATE,
    examTime: DEFAULT_EXAM_TIME,
    dailyGoal: DEFAULT_DAILY_GOAL,
    planStartDate: today,
    knowledgeBlocks: {},
    customBlocks: [],
    dailyActivity: {},
  };
  try {
    if (fs.existsSync(STUDY_STATE_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(STUDY_STATE_PATH, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        return {
          examDate: isValidDateKey(parsed.examDate) ? parsed.examDate : DEFAULT_EXAM_DATE,
          examTime: isValidTimeHHMM(parsed.examTime) ? parsed.examTime : DEFAULT_EXAM_TIME,
          dailyGoal: Math.min(Math.max(Number(parsed.dailyGoal) || DEFAULT_DAILY_GOAL, 1), 500),
          planStartDate: isValidDateKey(parsed.planStartDate) ? parsed.planStartDate : today,
          knowledgeBlocks: parsed.knowledgeBlocks && typeof parsed.knowledgeBlocks === 'object' ? parsed.knowledgeBlocks : {},
          customBlocks: Array.isArray(parsed.customBlocks) ? parsed.customBlocks : [],
          dailyActivity: parsed.dailyActivity && typeof parsed.dailyActivity === 'object' ? parsed.dailyActivity : {},
        };
      }
    }
  } catch {
    // recreate cleanly if corrupt
  }
  // Persist initial planStartDate so it stays anchored to day 1
  try { writeJsonFile(STUDY_STATE_PATH, defaults); } catch { /* ignore */ }
  return defaults;
}

function saveStudyState(studyState) {
  writeJsonFile(STUDY_STATE_PATH, studyState);
}

function recordAnsweredQuestionInActivity(studyState, dateKey, sessionId, questionKey) {
  const safeDate = isValidDateKey(dateKey) ? dateKey : toLocalDateKey();
  const safeSession = String(sessionId || 'adhoc').slice(0, 120);
  const safeQKey = String(questionKey || '0').slice(0, 80);

  // Deduplicate this (sessionId, questionKey) across all days so resuming past midnight never double-counts
  for (const entry of Object.values(studyState.dailyActivity)) {
    const existing = entry?.sessions?.[safeSession];
    if (Array.isArray(existing) && existing.includes(safeQKey)) {
      return { added: false, date: safeDate };
    }
  }

  if (!studyState.dailyActivity[safeDate]) {
    studyState.dailyActivity[safeDate] = { sessions: {} };
  }
  if (!studyState.dailyActivity[safeDate].sessions || typeof studyState.dailyActivity[safeDate].sessions !== 'object') {
    studyState.dailyActivity[safeDate].sessions = {};
  }
  if (!Array.isArray(studyState.dailyActivity[safeDate].sessions[safeSession])) {
    studyState.dailyActivity[safeDate].sessions[safeSession] = [];
  }
  studyState.dailyActivity[safeDate].sessions[safeSession].push(safeQKey);
  if (safeDate < studyState.planStartDate) {
    studyState.planStartDate = safeDate;
  }
  return { added: true, date: safeDate };
}

function computeDailyStreak(history, studyState) {
  const goal = studyState.dailyGoal;
  const today = toLocalDateKey();
  const countsByDate = {};
  const seenBySession = {}; // sessionId -> Set(qKeys)

  // 1. Live tracked activity
  for (const [dateKey, entry] of Object.entries(studyState.dailyActivity || {})) {
    if (!isValidDateKey(dateKey)) continue;
    const sessions = entry?.sessions || {};
    let total = 0;
    for (const [sessId, qKeys] of Object.entries(sessions)) {
      if (!Array.isArray(qKeys)) continue;
      if (!seenBySession[sessId]) seenBySession[sessId] = new Set();
      for (const qk of qKeys) {
        const k = String(qk);
        if (!seenBySession[sessId].has(k)) {
          seenBySession[sessId].add(k);
          total += 1;
        }
      }
    }
    if (total > 0) {
      countsByDate[dateKey] = (countsByDate[dateKey] || 0) + total;
    }
  }

  // 2. Backfill / merge from completed history.json attempts
  for (const attempt of history) {
    const sessId = String(attempt.id || '');
    const dateKey = attempt.localDate && isValidDateKey(attempt.localDate)
      ? attempt.localDate
      : toLocalDateKey(attempt.completedAt || new Date());
    if (!seenBySession[sessId]) seenBySession[sessId] = new Set();
    const qs = Array.isArray(attempt.questions) ? attempt.questions : [];
    let addedFromAttempt = 0;
    qs.forEach((q, idx) => {
      const answered = q.userAnswer !== null && q.userAnswer !== undefined;
      if (!answered) return;
      const qk = String(idx);
      if (!seenBySession[sessId].has(qk)) {
        seenBySession[sessId].add(qk);
        addedFromAttempt += 1;
      }
    });
    if (addedFromAttempt > 0) {
      countsByDate[dateKey] = (countsByDate[dateKey] || 0) + addedFromAttempt;
    }
  }

  // Determine calendar window: earliest active/planStart date through examDate (or today if exam passed)
  let startDate = studyState.planStartDate;
  for (const d of Object.keys(countsByDate)) {
    if (d < startDate) startDate = d;
  }
  if (startDate > today) startDate = today;

  const examDate = studyState.examDate;
  let endDate = examDate >= today ? examDate : today;

  // Guard against absurd multi-year ranges blowing up the heatmap DOM
  let truncatedStart = false;
  if (diffCalendarDays(startDate, endDate) > 365) {
    startDate = addDaysToDateKey(endDate, -365);
    truncatedStart = true;
  }

  const partialMid = Math.ceil(goal * 0.5);
  const days = [];
  let cursor = startDate;
  let daysMet = 0;
  let daysPartial = 0;
  let daysMissed = 0;
  let pastDaysMissed = 0;
  let totalQuestionsTracked = 0;

  while (cursor <= endDate) {
    const count = countsByDate[cursor] || 0;
    const isToday = cursor === today;
    const isFuture = cursor > today;
    const isPast = cursor < today;
    const isExamDay = cursor === examDate;
    totalQuestionsTracked += count;

    let status = 'upcoming';
    let level = 0;
    if (!isFuture) {
      if (count === 0) {
        status = 'missed';
        level = -1;
        daysMissed += 1;
        if (isPast) pastDaysMissed += 1;
      } else if (count < goal) {
        status = count < partialMid ? 'partial-low' : 'partial-high';
        level = count < partialMid ? 1 : 2;
        daysPartial += 1;
      } else {
        daysMet += 1;
        if (count >= goal * 3) { status = 'met-4'; level = 6; }
        else if (count >= goal * 2) { status = 'met-3'; level = 5; }
        else if (count >= Math.ceil(goal * 1.5)) { status = 'met-2'; level = 4; }
        else { status = 'met-1'; level = 3; }
      }
    }

    days.push({ date: cursor, count, status, level, isToday, isExamDay, isFuture, isPast });
    cursor = addDaysToDateKey(cursor, 1);
  }

  // Current streak (consecutive days >= goal ending today, or yesterday if today still in progress)
  let currentStreak = 0;
  let streakCursor = (countsByDate[today] || 0) >= goal ? today : addDaysToDateKey(today, -1);
  while (streakCursor >= startDate && (countsByDate[streakCursor] || 0) >= goal) {
    currentStreak += 1;
    streakCursor = addDaysToDateKey(streakCursor, -1);
  }

  // Longest streak within tracked range
  let longestStreak = 0;
  let running = 0;
  for (const day of days) {
    if (day.isFuture) break;
    if (day.count >= goal) {
      running += 1;
      if (running > longestStreak) longestStreak = running;
    } else {
      running = 0;
    }
  }

  const todayCount = countsByDate[today] || 0;
  return {
    today,
    examDate,
    dailyGoal: goal,
    startDate,
    endDate,
    truncatedStart,
    todayCount,
    todayPercent: Math.min(100, Math.round((todayCount / goal) * 100)),
    todayBonus: Math.max(0, todayCount - goal),
    currentStreak,
    longestStreak,
    daysMet,
    daysPartial,
    daysMissed,
    pastDaysMissed,
    totalQuestionsTracked,
    daysRemaining: diffCalendarDays(today, examDate),
    days,
  };
}

function getAllBlockDefs(studyState) {
  const builtins = CONCEPT_TAXONOMY.map((c) => ({
    key: c.key,
    sectionId: c.sectionId,
    label: c.label,
    docUrl: c.docUrl,
    terms: c.terms,
    isCustom: false,
  }));
  const customs = (studyState.customBlocks || []).map((c) => ({
    key: c.key,
    sectionId: c.sectionId || 'section-2',
    label: c.label,
    docUrl: isAllowedDocUrl(c.docUrl) ? c.docUrl : framework.examGuideUrl,
    terms: String(c.label || '').toLowerCase().split(/\s+/).filter((w) => w.length >= 3),
    isCustom: true,
  }));
  return [...builtins, ...customs];
}

function getSectionNameById(sectionId) {
  const found = framework.sections.find((s) => s.id === sectionId);
  return found ? found.name : 'General';
}

function computeNextIntervalDays(currentInterval, rating, daysLeftToExam) {
  const base = Math.max(1, Number(currentInterval) || 3);
  let next = base;
  if (rating === 'hard') next = daysLeftToExam !== null && daysLeftToExam <= 5 ? 1 : 2;
  else if (rating === 'good') next = base < 3 ? 3 : base < 5 ? 5 : base < 7 ? 7 : Math.min(14, base + 3);
  else if (rating === 'easy') next = base < 5 ? 5 : base < 9 ? 9 : base < 14 ? 14 : Math.min(21, base + 5);
  else next = 5;
  if (typeof daysLeftToExam === 'number' && daysLeftToExam > 2 && daysLeftToExam <= 10) {
    next = Math.min(next, Math.max(1, Math.floor(daysLeftToExam * 0.6)));
  }
  return next;
}

function classifyQuestionForBlocks(q, blockDefs) {
  const haystack = `${q.question || ''} ${q.explanation || ''} ${(q.options || [])[q.correctIndex] || ''}`.toLowerCase();
  const hits = [];
  for (const b of blockDefs) {
    if (b.terms.length > 0 && b.terms.some((t) => haystack.includes(t))) {
      hits.push(b);
    }
  }
  return hits.slice(0, 3);
}

function computeKnowledgeBlocks(history, studyState) {
  const now = Date.now();
  const today = toLocalDateKey(now);
  const daysLeftToExam = diffCalendarDays(today, studyState.examDate);
  const examTargetMs = new Date(buildExamTargetIso(studyState.examDate, studyState.examTime)).getTime();
  const blockDefs = getAllBlockDefs(studyState);

  const stats = {};
  for (const b of blockDefs) {
    stats[b.key] = {
      correct: 0,
      wrong: 0,
      skipped: 0,
      total: 0,
      testTimeSec: 0,
      attemptCount: 0,
      lastPracticedAt: null,
      lastAttemptPct: null,
    };
  }

  for (const attempt of history) {
    const qs = Array.isArray(attempt.questions) ? attempt.questions : [];
    const attemptHitsByBlock = {};
    let totalHits = 0;

    for (const q of qs) {
      const blocks = classifyQuestionForBlocks(q, blockDefs);
      const isSkipped = q.userAnswer === null || q.userAnswer === undefined;
      const isCorrect = !isSkipped && Number(q.userAnswer) === Number(q.correctIndex);

      for (const b of blocks) {
        totalHits += 1;
        if (!attemptHitsByBlock[b.key]) attemptHitsByBlock[b.key] = { correct: 0, total: 0 };
        attemptHitsByBlock[b.key].total += 1;
        if (isCorrect) attemptHitsByBlock[b.key].correct += 1;

        const st = stats[b.key];
        st.total += 1;
        if (isSkipped) st.skipped += 1;
        else if (isCorrect) st.correct += 1;
        else st.wrong += 1;
      }
    }

    const attemptElapsed = Math.max(0, Number(attempt.elapsedSec || 0));
    const completedAt = attempt.completedAt || null;
    for (const [bKey, hit] of Object.entries(attemptHitsByBlock)) {
      const st = stats[bKey];
      st.attemptCount += 1;
      if (totalHits > 0 && attemptElapsed > 0) {
        st.testTimeSec += Math.round((hit.total / totalHits) * attemptElapsed);
      }
      if (completedAt && (!st.lastPracticedAt || completedAt > st.lastPracticedAt)) {
        st.lastPracticedAt = completedAt;
        st.lastAttemptPct = hit.total > 0 ? Math.round((hit.correct / hit.total) * 100) : null;
      }
    }
  }

  const blocks = blockDefs.map((b) => {
    const st = stats[b.key];
    const tracked = studyState.knowledgeBlocks?.[b.key] || {};
    const accuracyPct = st.total > 0 ? Math.round((st.correct / st.total) * 100) : null;
    const accuracyStatus = accuracyPct === null
      ? 'untested'
      : accuracyPct >= 75 ? 'strong' : accuracyPct >= 60 ? 'developing' : 'weak';

    const manualLast = tracked.lastReviewedAt || null;
    const testLast = st.lastPracticedAt || null;
    const useManualAsLatest = manualLast && (!testLast || manualLast >= testLast);
    const lastReviewedAt = useManualAsLatest ? manualLast : testLast;

    const defaultInterval = accuracyPct === null
      ? 5
      : accuracyPct >= 75 ? 7 : accuracyPct >= 60 ? 4 : 2;
    const intervalDays = Number(tracked.intervalDays) > 0
      ? Number(tracked.intervalDays)
      : defaultInterval;

    let nextDueAt = null;
    if (lastReviewedAt) {
      if (useManualAsLatest && tracked.nextDueAt) {
        nextDueAt = tracked.nextDueAt;
      } else {
        const lastMs = new Date(lastReviewedAt).getTime();
        if (!Number.isNaN(lastMs)) {
          nextDueAt = new Date(lastMs + intervalDays * 86_400_000).toISOString();
        }
      }
    }

    const lastMs = lastReviewedAt ? new Date(lastReviewedAt).getTime() : null;
    const dueMs = nextDueAt ? new Date(nextDueAt).getTime() : null;
    const msSinceReview = lastMs !== null && !Number.isNaN(lastMs) ? Math.max(0, now - lastMs) : null;
    const msUntilDue = dueMs !== null && !Number.isNaN(dueMs) ? dueMs - now : null;
    const intervalMs = intervalDays * 86_400_000;
    const freshnessPct = lastMs === null || dueMs === null
      ? 0
      : Math.max(0, Math.min(100, Math.round(((dueMs - now) / Math.max(1, dueMs - lastMs || intervalMs)) * 100)));

    let revisionStatus = 'never';
    if (msUntilDue !== null) {
      if (msUntilDue <= 0) revisionStatus = 'overdue';
      else if (msUntilDue <= 48 * 3_600_000) revisionStatus = 'due_soon';
      else revisionStatus = 'fresh';
    }

    const dueAfterExam = dueMs !== null && dueMs > examTargetMs && daysLeftToExam > 0;
    const manualStudySeconds = Math.max(0, Number(tracked.manualStudySeconds || 0));
    const totalStudySeconds = manualStudySeconds + st.testTimeSec;
    const reviewCount = Math.max(0, Number(tracked.manualReviewCount || 0)) + st.attemptCount;
    const sectionWeight = SECTION_WEIGHTS[b.sectionId] || 0.2;

    // Priority score for sorting "what to revise next"
    let priorityScore = 0;
    if (revisionStatus === 'overdue') priorityScore += 100 + Math.min(40, Math.abs(msUntilDue) / 86_400_000 * 6);
    else if (revisionStatus === 'due_soon') priorityScore += 65;
    else if (revisionStatus === 'never') priorityScore += 45;
    else priorityScore += 10;

    if (accuracyStatus === 'weak') priorityScore += 55;
    else if (accuracyStatus === 'developing') priorityScore += 28;
    else if (accuracyStatus === 'untested') priorityScore += 18;

    priorityScore += sectionWeight * 30;
    if (daysLeftToExam >= 0 && daysLeftToExam <= 10 && accuracyStatus === 'weak') priorityScore += 25;

    return {
      key: b.key,
      sectionId: b.sectionId,
      sectionName: getSectionNameById(b.sectionId),
      sectionShort: getSectionNameById(b.sectionId).split(':')[0],
      label: b.label,
      docUrl: b.docUrl,
      isCustom: b.isCustom,
      correct: st.correct,
      wrong: st.wrong,
      skipped: st.skipped,
      total: st.total,
      accuracyPct,
      accuracyStatus,
      lastReviewedAt,
      msSinceReview,
      nextDueAt,
      msUntilDue,
      intervalDays,
      freshnessPct,
      revisionStatus,
      dueAfterExam,
      manualStudySeconds,
      testStudySeconds: st.testTimeSec,
      totalStudySeconds,
      reviewCount,
      lastRating: tracked.lastRating || null,
      priorityScore: Math.round(priorityScore),
    };
  });

  blocks.sort((a, b) => b.priorityScore - a.priorityScore || (a.accuracyPct ?? 50) - (b.accuracyPct ?? 50));
  return blocks;
}

function updateKnowledgeBlocksFromCompletedTest(studyState, record) {
  const blockDefs = getAllBlockDefs(studyState);
  const qs = Array.isArray(record.questions) ? record.questions : [];
  const hitsByBlock = {};
  for (const q of qs) {
    const blocks = classifyQuestionForBlocks(q, blockDefs);
    for (const b of blocks) {
      if (!hitsByBlock[b.key]) hitsByBlock[b.key] = { correct: 0, total: 0 };
      hitsByBlock[b.key].total += 1;
      if (q.isCorrect) hitsByBlock[b.key].correct += 1;
    }
  }
  const daysLeftToExam = diffCalendarDays(toLocalDateKey(), studyState.examDate);
  const completedMs = new Date(record.completedAt).getTime();
  for (const [bKey, hit] of Object.entries(hitsByBlock)) {
    const pct = hit.total > 0 ? Math.round((hit.correct / hit.total) * 100) : 0;
    const rating = pct >= 75 ? 'easy' : pct >= 60 ? 'good' : 'hard';
    const existing = studyState.knowledgeBlocks[bKey] || { manualStudySeconds: 0, manualReviewCount: 0 };
    const nextInterval = computeNextIntervalDays(existing.intervalDays, rating, daysLeftToExam);
    const shouldUpdate = !existing.lastReviewedAt || record.completedAt >= existing.lastReviewedAt;
    if (shouldUpdate) {
      studyState.knowledgeBlocks[bKey] = {
        ...existing,
        lastReviewedAt: record.completedAt,
        intervalDays: nextInterval,
        nextDueAt: new Date(completedMs + nextInterval * 86_400_000).toISOString(),
        lastRating: rating,
      };
    }
  }
}

function syncKeywordsMarkdown(keywords) {
  const grouped = {};
  for (const kw of keywords) {
    const sec = kw.section || 'General';
    if (!grouped[sec]) grouped[sec] = [];
    grouped[sec].push(kw);
  }
  const lines = [
    '# GCP ACE Revision Keywords & Highlights',
    '',
    `_Auto-synced by GCP ACE MCQ Trainer · ${keywords.length} item${keywords.length === 1 ? '' : 's'} · Updated ${new Date().toISOString().slice(0, 19).replace('T', ' ')} UTC_`,
    '',
  ];
  if (keywords.length === 0) {
    lines.push('_No highlights saved yet. Select text while answering or reviewing questions to add items here._', '');
  } else {
    for (const [sec, items] of Object.entries(grouped).sort((a, b) => a[0].localeCompare(b[0]))) {
      lines.push(`## ${sec}`, '');
      for (const item of items) {
        const metaParts = [];
        if (item.topic) metaParts.push(`Topic: ${item.topic}`);
        if (item.savedAt) metaParts.push(item.savedAt.slice(0, 10));
        const meta = metaParts.length ? ` _(${metaParts.join(' · ')})_` : '';
        lines.push(`- **${item.text.replace(/\r?\n/g, ' ')}**${meta}`);
        if (item.note) lines.push(`  - Note: ${item.note.replace(/\r?\n/g, ' ')}`);
        if (item.questionSnippet) lines.push(`  - Context: ${item.questionSnippet.replace(/\r?\n/g, ' ').slice(0, 180)}`);
        if (item.docUrl && isAllowedDocUrl(item.docUrl)) lines.push(`  - Doc: ${item.docUrl}`);
      }
      lines.push('');
    }
  }
  fs.mkdirSync(path.dirname(KEYWORDS_MD_PATH), { recursive: true });
  fs.writeFileSync(KEYWORDS_MD_PATH, lines.join('\n'), { mode: 0o600 });
}

function classifyQuestionConcepts(q) {
  const haystack = `${q.question || ''} ${q.explanation || ''} ${(q.options || [])[q.correctIndex] || ''}`.toLowerCase();
  const hits = [];
  for (const c of CONCEPT_TAXONOMY) {
    if (c.terms.some((t) => haystack.includes(t))) {
      hits.push(c);
    }
  }
  return hits.slice(0, 2);
}

function normalizeSectionKey(raw) {
  const s = String(raw || '').trim();
  const m = s.match(/Section\s*([1-4])/i);
  if (m) {
    const found = framework.sections.find((sec) => sec.id === `section-${m[1]}`);
    if (found) return found.name;
  }
  return s || 'General';
}

function computeAnalytics() {
  const history = readJsonArray(HISTORY_PATH);
  const keywords = readJsonArray(KEYWORDS_JSON_PATH);
  const studyState = loadStudyState();

  let totalQuestions = 0;
  let totalCorrect = 0;
  let totalWrong = 0;
  let totalSkipped = 0;
  let totalElapsedSec = 0;

  // Seed all 4 official syllabus sections so charts always show the full blueprint
  const sectionMap = {};
  for (const sec of framework.sections) {
    sectionMap[sec.name] = {
      id: sec.id,
      shortName: sec.name.split(':')[0],
      subtitle: (sec.name.split(':')[1] || '').trim(),
      section: sec.name,
      weight: sec.weight,
      weightNumeric: SECTION_WEIGHTS[sec.id] || 0.25,
      correct: 0,
      wrong: 0,
      skipped: 0,
      total: 0,
    };
  }

  const topicMap = {};
  const conceptMap = {};
  const missedQuestions = [];

  for (const attempt of history) {
    totalElapsedSec += Number(attempt.elapsedSec || 0);
    const topicKey = String(attempt.topic || 'General').trim();
    if (!topicMap[topicKey]) {
      topicMap[topicKey] = { topic: topicKey, tests: 0, correct: 0, wrong: 0, skipped: 0, total: 0, lastAt: attempt.completedAt || '', sections: {} };
    }
    topicMap[topicKey].tests += 1;
    if ((attempt.completedAt || '') > topicMap[topicKey].lastAt) {
      topicMap[topicKey].lastAt = attempt.completedAt || '';
    }

    const qs = Array.isArray(attempt.questions) ? attempt.questions : [];
    for (const q of qs) {
      totalQuestions += 1;
      const isSkipped = q.userAnswer === null || q.userAnswer === undefined;
      const isCorrect = !isSkipped && Number(q.userAnswer) === Number(q.correctIndex);
      if (isSkipped) totalSkipped += 1;
      else if (isCorrect) totalCorrect += 1;
      else totalWrong += 1;

      topicMap[topicKey].total += 1;
      if (isSkipped) topicMap[topicKey].skipped += 1;
      else if (isCorrect) topicMap[topicKey].correct += 1;
      else topicMap[topicKey].wrong += 1;

      const secName = normalizeSectionKey(q.section);
      if (!sectionMap[secName]) {
        sectionMap[secName] = {
          id: 'section-other',
          shortName: secName.split(':')[0],
          subtitle: (secName.split(':')[1] || '').trim(),
          section: secName,
          weight: '',
          weightNumeric: 0,
          correct: 0,
          wrong: 0,
          skipped: 0,
          total: 0,
        };
      }
      sectionMap[secName].total += 1;
      if (isSkipped) sectionMap[secName].skipped += 1;
      else if (isCorrect) sectionMap[secName].correct += 1;
      else sectionMap[secName].wrong += 1;

      topicMap[topicKey].sections[secName] = (topicMap[topicKey].sections[secName] || 0) + 1;

      const concepts = classifyQuestionConcepts(q);
      for (const c of concepts) {
        if (!conceptMap[c.key]) {
          conceptMap[c.key] = { key: c.key, label: c.label, docUrl: c.docUrl, correct: 0, missed: 0, total: 0 };
        }
        conceptMap[c.key].total += 1;
        if (isCorrect) conceptMap[c.key].correct += 1;
        else conceptMap[c.key].missed += 1;
      }

      if (!isCorrect) {
        missedQuestions.push({
          topic: topicKey,
          section: secName,
          difficulty: q.difficulty || 'Medium',
          question: String(q.question || '').slice(0, 240),
          correctOption: Array.isArray(q.options) ? String(q.options[q.correctIndex] || '') : '',
          yourOption: isSkipped ? 'Skipped' : (Array.isArray(q.options) ? String(q.options[q.userAnswer] || '') : ''),
          explanation: String(q.explanation || ''),
          docUrl: isAllowedDocUrl(q.docUrl) ? q.docUrl : framework.examGuideUrl,
          completedAt: attempt.completedAt || '',
        });
      }
    }
  }

  const sections = Object.values(sectionMap)
    .map((s) => {
      const hasData = s.total > 0;
      const percent = hasData ? Math.round((s.correct / s.total) * 100) : 0;
      const status = !hasData
        ? 'untested'
        : percent >= 75 ? 'strong' : percent >= 60 ? 'developing' : 'weak';
      return { ...s, hasData, percent, status };
    })
    .sort((a, b) => a.id.localeCompare(b.id));

  // Weighted readiness across tested blueprint sections
  let weightedSum = 0;
  let weightTotal = 0;
  for (const s of sections) {
    if (s.hasData && s.weightNumeric > 0) {
      weightedSum += s.percent * s.weightNumeric;
      weightTotal += s.weightNumeric;
    }
  }
  const weightedReadinessPercent = weightTotal > 0 ? Math.round(weightedSum / weightTotal) : null;
  const untestedSectionsCount = sections.filter((s) => s.weightNumeric > 0 && !s.hasData).length;
  const weakAreas = sections.filter((s) => s.status === 'weak').sort((a, b) => a.percent - b.percent);
  const developingAreas = sections.filter((s) => s.status === 'developing').sort((a, b) => a.percent - b.percent);
  const strongAreas = sections.filter((s) => s.status === 'strong').sort((a, b) => b.percent - a.percent);

  let readinessVerdict = 'no_data';
  if (totalQuestions > 0) {
    const scoreRef = weightedReadinessPercent ?? (totalQuestions > 0 ? Math.round((totalCorrect / totalQuestions) * 100) : 0);
    if (scoreRef >= 75 && weakAreas.length === 0 && untestedSectionsCount === 0) readinessVerdict = 'ready';
    else if (scoreRef >= 70 && weakAreas.length === 0) readinessVerdict = 'approaching';
    else if (scoreRef >= 55) readinessVerdict = 'needs_focus';
    else readinessVerdict = 'critical';
  }

  const topics = Object.values(topicMap)
    .map((t) => {
      const percent = t.total > 0 ? Math.round((t.correct / t.total) * 100) : 0;
      const status = percent >= 75 ? 'strong' : percent >= 60 ? 'developing' : 'weak';
      const primarySection = Object.entries(t.sections).sort((a, b) => b[1] - a[1])[0]?.[0] || '';
      return {
        topic: t.topic,
        tests: t.tests,
        correct: t.correct,
        wrong: t.wrong,
        skipped: t.skipped,
        total: t.total,
        percent,
        status,
        lastAt: t.lastAt,
        primarySection,
      };
    })
    .sort((a, b) => a.percent - b.percent || b.total - a.total);

  const conceptsToRevise = Object.values(conceptMap)
    .filter((c) => c.missed > 0)
    .map((c) => ({
      ...c,
      accuracy: Math.round((c.correct / c.total) * 100),
      missRate: Math.round((c.missed / c.total) * 100),
    }))
    .sort((a, b) => b.missed - a.missed || b.missRate - a.missRate)
    .slice(0, 10);

  const strongConcepts = Object.values(conceptMap)
    .filter((c) => c.total >= 2 && c.correct / c.total >= 0.75)
    .map((c) => ({ ...c, accuracy: Math.round((c.correct / c.total) * 100) }))
    .sort((a, b) => b.accuracy - a.accuracy || b.total - a.total)
    .slice(0, 8);

  const streak = computeDailyStreak(history, studyState);
  const knowledgeBlocks = computeKnowledgeBlocks(history, studyState);
  const totalManualStudySeconds = knowledgeBlocks.reduce((acc, b) => acc + b.manualStudySeconds, 0);

  // Actionable focus recommendations for home & final-stretch readiness
  const focusRecommendations = [];
  for (const s of weakAreas) {
    focusRecommendations.push({
      kind: 'section',
      urgency: 'high',
      title: `${s.shortName}: ${s.subtitle}`,
      detail: `${s.percent}% accuracy (${s.correct}/${s.total}) · Weight ${s.weight}`,
      practiceTopic: s.subtitle || s.shortName,
    });
  }
  for (const b of knowledgeBlocks.filter((kb) => kb.revisionStatus === 'overdue').slice(0, 2)) {
    focusRecommendations.push({
      kind: 'revision',
      urgency: 'high',
      title: `Revise: ${b.label}`,
      detail: `Overdue for spaced revision${b.accuracyPct !== null ? ` · ${b.accuracyPct}% accuracy` : ''}`,
      practiceTopic: b.label,
      blockKey: b.key,
    });
  }
  for (const t of topics.filter((tp) => tp.status === 'weak').slice(0, 2)) {
    if (!focusRecommendations.some((r) => r.practiceTopic.toLowerCase() === t.topic.toLowerCase())) {
      focusRecommendations.push({
        kind: 'topic',
        urgency: 'medium',
        title: t.topic,
        detail: `${t.percent}% across ${t.tests} test${t.tests === 1 ? '' : 's'} (${t.correct}/${t.total})`,
        practiceTopic: t.topic,
      });
    }
  }
  if (focusRecommendations.length === 0) {
    for (const s of sections.filter((sec) => sec.weightNumeric > 0 && !sec.hasData).slice(0, 2)) {
      focusRecommendations.push({
        kind: 'untested',
        urgency: 'medium',
        title: `${s.shortName}: ${s.subtitle}`,
        detail: `Not tested yet · Weight ${s.weight}`,
        practiceTopic: s.subtitle || s.shortName,
      });
    }
  }

  const trend = history
    .slice(-16)
    .map((h) => ({
      id: h.id,
      topic: h.topic,
      mode: h.mode,
      score: h.score,
      total: h.total,
      percent: h.percent,
      completedAt: h.completedAt,
    }));

  const recentTests = [...history]
    .reverse()
    .map((h) => ({
      id: h.id,
      topic: h.topic,
      mode: h.mode,
      score: h.score,
      total: h.total,
      percent: h.percent,
      elapsedSec: h.elapsedSec || 0,
      completedAt: h.completedAt,
      wrongCount: (h.questions || []).filter((q) => q.userAnswer !== q.correctIndex).length,
    }));

  return {
    overview: {
      totalTests: history.length,
      totalQuestions,
      totalCorrect,
      totalWrong,
      totalSkipped,
      overallPercent: totalQuestions > 0 ? Math.round((totalCorrect / totalQuestions) * 100) : 0,
      weightedReadinessPercent,
      readinessVerdict,
      untestedSectionsCount,
      totalElapsedSec,
      totalStudySeconds: totalElapsedSec + totalManualStudySeconds,
      savedKeywordsCount: keywords.length,
    },
    studySettings: {
      examDate: studyState.examDate,
      examTime: studyState.examTime,
      dailyGoal: studyState.dailyGoal,
      planStartDate: studyState.planStartDate,
      examTargetIso: buildExamTargetIso(studyState.examDate, studyState.examTime),
    },
    streak,
    knowledgeBlocks,
    focusRecommendations: focusRecommendations.slice(0, 5),
    trend,
    sections,
    strongAreas,
    developingAreas,
    weakAreas,
    topics,
    conceptsToRevise,
    strongConcepts,
    recentMissed: missedQuestions.slice(-10).reverse(),
    recentTests,
  };
}

function stripHtmlToText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<nav[\s\S]*?<\/nav>/gi, ' ')
    .replace(/<header[\s\S]*?<\/header>/gi, ' ')
    .replace(/<footer[\s\S]*?<\/footer>/gi, ' ')
    .replace(/<aside[\s\S]*?<\/aside>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(h[1-6]|p|li|tr|div|br|pre)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
}

function extractTopicTokens(topic) {
  return topic
    .toLowerCase()
    .split(/[^a-z0-9/+.-]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && !['and', 'the', 'for', 'with', 'gcp', 'google', 'cloud', 'exam', 'ace', 'vs', 'on', 'in', 'of'].includes(t));
}

function matchSectionsForTopic(topic) {
  const lower = topic.toLowerCase();
  if (/\b(full|mixed|all|mock|complete|overall)\b/.test(lower)) {
    return framework.sections;
  }
  const tokens = extractTopicTokens(topic);
  const scored = framework.sections.map((section) => {
    let score = 0;
    for (const kw of section.keywords) {
      if (lower.includes(kw)) score += kw.includes(' ') ? 5 : 3;
      else if (tokens.some((tok) => kw.includes(tok) || tok.includes(kw))) score += 1;
    }
    return { section, score };
  });
  scored.sort((a, b) => b.score - a.score);
  const top = scored.filter((item) => item.score > 0).slice(0, 2).map((item) => item.section);
  return top.length > 0 ? top : framework.sections;
}

function matchDocsForTopic(topic) {
  const lower = topic.toLowerCase();
  const isFullMix = /\b(full|mixed|all|mock|complete|overall)\b/.test(lower);
  if (isFullMix) {
    // Diverse spread across core ACE domains
    const pickTitles = [
      'Associate Cloud Engineer Certification Guide',
      'IAM Overview',
      'Compute Engine Overview',
      'Google Kubernetes Engine (GKE) Overview',
      'VPC Overview',
      'Cloud Storage Overview',
      'Cloud Run Documentation',
    ];
    return framework.officialDocs.filter((doc) => pickTitles.includes(doc.title)).slice(0, 6);
  }

  const tokens = extractTopicTokens(topic);
  const scored = framework.officialDocs.map((doc) => {
    let score = 0;
    const titleLower = doc.title.toLowerCase();
    for (const tag of doc.tags) {
      if (lower.includes(tag)) score += tag.includes(' ') ? 6 : 4;
      else if (tokens.some((tok) => tag.includes(tok) || (tok.length >= 3 && tag === tok))) score += 2;
    }
    for (const tok of tokens) {
      if (titleLower.includes(tok)) score += 3;
    }
    return { doc, score };
  });

  scored.sort((a, b) => b.score - a.score);
  const matches = scored.filter((item) => item.score > 0).slice(0, 4).map((item) => item.doc);
  if (!matches.some((d) => d.url === framework.examGuideUrl)) {
    matches.push(framework.officialDocs[0]);
  }
  return matches.slice(0, 5);
}

async function fetchDocExcerpt(doc, topicTokens) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7000);
  try {
    const resp = await fetch(doc.url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'GCP-ACE-Study-Helper/1.0 (+local-personal-study)',
        Accept: 'text/html,application/xhtml+xml',
      },
    });
    if (!resp.ok) {
      return { title: doc.title, url: doc.url, excerpt: '', fetched: false, error: `HTTP ${resp.status}` };
    }
    const html = (await resp.text()).slice(0, 450_000);
    // Focus on <article> or <main> content if available to skip sidebar clutter
    const mainMatch =
      html.match(/<article[^>]*>([\s\S]*?)<\/article>/i) ||
      html.match(/<main[^>]*>([\s\S]*?)<\/main>/i);
    const bodyHtml = mainMatch ? mainMatch[1] : html;
    const text = stripHtmlToText(bodyHtml);

    // Pick paragraphs most relevant to the user's topic tokens, or lead paragraphs
    const lines = text.split('\n').map((l) => l.trim()).filter((l) => l.length > 40);
    let chosen = [];
    if (topicTokens.length > 0 && lines.length > 6) {
      const scored = lines.slice(0, 120).map((line, idx) => {
        const l = line.toLowerCase();
        let score = idx < 4 ? 1.5 : 0;
        for (const tok of topicTokens) {
          if (l.includes(tok)) score += 2;
        }
        return { line, idx, score };
      });
      scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
      const topIndices = scored.slice(0, 8).map((s) => s.idx).sort((a, b) => a - b);
      chosen = topIndices.map((i) => lines[i]);
    } else {
      chosen = lines.slice(0, 8);
    }

    const excerpt = chosen.join('\n').slice(0, 1800);
    return { title: doc.title, url: doc.url, excerpt, fetched: excerpt.length > 60 };
  } catch (err) {
    return {
      title: doc.title,
      url: doc.url,
      excerpt: '',
      fetched: false,
      error: err.name === 'AbortError' ? 'timeout' : err.message,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function getFreeModels(forceRefresh = false) {
  const age = Date.now() - modelsCache.fetchedAt;
  if (!forceRefresh && modelsCache.fetchedAt > 0 && age < 10 * 60 * 1000) {
    return modelsCache;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const resp = await fetch('https://openrouter.ai/api/v1/models', {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!resp.ok) throw new Error(`OpenRouter models API HTTP ${resp.status}`);
    const payload = await resp.json();
    const list = Array.isArray(payload?.data) ? payload.data : [];

    const filteredModels = list
      .filter((m) => {
        if (!m || typeof m.id !== 'string') return false;
        if (!FREE_TIER_ONLY) return true;
        if (m.id === 'openrouter/free') return true;
        const promptZero = Number(m?.pricing?.prompt) === 0;
        const compZero = Number(m?.pricing?.completion) === 0;
        const reqZero = Number(m?.pricing?.request ?? 0) === 0;
        const imgZero = Number(m?.pricing?.image ?? 0) === 0;
        return promptZero && compZero && reqZero && imgZero;
      })
      .map((m) => {
        const isFree =
          m.id === 'openrouter/free' ||
          (Number(m?.pricing?.prompt) === 0 && Number(m?.pricing?.completion) === 0);
        return {
          id: m.id,
          name: isFree || FREE_TIER_ONLY ? (m.name || m.id) : `${m.name || m.id} (paid)`,
          context_length: m.context_length || 0,
          isFree,
        };
      })
      .sort((a, b) => {
        if (a.id === 'openrouter/free') return -1;
        if (b.id === 'openrouter/free') return 1;
        if (a.isFree !== b.isFree) return a.isFree ? -1 : 1;
        return (b.context_length || 0) - (a.context_length || 0);
      });

    // Ensure openrouter/free is always first
    if (!filteredModels.some((m) => m.id === 'openrouter/free')) {
      filteredModels.unshift(FALLBACK_FREE_MODELS[0]);
    }

    const cap = FREE_TIER_ONLY ? 40 : 120;
    modelsCache = {
      fetchedAt: Date.now(),
      models: filteredModels.slice(0, cap),
      live: true,
    };
    return modelsCache;
  } catch {
    if (modelsCache.models.length === 0) {
      modelsCache = { fetchedAt: Date.now(), models: FALLBACK_FREE_MODELS, live: false };
    }
    return { ...modelsCache, live: false };
  } finally {
    clearTimeout(timer);
  }
}

function getApiKeyFromRequest(bodyKey) {
  const cleaned = typeof bodyKey === 'string' ? bodyKey.trim() : '';
  if (cleaned) return cleaned;
  return (process.env.OPENROUTER_API_KEY || '').trim();
}

function parseJsonFromModelContent(content) {
  if (typeof content !== 'string') throw new Error('Model returned empty content.');

  // Strip reasoning tags such as <think>...</think>
  let cleaned = content.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();

  // Strip markdown code fences if wrapped
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) cleaned = fenceMatch[1].trim();

  const tryParse = (candidate) => {
    const fixed = candidate.replace(/,\s*([}\]])/g, '$1');
    return JSON.parse(fixed);
  };

  try {
    return tryParse(cleaned);
  } catch {
    // Try extracting the outermost JSON object or array
    const objStart = cleaned.indexOf('{');
    const arrStart = cleaned.indexOf('[');
    let start = -1;
    let end = -1;
    if (objStart !== -1 && (arrStart === -1 || objStart < arrStart)) {
      start = objStart;
      end = cleaned.lastIndexOf('}');
    } else if (arrStart !== -1) {
      start = arrStart;
      end = cleaned.lastIndexOf(']');
    }
    if (start !== -1 && end > start) {
      return tryParse(cleaned.slice(start, end + 1));
    }
    throw new Error('Could not parse JSON from model response.');
  }
}

function normalizeQuestion(q, fallbackSection, fallbackUrl, idxOffset) {
  if (!q || typeof q !== 'object') return null;
  const questionText = String(q.question || q.stem || '').trim();
  if (questionText.length < 15) return null;

  let options = Array.isArray(q.options) ? q.options.map((o) => String(o || '').trim()).filter(Boolean) : [];
  if (options.length !== 4) return null;

  // Strip redundant leading "A. " / "B) " prefixes
  options = options.map((opt) => opt.replace(/^[A-Da-d][\.\)]\s+/, '').trim());

  let correctIndex = Number(q.correctIndex);
  if (!Number.isInteger(correctIndex) || correctIndex < 0 || correctIndex > 3) {
    const letter = String(q.correctAnswer || q.answer || '').trim().toUpperCase().replace(/[^A-D]/g, '');
    const map = { A: 0, B: 1, C: 2, D: 3 };
    correctIndex = map[letter] ?? -1;
  }
  if (correctIndex < 0 || correctIndex > 3) return null;

  const hint = String(q.hint || 'Think about Google Cloud best practices, least privilege, and managed service fit.').trim();
  const explanation = String(q.explanation || 'Review the referenced Google Cloud documentation for this concept.').trim();
  const section = String(q.section || q.domain || fallbackSection).trim();
  const difficultyRaw = String(q.difficulty || 'Medium').trim().toLowerCase();
  const difficulty = difficultyRaw.startsWith('e') ? 'Easy' : difficultyRaw.startsWith('h') ? 'Hard' : 'Medium';

  const rawDocUrl = String(q.docUrl || q.referenceUrl || '').trim();
  const docUrl = isAllowedDocUrl(rawDocUrl) ? rawDocUrl : fallbackUrl;

  return {
    id: `q-${Date.now()}-${idxOffset}-${Math.random().toString(36).slice(2, 6)}`,
    section,
    difficulty,
    question: questionText,
    options,
    correctIndex,
    hint,
    explanation,
    docUrl,
  };
}

function buildPrompts({ topic, count, batchNumber, totalBatches, totalCount, docs, sections, existingStems }) {
  const docsBlock = docs.length
    ? docs
        .map((d, i) => {
          const excerptPart = d.excerpt
            ? `\nOfficial excerpt:\n${d.excerpt}`
            : '\n(Live excerpt unavailable; rely strictly on canonical documentation at this URL.)';
          return `[Source ${i + 1}] ${d.title}\nURL: ${d.url}${excerptPart}`;
        })
        .join('\n\n')
    : `URL: ${framework.examGuideUrl}`;

  const sectionsBlock = sections
    .map((s) => `- ${s.name} (${s.weight})\n  ${s.objectives.join('\n  ')}`)
    .join('\n');

  const exemplarsBlock = framework.sampleQuestions
    .slice(0, 3)
    .map(
      (ex, i) =>
        `Exemplar ${i + 1} (${ex.style}):\nQ: ${ex.question}\nOptions: ${JSON.stringify(ex.options)}\ncorrectIndex: ${ex.correctIndex}\nHint: ${ex.hint}\nExplanation: ${ex.explanation}`
    )
    .join('\n\n');

  const avoidBlock =
    existingStems.length > 0
      ? `\nDO NOT repeat or closely paraphrase any of these already-generated questions:\n${existingStems
          .slice(-45)
          .map((s, i) => `${i + 1}. ${s.slice(0, 120)}`)
          .join('\n')}\n`
      : '';

  const systemPrompt = [
    `You are an expert Google Cloud Certified Associate Cloud Engineer (ACE) exam author.`,
    `Your job is to create high-accuracy, exam-standard multiple-choice questions grounded in official Google Cloud documentation (cloud.google.com).`,
    `Style and quality standards:\n${framework.styleRules.map((r, i) => `${i + 1}. ${r}`).join('\n')}`,
    `Respond ONLY with valid raw JSON (no markdown fences, no commentary before or after).`,
    `JSON schema:\n{\n  "questions": [\n    {\n      "section": "Section X: ...",\n      "difficulty": "Easy" | "Medium" | "Hard",\n      "question": "Scenario-based question text (use backticks around gcloud/kubectl commands, roles, flags, CIDR blocks)",\n      "options": ["Option A text", "Option B text", "Option C text", "Option D text"],\n      "correctIndex": 0,\n      "hint": "Concise conceptual clue without revealing the letter or exact command",\n      "explanation": "Why the right answer is best and briefly why each other option is wrong/suboptimal",\n      "docUrl": "https://cloud.google.com/..."\n    }\n  ]\n}`,
  ].join('\n\n');

  const userPrompt = [
    `Generate EXACTLY ${count} distinct GCP Associate Cloud Engineer (ACE) MCQs on the topic: "${topic}".`,
    `This is batch ${batchNumber} of ${totalBatches} (building a ${totalCount}-question set).`,
    `Include a balanced mix of difficulty (~25% Easy, ~50% Medium, ~25% Hard) and vary correctIndex across 0, 1, 2, and 3.`,
    `Relevant GCP ACE exam guide sections:\n${sectionsBlock}`,
    `Official Google Cloud Documentation source-of-truth references:\n${docsBlock}`,
    `Official-style sample question exemplars (match this rigor and structure, DO NOT copy these questions):\n${exemplarsBlock}`,
    avoidBlock,
    `Return ONLY the JSON object with a "questions" array containing exactly ${count} items.`,
  ]
    .filter(Boolean)
    .join('\n\n');

  return { systemPrompt, userPrompt };
}

async function ensureFreeModelAllowed(modelId) {
  if (!FREE_TIER_ONLY) return { allowed: true, model: modelId };
  const cleaned = String(modelId || '').trim();
  if (!cleaned || cleaned === 'openrouter/free') {
    return { allowed: true, model: 'openrouter/free' };
  }
  // Reject paid routing suffixes immediately
  if (/:(online|nitro|floor|exacto)\b/i.test(cleaned)) {
    return { allowed: false, reason: `Paid modifier in "${cleaned}" is blocked while FREE_TIER_ONLY=true.` };
  }
  const cache = await getFreeModels(false);
  const verifiedSet = new Set(cache.models.map((m) => m.id));
  if (verifiedSet.has(cleaned)) {
    return { allowed: true, model: cleaned };
  }
  // If models list was fetched live and does not include this model with $0 pricing, block it
  if (cache.live) {
    return {
      allowed: false,
      reason: `Model "${cleaned}" is not confirmed $0/token free on OpenRouter. Select a verified free model or openrouter/free.`,
    };
  }
  // When offline / models endpoint unreachable, only allow openrouter/free or fallback free allowlist
  if (FALLBACK_FREE_MODELS.some((m) => m.id === cleaned)) {
    return { allowed: true, model: cleaned };
  }
  return {
    allowed: false,
    reason: `Model "${cleaned}" cannot be verified as free right now; use openrouter/free.`,
  };
}

function extractMessageText(message) {
  if (!message || typeof message !== 'object') return '';
  if (typeof message.content === 'string' && message.content.trim()) {
    return message.content.trim();
  }
  if (Array.isArray(message.content)) {
    const joined = message.content
      .map((part) => (typeof part === 'string' ? part : part?.text || ''))
      .join('')
      .trim();
    if (joined) return joined;
  }
  // Some reasoning models occasionally leak final JSON into reasoning fields
  const reasoning = typeof message.reasoning === 'string'
    ? message.reasoning
    : typeof message.reasoning_content === 'string'
      ? message.reasoning_content
      : '';
  if (reasoning && reasoning.includes('"questions"') && reasoning.includes('{')) {
    return reasoning.trim();
  }
  return '';
}

async function callOpenRouter({ apiKey, model, systemPrompt, userPrompt, useOpenRouterWebSearch, includeReasoningNone = true }) {
  // Final hard guard right before calling OpenRouter
  const safeModel = FREE_TIER_ONLY && model !== 'openrouter/free' && /:(online|nitro|floor|exacto)\b/i.test(model)
    ? 'openrouter/free'
    : model;

  const payload = {
    model: safeModel,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    temperature: 0.45,
    max_tokens: MAX_TOKENS_PER_CALL,
  };

  // Disable thinking tokens so reasoning models (like Nemotron / LFM) return full JSON fast
  // instead of burning all max_tokens on internal reasoning with empty content.
  if (includeReasoningNone) {
    payload.reasoning = { effort: 'none' };
  }

  // Never attach paid plugins (like OpenRouter web search) when FREE_TIER_ONLY is enabled
  if (useOpenRouterWebSearch && !FREE_TIER_ONLY) {
    payload.plugins = [{ id: 'web', max_results: 4 }];
  }

  // Check real OpenRouter daily counter (cached 25s, costs 0 requests) before reserving a slot
  const remoteQuota = await fetchOpenRouterKeyQuota(apiKey, false);
  await acquireRateLimitSlot(remoteQuota?.usedToday ?? null, remoteQuota?.limitPerDay ?? null);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 90_000);
  try {
    const resp = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': `http://localhost:${PORT}`,
        'X-Title': 'GCP ACE MCQ Trainer',
      },
      body: JSON.stringify(payload),
    });

    const rawText = await resp.text();
    let json;
    try {
      json = JSON.parse(rawText);
    } catch {
      const err = new Error(`OpenRouter returned non-JSON (HTTP ${resp.status}): ${rawText.slice(0, 200)}`);
      err.status = resp.status;
      throw err;
    }

    if (!resp.ok) {
      const apiErr = json?.error?.message || `HTTP ${resp.status}`;
      const err = new Error(apiErr);
      err.status = resp.status;
      err.errorSource = resp.status === 429 ? 'upstream_provider' : 'openrouter';
      const retryAfter = resp.headers.get('retry-after');
      if (retryAfter && !Number.isNaN(Number(retryAfter))) {
        err.retryAfterSec = Number(retryAfter);
      }
      throw err;
    }

    const choice = json?.choices?.[0];
    const usedModel = json?.model || safeModel;
    const finishReason = choice?.finish_reason || 'unknown';
    const content = extractMessageText(choice?.message);
    if (!content) {
      const reasoningTokens = json?.usage?.completion_tokens_details?.reasoning_tokens;
      const compTokens = json?.usage?.completion_tokens;
      const detail =
        finishReason === 'length'
          ? ` (truncated at max_tokens=${MAX_TOKENS_PER_CALL}${reasoningTokens ? `, reasoning used ${reasoningTokens}/${compTokens} tokens` : ''})`
          : ` (finish_reason=${finishReason})`;
      const err = new Error(`Model "${usedModel}" returned empty content${detail}.`);
      err.errorSource = 'empty_content';
      throw err;
    }

    const quota = await getLiveQuotaSnapshot(apiKey, true);
    return { content, usedModel, usage: json?.usage || null, quota };
  } finally {
    clearTimeout(timer);
  }
}

async function serveStatic(reqPath, res) {
  let rel = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
  rel = path.normalize(rel).replace(/^(\.\.(\/|\\|$))+/, '');
  const fullPath = path.join(PUBLIC_DIR, rel);
  if (!fullPath.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  if (!fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  const ext = path.extname(fullPath).toLowerCase();
  res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
  fs.createReadStream(fullPath).pipe(res);
}

const server = http.createServer(async (req, res) => {
  try {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = reqUrl.pathname;

    // GET /api/config
    if (req.method === 'GET' && pathname === '/api/config') {
      const quota = await getLiveQuotaSnapshot(null, false);
      const studyState = loadStudyState();
      return sendJson(res, 200, {
        hasServerApiKey: Boolean((process.env.OPENROUTER_API_KEY || '').trim()),
        freeTierOnly: FREE_TIER_ONLY,
        quota,
        examName: framework.examName,
        examGuideUrl: framework.examGuideUrl,
        approximatePassingPercent: framework.approximatePassingPercent,
        quickTopics: framework.quickTopics,
        sections: framework.sections.map((s) => ({
          id: s.id,
          name: s.name,
          weight: s.weight,
        })),
        studySettings: {
          examDate: studyState.examDate,
          examTime: studyState.examTime,
          dailyGoal: studyState.dailyGoal,
          planStartDate: studyState.planStartDate,
          examTargetIso: buildExamTargetIso(studyState.examDate, studyState.examTime),
        },
      });
    }

    // ==================== STUDY SETTINGS, STREAK & REVISION ENDPOINTS ====================
    if (req.method === 'PUT' && pathname === '/api/study-settings') {
      const body = await readJsonBody(req);
      const studyState = loadStudyState();
      if (body.examDate !== undefined) {
        if (!isValidDateKey(body.examDate)) {
          return sendJson(res, 400, { error: 'Invalid examDate. Use YYYY-MM-DD format.' });
        }
        studyState.examDate = body.examDate;
      }
      if (body.examTime !== undefined) {
        if (!isValidTimeHHMM(body.examTime)) {
          return sendJson(res, 400, { error: 'Invalid examTime. Use HH:MM (24-hour) format.' });
        }
        studyState.examTime = body.examTime;
      }
      if (body.dailyGoal !== undefined) {
        const goal = Number(body.dailyGoal);
        if (!Number.isFinite(goal) || goal < 1 || goal > 500) {
          return sendJson(res, 400, { error: 'Daily goal must be between 1 and 500 questions.' });
        }
        studyState.dailyGoal = Math.round(goal);
      }
      if (body.planStartDate !== undefined && isValidDateKey(body.planStartDate)) {
        studyState.planStartDate = body.planStartDate;
      }
      saveStudyState(studyState);
      return sendJson(res, 200, { saved: true, analytics: computeAnalytics() });
    }

    if (req.method === 'POST' && pathname === '/api/activity') {
      const body = await readJsonBody(req);
      const studyState = loadStudyState();
      const dateKey = isValidDateKey(body.date) ? body.date : toLocalDateKey();
      const sessionId = String(body.sessionId || 'adhoc').trim();
      const questionKey = String(body.questionKey ?? '0').trim();
      const result = recordAnsweredQuestionInActivity(studyState, dateKey, sessionId, questionKey);
      if (result.added) saveStudyState(studyState);
      const history = readJsonArray(HISTORY_PATH);
      return sendJson(res, 200, { recorded: result.added, streak: computeDailyStreak(history, studyState) });
    }

    if (req.method === 'POST' && pathname === '/api/revision/log') {
      const body = await readJsonBody(req);
      const blockKey = String(body.blockKey || '').trim();
      const studyState = loadStudyState();
      const blockDefs = getAllBlockDefs(studyState);
      if (!blockDefs.some((b) => b.key === blockKey)) {
        return sendJson(res, 404, { error: 'Knowledge block not found.' });
      }
      const durationSec = Math.min(Math.max(Math.round(Number(body.durationSec || 0)), 0), 8 * 3600);
      const rating = ['hard', 'good', 'easy', 'auto'].includes(body.rating) ? body.rating : 'good';
      const nowIso = new Date().toISOString();
      const daysLeftToExam = diffCalendarDays(toLocalDateKey(), studyState.examDate);
      const prev = studyState.knowledgeBlocks[blockKey] || { manualStudySeconds: 0, manualReviewCount: 0, intervalDays: 3 };
      const nextInterval = computeNextIntervalDays(prev.intervalDays, rating, daysLeftToExam);
      studyState.knowledgeBlocks[blockKey] = {
        ...prev,
        lastReviewedAt: nowIso,
        intervalDays: nextInterval,
        nextDueAt: new Date(Date.now() + nextInterval * 86_400_000).toISOString(),
        manualStudySeconds: (Number(prev.manualStudySeconds) || 0) + durationSec,
        manualReviewCount: (Number(prev.manualReviewCount) || 0) + 1,
        lastRating: rating,
      };
      saveStudyState(studyState);
      return sendJson(res, 200, { logged: true, blockKey, intervalDays: nextInterval, analytics: computeAnalytics() });
    }

    if (req.method === 'POST' && pathname === '/api/revision/blocks') {
      const body = await readJsonBody(req);
      const label = String(body.label || '').trim().slice(0, 80);
      if (label.length < 2) {
        return sendJson(res, 400, { error: 'Block name must be at least 2 characters.' });
      }
      const sectionId = ['section-1', 'section-2', 'section-3', 'section-4'].includes(body.sectionId)
        ? body.sectionId
        : 'section-2';
      const docUrl = isAllowedDocUrl(body.docUrl) ? body.docUrl : framework.examGuideUrl;
      const studyState = loadStudyState();
      const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32) || 'block';
      const key = `custom-${slug}-${Date.now().toString(36).slice(-4)}`;
      studyState.customBlocks.push({ key, label, sectionId, docUrl, createdAt: new Date().toISOString() });
      saveStudyState(studyState);
      return sendJson(res, 201, { created: true, key, analytics: computeAnalytics() });
    }

    if (req.method === 'DELETE' && pathname.startsWith('/api/revision/blocks/')) {
      const targetKey = decodeURIComponent(pathname.slice('/api/revision/blocks/'.length));
      const studyState = loadStudyState();
      const next = (studyState.customBlocks || []).filter((b) => b.key !== targetKey);
      if (next.length === (studyState.customBlocks || []).length) {
        return sendJson(res, 404, { error: 'Custom knowledge block not found.' });
      }
      studyState.customBlocks = next;
      delete studyState.knowledgeBlocks[targetKey];
      saveStudyState(studyState);
      return sendJson(res, 200, { deleted: true, analytics: computeAnalytics() });
    }

    // GET /api/usage
    if (req.method === 'GET' && pathname === '/api/usage') {
      const quota = await getLiveQuotaSnapshot(null, reqUrl.searchParams.get('refresh') === '1');
      return sendJson(res, 200, { quota });
    }

    // ==================== HISTORY ENDPOINTS ====================
    if (req.method === 'GET' && pathname === '/api/history') {
      const history = readJsonArray(HISTORY_PATH);
      const id = reqUrl.searchParams.get('id');
      if (id) {
        const match = history.find((item) => item.id === id);
        if (!match) return sendJson(res, 404, { error: 'Saved test not found.' });
        return sendJson(res, 200, { attempt: match });
      }
      const summaries = [...history].reverse().map((h) => ({
        id: h.id,
        topic: h.topic,
        mode: h.mode,
        score: h.score,
        total: h.total,
        percent: h.percent,
        elapsedSec: h.elapsedSec || 0,
        completedAt: h.completedAt,
      }));
      return sendJson(res, 200, { history: summaries });
    }

    if (req.method === 'POST' && pathname === '/api/history') {
      const body = await readJsonBody(req, 5 * 1024 * 1024);
      const questions = Array.isArray(body.questions) ? body.questions : [];
      if (questions.length === 0) {
        return sendJson(res, 400, { error: 'Cannot save an empty test.' });
      }
      const history = readJsonArray(HISTORY_PATH);
      const attemptId = String(body.id || `test-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
      if (history.some((h) => h.id === attemptId)) {
        return sendJson(res, 200, { saved: true, duplicate: true, id: attemptId, totalTests: history.length });
      }

      const normalizedQuestions = questions.map((q) => {
        const ua = q.userAnswer === undefined || q.userAnswer === null ? null : Number(q.userAnswer);
        const ci = Number(q.correctIndex);
        return {
          section: String(q.section || 'General'),
          difficulty: String(q.difficulty || 'Medium'),
          question: String(q.question || ''),
          options: Array.isArray(q.options) ? q.options.map(String) : [],
          correctIndex: ci,
          userAnswer: Number.isInteger(ua) && ua >= 0 && ua <= 3 ? ua : null,
          isCorrect: ua !== null && ua === ci,
          flagged: Boolean(q.flagged),
          hint: String(q.hint || ''),
          explanation: String(q.explanation || ''),
          docUrl: isAllowedDocUrl(q.docUrl) ? q.docUrl : framework.examGuideUrl,
        };
      });

      const score = normalizedQuestions.filter((q) => q.isCorrect).length;
      const total = normalizedQuestions.length;
      const localDate = isValidDateKey(body.localDate) ? body.localDate : toLocalDateKey();
      const record = {
        id: attemptId,
        topic: String(body.topic || 'General').trim(),
        mode: body.mode === 'exam' ? 'exam' : 'review',
        timeLimitMin: Number(body.timeLimitMin || 60),
        elapsedSec: Math.max(0, Number(body.elapsedSec || 0)),
        score,
        total,
        percent: total > 0 ? Math.round((score / total) * 100) : 0,
        localDate,
        completedAt: new Date().toISOString(),
        questions: normalizedQuestions,
      };
      history.push(record);
      writeJsonFile(HISTORY_PATH, history);

      // Sync streak activity & spaced-repetition knowledge blocks
      try {
        const studyState = loadStudyState();
        normalizedQuestions.forEach((q, idx) => {
          if (q.userAnswer !== null && q.userAnswer !== undefined) {
            recordAnsweredQuestionInActivity(studyState, localDate, attemptId, String(idx));
          }
        });
        updateKnowledgeBlocksFromCompletedTest(studyState, record);
        saveStudyState(studyState);
      } catch {
        // non-fatal
      }

      return sendJson(res, 201, { saved: true, id: attemptId, totalTests: history.length });
    }

    if (req.method === 'DELETE' && pathname.startsWith('/api/history/')) {
      const targetId = decodeURIComponent(pathname.slice('/api/history/'.length));
      const history = readJsonArray(HISTORY_PATH);
      const next = history.filter((h) => h.id !== targetId);
      if (next.length === history.length) return sendJson(res, 404, { error: 'Saved test not found.' });
      writeJsonFile(HISTORY_PATH, next);
      return sendJson(res, 200, { deleted: true, id: targetId });
    }

    // ==================== KEYWORDS ENDPOINTS ====================
    if (req.method === 'GET' && pathname === '/api/keywords') {
      const keywords = readJsonArray(KEYWORDS_JSON_PATH);
      if (reqUrl.searchParams.get('format') === 'md') {
        syncKeywordsMarkdown(keywords);
        const md = fs.readFileSync(KEYWORDS_MD_PATH, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Disposition': 'attachment; filename="gcp-ace-keywords.md"',
        });
        res.end(md);
        return;
      }
      return sendJson(res, 200, { keywords, filePath: 'data/keywords.md' });
    }

    if (req.method === 'POST' && pathname === '/api/keywords') {
      const body = await readJsonBody(req);
      const text = String(body.text || '').trim().replace(/\s+/g, ' ').slice(0, 500);
      if (text.length < 2) {
        return sendJson(res, 400, { error: 'Highlight text must be at least 2 characters.' });
      }
      const keywords = readJsonArray(KEYWORDS_JSON_PATH);
      const norm = text.toLowerCase();
      const existing = keywords.find((k) => k.text.toLowerCase() === norm);
      if (existing) {
        return sendJson(res, 200, { saved: true, duplicate: true, keyword: existing, total: keywords.length });
      }
      const keyword = {
        id: `kw-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        text,
        note: String(body.note || '').trim().slice(0, 400),
        topic: String(body.topic || '').trim().slice(0, 120),
        section: normalizeSectionKey(body.section || 'General'),
        questionSnippet: String(body.questionSnippet || '').trim().slice(0, 220),
        docUrl: isAllowedDocUrl(body.docUrl) ? body.docUrl : '',
        savedAt: new Date().toISOString(),
      };
      keywords.unshift(keyword);
      writeJsonFile(KEYWORDS_JSON_PATH, keywords);
      syncKeywordsMarkdown(keywords);
      return sendJson(res, 201, { saved: true, keyword, total: keywords.length, filePath: 'data/keywords.md' });
    }

    if (req.method === 'DELETE' && pathname.startsWith('/api/keywords/')) {
      const targetId = decodeURIComponent(pathname.slice('/api/keywords/'.length));
      const keywords = readJsonArray(KEYWORDS_JSON_PATH);
      const next = keywords.filter((k) => k.id !== targetId);
      if (next.length === keywords.length) return sendJson(res, 404, { error: 'Keyword not found.' });
      writeJsonFile(KEYWORDS_JSON_PATH, next);
      syncKeywordsMarkdown(next);
      return sendJson(res, 200, { deleted: true, id: targetId, total: next.length });
    }

    // ==================== ANALYTICS ENDPOINTS ====================
    if (req.method === 'GET' && pathname === '/api/analytics') {
      return sendJson(res, 200, computeAnalytics());
    }

    if (req.method === 'POST' && pathname === '/api/analytics/tips') {
      const body = await readJsonBody(req);
      const apiKey = getApiKeyFromRequest(body.apiKey);
      if (!apiKey) return sendJson(res, 400, { error: 'OpenRouter API key is missing.' });
      const analytics = computeAnalytics();
      if (analytics.overview.totalTests === 0) {
        return sendJson(res, 400, { error: 'Complete at least one saved test first to generate personalized revision tips.' });
      }
      const keywords = readJsonArray(KEYWORDS_JSON_PATH).slice(0, 20).map((k) => k.text);
      const summaryPrompt = JSON.stringify({
        overallPercent: analytics.overview.overallPercent,
        totalTests: analytics.overview.totalTests,
        totalQuestions: analytics.overview.totalQuestions,
        sections: analytics.sections.map((s) => ({ section: s.section, accuracy: `${s.percent}%`, score: `${s.correct}/${s.total}`, status: s.status })),
        topWeakConcepts: analytics.conceptsToRevise.slice(0, 6).map((c) => ({ label: c.label, missed: `${c.missed}/${c.total}` })),
        sampleMissed: analytics.recentMissed.slice(0, 5).map((m) => ({ section: m.section, question: m.question, correct: m.correctOption })),
        savedKeywords: keywords,
      }, null, 2);

      const result = await callOpenRouter({
        apiKey,
        model: 'openrouter/free',
        systemPrompt: 'You are a concise, practical GCP Associate Cloud Engineer exam coach. Return plain Markdown bullet points only: (1) Top 3 Weak Areas to Fix First, (2) Specific Official GCP Concepts & gcloud Commands to Revise, (3) 3-Step Next Practice Plan.',
        userPrompt: `Analyze this learner's multi-test GCP ACE performance data and give concrete, focused revision advice grounded in Google Cloud best practices:\n\n${summaryPrompt}`,
        useOpenRouterWebSearch: false,
        includeReasoningNone: true,
      });
      return sendJson(res, 200, { tips: result.content, usedModel: result.usedModel, quota: result.quota });
    }

    // GET /api/models
    if (req.method === 'GET' && pathname === '/api/models') {
      const refresh = reqUrl.searchParams.get('refresh') === '1';
      const data = await getFreeModels(refresh);
      return sendJson(res, 200, {
        models: data.models,
        live: data.live,
        defaultModel: 'openrouter/free',
      });
    }

    // POST /api/ground
    if (req.method === 'POST' && pathname === '/api/ground') {
      const body = await readJsonBody(req);
      const topic = String(body.topic || '').trim();
      if (!topic) return sendJson(res, 400, { error: 'Topic is required.' });

      const sections = matchSectionsForTopic(topic);
      const docsMatched = matchDocsForTopic(topic);
      const topicTokens = extractTopicTokens(topic);

      // Optional user-supplied official cloud.google.com doc URL
      if (typeof body.customDocUrl === 'string' && body.customDocUrl.trim()) {
        const customUrl = body.customDocUrl.trim();
        if (isAllowedDocUrl(customUrl) && !docsMatched.some((d) => d.url === customUrl)) {
          docsMatched.unshift({ title: 'Custom Google Cloud Doc', url: customUrl, tags: [] });
        }
      }

      const docs = await Promise.all(docsMatched.map((doc) => fetchDocExcerpt(doc, topicTokens)));
      return sendJson(res, 200, {
        topic,
        sections: sections.map((s) => ({ id: s.id, name: s.name, weight: s.weight, objectives: s.objectives })),
        docs,
      });
    }

    // POST /api/generate-batch
    if (req.method === 'POST' && pathname === '/api/generate-batch') {
      const body = await readJsonBody(req);
      const topic = String(body.topic || '').trim();
      const count = Math.min(Math.max(Number(body.count) || 10, 1), 15);
      const batchNumber = Math.max(Number(body.batchNumber) || 1, 1);
      const totalBatches = Math.max(Number(body.totalBatches) || 1, 1);
      const totalCount = Math.max(Number(body.totalCount) || count, count);
      const requestedModel = String(body.model || 'openrouter/free').trim() || 'openrouter/free';
      const useOpenRouterWebSearch = Boolean(body.useOpenRouterWebSearch);
      const existingStems = Array.isArray(body.existingStems) ? body.existingStems.map(String) : [];

      if (!topic) return sendJson(res, 400, { error: 'Topic is required.' });

      if (FREE_TIER_ONLY && useOpenRouterWebSearch) {
        return sendJson(res, 403, {
          error: 'OpenRouter paid web search plugin is blocked because FREE_TIER_ONLY=true. Using free official cloud.google.com docs grounding instead.',
          quota: getQuotaSnapshot(),
        });
      }

      const modelCheck = await ensureFreeModelAllowed(requestedModel);
      const selectedModel = modelCheck.allowed ? modelCheck.model : 'openrouter/free';
      if (!modelCheck.allowed) {
        return sendJson(res, 403, {
          error: modelCheck.reason,
          quota: await getLiveQuotaSnapshot(null, false),
        });
      }

      const apiKey = getApiKeyFromRequest(body.apiKey);
      if (!apiKey) {
        return sendJson(res, 400, {
          error: 'OpenRouter API key is missing. Enter your key on the setup screen or set OPENROUTER_API_KEY in .env.',
        });
      }

      const sections = matchSectionsForTopic(topic);
      const docs = Array.isArray(body.docs) && body.docs.length > 0
        ? body.docs.slice(0, 6).map((d) => ({
            title: String(d.title || 'Google Cloud Documentation'),
            url: isAllowedDocUrl(d.url) ? d.url : framework.examGuideUrl,
            excerpt: String(d.excerpt || '').slice(0, 1800),
          }))
        : matchDocsForTopic(topic).map((d) => ({ title: d.title, url: d.url, excerpt: '' }));

      const { systemPrompt, userPrompt } = buildPrompts({
        topic,
        count,
        batchNumber,
        totalBatches,
        totalCount,
        docs,
        sections,
        existingStems,
      });

      // Prefer user's chosen model first, then retry openrouter/free (which auto-selects
      // another healthy free upstream provider on transient 429 / empty-content errors).
      const attempts = [
        { model: selectedModel, includeReasoningNone: true },
        { model: 'openrouter/free', includeReasoningNone: true },
        { model: 'openrouter/free', includeReasoningNone: true },
      ];

      let lastError = null;
      for (let i = 0; i < attempts.length; i++) {
        let attempt = attempts[i];
        try {
          let result;
          try {
            result = await callOpenRouter({
              apiKey,
              model: attempt.model,
              systemPrompt,
              userPrompt,
              useOpenRouterWebSearch,
              includeReasoningNone: attempt.includeReasoningNone,
            });
          } catch (innerErr) {
            // If a specific provider rejects the `reasoning` field with HTTP 400, retry once without it
            if (innerErr.status === 400 && /reasoning/i.test(innerErr.message) && attempt.includeReasoningNone) {
              result = await callOpenRouter({
                apiKey,
                model: attempt.model,
                systemPrompt,
                userPrompt,
                useOpenRouterWebSearch,
                includeReasoningNone: false,
              });
            } else {
              throw innerErr;
            }
          }

          const parsed = parseJsonFromModelContent(result.content);
          const rawList = Array.isArray(parsed)
            ? parsed
            : Array.isArray(parsed?.questions)
              ? parsed.questions
              : [];

          const fallbackSection = sections[0]?.name || 'Section 2: Planning and implementing a cloud solution';
          const fallbackUrl = docs[0]?.url || framework.examGuideUrl;
          const seen = new Set(existingStems.map((s) => s.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 80)));

          const questions = [];
          for (let j = 0; j < rawList.length; j++) {
            const norm = normalizeQuestion(rawList[j], fallbackSection, fallbackUrl, j);
            if (!norm) continue;
            const fingerprint = norm.question.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 80);
            if (seen.has(fingerprint)) continue;
            seen.add(fingerprint);
            questions.push(norm);
          }

          if (questions.length === 0) {
            const err = new Error(`Model "${result.usedModel}" did not return valid MCQ JSON items.`);
            err.errorSource = 'invalid_json';
            throw err;
          }

          return sendJson(res, 200, {
            questions,
            usedModel: result.usedModel,
            fallbackUsed: attempt.model !== selectedModel,
            usage: result.usage,
            quota: result.quota,
          });
        } catch (err) {
          lastError = err;
          // Stop immediately on auth, billing, forbidden, or our local daily cap
          if (
            err.status === 401 ||
            err.status === 402 ||
            err.status === 403 ||
            err.errorSource === 'local_daily_cap'
          ) {
            break;
          }
          // Back off smoothly on upstream provider 429 before retrying openrouter/free
          if (err.status === 429 && i < attempts.length - 1) {
            const backoffMs = Math.min((err.retryAfterSec ? err.retryAfterSec * 1000 : 4000 * (i + 1)), 12_000);
            await sleepMs(backoffMs);
          }
        }
      }

      const status = lastError?.status === 401 || lastError?.status === 402 || lastError?.status === 403 || lastError?.status === 429
        ? lastError.status
        : 502;
      return sendJson(res, status, {
        error: lastError?.message || 'Failed to generate questions from OpenRouter.',
        errorSource: lastError?.errorSource || 'openrouter',
        status,
        retryAfterSec: lastError?.retryAfterSec || null,
        quota: await getLiveQuotaSnapshot(apiKey, true),
      });
    }

    if (req.method === 'GET' || req.method === 'HEAD') {
      return serveStatic(pathname, res);
    }

    return sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    console.error('Server error:', err);
    return sendJson(res, 500, { error: err.message || 'Internal server error' });
  }
});

server.listen(PORT, HOST, () => {
  const keyStatus = (process.env.OPENROUTER_API_KEY || '').trim()
    ? 'OPENROUTER_API_KEY loaded from environment'
    : 'No server OPENROUTER_API_KEY set (enter key in the browser UI or .env)';
  console.log(`\nGCP ACE MCQ Trainer running at http://localhost:${PORT}`);
  console.log(`Status: ${keyStatus}`);
  console.log(
    `Free-tier lock: ${FREE_TIER_ONLY ? 'ON ($0 models only, paid web plugin blocked)' : 'OFF'} | Limits: ${MAX_REQUESTS_PER_MINUTE} req/min, ${MIN_INTERVAL_MS}ms spacing, ${MAX_REQUESTS_PER_DAY} req/day UTC\n`
  );
});
