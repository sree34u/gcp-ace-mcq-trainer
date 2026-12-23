const TIMER_STORAGE_KEY = 'gcp_ace_active_revision_timer';
const DEFAULT_EXAM_DATE = '2027-01-20';
const DEFAULT_EXAM_TIME = '23:59';
const DEFAULT_DAILY_GOAL = 30;

const $ = (id) => document.getElementById(id);

let deps = {
  onPracticeTopic: () => {},
  onOpenDashboard: () => {},
  onReopenTest: () => {},
  showToast: () => {},
  safeDocUrl: (u) => u,
  escapeHtml: (s) => String(s),
};

const dState = {
  analytics: null,
  countdownTimerId: null,
  revisionClockId: null,
  openPickerKey: null,
  activeTimer: null, // { blockKey, label, startedAtMs, accumulatedSec, paused }
};

export function localDateKey(input = new Date()) {
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  }
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function formatReadableDate(dateKey) {
  if (!dateKey || !/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) return 'Jan 20, 2027';
  const [y, m, d] = dateKey.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

function formatDurationCompact(totalSeconds) {
  const s = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  if (s < 60) return `${s}s`;
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  if (hrs > 0) return mins > 0 ? `${hrs}h ${mins}m` : `${hrs}h`;
  return `${mins}m`;
}

function formatStopwatch(totalSeconds) {
  const s = Math.max(0, Math.floor(totalSeconds));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  if (hrs > 0) return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function formatRelativeAgo(iso) {
  if (!iso) return 'Never';
  const ms = Date.now() - new Date(iso).getTime();
  if (Number.isNaN(ms) || ms < 0) return 'Just now';
  const mins = Math.floor(ms / 60_000);
  if (mins < 1) return 'Just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  const remHrs = hrs % 24;
  return remHrs > 0 && days < 7 ? `${days}d ${remHrs}h ago` : `${days}d ago`;
}

function formatDueText(iso, revisionStatus) {
  if (!iso || revisionStatus === 'never') return 'Revise to schedule';
  const diffMs = new Date(iso).getTime() - Date.now();
  if (Number.isNaN(diffMs)) return '—';
  const absMs = Math.abs(diffMs);
  const days = Math.floor(absMs / 86_400_000);
  const hrs = Math.floor((absMs % 86_400_000) / 3_600_000);
  const span = days > 0 ? (hrs > 0 && days < 10 ? `${days}d ${hrs}h` : `${days}d`) : `${Math.max(1, hrs)}h`;
  return diffMs <= 0 ? `Overdue by ${span}` : `Due in ${span}`;
}

function getExamTargetMs(settings) {
  if (settings?.examTargetIso) {
    const t = new Date(settings.examTargetIso).getTime();
    if (!Number.isNaN(t)) return t;
  }
  const dateStr = settings?.examDate || DEFAULT_EXAM_DATE;
  const timeStr = settings?.examTime || DEFAULT_EXAM_TIME;
  const [y, m, d] = dateStr.split('-').map(Number);
  const [hh, mm] = timeStr.split(':').map(Number);
  return new Date(y, m - 1, d, hh, mm, 59, 0).getTime();
}

function getTodayDateParts() {
  const settings = dState.analytics?.studySettings;
  return {
    examDate: settings?.examDate || DEFAULT_EXAM_DATE,
    examTime: settings?.examTime || DEFAULT_EXAM_TIME,
    dailyGoal: settings?.dailyGoal || DEFAULT_DAILY_GOAL,
  };
}

// ==================== INIT & DATA SYNC ====================
export function initDashboard(options) {
  deps = { ...deps, ...options };
  restoreRevisionTimer();
  bindDashboardEvents();
  startCountdownLoop();
  startRevisionClockLoop();
}

export async function loadDashboardData() {
  try {
    const resp = await fetch('/api/analytics');
    if (!resp.ok) return null;
    const data = await resp.json();
    dState.analytics = data;
    renderHomeCommandCenter(data);
    updateCountdownTick();
    if (!$('view-insights').classList.contains('hidden')) {
      renderDashboardView(data);
    }
    return data;
  } catch {
    return null;
  }
}

export async function recordLiveQuestionAnswer(sessionId, questionIndex) {
  try {
    const resp = await fetch('/api/activity', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        date: localDateKey(),
        sessionId: String(sessionId || 'adhoc'),
        questionKey: String(questionIndex),
      }),
    });
    if (!resp.ok) return;
    const data = await resp.json();
    if (data.streak && dState.analytics) {
      dState.analytics.streak = data.streak;
      renderDailyStreakWidgets(data.streak);
    }
  } catch {
    // non-fatal background sync
  }
}

// ==================== EVENTS ====================
function bindDashboardEvents() {
  $('topbar-countdown')?.addEventListener('click', openExamSettingsModal);
  $('btn-edit-exam-date')?.addEventListener('click', openExamSettingsModal);
  $('btn-ins-edit-date')?.addEventListener('click', openExamSettingsModal);
  $('btn-home-open-dashboard')?.addEventListener('click', () => deps.onOpenDashboard());

  // Exam settings modal
  $('btn-exam-settings-cancel')?.addEventListener('click', closeExamSettingsModal);
  $('exam-settings-modal')?.addEventListener('click', (e) => {
    if (e.target === $('exam-settings-modal')) closeExamSettingsModal();
  });
  $('btn-reset-exam-date')?.addEventListener('click', () => {
    $('input-exam-date').value = DEFAULT_EXAM_DATE;
    $('input-exam-time').value = DEFAULT_EXAM_TIME;
    $('input-daily-goal').value = String(DEFAULT_DAILY_GOAL);
  });
  $('exam-settings-form')?.addEventListener('submit', onSaveExamSettings);

  // Topic chart filters
  $('topic-filter-select')?.addEventListener('change', () => {
    if (dState.analytics) renderTopicsChart(dState.analytics.topics || []);
  });
  $('topic-sort-select')?.addEventListener('change', () => {
    if (dState.analytics) renderTopicsChart(dState.analytics.topics || []);
  });

  // Knowledge block filters & modal
  $('rev-status-filter')?.addEventListener('change', () => {
    if (dState.analytics) renderKnowledgeBlocksGrid(dState.analytics.knowledgeBlocks || []);
  });
  $('rev-section-filter')?.addEventListener('change', () => {
    if (dState.analytics) renderKnowledgeBlocksGrid(dState.analytics.knowledgeBlocks || []);
  });
  $('btn-add-block-modal')?.addEventListener('click', () => {
    $('cb-input-label').value = '';
    $('cb-input-doc').value = '';
    $('custom-block-modal').classList.remove('hidden');
    $('cb-input-label').focus();
  });
  $('btn-cb-cancel')?.addEventListener('click', () => $('custom-block-modal').classList.add('hidden'));
  $('custom-block-modal')?.addEventListener('click', (e) => {
    if (e.target === $('custom-block-modal')) $('custom-block-modal').classList.add('hidden');
  });
  $('custom-block-form')?.addEventListener('submit', onCreateCustomBlock);

  // Active revision timer controls
  $('btn-rev-timer-pause')?.addEventListener('click', togglePauseRevisionTimer);
  $('btn-rev-timer-log-hard')?.addEventListener('click', () => finishAndLogRevisionTimer('hard'));
  $('btn-rev-timer-log-good')?.addEventListener('click', () => finishAndLogRevisionTimer('good'));
  $('btn-rev-timer-log-easy')?.addEventListener('click', () => finishAndLogRevisionTimer('easy'));
  $('btn-rev-timer-cancel')?.addEventListener('click', () => {
    if (!confirm('Discard the current study timer session?')) return;
    clearActiveRevisionTimer();
  });

  // Close tooltip on scroll
  window.addEventListener('scroll', hideTooltip, { passive: true });
}

