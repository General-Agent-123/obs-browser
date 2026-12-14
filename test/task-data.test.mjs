import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  TaskDataError,
  TaskDataService,
  buildPromptStats,
  buildTaskEntries,
  countPromptUnits,
  detectTaskRoot,
  parseJsonc,
  promptLanguage,
  summarizeTask,
  taskIdFromConfigFilename,
} from '../src/task-data.mjs';

const ROOT = 'obs://bucket/task_data/261024/demo/';
const CONFIG = `${ROOT}task_configs/t1.json`;

function fakeObs({ lists = {}, texts = {} } = {}) {
  const calls = { list: [] };
  return {
    calls,
    async list(folderPath, options = {}) {
      calls.list.push({ path: folderPath, ...options });
      if (!(folderPath in lists)) throw new Error(`missing ${folderPath}`);
      return lists[folderPath];
    },
    async catText(objectPath) {
      if (!(objectPath in texts)) throw new Error(`missing ${objectPath}`);
      return texts[objectPath];
    },
  };
}

const rootList = {
  entries: [
    { type: 'folder', name: 'task_configs', path: `${ROOT}task_configs/` },
    { type: 'folder', name: 'environments', path: `${ROOT}environments/` },
  ],
  folders: [
    { type: 'folder', name: 'task_configs', path: `${ROOT}task_configs/` },
    { type: 'folder', name: 'environments', path: `${ROOT}environments/` },
  ],
  objects: [],
  nextMarker: null,
};

test('parseJsonc removes line/block comments and trailing commas', () => {
  const text = `{
    // 用户画像
    "name": "Ann",
    /* 平台 */ "platform": ["linux",],
  }`;
  assert.deepEqual(parseJsonc(text), { name: 'Ann', platform: ['linux'] });
});

test('parseJsonc returns null for empty text and throws on malformed json', () => {
  assert.equal(parseJsonc('   \n'), null);
  assert.throws(() => parseJsonc('{"a": }'), SyntaxError);
});

test('taskIdFromConfigFilename accepts json/jsonc and rejects other files', () => {
  assert.equal(taskIdFromConfigFilename('00175dbb-f98e.json'), '00175dbb-f98e');
  assert.equal(taskIdFromConfigFilename('task-1.jsonc'), 'task-1');
  assert.equal(taskIdFromConfigFilename('readme.txt'), null);
  assert.equal(taskIdFromConfigFilename('.json'), null);
});

test('taskIdFromConfigFilename keeps unicode task names', () => {
  const name = '00000001_交换三消_现实日常_89b5b580d0c90c2c__long_q1.json';
  assert.equal(taskIdFromConfigFilename(name), '00000001_交换三消_现实日常_89b5b580d0c90c2c__long_q1');
});

test('buildTaskEntries keeps unicode config file names', () => {
  const name = '00000001_交换三消_long_q1.json';
  const entries = buildTaskEntries({
    objects: [{ type: 'file', name, path: `${ROOT}task_configs/${name}`, sizeBytes: 10 }],
  });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].taskId, '00000001_交换三消_long_q1');
});

test('buildTaskEntries keeps only json config files sorted by name', () => {
  const entries = buildTaskEntries({
    objects: [
      { type: 'file', name: 'b.json', path: `${ROOT}task_configs/b.json`, sizeBytes: 10, modified: '2026-10-24T04:11:32Z' },
      { type: 'file', name: 'a.jsonc', path: `${ROOT}task_configs/a.jsonc`, sizeBytes: 0, modified: null },
      { type: 'file', name: 'readme.txt', path: `${ROOT}task_configs/readme.txt`, sizeBytes: 1 },
    ],
  });
  assert.deepEqual(entries.map((entry) => entry.file), ['a.jsonc', 'b.json']);
  assert.equal(entries[0].taskId, 'a');
  assert.equal(entries[1].sizeBytes, 10);
});

