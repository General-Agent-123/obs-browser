// 任务数据查看器：左侧任务列表，右侧聚合详情。
// 数据全部来自 /api/task/*，页面只在本地做过滤与展示。

const dom = {
  pathForm: document.getElementById('pathForm'),
  pathInput: document.getElementById('pathInput'),
  refreshButton: document.getElementById('refreshButton'),
  listTitle: document.getElementById('listTitle'),
  listCount: document.getElementById('listCount'),
  filterInput: document.getElementById('filterInput'),
  listFilter: document.getElementById('listFilter'),
  listFilterText: document.getElementById('listFilterText'),
  clearListFilter: document.getElementById('clearListFilter'),
  histTooltip: document.getElementById('histTooltip'),
  taskList: document.getElementById('taskList'),
  loadMoreButton: document.getElementById('loadMoreButton'),
  statsBar: document.getElementById('statsBar'),
  statsState: document.getElementById('statsState'),
  statsGrid: document.getElementById('statsGrid'),
  statsRefreshButton: document.getElementById('statsRefreshButton'),
  statsToggleButton: document.getElementById('statsToggleButton'),
  detailPanel: document.getElementById('detailPanel'),
};

const PAGE_SIZE = 50;
const STATS_COLLAPSED_KEY = 'obs-task:stats-collapsed';

function loadStatsCollapsed() {
  try {
    return localStorage.getItem(STATS_COLLAPSED_KEY) === '1';
  } catch {
    return false;
  }
}

function saveStatsCollapsed(value) {
  try {
    localStorage.setItem(STATS_COLLAPSED_KEY, value ? '1' : '0');
  } catch {
    // 隐私模式等场景下忽略持久化失败
  }
}

const state = {
  path: '',
  tasks: [],
  nextMarker: null,
  selectedFile: null,
  loading: false,
  error: null,
  filter: '',
  // 已加载过详情的任务缓存题面摘要，用于列表渐进增强
  summaries: new Map(),
  detail: null,
  detailLoading: false,
  detailError: null,
  detailAbort: null,
  overviewRequest: 0,
  // 点击直方图柱子后的字数筛选；null 表示未筛选
  histFilter: null,
  statsCollapsed: loadStatsCollapsed(),
  stats: { status: 'idle', scanned: 0, total: 0, data: null, error: null, source: null },
};

/* 工具函数 --------------------------------------------------------------- */

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function jsonBlock(value) {
  const pre = el('pre', 'code');
  pre.textContent = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return pre;
}

function chip(text, tone) {
  return el('span', tone ? `badge is-${tone}` : 'badge', text);
}

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

function formatTime(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('zh-CN', { hour12: false });
}

async function getJson(url, { signal } = {}) {
  const response = await fetch(url, { headers: { accept: 'application/json' }, signal });
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    throw new Error(payload?.error || `请求失败（HTTP ${response.status}）`);
  }
  return payload;
}

function summaryOfPrompt(value) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text.length > 90 ? `${text.slice(0, 90)}…` : text;
}

function taskIdFromFile(file) {
  return String(file || '').replace(/\.jsonc?$/, '');
}

/* 直方图筛选 ------------------------------------------------------------- */

function sameHistFilter(a, b) {
  return Boolean(a && b && a.kind === b.kind && a.from === b.from && a.to === b.to);
}

function hideHistTooltip() {
  dom.histTooltip.hidden = true;
}

function moveHistTooltip(event) {
  if (dom.histTooltip.hidden) return;
  const width = dom.histTooltip.offsetWidth || 180;
  const left = Math.min(event.clientX + 12, window.innerWidth - width - 10);
  const top = Math.max(8, event.clientY - 36);
  dom.histTooltip.style.left = `${Math.max(8, left)}px`;
  dom.histTooltip.style.top = `${top}px`;
}

function showHistTooltip(label, count, share, event) {
  dom.histTooltip.textContent = `${label} · ${count} 个（${share}%）· 点击筛选`;
  dom.histTooltip.hidden = false;
  moveHistTooltip(event);
}

function toggleHistFilter(filter) {
  state.histFilter = sameHistFilter(state.histFilter, filter) ? null : filter;
  hideHistTooltip();
  renderList();
  renderStats();
}

function brushLabel(from, to) {
  if (from == null && to == null) return '全部';
  if (from == null) return `< ${to}`;
  if (to == null) return `> ${from}`;
  return `${from}–${to - 1}`;
}

