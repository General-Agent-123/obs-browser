// 任务数据查看器：左侧任务列表，右侧聚合详情。
// 数据全部来自 /api/task/*，页面只在本地做过滤与展示。

const dom = {
  pathForm: document.getElementById('pathForm'),
  pathInput: document.getElementById('pathInput'),
  refreshButton: document.getElementById('refreshButton'),
  listTitle: document.getElementById('listTitle'),
  listCount: document.getElementById('listCount'),
  filterInput: document.getElementById('filterInput'),
  taskList: document.getElementById('taskList'),
  loadMoreButton: document.getElementById('loadMoreButton'),
  detailPanel: document.getElementById('detailPanel'),
};

const PAGE_SIZE = 50;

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

/* 任务列表 --------------------------------------------------------------- */

function renderList() {
  const tasks = state.tasks;
  const keyword = state.filter.trim().toLowerCase();
  const visible = keyword
    ? tasks.filter((task) => task.taskId.toLowerCase().includes(keyword))
    : tasks;

  dom.listTitle.textContent = state.error ? '任务列表' : '任务列表';
  const more = state.nextMarker ? '+' : '';
  dom.listCount.textContent = tasks.length
    ? keyword
      ? `${visible.length}/${tasks.length}${more}`
      : `${tasks.length}${more}`
    : '';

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
    dom.taskList.append(el('div', 'empty-hint', '这个目录下没有 .json 任务配置'));
    dom.loadMoreButton.hidden = true;
    return;
  }

  if (!visible.length) {
    dom.taskList.append(el('div', 'empty-hint', '没有匹配的任务 ID'));
  }

  for (const task of visible) {
    const button = el('button', 'task-item');
    button.type = 'button';
    button.dataset.file = task.file;
    button.setAttribute('role', 'option');
    button.setAttribute('aria-selected', String(task.file === state.selectedFile));
    if (task.file === state.selectedFile) button.classList.add('is-selected');

    button.append(el('span', 'task-id', task.taskId || task.file));
    const preview = state.summaries.get(task.file);
    if (preview) button.append(el('span', 'task-preview', preview));
    const meta = [formatBytes(task.sizeBytes)];
    const modified = formatTime(task.modified);
    if (modified) meta.push(modified);
    button.append(el('span', 'task-meta', meta.join(' · ')));

    dom.taskList.append(button);
  }

  dom.loadMoreButton.hidden = !state.nextMarker;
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
}

dom.pathForm.addEventListener('submit', (event) => {
  event.preventDefault();
  loadPath(dom.pathInput.value);
});

dom.refreshButton.addEventListener('click', () => {
  if (!state.path) return;
  loadOverview({ force: true });
  if (state.selectedFile) loadDetail(state.selectedFile);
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
} else {
  renderDetailPanel();
}