test('detectTaskRoot requires both task_configs and environments folders', () => {
  assert.equal(detectTaskRoot(rootList), true);
  assert.equal(detectTaskRoot({ folders: [{ type: 'folder', name: 'task_configs' }] }), false);
  assert.equal(detectTaskRoot({ folders: [] }), false);
});

test('summarizeTask extracts prompts, agents, skills and simulator usage', () => {
  const summary = summarizeTask({
    system: { platform: ['linux'], python: '3.12', tools: [] },
    agents: [
      { name: 'main', skills: ['skill-a'] },
      { name: 'evaluator', skills: [] },
    ],
    queries: [
      {
        agent_name: 'main',
        text: 'Do the thing',
        use_simulator: true,
        session_name: 'query1',
        timeout: 14400,
        evaluate: {
          agent_name: 'evaluator',
          eval_step: 1,
          to_simulator: true,
          rubrics_ref: 'user_queries.json#/0/evaluate/0/custom_rubrics',
          scoring_ref: 'user_queries.json#/0/evaluate/0/scoring',
        },
      },
    ],
    gateway_timeout: 14400,
  });
  assert.equal(summary.queryCount, 1);
  assert.equal(summary.prompts[0].text, 'Do the thing');
  assert.equal(summary.prompts[0].agentName, 'main');
  assert.equal(summary.prompts[0].useSimulator, true);
  assert.equal(summary.prompts[0].rubricsRef, 'user_queries.json#/0/evaluate/0/custom_rubrics');
  assert.equal(summary.usesSimulator, true);
  assert.equal(summary.hasEvaluate, true);
  assert.deepEqual(summary.agents.map((agent) => agent.name), ['main', 'evaluator']);
  assert.deepEqual(summary.skills, ['skill-a']);
});

test('overview rejects folders that are not task roots', async () => {
  const obs = fakeObs({
    lists: {
      [ROOT]: { entries: [{ type: 'folder', name: 'other' }], folders: [{ type: 'folder', name: 'other' }], objects: [], nextMarker: null },
    },
  });
  const service = new TaskDataService(obs);
  await assert.rejects(
    () => service.overview(ROOT),
    (error) => error instanceof TaskDataError && error.code === 'not-task-root',
  );
});

test('overview lists task config files and forwards pagination', async () => {
  const obs = fakeObs({
    lists: {
      [ROOT]: rootList,
      [`${ROOT}task_configs/`]: {
        entries: [{ type: 'file', name: 't1.json', path: CONFIG, sizeBytes: 10, modified: '2026-10-24T04:11:32Z' }],
        folders: [],
        objects: [{ type: 'file', name: 't1.json', path: CONFIG, sizeBytes: 10, modified: '2026-10-24T04:11:32Z' }],
        nextMarker: 'marker-2',
      },
    },
  });
  const service = new TaskDataService(obs);
  const page = await service.overview(ROOT, { marker: 'm1', limit: 25 });
  assert.equal(page.tasks.length, 1);
  assert.equal(page.tasks[0].taskId, 't1');
  assert.equal(page.nextMarker, 'marker-2');
  assert.equal(page.hasMore, true);
  const call = obs.calls.list.find((item) => item.path === `${ROOT}task_configs/`);
  assert.equal(call.marker, 'm1');
  assert.equal(call.limit, 25);
});