/** 拖拽 brush 选择连续柱子时应用区间筛选 */
function applyHistRange(from, to) {
  state.histFilter = { kind: 'range', from, to, label: brushLabel(from, to) };
  hideHistTooltip();
  renderList();
  renderStats();
}

/** 判断某根柱是否落在当前筛选区间内（单柱、outlier 或 range） */
function isBarSelected(bar) {
  const filter = state.histFilter;
  if (!filter) return false;
  if (filter.kind === 'outlier-short') return bar.kind === 'outlier-short';
  if (filter.kind === 'outlier-long') return bar.kind === 'outlier-long';
  const from = filter.from ?? -Infinity;
  const to = filter.to ?? Infinity;
  const barFrom = bar.from ?? -Infinity;
  const barTo = bar.to ?? Infinity;
  return barTo > from && barFrom < to;
}

function clearHistFilter() {
  if (!state.histFilter) return;
  state.histFilter = null;
  hideHistTooltip();
  renderList();
  renderStats();
}

/* 任务列表 --------------------------------------------------------------- */

/** 直方图筛选时用全量任务字数作为列表数据源 */
function currentTaskSource() {
  const filter = state.histFilter;
  const data = state.stats.status === 'done' ? state.stats.data : null;
  if (filter && Array.isArray(data?.taskValues)) {
    return data.taskValues
      .filter((item) => {
        if (filter.kind === 'outlier-short') return item.chars < filter.to;
        if (filter.kind === 'outlier-long') return item.chars > filter.from;
        const from = filter.from ?? -Infinity;
        const to = filter.to ?? Infinity;
        return item.chars >= from && item.chars < to;
      })
      .map((item) => ({
        file: item.file,
        taskId: taskIdFromFile(item.file),
        chars: item.chars,
        sizeBytes: null,
        modified: null,
        filtered: true,
      }));
  }
  return state.tasks;
}

function renderList() {
  const filtering = Boolean(state.histFilter);
  const tasks = currentTaskSource();
  const keyword = state.filter.trim().toLowerCase();
  const visible = keyword
    ? tasks.filter((task) => task.taskId.toLowerCase().includes(keyword))
    : tasks;

  dom.listTitle.textContent = filtering ? '筛选结果' : '任务列表';
  const more = state.nextMarker ? '+' : '';
  dom.listCount.textContent = tasks.length
    ? keyword || filtering
      ? `${visible.length}/${tasks.length}`
      : `${tasks.length}${more}`
    : '';

  dom.listFilter.hidden = !filtering;
  if (filtering) {
    dom.listFilterText.textContent = `字数 ${state.histFilter.label} · ${tasks.length} 个任务`;
  }

  dom.taskList.replaceChildren();

  if (state.loading && !tasks.length) {
    dom.taskList.append(el('div', 'spinner', '正在读取任务列表…'));
    dom.loadMoreButton.hidden = true;
    return;
  }

  if (state.error) {
    dom.taskList.append(el('div', 'empty-hint', '目录不可用'));
    dom.loadMoreButton.hidden = true;
    return;
  }

  if (!tasks.length) {
    dom.taskList.append(
      el('div', 'empty-hint', filtering ? '该区间没有任务' : '这个目录下没有 .json 任务配置'),
    );
    dom.loadMoreButton.hidden = true;
    return;
  }

  if (!visible.length) {
    dom.taskList.append(el('div', 'empty-hint', '没有匹配的任务 ID'));
  }

  const renderLimit = filtering ? 500 : visible.length;
  for (const task of visible.slice(0, renderLimit)) {
    const button = el('button', 'task-item');
    button.type = 'button';
    button.dataset.file = task.file;
    button.setAttribute('role', 'option');
    button.setAttribute('aria-selected', String(task.file === state.selectedFile));
    if (task.file === state.selectedFile) button.classList.add('is-selected');

    button.append(el('span', 'task-id', task.taskId || task.file));
    const preview = state.summaries.get(task.file);
    if (preview) button.append(el('span', 'task-preview', preview));
    const meta = task.filtered
      ? `${task.chars} 字`
      : [formatBytes(task.sizeBytes), formatTime(task.modified)].filter(Boolean).join(' · ');
    button.append(el('span', 'task-meta', meta));

    dom.taskList.append(button);
  }
  if (visible.length > renderLimit) {
    dom.taskList.append(
      el('div', 'empty-hint', `仅显示前 ${renderLimit} 条，可用上方输入框继续过滤`),
    );
  }

  dom.loadMoreButton.hidden = filtering || !state.nextMarker;
  dom.loadMoreButton.disabled = state.loading;
  dom.loadMoreButton.textContent = state.loading ? '正在加载…' : '加载更多';
}

