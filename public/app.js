'use strict';
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const state = {
  categories: [], qIndex: new Map(), selection: new Set(),
  session: null, history: [], config: null
};

function api(path, opts) {
  return fetch(path, opts).then(async r => {
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || ('请求失败 ' + r.status));
    return data;
  });
}
function post(path, body) {
  return api(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}
function scoreClass(s) { return s >= 70 ? 'score-good' : s >= 50 ? 'score-mid' : 'score-bad'; }
function scoreColor(s) { return s >= 70 ? 'var(--green)' : s >= 50 ? 'var(--amber)' : 'var(--red)'; }

function renderMarkdown(md) {
  const html = marked.parse(md || '');
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  tpl.content.querySelectorAll('script,iframe,object,embed,link,meta,style').forEach(n => n.remove());
  tpl.content.querySelectorAll('*').forEach(n => {
    for (const a of [...n.attributes]) {
      if (/^on/i.test(a.name) || (a.name === 'href' && /^\s*javascript:/i.test(a.value))) n.removeAttribute(a.name);
    }
  });
  tpl.content.querySelectorAll('img').forEach(img => {
    const src = img.getAttribute('src') || '';
    if (!/^(https?:|data:|\/)/i.test(src)) {
      img.setAttribute('src', '/images/' + src.split('/').pop());
    }
    img.setAttribute('loading', 'lazy');
  });
  return tpl.innerHTML;
}

/* ---------- 视图切换 ---------- */
function showView(name) {
  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  $('#view-' + name).classList.add('active');
  document.querySelectorAll('.nav-btn[data-view]').forEach(b => b.classList.toggle('active', b.dataset.view === name));
  window.scrollTo(0, 0);
}
document.querySelectorAll('.nav-btn[data-view]').forEach(b => {
  b.onclick = () => {
    if (state.session && !confirm('面试进行中，确定退出？')) return;
    if (b.dataset.view !== 'interview') state.session = null;
    showView(b.dataset.view);
    if (b.dataset.view === 'history') loadHistory();
    if (b.dataset.view === 'home') refreshHomeStats();
    if (b.dataset.view === 'organize') loadOrganizeList();
  };
});

/* ---------- 题库 ---------- */
async function loadLibrary() {
  $('#library').innerHTML = '<div class="empty">加载中……</div>';
  try {
    const data = await api('/api/library');
    state.categories = data.categories;
    state.qIndex.clear();
    let total = 0;
    for (const cat of data.categories) for (const q of cat.questions) {
      state.qIndex.set(q.id, q); total++;
    }
    state.selection = new Set([...state.selection].filter(id => state.qIndex.has(id)));
    // 恢复上次的勾选状态
    try {
      const pref = await api('/api/prefs');
      const restored = new Set();
      for (const name of (pref.selection && pref.selection.cats) || []) {
        const cat = state.categories.find(c => c.name === name);
        if (cat) cat.questions.forEach(q => restored.add(q.id));
      }
      for (const id of (pref.selection && pref.selection.ids) || []) if (state.qIndex.has(id)) restored.add(id);
      state.selection = restored;
    } catch {}
    $('#lib-stats').textContent = `共 ${total} 题`;
    renderLibrary();
  } catch (e) {
    $('#library').innerHTML = `<div class="error-box">${esc(e.message)}</div>`;
  }
}

function renderLibrary() {
  const root = $('#library');
  root.innerHTML = '';
  for (const cat of state.categories) {
      const wrap = document.createElement('div');
      const row = document.createElement('div');
      row.className = 'cat-row';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      const ids = cat.questions.map(q => q.id);
      const selCount = ids.filter(id => state.selection.has(id)).length;
      cb.checked = selCount === ids.length && ids.length > 0;
      cb.indeterminate = selCount > 0 && selCount < ids.length;
      cb.onclick = e => {
        e.stopPropagation();
        if (cb.checked) ids.forEach(id => state.selection.add(id));
        else ids.forEach(id => state.selection.delete(id));
        renderLibrary();
      };
      const toggle = document.createElement('button');
      toggle.className = 'cat-toggle';
      toggle.textContent = '▸';
      const name = document.createElement('span');
      name.className = 'cat-name';
      name.textContent = cat.name;
      const count = document.createElement('span');
      count.className = 'cat-count';
      count.textContent = `${selCount}/${ids.length}`;
      const list = document.createElement('div');
      list.className = 'q-list hidden';
      for (const q of cat.questions) {
        const item = document.createElement('div');
        item.className = 'q-item';
        const qcb = document.createElement('input');
        qcb.type = 'checkbox';
        qcb.checked = state.selection.has(q.id);
        const label = document.createElement('label');
        label.textContent = q.context ? `${q.context} > ${q.title}` : q.title;
        const toggleQ = () => {
          if (state.selection.has(q.id)) state.selection.delete(q.id); else state.selection.add(q.id);
          renderLibrary();
        };
        qcb.onclick = e => { e.stopPropagation(); toggleQ(); };
        label.onclick = e => { e.preventDefault(); toggleQ(); };
        item.append(qcb, label);
        list.appendChild(item);
      }
      toggle.onclick = e => {
        e.stopPropagation();
        list.classList.toggle('hidden');
        toggle.textContent = list.classList.contains('hidden') ? '▸' : '▾';
      };
      row.onclick = () => toggle.click();
      row.append(cb, toggle, name, count);
      wrap.append(row, list);
      root.appendChild(wrap);
  }
  updateSelectedCount();
  scheduleSavePrefs();
}

let savePrefsTimer = null;
function savePrefsNow() {
  const cats = [], ids = [];
  for (const cat of state.categories) {
    const sel = cat.questions.filter(q => state.selection.has(q.id));
    if (sel.length === cat.questions.length && cat.questions.length) cats.push(cat.name);
    sel.forEach(q => ids.push(q.id));
  }
  post('/api/prefs', { selection: { cats, ids } }).catch(() => {});
}
function scheduleSavePrefs() {
  clearTimeout(savePrefsTimer);
  savePrefsTimer = setTimeout(savePrefsNow, 400);
}

function updateSelectedCount() { $('#selected-count').textContent = state.selection.size; }

$('#select-all').onclick = () => { state.selection = new Set(state.qIndex.keys()); renderLibrary(); };
$('#select-none').onclick = () => { state.selection.clear(); renderLibrary(); };
$('#reload-lib').onclick = loadLibrary;

/* ---------- 面试流程 ---------- */
function startSession(questions) {
  if (!questions.length) { alert('没有可出的题目'); return; }
  state.session = { items: questions, idx: 0, results: [] };
  showView('interview');
  renderQuestion();
}

$('#start-btn').onclick = () => {
  let ids = [...state.selection];
  if (!ids.length) { alert('请先在左侧勾选题目或分类'); return; }
  const count = Math.max(1, Math.min(100, parseInt($('#q-count').value) || 10));
  if ($('#q-order').value === 'random') ids.sort(() => Math.random() - 0.5);
  startSession(ids.slice(0, count).map(id => state.qIndex.get(id)));
};

$('#retry-btn').onclick = async () => {
  try {
    const { records } = await api('/api/history');
    const latest = new Map();
    for (const r of records) latest.set(r.questionId, r); // records 已按时间倒序
    const wrong = [...latest.values()].filter(r => r.score < 60 && state.qIndex.has(r.questionId));
    if (!wrong.length) { alert('没有错题，太棒了！'); return; }
    wrong.sort(() => Math.random() - 0.5);
    startSession(wrong.map(r => state.qIndex.get(r.questionId)));
  } catch (e) { alert(e.message); }
};

function renderQuestion() {
  const s = state.session;
  const q = s.items[s.idx];
  $('#iv-progress-text').textContent = `第 ${s.idx + 1} / ${s.items.length} 题`;
  $('#iv-progress-fill').style.width = ((s.idx) / s.items.length * 100) + '%';
  $('#iv-category').innerHTML = `<span class="chip">${esc(q.category)}</span>`;
  $('#iv-context').textContent = q.context || '';
  $('#iv-title').textContent = q.title;
  $('#iv-answer').value = '';
  $('#iv-answer-area').classList.remove('hidden');
  $('#iv-result').classList.add('hidden');
  $('#iv-result').innerHTML = '';
  $('#iv-next-wrap').classList.add('hidden');
  $('#iv-error').classList.add('hidden');
  $('#iv-loading').classList.add('hidden');
  $('#submit-btn').disabled = false;
  $('#skip-btn').disabled = false;
  $('#iv-answer').focus();
}

async function submitAnswer(skip) {
  const s = state.session;
  const q = s.items[s.idx];
  const answer = $('#iv-answer').value.trim();
  if (!skip && !answer) { alert('回答为空；如果不会可以点「看参考答案」'); return; }
  $('#submit-btn').disabled = true;
  $('#skip-btn').disabled = true;
  $('#iv-error').classList.add('hidden');
  $('#iv-loading').classList.remove('hidden');
  try {
    const data = await post('/api/grade', { questionId: q.id, answer, skip });
    $('#iv-loading').classList.add('hidden');
    $('#iv-answer-area').classList.add('hidden');
    const prev = s.results[s.idx];
    const attempt = (prev ? prev.attempts : 0) + 1;
    s.results[s.idx] = { q, answer, data, attempts: attempt, prevScore: prev ? prev.data.score : null };
    renderResult($('#iv-result'), data, answer, { attempt, prevScore: prev ? prev.data.score : null });
    $('#iv-result').classList.remove('hidden');
    $('#iv-next-wrap').classList.remove('hidden');
    $('#next-btn').textContent = s.idx + 1 >= s.items.length ? '查看总结 ✓' : '下一题 →';
    $('#iv-progress-fill').style.width = ((s.idx + 1) / s.items.length * 100) + '%';
  } catch (e) {
    $('#iv-loading').classList.add('hidden');
    $('#submit-btn').disabled = false;
    $('#skip-btn').disabled = false;
    const box = $('#iv-error');
    box.textContent = '评分失败：' + e.message;
    box.classList.remove('hidden');
  }
}

$('#submit-btn').onclick = () => submitAnswer(false);
$('#skip-btn').onclick = () => submitAnswer(true);
$('#retry-answer-btn').onclick = () => {
  const s = state.session;
  if (!s) return;
  const prev = s.results[s.idx];
  $('#iv-result').classList.add('hidden');
  $('#iv-next-wrap').classList.add('hidden');
  $('#iv-answer-area').classList.remove('hidden');
  $('#submit-btn').disabled = false;
  $('#skip-btn').disabled = false;
  const ta = $('#iv-answer');
  ta.value = prev ? prev.answer : '';
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);
};
$('#iv-answer').addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') submitAnswer(false);
});
$('#next-btn').onclick = () => {
  const s = state.session;
  if (s.idx + 1 >= s.items.length) { renderSummary(); showView('summary'); state.session = null; }
  else { s.idx++; renderQuestion(); }
};
$('#quit-btn').onclick = () => {
  if (!confirm('确定退出本场面试？已评分的题目仍会保留在面试记录中。')) return;
  state.session = null;
  showView('home');
  refreshHomeStats();
};

