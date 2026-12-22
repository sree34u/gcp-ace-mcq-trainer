const STORAGE_KEYS = {
  apiKey: 'gcp_ace_openrouter_key',
  model: 'gcp_ace_openrouter_model',
  session: 'gcp_ace_active_session',
};

const LETTERS = ['A', 'B', 'C', 'D'];
const BATCH_SIZE = 10;

const state = {
  config: null,
  hasServerApiKey: false,
  freeTierOnly: true,
  quota: null,
  energyTimerId: null,
  approximatePassingPercent: 70,

  // Active session
  sessionId: '',
  historySaved: false,
  topic: '',
  targetCount: 30,
  timeLimitMin: 60,
  mode: 'review', // 'review' | 'exam'
  questions: [],
  answers: {}, // { [questionIndex]: optionIndex }
  hintsOpen: {}, // { [questionIndex]: true }
  flagged: {}, // { [questionIndex]: true }
  currentIndex: 0,
  remainingSec: 3600,
  elapsedSec: 0,
  submitted: false,
  reviewFilter: 'wrong',
  docs: [],
  isGenerating: false,
  genAbort: false,
  timerId: null,
  quizStarted: false,

  // Highlights & Insights cache
  keywords: [],
  pendingHighlightContext: null,
  toastTimerId: null,
};

// DOM helper
const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatRichText(str) {
  const escaped = escapeHtml(str);
  return escaped.replace(/`([^`]+)`/g, '<code>$1</code>');
}

function safeDocUrl(url) {
  try {
    const u = new URL(url);
    if (u.protocol === 'https:' && (u.hostname === 'cloud.google.com' || u.hostname === 'docs.cloud.google.com')) {
      return u.toString();
    }
  } catch {
    // ignore
  }
  return 'https://cloud.google.com/learn/certification/cloud-engineer';
}

function formatTime(totalSeconds) {
  const s = Math.max(0, Math.floor(totalSeconds));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  if (hrs > 0) {
    return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function formatCountdown(totalSeconds) {
  const s = Math.max(0, Math.floor(totalSeconds));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  return `${hrs}h ${String(mins).padStart(2, '0')}m ${String(secs).padStart(2, '0')}s`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function showToast(message) {
  const el = $('toast');
  el.textContent = message;
  el.classList.remove('hidden');
  if (state.toastTimerId) clearTimeout(state.toastTimerId);
  state.toastTimerId = setTimeout(() => el.classList.add('hidden'), 2600);
}

function showView(viewId) {
  hideHighlightPopover();
  for (const id of ['view-setup', 'view-generating', 'view-quiz', 'view-results', 'view-insights']) {
    $(id).classList.toggle('hidden', id !== viewId);
  }
  const inQuiz = viewId === 'view-quiz';
  $('topbar-quiz-controls').classList.toggle('hidden', !inQuiz);
  $('topbar-home-link').classList.toggle('hidden', inQuiz);
}

// ==================== ENERGY / HEALTH BAR ====================
function renderQuotaBadge(quota) {
  if (!quota) return;
  state.quota = { ...quota, _receivedAt: Date.now() };

  const pct = typeof quota.percentRemaining === 'number'
    ? quota.percentRemaining
    : (quota.limitPerDay > 0 ? Math.round((quota.remainingToday / quota.limitPerDay) * 100) : 0);
  const levelClass = pct > 50 ? 'energy-good' : pct >= 20 ? 'energy-mid' : 'energy-low';
  const pillClass = pct > 50 ? 'pill-success' : pct >= 20 ? 'pill-warn' : 'pill-wrong';

  // Setup badge
  const qb = $('quota-badge');
  const suffix = quota.source === 'openrouter_live' ? ' (OpenRouter live)' : ' today';
  qb.textContent = `Free quota: ${quota.remainingToday}/${quota.limitPerDay} left${suffix}`;
  qb.classList.remove('hidden');
  qb.className = `pill ${pct <= 20 ? 'pill-wrong' : 'pill-info'}`;

  // Compact topbar energy bar
  $('topbar-energy').classList.remove('hidden');
  $('mini-energy-fill').style.width = `${pct}%`;
  $('mini-energy-fill').className = `energy-fill ${levelClass}`;
  $('mini-energy-text').textContent = `${quota.remainingToday}/${quota.limitPerDay}`;

  // Rich Setup energy health bar
  $('setup-energy-card').classList.remove('hidden');
  $('energy-fill').style.width = `${pct}%`;
  $('energy-fill').className = `energy-fill ${levelClass}`;
  $('energy-track').setAttribute('aria-valuenow', String(pct));
  $('energy-count-badge').textContent = `${quota.remainingToday} / ${quota.limitPerDay} (${pct}%)`;
  $('energy-count-badge').className = `pill ${pillClass}`;

  const sourceLabel = quota.source === 'openrouter_live' ? 'Synced live from OpenRouter' : 'Local daily tracker';
  const setsPossible = Math.floor(quota.remainingToday / 3);
  $('energy-subtitle').textContent =
    `${sourceLabel} · Enough for ~${setsPossible} thirty-Q sets before recharge`;

  const spendStr = typeof quota.spendUsd === 'number' ? `$${quota.spendUsd.toFixed(2)} spent` : '$0.00 spent';
  const capStr = quota.keyLimitUsd ? ` · Key cap $${Number(quota.keyLimitUsd).toFixed(2)}` : '';
  $('energy-spend-note').textContent = `${spendStr}${capStr} · Free Tier`;

  updateEnergyCountdown();
  if (!state.energyTimerId) {
    state.energyTimerId = setInterval(updateEnergyCountdown, 1000);
  }
}

function updateEnergyCountdown() {
  const q = state.quota;
  if (!q || !q.resetsAtIso) return;
  const resetMs = new Date(q.resetsAtIso).getTime();
  const secsLeft = Math.max(0, Math.floor((resetMs - Date.now()) / 1000));
  const localTime = new Date(resetMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const text = secsLeft === 0
    ? 'Recharged! Click Refresh to update.'
    : `Full recharge in ${formatCountdown(secsLeft)} (${localTime} local · 00:00 UTC)`;
  $('energy-reset-countdown').textContent = text;
  $('topbar-energy').title = `OpenRouter Free-Tier Energy: ${q.remainingToday}/${q.limitPerDay} left · ${text}`;
}

async function refreshEnergy(forceRefresh = true) {
  try {
    const resp = await fetch(`/api/usage${forceRefresh ? '?refresh=1' : ''}`);
    if (resp.ok) {
      const data = await resp.json();
      if (data.quota) renderQuotaBadge(data.quota);
    }
  } catch {
    // ignore transient offline
  }
}

// ==================== PERSISTENCE (ACTIVE SESSION) ====================
function saveSession() {
  if (state.questions.length === 0) return;
  try {
    const payload = {
      sessionId: state.sessionId,
      historySaved: state.historySaved,
      topic: state.topic,
      targetCount: state.targetCount,
      timeLimitMin: state.timeLimitMin,
      mode: state.mode,
      questions: state.questions,
      answers: state.answers,
      flagged: state.flagged,
      currentIndex: state.currentIndex,
      remainingSec: state.remainingSec,
      elapsedSec: state.elapsedSec,
      submitted: state.submitted,
      savedAt: Date.now(),
    };
    localStorage.setItem(STORAGE_KEYS.session, JSON.stringify(payload));
  } catch {
    // ignore quota errors
  }
}

function clearSavedSession() {
  try { localStorage.removeItem(STORAGE_KEYS.session); } catch { /* ignore */ }
}

function loadSavedSessionBanner() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.session);
    if (!raw) {
      $('resume-banner').classList.add('hidden');
      return;
    }
    const saved = JSON.parse(raw);
    if (!saved || !Array.isArray(saved.questions) || saved.questions.length === 0) return;
    const answeredCount = Object.keys(saved.answers || {}).length;
    const statusLabel = saved.submitted ? 'Completed' : 'In progress';
    $('resume-banner-text').textContent =
      ` "${saved.topic}" · ${saved.questions.length} Qs · ${saved.mode === 'exam' ? 'Exam Mode' : 'Review Mode'} · ${answeredCount} answered (${statusLabel})`;
    $('resume-banner').classList.remove('hidden');
  } catch {
    clearSavedSession();
  }
}

async function saveCompletedTestToHistory() {
  if (state.questions.length === 0) return;
  if (!state.sessionId) state.sessionId = `test-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const payload = {
    id: state.sessionId,
    topic: state.topic,
    mode: state.mode,
    timeLimitMin: state.timeLimitMin,
    elapsedSec: state.elapsedSec,
    questions: state.questions.map((q, idx) => ({
      section: q.section,
      difficulty: q.difficulty,
      question: q.question,
      options: q.options,
      correctIndex: q.correctIndex,
      userAnswer: state.answers[idx] !== undefined ? state.answers[idx] : null,
      flagged: Boolean(state.flagged[idx]),
      hint: q.hint,
      explanation: q.explanation,
      docUrl: q.docUrl,
    })),
  };
  try {
    const resp = await fetch('/api/history', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (resp.ok) {
      state.historySaved = true;
      saveSession();
      $('res-saved-pill').classList.remove('hidden');
      $('res-saved-pill').textContent = 'Saved to data/history.json ✓';
    }
  } catch {
    // non-fatal
  }
}