export function openExamSettingsModal() {
  const { examDate, examTime, dailyGoal } = getTodayDateParts();
  $('input-exam-date').value = examDate;
  $('input-exam-time').value = examTime;
  $('input-daily-goal').value = String(dailyGoal);
  $('exam-settings-modal').classList.remove('hidden');
  $('input-exam-date').focus();
}

function closeExamSettingsModal() {
  $('exam-settings-modal').classList.add('hidden');
}

async function onSaveExamSettings(e) {
  e.preventDefault();
  const examDate = $('input-exam-date').value.trim();
  const examTime = $('input-exam-time').value.trim() || DEFAULT_EXAM_TIME;
  const dailyGoal = Number($('input-daily-goal').value) || DEFAULT_DAILY_GOAL;
  try {
    const resp = await fetch('/api/study-settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ examDate, examTime, dailyGoal }),
    });
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error || 'Could not save settings.');
    dState.analytics = data.analytics;
    closeExamSettingsModal();
    renderHomeCommandCenter(data.analytics);
    updateCountdownTick();
    if (!$('view-insights').classList.contains('hidden')) {
      renderDashboardView(data.analytics);
    }
    deps.showToast(`Saved: Exam ${formatReadableDate(examDate)} · Goal ${dailyGoal} Qs/day`);
  } catch (err) {
    deps.showToast(err.message);
  }
}

async function onCreateCustomBlock(e) {
  e.preventDefault();
  const label = $('cb-input-label').value.trim();
  const sectionId = $('cb-select-section').value;
  const docUrl = $('cb-input-doc').value.trim();
  if (!label) return;
  try {
    const resp = await fetch('/api/revision/blocks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label, sectionId, docUrl }),
    });
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error || 'Could not add block.');
    $('custom-block-modal').classList.add('hidden');
    dState.analytics = data.analytics;
    renderHomeCommandCenter(data.analytics);
    renderKnowledgeBlocksGrid(data.analytics.knowledgeBlocks || []);
    deps.showToast(`Added "${label}" to revision tracker`);
  } catch (err) {
    deps.showToast(err.message);
  }
}

// ==================== COUNTDOWN TIMER ====================
function startCountdownLoop() {
  updateCountdownTick();
  if (!dState.countdownTimerId) {
    dState.countdownTimerId = setInterval(updateCountdownTick, 1000);
  }
}

function updateCountdownTick() {
  const settings = dState.analytics?.studySettings || { examDate: DEFAULT_EXAM_DATE, examTime: DEFAULT_EXAM_TIME };
  const targetMs = getExamTargetMs(settings);
  const diffMs = targetMs - Date.now();
  const absSec = Math.floor(Math.abs(diffMs) / 1000);
  const days = Math.floor(absSec / 86400);
  const hours = Math.floor((absSec % 86400) / 3600);
  const mins = Math.floor((absSec % 3600) / 60);
  const secs = absSec % 60;
  const passed = diffMs <= 0;

  const formattedDate = formatReadableDate(settings.examDate);
  const hh = String(hours).padStart(2, '0');
  const mm = String(mins).padStart(2, '0');
  const ss = String(secs).padStart(2, '0');

  if ($('cd-days')) {
    $('cd-days').textContent = passed ? '00' : String(days).padStart(2, '0');
    $('cd-hours').textContent = passed ? '00' : hh;
    $('cd-mins').textContent = passed ? '00' : mm;
    $('cd-secs').textContent = passed ? '00' : ss;
  }
  if ($('home-exam-date-label')) $('home-exam-date-label').textContent = formattedDate;
  if ($('ins-exam-date-pill')) $('ins-exam-date-pill').textContent = formattedDate;

  const cdPanel = document.querySelector('.countdown-panel');
  const topBtn = $('topbar-countdown');
  const insBanner = $('ins-countdown-banner');
  const urgencyPill = $('home-urgency-pill');

  let urgencyClass = '';
  let pillText = `${days}d remaining`;
  let pillClass = 'pill-info';

  if (passed) {
    urgencyClass = 'urgent-danger';
    pillText = days === 0 ? 'Exam window ended today' : `Passed (${days}d ago)`;
    pillClass = 'pill-wrong';
  } else if (days <= 3) {
    urgencyClass = 'urgent-danger';
    pillText = days === 0 ? 'Final Hours!' : `Final ${days + 1} Days!`;
    pillClass = 'pill-wrong';
  } else if (days <= 7) {
    urgencyClass = 'urgent-danger';
    pillText = 'Final Week!';
    pillClass = 'pill-wrong';
  } else if (days <= 14) {
    urgencyClass = 'urgent-warn';
    pillText = 'Final 2 Weeks';
    pillClass = 'pill-warn';
  }

  if (cdPanel) cdPanel.className = `countdown-panel ${urgencyClass}`;
  if (topBtn) topBtn.className = `mini-countdown ${urgencyClass}`;
  if (insBanner) insBanner.className = `card ins-countdown-card ${urgencyClass}`;
  if (urgencyPill) {
    urgencyPill.textContent = pillText;
    urgencyPill.className = `pill ${pillClass}`;
  }

  if ($('mini-countdown-text')) {
    $('mini-countdown-text').textContent = passed
      ? 'Exam passed'
      : `${days}d ${hh}h left · ${formattedDate.replace(/, \d{4}$/, '')}`;
  }
  if ($('ins-cd-live')) {
    $('ins-cd-live').textContent = passed
      ? `Passed ${days}d ago`
      : `${days}d ${hh}h ${mm}m ${ss}s`;
  }
}

// ==================== STREAK BAR & GITHUB HEATMAP ====================
function statusToDailyClass(todayCount, dailyGoal) {
  if (todayCount <= 0) return 'status-missed';
  if (todayCount < Math.ceil(dailyGoal * 0.5)) return 'status-partial-low';
  if (todayCount < dailyGoal) return 'status-partial-high';
  if (todayCount < Math.ceil(dailyGoal * 1.5)) return 'status-met-1';
  if (todayCount < dailyGoal * 2) return 'status-met-2';
  if (todayCount < dailyGoal * 3) return 'status-met-3';
  return 'status-met-4';
}