/* 概览请求 --------------------------------------------------------------- */

async function loadOverview({ append = false, force = false } = {}) {
  if (!state.path) return;
  const request = ++state.overviewRequest;
  state.loading = true;
  state.error = null;
  if (!append) {
    state.tasks = [];
    state.nextMarker = null;
    state.selectedFile = null;
    state.histFilter = null;
    state.detail = null;
    state.detailError = null;
    state.summaries.clear();
    renderDetailPanel();
  }
  renderList();

  const query = new URLSearchParams({ path: state.path, limit: String(PAGE_SIZE) });
  if (append && state.nextMarker) query.set('marker', state.nextMarker);
  if (force) query.set('refresh', '1');

  try {
    const page = await getJson(`/api/task/overview?${query}`);
    if (request !== state.overviewRequest) return;
    const merged = append ? [...state.tasks, ...page.tasks] : page.tasks;
    const seen = new Set();
    state.tasks = merged.filter((task) => {
      if (seen.has(task.file)) return false;
      seen.add(task.file);
      return true;
    });
    state.nextMarker = page.nextMarker || null;
  } catch (error) {
    if (request !== state.overviewRequest) return;
    if (!append) {
      state.tasks = [];
      state.nextMarker = null;
    }
    state.error = error.message;
    renderDetailPanel();
  } finally {
    if (request === state.overviewRequest) {
      state.loading = false;
      renderList();
      if (!state.selectedFile) renderDetailPanel();
    }
  }
}

/* 详情请求 --------------------------------------------------------------- */

async function loadDetail(file) {
  state.detailAbort?.abort();
  const controller = new AbortController();
  state.detailAbort = controller;
  state.selectedFile = file;
  state.detail = null;
  state.detailError = null;
  state.detailLoading = true;
  renderList();
  renderDetailPanel();

  const query = new URLSearchParams({ path: state.path, file });
  try {
    const detail = await getJson(`/api/task/detail?${query}`, { signal: controller.signal });
    if (state.selectedFile !== file || controller.signal.aborted) return;
    state.detail = detail;
    const prompt = detail.summary?.prompts?.[0]?.text;
    if (prompt) {
      state.summaries.set(file, summaryOfPrompt(prompt));
      renderList();
    }
    document.title = `${detail.taskId} · 任务数据`;
  } catch (error) {
    if (error.name === 'AbortError' || controller.signal.aborted) return;
    if (state.selectedFile !== file) return;
    state.detailError = error.message;
  } finally {
    if (state.selectedFile === file) {
      state.detailLoading = false;
      renderDetailPanel();
    }
  }
}

/* 详情渲染 --------------------------------------------------------------- */

function section(title, note, ...body) {
  const wrapper = el('section', 'section');
  const head = el('div', 'section-head');
  head.append(el('span', '', title));
  if (note) head.append(el('span', 'section-note', note));
  const content = el('div', 'section-body');
  content.append(...body);
  wrapper.append(head, content);
  return wrapper;
}

function stateCard(title, message, { error = false } = {}) {
  const card = el('div', error ? 'state-card is-error' : 'state-card');
  card.append(el('h2', '', title));
  const paragraph = el('p', '', message);
  card.append(paragraph);
  return card;
}

function renderEnvFile(file, label) {
  if (!file) return el('div', 'empty-hint', `未找到 ${label}`);
  if (file.error) return el('div', 'empty-hint', `读取失败：${file.error}`);
  if (file.empty) return el('div', 'empty-hint', `${label} 是空文件（0B）`);
  return jsonBlock(file.value);
}