/* ---------- 评分结果渲染 ---------- */
function renderResult(container, data, userAnswer, opts) {
  const attemptInfo = opts && opts.attempt > 1
    ? `<div class="muted">第 ${opts.attempt} 次回答` + (opts.prevScore != null ? ` · 上次 ${opts.prevScore} 分 → 本次 ${data.score - opts.prevScore >= 0 ? '+' : ''}${data.score - opts.prevScore}` : '') + '</div>'
    : '';
  let html = '';
  if (data.skipped) {
    html += `<div class="result-head"><div class="score-badge score-bad">0</div><div class="verdict">本题未作答，记 0 分。建议看完参考答案后，点「重新回答」再试一次。</div></div>`;
  } else {
    html += `<div class="result-head"><div class="score-badge ${scoreClass(data.score)}">${data.score}</div><div class="verdict">${esc(data.verdict || '')}${attemptInfo}</div></div>`;
    if (data.correct?.length) {
      html += `<div class="result-section"><h3>✅ 答对的要点</h3><ul>` +
        data.correct.map(p => `<li class="li-good">${esc(p)}</li>`).join('') + '</ul></div>';
    }
    if (data.wrong?.length) {
      html += `<div class="result-section"><h3>❌ 答错的地方</h3><ul>` +
        data.wrong.map(w => `<li class="li-bad"><b>${esc(w.point)}</b><br>👉 ${esc(w.correction)}</li>`).join('') + '</ul></div>';
    }
    if (data.missing?.length) {
      html += `<div class="result-section"><h3>⚠️ 遗漏的要点</h3><ul>` +
        data.missing.map(p => `<li class="li-miss">${esc(p)}</li>`).join('') + '</ul></div>';
    }
    if (data.suggestion) html += `<div class="suggestion">💡 ${esc(data.suggestion)}</div>`;
  }
  if (userAnswer) html += `<details class="ref-wrap"><summary>我的回答</summary><div class="hist-answer" style="margin:0 14px 12px">${esc(userAnswer)}</div></details>`;
  if (data.reference) html += `<details class="ref-wrap" ${data.skipped ? 'open' : ''}><summary>📖 参考答案（来自笔记）</summary><div class="ref-body">${renderMarkdown(data.reference)}</div></details>`;
  container.innerHTML = html;
}