// ==================== HIGHLIGHT / KEYWORDS ====================
function getActiveQuestionContext() {
  if (!$('view-quiz').classList.contains('hidden')) {
    const q = state.questions[state.currentIndex];
    if (q) {
      return {
        topic: state.topic,
        section: q.section,
        questionSnippet: q.question.slice(0, 200),
        docUrl: q.docUrl,
      };
    }
  }
  return {
    topic: state.topic || 'General',
    section: 'General',
    questionSnippet: '',
    docUrl: '',
  };
}

function hideHighlightPopover() {
  $('highlight-popover').classList.add('hidden');
}

function onTextSelectionMouseUp(e) {
  // Only activate inside Quiz or Results views
  const inQuiz = !$('view-quiz').classList.contains('hidden');
  const inResults = !$('view-results').classList.contains('hidden');
  if (!inQuiz && !inResults) return;
  if (e.target.closest('#highlight-popover') || e.target.closest('#kw-modal')) return;

  setTimeout(() => {
    const sel = window.getSelection();
    const text = sel ? sel.toString().trim().replace(/\s+/g, ' ') : '';
    if (!text || text.length < 2 || text.length > 500) {
      hideHighlightPopover();
      return;
    }

    // Derive question context (works for both Quiz view and individual Review cards!)
    let ctx = getActiveQuestionContext();
    const reviewCard = sel.anchorNode?.parentElement?.closest?.('.review-card');
    if (reviewCard && reviewCard.dataset.qidx !== undefined) {
      const q = state.questions[Number(reviewCard.dataset.qidx)];
      if (q) {
        ctx = {
          topic: state.topic,
          section: q.section,
          questionSnippet: q.question.slice(0, 200),
          docUrl: q.docUrl,
        };
      }
    }

    state.pendingHighlightContext = { text, ...ctx };
    const range = sel.getRangeAt(0);
    const rect = range.getBoundingClientRect();
    const pop = $('highlight-popover');
    const top = Math.max(48, rect.top - 10);
    const left = Math.min(window.innerWidth - 90, Math.max(90, rect.left + rect.width / 2));
    pop.style.top = `${top}px`;
    pop.style.left = `${left}px`;
    pop.classList.remove('hidden');
  }, 20);
}

async function saveKeywordItem({ text, note = '', topic = '', section = 'General', questionSnippet = '', docUrl = '' }) {
  try {
    const resp = await fetch('/api/keywords', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, note, topic, section, questionSnippet, docUrl }),
    });
    const data = await resp.json();
    if (!resp.ok) {
      showToast(data.error || 'Could not save highlight');
      return false;
    }
    showToast(data.duplicate ? 'Already saved in keywords.md' : 'Saved to keywords.md ✓');
    return true;
  } catch {
    showToast('Could not reach local server to save highlight');
    return false;
  }
}

function openKeywordModal(ctx) {
  state.pendingHighlightContext = ctx || getActiveQuestionContext();
  $('kw-input-text').value = '';
  $('kw-input-note').value = '';
  $('kw-modal').classList.remove('hidden');
  $('kw-input-text').focus();
}

function closeKeywordModal() {
  $('kw-modal').classList.add('hidden');
}

// ==================== INITIALIZATION ====================
async function init() {
  const savedKey = localStorage.getItem(STORAGE_KEYS.apiKey) || '';
  if (savedKey) $('input-api-key').value = savedKey;

  try {
    const resp = await fetch('/api/config');
    const cfg = await resp.json();
    state.config = cfg;
    state.hasServerApiKey = Boolean(cfg.hasServerApiKey);
    state.freeTierOnly = cfg.freeTierOnly !== false;
    state.approximatePassingPercent = cfg.approximatePassingPercent || 70;
    if (state.hasServerApiKey) {
      $('server-key-badge').classList.remove('hidden');
      $('input-api-key').placeholder = 'Optional — server .env key already configured';
    }
    if (state.freeTierOnly) {
      $('free-lock-badge').classList.remove('hidden');
      const webChk = $('chk-openrouter-web');
      webChk.checked = false;
      webChk.disabled = true;
      $('openrouter-web-label').textContent = 'OpenRouter Web Search plugin (Blocked by Free-Tier Lock)';
      $('openrouter-web-desc').textContent =
        'Disabled because FREE_TIER_ONLY=true on the server. Free official cloud.google.com docs grounding is used instead ($0).';
    }
    renderQuotaBadge(cfg.quota);
    renderQuickTopics(cfg.quickTopics || []);
  } catch {
    showSetupError('Could not reach local backend server. Make sure `node server.mjs` is running.');
  }

  loadModels(false);
  loadSavedSessionBanner();
  bindEvents();
  showView('view-setup');
}

function renderQuickTopics(topics) {
  const container = $('quick-topics');
  container.innerHTML = '';
  for (const t of topics) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'chip';
    btn.textContent = t.label;
    btn.addEventListener('click', () => {
      $('input-topic').value = t.label;
      for (const el of container.querySelectorAll('.chip')) el.classList.remove('active');
      btn.classList.add('active');
    });
    container.appendChild(btn);
  }
}