function renderPrompts(summary) {
  const prompts = summary?.prompts || [];
  if (!prompts.length) return el('div', 'empty-hint', '配置里没有 queries');
  const nodes = prompts.map((prompt) => {
    const wrapper = el('div', 'prompt');
    wrapper.append(el('p', 'prompt-text', prompt.text || '（空题面）'));
    const chips = el('div', 'chips');
    if (prompt.agentName) chips.append(chip(`agent: ${prompt.agentName}`));
    if (prompt.sessionName) chips.append(chip(`session: ${prompt.sessionName}`));
    if (prompt.timeout) chips.append(chip(`timeout: ${prompt.timeout}s`));
    chips.append(chip(prompt.useSimulator ? 'user simulator' : '不使用 simulator', prompt.useSimulator ? 'accent' : ''));
    if (prompt.rubricsRef) chips.append(chip(`rubrics: ${prompt.rubricsRef}`, 'blue'));
    if (prompt.scoringRef) chips.append(chip(`scoring: ${prompt.scoringRef}`, 'blue'));
    wrapper.append(chips);
    return wrapper;
  });
  const container = el('div');
  container.append(...nodes);
  return container;
}

function renderRubrics(file) {
  // 空文件/读取失败交给 renderEnvFile 统一展示状态
  if (!file || file.empty || file.error) return null;
  const value = file.value;
  if (!value) return null;
  const first = Array.isArray(value) ? value[0] : value;
  const rubrics = first?.rubrics;
  if (!Array.isArray(rubrics) || !rubrics.length) {
    return el('div', 'empty-hint', 'user_queries.json 里没有 rubrics 字段');
  }
  const list = el('div', 'prompt');
  rubrics.forEach((item, index) => {
    const lines = Array.isArray(item) ? item : [item];
    lines.forEach((line, lineIndex) => {
      if (line === null || line === undefined || line === '') return;
      list.append(el('p', 'prompt-text', `${index + 1}.${lineIndex + 1} ${String(line)}`));
    });
  });
  return list;
}

function renderEvaluate(file) {
  const value = file?.value;
  if (!value) return null;
  const first = Array.isArray(value) ? value[0] : value;
  const evaluate = first?.evaluate;
  if (!Array.isArray(evaluate) || !evaluate.length) return null;
  const wrapper = el('div', 'prompt');
  evaluate.forEach((entry) => {
    const rubrics = Array.isArray(entry?.custom_rubrics) ? entry.custom_rubrics : [];
    rubrics.forEach((rubric) => {
      const text = rubric?.rubric || rubric?.text || rubric?.description || '';
      const label = [rubric?.id, rubric?.when, rubric?.evaluator].filter(Boolean).join(' · ');
      wrapper.append(el('p', 'prompt-text', label ? `${label}\n${text}` : String(text)));
    });
    if (entry?.scoring) {
      wrapper.append(el('p', 'section-note', 'scoring'));
      wrapper.append(jsonBlock(entry.scoring));
    }
  });
  return wrapper;
}

function rawDetails(label, value) {
  const details = el('details', 'raw-details');
  details.append(el('summary', '', label));
  details.append(jsonBlock(value));
  return details;
}