/* ---------- 总结 ---------- */
function renderSummary() {
  const results = state.session.items.map((_, i) => state.session.results[i]).filter(Boolean);
  const avg = Math.round(results.reduce((a, r) => a + r.data.score, 0) / results.length);
  const el = $('#sum-avg');
  el.textContent = avg + ' 分';
  el.style.color = scoreColor(avg);
  const wrongN = results.filter(r => r.data.score < 60).length;
  $('#sum-comment').textContent = `共 ${results.length} 题，${wrongN} 题低于 60 分。` +
    (avg >= 80 ? '表现优秀，保持！' : avg >= 60 ? '基本掌握，注意查漏补缺。' : '薄弱点较多，建议错题重练。');
  const list = $('#sum-list');
  list.innerHTML = '';
  results.forEach((r, i) => {
    const row = document.createElement('div');
    row.className = 'sum-row';
    const head = document.createElement('div');
    head.className = 'sum-row-head';
    head.innerHTML = `<span class="muted">${i + 1}.</span><span class="t">${esc(r.q.title)}${r.attempts > 1 ? ` <span class="muted">（${r.attempts} 次作答）</span>` : ''}</span><span class="s" style="color:${scoreColor(r.data.score)}">${r.data.score}</span>`;
    const detail = document.createElement('div');
    detail.className = 'sum-detail hidden';
    head.onclick = () => {
      if (!detail.innerHTML) renderResult(detail, r.data, r.answer);
      detail.classList.toggle('hidden');
    };
    row.append(head, detail);
    list.appendChild(row);
  });
}
$('#sum-home').onclick = () => { showView('home'); refreshHomeStats(); };

