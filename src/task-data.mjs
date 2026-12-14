/**
 * 任务数据查看服务。
 *
 * 任务根目录的固定结构：
 *   <task_root>/
 *     task_configs/<task_id>.json        每个任务一份配置（题面、agents、system）
 *     environments/<task_id>/
 *       user_profile.json                用户画像（可为 0B）
 *       user_queries.json                题面/判据/评分（可为 0B）
 *       MAP_Linux.json                   附件映射（可选）
 *
 * 本模块只读 OBS，把上述文件聚合为前端可渲染的结构；同时兼容带注释的
 * JSONC（示例仓库里是 .jsonc，实际部署多为 .json）。
 */

// 任务文件名允许任意 Unicode（中文任务名很常见），只禁止路径分隔符与控制字符
const CONFIG_FILE_RE = /^[^/\\\u0000-\u001f\u007f]+\.jsonc?$/;
const UNSAFE_ID_RE = /[/\\\u0000-\u001f\u007f]/;
const ENV_FILES = ['user_profile.json', 'user_queries.json', 'MAP_Linux.json'];

/** 单段 ID 的安全性检查：非空、不是 . / ..、不含路径分隔符或控制字符 */
function isSafeId(value) {
  return (
    typeof value === 'string'
    && value.length > 0
    && value !== '.'
    && value !== '..'
    && !UNSAFE_ID_RE.test(value)
  );
}

export class TaskDataError extends Error {
  constructor(message, { code = 'task-data-error' } = {}) {
    super(message);
    this.name = 'TaskDataError';
    this.code = code;
  }
}