function renderDetailPanel() {
  dom.detailPanel.replaceChildren();

  if (state.detailLoading) {
    dom.detailPanel.append(el('div', 'spinner', '正在读取任务详情…'));
    return;
  }

  if (state.detailError) {
    dom.detailPanel.append(stateCard('任务详情加载失败', state.detailError, { error: true }));
    return;
  }

  if (!state.path) {
    dom.detailPanel.append(
      stateCard(
        '从一个任务根目录开始',
        '在 OBS Explorer 里点击文件夹行的「查看任务数据」按钮，或在上方输入一个包含 task_configs/ 与 environments/ 的目录路径。',
      ),
    );
    return;
  }

  if (state.error) {
    dom.detailPanel.append(
      stateCard(
        '无法打开任务数据',
        `${state.error}。请在顶部输入包含 task_configs/ 与 environments/ 的任务根目录。`,
        { error: true },
      ),
    );
    return;
  }

  if (!state.detail) {
    if (state.loading) return;
    dom.detailPanel.append(stateCard('选择一个任务', '从左侧任务列表中选择一条，查看题面、用户画像、判据与运行配置。'));
    return;
  }

  const detail = state.detail;
  const environment = detail.environment;
  const summary = detail.summary || {};

  const head = el('div', 'detail-head');
  head.append(el('h1', 'detail-title', detail.taskId || detail.file));
  head.append(el('div', 'detail-path', detail.configPath || ''));
  dom.detailPanel.append(head);

  const badges = el('div', 'badges');
  badges.append(chip(`${summary.queryCount ?? 0} 条 query`));
  badges.append(chip(summary.usesSimulator ? 'user simulator' : '无 simulator', summary.usesSimulator ? 'accent' : ''));
  if (summary.hasEvaluate) badges.append(chip('含 evaluate', 'blue'));
  if (environment) badges.append(chip(`环境：${environment.dir.split('/').slice(-2)[0]}`));
  else badges.append(chip('缺少环境目录', ''));
  dom.detailPanel.append(badges);

  if (Array.isArray(detail.warnings) && detail.warnings.length) {
    const warnings = el('ul', 'warnings');
    for (const warning of detail.warnings) warnings.append(el('li', '', warning));
    dom.detailPanel.append(warnings);
  }

  dom.detailPanel.append(section('题面', `${summary.queryCount ?? 0} 条`, renderPrompts(summary)));

  dom.detailPanel.append(
    section(
      '用户画像',
      environment?.profile?.file || 'user_profile.json',
      renderEnvFile(environment?.profile, 'user_profile.json'),
    ),
  );

  const rubricBody = [];
  const rubricNodes = [];
  if (environment?.queries) {
    const rubrics = renderRubrics(environment.queries);
    if (rubrics) rubricNodes.push(rubrics);
    const evaluate = renderEvaluate(environment.queries);
    if (evaluate) rubricNodes.push(evaluate);
  }
  if (!rubricNodes.length) {
    rubricBody.push(renderEnvFile(environment?.queries, 'user_queries.json'));
  } else {
    rubricBody.push(...rubricNodes);
  }
  dom.detailPanel.append(section('判据与评分', 'user_queries.json', ...rubricBody));

  const configBody = [];
  if (summary.system) {
    configBody.push(el('p', 'section-note', 'system'));
    configBody.push(jsonBlock(summary.system));
  }
  if (summary.inputDir) {
    configBody.push(el('p', 'section-note', 'input_dir'));
    configBody.push(jsonBlock(summary.inputDir));
  }
  if (summary.agents?.length) {
    configBody.push(el('p', 'section-note', 'agents'));
    configBody.push(jsonBlock(summary.agents));
  }
  const extra = {
    gateway_timeout: summary.gatewayTimeout,
    simulator_config: summary.simulatorConfig,
    workspace_base: summary.workspaceBase,
  };
  if (Object.values(extra).some((value) => value !== null && value !== undefined)) {
    configBody.push(jsonBlock(extra));
  }
  dom.detailPanel.append(section('运行配置', detail.file, ...configBody));

  const rawNodes = [rawDetails('task_config（原始 JSON）', detail.config)];
  if (environment?.profile?.value) rawNodes.push(rawDetails('user_profile.json', environment.profile.value));
  if (environment?.queries?.value) rawNodes.push(rawDetails('user_queries.json', environment.queries.value));
  if (environment?.map?.value) rawNodes.push(rawDetails('MAP_Linux.json', environment.map.value));
  dom.detailPanel.append(section('原始 JSON', '', ...rawNodes));
}

/* 目录统计 --------------------------------------------------------------- */

function statsCard(title, ...children) {
  const card = el('div', 'stats-card');
  card.append(el('div', 'stats-card-title', title));
  card.append(...children);
  return card;
}

function metric(value, label) {
  const wrapper = el('div', 'metric');
  wrapper.append(el('div', 'metric-value', String(value)));
  wrapper.append(el('div', 'metric-label', label));
  return wrapper;
}