/* ---------- 历史记录 ---------- */
async function loadHistory() {
  const list = $('#history-list');
  list.innerHTML = '<div class="empty">加载中……</div>';
  try {
    const { records } = await api('/api/history');
    state.history = records;
    renderHistory();
  } catch (e) { list.innerHTML = `<div class="error-box">${esc(e.message)}</div>`; }
}
function renderHistory() {
  const list = $('#history-list');
  const wrongOnly = $('#hist-wrong-only').checked;
  const records = state.history.filter(r => !wrongOnly || r.score < 60);
  if (!records.length) { list.innerHTML = '<div class="empty">暂无记录</div>'; return; }
  list.innerHTML = '';
  for (const r of records) {
    const row = document.createElement('div');
    row.className = 'hist-row';
    const head = document.createElement('div');
    head.className = 'hist-head';
    const time = new Date(r.time).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
    head.innerHTML = `<span class="chip">${esc(r.category)}</span><span class="t">${esc(r.title)}</span><span class="time">${time}</span><span class="s" style="font-weight:700;color:${scoreColor(r.score)}">${r.skipped ? '未答' : r.score}</span>`;
    const detail = document.createElement('div');
    detail.className = 'hist-detail hidden';
    head.onclick = async () => {
      if (!detail.innerHTML) {
        if (r.result) renderResult(detail, { ...r.result, reference: '' }, r.answer);
        else detail.innerHTML = `<div class="hist-answer">${esc(r.answer || '（未作答）')}</div>`;
        // 参考答案需要重新从题库取
        const q = state.qIndex.get(r.questionId);
        if (q) {
          const ref = document.createElement('details');
          ref.className = 'ref-wrap';
          ref.innerHTML = `<summary>📖 参考答案（来自笔记）</summary><div class="ref-body">${renderMarkdown(q.answer)}</div>`;
          detail.appendChild(ref);
        }
      }
      detail.classList.toggle('hidden');
    };
    row.append(head, detail);
    list.appendChild(row);
  }
}
$('#hist-wrong-only').onchange = renderHistory;