function renderDailyStreakWidgets(streak) {
  if (!streak) return;
  const goal = streak.dailyGoal || DEFAULT_DAILY_GOAL;
  const count = streak.todayCount || 0;
  const pct = Math.min(100, Math.round((count / goal) * 100));
  const statusCls = statusToDailyClass(count, goal);

  if ($('home-daily-eyebrow')) $('home-daily-eyebrow').textContent = `Daily Goal · Min ${goal} Questions`;
  if ($('home-today-count')) {
    $('home-today-count').textContent = `${count} / ${goal}${streak.todayBonus > 0 ? ` (+${streak.todayBonus})` : ''}`;
  }

  const todayPill = $('home-today-pill');
  if (todayPill) {
    if (count === 0) {
      todayPill.textContent = '0 done (Red)';
      todayPill.className = 'pill pill-wrong';
    } else if (count < goal) {
      todayPill.textContent = `${goal - count} more (Orange)`;
      todayPill.className = 'pill pill-warn';
    } else if (streak.todayBonus >= goal) {
      todayPill.textContent = 'Extra thick green! 🔥';
      todayPill.className = 'pill pill-success';
    } else {
      todayPill.textContent = 'Daily goal met ✓';
      todayPill.className = 'pill pill-success';
    }
  }

  if ($('home-current-streak')) {
    $('home-current-streak').textContent = `🔥 ${streak.currentStreak}d streak`;
    $('home-current-streak').className = `pill ${streak.currentStreak > 0 ? 'pill-success' : 'pill-neutral'}`;
  }

  const homeFill = $('home-daily-fill');
  if (homeFill) {
    homeFill.style.width = `${count === 0 ? 100 : Math.max(4, pct)}%`;
    homeFill.className = `daily-bar-fill ${statusCls}`;
  }
  if ($('home-daily-track')) $('home-daily-track').setAttribute('aria-valuenow', String(pct));

  const homeSub = $('home-daily-sub');
  if (homeSub) {
    if (count === 0) homeSub.textContent = `Answer ${goal} questions today to fill this bar green.`;
    else if (count < goal) homeSub.textContent = `${goal - count} more question${goal - count === 1 ? '' : 's'} left to turn green today.`;
    else homeSub.textContent = `Awesome! Keep going for thicker green (${goal * 2}+ / ${goal * 3}+).`;
  }
  if ($('home-streak-summary-line')) {
    $('home-streak-summary-line').textContent =
      `${streak.daysMet} met · ${streak.daysPartial} partial · ${streak.daysMissed} missed`;
  }
  if ($('home-streak-range')) {
    $('home-streak-range').textContent = `${formatReadableDate(streak.startDate)} → ${formatReadableDate(streak.endDate)}`;
  }

  // Dashboard streak section
  if ($('ins-streak-val')) $('ins-streak-val').textContent = `${streak.currentStreak}d`;
  if ($('ins-streak-sub')) {
    $('ins-streak-sub').textContent =
      `Goal: min ${goal} Qs/day · Today: ${count}/${goal} Qs · Marked through ${formatReadableDate(streak.examDate)}${streak.truncatedStart ? ' (last 365 days shown)' : ''}.`;
  }
  const insFill = $('ins-daily-fill');
  if (insFill) {
    insFill.style.width = `${count === 0 ? 100 : Math.max(4, pct)}%`;
    insFill.className = `daily-bar-fill ${statusCls}`;
  }
  const insStats = $('ins-streak-stats');
  if (insStats) {
    insStats.innerHTML = `
      <span class="pill ${streak.currentStreak > 0 ? 'pill-success' : 'pill-neutral'}">🔥 Current: ${streak.currentStreak}d</span>
      <span class="pill pill-info">Best: ${streak.longestStreak}d</span>
      <span class="pill pill-success">${streak.daysMet} met</span>
      <span class="pill pill-warn">${streak.daysPartial} partial</span>
      <span class="pill pill-wrong">${streak.daysMissed} red</span>
    `;
  }

  renderHeatmapInto($('home-streak-heatmap'), streak);
  renderHeatmapInto($('ins-streak-heatmap'), streak);
}

function buildTooltipHtml(day, goal) {
  const dateLabel = formatReadableDate(day.date);
  let statusLine = '';
  if (day.isFuture) statusLine = 'Upcoming day';
  else if (day.count === 0) statusLine = '0 questions — Red (missed)';
  else if (day.count < goal) statusLine = `${day.count}/${goal} Qs (${Math.round((day.count / goal) * 100)}%) — Orange (under goal)`;
  else statusLine = `${day.count}/${goal} Qs (${Math.round((day.count / goal) * 100)}%) — Green (goal met!)`;

  const tags = [];
  if (day.isToday) tags.push('Today');
  if (day.isExamDay) tags.push('★ Exam Date');
  const tagLine = tags.length ? ` · ${tags.join(' · ')}` : '';
  return `<strong>${deps.escapeHtml(dateLabel)}${deps.escapeHtml(tagLine)}</strong><br/>${deps.escapeHtml(statusLine)}`;
}

function showTooltip(e, html) {
  const tip = $('streak-tooltip');
  if (!tip) return;
  tip.innerHTML = html;
  tip.classList.remove('hidden');
  const rect = e.currentTarget.getBoundingClientRect();
  const top = Math.max(44, rect.top - 8);
  const left = Math.min(window.innerWidth - 120, Math.max(120, rect.left + rect.width / 2));
  tip.style.top = `${top}px`;
  tip.style.left = `${left}px`;
}

function hideTooltip() {
  $('streak-tooltip')?.classList.add('hidden');
}

function attachDayInteractions(cell, day, goal) {
  cell.addEventListener('mouseenter', (e) => showTooltip(e, buildTooltipHtml(day, goal)));
  cell.addEventListener('mousemove', (e) => showTooltip(e, buildTooltipHtml(day, goal)));
  cell.addEventListener('mouseleave', hideTooltip);
  cell.addEventListener('focus', (e) => showTooltip(e, buildTooltipHtml(day, goal)));
  cell.addEventListener('blur', hideTooltip);
}

function getThicknessBarHtml(day) {
  if (day.isFuture) return '';
  if (day.status === 'missed') {
    return '<span class="day-bar-thickness" style="height:2px;background:#dc2626"></span>';
  }
  if (day.status === 'partial-low') return '<span class="day-bar-thickness" style="height:3px;background:#ea580c"></span>';
  if (day.status === 'partial-high') return '<span class="day-bar-thickness" style="height:4px;background:#c2410c"></span>';
  if (day.status === 'met-1') return '<span class="day-bar-thickness" style="height:4px;background:#15803d"></span>';
  if (day.status === 'met-2') return '<span class="day-bar-thickness" style="height:5px;background:#14532d"></span>';
  if (day.status === 'met-3') return '<span class="day-bar-thickness" style="height:6px;background:#052e16"></span>';
  if (day.status === 'met-4') return '<span class="day-bar-thickness" style="height:7px;background:#022c22"></span>';
  return '';
}

function renderHeatmapInto(container, streak) {
  if (!container || !streak || !Array.isArray(streak.days)) return;
  container.innerHTML = '';
  const days = streak.days;
  if (days.length === 0) return;

  const goal = streak.dailyGoal || DEFAULT_DAILY_GOAL;
  const compactMode = days.length > 49;

  if (!compactMode) {
    // Crisp large labeled strip (ideal for the ~29-day sprint to Jan 20, 2027)
    const strip = document.createElement('div');
    strip.className = 'heatmap-strip';
    let lastMonth = '';
    for (const day of days) {
      const [y, m, dNum] = day.date.split('-').map(Number);
      const dt = new Date(y, m - 1, dNum);
      const monthName = dt.toLocaleDateString(undefined, { month: 'short' });
      const showMonth = monthName !== lastMonth;
      lastMonth = monthName;

      const wrap = document.createElement('div');
      wrap.className = 'heatmap-cell-wrap';

      const mLbl = document.createElement('span');
      mLbl.className = 'heatmap-cell-month';
      mLbl.textContent = showMonth ? monthName : '';
      wrap.appendChild(mLbl);

      const cell = document.createElement('div');
      cell.className = `heatmap-day level-${day.status}${day.isToday ? ' is-today' : ''}${day.isExamDay ? ' is-exam' : ''}`;
      cell.tabIndex = 0;
      cell.setAttribute('aria-label', `${day.date}: ${day.count} questions`);
      cell.innerHTML = `${day.isExamDay ? '★' : dNum}${getThicknessBarHtml(day)}`;
      attachDayInteractions(cell, day, goal);
      wrap.appendChild(cell);

      strip.appendChild(wrap);
    }
    container.appendChild(strip);
    return;
  }

  // Classic GitHub 7-row × N-week calendar grid for longer date horizons (>49 days)
  const [sy, sm, sd] = days[0].date.split('-').map(Number);
  const startDow = new Date(sy, sm - 1, sd).getDay(); // 0=Sun..6=Sat

  const wrap = document.createElement('div');
  wrap.className = 'heatmap-wrap';

  const monthRow = document.createElement('div');
  monthRow.className = 'heatmap-month-row';
  const totalSlots = startDow + days.length;
  const numWeeks = Math.ceil(totalSlots / 7);
  let prevMonth = '';
  for (let w = 0; w < numWeeks; w++) {
    const firstDayIdx = w * 7 - startDow;
    const sampleDay = days[Math.max(0, Math.min(days.length - 1, firstDayIdx >= 0 ? firstDayIdx : 0))];
    const [yy, mm, dd] = sampleDay.date.split('-').map(Number);
    const mName = new Date(yy, mm - 1, dd).toLocaleDateString(undefined, { month: 'short' });
    const lbl = document.createElement('span');
    lbl.className = 'heatmap-month-label';
    lbl.style.width = '16px';
    lbl.textContent = mName !== prevMonth ? mName : '';
    prevMonth = mName;
    monthRow.appendChild(lbl);
  }
  wrap.appendChild(monthRow);

  const outer = document.createElement('div');
  outer.className = 'heatmap-cal-outer';

  const dowCol = document.createElement('div');
  dowCol.className = 'heatmap-dow-col';
  ['', 'M', '', 'W', '', 'F', ''].forEach((label) => {
    const s = document.createElement('span');
    s.textContent = label;
    dowCol.appendChild(s);
  });
  outer.appendChild(dowCol);

  const grid = document.createElement('div');
  grid.className = 'heatmap-calendar-grid';
  for (let i = 0; i < startDow; i++) {
    const sp = document.createElement('div');
    sp.className = 'heatmap-spacer';
    grid.appendChild(sp);
  }
  for (const day of days) {
    const cell = document.createElement('div');
    cell.className = `heatmap-day compact level-${day.status}${day.isToday ? ' is-today' : ''}${day.isExamDay ? ' is-exam' : ''}`;
    cell.tabIndex = 0;
    cell.setAttribute('aria-label', `${day.date}: ${day.count} questions`);
    attachDayInteractions(cell, day, goal);
    grid.appendChild(cell);
  }
  outer.appendChild(grid);
  wrap.appendChild(outer);
  container.appendChild(wrap);
}

