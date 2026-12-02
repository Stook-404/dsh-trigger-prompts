/**
 * 冒烟测试：不启动 DSH，直接构造一个假 ctx 跑通「汇总 + 归属 + 两个 HTTP 接口」。
 *   node tests/smoke.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import plugin, {
  LIST_ROUTE,
  DICT_ROUTE,
  TOGGLE_ROUTE,
  buildPayload,
  scanWorkspaceSkills,
  setSkillDisabled,
} from '../lib/index.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tp-'));
const profileDir = path.join(tmp, 'profiles', 'testprofile');
fs.mkdirSync(path.join(profileDir, 'node_modules', 'fake-plugin', 'lib'), { recursive: true });
fs.writeFileSync(
  path.join(profileDir, 'package.json'),
  JSON.stringify({
    name: 'test-profile',
    dsh: { profile: { bundles: ['fake-plugin', 'missing-plugin'] } },
  }),
);
fs.writeFileSync(
  path.join(profileDir, 'node_modules', 'fake-plugin', 'package.json'),
  JSON.stringify({ name: 'fake-plugin', version: '1.2.3', description: '假插件，用于测试' }),
);
fs.writeFileSync(
  path.join(profileDir, 'node_modules', 'fake-plugin', 'lib', 'index.js'),
  'export function apply(ctx) { ctx.tools.register({ name: "fake_paint", description: "画一只假鲸鱼" }); }\n',
);

const home = path.join(tmp, 'home');
fs.mkdirSync(path.join(home, '.dsh', 'profiles'), { recursive: true });
fs.cpSync(profileDir, path.join(home, '.dsh', 'profiles', 'testprofile'), { recursive: true });
process.env.DSH_PROFILE = 'testprofile';
const originalHome = os.homedir;
os.homedir = () => home;

const schemas = [
  { name: 'fake_paint', description: '画一只假鲸鱼', parameters: { type: 'object' } },
  { name: 'fake_status', description: '查看假鲸鱼状态', parameters: { type: 'object' } },
  { name: 'builtin_thing', description: '系统自带工具', parameters: { type: 'object' } },
];

const toggleFile = path.join(tmp, 'toggle-skill', 'SKILL.md');
fs.mkdirSync(path.dirname(toggleFile), { recursive: true });
fs.writeFileSync(toggleFile, '---\nname: toggle-skill\ndescription: 用来测开关\n---\n\n# 正文\n', 'utf8');

const fakeSkills = {
  snapshot: async ({ cwd }) => ({
    complete: true,
    skills: [
      {
        name: 'impeccable',
        description: '前端界面设计 / 重构 / critique 的技能',
        whenToUse: '需要改界面的时候',
        invocation: { modelInvocable: true, userInvocable: true },
        source: 'project',
        provider: 'filesystem',
        path: path.join(cwd, '.dsh', 'skills', 'impeccable', 'SKILL.md'),
      },
      {
        name: 'toggle-skill',
        description: '用来测开关',
        invocation: { modelInvocable: true, userInvocable: true },
        source: 'project',
        provider: 'filesystem',
        path: toggleFile,
      },
    ],
  }),
};

const registeredRoutes = [];
const fakeScope = {
  tools: { schemas: () => schemas },
  skills: fakeSkills,
  webServer: {
    register: (route) => {
      registeredRoutes.push(route);
      return () => {};
    },
  },
  effect: (factory) => factory(),
  logger: () => ({ info: () => {} }),
};

const ctx = {
  inject: (_deps, callback) => callback(fakeScope),
  effect: (factory) => factory(),
  logger: () => ({ info: () => {} }),
};

plugin.apply(ctx);

assert.equal(registeredRoutes.length, 3, '应注册清单、词典、开关三个路由');
const listRoute = registeredRoutes.find((route) => route.path === LIST_ROUTE);
const dictRoute = registeredRoutes.find((route) => route.path === DICT_ROUTE);
assert.ok(listRoute && dictRoute, '两个路由都要注册');
assert.equal(listRoute.kind, 'exact');

const payload = await buildPayload(fakeScope, fakeScope.skills);
assert.equal(payload.ok, true);
assert.equal(payload.tools.length, 3);
assert.equal(payload.tools.find((t) => t.name === 'fake_paint').plugin, 'fake-plugin');
assert.equal(payload.tools.find((t) => t.name === 'builtin_thing').plugin, null);
assert.equal(payload.plugins.find((p) => p.id === 'fake-plugin').count, 1);
assert.match(payload.warnings.join(','), /missing-plugin/);
const skillsByName = new Map(payload.skills.map((skill) => [skill.name, skill]));
assert.ok(skillsByName.has('impeccable'), '技能注册表快照里的技能应出现');
assert.ok(skillsByName.get('impeccable').cwd, '应记录快照所用工作区');
assert.equal(payload.skillsComplete, true);
assert.ok(
  payload.skills.every((skill) => typeof skill.name === 'string' && typeof skill.description === 'string'),
  '每条技能都要有 name 与 description',
);
// 兜底扫描会带上本机真实工作区里的项目级技能，这里只要求「注册表的没被它盖掉」
assert.equal(skillsByName.get('impeccable').description, '前端界面设计 / 重构 / critique 的技能');

const response = await new Promise((resolve) => {
  let status = 0;
  let body = '';
  const res = {
    writeHead: (code) => { status = code; },
    write: (chunk) => { body += chunk; },
    end: (chunk) => resolve({ status, body: body + (chunk ?? '') }),
    setHeader: () => {},
  };
  listRoute.handler({ method: 'GET', url: LIST_ROUTE }, res);
});

assert.equal(response.status, 200);
const parsed = JSON.parse(response.body);
assert.equal(parsed.tools.length, 3);

const dictResponse = await new Promise((resolve) => {
  let status = 0;
  let body = '';
  const res = {
    writeHead: (code) => { status = code; },
    write: () => {},
    end: (chunk) => resolve({ status, body: String(chunk ?? '') }),
  };
  dictRoute.handler({ method: 'GET', url: DICT_ROUTE }, res);
});
assert.equal(dictResponse.status, 200);
const dict = JSON.parse(dictResponse.body);
assert.ok(dict.tools && Object.keys(dict.tools).length > 10, '中文注释表应有条目');
assert.equal(typeof dict.tools.generate_image, 'string', '工具条目应为一句话说明');
assert.equal(typeof dict.plugins['dsh-image-gen'].intro, 'string', '插件条目应带 3 行简介');
assert.equal(dict.plugins['dsh-image-gen'].name, '图像生成');

// 兜底扫描：注册表拿不到项目级技能时，自己按 <cwd>/.dsh/skills 一层深读一遍
const ws = path.join(tmp, 'ws');
const mkSkill = (dir, frontmatter) => {
  fs.mkdirSync(path.join(ws, '.dsh', 'skills', dir), { recursive: true });
  fs.writeFileSync(path.join(ws, '.dsh', 'skills', dir, 'SKILL.md'), '---\n' + frontmatter + '\n---\n正文\n');
};
mkSkill('demo-skill', 'name: demo-skill\ndescription: >-\n  折叠起来的\n  第二行\nuser-invocable: false');
mkSkill('bad-name', 'name: Bad_Name\ndescription: 非法名字应被跳过');
mkSkill('no-desc', 'name: no-desc');
const scanned = scanWorkspaceSkills(ws);
assert.equal(scanned.length, 1, '只应收下合法的项目级技能');
assert.equal(scanned[0].name, 'demo-skill');
assert.equal(scanned[0].source, 'project-dsh');
assert.match(scanned[0].description, /折叠起来的 第二行/, '折叠块 description 应被拼成一行');
assert.equal(scanned[0].invocation.userInvocable, false, 'user-invocable: false 要传下来');
assert.equal(scanned[0].invocation.modelInvocable, true);

/* 禁用 / 恢复：直接改 SKILL.md 的 frontmatter（这是 DSH 唯一生效的开关途径） */
const toggleService = {
  snapshot: async () => ({
    complete: true,
    skills: [
      {
        name: 'toggle-skill',
        description: '用来测开关',
        invocation: { modelInvocable: true, userInvocable: true },
        source: 'project',
        provider: 'filesystem',
        path: toggleFile,
      },
    ],
  }),
};