async function refreshHomeStats() {
  try {
    const { records } = await api('/api/history');
    const latest = new Map();
    for (const r of records) latest.set(r.questionId, r);
    const wrong = [...latest.values()].filter(r => r.score < 60 && state.qIndex.has(r.questionId)).length;
    $('#wrong-count').textContent = wrong;
    if (records.length) {
      const avg = Math.round(records.reduce((a, r) => a + r.score, 0) / records.length);
      $('#home-stats').innerHTML = `已练 <b>${records.length}</b> 题次 · 历史平均 <b style="color:${scoreColor(avg)}">${avg}</b> 分`;
    } else {
      $('#home-stats').textContent = '还没有面试记录，开始第一场吧';
    }
  } catch {}
}

/* ---------- AI 整理 ---------- */
let orgRunning = false, orgStop = false;
async function loadOrganizeList() {
  try {
    const d = await api('/api/organize/list');
    state.orgLists = d;
    $('#inbox-count').textContent = d.inbox.length;
    $('#lib-org-count').textContent = d.library.length;
  } catch (e) { orgLog('加载文件列表失败：' + e.message, 'fail'); }
}
function orgLog(msg, cls) {
  const log = $('#org-log');
  const line = document.createElement('div');
  line.className = cls || 'info';
  line.textContent = msg;
  log.appendChild(line);
  while (log.children.length > 500) log.firstChild.remove();
  log.scrollTop = log.scrollHeight;
}
async function runOrganize(scope) {
  if (orgRunning) return;
  const files = (state.orgLists && state.orgLists[scope]) || [];
  if (!files.length) { alert('没有待整理的文件'); return; }
  if (scope === 'library' && !confirm(`将用 AI 重新整理 ${files.length} 个题库文件，会消耗 API 额度（约几十分钟）。原文件自动备份到 data/题库备份。继续？`)) return;
  orgRunning = true; orgStop = false;
  $('#org-inbox-btn').disabled = true;
  $('#org-lib-btn').disabled = true;
  $('#import-btn').disabled = true;
  $('#org-progress-wrap').classList.remove('hidden');
  let ok = 0, fail = 0, questions = 0;
  for (let i = 0; i < files.length; i++) {
    if (orgStop) { orgLog('已手动停止', 'info'); break; }
    $('#org-progress-text').textContent = `正在整理 ${i + 1}/${files.length}：${files[i]}`;
    try {
      const r = await post('/api/organize/one', { scope, file: files[i] });
      ok++; questions += r.count;
      orgLog(`✓ ${files[i]} → ${r.count} 题（${r.category}）`, 'ok');
    } catch (e) {
      fail++;
      orgLog(`✗ ${files[i]}：${e.message}`, 'fail');
    }
  }
  orgLog(`完成：成功 ${ok} 个文件，共 ${questions} 题；失败 ${fail} 个`, 'info');
  orgRunning = false;
  $('#org-inbox-btn').disabled = false;
  $('#org-lib-btn').disabled = false;
  $('#import-btn').disabled = false;
  $('#org-progress-wrap').classList.add('hidden');
  loadOrganizeList();
  loadLibrary();
}
$('#org-inbox-btn').onclick = () => runOrganize('inbox');
$('#org-lib-btn').onclick = () => runOrganize('library');
$('#org-stop').onclick = () => { orgStop = true; };