/** 去掉 // 与 /* *\/ 注释；字符串里的斜杠不受影响 */
function stripJsonComments(input) {
  let out = '';
  let inString = false;
  for (let i = 0; i < input.length; i += 1) {
    const char = input[i];
    const next = input[i + 1];
    if (inString) {
      out += char;
      if (char === '\\') {
        out += next ?? '';
        i += 1;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
      continue;
    }
    if (char === '/' && next === '/') {
      while (i < input.length && input[i] !== '\n') i += 1;
      continue;
    }
    if (char === '/' && next === '*') {
      i += 2;
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }
    out += char;
  }
  return out;
}

/** 去掉对象/数组末尾的逗号；同样跳过字符串内容 */
function stripTrailingCommas(input) {
  let out = '';
  let inString = false;
  for (let i = 0; i < input.length; i += 1) {
    const char = input[i];
    if (inString) {
      out += char;
      if (char === '\\') {
        out += input[i + 1] ?? '';
        i += 1;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
      continue;
    }
    if (char === ',') {
      let lookahead = i + 1;
      while (lookahead < input.length && /\s/.test(input[lookahead])) lookahead += 1;
      if (input[lookahead] === '}' || input[lookahead] === ']') continue;
    }
    out += char;
  }
  return out;
}

/** 解析 JSON/JSONC；空文本返回 null，格式错误抛 SyntaxError */
export function parseJsonc(text) {
  const raw = String(text ?? '');
  if (!raw.trim()) return null;
  const cleaned = stripTrailingCommas(stripJsonComments(raw));
  return JSON.parse(cleaned);
}

/** 从 <task_id>.json / <task_id>.jsonc 提取任务 ID；其它文件返回 null */
export function taskIdFromConfigFilename(name) {
  const file = String(name ?? '');
  if (!CONFIG_FILE_RE.test(file)) return null;
  const id = file.replace(/\.jsonc?$/, '');
  return isSafeId(id) ? id : null;
}

/** 把 task_configs 的列表结果转换成任务条目，只保留 json/jsonc 文件 */
export function buildTaskEntries(listResult = {}) {
  const objects = Array.isArray(listResult.objects) ? listResult.objects : [];
  return objects
    .filter((entry) => entry && entry.type !== 'folder' && taskIdFromConfigFilename(entry.name))
    .map((entry) => ({
      file: entry.name,
      taskId: taskIdFromConfigFilename(entry.name),
      path: entry.path || null,
      sizeBytes: Number(entry.sizeBytes) || 0,
      modified: entry.modified || null,
    }))
    .sort((a, b) => a.file.localeCompare(b.file));
}

/** 目录同时包含 task_configs/ 和 environments/ 才算任务根 */
export function detectTaskRoot(listResult = {}) {
  const names = new Set(
    (Array.isArray(listResult.folders) ? listResult.folders : [])
      .map((folder) => folder?.name)
      .filter(Boolean),
  );
  return names.has('task_configs') && names.has('environments');
}

/** 提取详情页顶部需要的摘要信息 */
export function summarizeTask(config) {
  const value = config && typeof config === 'object' ? config : {};
  const queries = Array.isArray(value.queries) ? value.queries : [];
  const agents = Array.isArray(value.agents) ? value.agents : [];
  const prompts = queries.map((query) => ({
    agentName: query?.agent_name || null,
    sessionName: query?.session_name || null,
    text: String(query?.text ?? ''),
    useSimulator: Boolean(query?.use_simulator),
    timeout: Number(query?.timeout) || null,
    rubricsRef: query?.evaluate?.rubrics_ref || null,
    scoringRef: query?.evaluate?.scoring_ref || null,
    evaluate: query?.evaluate || null,
  }));
  const skills = [
    ...new Set(
      agents.flatMap((agent) => (Array.isArray(agent?.skills) ? agent.skills : [])),
    ),
  ];
  return {
    queryCount: prompts.length,
    prompts,
    agents: agents.map((agent) => ({
      name: agent?.name || '',
      skills: Array.isArray(agent?.skills) ? agent.skills : [],
    })),
    skills,
    usesSimulator: prompts.some((prompt) => prompt.useSimulator),
    hasEvaluate: prompts.some((prompt) => Boolean(prompt.evaluate)),
    system: value.system || null,
    inputDir: value.input_dir || null,
    gatewayTimeout: Number(value.gateway_timeout) || null,
    simulatorConfig: value.simulator_config || null,
    workspaceBase: value.workspace_base || null,
  };
}

function normalizeRoot(folderPath) {
  const text = String(folderPath ?? '').trim();
  if (!text.startsWith('obs://')) {
    throw new TaskDataError('任务路径必须是 obs:// 开头的目录', { code: 'bad-request' });
  }
  return text.endsWith('/') ? text : `${text}/`;
}

/** 从 task_config 的 input_dir.user_dir.path 解析环境目录名，回退到任务 ID */
function resolveEnvDir(root, config, fallbackId) {
  const raw = config?.input_dir?.user_dir?.path;
  let id = null;
  if (typeof raw === 'string' && raw.trim()) {
    const parts = raw.trim().replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
    const candidate = parts[parts.length - 1];
    if (isSafeId(candidate)) id = candidate;
  }
  if (!id && isSafeId(fallbackId)) id = fallbackId;
  return id ? `${root}environments/${id}/` : null;
}

export class TaskDataService {
  constructor(obs) {
    this.obs = obs;
  }

  /** 任务根目录下的任务列表（分页） */
  async overview(folderPath, { marker = null, limit = 50, force = false } = {}) {
    const root = normalizeRoot(folderPath);
    const rootList = await this.obs.list(root, { limit: 1000, force });
    if (!detectTaskRoot(rootList)) {
      throw new TaskDataError(
        '该目录不是任务根目录（需要同时包含 task_configs/ 和 environments/）',
        { code: 'not-task-root' },
      );
    }
    const configs = await this.obs.list(`${root}task_configs/`, {
      marker: marker || null,
      limit,
      force,
    });
    const tasks = buildTaskEntries(configs);
    return {
      ok: true,
      path: root,
      tasks,
      nextMarker: configs.nextMarker || null,
      hasMore: Boolean(configs.nextMarker),
      counts: { tasks: tasks.length },
    };
  }

  /** 单个任务的聚合详情 */
  async detail(folderPath, file, { force = false } = {}) {
    const root = normalizeRoot(folderPath);
    const name = String(file ?? '');
    const taskId = taskIdFromConfigFilename(name);
    if (!isSafeId(taskId)) {
      throw new TaskDataError('非法的任务配置文件名', { code: 'bad-request' });
    }
    const configPath = `${root}task_configs/${name}`;
    let configText;
    try {
      configText = await this.obs.catText(configPath, { force });
    } catch (error) {
      throw new TaskDataError(`读取任务配置失败：${error.message}`, { code: 'config-missing' });
    }
    let config;
    try {
      config = parseJsonc(configText);
    } catch (error) {
      throw new TaskDataError(`任务配置解析失败：${error.message}`, { code: 'config-invalid' });
    }
    const value = config && typeof config === 'object' ? config : {};
    const warnings = [];
    const envDir = resolveEnvDir(root, value, taskId);
    const environment = envDir
      ? await this.readEnvironment(envDir, { force, warnings })
      : null;
    return {
      ok: true,
      taskId,
      file: name,
      configPath,
      config: value,
      summary: summarizeTask(value),
      environment,
      warnings,
    };
  }

  /** 读取 environments/<task_id>/ 下的画像、判据与映射文件 */
  async readEnvironment(envDir, { force = false, warnings = [] } = {}) {
    let listResult;
    try {
      listResult = await this.obs.list(envDir, { limit: 1000, force });
    } catch (error) {
      warnings.push(`环境目录不可读：${envDir}（${error.message}）`);
      return null;
    }
    const entries = Array.isArray(listResult.entries)
      ? listResult.entries
      : Array.isArray(listResult.objects)
        ? listResult.objects
        : [];
    const files = new Set(
      entries.filter((entry) => entry?.type !== 'folder' && entry?.name).map((entry) => entry.name),
    );
    const read = async (fileName) => {
      if (!files.has(fileName)) return null;
      try {
        const text = await this.obs.catText(`${envDir}${fileName}`, { force });
        const raw = String(text ?? '');
        if (!raw.trim()) {
          return { file: fileName, empty: true, value: null, error: null };
        }
        return { file: fileName, empty: false, value: parseJsonc(raw), error: null };
      } catch (error) {
        return { file: fileName, empty: false, value: null, error: error.message };
      }
    };
    const [profile, queries, map] = await Promise.all(ENV_FILES.map(read));
    return { dir: envDir, profile, queries, map };
  }
}