import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TaskDataError,
  TaskDataService,
  buildTaskEntries,
  detectTaskRoot,
  parseJsonc,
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