/** 按容器宽度把题面字数画成细柱直方图（每根约 10px） */
function fillHistogram(chart, data) {
  chart.replaceChildren();
  const values = Array.isArray(data.values) ? data.values : [];
  if (!values.length) return;
  const bounds = data.outlierBounds || { low: values[0], high: values[values.length - 1] };
  const low = Number(bounds.low) || 0;
  const high = Number(bounds.high) || 0;
  const short = values.filter((value) => value < low);
  const long = values.filter((value) => value > high);
  const inliers = values.filter((value) => value >= low && value <= high);

  const lo = Math.floor(low);
  const hi = Math.ceil(high);
  if (hi <= lo) {
    const bar = el('div', 'hist-bar');
    bar.style.height = '100%';
    const filter = { kind: 'inner', from: lo, to: lo + 1, label: String(lo) };
    const share = 100;
    bar.addEventListener('mouseenter', (event) =>
      showHistTooltip(String(lo), values.length, share, event));
    bar.addEventListener('mousemove', moveHistTooltip);
    bar.addEventListener('mouseleave', hideHistTooltip);
    bar.addEventListener('click', () => toggleHistFilter(filter));
    chart.replaceChildren(bar);
    return;
  }

  const width = chart.clientWidth || 800;
  const span = hi - lo + 1;
  const targetBins = Math.max(1, Math.min(160, Math.floor(width / 10)));
  const bins = Math.max(1, Math.min(targetBins, span));
  // 整数边界：直方图计数与点击/brush 筛选共用同一组区间，避免末桶漏掉最大值
  const edges = [];
  for (let i = 0; i <= bins; i += 1) {
    let edge = Math.round(lo + (span * i) / bins);
    if (i === 0) edge = lo;
    if (i === bins) edge = hi + 1;
    if (edges.length && edge <= edges[edges.length - 1]) {
      edge = edges[edges.length - 1] + 1;
    }
    edges.push(edge);
  }
  const counts = new Array(bins).fill(0);
  for (const value of inliers) {
    let index = 0;
    while (index < bins - 1 && value >= edges[index + 1]) index += 1;
    counts[index] += 1;
  }
  const maxCount = Math.max(1, ...counts, short.length, long.length);

  const bars = [];
  const metas = [];
  const addBar = (count, label, kind, from, to) => {
    const outlier = kind !== 'inner';
    const bar = el('div', outlier ? 'hist-bar is-outlier' : 'hist-bar');
    bar.style.height = count ? `${Math.max(2, Math.round((count / maxCount) * 100))}%` : '0%';
    const filter = { kind, from, to, label };
    if (isBarSelected({ kind, from, to })) bar.classList.add('is-selected');
    const share = data.scanned ? Math.round((count / data.scanned) * 100) : 0;
    bar.addEventListener('mouseenter', (event) => showHistTooltip(label, count, share, event));
    bar.addEventListener('mousemove', moveHistTooltip);
    bar.addEventListener('mouseleave', hideHistTooltip);
    bar.addEventListener('click', () => toggleHistFilter(filter));
    bars.push(bar);
    metas.push({ kind, from, to });
  };
  if (short.length) addBar(short.length, `< ${lo}`, 'outlier-short', null, lo);
  for (let i = 0; i < bins; i += 1) {
    const from = edges[i];
    const to = edges[i + 1];
    const label = to - 1 > from ? `${from}–${to - 1}` : String(from);
    addBar(counts[i], label, 'inner', from, to);
  }
  if (long.length) addBar(long.length, `> ${hi}`, 'outlier-long', hi, null);
  chart.replaceChildren(...bars);
  attachBrush(chart, metas);
}

/** 在直方图上按住拖拽框选一组柱子，松开后按区间筛选 */
function attachBrush(chart, metas) {
  if (!metas.length) return;
  const overlay = el('div', 'hist-brush');
  overlay.hidden = true;
  chart.append(overlay);

  let startIndex = null;
  let dragging = false;
  let suppressClick = false;

  const barEls = () => [...chart.querySelectorAll('.hist-bar')];
  const indexFromEvent = (event) => {
    const rect = chart.getBoundingClientRect();
    const ratio = (event.clientX - rect.left) / Math.max(1, rect.width);
    return Math.max(0, Math.min(metas.length - 1, Math.floor(ratio * metas.length)));
  };
  const updateOverlay = (index) => {
    const els = barEls();
    const chartRect = chart.getBoundingClientRect();
    const fromRect = els[Math.min(startIndex, index)].getBoundingClientRect();
    const toRect = els[Math.max(startIndex, index)].getBoundingClientRect();
    overlay.style.left = `${fromRect.left - chartRect.left}px`;
    overlay.style.width = `${toRect.right - fromRect.left}px`;
    overlay.hidden = false;
  };

  chart.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    startIndex = indexFromEvent(event);
    dragging = true;
    suppressClick = false;
    overlay.hidden = true;
    hideHistTooltip();
    try {
      chart.setPointerCapture(event.pointerId);
    } catch {
      // 合成事件没有真实 pointerId 时忽略
    }
  });

  chart.addEventListener('pointermove', (event) => {
    if (!dragging) return;
    const index = indexFromEvent(event);
    if (index !== startIndex) suppressClick = true;
    updateOverlay(index);
  });

  const finishBrush = (event) => {
    if (!dragging) return;
    dragging = false;
    const index = indexFromEvent(event);
    overlay.hidden = true;
    const lo = Math.min(startIndex, index);
    const hi = Math.max(startIndex, index);
    startIndex = null;
    if (lo === hi) return; // 单柱交给 click 处理
    suppressClick = true;
    applyHistRange(metas[lo].from, metas[hi].to);
  };
  chart.addEventListener('pointerup', finishBrush);
  chart.addEventListener('pointercancel', finishBrush);

  // 拖拽结束后浏览器仍会派发 click，捕获阶段拦截以免误触发单柱筛选
  chart.addEventListener(
    'click',
    (event) => {
      if (!suppressClick) return;
      suppressClick = false;
      event.stopPropagation();
      event.preventDefault();
    },
    true,
  );
}