// ==================== HOME COMMAND CENTER ====================
function renderHomeCommandCenter(data) {
  if (!data) return;
  renderDailyStreakWidgets(data.streak);

  const ov = data.overview || {};
  const sections = data.sections || [];
  const blocks = data.knowledgeBlocks || [];
  const focus = data.focusRecommendations || [];
  const daysLeft = data.streak?.daysRemaining ?? 28;

  // Readiness badge
  const badge = $('home-readiness-badge');
  if (badge) {
    if (ov.totalQuestions === 0) {
      badge.textContent = 'No tests yet';
      badge.className = 'pill pill-neutral';
    } else {
      const rPct = ov.weightedReadinessPercent ?? ov.overallPercent;
      badge.textContent = `Readiness: ${rPct}%`;
      badge.className = `pill ${rPct >= 75 && (data.weakAreas?.length || 0) === 0 ? 'pill-success' : rPct >= 60 ? 'pill-warn' : 'pill-wrong'}`;
    }
  }

  // Final-stretch / readiness banner
  const finalBanner = $('home-final-banner');
  if (finalBanner) {
    const weakNames = (data.weakAreas || []).map((s) => `${s.shortName} (${s.percent}%)`);
    const strongNames = (data.strongAreas || []).map((s) => `${s.shortName} (${s.percent}%)`);
    const overdueCount = blocks.filter((b) => b.revisionStatus === 'overdue').length;
    const shouldShow = ov.totalQuestions > 0 && (daysLeft <= 14 || weakNames.length > 0 || overdueCount > 0);
    if (shouldShow) {
      const isCrit = daysLeft <= 7 || weakNames.length > 0;
      const isReady = ov.readinessVerdict === 'ready' && overdueCount === 0;
      finalBanner.className = `final-banner${isReady ? ' ready' : isCrit ? ' critical' : ''}`;
      const parts = [];
      if (daysLeft >= 0 && daysLeft <= 14) parts.push(`<strong>${daysLeft === 0 ? 'Exam day!' : `${daysLeft} days left!`}</strong>`);
      if (weakNames.length) parts.push(`Focus now: <strong>${deps.escapeHtml(weakNames.join(', '))}</strong>`);
      if (strongNames.length) parts.push(`Strong: ${deps.escapeHtml(strongNames.join(', '))}`);
      if (overdueCount > 0) parts.push(`<strong>${overdueCount}</strong> knowledge block${overdueCount === 1 ? '' : 's'} overdue for revision`);
      if (isReady && !weakNames.length) parts.push('<strong>Exam Ready!</strong> All 4 domains ≥75% and revisions fresh.');
      finalBanner.innerHTML = `<span>${parts.join(' · ')}</span>`;
      finalBanner.classList.remove('hidden');
    } else {
      finalBanner.classList.add('hidden');
    }
  }

  // Compact 4-section syllabus bars
  const secEl = $('home-section-bars');
  if (secEl) {
    secEl.innerHTML = '';
    for (const s of sections) {
      const row = document.createElement('div');
      row.className = 'mini-sec-row';
      const valText = s.hasData ? `${s.percent}%` : '—';
      const cls = s.status;
      row.innerHTML = `
        <span title="${deps.escapeHtml(s.section)}"><strong>${deps.escapeHtml(s.shortName)}</strong></span>
        <div class="mini-sec-track">
          <div class="mini-sec-fill ${cls}" style="width:${s.hasData ? s.percent : 0}%"></div>
          <div class="mini-sec-mark" style="left:70%" title="70% benchmark"></div>
        </div>
        <span style="text-align:right;font-weight:700;color:${s.status === 'strong' ? 'var(--correct)' : s.status === 'weak' ? 'var(--wrong)' : s.status === 'developing' ? 'var(--warn)' : 'var(--text-muted)'}">${valText}</span>
      `;
      secEl.appendChild(row);
    }
  }

  // Overdue revision count badge
  const dueCount = blocks.filter((b) => b.revisionStatus === 'overdue' || b.revisionStatus === 'due_soon').length;
  const dueBadge = $('home-due-badge');
  if (dueBadge) {
    dueBadge.textContent = dueCount > 0 ? `${dueCount} due / overdue` : 'All fresh';
    dueBadge.className = `pill ${dueCount > 0 ? 'pill-warn' : 'pill-success'}`;
  }

  // Focus recommendations list
  const focusEl = $('home-focus-list');
  const practiceBtn = $('btn-practice-weakest');
  if (focusEl) {
    focusEl.innerHTML = '';
    if (focus.length === 0) {
      focusEl.innerHTML = '<div class="focus-chip-row"><span class="muted-small">Take a 30-Q mock test to generate your weak vs. strong focus list.</span></div>';
      practiceBtn?.classList.add('hidden');
    } else {
      for (const item of focus.slice(0, 3)) {
        const row = document.createElement('div');
        row.className = `focus-chip-row ${item.urgency}`;
        row.innerHTML = `
          <div>
            <strong>${deps.escapeHtml(item.title)}</strong>
            <div class="muted-small" style="font-size:0.72rem">${deps.escapeHtml(item.detail)}</div>
          </div>
          <button type="button" class="btn btn-ghost btn-xs">Practice</button>
        `;
        row.querySelector('button').addEventListener('click', () => deps.onPracticeTopic(item.practiceTopic));
        focusEl.appendChild(row);
      }
      if (practiceBtn) {
        practiceBtn.classList.remove('hidden');
        const top = focus[0];
        const cleanLabel = top.kind === 'section' || top.kind === 'untested'
          ? (top.title.split(':')[0] || top.practiceTopic)
          : (top.practiceTopic.length > 24 ? `${top.practiceTopic.slice(0, 22).trim()}…` : top.practiceTopic);
        practiceBtn.textContent = `Practice ${cleanLabel} →`;
        practiceBtn.onclick = () => deps.onPracticeTopic(top.practiceTopic);
      }
    }
  }
}