test('detail aggregates config and environment json files', async () => {
  const envDir = `${ROOT}environments/t1/`;
  const obs = fakeObs({
    lists: {
      [envDir]: {
        entries: [
          { type: 'file', name: 'user_profile.json' },
          { type: 'file', name: 'user_queries.json' },
        ],
        folders: [],
        objects: [],
        nextMarker: null,
      },
    },
    texts: {
      [CONFIG]: JSON.stringify({
        input_dir: { user_dir: { path: 'environments/t1', profile_file: 'user_profile.json', map_file: null } },
        queries: [{ text: 'hello', use_simulator: false }],
      }),
      [`${envDir}user_profile.json`]: '{"name":"Ann"}',
      [`${envDir}user_queries.json`]: '[]',
    },
  });
  const service = new TaskDataService(obs);
  const detail = await service.detail(ROOT, 't1.json');
  assert.equal(detail.taskId, 't1');
  assert.equal(detail.config.input_dir.user_dir.path, 'environments/t1');
  assert.deepEqual(detail.environment.profile.value, { name: 'Ann' });
  assert.deepEqual(detail.environment.queries.value, []);
  assert.equal(detail.environment.map, null);
});

test('detail marks empty environment files', async () => {
  const envDir = `${ROOT}environments/t1/`;
  const obs = fakeObs({
    lists: {
      [envDir]: {
        entries: [{ type: 'file', name: 'user_profile.json' }],
        folders: [],
        objects: [],
        nextMarker: null,
      },
    },
    texts: {
      [CONFIG]: '{"input_dir":{"user_dir":{"path":"environments/t1"}}}',
      [`${envDir}user_profile.json`]: '  \n',
    },
  });
  const service = new TaskDataService(obs);
  const detail = await service.detail(ROOT, 't1.json');
  assert.equal(detail.environment.profile.empty, true);
  assert.equal(detail.environment.profile.value, null);
});

test('detail rejects unsafe config file names', async () => {
  const service = new TaskDataService(fakeObs());
  await assert.rejects(
    () => service.detail(ROOT, '../secret.json'),
    (error) => error instanceof TaskDataError && error.code === 'bad-request',
  );
});

test('detail warns when the environment folder is missing', async () => {
  const obs = fakeObs({
    texts: {
      [CONFIG]: '{"input_dir":{"user_dir":{"path":"environments/t1"}}}',
    },
  });
  const service = new TaskDataService(obs);
  const detail = await service.detail(ROOT, 't1.json');
  assert.equal(detail.environment, null);
  assert.ok(detail.warnings.some((warning) => warning.includes('environments')));
});

test('detail reads environment folders with unicode ids', async () => {
  const id = '00000001_交换三消_long';
  const file = `${id}.json`;
  const envDir = `${ROOT}environments/${id}/`;
  const obs = fakeObs({
    lists: {
      [envDir]: {
        entries: [{ type: 'file', name: 'user_profile.json' }],
        folders: [],
        objects: [],
        nextMarker: null,
      },
    },
    texts: {
      [`${ROOT}task_configs/${file}`]: JSON.stringify({
        input_dir: { user_dir: { path: `environments/${id}` } },
      }),
      [`${envDir}user_profile.json`]: '{"name":"玩家"}',
    },
  });
  const service = new TaskDataService(obs);
  const detail = await service.detail(ROOT, file);
  assert.equal(detail.taskId, id);
  assert.deepEqual(detail.environment.profile.value, { name: '玩家' });
});

test('countPromptUnits weights chinese by char and english by 2 per word', () => {
  assert.equal(countPromptUnits('中文 提示'), 4);
  assert.equal(countPromptUnits('hello world'), 4);
  assert.equal(countPromptUnits("这是一段中文 with a few words, don't stop"), 6 + 2 * 6);
  assert.equal(countPromptUnits('123 !!!'), 0);
  assert.equal(countPromptUnits('   \n'), 0);
});

test('promptLanguage classifies chinese, english and other', () => {
  assert.equal(promptLanguage('请帮我做一个落地页'), 'zh');
  assert.equal(promptLanguage('Build me a landing page'), 'en');
  assert.equal(promptLanguage('这是一个中文的提示词，里面只有少量 english 单词'), 'zh');
  assert.equal(promptLanguage('Build a page for 中文 users'), 'en');
  assert.equal(promptLanguage('123 !!!'), 'other');
});