async function loadModels(forceRefresh) {
  const select = $('select-model');
  const status = $('model-status-text');
  const savedModel = localStorage.getItem(STORAGE_KEYS.model) || 'openrouter/free';
  status.textContent = 'Checking live free-tier models from OpenRouter…';
  try {
    const resp = await fetch(`/api/models${forceRefresh ? '?refresh=1' : ''}`);
    const data = await resp.json();
    const models = Array.isArray(data.models) ? data.models : [];
    select.innerHTML = '';
    for (const m of models) {
      const opt = document.createElement('option');
      opt.value = m.id;
      const ctx = m.context_length ? ` · ${Math.round(m.context_length / 1000)}k ctx` : '';
      opt.textContent = `${m.name}${ctx}`;
      select.appendChild(opt);
    }
    select.value = models.some((m) => m.id === savedModel) ? savedModel : 'openrouter/free';
    status.textContent = data.live
      ? `Loaded ${models.length} live $0/token free models from OpenRouter (default: openrouter/free).`
      : 'Using default free-tier model list (could not reach OpenRouter models endpoint right now).';
  } catch {
    status.textContent = 'Using default openrouter/free model.';
  }
}

function showSetupError(msg) {
  const el = $('setup-error');
  el.textContent = msg;
  el.classList.remove('hidden');
}

function hideSetupError() {
  $('setup-error').classList.add('hidden');
}

// ==================== EVENTS ====================
function bindEvents() {
  $('brand-home').addEventListener('click', () => {
    if (!$('view-quiz').classList.contains('hidden')) return;
    loadSavedSessionBanner();
    showView('view-setup');
  });
  $('btn-refresh-energy').addEventListener('click', () => refreshEnergy(true));
  $('btn-open-insights').addEventListener('click', openInsightsView);
  $('btn-results-insights').addEventListener('click', openInsightsView);
  $('btn-insights-back').addEventListener('click', () => {
    loadSavedSessionBanner();
    showView('view-setup');
  });

  $('setup-form').addEventListener('submit', onStartSetup);
  $('btn-toggle-key').addEventListener('click', () => {
    const inp = $('input-api-key');
    const isPwd = inp.type === 'password';
    inp.type = isPwd ? 'text' : 'password';
    $('btn-toggle-key').textContent = isPwd ? 'Hide' : 'Show';
  });
  $('btn-refresh-models').addEventListener('click', () => loadModels(true));
  $('input-topic').addEventListener('input', () => {
    for (const el of $('quick-topics').querySelectorAll('.chip')) el.classList.remove('active');
  });

  // Resume / discard
  $('btn-resume-session').addEventListener('click', resumeSavedSession);
  $('btn-discard-session').addEventListener('click', () => {
    clearSavedSession();
    $('resume-banner').classList.add('hidden');
  });

  // Generating view buttons
  $('btn-cancel-gen').addEventListener('click', () => {
    state.genAbort = true;
    stopTimer();
    showView(state.questions.length > 0 && state.quizStarted ? 'view-quiz' : 'view-setup');
  });
  $('btn-start-early').addEventListener('click', () => enterQuizView());
  $('btn-retry-gen').addEventListener('click', () => continueGenerating());

  // Quiz controls
  $('btn-prev').addEventListener('click', () => navigateTo(state.currentIndex - 1));
  $('btn-next').addEventListener('click', () => navigateTo(state.currentIndex + 1));
  $('btn-flag').addEventListener('click', toggleFlagCurrent);
  $('btn-save-keyword-q').addEventListener('click', () => openKeywordModal(getActiveQuestionContext()));
  $('btn-hint').addEventListener('click', toggleHintCurrent);
  $('btn-submit-top').addEventListener('click', () => confirmAndSubmit());
  $('btn-submit-side').addEventListener('click', () => confirmAndSubmit());
  $('btn-finish-bottom').addEventListener('click', () => confirmAndSubmit());
  $('btn-exit-quiz').addEventListener('click', () => {
    const ok = confirm('Return to setup? Your current session is saved locally so you can resume.');
    if (!ok) return;
    stopTimer();
    saveSession();
    loadSavedSessionBanner();
    showView('view-setup');
  });

  // Results controls
  for (const btn of document.querySelectorAll('.filter-btn')) {
    btn.addEventListener('click', () => {
      state.reviewFilter = btn.dataset.filter;
      for (const b of document.querySelectorAll('.filter-btn')) {
        b.classList.toggle('active', b === btn);
      }
      renderReviewList();
    });
  }
  $('btn-retry-wrong').addEventListener('click', retryWrongOnly);
  $('btn-new-session').addEventListener('click', () => {
    stopTimer();
    loadSavedSessionBanner();
    showView('view-setup');
  });

  // Insights & Keywords controls
  $('ins-kw-filter').addEventListener('change', renderKeywordsList);
  $('btn-add-kw-manual').addEventListener('click', () =>
    openKeywordModal({ topic: state.topic || 'General', section: 'General', questionSnippet: '', docUrl: '' })
  );
  $('btn-copy-kw-md').addEventListener('click', async () => {
    try {
      const resp = await fetch('/api/keywords?format=md');
      const md = await resp.text();
      await navigator.clipboard.writeText(md);
      showToast('Copied keywords.md to clipboard ✓');
    } catch {
      showToast('Could not copy — use Download .md instead');
    }
  });
  $('btn-gen-ai-tips').addEventListener('click', generateAiTips);

  // Floating highlight button
  document.addEventListener('mouseup', onTextSelectionMouseUp);
  $('highlight-popover').addEventListener('mousedown', (e) => {
    e.preventDefault(); // preserve text selection
  });
  $('highlight-popover').addEventListener('click', async () => {
    const ctx = state.pendingHighlightContext;
    hideHighlightPopover();
    if (!ctx || !ctx.text) return;
    const ok = await saveKeywordItem(ctx);
    window.getSelection()?.removeAllRanges();
    if (ok && !$('view-insights').classList.contains('hidden')) {
      openInsightsView();
    }
  });

  // Manual keyword modal
  $('btn-kw-cancel').addEventListener('click', closeKeywordModal);
  $('kw-modal').addEventListener('click', (e) => {
    if (e.target === $('kw-modal')) closeKeywordModal();
  });
  $('kw-modal-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = $('kw-input-text').value.trim();
    const note = $('kw-input-note').value.trim();
    if (!text) return;
    const ctx = state.pendingHighlightContext || {};
    const ok = await saveKeywordItem({ ...ctx, text, note });
    if (ok) {
      closeKeywordModal();
      if (!$('view-insights').classList.contains('hidden')) openInsightsView();
    }
  });

  // Keyboard shortcuts during quiz
  document.addEventListener('keydown', onKeyDown);
}