// ==================== FULL DASHBOARD VIEW ====================
export function renderDashboardView(data) {
  if (!data) return;
  dState.analytics = data;
  updateCountdownTick();

  const ov = data.overview || {};
  if ($('ins-total-tests')) $('ins-total-tests').textContent = String(ov.totalTests || 0);
  if ($('ins-total-questions')) $('ins-total-questions').textContent = String(ov.totalQuestions || 0);
  if ($('ins-overall-pct')) $('ins-overall-pct').textContent = `${ov.overallPercent || 0}%`;
  if ($('ins-study-time')) $('ins-study-time').textContent = formatDurationCompact(ov.totalStudySeconds || 0);
  if ($('ins-keywords-count')) $('ins-keywords-count').textContent = String(ov.savedKeywordsCount || 0);

  // Readiness verdict hero meter
  const rPct = ov.weightedReadinessPercent;
  const rBar = $('ins-readiness-bar');
  const rHero = $('ins-readiness-pct-hero');
  const vPill = $('ins-verdict-pill');
  const vText = $('ins-verdict-text');

  const verdicts = {
    no_data: { label: 'No tests yet', cls: 'pill-neutral', desc: 'Complete a 30 or 60-question test to compute weighted syllabus readiness.' },
    critical: { label: 'Needs Intensive Prep', cls: 'pill-wrong', desc: 'Focus daily on weak domains (<60%) and review overdue knowledge blocks first.' },
    needs_focus: { label: 'Needs Focus', cls: 'pill-warn', desc: 'Close weak sections below 70% and reinforce concepts before exam day.' },
    approaching: { label: 'Approaching Ready', cls: 'pill-info', desc: 'Solid base! Keep practicing mixed mock exams and revise fading blocks.' },
    ready: { label: 'Exam Ready ✓', cls: 'pill-success', desc: 'All 4 syllabus sections ≥75%. Maintain periodic spaced revision till exam day.' },
  };
  const v = verdicts[ov.readinessVerdict || 'no_data'] || verdicts.no_data;
  if (vPill) { vPill.textContent = v.label; vPill.className = `pill ${v.cls}`; }
  if (vText) vText.textContent = v.desc;
  if (rHero) rHero.textContent = rPct === null || rPct === undefined ? '—' : `${rPct}%`;
  if (rBar) {
    const val = rPct ?? 0;
    rBar.style.width = `${val}%`;
    rBar.className = `ins-meter-fill ${val >= 75 ? 'good' : val >= 60 ? 'developing' : val > 0 ? 'weak' : ''}`;
  }

  renderDailyStreakWidgets(data.streak);
  renderSyllabusRadar(data.sections || []);
  renderSectionBarsChart(data.sections || []);
  renderTopicsChart(data.topics || []);
  renderStrongWeakMatrix(data);
  renderTrendSvgChart(data.trend || []);
  renderKnowledgeBlocksGrid(data.knowledgeBlocks || []);
}

function renderSyllabusRadar(sections) {
  const container = $('ins-radar-chart');
  if (!container) return;
  const items = sections.filter((s) => s.weightNumeric > 0).slice(0, 4);
  if (items.length < 4) {
    container.innerHTML = '<div class="empty-state">Syllabus radar unavailable.</div>';
    return;
  }

  const cx = 180;
  const cy = 140;
  const maxR = 92;
  // Top, Right, Bottom, Left axes
  const angles = [-Math.PI / 2, 0, Math.PI / 2, Math.PI];

  const pt = (r, idx) => ({
    x: cx + r * Math.cos(angles[idx]),
    y: cy + r * Math.sin(angles[idx]),
  });

  const rings = [25, 50, 70, 100].map((pct) => {
    const r = (pct / 100) * maxR;
    const coords = angles.map((_, i) => {
      const p = pt(r, i);
      return `${p.x.toFixed(1)},${p.y.toFixed(1)}`;
    }).join(' ');
    const isBench = pct === 70;
    return `<polygon points="${coords}" fill="none" stroke="${isBench ? '#0f172a' : '#cbd5e1'}" stroke-width="${isBench ? 1.5 : 1}" ${isBench ? 'stroke-dasharray="5,4"' : ''} opacity="${isBench ? 0.65 : 0.7}"/>`;
  }).join('');

  const axes = angles.map((_, i) => {
    const p = pt(maxR, i);
    return `<line x1="${cx}" y1="${cy}" x2="${p.x.toFixed(1)}" y2="${p.y.toFixed(1)}" stroke="#cbd5e1" stroke-width="1"/>`;
  }).join('');

  const hasAny = items.some((s) => s.hasData);
  const polyCoords = items.map((s, i) => {
    const r = s.hasData ? (s.percent / 100) * maxR : 0;
    const p = pt(r, i);
    return `${p.x.toFixed(1)},${p.y.toFixed(1)}`;
  }).join(' ');

  const dots = items.map((s, i) => {
    const r = s.hasData ? (s.percent / 100) * maxR : 0;
    const p = pt(r, i);
    const fill = !s.hasData ? '#94a3b8' : s.status === 'strong' ? '#137333' : s.status === 'developing' ? '#d97706' : '#c5221f';
    return `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="5" fill="${fill}" stroke="#fff" stroke-width="2"><title>${deps.escapeHtml(s.section)}: ${s.hasData ? `${s.percent}% (${s.correct}/${s.total})` : 'Not tested yet'}</title></circle>`;
  }).join('');

  const labelPos = [
    { x: cx, y: cy - maxR - 22, anchor: 'middle' },
    { x: cx + maxR + 14, y: cy - 2, anchor: 'start' },
    { x: cx, y: cy + maxR + 22, anchor: 'middle' },
    { x: cx - maxR - 14, y: cy - 2, anchor: 'end' },
  ];

  const labels = items.map((s, i) => {
    const pos = labelPos[i];
    const color = !s.hasData ? '#64748b' : s.status === 'strong' ? '#137333' : s.status === 'developing' ? '#b06000' : '#c5221f';
    const val = s.hasData ? `${s.percent}%` : '—';
    return `
      <text x="${pos.x}" y="${pos.y}" text-anchor="${pos.anchor}" font-size="11.5" font-weight="700" fill="#1f2937">${deps.escapeHtml(s.shortName)}</text>
      <text x="${pos.x}" y="${pos.y + 14}" text-anchor="${pos.anchor}" font-size="11" font-weight="700" fill="${color}">${val} · ${deps.escapeHtml(s.weight)}</text>
    `;
  }).join('');

  container.innerHTML = `
    <svg viewBox="0 0 360 285" class="radar-svg" role="img" aria-label="4-domain syllabus mastery radar chart">
      ${rings}
      ${axes}
      ${hasAny ? `<polygon points="${polyCoords}" fill="rgba(26, 115, 232, 0.22)" stroke="#1a73e8" stroke-width="2.2"/>` : ''}
      ${dots}
      ${labels}
      <g>
        <rect x="${cx + (0.35 * maxR) + 4}" y="${cy - (0.35 * maxR) - 11}" width="26" height="13" rx="3" fill="#ffffff" opacity="0.92"/>
        <text x="${cx + (0.35 * maxR) + 17}" y="${cy - (0.35 * maxR) - 1}" text-anchor="middle" font-size="9.5" font-weight="700" fill="#0f172a" opacity="0.78">70%</text>
      </g>
    </svg>
    ${hasAny ? '' : '<div class="muted-small" style="margin-top:4px">Complete a mock test to plot your syllabus polygon.</div>'}
  `;
}