function applyStatsCollapsed() {
  dom.statsGrid.hidden = state.statsCollapsed;
  dom.statsToggleButton.textContent = state.statsCollapsed ? '展开' : '收起';
  dom.statsToggleButton.setAttribute('aria-expanded', String(!state.statsCollapsed));
}

function renderStats() {
  hideHistTooltip();
  applyStatsCollapsed();
  const stats = state.stats;
  if (!state.path) {
    dom.statsBar.hidden = true;
    return;
  }
  dom.statsBar.hidden = false;

  if (stats.status === 'loading') {
    dom.statsState.textContent = stats.total
      ? `正在统计 ${stats.scanned}/${stats.total}…`
      : '正在读取任务配置…';
    dom.statsGrid.replaceChildren();
    if (stats.total) {
      const progress = el('div', 'stats-progress');
      const fill = el('div', 'stats-progress-fill');
      fill.style.width = `${Math.round((stats.scanned / stats.total) * 100)}%`;
      progress.append(fill);
      dom.statsGrid.append(progress);
    }
    return;
  }

  if (stats.status === 'error') {
    dom.statsState.textContent = '';
    dom.statsGrid.replaceChildren(el('div', 'stats-error', `统计失败：${stats.error}`));
    return;
  }

  if (stats.status !== 'done' || !stats.data) {
    dom.statsState.textContent = '';
    dom.statsGrid.replaceChildren();
    return;
  }

  const data = stats.data;
  dom.statsState.textContent = data.cached
    ? '缓存结果'
    : `耗时 ${(data.elapsedMs / 1000).toFixed(1)}s`;

  const metrics = el('div', 'metrics');
  metrics.append(metric(data.total, '任务总数'));
  metrics.append(metric(data.scanned, '已解析'));
  if (data.failed) metrics.append(metric(data.failed, '读取失败'));
  metrics.append(metric(data.averageChars, '平均字数'));
  const overviewCard = statsCard('总量', metrics);
  if (data.truncated) {
    overviewCard.append(
      el('div', 'stats-note', `任务数超过统计上限（${data.maxTasks}），仅统计前 ${data.total} 个`),
    );
  }

  const chart = el('div', 'column-chart');
  const bounds = data.outlierBounds || { low: 0, high: 0 };
  const lowLabel = Math.floor(Number(bounds.low) || 0);
  const highLabel = Math.ceil(Number(bounds.high) || 0);
  const axis = el('div', 'hist-axis');
  axis.append(
    el('span', '', String(lowLabel)),
    el('span', '', String(Math.round((lowLabel + highLabel) / 2))),
    el('span', '', String(highLabel)),
  );
  const lengthCard = statsCard(
    '题面字数分布',
    chart,
    axis,
    el('div', 'stats-note', '单位：中文按汉字数，英文每词按 2 字；极端短/长题面单独成桶'),
  );

  const languageTotal = data.languages.zh + data.languages.en + data.languages.other;
  const languageMetrics = el('div', 'lang-metrics');
  const languageCells = [
    ['中文', data.languages.zh, 'accent'],
    ['英文', data.languages.en, 'blue'],
    ['其他', data.languages.other, 'amber'],
  ];
  for (const [label, count, tone] of languageCells) {
    const cell = el('div', 'lang-cell');
    const name = el('span', 'lang-name');
    name.append(el('span', `lang-dot is-${tone}`));
    name.append(document.createTextNode(label));
    cell.append(name);
    cell.append(el('span', 'lang-value', String(count)));
    const share = languageTotal ? Math.round((count / languageTotal) * 100) : 0;
    cell.append(el('span', 'lang-share', `${share}%`));
    languageMetrics.append(cell);
  }
  const languageCard = statsCard('中英文分布', languageMetrics);

  const side = el('div', 'stats-side');
  side.append(overviewCard, languageCard);
  dom.statsGrid.replaceChildren(side, lengthCard);
  // 插入 DOM 后再按实际宽度分桶
  fillHistogram(chart, data);
}