function onKeyDown(e) {
  if (e.key === 'Escape') {
    hideHighlightPopover();
    closeKeywordModal();
    return;
  }
  if ($('view-quiz').classList.contains('hidden')) return;
  if (!$('kw-modal').classList.contains('hidden')) return;
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;

  const key = e.key.toLowerCase();
  if (key === 'arrowleft') { e.preventDefault(); navigateTo(state.currentIndex - 1); }
  else if (key === 'arrowright') { e.preventDefault(); navigateTo(state.currentIndex + 1); }
  else if (key === 'h') toggleHintCurrent();
  else if (key === 'f') toggleFlagCurrent();
  else if (['1', '2', '3', '4'].includes(key)) selectOption(Number(key) - 1);
  else if (['a', 'b', 'c', 'd'].includes(key)) selectOption(LETTERS.indexOf(key.toUpperCase()));
}

// ==================== GENERATION FLOW ====================
let currentGenParams = null;

async function onStartSetup(e) {
  e.preventDefault();
  hideSetupError();

  const topic = $('input-topic').value.trim();
  const targetCount = Number(document.querySelector('input[name="questionCount"]:checked').value);
  const timeLimitMin = Number(document.querySelector('input[name="timeLimit"]:checked').value);
  const mode = document.querySelector('input[name="mode"]:checked').value;
  const apiKey = $('input-api-key').value.trim();
  const model = $('select-model').value || 'openrouter/free';
  const useLiveDocs = $('chk-live-docs').checked;
  const useOpenRouterWebSearch = $('chk-openrouter-web').checked;
  const customDocUrl = $('input-custom-doc').value.trim();

  if (!topic) {
    showSetupError('Please enter a topic (for example: IaaS and PaaS, IAM, or VPC Networking).');
    return;
  }
  if (!apiKey && !state.hasServerApiKey) {
    showSetupError('Please enter your OpenRouter API key (or configure OPENROUTER_API_KEY in .env).');
    return;
  }

  if (apiKey) localStorage.setItem(STORAGE_KEYS.apiKey, apiKey);
  localStorage.setItem(STORAGE_KEYS.model, model);

  stopTimer();
  state.sessionId = `test-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  state.historySaved = false;
  state.topic = topic;
  state.targetCount = targetCount;
  state.timeLimitMin = timeLimitMin;
  state.mode = mode;
  state.questions = [];
  state.answers = {};
  state.hintsOpen = {};
  state.flagged = {};
  state.currentIndex = 0;
  state.remainingSec = timeLimitMin * 60;
  state.elapsedSec = 0;
  state.submitted = false;
  state.docs = [];
  state.genAbort = false;
  state.quizStarted = false;

  currentGenParams = { topic, targetCount, apiKey, model, useLiveDocs, useOpenRouterWebSearch, customDocUrl };

  $('gen-heading').textContent = `Generating ${targetCount} MCQs on "${topic}"`;
  $('gen-status').textContent = useLiveDocs
    ? 'Fetching live official Google Cloud documentation (cloud.google.com)…'
    : 'Matching GCP ACE syllabus framework…';
  $('gen-sources-box').classList.add('hidden');
  $('gen-sources-list').innerHTML = '';
  $('gen-error-box').classList.add('hidden');
  $('btn-start-early').classList.add('hidden');
  $('btn-retry-gen').classList.add('hidden');
  $('gen-spinner').classList.remove('hidden');
  updateGenProgress(0, 0, Math.ceil(targetCount / BATCH_SIZE));
  showView('view-generating');

  if (useLiveDocs) {
    try {
      const groundResp = await fetch('/api/ground', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ topic, customDocUrl }),
      });
      if (groundResp.ok) {
        const groundData = await groundResp.json();
        state.docs = groundData.docs || [];
        renderSourcesList(state.docs);
      }
    } catch {
      // non-fatal
    }
  }

  if (state.genAbort) return;
  await continueGenerating();
}

function renderSourcesList(docs) {
  if (!docs || docs.length === 0) return;
  const ul = $('gen-sources-list');
  ul.innerHTML = '';
  for (const d of docs) {
    const li = document.createElement('li');
    const a = document.createElement('a');
    a.href = safeDocUrl(d.url);
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = d.title;
    li.appendChild(a);
    const tag = document.createElement('span');
    tag.className = d.fetched ? 'source-tag' : 'source-tag muted';
    tag.textContent = d.fetched ? 'Live excerpt loaded' : 'Canonical URL ref';
    li.appendChild(tag);
    ul.appendChild(li);
  }
  $('gen-sources-box').classList.remove('hidden');
}

function updateGenProgress(count, batchNum, totalBatches) {
  const pct = Math.min(100, Math.round((count / state.targetCount) * 100));
  $('gen-progress-bar').style.width = `${pct}%`;
  $('gen-progress-track').setAttribute('aria-valuemax', String(state.targetCount));
  $('gen-progress-track').setAttribute('aria-valuenow', String(count));
  $('gen-count-text').textContent = `${count} / ${state.targetCount} questions ready`;
  $('gen-batch-text').textContent = `Batch ${Math.min(batchNum, totalBatches)} / ${totalBatches}`;

  const bgPill = $('bg-gen-pill');
  if (state.isGenerating && count < state.targetCount) {
    bgPill.textContent = `Generating ${count}/${state.targetCount}…`;
    bgPill.classList.remove('hidden');
  } else {
    bgPill.classList.add('hidden');
  }
}

async function continueGenerating() {
  if (!currentGenParams) return;
  const { topic, targetCount, apiKey, model, useOpenRouterWebSearch } = currentGenParams;

  state.isGenerating = true;
  state.genAbort = false;
  $('gen-error-box').classList.add('hidden');
  $('btn-retry-gen').classList.add('hidden');
  $('gen-spinner').classList.remove('hidden');

  const totalBatches = Math.ceil(targetCount / BATCH_SIZE);
  let batchNum = Math.floor(state.questions.length / BATCH_SIZE);
  let attemptsLeft = totalBatches + 4;

  try {
    while (state.questions.length < targetCount && attemptsLeft > 0) {
      if (state.genAbort) break;
      attemptsLeft -= 1;
      batchNum += 1;
      const needed = Math.min(BATCH_SIZE, targetCount - state.questions.length);

      $('gen-status').textContent = `Calling OpenRouter free LLM (${model}) for ${needed} questions…`;
      updateGenProgress(state.questions.length, batchNum, totalBatches);

      const resp = await fetch('/api/generate-batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          topic,
          count: needed,
          batchNumber: batchNum,
          totalBatches,
          totalCount: targetCount,
          model,
          apiKey,
          useOpenRouterWebSearch,
          docs: state.docs,
          existingStems: state.questions.map((q) => q.question),
        }),
      });

      const data = await resp.json();
      if (data.quota) renderQuotaBadge(data.quota);
      if (!resp.ok) {
        let msg = data.error || `Request failed (HTTP ${resp.status}).`;
        if (resp.status === 401) msg = `Invalid OpenRouter API key (401). ${msg}`;
        if (resp.status === 402) msg = `Insufficient OpenRouter credits (402). Paid options are blocked when FREE_TIER_ONLY=true. ${msg}`;
        if (resp.status === 403) msg = `Blocked by free-tier lock (403). ${msg}`;
        if (resp.status === 429) {
          if (data.errorSource === 'local_daily_cap') {
            msg = `Daily free-tier safety limit reached (429). ${msg}`;
          } else {
            const waitNote = data.retryAfterSec ? ` Wait ~${data.retryAfterSec}s` : ' Wait a few seconds';
            msg = `OpenRouter upstream free provider is temporarily busy (429).${waitNote} and click "Retry Remaining". (${msg})`;
          }
        }
        throw new Error(msg);
      }

      const incoming = Array.isArray(data.questions) ? data.questions : [];
      const room = targetCount - state.questions.length;
      state.questions.push(...incoming.slice(0, room));
      saveSession();

      $('gen-status').textContent = data.fallbackUsed
        ? `Batch completed via fallback model (${data.usedModel}).`
        : `Generated ${state.questions.length}/${targetCount} using ${data.usedModel}.`;
      updateGenProgress(state.questions.length, batchNum, totalBatches);

      if (state.quizStarted && !$('view-quiz').classList.contains('hidden')) {
        renderPalette();
        renderCurrentQuestion();
      } else if (state.questions.length >= BATCH_SIZE && state.questions.length < targetCount) {
        $('btn-start-early').classList.remove('hidden');
      }

      if (state.questions.length < targetCount && !state.genAbort) {
        await sleep(4100);
      }
    }

    state.isGenerating = false;
    updateGenProgress(state.questions.length, totalBatches, totalBatches);

    if (!state.genAbort && state.questions.length > 0 && !state.quizStarted) {
      enterQuizView();
    } else if (!state.genAbort && state.questions.length === 0) {
      throw new Error('No valid questions were generated. Try again or keep model on openrouter/free.');
    }
  } catch (err) {
    state.isGenerating = false;
    updateGenProgress(state.questions.length, batchNum, totalBatches);
    $('gen-spinner').classList.add('hidden');
    const errBox = $('gen-error-box');
    errBox.textContent = err.message;
    errBox.classList.remove('hidden');
    $('btn-retry-gen').classList.remove('hidden');
    if (state.questions.length > 0 && !state.quizStarted) {
      $('btn-start-early').textContent = `Start with ${state.questions.length} loaded questions`;
      $('btn-start-early').classList.remove('hidden');
    }
  }
}

// ==================== QUIZ ENGINE ====================
function enterQuizView() {
  state.quizStarted = true;
  $('mode-pill').textContent = state.mode === 'exam' ? 'Exam Mode' : 'Review Mode';
  $('mode-pill').className = state.mode === 'exam' ? 'pill pill-info' : 'pill pill-success';
  $('legend-review').classList.toggle('hidden', state.mode !== 'review');
  updateTimerDisplay();
  renderPalette();
  renderCurrentQuestion();
  showView('view-quiz');
  startTimer();
  saveSession();
}

function resumeSavedSession() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.session);
    if (!raw) return;
    const saved = JSON.parse(raw);
    state.sessionId = saved.sessionId || `test-${Date.now()}`;
    state.historySaved = Boolean(saved.historySaved);
    state.topic = saved.topic;
    state.targetCount = saved.targetCount || saved.questions.length;
    state.timeLimitMin = saved.timeLimitMin || 60;
    state.mode = saved.mode || 'review';
    state.questions = saved.questions;
    state.answers = saved.answers || {};
    state.flagged = saved.flagged || {};
    state.hintsOpen = {};
    state.currentIndex = Math.min(saved.currentIndex || 0, saved.questions.length - 1);
    state.remainingSec = typeof saved.remainingSec === 'number' ? saved.remainingSec : state.timeLimitMin * 60;
    state.elapsedSec = saved.elapsedSec || 0;
    state.submitted = Boolean(saved.submitted);
    state.isGenerating = false;
    state.quizStarted = true;

    if (state.submitted) renderResultsView(false);
    else enterQuizView();
  } catch {
    clearSavedSession();
    $('resume-banner').classList.add('hidden');
  }
}

function startTimer() {
  stopTimer();
  state.timerId = setInterval(() => {
    if (state.submitted) { stopTimer(); return; }
    state.remainingSec = Math.max(0, state.remainingSec - 1);
    state.elapsedSec += 1;
    updateTimerDisplay();
    if (state.remainingSec % 10 === 0) saveSession();
    if (state.remainingSec === 0) {
      stopTimer();
      alert('Time is up! Your exam will now be submitted for review.');
      submitQuiz();
    }
  }, 1000);
}

function stopTimer() {
  if (state.timerId) { clearInterval(state.timerId); state.timerId = null; }
}

function updateTimerDisplay() {
  const el = $('timer-display');
  el.textContent = formatTime(state.remainingSec);
  el.classList.remove('timer-warn', 'timer-danger');
  if (state.remainingSec <= 120) el.classList.add('timer-danger');
  else if (state.remainingSec <= 600) el.classList.add('timer-warn');
}

function renderCurrentQuestion() {
  const q = state.questions[state.currentIndex];
  if (!q) return;

  $('q-number-badge').textContent = `Question ${state.currentIndex + 1} of ${state.questions.length}`;
  $('q-section-badge').textContent = q.section.split(':')[0] || q.section;
  $('q-difficulty-badge').textContent = q.difficulty || 'Medium';

  const isFlagged = Boolean(state.flagged[state.currentIndex]);
  const flagBtn = $('btn-flag');
  flagBtn.textContent = isFlagged ? '★ Flagged' : '☆ Flag';
  flagBtn.classList.toggle('flagged', isFlagged);
  flagBtn.setAttribute('aria-pressed', String(isFlagged));

  $('q-stem').innerHTML = formatRichText(q.question);

  const optsEl = $('q-options');
  optsEl.innerHTML = '';
  const picked = state.answers[state.currentIndex];
  const revealFeedback = state.mode === 'review' && picked !== undefined;

  q.options.forEach((optText, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'option-btn';
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-checked', String(picked === idx));

    if (revealFeedback) {
      btn.disabled = true;
      if (idx === q.correctIndex) btn.classList.add('correct');
      else if (idx === picked && picked !== q.correctIndex) btn.classList.add('wrong');
    } else if (picked === idx) {
      btn.classList.add('selected');
    }

    btn.innerHTML = `
      <span class="option-key">${LETTERS[idx]}</span>
      <span class="option-text">${formatRichText(optText)}</span>
    `;
    btn.addEventListener('click', () => selectOption(idx));
    optsEl.appendChild(btn);
  });

  const hintOpen = Boolean(state.hintsOpen[state.currentIndex]);
  $('btn-hint').textContent = hintOpen ? '💡 Hide Hint' : '💡 Show Hint';
  $('q-hint-box').classList.toggle('hidden', !hintOpen);
  $('q-hint-box').innerHTML = `<strong>Hint:</strong> ${formatRichText(q.hint)}`;

  const fbBox = $('q-feedback-box');
  if (revealFeedback) {
    const isCorrect = picked === q.correctIndex;
    fbBox.className = `feedback-box ${isCorrect ? 'feedback-correct' : 'feedback-wrong'}`;
    fbBox.innerHTML = `
      <div class="feedback-title">${isCorrect ? '✓ Correct!' : `✗ Incorrect — Correct answer is ${LETTERS[q.correctIndex]}`}</div>
      <div>${formatRichText(q.explanation)}</div>
      <a class="doc-ref-link" href="${escapeHtml(safeDocUrl(q.docUrl))}" target="_blank" rel="noopener noreferrer">
        Official Google Cloud Documentation ↗
      </a>
    `;
  } else {
    fbBox.className = 'feedback-box hidden';
  }

  $('btn-prev').disabled = state.currentIndex === 0;
  const isLast = state.currentIndex === state.questions.length - 1;
  $('btn-next').classList.toggle('hidden', isLast);
  $('btn-finish-bottom').classList.toggle('hidden', !isLast);
}

function selectOption(optionIdx) {
  // Ignore accidental click triggered while dragging to highlight text
  const sel = window.getSelection();
  if (sel && sel.toString().trim().length >= 2) return;
  if (optionIdx < 0 || optionIdx > 3) return;
  if (state.mode === 'review' && state.answers[state.currentIndex] !== undefined) return;
  state.answers[state.currentIndex] = optionIdx;
  saveSession();
  renderCurrentQuestion();
  renderPalette();
}

function toggleHintCurrent() {
  state.hintsOpen[state.currentIndex] = !state.hintsOpen[state.currentIndex];
  renderCurrentQuestion();
}

function toggleFlagCurrent() {
  state.flagged[state.currentIndex] = !state.flagged[state.currentIndex];
  saveSession();
  renderCurrentQuestion();
  renderPalette();
}

function navigateTo(idx) {
  if (idx < 0 || idx >= state.questions.length) return;
  hideHighlightPopover();
  state.currentIndex = idx;
  saveSession();
  renderCurrentQuestion();
  renderPalette();
}

function renderPalette() {
  const grid = $('palette-grid');
  grid.innerHTML = '';
  const answeredCount = Object.keys(state.answers).length;
  $('palette-summary').textContent = `${answeredCount} / ${state.questions.length} answered`;

  state.questions.forEach((q, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pal-btn';
    btn.textContent = String(idx + 1);
    const picked = state.answers[idx];
    if (picked !== undefined) {
      btn.classList.add(state.mode === 'review' ? (picked === q.correctIndex ? 'correct' : 'wrong') : 'answered');
    }
    if (state.flagged[idx]) btn.classList.add('flagged');
    if (idx === state.currentIndex) btn.classList.add('current');
    btn.addEventListener('click', () => navigateTo(idx));
    grid.appendChild(btn);
  });
}

function confirmAndSubmit() {
  const unanswered = state.questions.length - Object.keys(state.answers).length;
  if (unanswered > 0) {
    const ok = confirm(`You have ${unanswered} unanswered question${unanswered === 1 ? '' : 's'}. Submit now and save to history?`);
    if (!ok) return;
  }
  submitQuiz();
}

function submitQuiz() {
  state.genAbort = true;
  state.isGenerating = false;
  state.submitted = true;
  stopTimer();
  saveSession();
  renderResultsView(true);
}

// ==================== RESULTS & REVIEW ====================
function renderResultsView(autoSave = false) {
  const total = state.questions.length;
  let correct = 0;
  let wrong = 0;
  let skipped = 0;
  let flaggedCount = 0;
  const domainStats = {};

  state.questions.forEach((q, idx) => {
    const picked = state.answers[idx];
    const isCorrect = picked === q.correctIndex;
    if (picked === undefined) skipped += 1;
    else if (isCorrect) correct += 1;
    else wrong += 1;
    if (state.flagged[idx]) flaggedCount += 1;

    const secKey = q.section || 'General';
    if (!domainStats[secKey]) domainStats[secKey] = { correct: 0, total: 0 };
    domainStats[secKey].total += 1;
    if (isCorrect) domainStats[secKey].correct += 1;
  });

  const pct = total > 0 ? Math.round((correct / total) * 100) : 0;
  const passed = pct >= state.approximatePassingPercent;

  $('res-score-big').textContent = `${correct} / ${total}`;
  $('res-percent').textContent = `${pct}%`;
  const pill = $('res-status-pill');
  pill.textContent = passed ? 'Pass Benchmark Met (~70%)' : 'Below Benchmark (~70%)';
  pill.className = `pill ${passed ? 'pill-success' : 'pill-wrong'}`;

  $('res-topic-title').textContent = `Review: ${state.topic} (${state.mode === 'exam' ? 'Exam Mode' : 'Review Mode'})`;
  $('stat-correct').textContent = String(correct);
  $('stat-wrong').textContent = String(wrong);
  $('stat-skipped').textContent = String(skipped);
  $('stat-time').textContent = formatTime(state.elapsedSec);

  if (state.historySaved) {
    $('res-saved-pill').classList.remove('hidden');
    $('res-saved-pill').textContent = 'Saved to data/history.json ✓';
  } else {
    $('res-saved-pill').classList.add('hidden');
  }

  const bdEl = $('domain-breakdown');
  bdEl.innerHTML = '';
  for (const [sec, stats] of Object.entries(domainStats)) {
    const secPct = Math.round((stats.correct / stats.total) * 100);
    const barClass = secPct >= 75 ? 'good' : secPct >= 60 ? 'developing' : 'weak';
    const row = document.createElement('div');
    row.className = 'breakdown-row';
    row.innerHTML = `
      <div>${escapeHtml(sec)}</div>
      <div class="breakdown-bar-track"><div class="breakdown-bar-fill ${barClass}" style="width: ${secPct}%"></div></div>
      <div style="text-align:right;font-weight:600">${stats.correct}/${stats.total} (${secPct}%)</div>
    `;
    bdEl.appendChild(row);
  }

  const wrongOrSkipped = wrong + skipped;
  $('filter-wrong').textContent = `Wrong & Skipped (${wrongOrSkipped})`;
  $('filter-all').textContent = `All Questions (${total})`;
  $('filter-flagged').textContent = `Flagged (${flaggedCount})`;
  $('btn-retry-wrong').disabled = wrongOrSkipped === 0;

  state.reviewFilter = wrongOrSkipped > 0 ? 'wrong' : 'all';
  for (const b of document.querySelectorAll('.filter-btn')) {
    b.classList.toggle('active', b.dataset.filter === state.reviewFilter);
  }

  renderReviewList();
  showView('view-results');

  if (autoSave && !state.historySaved) {
    saveCompletedTestToHistory();
  }
}

function renderReviewList() {
  const listEl = $('review-list');
  listEl.innerHTML = '';

  const filtered = state.questions
    .map((q, idx) => ({ q, idx, picked: state.answers[idx], isFlagged: Boolean(state.flagged[idx]) }))
    .filter((item) => {
      if (state.reviewFilter === 'wrong') return item.picked !== item.q.correctIndex;
      if (state.reviewFilter === 'flagged') return item.isFlagged;
      return true;
    });

  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'card empty-state';
    empty.textContent =
      state.reviewFilter === 'wrong'
        ? 'Perfect score — no wrong or skipped questions to review!'
        : 'No questions match this filter.';
    listEl.appendChild(empty);
    return;
  }

  for (const { q, idx, picked, isFlagged } of filtered) {
    const isCorrect = picked === q.correctIndex;
    const isSkipped = picked === undefined;
    const statusText = isCorrect ? 'Correct' : isSkipped ? 'Skipped' : 'Wrong';
    const statusClass = isCorrect ? 'pill-success' : 'pill-wrong';

    const card = document.createElement('article');
    card.className = 'card review-card';
    card.dataset.qidx = String(idx);

    const optionsHtml = q.options
      .map((optText, oIdx) => {
        const cls =
          oIdx === q.correctIndex
            ? 'rev-opt rev-correct'
            : oIdx === picked && picked !== q.correctIndex
              ? 'rev-opt rev-wrong'
              : 'rev-opt';
        let tag = '';
        if (oIdx === q.correctIndex && oIdx === picked) tag = '<span class="rev-tag">✓ Your Answer (Correct)</span>';
        else if (oIdx === q.correctIndex) tag = '<span class="rev-tag">✓ Correct Answer</span>';
        else if (oIdx === picked) tag = '<span class="rev-tag">✗ Your Answer</span>';
        return `
          <div class="${cls}">
            <strong>${LETTERS[oIdx]}.</strong>
            <span>${formatRichText(optText)}</span>
            ${tag}
          </div>
        `;
      })
      .join('');

    card.innerHTML = `
      <div class="review-card-head">
        <div class="q-badges">
          <span class="badge badge-primary">Q${idx + 1}</span>
          <span class="badge badge-neutral">${escapeHtml(q.section.split(':')[0] || q.section)}</span>
          <span class="badge badge-neutral">${escapeHtml(q.difficulty || 'Medium')}</span>
          ${isFlagged ? '<span class="badge" style="background:#fef7e0;color:#b06000">★ Flagged</span>' : ''}
        </div>
        <div class="inline-actions">
          <button type="button" class="btn btn-ghost btn-xs btn-rev-kw">✎ + Keyword</button>
          <span class="pill ${statusClass}">${statusText}</span>
        </div>
      </div>
      <div class="review-question">${formatRichText(q.question)}</div>
      <div class="review-options">${optionsHtml}</div>
      <div class="review-explanation">
        <strong>Explanation:</strong> ${formatRichText(q.explanation)}
        <div>
          <a class="doc-ref-link" href="${escapeHtml(safeDocUrl(q.docUrl))}" target="_blank" rel="noopener noreferrer">
            Official Google Cloud Documentation ↗
          </a>
        </div>
      </div>
    `;
    card.querySelector('.btn-rev-kw').addEventListener('click', () => {
      openKeywordModal({
        topic: state.topic,
        section: q.section,
        questionSnippet: q.question.slice(0, 200),
        docUrl: q.docUrl,
      });
    });
    listEl.appendChild(card);
  }
}

function retryWrongOnly() {
  const wrongQs = state.questions.filter((q, idx) => state.answers[idx] !== q.correctIndex);
  if (wrongQs.length === 0) return;

  state.sessionId = `retry-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  state.historySaved = false;
  state.questions = wrongQs;
  state.targetCount = wrongQs.length;
  state.mode = 'review';
  state.answers = {};
  state.hintsOpen = {};
  state.flagged = {};
  state.currentIndex = 0;
  state.remainingSec = Math.max(15, wrongQs.length * 2) * 60;
  state.elapsedSec = 0;
  state.submitted = false;
  state.isGenerating = false;
  enterQuizView();
}