function renderSectionBarsChart(sections) {
  const domEl = $('ins-domains');
  if (!domEl) return;
  domEl.innerHTML = '';
  for (const s of sections) {
    const barCls = s.status === 'strong' ? 'good' : s.status === 'developing' ? 'developing' : s.status === 'weak' ? 'weak' : '';
    const pillCls = s.status === 'strong' ? 'pill-success' : s.status === 'developing' ? 'pill-warn' : s.status === 'weak' ? 'pill-wrong' : 'pill-neutral';
    const label = s.status === 'strong' ? 'Strong' : s.status === 'developing' ? 'Developing' : s.status === 'weak' ? 'Weak' : 'Untested';
    const row = document.createElement('div');
    row.className = 'breakdown-row breakdown-row-btn';
    row.title = `Click to practice ${s.section}`;
    row.innerHTML = `
      <div>
        <div style="font-weight:700">${deps.escapeHtml(s.shortName)} <span class="muted-small" style="font-weight:500">(${deps.escapeHtml(s.weight || '')})</span></div>
        <div class="muted-small">${deps.escapeHtml(s.subtitle || '')}</div>
      </div>
      <div class="breakdown-bar-track with-benchmark">
        <div class="breakdown-bar-fill ${barCls}" style="width:${s.hasData ? s.percent : 0}%"></div>
        <div class="benchmark-line" style="left:70%" title="~70% benchmark"></div>
      </div>
      <div style="text-align:right;display:flex;flex-direction:column;align-items:flex-end;gap:3px">
        <strong>${s.hasData ? `${s.percent}% (${s.correct}/${s.total})` : '—'}</strong>
        <span class="pill ${pillCls}" style="font-size:0.68rem;padding:2px 7px">${label}</span>
      </div>
    `;
    row.addEventListener('click', () => deps.onPracticeTopic(s.subtitle || s.shortName));
    domEl.appendChild(row);
  }
}

function renderTopicsChart(topics) {
  const container = $('ins-topics-chart');
  if (!container) return;
  container.innerHTML = '';

  const filter = $('topic-filter-select')?.value || 'all';
  const sort = $('topic-sort-select')?.value || 'weakest';

  let list = [...topics];
  if (filter !== 'all') list = list.filter((t) => t.status === filter);
  if (sort === 'weakest') list.sort((a, b) => a.percent - b.percent || b.total - a.total);
  else if (sort === 'strongest') list.sort((a, b) => b.percent - a.percent || b.total - a.total);
  else if (sort === 'recent') list.sort((a, b) => (b.lastAt || '').localeCompare(a.lastAt || ''));

  if (list.length === 0) {
    container.innerHTML = `<div class="empty-state">${topics.length === 0 ? 'No exams completed yet — complete your first practice set to see a topic-by-topic percentage graph.' : 'No topics match the selected filter.'}</div>`;
    return;
  }

  const scale = document.createElement('div');
  scale.className = 'topic-bar-scale';
  scale.innerHTML = `
    <span>Topic</span>
    <div class="scale-ticks"><span>0%</span><span>50%</span><span class="scale-70">70%</span><span>100%</span></div>
    <span style="text-align:right">Score</span>
    <span></span>
  `;
  container.appendChild(scale);

  for (const t of list) {
    const pillCls = t.status === 'strong' ? 'pill-success' : t.status === 'developing' ? 'pill-warn' : 'pill-wrong';
    const statusLbl = t.status === 'strong' ? 'Strong' : t.status === 'developing' ? 'Developing' : 'Weak';
    const lastStr = t.lastAt ? formatRelativeAgo(t.lastAt) : '';
    const row = document.createElement('div');
    row.className = 'topic-chart-row';
    row.innerHTML = `
      <div>
        <div class="topic-chart-name">${deps.escapeHtml(t.topic)}</div>
        <div class="topic-chart-sub">${t.tests} test${t.tests === 1 ? '' : 's'} · ${t.total} Qs${lastStr ? ` · ${deps.escapeHtml(lastStr)}` : ''}</div>
      </div>
      <div class="topic-bar-track">
        <div class="topic-bar-fill ${t.status}" style="width:${t.percent}%"></div>
        <div class="benchmark-line" style="left:70%" title="~70% Study Benchmark"></div>
      </div>
      <div style="text-align:right;display:flex;align-items:center;justify-content:flex-end;gap:6px">
        <strong>${t.percent}%</strong>
        <span class="muted-small">(${t.correct}/${t.total})</span>
        <span class="pill ${pillCls}" style="font-size:0.66rem;padding:2px 6px">${statusLbl}</span>
      </div>
      <button type="button" class="btn btn-secondary btn-xs">Practice →</button>
    `;
    row.querySelector('button').addEventListener('click', () => deps.onPracticeTopic(t.topic));
    container.appendChild(row);
  }
}

function renderStrongWeakMatrix(data) {
  const weakEl = $('ins-weak-list');
  const strongEl = $('ins-strong-list');
  if (!weakEl || !strongEl) return;

  weakEl.innerHTML = '';
  strongEl.innerHTML = '';

  const weakItems = [];
  for (const s of data.weakAreas || []) {
    weakItems.push({ title: `${s.shortName}: ${s.subtitle}`, meta: `${s.percent}% (${s.correct}/${s.total}) · Domain`, topic: s.subtitle || s.shortName, badge: `${s.percent}%`, cls: 'pill-wrong' });
  }
  for (const t of (data.topics || []).filter((tp) => tp.status === 'weak').slice(0, 5)) {
    weakItems.push({ title: t.topic, meta: `${t.correct}/${t.total} across ${t.tests} test${t.tests === 1 ? '' : 's'} · Topic`, topic: t.topic, badge: `${t.percent}%`, cls: 'pill-wrong' });
  }
  for (const s of data.developingAreas || []) {
    weakItems.push({ title: `${s.shortName}: ${s.subtitle}`, meta: `${s.percent}% (${s.correct}/${s.total}) · Developing`, topic: s.subtitle || s.shortName, badge: `${s.percent}%`, cls: 'pill-warn' });
  }

  if (weakItems.length === 0) {
    weakEl.innerHTML = `<div class="empty-state" style="padding:16px">${(data.overview?.totalQuestions || 0) === 0 ? 'Complete a test to identify weak areas.' : 'No weak areas right now — keep revising to stay sharp!'}</div>`;
  } else {
    for (const item of weakItems.slice(0, 8)) {
      const row = document.createElement('div');
      row.className = 'sw-item';
      row.innerHTML = `
        <div><strong>${deps.escapeHtml(item.title)}</strong><div class="muted-small">${deps.escapeHtml(item.meta)}</div></div>
        <div class="inline-actions"><span class="pill ${item.cls}">${deps.escapeHtml(item.badge)}</span><button type="button" class="btn btn-secondary btn-xs">Focus</button></div>
      `;
      row.querySelector('button').addEventListener('click', () => deps.onPracticeTopic(item.topic));
      weakEl.appendChild(row);
    }
  }

  const strongItems = [];
  for (const s of data.strongAreas || []) {
    strongItems.push({ title: `${s.shortName}: ${s.subtitle}`, meta: `${s.percent}% (${s.correct}/${s.total}) · Domain`, badge: `${s.percent}%` });
  }
  for (const t of (data.topics || []).filter((tp) => tp.status === 'strong').slice(0, 5)) {
    strongItems.push({ title: t.topic, meta: `${t.correct}/${t.total} · Last: ${t.lastAt ? formatRelativeAgo(t.lastAt) : '—'}`, badge: `${t.percent}%` });
  }
  for (const c of (data.strongConcepts || []).slice(0, 4)) {
    strongItems.push({ title: c.label, meta: `${c.correct}/${c.total} · Concept`, badge: `${c.accuracy}%` });
  }

  if (strongItems.length === 0) {
    strongEl.innerHTML = `<div class="empty-state" style="padding:16px">Score ≥75% in sections or topics to see them here.</div>`;
  } else {
    for (const item of strongItems.slice(0, 8)) {
      const row = document.createElement('div');
      row.className = 'sw-item';
      row.innerHTML = `
        <div><strong>${deps.escapeHtml(item.title)}</strong><div class="muted-small">${deps.escapeHtml(item.meta)}</div></div>
        <span class="pill pill-success">${deps.escapeHtml(item.badge)}</span>
      `;
      strongEl.appendChild(row);
    }
  }
}