function startStats({ force = false } = {}) {
  state.stats.source?.close();
  hideHistTooltip();
  if (!state.path) {
    state.stats = { status: 'idle', scanned: 0, total: 0, data: null, error: null, source: null };
    renderStats();
    return;
  }
  state.stats = { status: 'loading', scanned: 0, total: 0, data: null, error: null, source: null };
  renderStats();

  const suffix = force ? '&refresh=1' : '';
  const source = new EventSource(
    `/api/task/stats?path=${encodeURIComponent(state.path)}${suffix}`,
  );
  state.stats.source = source;
  let lastRender = 0;
  source.onmessage = (event) => {
    let payload = null;
    try {
      payload = JSON.parse(event.data);
    } catch {
      return;
    }
    if (payload.type === 'progress') {
      state.stats.scanned = payload.scanned;
      state.stats.total = payload.total;
      // 进度事件很密，渲染做节流，避免每读一个文件都重排
      const now = Date.now();
      if (now - lastRender > 120) {
        lastRender = now;
        renderStats();
      }
    } else if (payload.type === 'done') {
      state.stats.status = 'done';
      state.stats.data = payload.stats;
      source.close();
      renderStats();
    } else if (payload.type === 'error') {
      state.stats.status = 'error';
      state.stats.error = payload.message;
      source.close();
      renderStats();
    }
  };
  source.onerror = () => {
    source.close();
    if (state.stats.status === 'loading') {
      state.stats.status = 'error';
      state.stats.error = '统计连接中断';
      renderStats();
    }
  };
}

/* 路径与事件 ------------------------------------------------------------- */

function updateUrl(path) {
  const url = path ? `/task?path=${encodeURIComponent(path)}` : '/task';
  history.replaceState(null, '', url);
  document.title = '任务数据 · OBS Explorer';
}

function loadPath(value) {
  const path = String(value || '').trim();
  if (!path) return;
  state.path = path;
  dom.pathInput.value = path;
  updateUrl(path);
  loadOverview({ force: true });
  startStats();
}

dom.pathForm.addEventListener('submit', (event) => {
  event.preventDefault();
  loadPath(dom.pathInput.value);
});

dom.refreshButton.addEventListener('click', () => {
  if (!state.path) return;
  loadOverview({ force: true });
  if (state.selectedFile) loadDetail(state.selectedFile);
  startStats({ force: true });
});

dom.statsRefreshButton.addEventListener('click', () => {
  startStats({ force: true });
});

dom.statsToggleButton.addEventListener('click', () => {
  state.statsCollapsed = !state.statsCollapsed;
  saveStatsCollapsed(state.statsCollapsed);
  applyStatsCollapsed();
});

dom.clearListFilter.addEventListener('click', clearHistFilter);

// 宽度变化时按新的柱数重新分桶
window.addEventListener('resize', () => {
  if (state.stats.status === 'done' && state.stats.data) renderStats();
});

dom.filterInput.addEventListener('input', () => {
  state.filter = dom.filterInput.value;
  renderList();
});

dom.loadMoreButton.addEventListener('click', () => {
  loadOverview({ append: true });
});

dom.taskList.addEventListener('click', (event) => {
  const item = event.target.closest('[data-file]');
  if (!item) return;
  const file = item.dataset.file;
  if (file === state.selectedFile && state.detail) return;
  loadDetail(file);
});

/* 初始化 ----------------------------------------------------------------- */

const initialPath = new URLSearchParams(location.search).get('path') || '';
dom.pathInput.value = initialPath;
if (initialPath) {
  state.path = initialPath;
  loadOverview({ force: true });
  startStats();
} else {
  renderDetailPanel();
  renderStats();
}