// ==================== INSIGHTS, HISTORY & KEYWORDS VIEW ====================
async function openInsightsView() {
  showView('view-insights');
  try {
    const [anaResp, kwResp] = await Promise.all([
      fetch('/api/analytics'),
      fetch('/api/keywords'),
    ]);
    const analytics = await anaResp.json();
    const kwData = await kwResp.json();
    state.keywords = Array.isArray(kwData.keywords) ? kwData.keywords : [];
    renderInsights(analytics);
    renderKeywordsList();
  } catch {
    showToast('Could not load study insights.');
  }
}

function renderInsights(data) {
  const ov = data.overview || {};
  $('ins-total-tests').textContent = String(ov.totalTests || 0);
  $('ins-total-questions').textContent = String(ov.totalQuestions || 0);
  $('ins-overall-pct').textContent = `${ov.overallPercent || 0}%`;
  $('ins-keywords-count').textContent = String(ov.savedKeywordsCount || 0);

  // Score Trend bars
  const trendEl = $('ins-trend');
  trendEl.innerHTML = '';
  const trend = data.trend || [];
  if (trend.length === 0) {
    trendEl.innerHTML = '<div class="empty-state" style="width:100%">Complete your first 30/60 question test to see your score trend.</div>';
  } else {
    for (const item of trend) {
      const wrap = document.createElement('div');
      wrap.className = 'trend-bar-wrap';
      wrap.title = `${item.topic}: ${item.score}/${item.total} (${item.percent}%) — click to reopen review`;
      const cls = item.percent >= 75 ? 'good' : item.percent < 60 ? 'weak' : '';
      const h = Math.max(10, item.percent);
      wrap.innerHTML = `
        <span class="trend-pct">${item.percent}%</span>
        <div class="trend-bar ${cls}" style="height:${h * 0.72}%"></div>
        <span class="trend-label">${escapeHtml(item.topic.slice(0, 10))}</span>
      `;
      wrap.addEventListener('click', () => reopenSavedTest(item.id));
      trendEl.appendChild(wrap);
    }
  }

  // Domain strength map
  const domEl = $('ins-domains');
  domEl.innerHTML = '';
  const sections = data.sections || [];
  if (sections.length === 0) {
    domEl.innerHTML = '<div class="empty-state">No domain data yet.</div>';
  } else {
    for (const s of sections) {
      const barCls = s.status === 'strong' ? 'good' : s.status === 'developing' ? 'developing' : 'weak';
      const pillCls = s.status === 'strong' ? 'pill-success' : s.status === 'developing' ? 'pill-warn' : 'pill-wrong';
      const label = s.status === 'strong' ? 'Strong' : s.status === 'developing' ? 'Developing' : 'Weak';
      const row = document.createElement('div');
      row.className = 'breakdown-row';
      row.innerHTML = `
        <div>
          <div style="font-weight:600">${escapeHtml(s.section.split(':')[0])}</div>
          <div class="muted-small">${escapeHtml(s.section.split(':')[1] || '')}</div>
        </div>
        <div class="breakdown-bar-track"><div class="breakdown-bar-fill ${barCls}" style="width:${s.percent}%"></div></div>
        <div style="text-align:right;display:flex;flex-direction:column;align-items:flex-end;gap:3px">
          <strong>${s.percent}% (${s.correct}/${s.total})</strong>
          <span class="pill ${pillCls}" style="font-size:0.68rem;padding:2px 7px">${label}</span>
        </div>
      `;
      domEl.appendChild(row);
    }
  }

  // Specific concepts to revise
  const conEl = $('ins-concepts');
  conEl.innerHTML = '';
  const concepts = data.conceptsToRevise || [];
  if (concepts.length === 0) {
    conEl.innerHTML = '<div class="empty-state">No weak concepts detected yet — keep practicing!</div>';
  } else {
    for (const c of concepts) {
      const row = document.createElement('div');
      row.className = 'concept-row';
      row.innerHTML = `
        <div>
          <div class="concept-name">${escapeHtml(c.label)}</div>
          <div class="concept-meta">Missed ${c.missed}/${c.total} (${c.missRate}% miss rate) · <a href="${escapeHtml(safeDocUrl(c.docUrl))}" target="_blank" rel="noopener noreferrer" style="color:var(--primary);text-decoration:none">Docs ↗</a></div>
        </div>
        <button type="button" class="btn btn-secondary btn-xs btn-practice-concept">Practice →</button>
      `;
      row.querySelector('.btn-practice-concept').addEventListener('click', () => {
        $('input-topic').value = c.label;
        loadSavedSessionBanner();
        showView('view-setup');
        $('input-topic').focus();
      });
      conEl.appendChild(row);
    }
  }

  // Populate keyword section filter
  const kwFilter = $('ins-kw-filter');
  const prevVal = kwFilter.value;
  const uniqueSections = [...new Set(state.keywords.map((k) => k.section || 'General'))].sort();
  kwFilter.innerHTML = '<option value="all">All Sections</option>';
  for (const sec of uniqueSections) {
    const opt = document.createElement('option');
    opt.value = sec;
    opt.textContent = sec.split(':')[0] || sec;
    kwFilter.appendChild(opt);
  }
  if (uniqueSections.includes(prevVal)) kwFilter.value = prevVal;

  // Test history list
  const histEl = $('ins-history-list');
  histEl.innerHTML = '';
  const tests = data.recentTests || [];
  if (tests.length === 0) {
    histEl.innerHTML = '<div class="empty-state">No saved tests yet. Completed tests auto-save to <code>data/history.json</code>.</div>';
  } else {
    for (const t of tests) {
      const dateStr = t.completedAt ? new Date(t.completedAt).toLocaleString() : '';
      const pillCls = t.percent >= 70 ? 'pill-success' : 'pill-wrong';
      const row = document.createElement('div');
      row.className = 'history-row';
      row.innerHTML = `
        <div class="history-main">
          <div class="history-title">${escapeHtml(t.topic)}</div>
          <div class="history-meta">${escapeHtml(dateStr)} · ${t.mode === 'exam' ? 'Exam Mode' : 'Review Mode'} · ${formatTime(t.elapsedSec)} · ${t.wrongCount} wrong/skipped</div>
        </div>
        <div class="history-actions">
          <span class="pill ${pillCls}">${t.score}/${t.total} (${t.percent}%)</span>
          <button type="button" class="btn btn-secondary btn-xs btn-open-hist">Review</button>
          <button type="button" class="btn btn-danger-ghost btn-xs btn-del-hist">Delete</button>
        </div>
      `;
      row.querySelector('.btn-open-hist').addEventListener('click', () => reopenSavedTest(t.id));
      row.querySelector('.btn-del-hist').addEventListener('click', async () => {
        if (!confirm(`Delete saved test "${t.topic}"?`)) return;
        const r = await fetch(`/api/history/${encodeURIComponent(t.id)}`, { method: 'DELETE' });
        if (r.ok) {
          showToast('Saved test deleted');
          openInsightsView();
        }
      });
      histEl.appendChild(row);
    }
  }
}