function renderTrendSvgChart(trend) {
  const container = $('ins-trend');
  if (!container) return;
  container.innerHTML = '';
  if (!Array.isArray(trend) || trend.length === 0) {
    container.innerHTML = '<div class="empty-state">Complete your first test to plot your score trend over time.</div>';
    return;
  }

  const W = 720;
  const H = 190;
  const pad = { top: 20, right: 26, bottom: 34, left: 42 };
  const plotW = W - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;

  const xAt = (i) => (trend.length === 1 ? pad.left + plotW / 2 : pad.left + (i / (trend.length - 1)) * plotW);
  const yAt = (pct) => pad.top + ((100 - Math.max(0, Math.min(100, pct))) / 100) * plotH;

  const gridLines = [0, 50, 70, 100].map((v) => {
    const y = yAt(v);
    const isBench = v === 70;
    return `
      <line x1="${pad.left}" y1="${y.toFixed(1)}" x2="${W - pad.right}" y2="${y.toFixed(1)}"
        stroke="${isBench ? '#0f172a' : '#e2e8f0'}" stroke-width="${isBench ? 1.4 : 1}"
        ${isBench ? 'stroke-dasharray="6,4" opacity="0.55"' : ''} />
      <text x="${pad.left - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-size="10.5"
        font-weight="${isBench ? '700' : '500'}" fill="${isBench ? '#0f172a' : '#64748b'}">${v}%</text>
    `;
  }).join('');

  const pts = trend.map((item, i) => ({ x: xAt(i), y: yAt(item.percent), item }));
  const linePath = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
  const areaPath = trend.length > 1
    ? `${linePath} L${pts[pts.length - 1].x.toFixed(1)},${yAt(0).toFixed(1)} L${pts[0].x.toFixed(1)},${yAt(0).toFixed(1)} Z`
    : '';

  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('class', 'trend-svg');
  svg.innerHTML = `
    <defs>
      <linearGradient id="trendGrad" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#1a73e8" stop-opacity="0.22"/>
        <stop offset="100%" stop-color="#1a73e8" stop-opacity="0.02"/>
      </linearGradient>
    </defs>
    ${gridLines}
    ${areaPath ? `<path d="${areaPath}" fill="url(#trendGrad)"/>` : ''}
    ${trend.length > 1 ? `<path d="${linePath}" fill="none" stroke="#1a73e8" stroke-width="2.5" stroke-linejoin="round"/>` : ''}
  `;

  for (const { x, y, item } of pts) {
    const color = item.percent >= 75 ? '#137333' : item.percent >= 60 ? '#d97706' : '#c5221f';
    const dot = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
    dot.setAttribute('cx', x.toFixed(1));
    dot.setAttribute('cy', y.toFixed(1));
    dot.setAttribute('r', '5.5');
    dot.setAttribute('fill', color);
    dot.setAttribute('stroke', '#fff');
    dot.setAttribute('stroke-width', '2');
    dot.setAttribute('class', 'trend-dot');
    dot.innerHTML = `<title>${deps.escapeHtml(item.topic)}: ${item.score}/${item.total} (${item.percent}%) — click to review</title>`;
    dot.addEventListener('click', () => deps.onReopenTest(item.id));
    svg.appendChild(dot);

    const lblPct = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    lblPct.setAttribute('x', x.toFixed(1));
    lblPct.setAttribute('y', (y - 10).toFixed(1));
    lblPct.setAttribute('text-anchor', 'middle');
    lblPct.setAttribute('font-size', '10');
    lblPct.setAttribute('font-weight', '700');
    lblPct.setAttribute('fill', color);
    lblPct.textContent = `${item.percent}%`;
    svg.appendChild(lblPct);

    const lblX = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    lblX.setAttribute('x', x.toFixed(1));
    lblX.setAttribute('y', String(H - 10));
    lblX.setAttribute('text-anchor', 'middle');
    lblX.setAttribute('font-size', '10');
    lblX.setAttribute('fill', '#64748b');
    lblX.textContent = item.topic.length > 10 ? `${item.topic.slice(0, 9)}…` : item.topic;
    svg.appendChild(lblX);
  }
  container.appendChild(svg);
}

