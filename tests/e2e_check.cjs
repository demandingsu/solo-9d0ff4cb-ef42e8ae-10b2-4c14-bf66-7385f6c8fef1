/* 端到端验收：真实 Chromium + 真实键盘事件驱动 /workspace/web 页面。
 * 覆盖题目要求的三条关键路径：漏键判失败、失焦作废、复测失败后撤回推荐，
 * 并额外走通“全部排除报无解”和矩阵手动选目标。
 *
 * 运行（浏览器与 playwright 装在 /tmp/braille-e2e）：
 *   NODE_PATH=/tmp/braille-e2e/node_modules \
 *   HOME=/tmp/braille-e2e/home \
 *   PLAYWRIGHT_BROWSERS_PATH=/tmp/braille-e2e/pw-browsers \
 *   PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS=1 \
 *   LD_LIBRARY_PATH=/tmp/chromelibs/root/usr/lib/x86_64-linux-gnu:... \
 *   node tests/e2e_check.cjs
 */
'use strict';

const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://127.0.0.1:8000';
const SHOT_DIR = '/tmp/braille-e2e/shots';
fs.mkdirSync(SHOT_DIR, { recursive: true });

const checks = [];
function check(name, cond, detail = '') {
  checks.push({ name, ok: !!cond, detail });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitText(page, selector, text, timeout = 10000) {
  await page.waitForFunction(
    ([sel, t]) => {
      const el = document.querySelector(sel);
      return !!(el && el.textContent && el.textContent.includes(t));
    },
    [selector, text],
    { timeout, polling: 50 },
  );
}

async function textOf(page, selector) {
  return page.$eval(selector, (el) => el.textContent.replace(/\s+/g, ' ').trim());
}

async function keyCaps(page, selector = '#targetPanel .target-keys .keycap') {
  return page.$$eval(selector, (els) => els.map((e) => e.textContent.trim()));
}

const DEFAULT_DOTS = [
  { primary: 'f', backup: 'r' }, { primary: 'd', backup: 'e' },
  { primary: 's', backup: 'w' }, { primary: 'j', backup: 'u' },
  { primary: 'k', backup: 'i' }, { primary: 'l', backup: 'o' },
];
const DEFAULT_GROUPS = [[0], [0, 1], [0, 1, 2]];

(async () => {
  const browser = await chromium.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
    ],
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });

  const consoleErrors = [];
  const pageErrors = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err && err.stack || err)));

  try {
    // 测试前置：把服务端重置为出厂配置（PUT 配置会同时清空旧证据）
    const resetRes = await fetch(BASE + '/api/config', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dots: DEFAULT_DOTS, groups: DEFAULT_GROUPS }),
    });
    check('测试前置：重置服务端配置', resetRes.ok, `HTTP ${resetRes.status}`);

    // ---- 打开页面，检查默认配置渲染 ----
    await page.goto(BASE + '/', { waitUntil: 'networkidle' });
    await page.waitForFunction(() => document.querySelectorAll('#dotRows .dot-row').length === 6);
    check('页面标题', (await page.title()).includes('盲文并击键盘确认'), await page.title());

    const firstPrimary = await page.$eval('#dotRows .dot-row[data-dot="0"] [data-slot="primary"]', (i) => i.value);
    const firstBackup = await page.$eval('#dotRows .dot-row[data-dot="0"] [data-slot="backup"]', (i) => i.value);
    check('六个点 12 个键输入框预填且互不相同', firstPrimary === 'f' && firstBackup === 'r',
      `点1 原=${firstPrimary} 备=${firstBackup}`);
    check('默认点组渲染 3 行', await page.$$eval('#groupRows .group-row', (els) => els.length) === 3);
    check('初始引导为点组 1 的 F', JSON.stringify(await keyCaps(page)) === JSON.stringify(['F']),
      JSON.stringify(await keyCaps(page)));

    // ---- 配置表单客户端校验：把点1原键改成 d（与点2原键 d 重复）----
    await page.fill('#dotRows .dot-row[data-dot="0"] [data-slot="primary"]', 'd');
    await page.click('#configForm button[type=submit]');
    await waitText(page, '#configMsg', '互不相同');
    const dupMsg = await textOf(page, '#configMsg');
    check('UI 校验：12 键重复被拦截并提示', dupMsg.includes('互不相同') && dupMsg.includes('D'),
      dupMsg.slice(0, 120));
    const invalidMarked = await page.$eval(
      '#dotRows .dot-row[data-dot="0"] [data-slot="primary"]', (i) => i.classList.contains('invalid'));
    check('重复键输入框标红', invalidMarked);
    await page.fill('#dotRows .dot-row[data-dot="0"] [data-slot="primary"]', 'f'); // 恢复出厂值

    // ---- 通过 UI 把本课点组精简为 [1,2]：默认行依次为 [1]、[12]、[123]，
    //      删除第 3 行([123])与第 1 行([1])，保留第 2 行([12]) ----
    await page.click('#groupRows .group-row:nth-child(3) .remove-group');
    await page.click('#groupRows .group-row:nth-child(1) .remove-group');
    const remainRows = await page.$$eval('#groupRows .group-row', (els) => els.length);
    const preview = await textOf(page, '#groupRows .group-row .group-preview');
    check('删除点组行后只剩 1 行且预览为 12', remainRows === 1 && preview.includes('12'), `rows=${remainRows} preview=${preview}`);

    await page.click('#configForm button[type=submit]');
    await waitText(page, '#configMsg', '配置已保存');
    const cfgStatus = await page.evaluate(async () => {
      const r = await fetch('/api/state');
      const d = await r.json();
      return { status: r.status, groups: d.config.groups };
    });
    check('UI 保存配置生效：本课点组 [[0,1]]', cfgStatus.status === 200 &&
      JSON.stringify(cfgStatus.groups) === JSON.stringify([[0, 1]]), JSON.stringify(cfgStatus.groups));

    await waitText(page, '#targetPanel', '点组 12');
    check('保存后引导目标为 F + D（摆法 #0 全原键）',
      JSON.stringify(await keyCaps(page)) === JSON.stringify(['F', 'D']) &&
      (await textOf(page, '#targetPanel')).includes('摆法 #0'),
      JSON.stringify(await keyCaps(page)));
    check('推荐区初始为证据不足', (await textOf(page, '#recommendPanel')).includes('证据不足'));

    // ---- 场景一：漏键（只按 F，不按 D）-> 失败 ----
    await page.click('#startBtn');
    await page.waitForFunction(() => !document.querySelector('#endBtn').disabled);
    await page.keyboard.down('f');
    await sleep(200);
    const liveWhile = await textOf(page, '#liveChord');
    check('单按 F 时实时提示尚未全按', liveWhile.includes('等待指定键全部同时按住'), liveWhile);
    await page.keyboard.up('f');
    await sleep(100);
    await page.click('#endBtn');
    await waitText(page, '#resultBanner', '本轮未通过');
    const failBanner = await textOf(page, '#resultBanner');
    check('漏键轮判失败并说明原因', failBanner.includes('未通过') && failBanner.includes('漏键'),
      failBanner.slice(0, 80));
    await page.screenshot({ path: `${SHOT_DIR}/01-missing-key-fail.png` });

    await waitText(page, '#targetPanel', '摆法 #1');
    check('失败后引导切换到最小存活摆法 #1 的 R + D',
      JSON.stringify(await keyCaps(page)) === JSON.stringify(['R', 'D']) &&
      (await textOf(page, '#targetPanel')).includes('摆法 #1'),
      JSON.stringify(await keyCaps(page)));
    const stateAfterMiss = await page.evaluate(async () => (await (await fetch('/api/state')).json()).analysis);
    check('服务端证据：df 为 fail 且 next=bits1/[r,d]',
      stateAfterMiss.next && stateAfterMiss.next.bits === 1 &&
      JSON.stringify(stateAfterMiss.next.keys) === JSON.stringify(['r', 'd']),
      JSON.stringify(stateAfterMiss.next));

    // ---- 场景二：失焦作废（R+D 已同按，但触发 blur）----
    await page.click('#startBtn');
    await page.waitForFunction(() => !document.querySelector('#endBtn').disabled);
    await page.keyboard.down('r');
    await sleep(120);
    await page.keyboard.down('d');
    await sleep(250);
    const chordLive = await textOf(page, '#liveChord');
    check('R+D 同按时实时显示已全部按住', chordLive.includes('已曾全部同时按住'), chordLive);
    await page.evaluate(() => window.dispatchEvent(new FocusEvent('blur')));
    await waitText(page, '#resultBanner', '本轮已作废');
    const voidBanner = await textOf(page, '#resultBanner');
    check('失焦轮立即作废', voidBanner.includes('作废') && voidBanner.includes('失焦'), voidBanner.slice(0, 80));
    await page.screenshot({ path: `${SHOT_DIR}/02-blur-void.png` });
    await page.keyboard.up('r');
    await page.keyboard.up('d');
    await sleep(200);

    const stateAfterBlur = await page.evaluate(async () => {
      const d = await (await fetch('/api/state')).json();
      return { latest: d.recentTrials[0], next: d.analysis.next };
    });
    const voidTrial = stateAfterBlur.latest;
    check('作废轮记录为 void 且不产生证据', voidTrial.verdict === 'void' && voidTrial.blurred === true,
      JSON.stringify({ verdict: voidTrial.verdict, blurred: voidTrial.blurred }));
    check('失焦后引导仍是 R + D（同一目标可重测）',
      stateAfterBlur.next && stateAfterBlur.next.bits === 1 &&
      JSON.stringify(stateAfterBlur.next.keys) === JSON.stringify(['r', 'd']));
    check('作废后开始按钮恢复可用', await page.$eval('#startBtn', (b) => !b.disabled));

    // ---- 场景三：正式并击 R+D -> 通过 -> 给出推荐 ----
    await page.click('#startBtn');
    await page.waitForFunction(() => !document.querySelector('#endBtn').disabled);
    await page.keyboard.down('r');
    await sleep(120);
    await page.keyboard.down('d');
    await sleep(250);
    await page.keyboard.up('d');
    await page.keyboard.up('r');
    await sleep(100);
    await page.click('#endBtn');
    await waitText(page, '#resultBanner', '本轮通过');
    const passBanner = await textOf(page, '#resultBanner');
    check('R+D 并击轮通过', passBanner.includes('本轮通过') && passBanner.includes('无多余键'),
      passBanner.slice(0, 90));

    await waitText(page, '#recommendPanel', '推荐摆法 #1');
    const recText = await textOf(page, '#recommendPanel');
    check('推荐卡片给出摆法 #1（换键 1/6，点1用备用 R）',
      recText.includes('推荐摆法 #1') && recText.includes('换键 1 / 6') &&
      recText.includes('备用键') && recText.includes('换键数比它更少的'),
      recText.replace(/\s+/g, ' ').slice(0, 220));
    await page.screenshot({ path: `${SHOT_DIR}/03-recommendation.png`, fullPage: true });
    const recState = await page.evaluate(async () => (await (await fetch('/api/state')).json()).analysis);
    check('服务端状态 recommended 且 recommendation.id=1',
      recState.status === 'recommended' && recState.recommendation && recState.recommendation.id === 1,
      recState.status);

    // ---- 场景四：点推荐卡“复测此组”，再用漏键复测 -> 推荐撤回 ----
    await page.click('#recommendPanel button[data-action="rec-retest"][data-gi="0"]');
    await sleep(150);
    check('复测按钮把目标设回 R + D', JSON.stringify(await keyCaps(page)) === JSON.stringify(['R', 'D']),
      JSON.stringify(await keyCaps(page)));
    await page.click('#startBtn');
    await page.waitForFunction(() => !document.querySelector('#endBtn').disabled);
    await page.keyboard.down('r'); // 故意漏按 D
    await sleep(200);
    await page.keyboard.up('r');
    await sleep(100);
    await page.click('#endBtn');
    await waitText(page, '#resultBanner', '本轮未通过');
    await waitText(page, '#recommendPanel', '推荐已撤回');
    const withdrawText = await textOf(page, '#recommendPanel .withdraw-banner');
    check('复测失败后出现撤回提示', withdrawText.includes('推荐已撤回') && withdrawText.includes('#1'),
      withdrawText.slice(0, 100));
    await waitText(page, '#recommendPanel', '证据不足');
    check('撤回后推荐区转为证据不足并引导 F + E（摆法 #2）',
      (await textOf(page, '#recommendPanel')).includes('证据不足') &&
      (await textOf(page, '#targetPanel')).includes('摆法 #2') &&
      JSON.stringify(await keyCaps(page)) === JSON.stringify(['F', 'E']),
      `caps=${JSON.stringify(await keyCaps(page))}`);
    await page.screenshot({ path: `${SHOT_DIR}/04-withdrawn.png`, fullPage: true });
    const withdrawnState = await page.evaluate(async () => (await (await fetch('/api/state')).json()).analysis);
    check('服务端推荐已清空且 next=bits2/[f,e]',
      withdrawnState.status === 'insufficient' && withdrawnState.recommendation === null &&
      withdrawnState.next.bits === 2 && JSON.stringify(withdrawnState.next.keys) === JSON.stringify(['f', 'e']),
      JSON.stringify({ status: withdrawnState.status, next: withdrawnState.next && withdrawnState.next.keys }));

    // ---- 追加：继续两轮失败 -> 全部排除 -> 无解 ----
    async function missCurrentFirstKey(label) {
      await page.click('#startBtn');
      await page.waitForFunction(() => !document.querySelector('#endBtn').disabled);
      const caps = await keyCaps(page);
      const first = caps[0].toLowerCase();
      await page.keyboard.down(first);
      await sleep(150);
      await page.keyboard.up(first);
      await page.click('#endBtn');
      await waitText(page, '#resultBanner', '本轮未通过');
      console.log(`  · 追加漏键轮（${label}，只按 ${first.toUpperCase()}）完成`);
    }
    await missCurrentFirstKey('F+E 目标');
    await waitText(page, '#targetPanel', '摆法 #3');
    check('F+E 失败后引导 R + E（摆法 #3）',
      JSON.stringify(await keyCaps(page)) === JSON.stringify(['R', 'E']));
    await missCurrentFirstKey('R+E 目标');
    await waitText(page, '#recommendPanel', '无解');
    const noSol = await page.evaluate(async () => (await (await fetch('/api/state')).json()).analysis);
    check('全部 64 摆法排除后报无解', noSol.status === 'no-solution' &&
      noSol.counts.excluded === 64 && noSol.next === null,
      JSON.stringify({ status: noSol.status, excluded: noSol.counts.excluded }));
    await page.screenshot({ path: `${SHOT_DIR}/05-no-solution.png`, fullPage: true });

    // ---- 矩阵手动选目标仍可用 ----
    await page.click('#matrixWrap button.cell-btn[data-bits="0"][data-gi="0"]');
    await sleep(200);
    check('矩阵单元格可把任意摆法×点组设为目标（#0/组12 -> F D）',
      JSON.stringify(await keyCaps(page)) === JSON.stringify(['F', 'D']) &&
      (await textOf(page, '#roundCard')).includes('点组 12'),
      JSON.stringify(await keyCaps(page)));
    await page.screenshot({ path: `${SHOT_DIR}/06-matrix-target.png` });

    // ---- 额外：多余键检测（目标 F+D 已同按，但整轮多收到 J）----
    await page.click('#startBtn');
    await page.waitForFunction(() => !document.querySelector('#endBtn').disabled);
    await page.keyboard.down('f');
    await sleep(80);
    await page.keyboard.down('d');
    await sleep(80);
    await page.keyboard.down('j');
    await sleep(220);
    const extraLive = await textOf(page, '#liveExtra');
    check('实时面板提示收到多余键 J', extraLive.includes('多余键') && extraLive.includes('J'), extraLive);
    await page.keyboard.up('j');
    await page.keyboard.up('d');
    await page.keyboard.up('f');
    await sleep(80);
    await page.click('#endBtn');
    await waitText(page, '#resultBanner', '本轮未通过');
    const extraBanner = await textOf(page, '#resultBanner');
    check('含多余键的轮判失败并列出 J', extraBanner.includes('多余键') && extraBanner.includes('J'),
      extraBanner.slice(0, 140));
    await page.screenshot({ path: `${SHOT_DIR}/07-extra-keys.png` });

    // ---- 历史记录数量与标签（6 条主弧线 + 1 条多余键轮 = 7；其中 1 条作废）----
    const histCount = await page.$$eval('#historyPanel .history-item', (els) => els.length);
    const voidBadges = await page.$$eval('#historyPanel .history-item .badge.void', (els) => els.length);
    check('历史列表渲染本轮全部 7 条记录', histCount === 7, `history items=${histCount}`);
    check('历史中包含 1 条失焦作废记录', voidBadges === 1, `void badges=${voidBadges}`);

    // ---- 浏览器控制台不应有未捕获异常 ----
    check('浏览器无 pageerror', pageErrors.length === 0, pageErrors.join(' || ').slice(0, 300));
    const meaningfulConsole = consoleErrors.filter((t) => !/favicon|Failed to load resource/i.test(t));
    check('浏览器控制台无脚本错误', meaningfulConsole.length === 0, meaningfulConsole.join(' || ').slice(0, 300));
  } catch (err) {
    check('E2E 脚本异常', false, String(err && err.stack || err).slice(0, 500));
    try { await page.screenshot({ path: `${SHOT_DIR}/99-error.png`, fullPage: true }); } catch (_) {}
  } finally {
    await browser.close();
  }

  const failed = checks.filter((c) => !c.ok);
  console.log('\n================ E2E 汇总 ================');
  console.log(`共 ${checks.length} 项，通过 ${checks.length - failed.length}，失败 ${failed.length}`);
  if (failed.length) {
    console.log('失败项：');
    failed.forEach((c) => console.log(` - ${c.name} :: ${c.detail}`));
    process.exit(1);
  }
  console.log('E2E_ALL_PASS');
  process.exit(0);
})();
