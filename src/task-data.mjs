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

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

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

/* 题面统计 --------------------------------------------------------------- */

const STATS_TTL = 5 * 60_000;

// 正常区间内均匀切分的桶数；两端 outlier 各占一个独立桶
const INNER_BUCKET_COUNT = 4;

// CJK 统一表意文字（含扩展 A 与兼容区）
const HAN_GLOBAL_RE = /[㐀-䶿一-鿿豈-﫿]/g;
const LATIN_GLOBAL_RE = /[A-Za-z]/g;

// 英文单词：连续字母，允许词内连字符/撇号
const WORD_RE = /[A-Za-z]+(?:[-'’][A-Za-z]+)*/g;

/** 题面等效字数：中文按汉字数，英文每词按 2 字；数字与标点不计 */
export function countPromptUnits(text) {
  const raw = String(text ?? '');
  const han = (raw.match(HAN_GLOBAL_RE) || []).length;
  const words = (raw.match(WORD_RE) || []).length;
  return han + words * 2;
}

/** 汉字多于拉丁字母算中文，反之算英文，二者都没有算其他 */
export function promptLanguage(text) {
  const raw = String(text ?? '');
  const han = (raw.match(HAN_GLOBAL_RE) || []).length;
  const latin = (raw.match(LATIN_GLOBAL_RE) || []).length;
  if (han === 0 && latin === 0) return 'other';
  return han > latin ? 'zh' : 'en';
}

/** 线性插值分位数；输入需已排序 */
function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const pos = (sorted.length - 1) * p;
  const lower = Math.floor(pos);
  const upper = Math.ceil(pos);
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (pos - lower);
}

/** 把一段数值均匀切分；返回的桶按右开区间 [min, max) 计数 */
function buildEvenBuckets(values, kind = 'inner') {
  if (!values.length) return [];
  const min = values[0];
  const max = values[values.length - 1];
  if (max === min) {
    return [{ label: String(min), min, max: max + 1, count: values.length, kind }];
  }
  const span = max - min + 1;
  const bucketCount = Math.min(INNER_BUCKET_COUNT, span);
  const edges = [];
  for (let i = 0; i <= bucketCount; i += 1) {
    const edge = Math.round(min + (span * i) / bucketCount);
    if (!edges.length || edge > edges[edges.length - 1]) edges.push(edge);
  }
  const buckets = [];
  for (let i = 0; i < edges.length - 1; i += 1) {
    const lo = edges[i];
    const hi = edges[i + 1];
    buckets.push({
      label: hi - 1 > lo ? `${lo}–${hi - 1}` : String(lo),
      min: lo,
      max: hi,
      count: values.filter((value) => value >= lo && value < hi).length,
      kind,
    });
  }
  return buckets;
}

/** IQR 边界；数据相同或 IQR 无效时退化为 min/max */
function computeOutlierBounds(sorted) {
  if (!sorted.length) return { low: 0, high: 0 };
  const min = sorted[0];
  const max = sorted[sorted.length - 1];
  if (max === min) return { low: min, high: max };
  const q1 = percentile(sorted, 0.25);
  const q3 = percentile(sorted, 0.75);
  const iqr = q3 - q1;
  if (!(iqr > 0)) return { low: min, high: max };
  return {
    low: Math.max(min, q1 - 1.5 * iqr),
    high: Math.min(max, q3 + 1.5 * iqr),
  };
}

/** 用 IQR 识别超短/超长题面并单独成桶，剩余部分均匀分 4 桶 */
function buildLengthBuckets(values) {
  if (!values.length) return [];
  const sorted = [...values].sort((a, b) => a - b);
  const min = sorted[0];
  const max = sorted[sorted.length - 1];
  if (max === min) {
    return [{ label: String(min), min, max: max + 1, count: sorted.length, kind: 'inner' }];
  }

  const { low, high } = computeOutlierBounds(sorted);

  const short = sorted.filter((value) => value < low);
  const long = sorted.filter((value) => value > high);
  const inner = sorted.filter((value) => value >= low && value <= high);
  const buckets = [];
  if (short.length) {
    buckets.push({
      label: `< ${Math.ceil(low)}`,
      min: null,
      max: Math.ceil(low),
      count: short.length,
      kind: 'outlier-short',
    });
  }
  buckets.push(...buildEvenBuckets(inner));
  if (long.length) {
    buckets.push({
      label: `> ${Math.floor(high)}`,
      min: Math.floor(high),
      max: null,
      count: long.length,
      kind: 'outlier-long',
    });
  }
  return buckets;
}

/** 聚合一组题面的字数分布与语言分布 */
export function buildPromptStats(entries = []) {
  const values = [];
  const languages = { zh: 0, en: 0, other: 0 };
  let scanned = 0;
  let failed = 0;
  let totalChars = 0;
  for (const entry of entries) {
    if (!entry || entry.error) {
      failed += 1;
      continue;
    }
    scanned += 1;
    const text = String(entry.text ?? '');
    const chars = countPromptUnits(text);
    totalChars += chars;
    values.push(chars);
    languages[promptLanguage(text)] += 1;
  }
  const sorted = [...values].sort((a, b) => a - b);
  return {
    total: entries.length,
    scanned,
    failed,
    averageChars: scanned ? Math.round(totalChars / scanned) : 0,
    lengthBuckets: buildLengthBuckets(values),
    // 前端按容器宽度重新分桶时使用原始数值与 IQR 边界
    values: sorted,
    outlierBounds: computeOutlierBounds(sorted),
    languages,
  };
}

/** 从单个 task_config 文本提取题面；解析失败返回 error 标记 */
function promptEntryFromText(text) {
  try {
    const config = parseJsonc(text);
    const queries = Array.isArray(config?.queries) ? config.queries : [];
    return { text: queries.map((query) => String(query?.text ?? '')).join('\n') };
  } catch {
    return { error: true };
  }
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
    this.statsCache = new Map();
    this.statsInflight = new Map();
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

  /** 全目录题面统计（字数分布、中英文分布） */
  async stats(folderPath, { force = false, onProgress = null, maxTasks = 5000, concurrency = 12 } = {}) {
    const root = normalizeRoot(folderPath);
    if (!force) {
      const cached = this.statsCache.get(root);
      if (cached && Date.now() - cached.at < STATS_TTL) {
        return { ...cached.value, cached: true };
      }
      const pending = this.statsInflight.get(root);
      if (pending) return pending;
    }
    const task = this.computeStats(root, { maxTasks, concurrency, onProgress })
      .then((value) => {
        this.statsCache.set(root, { at: Date.now(), value });
        return value;
      })
      .finally(() => {
        this.statsInflight.delete(root);
      });
    this.statsInflight.set(root, task);
    return task;
  }

  /** 遍历 task_configs 的所有分页，并发读取题面 */
  async computeStats(root, { maxTasks, concurrency, onProgress }) {
    const startedAt = Date.now();
    const rootList = await this.obs.list(root, { limit: 1000 });
    if (!detectTaskRoot(rootList)) {
      throw new TaskDataError(
        '该目录不是任务根目录（需要同时包含 task_configs/ 和 environments/）',
        { code: 'not-task-root' },
      );
    }

    const configsDir = `${root}task_configs/`;
    const files = [];
    let marker = null;
    let hasMore = true;
    while (hasMore && files.length <= maxTasks) {
      const page = await this.obs.list(configsDir, { marker, limit: 1000 });
      const objects = Array.isArray(page.objects) ? page.objects : [];
      for (const entry of objects) {
        if (entry && entry.type !== 'folder' && taskIdFromConfigFilename(entry.name)) {
          files.push(entry);
        }
      }
      marker = page.nextMarker || null;
      hasMore = Boolean(marker);
    }

    const truncated = files.length > maxTasks;
    const selected = files.slice(0, maxTasks);
    const total = selected.length;
    const entries = new Array(total);
    let scanned = 0;

    // 数千个小文件逐个 cat 要几分钟；优先用一次 obsutil cp -r 拉取到临时目录，
    // 目录被截断或批量下载失败时回退到逐文件读取。
    let downloadedDir = null;
    if (!truncated && typeof this.obs.run === 'function') {
      downloadedDir = await this.downloadConfigs(configsDir);
    }

    try {
      if (downloadedDir) {
        for (let index = 0; index < total; index += 1) {
          const entry = selected[index];
          try {
            const text = await fs.readFile(path.join(downloadedDir.base, entry.name), 'utf8');
            entries[index] = promptEntryFromText(text);
          } catch {
            entries[index] = { error: true };
          }
          scanned += 1;
          if (scanned % 200 === 0) onProgress?.({ scanned, total });
        }
        onProgress?.({ scanned, total });
      } else {
        let cursor = 0;
        const workers = Array.from({ length: Math.min(concurrency, total) }, async () => {
          while (true) {
            const index = cursor;
            cursor += 1;
            if (index >= total) return;
            const entry = selected[index];
            try {
              const text = await this.obs.catText(`${configsDir}${entry.name}`);
              entries[index] = promptEntryFromText(text);
            } catch {
              entries[index] = { error: true };
            }
            scanned += 1;
            onProgress?.({ scanned, total });
          }
        });
        await Promise.all(workers);
      }
    } finally {
      if (downloadedDir) {
        await fs.rm(downloadedDir.root, { recursive: true, force: true }).catch(() => {});
      }
    }

    const taskValues = [];
    for (let index = 0; index < total; index += 1) {
      const entry = entries[index];
      if (entry && !entry.error) {
        taskValues.push({ file: selected[index].name, chars: countPromptUnits(entry.text) });
      }
    }

    return {
      ok: true,
      path: root,
      ...buildPromptStats(entries),
      taskValues,
      truncated,
      maxTasks,
      elapsedMs: Date.now() - startedAt,
      cached: false,
    };
  }

  /** 批量下载 task_configs 到临时目录；失败返回 null 由调用方回退 */
  async downloadConfigs(configsDir) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'obs-task-stats-'));
    try {
      await this.obs.run(['cp', configsDir, `${dir}/`, '-r', '-f', '-j=20'], {
        timeoutMs: 600_000,
      });
      // obsutil cp -r 会保留源目录名，文件通常落在 <dir>/task_configs/ 下；
      // 同时兼容直接落在 <dir>/ 的情况。
      let base = dir;
      try {
        const info = await fs.stat(path.join(dir, 'task_configs'));
        if (info.isDirectory()) base = path.join(dir, 'task_configs');
      } catch {
        // 保持 dir
      }
      return { root: dir, base };
    } catch {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      return null;
    }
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