function renderKeywordsList() {
  const listEl = $('ins-keywords-list');
  const filter = $('ins-kw-filter').value || 'all';
  const items = filter === 'all'
    ? state.keywords
    : state.keywords.filter((k) => (k.section || 'General') === filter);
  listEl.innerHTML = '';

  if (items.length === 0) {
    listEl.innerHTML = '<div class="empty-state">No saved highlights yet. Select any text while answering or reviewing questions to save keywords to <code>data/keywords.md</code>.</div>';
    return;
  }

  for (const kw of items) {
    const el = document.createElement('div');
    el.className = 'kw-item';
    const docLink = kw.docUrl
      ? ` · <a href="${escapeHtml(safeDocUrl(kw.docUrl))}" target="_blank" rel="noopener noreferrer">Official Doc ↗</a>`
      : '';
    el.innerHTML = `
      <div>
        <div class="kw-text">${formatRichText(kw.text)}</div>
        ${kw.note ? `<div class="kw-note">Note: ${formatRichText(kw.note)}</div>` : ''}
        <div class="kw-meta">${escapeHtml(kw.section.split(':')[0] || kw.section)}${kw.topic ? ` · ${escapeHtml(kw.topic)}` : ''}${kw.savedAt ? ` · ${escapeHtml(kw.savedAt.slice(0, 10))}` : ''}${docLink}</div>
      </div>
      <button type="button" class="btn btn-danger-ghost btn-xs btn-del-kw">Remove</button>
    `;
    el.querySelector('.btn-del-kw').addEventListener('click', async () => {
      const r = await fetch(`/api/keywords/${encodeURIComponent(kw.id)}`, { method: 'DELETE' });
      if (r.ok) {
        showToast('Removed from keywords.md');
        openInsightsView();
      }
    });
    listEl.appendChild(el);
  }
}

