/* 盲文并击键盘确认 —— 前端逻辑（原生 JS，无依赖）。
 * 负责：配置表单、键盘事件采集（物理 code）、轮次状态机、
 *       调用标准库后端 API、渲染推荐/64 摆法矩阵/记录。
 */
'use strict';

(() => {
  const DOT_COUNT = 6;
  const LETTER_RE = /^[a-z]$/;

  const state = {
    data: null,            // 最近一次 /api/state 快照
    target: null,          // 本轮目标 {groupIndex,dots,label,bits,layoutId,swaps,keys,keySet}
    round: 'idle',         // 'idle' | 'running'
    capture: null,         // 本轮采集缓冲
    lastResult: null,      // 最近一次服务端判定的 trial
    submitError: null,
    lastPayload: null,
    submitting: false,
    withdrawNotice: null,  // 推荐被复测撤回时的摆法 id
  };

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  // -------------------------------------------------------------------------
  // 工具
  // -------------------------------------------------------------------------
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function toast(msg, ms = 2400) {
    const el = $('#toast');
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => { el.hidden = true; }, ms);
  }

  async function api(path, options = {}) {
    const res = await fetch(path, {
      headers: { 'Content-Type': 'application/json' },
      ...options,
    });
    let body = null;
    try { body = await res.json(); } catch (_) { /* 非 JSON */ }
    if (!res.ok) {
      throw new Error(body && body.error ? body.error : `请求失败（HTTP ${res.status}）`);
    }
    return body;
  }

  function codeToLetter(code) {
    if (/^Key[A-Z]$/.test(code || '')) return code.slice(3).toLowerCase();
    return null;
  }

  const NAMED_CODES = {
    ShiftLeft: '左Shift', ShiftRight: '右Shift',
    ControlLeft: '左Ctrl', ControlRight: '右Ctrl',
    AltLeft: '左Alt', AltRight: '右Alt',
    MetaLeft: 'Win', MetaRight: 'Win',
    Space: '空格', Enter: '回车', Tab: 'Tab', CapsLock: '大写锁定',
    Backspace: '退格', Delete: '删除', Escape: 'Esc',
    ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→',
    ContextMenu: '菜单', Insert: '插入', Home: 'Home', End: 'End',
    PageUp: 'PageUp', PageDown: 'PageDown',
  };

  function codeLabel(code) {
    const letter = codeToLetter(code);
    if (letter) return letter.toUpperCase();
    if (/^Digit[0-9]$/.test(code || '')) return code.slice(5);
    if (/^Numpad[0-9]$/.test(code || '')) return '小键盘' + code.slice(6);
    return NAMED_CODES[code] || code;
  }

  function eventCode(e) {
    if (e.code) return e.code;
    if (typeof e.key === 'string' && e.key.length === 1 && /[a-zA-Z]/.test(e.key)) {
      return 'Key' + e.key.toUpperCase();
    }
    return '';
  }

  function fmtTime(ts) {
    if (!ts) return '';
    return new Date(ts * 1000).toLocaleTimeString('zh-CN', { hour12: false });
  }

  function reasonText(reason) {
    switch (reason) {
      case 'missing-chord': return '指定键没有全部同时按住（漏键/未形成并击）';
      case 'extra-keys': return '整轮收到了指定键之外的多余键';
      case 'blur': return '窗口失焦或页面被隐藏，本轮作废';
      default: return reason;
    }
  }

  // 盲文六点图按真实排列：1 4 / 2 5 / 3 6
  function brailleHTML(dots, big = false) {
    const on = new Set(dots);
    const order = [0, 3, 1, 4, 2, 5];
    const cells = order.map((d) => `<i class="${on.has(d) ? 'on' : ''}"></i>`).join('');
    return `<span class="braille${big ? ' big' : ''}" aria-hidden="true">${cells}</span>`;
  }

  function targetFromGroupView(layout, gv) {
    return {
      groupIndex: gv.index,
      dots: gv.dots,
      label: gv.label,
      bits: layout.bits,
      layoutId: layout.id,
      swaps: layout.swaps,
      keys: gv.keys,
      keySet: gv.keySet,
    };
  }

  function initialTarget(analysis) {
    if (!analysis) return null;
    if (analysis.next) return analysis.next;
    if (analysis.recommendation) {
      return targetFromGroupView(analysis.recommendation, analysis.recommendation.groups[0]);
    }
    return null;
  }

  // -------------------------------------------------------------------------
  // 配置表单
  // -------------------------------------------------------------------------
  function renderConfigForm() {
    const cfg = state.data.config;
    const dotRows = $('#dotRows');
    dotRows.innerHTML = cfg.dots.map((d, i) => `
      <div class="dot-row" data-dot="${i}">
        <div class="dot-name">
          <span class="dot-big">点${i + 1}</span>
          ${brailleHTML([i])}
        </div>
        <label>原键
          <input class="key-input" data-slot="primary" maxlength="2"
                 autocomplete="off" spellcheck="false" inputmode="latin"
                 aria-label="点${i + 1}原键" value="${esc(d.primary)}">
        </label>
        <span class="arrow" aria-hidden="true">＋</span>
        <label>备用键
          <input class="key-input" data-slot="backup" maxlength="2"
                 autocomplete="off" spellcheck="false" inputmode="latin"
                 aria-label="点${i + 1}备用键" value="${esc(d.backup)}">
        </label>
      </div>`).join('');

    const groupRows = $('#groupRows');
    groupRows.innerHTML = '';
    cfg.groups.forEach((g) => appendGroupRow(g));
    updateGroupPreviews();
  }

  function appendGroupRow(checked = []) {
    const wrap = $('#groupRows');
    const row = document.createElement('div');
    row.className = 'group-row';
    row.innerHTML = `
      <span class="group-title">点组</span>
      <div class="dot-checks">
        ${Array.from({ length: DOT_COUNT }, (_, d) => `
          <label class="dot-check">
            <input type="checkbox" data-d="${d}" ${checked.includes(d) ? 'checked' : ''}>
            <span class="dot-num">${d + 1}</span>
          </label>`).join('')}
      </div>
      <span class="group-preview" aria-live="polite"></span>
      <button type="button" class="btn btn-small btn-ghost remove-group">删除</button>`;
    wrap.appendChild(row);
    return row;
  }

  function groupChecked(row) {
    return $$('input[type=checkbox][data-d]', row)
      .filter((c) => c.checked)
      .map((c) => Number(c.dataset.d))
      .sort((a, b) => a - b);
  }

  function updateGroupPreviews() {
    $$('#groupRows .group-row').forEach((row) => {
      const g = groupChecked(row);
      $('.group-preview', row).textContent = g.length ? g.map((d) => d + 1).join('') : '（空）';
    });
  }

  function collectFormConfig() {
    const dots = $$('#dotRows .dot-row').map((row) => ({
      primary: $('[data-slot="primary"]', row).value.trim().toLowerCase(),
      backup: $('[data-slot="backup"]', row).value.trim().toLowerCase(),
    }));
    const groups = $$('#groupRows .group-row')
      .map(groupChecked)
      .filter((g) => g.length > 0);
    return { dots, groups };
  }

  function clientValidate(cfg) {
    let firstError = '';
    const all = [];
    $$('#dotRows .key-input').forEach((inp) => inp.classList.remove('invalid'));
    cfg.dots.forEach((d, i) => {
      for (const slot of ['primary', 'backup']) {
        const v = d[slot];
        const inp = $(`#dotRows .dot-row[data-dot="${i}"] [data-slot="${slot}"]`);
        if (!LETTER_RE.test(v)) {
          inp.classList.add('invalid');
          if (!firstError) firstError = `第 ${i + 1} 点的${slot === 'primary' ? '原键' : '备用键'}必须是单个字母键（a-z）。`;
        }
        all.push({
          key: v,
          where: `第${i + 1}点${slot === 'primary' ? '原' : '备'}`,
          el: inp,
        });
      }
    });
    const seen = new Map();
    all.forEach((item) => {
      if (!LETTER_RE.test(item.key)) return;
      if (seen.has(item.key)) {
        const prev = seen.get(item.key);
        item.el.classList.add('invalid');
        prev.el.classList.add('invalid');
        if (!firstError) firstError = `字母 ${item.key.toUpperCase()} 被 ${prev.where} 与 ${item.where} 重复占用，12 个键必须互不相同。`;
      } else {
        seen.set(item.key, item);
      }
    });
    if (cfg.groups.length === 0) {
      if (!firstError) firstError = '请至少添加一个本课会用到的点组。';
    }
    const sigs = new Set();
    cfg.groups.forEach((g) => {
      const sig = g.join(',');
      if (sigs.has(sig) && !firstError) firstError = `点组 ${g.map((d) => d + 1).join('')} 重复。`;
      sigs.add(sig);
    });
    return firstError;
  }

  async function saveConfig(ev) {
    ev.preventDefault();
    const msg = $('#configMsg');
    msg.className = 'form-msg';
    msg.textContent = '';
    const cfg = collectFormConfig();
    const clientErr = clientValidate(cfg);
    if (clientErr) {
      msg.className = 'form-msg err';
      msg.textContent = clientErr;
      return;
    }
    const btn = $('#configForm button[type=submit]');
    btn.disabled = true;
    try {
      const snap = await api('/api/config', { method: 'PUT', body: JSON.stringify(cfg) });
      state.data = snap;
      state.lastResult = null;
      state.submitError = null;
      state.withdrawNotice = null;
      state.round = 'idle';
      state.capture = null;
      state.target = initialTarget(snap.analysis);
      renderAll();
      msg.className = 'form-msg ok';
      msg.textContent = '配置已保存，旧的试按证据已清空，可以开始试按。';
      toast('配置已保存');
    } catch (err) {
      msg.className = 'form-msg err';
      msg.textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  }

  // -------------------------------------------------------------------------
  // 本轮目标与实时采集
  // -------------------------------------------------------------------------
  function renderTarget() {
    const box = $('#targetPanel');
    const a = state.data && state.data.analysis;
    const t = state.target;

    if (!t) {
      if (a && a.status === 'no-solution') {
        box.innerHTML = `
          <div class="rec-box rec-no">
            <div class="rec-title"><span class="rb-ico bad">✕</span>全部摆法均已排除</div>
            <p class="muted" style="margin-bottom:0">没有可试的下一组键了。请回到第 1 步更换某些原键/备用键或调整点组，保存后重新取证。</p>
          </div>`;
      } else {
        box.innerHTML = '<p class="muted">尚未选择本轮目标，请先保存配置。</p>';
      }
      return;
    }

    const keyCaps = t.keys.map((k, i) => `
      <span class="cap-item">
        <span class="keycap">${esc(k.toUpperCase())}</span>
        <span class="cap-label">点${t.dots[i] + 1} · ${(t.bits >> t.dots[i]) & 1 ? '备用键' : '原键'}</span>
      </span>`).join('');

    const chips = state.data.config.dots.map((d, i) => {
      const backup = (t.bits >> i) & 1;
      const inGroup = t.dots.includes(i);
      const cls = ['layout-chip', backup ? 'swap' : '', inGroup ? 'target-dot' : ''].join(' ');
      return `<span class="${cls}">点${i + 1} <b>${esc((backup ? d.backup : d.primary).toUpperCase())}</b> ${backup ? '备' : '原'}</span>`;
    }).join('');

    box.innerHTML = `
      <div class="target-top">
        <div class="target-group">
          ${brailleHTML(t.dots, true)}
          <div class="tg-label">
            点组 ${esc(t.label)}（点 ${t.dots.map((d) => d + 1).join('、')}）
            <small>对应摆法 #${t.layoutId} · 共换 ${t.swaps} 个备用键</small>
          </div>
        </div>
        <div class="target-keys" aria-label="本轮应按的键">${keyCaps}</div>
      </div>
      <div class="target-layout" aria-label="该摆法六点键位安排">${chips}</div>`;
  }

  function renderLive() {
    const panel = $('#livePanel');
    const cap = state.capture;
    if (state.round !== 'running' || !cap) {
      panel.hidden = true;
      return;
    }
    panel.hidden = false;

    const held = Array.from(cap.down);
    $('#liveHeld').innerHTML = held.length
      ? held.map((c) => {
        const isExpected = cap.expected.has(c);
        return `<span class="keycap small-cap ${isExpected ? '' : 'keycap-extra'}">${esc(codeLabel(c))}</span>`;
      }).join('')
      : '<span class="muted">（还没有按下键）</span>';

    $('#liveChord').innerHTML = cap.chord
      ? '<span class="ok-text">✓ 指定键已曾全部同时按住</span>'
      : '<span class="wait-text">等待指定键全部同时按住（并击）…</span>';

    const extras = Array.from(cap.extra);
    $('#liveExtra').innerHTML = extras.length
      ? `<span class="bad-text">✕ 已收到多余键：${extras.map((c) => esc(codeLabel(c))).join('、')}（本轮将判失败）</span>`
      : '<span class="ok-text">✓ 目前没有多余键</span>';
  }

  function renderResult() {
    const box = $('#resultBanner');
    if (state.submitError) {
      box.className = 'result-banner error';
      box.innerHTML = `
        <div class="rb-title"><span class="rb-ico warn">!</span>结果提交失败：${esc(state.submitError)}</div>
        <div class="rb-detail">本轮采集数据仍保留，可重试提交。</div>
        <div class="rb-actions"><button type="button" class="btn btn-small btn-primary" data-action="retry">重试提交</button></div>`;
      return;
    }
    const t = state.lastResult;
    if (!t) {
      box.className = 'result-banner';
      box.innerHTML = '';
      return;
    }

    if (t.verdict === 'void') {
      box.className = 'result-banner void';
      box.innerHTML = `
        <div class="rb-title"><span class="rb-ico void">!</span>本轮已作废（不计入证据）</div>
        <div class="rb-detail">${esc(reasonText('blur'))}。请保持本窗口聚焦，重新点“开始试按”。</div>`;
      return;
    }

    if (t.verdict === 'pass') {
      box.className = 'result-banner pass';
      box.innerHTML = `
        <div class="rb-title"><span class="rb-ico ok">✓</span>本轮通过：${esc(t.keys.map((k) => k.toUpperCase()).join(' + '))} 曾全部同时按住，且整轮无多余键。</div>
        <div class="rb-actions">
          <button type="button" class="btn btn-small btn-primary" data-action="restart">再测一次相同键位</button>
        </div>`;
      return;
    }

    const reasons = (t.reasons || []).map(reasonText).join('；');
    const extra = (t.detail && t.detail.extraLetters || []).map((k) => k.toUpperCase()).join('、');
    const log = (t.detail && t.eventCount != null)
      ? `<details><summary>查看采集事件（${t.detail.eventCount} 个事件，最大同按 ${t.detail.maxSimultaneous} 键）</summary>
           <div class="event-log">${(state.lastPayload && state.lastPayload.events || [])
             .map((e) => `${String(e.t).padStart(5)}ms ${e.type === 'down' ? '按下' : '松开'} ${esc(codeLabel(e.code))}`)
             .join('<br>') || '（无事件）'}</div></details>`
      : '';
    box.className = 'result-banner fail';
    box.innerHTML = `
      <div class="rb-title"><span class="rb-ico bad">✕</span>本轮未通过</div>
      <div class="rb-detail">${esc(reasons)}${extra ? `（多余键：${esc(extra)}）` : ''}</div>
      ${log}
      <div class="rb-actions">
        <button type="button" class="btn btn-small btn-primary" data-action="restart">再测一次相同键位</button>
      </div>`;
  }

  function updateButtons() {
    const running = state.round === 'running';
    $('#startBtn').disabled = running || !state.target || state.submitting;
    $('#endBtn').disabled = !running || state.submitting;
    $('#startBtn').textContent = running ? '试按进行中…' : '开始试按';
    $('#configForm').inert = running;
    $('#clearEvidenceBtn').disabled = running;
  }

  function startRound() {
    if (!state.target || state.round === 'running' || state.submitting) return;
    state.lastResult = null;
    state.submitError = null;
    state.lastPayload = null;
    state.capture = {
      t0: performance.now(),
      events: [],
      down: new Set(),
      expected: new Set(state.target.codes || state.target.keys.map((k) => 'Key' + k.toUpperCase())),
      extra: new Set(),
      chord: false,
      blurred: false,
    };
    state.round = 'running';
    renderResult();
    renderLive();
    updateButtons();
    // 避免按钮保留焦点后，空格/回车等被当成按键或触发按钮
    const ae = document.activeElement;
    if (ae && typeof ae.blur === 'function') ae.blur();
  }

  function buildPayload(blurred) {
    const t = state.target;
    const cap = state.capture || { events: [] };
    return {
      groupIndex: t.groupIndex,
      bits: t.bits,
      blurred: !!blurred,
      events: cap.events || [],
    };
  }

  async function submitReport(payload) {
    state.submitting = true;
    updateButtons();
    try {
      const snap = await api('/api/trials', { method: 'POST', body: JSON.stringify(payload) });
      state.lastResult = snap.trial;
      applySnapshot(snap, true);
    } catch (err) {
      state.submitError = err.message;
      state.lastPayload = payload;
      renderResult();
    } finally {
      state.submitting = false;
      updateButtons();
    }
  }

  function endRound() {
    if (state.round !== 'running') return;
    state.round = 'idle';
    const payload = buildPayload(false);
    state.lastPayload = payload;
    renderLive();
    updateButtons();
    submitReport(payload);
  }

  function voidRound(reason) {
    if (state.round !== 'running') return;
    const cap = state.capture;
    if (cap) cap.blurred = true;
    state.round = 'idle';
    const payload = buildPayload(true);
    state.lastPayload = payload;
    renderLive();
    updateButtons();
    toast('检测到失焦/页面隐藏，本轮作废');
    submitReport(payload);
  }

  // -------------------------------------------------------------------------
  // 全局键盘采集（只在 running 时记录）
  // -------------------------------------------------------------------------
  function onKeyDown(e) {
    if (state.round !== 'running' || !state.capture) return;
    const code = eventCode(e);
    if (!code) return;
    e.preventDefault();
    if (e.repeat) return; // 自动重复不重复入栈
    const cap = state.capture;
    cap.events.push({ t: Math.round(performance.now() - cap.t0), type: 'down', code });
    cap.down.add(code);
    if (!cap.expected.has(code)) cap.extra.add(code);
    if (cap.expected.size > 0 && [...cap.expected].every((c) => cap.down.has(c))) {
      cap.chord = true;
    }
    renderLive();
  }

  function onKeyUp(e) {
    if (state.round !== 'running' || !state.capture) return;
    const code = eventCode(e);
    if (!code) return;
    state.capture.events.push({
      t: Math.round(performance.now() - state.capture.t0),
      type: 'up', code,
    });
    state.capture.down.delete(code);
    renderLive();
  }

  function onWindowBlur() { voidRound('blur'); }
  function onVisibilityChange() {
    if (document.visibilityState === 'hidden') voidRound('visibility');
  }

  // -------------------------------------------------------------------------
  // 推荐区
  // -------------------------------------------------------------------------
  function renderRecommendation() {
    const panel = $('#recommendPanel');
    const a = state.data && state.data.analysis;
    if (!a) { panel.innerHTML = '<p class="muted">加载中…</p>'; return; }

    const withdraw = state.withdrawNotice != null ? `
      <div class="withdraw-banner" role="alert">
        <span class="rb-ico bad">!</span>
        <span>原推荐摆法 #${state.withdrawNotice} 的键组在最近一次复测中失败，推荐已撤回，请按下方新提示继续取证。</span>
        <button type="button" class="btn btn-small" data-action="dismiss-withdraw">知道了</button>
      </div>` : '';

    const stats = `
      <div class="stats-row">
        <span class="stat-pill pass">全通过摆法 <b>${a.counts.passing}</b></span>
        <span class="stat-pill fail">已排除摆法 <b>${a.counts.excluded}</b></span>
        <span class="stat-pill unknown">证据不足 <b>${a.counts.unknown}</b></span>
        <span class="stat-pill">有效键集证据 <b>${a.counts.evidenceKeySets}</b></span>
      </div>`;

    if (a.status === 'recommended' && a.recommendation) {
      const rec = a.recommendation;
      const lower = a.layouts.filter((l) => l.swaps < rec.swaps);
      const mapping = rec.usingBackup.map((isBak, i) => `
        <div class="rec-map-item">
          <span class="keycap small-cap">${esc(rec.keys[i].toUpperCase())}</span>
          <span>点${i + 1}</span>
          <span class="slot-tag ${isBak ? 'backup' : 'primary'}">${isBak ? '备用键' : '原键'}</span>
        </div>`).join('');

      const groupRows = rec.groups.map((gv) => `
        <div class="rec-group-row">
          <span class="tg-label" style="min-width:5.5rem">点组 ${esc(gv.label)}</span>
          <span class="rg-keys">${gv.keys.map((k) => `<span class="keycap small-cap">${esc(k.toUpperCase())}</span>`).join('')}</span>
          <span class="badge pass">通过</span>
          <button type="button" class="btn btn-small" data-action="rec-retest" data-gi="${gv.index}">复测此组</button>
        </div>`).join('');

      const alt = a.recommendable.length > 1
        ? `<p class="hint" style="margin-top:.6rem">另有 ${a.recommendable.length - 1} 种<b>相同换键数</b>的摆法也满足全部条件（可在下方矩阵中查看/试按）。</p>`
        : '';

      panel.innerHTML = withdraw + `
        <div class="rec-box rec-ok">
          <div class="rec-title">
            <span class="rb-ico ok">✓</span><span>推荐摆法 #${rec.id}</span>
            <span class="rec-badge ok">换键 ${rec.swaps} / 6</span>
          </div>
          <p>六个点的采用键位如下（金色“备用键”表示该点从原键换成了备用键）：</p>
          <div class="rec-mapping">${mapping}</div>
          <ul class="rec-rationale">
            <li>本课 <b>${a.groups.length}</b> 个点组在该摆法下都有<b>最近一次有效试按通过</b>的记录。</li>
            <li>换键数比它更少的 <b>${lower.length}</b> 种摆法（最多只换 ${rec.swaps - 1} 个备用键）<b>每一种都至少有一组试按失败</b>，均已排除。</li>
            <li>因此这是当前证据下<b>换键最少且所需键组全部可用</b>的摆法；老师随时可复测，结果会立即更新。</li>
          </ul>
          <div class="rec-groups">${groupRows}</div>
          ${alt}
        </div>`;
      return;
    }

    if (a.status === 'no-solution') {
      panel.innerHTML = withdraw + stats + `
        <div class="rec-box rec-no">
          <div class="rec-title"><span class="rec-badge no">无解</span>全部 64 种摆法均已被失败记录排除</div>
          <p>每个摆法都至少有一个本课点组的最近一次有效试按未通过。请更换某些点的原键/备用键（保证 12 键仍互不相同），或删减本课点组，然后“保存配置并开始”重新取证。</p>
        </div>`;
      return;
    }

    const nx = a.next;
    panel.innerHTML = withdraw + stats + `
      <div class="rec-box rec-warn">
        <div class="rec-title"><span class="rec-badge warn">证据不足</span>暂不能给出推荐</div>
        <p>推荐要求：某摆法所需点组全部通过，且所有换键更少的摆法各有至少一组失败。目前证据还不够，系统已按“换键从少到多”选出下一组要试的键：</p>
        ${nx ? `
          <div class="target-top" style="margin:.6rem 0">
            <div class="target-group">
              ${brailleHTML(nx.dots, true)}
              <div class="tg-label">下一组：点组 ${esc(nx.label)}
                <small>摆法 #${nx.layoutId}（换 ${nx.swaps}）</small>
              </div>
            </div>
            <div class="target-keys">${nx.keys.map((k) => `<span class="cap-item"><span class="keycap">${esc(k.toUpperCase())}</span><span class="cap-label">${k.toUpperCase()}</span></span>`).join('')}</div>
          </div>
          <button type="button" class="btn btn-primary" data-action="use-next">把这组设为本轮目标</button>
          <span class="hint" style="display:inline-block;margin-left:.8rem">（页面上方试按区通常已自动切到该目标）</span>
        ` : '<p class="muted">没有待试目标。</p>'}
      </div>`;
  }

  // -------------------------------------------------------------------------
  // 64 摆法矩阵
  // -------------------------------------------------------------------------
  function renderMatrix() {
    const wrap = $('#matrixWrap');
    const a = state.data && state.data.analysis;
    if (!a) { wrap.innerHTML = ''; return; }

    const layouts = a.layouts.slice().sort((x, y) => x.swaps - y.swaps || x.bits - y.bits);
    const groupHeads = a.groups.map((g) => `<th title="点组 ${g.label}（点 ${g.dots.map((d) => d + 1).join('、')}）">${esc(g.label)}</th>`).join('');

    const rows = layouts.map((l) => {
      const keyCells = l.keys.map((k, i) =>
        `<span class="mk ${l.usingBackup[i] ? 'backup' : ''}" title="点${i + 1}${l.usingBackup[i] ? '备用' : '原'}键">${esc(k.toUpperCase())}</span>`).join('');
      const cells = l.groups.map((gv) => {
        const cls = gv.evidence === 'pass' ? 'ev-pass' : gv.evidence === 'fail' ? 'ev-fail' : 'ev-none';
        const icon = gv.evidence === 'pass' ? '✓' : gv.evidence === 'fail' ? '✗' : '·';
        const title = `摆法#${l.id} 点组${gv.label}：${gv.keys.join('').toUpperCase()}｜` +
          (gv.evidence === 'pass' ? '最近有效试按通过' : gv.evidence === 'fail' ? '最近有效试按失败' : '尚无有效试按');
        return `<td><button type="button" class="cell-btn ${cls}" data-action="matrix-target"
          data-bits="${l.bits}" data-gi="${gv.index}" title="${esc(title)}" aria-label="${esc(title)}">${icon}</button></td>`;
      }).join('');
      const rowCls = ['row-' + l.state, l.id === (a.recommendation && a.recommendation.id) ? 'row-recommended' : ''].join(' ');
      return `<tr class="${rowCls}">
        <th><span class="lay-id">#${l.id}</span> <span class="muted small">换${l.swaps}</span></th>
        <td><span class="lay-keys">${keyCells}</span></td>
        ${cells}
      </tr>`;
    }).join('');

    wrap.innerHTML = `
      <table class="matrix">
        <thead><tr>
          <th class="corner">摆法</th>
          <th>六点键位（点1→6，金=备用）</th>
          ${groupHeads}
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>`;
  }

  // -------------------------------------------------------------------------
  // 历史
  // -------------------------------------------------------------------------
  function renderHistory() {
    const box = $('#historyPanel');
    const trials = state.data ? state.data.recentTrials : [];
    if (!trials.length) {
      box.innerHTML = '<div class="empty">还没有试按记录。保存配置后，在上方开始第一轮试按。</div>';
      return;
    }
    box.innerHTML = '<div class="history-list">' + trials.map((t) => {
      const badge = `<span class="badge ${t.verdict}">${t.verdict === 'pass' ? '通过' : t.verdict === 'fail' ? '失败' : '作废'}</span>`;
      const reason = t.verdict === 'void'
        ? `<span class="history-reason">${esc(reasonText('blur'))}</span>`
        : (t.reasons || []).map((r) => `<span class="history-reason">${esc(reasonText(r))}</span>`).join(' ');
      return `
        <div class="history-item ${t.verdict === 'void' ? 'void' : ''}">
          <span class="history-time">${fmtTime(t.ts)}</span>
          ${badge}
          <span>点组 <b>${esc(t.groupLabel)}</b> · 摆法 #${t.bits}（换${t.swaps}）</span>
          <span class="history-keys">${t.keys.map((k) => `<span class="keycap small-cap">${esc(k.toUpperCase())}</span>`).join('')}</span>
          ${reason}
        </div>`;
    }).join('') + '</div>';
  }

  function renderAll() {
    renderConfigForm();
    renderTarget();
    renderResult();
    renderRecommendation();
    renderMatrix();
    renderHistory();
    updateButtons();
  }

  // -------------------------------------------------------------------------
  // 快照应用
  // -------------------------------------------------------------------------
  function applySnapshot(snap, fromTrial = false) {
    const prevRecId = state.data && state.data.analysis && state.data.analysis.recommendation
      ? state.data.analysis.recommendation.id : null;
    state.data = snap;

    if (fromTrial) {
      const newRecId = snap.analysis.recommendation ? snap.analysis.recommendation.id : null;
      if (prevRecId != null && newRecId == null) {
        state.withdrawNotice = prevRecId;
      } else if (newRecId != null) {
        state.withdrawNotice = null;
      }
      if (snap.analysis.next) {
        state.target = snap.analysis.next;
      } else if (snap.analysis.status === 'no-solution') {
        state.target = null;
      }
      // recommended 且 next=null：保留刚测的目标（便于复测/看结果）
    }
    renderAll();
  }

  async function refresh() {
    try {
      const snap = await api('/api/state');
      state.data = snap;
      if (!state.target) state.target = initialTarget(snap.analysis);
      renderAll();
      setConn(true);
    } catch (err) {
      setConn(false);
      $('#recommendPanel').innerHTML =
        `<div class="rec-box rec-no"><div class="rec-title">无法连接网页服务</div><p>${esc(err.message)}。请确认 Docker Compose 已启动或 server.py 正在运行。</p></div>`;
    }
  }

  function setConn(ok) {
    const dot = $('#connDot');
    dot.className = 'conn-dot ' + (ok ? 'ok' : 'bad');
    dot.title = ok ? '服务连接正常' : '无法连接服务';
  }

  async function pingHealth() {
    try {
      await api('/api/health');
      setConn(true);
    } catch (_) { setConn(false); }
  }

  // -------------------------------------------------------------------------
  // 事件绑定
  // -------------------------------------------------------------------------
  function bindEvents() {
    $('#configForm').addEventListener('submit', saveConfig);
    $('#addGroupBtn').addEventListener('click', () => {
      appendGroupRow([]);
      updateGroupPreviews();
    });
    $('#groupRows').addEventListener('click', (e) => {
      const btn = e.target.closest('.remove-group');
      if (btn) {
        btn.closest('.group-row').remove();
        updateGroupPreviews();
      }
    });
    $('#groupRows').addEventListener('change', (e) => {
      if (e.target.matches('input[type=checkbox][data-d]')) updateGroupPreviews();
    });

    $('#startBtn').addEventListener('click', startRound);
    $('#endBtn').addEventListener('click', endRound);

    $('#clearEvidenceBtn').addEventListener('click', async () => {
      if (state.round === 'running') return;
      if (!window.confirm('确定清空全部试按记录吗？键位配置保留，推荐证据将重置。')) return;
      try {
        const snap = await api('/api/clear-evidence', { method: 'POST' });
        state.lastResult = null;
        state.submitError = null;
        state.withdrawNotice = null;
        state.target = initialTarget(snap.analysis);
        state.data = snap;
        renderAll();
        toast('试按记录已清空');
      } catch (err) {
        toast('清空失败：' + err.message);
      }
    });

    // 矩阵单元格：设定任意 摆法×点组 为本轮目标
    $('#matrixWrap').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-action="matrix-target"]');
      if (!btn || !state.data) return;
      const bits = Number(btn.dataset.bits);
      const gi = Number(btn.dataset.gi);
      const layout = state.data.analysis.layouts.find((l) => l.bits === bits);
      const gv = layout.groups[gi];
      state.target = targetFromGroupView(layout, gv);
      state.lastResult = null;
      state.submitError = null;
      renderTarget();
      renderResult();
      updateButtons();
      $('#roundCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
      toast(`本轮目标：点组 ${gv.label}，按 ${gv.keys.map((k) => k.toUpperCase()).join(' + ')}`);
    });

    // 推荐卡片内的复测按钮
    $('#recommendPanel').addEventListener('click', (e) => {
      const retest = e.target.closest('button[data-action="rec-retest"]');
      if (retest && state.data && state.data.analysis.recommendation) {
        const rec = state.data.analysis.recommendation;
        const gi = Number(retest.dataset.gi);
        state.target = targetFromGroupView(rec, rec.groups[gi]);
        state.lastResult = null;
        state.submitError = null;
        renderTarget();
        renderResult();
        updateButtons();
        $('#roundCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
        toast(`复测：点组 ${rec.groups[gi].label}，按 ${rec.groups[gi].keys.map((k) => k.toUpperCase()).join(' + ')}`);
        return;
      }
      const useNext = e.target.closest('button[data-action="use-next"]');
      if (useNext && state.data.analysis.next) {
        state.target = state.data.analysis.next;
        state.lastResult = null;
        state.submitError = null;
        renderTarget();
        renderResult();
        updateButtons();
        $('#roundCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
        return;
      }
      const dismiss = e.target.closest('button[data-action="dismiss-withdraw"]');
      if (dismiss) {
        state.withdrawNotice = null;
        renderRecommendation();
      }
    });

    // 结果横幅内动作（事件委托，横幅内容会重绘）
    $('#resultBanner').addEventListener('click', (e) => {
      const restart = e.target.closest('button[data-action="restart"]');
      if (restart) { startRound(); return; }
      const retry = e.target.closest('button[data-action="retry"]');
      if (retry && state.lastPayload) {
        state.submitError = null;
        renderResult();
        submitReport(state.lastPayload);
      }
    });

    // 物理键盘采集（捕获阶段，确保焦点在输入框也能收到）
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('blur', onWindowBlur);
    document.addEventListener('visibilitychange', onVisibilityChange);

    // 防止老师在试按中用浏览器快捷键离开？不拦截，仅靠失焦作废规则处理。
    setInterval(pingHealth, 20000);
  }

  document.addEventListener('DOMContentLoaded', () => {
    bindEvents();
    refresh();
  });
})();