test('buildPromptStats isolates short and long outliers', () => {
  const entries = [
    ...Array.from({ length: 20 }, (_, i) => ({ text: '中'.repeat(300 + i) })),
    ...Array.from({ length: 20 }, (_, i) => ({ text: '中'.repeat(400 + i) })),
    { text: '中'.repeat(5) },
    { text: '中'.repeat(20000) },
  ];
  const stats = buildPromptStats(entries);
  const shortBucket = stats.lengthBuckets.find((bucket) => bucket.kind === 'outlier-short');
  const longBucket = stats.lengthBuckets.find((bucket) => bucket.kind === 'outlier-long');
  assert.equal(shortBucket.count, 1);
  assert.equal(longBucket.count, 1);
  assert.equal(stats.lengthBuckets.filter((bucket) => bucket.kind === 'inner').length, 4);
  assert.equal(
    stats.lengthBuckets.reduce((sum, bucket) => sum + bucket.count, 0),
    42,
  );
});

test('buildPromptStats returns a single bucket for identical lengths', () => {
  const stats = buildPromptStats([
    { text: '中'.repeat(300) },
    { text: '中'.repeat(300) },
  ]);
  assert.equal(stats.lengthBuckets.length, 1);
  assert.equal(stats.lengthBuckets[0].count, 2);
});

test('buildPromptStats exposes sorted values and outlier bounds', () => {
  const stats = buildPromptStats([
    { text: '中'.repeat(300) },
    { text: '中'.repeat(100) },
    { text: '中'.repeat(500) },
  ]);
  assert.deepEqual(stats.values, [100, 300, 500]);
  assert.ok(stats.outlierBounds.low <= 100);
  assert.ok(stats.outlierBounds.high >= 500);
});

test('buildPromptStats buckets lengths and counts languages', () => {
  const stats = buildPromptStats([
    { text: '中'.repeat(150) },
    { text: 'word '.repeat(175) },
    { text: 'word '.repeat(300) },
    { text: 'word '.repeat(600) },
    { text: '中'.repeat(6000) },
    { error: true },
  ]);
  assert.equal(stats.total, 6);
  assert.equal(stats.scanned, 5);
  assert.equal(stats.failed, 1);
  const outliers = stats.lengthBuckets.filter((bucket) => bucket.kind !== 'inner');
  const inner = stats.lengthBuckets.filter((bucket) => bucket.kind === 'inner');
  assert.equal(outliers.length, 1);
  assert.equal(outliers[0].kind, 'outlier-long');
  assert.equal(outliers[0].count, 1);
  assert.equal(inner.length, 4);
  assert.equal(
    inner.reduce((sum, bucket) => sum + bucket.count, 0),
    4,
  );
  assert.deepEqual(stats.languages, { zh: 2, en: 3, other: 0 });
  assert.equal(stats.averageChars, 1660);
});

test('stats walks pages, reports progress and tolerates failures', async () => {
  const configsDir = `${ROOT}task_configs/`;
  const obs = fakeObs({
    lists: {
      [ROOT]: rootList,
      [configsDir]: {
        entries: [
          { type: 'file', name: 'a.json', path: `${configsDir}a.json` },
          { type: 'file', name: 'b.json', path: `${configsDir}b.json` },
        ],
        objects: [
          { type: 'file', name: 'a.json', path: `${configsDir}a.json` },
          { type: 'file', name: 'b.json', path: `${configsDir}b.json` },
        ],
        folders: [],
        nextMarker: null,
      },
    },
    texts: {
      [`${configsDir}a.json`]: JSON.stringify({ queries: [{ text: '中'.repeat(300) }] }),
      // b.json 缺失，catText 会抛错
    },
  });
  const service = new TaskDataService(obs);
  const progress = [];
  const stats = await service.stats(ROOT, { onProgress: (item) => progress.push(item) });
  assert.equal(stats.total, 2);
  assert.equal(stats.scanned, 1);
  assert.equal(stats.failed, 1);
  assert.equal(stats.lengthBuckets.length, 1);
  assert.equal(stats.lengthBuckets[0].count, 1);
  assert.deepEqual(stats.taskValues, [{ file: 'a.json', chars: 300 }]);
  assert.equal(stats.languages.zh, 1);
  assert.equal(progress.at(-1).scanned, 2);
  assert.equal(progress.at(-1).total, 2);
});