async function reopenSavedTest(id) {
  try {
    const resp = await fetch(`/api/history?id=${encodeURIComponent(id)}`);
    if (!resp.ok) { showToast('Could not open saved test.'); return; }
    const { attempt } = await resp.json();
    state.sessionId = attempt.id;
    state.historySaved = true;
    state.topic = attempt.topic;
    state.targetCount = attempt.total;
    state.timeLimitMin = attempt.timeLimitMin || 60;
    state.mode = attempt.mode || 'review';
    state.elapsedSec = attempt.elapsedSec || 0;
    state.submitted = true;
    state.questions = attempt.questions.map((q) => ({
      section: q.section,
      difficulty: q.difficulty,
      question: q.question,
      options: q.options,
      correctIndex: q.correctIndex,
      hint: q.hint,
      explanation: q.explanation,
      docUrl: q.docUrl,
    }));
    state.answers = {};
    state.flagged = {};
    attempt.questions.forEach((q, idx) => {
      if (q.userAnswer !== null && q.userAnswer !== undefined) state.answers[idx] = q.userAnswer;
      if (q.flagged) state.flagged[idx] = true;
    });
    renderResultsView(false);
  } catch {
    showToast('Error loading saved test.');
  }
}

async function generateAiTips() {
  const btn = $('btn-gen-ai-tips');
  const box = $('ins-ai-tips-box');
  btn.disabled = true;
  btn.textContent = 'Generating…';
  box.classList.remove('hidden');
  box.textContent = 'Analyzing your weak areas and saved keywords with openrouter/free…';
  try {
    const apiKey = $('input-api-key').value.trim() || localStorage.getItem(STORAGE_KEYS.apiKey) || '';
    const resp = await fetch('/api/analytics/tips', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey }),
    });
    const data = await resp.json();
    if (data.quota) renderQuotaBadge(data.quota);
    if (!resp.ok) throw new Error(data.error || 'Could not generate revision tips.');
    box.innerHTML = formatRichText(data.tips);
  } catch (err) {
    box.textContent = err.message;
  } finally {
    btn.disabled = false;
    btn.textContent = '✨ Generate Revision Tips';
  }
}

init();