const offResult = await setSkillDisabled(toggleService, 'toggle-skill', true);
assert.equal(offResult.disabled, true, '禁用后应读到 disable-model-invocation: true');
assert.equal(offResult.modelInvocable, false);
assert.equal(offResult.changed, true);
const offText = fs.readFileSync(toggleFile, 'utf8');
assert.match(offText, /^---\r?\ndisable-model-invocation: true\r?\nname: toggle-skill/, '应在 frontmatter 顶部加一行：\n' + offText);
assert.ok(offText.endsWith('# 正文\n'), '正文不能被改动');

const againResult = await setSkillDisabled(toggleService, 'toggle-skill', true);
assert.equal(againResult.changed, false, '已经是禁用状态时不应再改文件');

const onResult = await setSkillDisabled(toggleService, 'toggle-skill', false);
assert.equal(onResult.disabled, false);
assert.equal(onResult.changed, true);
const onText = fs.readFileSync(toggleFile, 'utf8');
assert.ok(!/disable-model-invocation/.test(onText), '恢复后应把那一行删掉：\n' + onText);
assert.match(onText, /^---\r?\nname: toggle-skill/, '回到原始顺序');

await assert.rejects(() => setSkillDisabled(toggleService, 'not-exist', true), /找不到这个技能/);

/* POST /toggle 路由 */
const toggleRoute = registeredRoutes.find((route) => route.path === TOGGLE_ROUTE);
assert.ok(toggleRoute, '开关路由应注册');
const postResult = await new Promise((resolve) => {
  let status = 0;
  let body = '';
  const res = {
    writeHead: (code) => { status = code; },
    end: (chunk) => resolve({ status, body: String(chunk ?? '') }),
  };
  const payloadText = JSON.stringify({ name: 'toggle-skill', disabled: true });
  toggleRoute.handler(
    {
      method: 'POST',
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(payloadText, 'utf8');
      },
    },
    res,
  );
});
assert.equal(postResult.status, 200, 'POST 应成功：' + postResult.body);
const postJson = JSON.parse(postResult.body);
assert.equal(postJson.ok, true);
assert.equal(postJson.disabled, true);
assert.equal(postJson.modelInvocable, false);
assert.match(fs.readFileSync(toggleFile, 'utf8'), /disable-model-invocation: true/, '路由应真的写到文件');

const methodResult = await new Promise((resolve) => {
  let status = 0;
  toggleRoute.handler({ method: 'GET' }, { writeHead: (code) => { status = code; }, end: (chunk) => resolve({ status, body: String(chunk ?? '') }) });
});
assert.equal(methodResult.status, 405, 'GET 应被拒绝');

os.homedir = originalHome;
fs.rmSync(tmp, { recursive: true, force: true });

console.log('smoke ok:', JSON.stringify({
  routes: registeredRoutes.map((route) => route.path),
  tools: parsed.tools.map((t) => `${t.name}@${t.plugin ?? 'builtin'}`),
  plugins: parsed.plugins.map((p) => `${p.id}#${p.count}`),
  dictEntries: Object.keys(dict.tools).length,
}, null, 2));