/* ---------- 牛客导入 ---------- */
$('#import-btn').onclick = async () => {
  if (orgRunning) { alert('有任务正在执行，请稍候'); return; }
  const text = $('#import-urls').value.trim();
  if (!text) { alert('请先粘贴牛客帖子链接'); return; }
  orgRunning = true;
  $('#import-btn').disabled = true;
  $('#org-inbox-btn').disabled = true;
  $('#org-lib-btn').disabled = true;
  try {
    orgLog('开始导入牛客帖子……', 'info');
    const r = await post('/api/import/urls', { text });
    const okFiles = [];
    for (const x of r.results) {
      if (x.ok) { okFiles.push(x.file); orgLog(`✓ 导入「${x.title}」（${x.chars} 字）`, 'ok'); }
      else orgLog(`✗ ${x.url}：${x.error}`, 'fail');
    }
    $('#import-urls').value = '';
    loadOrganizeList();
    if ($('#import-auto').checked && okFiles.length) {
      $('#org-progress-wrap').classList.remove('hidden');
      let q = 0;
      for (let i = 0; i < okFiles.length; i++) {
        $('#org-progress-text').textContent = `AI 整理中 ${i + 1}/${okFiles.length}：${okFiles[i]}`;
        try {
          const o = await post('/api/organize/one', { scope: 'inbox', file: okFiles[i] });
          q += o.count;
          orgLog(`✓ 整理 ${okFiles[i]} → ${o.count} 题（${o.category}）`, 'ok');
        } catch (e) { orgLog(`✗ 整理 ${okFiles[i]}：${e.message}`, 'fail'); }
      }
      orgLog(`导入整理完成，新增 ${q} 题`, 'info');
      $('#org-progress-wrap').classList.add('hidden');
    }
  } catch (e) {
    orgLog('导入失败：' + e.message, 'fail');
  }
  orgRunning = false;
  $('#import-btn').disabled = false;
  $('#org-inbox-btn').disabled = false;
  $('#org-lib-btn').disabled = false;
  loadOrganizeList();
  loadLibrary();
};