// ==================== KNOWLEDGE BLOCK TIME TRACKER ====================
function renderKnowledgeBlocksGrid(blocks) {
  const pillsEl = $('rev-summary-pills');
  const gridEl = $('ins-revision-grid');
  if (!gridEl) return;

  const overdueCount = blocks.filter((b) => b.revisionStatus === 'overdue').length;
  const dueSoonCount = blocks.filter((b) => b.revisionStatus === 'due_soon').length;
  const freshCount = blocks.filter((b) => b.revisionStatus === 'fresh').length;
  const neverCount = blocks.filter((b) => b.revisionStatus === 'never').length;

  if (pillsEl) {
    pillsEl.innerHTML = `
      <span class="pill ${overdueCount > 0 ? 'pill-wrong' : 'pill-neutral'}">${overdueCount} Overdue</span>
      <span class="pill ${dueSoonCount > 0 ? 'pill-warn' : 'pill-neutral'}">${dueSoonCount} Due Soon (&lt;48h)</span>
      <span class="pill pill-success">${freshCount} Fresh</span>
      <span class="pill pill-neutral">${neverCount} Never Reviewed</span>
    `;
  }

  const statusFilter = $('rev-status-filter')?.value || 'all';
  const sectionFilter = $('rev-section-filter')?.value || 'all';

  let list = [...blocks];
  if (statusFilter === 'due') list = list.filter((b) => b.revisionStatus === 'overdue' || b.revisionStatus === 'due_soon');
  else if (statusFilter === 'weak') list = list.filter((b) => b.accuracyStatus === 'weak');
  else if (statusFilter === 'never') list = list.filter((b) => b.revisionStatus === 'never');
  if (sectionFilter !== 'all') list = list.filter((b) => b.sectionId === sectionFilter);

  gridEl.innerHTML = '';
  if (list.length === 0) {
    gridEl.innerHTML = '<div class="empty-state" style="grid-column:1/-1">No knowledge blocks match this filter.</div>';
    return;
  }

  for (const b of list) {
    const revLabels = { overdue: 'Overdue', due_soon: 'Due Soon', fresh: 'Fresh', never: 'Not Reviewed' };
    const revPills = { overdue: 'pill-wrong', due_soon: 'pill-warn', fresh: 'pill-success', never: 'pill-neutral' };
    const accPillCls = b.accuracyStatus === 'strong' ? 'pill-success' : b.accuracyStatus === 'developing' ? 'pill-warn' : b.accuracyStatus === 'weak' ? 'pill-wrong' : 'pill-neutral';

    const card = document.createElement('article');
    card.className = `rev-card rev-${b.revisionStatus}`;
    const isTimingThis = dState.activeTimer?.blockKey === b.key;

    card.innerHTML = `
      <div class="rev-card-head">
        <div>
          <div class="rev-card-title">${deps.escapeHtml(b.label)}</div>
          <div class="rev-card-badges">
            <span class="badge badge-neutral">${deps.escapeHtml(b.sectionShort)}</span>
            <span class="pill ${accPillCls}" style="font-size:0.68rem;padding:2px 7px">${b.accuracyPct !== null ? `${b.accuracyPct}% (${b.correct}/${b.total})` : 'Untested'}</span>
            <span class="pill ${revPills[b.revisionStatus]}" style="font-size:0.68rem;padding:2px 7px">${revLabels[b.revisionStatus]}</span>
          </div>
        </div>
        ${b.isCustom ? '<button type="button" class="btn btn-danger-ghost btn-xs btn-del-block" title="Delete custom block">×</button>' : ''}
      </div>

      <div class="rev-freshness-wrap">
        <div class="rev-freshness-meta">
          <span>Memory Freshness</span>
          <strong>${b.revisionStatus === 'never' ? '—' : b.revisionStatus === 'overdue' ? '0% (Revise!)' : `${b.freshnessPct}%`}</strong>
        </div>
        <div class="rev-freshness-track">
          <div class="rev-freshness-fill ${b.revisionStatus}" style="width:${b.revisionStatus === 'never' ? 0 : b.freshnessPct}%"></div>
        </div>
      </div>

      <div class="rev-time-stats">
        <span>Last: <strong>${deps.escapeHtml(formatRelativeAgo(b.lastReviewedAt))}</strong></span>
        <span>${deps.escapeHtml(formatDueText(b.nextDueAt, b.revisionStatus))}</span>
        <span>Time: <strong>${formatDurationCompact(b.totalStudySeconds)}</strong> · ${b.reviewCount}×</span>
      </div>

      <div class="rev-card-actions">
        <button type="button" class="btn ${isTimingThis ? 'btn-primary' : 'btn-secondary'} btn-xs btn-start-timer">${isTimingThis ? '⏱ Timing…' : '⏱ Start Timer'}</button>
        <button type="button" class="btn btn-ghost btn-xs btn-toggle-rate">✓ Revised</button>
        <button type="button" class="btn btn-ghost btn-xs btn-practice-block">Practice →</button>
        <a href="${deps.escapeHtml(deps.safeDocUrl(b.docUrl))}" target="_blank" rel="noopener noreferrer" class="doc-link-header" style="font-size:0.76rem;margin-left:auto">Docs ↗</a>
      </div>

      <div class="rev-rate-picker ${dState.openPickerKey === b.key ? '' : 'hidden'}">
        <span class="muted-small" style="align-self:center">Recall feel:</span>
        <button type="button" class="btn btn-danger-ghost btn-xs" data-rating="hard">Hard (2d)</button>
        <button type="button" class="btn btn-primary btn-xs" data-rating="good">Good (+interval)</button>
        <button type="button" class="btn btn-secondary btn-xs" data-rating="easy">Easy (longer)</button>
      </div>
    `;

    card.querySelector('.btn-start-timer').addEventListener('click', () => startRevisionTimer(b));
    card.querySelector('.btn-toggle-rate').addEventListener('click', () => {
      dState.openPickerKey = dState.openPickerKey === b.key ? null : b.key;
      renderKnowledgeBlocksGrid(dState.analytics?.knowledgeBlocks || []);
    });
    card.querySelector('.btn-practice-block').addEventListener('click', () => deps.onPracticeTopic(b.label));
    card.querySelectorAll('.rev-rate-picker button[data-rating]').forEach((btn) => {
      btn.addEventListener('click', () => logRevision(b.key, 0, btn.dataset.rating));
    });
    const delBtn = card.querySelector('.btn-del-block');
    if (delBtn) {
      delBtn.addEventListener('click', async () => {
        if (!confirm(`Remove custom block "${b.label}"?`)) return;
        const r = await fetch(`/api/revision/blocks/${encodeURIComponent(b.key)}`, { method: 'DELETE' });
        if (r.ok) {
          const data = await r.json();
          dState.analytics = data.analytics;
          renderHomeCommandCenter(data.analytics);
          renderKnowledgeBlocksGrid(data.analytics.knowledgeBlocks || []);
          deps.showToast('Custom block removed');
        }
      });
    }

    gridEl.appendChild(card);
  }
}

async function logRevision(blockKey, durationSec, rating) {
  try {
    const resp = await fetch('/api/revision/log', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blockKey, durationSec: Math.round(durationSec || 0), rating }),
    });
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error || 'Could not log revision.');
    dState.openPickerKey = null;
    dState.analytics = data.analytics;
    renderHomeCommandCenter(data.analytics);
    renderDashboardView(data.analytics);
    const timeNote = durationSec >= 5 ? ` (+${formatDurationCompact(durationSec)})` : '';
    deps.showToast(`Revision logged${timeNote} · Next review in ${data.intervalDays}d`);
  } catch (err) {
    deps.showToast(err.message);
  }
}

// ==================== ACTIVE REVISION STOPWATCH ====================
function saveRevisionTimer() {
  try {
    if (dState.activeTimer) localStorage.setItem(TIMER_STORAGE_KEY, JSON.stringify(dState.activeTimer));
    else localStorage.removeItem(TIMER_STORAGE_KEY);
  } catch { /* ignore */ }
}

function restoreRevisionTimer() {
  try {
    const raw = localStorage.getItem(TIMER_STORAGE_KEY);
    if (!raw) return;
    const saved = JSON.parse(raw);
    if (saved && saved.blockKey && saved.label) {
      dState.activeTimer = saved;
      updateRevisionTimerBar();
    }
  } catch {
    localStorage.removeItem(TIMER_STORAGE_KEY);
  }
}

function getTimerElapsedSec() {
  const t = dState.activeTimer;
  if (!t) return 0;
  return t.accumulatedSec + (t.paused ? 0 : Math.max(0, Math.floor((Date.now() - t.startedAtMs) / 1000)));
}

function startRevisionTimer(block) {
  if (dState.activeTimer && dState.activeTimer.blockKey !== block.key) {
    const ok = confirm(`Switch active timer from "${dState.activeTimer.label}" to "${block.label}"?`);
    if (!ok) return;
  }
  if (dState.activeTimer && dState.activeTimer.blockKey === block.key) {
    updateRevisionTimerBar();
    return;
  }
  dState.activeTimer = {
    blockKey: block.key,
    label: block.label,
    startedAtMs: Date.now(),
    accumulatedSec: 0,
    paused: false,
  };
  saveRevisionTimer();
  updateRevisionTimerBar();
  renderKnowledgeBlocksGrid(dState.analytics?.knowledgeBlocks || []);
}

function togglePauseRevisionTimer() {
  const t = dState.activeTimer;
  if (!t) return;
  if (t.paused) {
    t.startedAtMs = Date.now();
    t.paused = false;
  } else {
    t.accumulatedSec = getTimerElapsedSec();
    t.paused = true;
  }
  saveRevisionTimer();
  updateRevisionTimerBar();
}

async function finishAndLogRevisionTimer(rating) {
  const t = dState.activeTimer;
  if (!t) return;
  const elapsed = Math.max(1, getTimerElapsedSec());
  const blockKey = t.blockKey;
  clearActiveRevisionTimer();
  await logRevision(blockKey, elapsed, rating);
}

function clearActiveRevisionTimer() {
  dState.activeTimer = null;
  saveRevisionTimer();
  updateRevisionTimerBar();
  if (dState.analytics) renderKnowledgeBlocksGrid(dState.analytics.knowledgeBlocks || []);
}

function updateRevisionTimerBar() {
  const bar = $('rev-active-timer-bar');
  if (!bar) return;
  if (!dState.activeTimer) {
    bar.classList.add('hidden');
    return;
  }
  bar.classList.remove('hidden');
  if ($('rev-timer-block-name')) $('rev-timer-block-name').textContent = dState.activeTimer.label;
  if ($('rev-timer-clock')) $('rev-timer-clock').textContent = formatStopwatch(getTimerElapsedSec());
  if ($('btn-rev-timer-pause')) $('btn-rev-timer-pause').textContent = dState.activeTimer.paused ? 'Resume' : 'Pause';
}

function startRevisionClockLoop() {
  if (!dState.revisionClockId) {
    dState.revisionClockId = setInterval(() => {
      if (dState.activeTimer) updateRevisionTimerBar();
    }, 1000);
  }
}