test('stats caches results until forced', async () => {
  const configsDir = `${ROOT}task_configs/`;
  const obs = fakeObs({
    lists: {
      [ROOT]: rootList,
      [configsDir]: {
        entries: [{ type: 'file', name: 'a.json', path: `${configsDir}a.json` }],
        objects: [{ type: 'file', name: 'a.json', path: `${configsDir}a.json` }],
        folders: [],
        nextMarker: null,
      },
    },
    texts: {
      [`${configsDir}a.json`]: JSON.stringify({ queries: [{ text: 'hello world' }] }),
    },
  });
  const service = new TaskDataService(obs);
  const first = await service.stats(ROOT);
  const second = await service.stats(ROOT);
  assert.equal(second.cached, true);
  assert.deepEqual(second.languages, first.languages);
  assert.equal(obs.calls.list.filter((call) => call.path === configsDir).length, 1);
  await service.stats(ROOT, { force: true });
  assert.equal(obs.calls.list.filter((call) => call.path === configsDir).length, 2);
});

test('stats marks truncated beyond maxTasks', async () => {
  const configsDir = `${ROOT}task_configs/`;
  const files = ['a.json', 'b.json', 'c.json'];
  const obs = fakeObs({
    lists: {
      [ROOT]: rootList,
      [configsDir]: {
        entries: files.map((name) => ({ type: 'file', name, path: `${configsDir}${name}` })),
        objects: files.map((name) => ({ type: 'file', name, path: `${configsDir}${name}` })),
        folders: [],
        nextMarker: null,
      },
    },
    texts: Object.fromEntries(
      files.map((name) => [`${configsDir}${name}`, JSON.stringify({ queries: [{ text: 'hi' }] })]),
    ),
  });
  const service = new TaskDataService(obs);
  const stats = await service.stats(ROOT, { maxTasks: 2 });
  assert.equal(stats.total, 2);
  assert.equal(stats.truncated, true);
});

test('stats bulk-downloads configs when obsutil run is available', async () => {
  const configsDir = `${ROOT}task_configs/`;
  const obs = fakeObs({
    lists: {
      [ROOT]: rootList,
      [configsDir]: {
        entries: [{ type: 'file', name: 'a.json', path: `${configsDir}a.json` }],
        objects: [{ type: 'file', name: 'a.json', path: `${configsDir}a.json` }],
        folders: [],
        nextMarker: null,
      },
    },
    // 故意不提供 catText：如果走逐文件路径，scanned 会是 0
    texts: {},
  });
  let runArgs = null;
  obs.run = async (args) => {
    runArgs = args;
    const dir = args[2];
    // obsutil cp -r 会保留源目录名，文件落在 <目标>/task_configs/ 下
    const base = path.join(dir, 'task_configs');
    await fs.mkdir(base, { recursive: true });
    await fs.writeFile(
      path.join(base, 'a.json'),
      JSON.stringify({ queries: [{ text: '中文题面测试' }] }),
    );
    return { stdout: '', stderr: '' };
  };
  const service = new TaskDataService(obs);
  const stats = await service.stats(ROOT);
  assert.equal(stats.total, 1);
  assert.equal(stats.scanned, 1);
  assert.equal(stats.failed, 0);
  assert.equal(stats.languages.zh, 1);
  assert.equal(runArgs[0], 'cp');
  assert.equal(runArgs[1], configsDir);
  await assert.rejects(() => fs.access(runArgs[2]), { code: 'ENOENT' });
});