/* ---------- 相似题目去重合并 ---------- */
let dedupeGroups = [];
function mergeDedupeGroups(local, ai) {
  const titleOf = new Map();
  for (const g of [...local, ...ai]) for (const x of g) titleOf.set(x.id, x.title);
  const parent = new Map();
  const find = id => {
    let r = id;
    while (parent.has(r) && parent.get(r) !== r) r = parent.get(r);
    return r;
  };
  const union = (x, y) => { parent.set(find(x), find(y)); };
  for (const g of [...local, ...ai]) {
    const ids = g.map(x => x.id);
    for (let i = 1; i < ids.length; i++) union(ids[0], ids[i]);
  }
  const groups = new Map();
  for (const id of parent.keys()) {
    const r = find(id);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push({ id, title: titleOf.get(id) || id });
  }
  return [...groups.values()].filter(g => g.length > 1);
}
$('#dedupe-scan-btn').onclick = async () => {
  $('#dedupe-scan-btn').disabled = true;
  $('#dedupe-count').textContent = '扫描中……';
  try {
    const r = await api('/api/dedupe/scan');
    let groups = r.groups;
    $('#dedupe-count').textContent = `本地 ${groups.length} 组，AI 深度扫描中……`;
    try {
      const a = await post('/api/dedupe/scan-ai', {});
      groups = mergeDedupeGroups(groups, a.groups || []);
    } catch (e) { orgLog('AI 深度扫描失败：' + e.message, 'fail'); }
    dedupeGroups = groups;
    $('#dedupe-count').textContent = groups.length ? `发现 ${groups.length} 组疑似重复（含语义）` : '没有发现重复';
    $('#dedupe-run-btn').disabled = !groups.length;
  } catch (e) {
    $('#dedupe-count').textContent = '扫描失败：' + e.message;
  }
  $('#dedupe-scan-btn').disabled = false;
};
$('#dedupe-run-btn').onclick = async () => {
  if (orgRunning || !dedupeGroups.length) return;
  if (!confirm(`将逐组请 AI 判断合并 ${dedupeGroups.length} 组疑似重复题目，可能耗时数十分钟。继续？`)) return;
  orgRunning = true; orgStop = false;
  $('#dedupe-run-btn').disabled = true;
  $('#dedupe-scan-btn').disabled = true;
  $('#import-btn').disabled = true;
  $('#org-inbox-btn').disabled = true;
  $('#org-lib-btn').disabled = true;
  $('#org-progress-wrap').classList.remove('hidden');
  let merged = 0, kept = 0, fail = 0;
  for (let i = 0; i < dedupeGroups.length; i++) {
    if (orgStop) { orgLog('已手动停止', 'info'); break; }
    const g = dedupeGroups[i];
    $('#org-progress-text').textContent = `合并 ${i + 1}/${dedupeGroups.length}：${g[0].title}`;
    try {
      const r = await post('/api/dedupe/one', { ids: g.map(x => x.id) });
      if (r.same) { merged++; orgLog(`✓ 合并「${g[0].title}」等 ${g.length} 题 → ${r.question}`, 'ok'); }
      else kept++;
    } catch (e) { fail++; orgLog(`✗ 「${g[0].title}」：${e.message}`, 'fail'); }
  }
  orgLog(`去重完成：合并 ${merged} 组，判定不同 ${kept} 组，失败 ${fail} 组`, 'info');
  orgRunning = false;
  dedupeGroups = [];
  $('#dedupe-count').textContent = '';
  $('#org-progress-wrap').classList.add('hidden');
  $('#dedupe-scan-btn').disabled = false;
  $('#import-btn').disabled = false;
  $('#org-inbox-btn').disabled = false;
  $('#org-lib-btn').disabled = false;
  loadLibrary();
};

/* ---------- 设置 ---------- */
async function openSettings() {
  $('#settings-modal').classList.remove('hidden');
  $('#set-msg').textContent = '';
  $('#set-key').value = '';
  try {
    const c = await api('/api/config');
    state.config = c;
    $('#set-baseurl').value = c.baseUrl;
    $('#set-model').value = c.model;
    $('#key-status').textContent = c.hasKey ? `已配置 Key（尾号 ${c.keyTail}）` : '尚未配置 API Key';
  } catch (e) { $('#key-status').textContent = e.message; }
}
$('#settings-btn').onclick = openSettings;
$('#tip-settings').onclick = e => { e.preventDefault(); openSettings(); };
$('#set-close').onclick = () => $('#settings-modal').classList.add('hidden');
$('#settings-modal').onclick = e => { if (e.target.id === 'settings-modal') $('#settings-modal').classList.add('hidden'); };
$('#set-save').onclick = async () => {
  try {
    const body = { baseUrl: $('#set-baseurl').value, model: $('#set-model').value };
    const key = $('#set-key').value.trim();
    if (key) body.apiKey = key;
    await post('/api/config', body);
    $('#set-msg').textContent = '已保存 ✓';
    $('#set-key').value = '';
    const c = await api('/api/config');
    $('#key-status').textContent = c.hasKey ? `已配置 Key（尾号 ${c.keyTail}）` : '尚未配置 API Key';
  } catch (e) { $('#set-msg').textContent = '保存失败：' + e.message; }
};
$('#set-test').onclick = async () => {
  $('#set-msg').textContent = '测试中……';
  try {
    await post('/api/test', {});
    $('#set-msg').textContent = '连接成功 ✓ 可以开始面试了';
  } catch (e) { $('#set-msg').textContent = '连接失败：' + e.message; }
};

/* ---------- 启动 ---------- */
(async function init() {
  await loadLibrary();
  refreshHomeStats();
  try {
    const c = await api('/api/config');
    if (!c.hasKey) openSettings();
  } catch {}
})();