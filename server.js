'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { exec } = require('child_process');

const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, 'data');
const PUBLIC_DIR = path.join(ROOT, 'public');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const HISTORY_FILE = path.join(DATA_DIR, 'history.json');
const PREFS_FILE = path.join(DATA_DIR, 'prefs.json');
const INBOX_DIR = path.join(ROOT, '待整理');
const BACKUP_DIR = path.join(DATA_DIR, '题库备份');
const PORT = 8787;

const DEFAULT_CONFIG = {
  apiKey: '',
  baseUrl: 'https://api.deepseek.com',
  model: 'deepseek-flash',
  sources: [
    { name: '题库', path: path.join(ROOT, '题库'), mode: 'auto' }
  ]
};

function ensureData() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}
function loadConfig() {
  ensureData();
  try {
    const c = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    return { ...DEFAULT_CONFIG, ...c, sources: c.sources && c.sources.length ? c.sources : DEFAULT_CONFIG.sources };
  } catch { return { ...DEFAULT_CONFIG }; }
}
function saveConfig(c) {
  ensureData();
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(c, null, 2), 'utf8');
}
function loadHistory() {
  try { return JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8')); } catch { return []; }
}
function loadPrefs() {
  try { return JSON.parse(fs.readFileSync(PREFS_FILE, 'utf8')); } catch { return { selection: { cats: [], ids: [] } }; }
}
function savePrefs(prefs) {
  ensureData();
  fs.writeFileSync(PREFS_FILE, JSON.stringify(prefs, null, 2), 'utf8');
}
function appendHistory(record) {
  const h = loadHistory();
  h.push(record);
  while (h.length > 3000) h.shift();
  fs.writeFileSync(HISTORY_FILE, JSON.stringify(h), 'utf8');
}

/* ---------------- Markdown 解析 ---------------- */

function stripFrontmatter(text) {
  const m = text.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/);
  return m ? text.slice(m[0].length) : text;
}
function cleanHeading(s) {
  return s.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`#]/g, '')
    .replace(/^问[：:]\s*/, '')
    .replace(/[：:]\s*$/, '')
    .trim();
}
// 去掉 markdown 语法后剩下的"实质文字"，用于判断小节是否有内容
function plainText(s) {
  return s.replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\[\[[^\]]*\]\]/g, ' ')
    .replace(/[|>*#`\-_=:\s]/g, '');
}
const SKIP_HEADINGS = new Set(['编程题', '目录', '参考资料', '附录', '参考', 'images']);
// 近义分类统一：文件夹名/AI 返回的分类名都映射到规范名
const CATEGORY_ALIASES = {
  '算法': '数据结构与算法', '数据结构': '数据结构与算法', '算法与数据结构': '数据结构与算法',
  'web框架': '框架', 'Web框架': '框架', 'spring': '框架', 'Spring': '框架'
};
function canonicalCategory(name) {
  const n = String(name).replace(/^\d+[-_.]\s*/, '').trim();
  return CATEGORY_ALIASES[n] || n;
}

function parseTopicFile(body, fileBase) {
  const lines = body.split(/\r?\n/);
  const headings = [];
  let inCode = false;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(```|~~~)/.test(lines[i])) { inCode = !inCode; continue; }
    if (inCode) continue;
    const m = lines[i].match(/^(#{1,4})\s+(.*)$/);
    if (m) headings.push({ level: m[1].length, text: cleanHeading(m[2]), line: i });
  }
  const titleIdx = headings.findIndex(h => h.text.toLowerCase() === fileBase.toLowerCase());
  const questions = [];
  for (let i = 0; i < headings.length; i++) {
    const h = headings[i];
    if (i === titleIdx || h.level === 1 || SKIP_HEADINGS.has(h.text)) continue;
    const end = i + 1 < headings.length ? headings[i + 1].line : lines.length;
    const own = lines.slice(h.line + 1, end).join('\n').trim();
    if (plainText(own).length < 8) continue; // 纯链接/空壳小节跳过
    // 父级上下文链（不含文件标题）
    const chain = [];
    let lvl = h.level;
    for (let j = i - 1; j >= 0; j--) {
      if (j === titleIdx) continue;
      if (headings[j].level < lvl) { chain.unshift(headings[j].text); lvl = headings[j].level; }
    }
    // 答案 = 自己的内容 + 所有子小节内容（到下一个同级或更高级标题为止）
    let ansEnd = lines.length;
    for (let j = i + 1; j < headings.length; j++) {
      if (headings[j].level <= h.level) { ansEnd = headings[j].line; break; }
    }
    const answer = lines.slice(h.line + 1, ansEnd).join('\n').trim();
    questions.push({ title: h.text, context: chain.join(' > '), answer, headingPath: chain.concat(h.text).join('>') });
  }
  return questions;
}

function walkMd(dir, out) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walkMd(full, out);
    else if (e.isFile() && e.name.toLowerCase().endsWith('.md') && !/^(readme|.*复习计划.*)\.md$/i.test(e.name)) out.push(full);
  }
}

function qid(sourceName, rel, headingPath) {
  return crypto.createHash('sha1').update(sourceName + '|' + rel + '|' + headingPath).digest('hex').slice(0, 12);
}

function scanLibrary() {
  const cfg = loadConfig();
  const catMap = new Map();
  for (const src of cfg.sources) {
    if (!fs.existsSync(src.path)) continue;
    const files = [];
    walkMd(src.path, files);
    for (const file of files) {
      const rel = path.relative(src.path, file);
      const parts = rel.split(path.sep);
      const category = parts.length > 1 ? canonicalCategory(parts[0]) : '未分类';
      const fileBase = path.basename(file, path.extname(file));
      let raw;
      try { raw = fs.readFileSync(file, 'utf8'); } catch { continue; }
      const body = stripFrontmatter(raw);
      let qs = [];
      if (src.mode !== 'single') qs = parseTopicFile(body, fileBase);
      // auto：拆出 ≥2 题按主题文件处理；否则整文件一题（文件名即题目）。AI 整理过的文件始终按标题拆
      const useTopic = isOrganized(raw) ? qs.length > 0 : (src.mode === 'topic' ? qs.length > 0 : qs.length >= 2);
      if (!useTopic && plainText(body).length >= 8) {
        qs = [{ title: fileBase, context: parts.slice(1, -1).join(' > '), answer: body.trim(), headingPath: '' }];
      }
      if (!catMap.has(category)) catMap.set(category, []);
      for (const q of qs) {
        catMap.get(category).push({
          id: qid(src.name, rel, q.headingPath),
          title: q.title, context: q.context, answer: q.answer,
          category, source: src.name, file: rel
        });
      }
    }
  }
  const categories = [...catMap.entries()]
    .sort((a, b) => a[0].localeCompare(b[0], 'zh'))
    .map(([name, questions]) => ({ name, questions }));
  return categories;
}

function findQuestion(id) {
  for (const cat of scanLibrary())
    for (const q of cat.questions)
      if (q.id === id) return q;
  return null;
}

/* ---------------- DeepSeek 评分 ---------------- */

const SYSTEM_PROMPT = `你是资深 Java 技术面试官，正在模拟面试中对候选人的回答进行评分与纠错。
说明：
- 题目可能是明确的问题，也可能只是一个知识点主题（此时按"请讲讲这个主题"来理解）。
- 参考答案来自面经笔记，可能不完整、含笔记符号或链接，仅作参考基准，不是唯一标准。
- 候选人答了参考答案之外但正确的要点，应当认可并计入得分；候选人表述与参考答案不同但语义正确，算答对。
- 评分标准：90-100 核心要点全面且准确；70-89 主要要点答对，有小遗漏或表述不精确；50-69 部分正确，有明显遗漏或错误；30-49 只答对少量内容；0-29 基本没答对或答非所问。
- 纠错要具体：指出错在哪、正确说法是什么，不要空泛。
只输出 json，格式：
{
  "score": 整数0-100,
  "verdict": "一句话总评",
  "correct": ["答对的要点，简短"],
  "wrong": [{"point": "答错的点", "correction": "正确说法"}],
  "missing": ["遗漏的重要要点，简短"],
  "suggestion": "一句改进建议或记忆技巧"
}`;

async function callDeepSeek(cfg, messages, maxTokens) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 90000);
  try {
    const payload = {
      model: cfg.model, messages, temperature: 0.2, max_tokens: maxTokens,
      response_format: { type: 'json_object' }
    };
    // deepseek-flash 等推理模型默认把 token 耗在思考上，需显式关闭
    if (/deepseek/i.test(cfg.baseUrl)) payload.thinking = { type: 'disabled' };
    const res = await fetch(cfg.baseUrl.replace(/\/+$/, '') + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.apiKey },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    const text = await res.text();
    if (!res.ok) {
      let msg = text;
      try { msg = JSON.parse(text).error?.message || text; } catch {}
      throw new Error(`API ${res.status}: ${msg.slice(0, 300)}`);
    }
    const parsed = JSON.parse(text);
    if (parsed.choices[0].finish_reason === 'length') throw new Error('文件过长导致输出截断，请把该文件拆小后再整理');
    return parsed.choices[0].message.content;
  } finally { clearTimeout(timer); }
}

async function gradeAnswer(q, answer) {
  const cfg = loadConfig();
  if (!cfg.apiKey) { const e = new Error('未配置 API Key，请先在设置中填写 DeepSeek API Key'); e.status = 400; throw e; }
  const user = `【题目】${q.context ? q.context + ' > ' : ''}${q.title}\n\n【参考答案】\n${q.answer.slice(0, 6000)}\n\n【候选人回答】\n${answer.slice(0, 6000)}`;
  const content = await callDeepSeek(cfg, [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: user }
  ], 1600);
  let result;
  try { result = JSON.parse(content); }
  catch { throw new Error('模型返回格式异常：' + content.slice(0, 200)); }
  result.score = Math.max(0, Math.min(100, Math.round(Number(result.score) || 0)));
  result.correct = Array.isArray(result.correct) ? result.correct : [];
  result.wrong = Array.isArray(result.wrong) ? result.wrong : [];
  result.missing = Array.isArray(result.missing) ? result.missing : [];
  return result;
}

/* ---------------- 牛客帖子导入 ---------------- */

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

function extractNowcoderData(html) {
  const i = html.indexOf('window.__INITIAL_STATE__=');
  if (i < 0) return null;
  const start = html.indexOf('{', i);
  let depth = 0, inStr = false, esc = false, end = -1;
  for (let k = start; k < html.length; k++) {
    const c = html[k];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true; else if (c === '{') depth++; else if (c === '}') { depth--; if (depth === 0) { end = k + 1; break; } }
  }
  if (end < 0) return null;
  let obj;
  try { obj = JSON.parse(html.slice(start, end)); } catch { return null; }
  const found = [];
  (function walk(v, d) {
    if (!v || typeof v !== 'object' || d > 8) return;
    if (typeof v.title === 'string' && typeof v.content === 'string' && v.content.length > 30) found.push(v);
    for (const k in v) walk(v[k], d + 1);
  })(obj, 0);
  if (!found.length) return null;
  found.sort((a, b) => b.content.length - a.content.length);
  return found[0];
}
function htmlToText(s) {
  return s.replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n')
    .replace(/<img[^>]*src="([^"]+)"[^>]*>/gi, '![]( $1 )')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&')
    .replace(/[ \t]+\n/g, '\n').trim();
}
async function importNowcoderUrl(url) {
  const m = url.match(/nowcoder\.com\/(discuss|creation\/detail)\/([A-Za-z0-9_-]+)/);
  if (!m) throw new Error('不是牛客帖子链接');
  const clean = `https://www.nowcoder.com/${m[1]}/${m[2]}?sourceSSR=users`;
  const res = await fetch(clean, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const data = extractNowcoderData(await res.text());
  if (!data) throw new Error('页面里没找到正文（帖子可能已删除或仅登录可见）');
  const title = String(data.title || '无标题').replace(/\s+/g, ' ').trim().slice(0, 60);
  const content = htmlToText(String(data.content));
  if (content.length < 50) throw new Error('正文过短，可能被截断');
  const file = path.join(INBOX_DIR, '牛客', safeName(title) + '-' + m[2] + '.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `> 来源：<https://www.nowcoder.com/${m[1]}/${m[2]}>\n\n# ${title}\n\n${content}\n`, 'utf8');
  return { ok: true, url, file: path.relative(INBOX_DIR, file), title, chars: content.length };
}

/* ---------------- 题目去重合并 ---------------- */

function normalizeTitle(s) {
  return String(s).toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');
}
function bigrams(s) {
  const set = new Set();
  for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
  if (!set.size && s) set.add(s);
  return set;
}
function jaccard(a, b) {
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter || 1);
}
function dedupeCandidates() {
  const all = [];
  for (const cat of scanLibrary()) for (const q of cat.questions) {
    all.push({ ...q, norm: bigrams(normalizeTitle(q.title)) });
  }
  const parent = all.map((_, i) => i);
  const find = i => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const union = (a, b) => { parent[find(a)] = find(b); };
  for (let i = 0; i < all.length; i++) {
    for (let j = i + 1; j < all.length; j++) {
      if (jaccard(all[i].norm, all[j].norm) >= 0.72) union(i, j);
    }
  }
  const groups = new Map();
  all.forEach((q, i) => {
    const r = find(i);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push({ id: q.id, title: q.title, file: q.file, category: q.category });
  });
  return [...groups.values()].filter(g => g.length > 1).slice(0, 300);
}
function fileSections(filePath) {
  const body = stripFrontmatter(fs.readFileSync(filePath, 'utf8'));
  const lines = body.split(/\r?\n/);
  const sections = [];
  let cur = null;
  for (const line of lines) {
    const m = line.match(/^## (.*)$/);
    if (m) { if (cur) sections.push(cur); cur = { title: m[1].trim(), body: [] }; }
    else if (cur) cur.body.push(line);
  }
  if (cur) sections.push(cur);
  return sections.map(s => ({ title: s.title, body: s.body.join('\n').trim() }));
}
function writeSections(filePath, sections) {
  if (!sections.length) { fs.unlinkSync(filePath); return; }
  fs.writeFileSync(filePath, '---\norganized: true\n---\n\n' + sections.map(s => `## ${s.title}\n\n${s.body}`).join('\n\n') + '\n', 'utf8');
}
function backupOnce(filePath, rel) {
  const target = path.join(DATA_DIR, '去重备份', rel);
  if (fs.existsSync(target)) return;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(filePath, target);
}

const MERGE_PROMPT = `你是面试题去重助手。用户会给出若干道面试题及其答案，请判断它们是否在问"同一个具体问题"（措辞不同但问的是同一件事）。
注意：同一知识点下的不同侧面或子问题不算相同，例如"ThreadLocal 的原理"与"ThreadLocal 为什么会内存泄漏"是两道不同的题，不能合并。
- 若问的是同一个具体问题：合并成一道最优题目（完整自然的问句，保留信息量最大的问法）和一份综合答案（融合所有版本中正确、完整的内容，去掉重复，保留 markdown 结构），不要遗漏任何有效得分点。
- 若不同：same 设为 false。
只输出 json：{"same": true|false, "question": "合并后的题目", "answer": "合并后的答案"}`;

async function dedupeGroupByIds(ids) {
  const cfg = loadConfig();
  if (!cfg.apiKey) { const e = new Error('未配置 API Key'); e.status = 400; throw e; }
  const index = new Map();
  for (const cat of scanLibrary()) for (const q of cat.questions) index.set(q.id, q);
  const items = ids.map(id => index.get(id)).filter(Boolean);
  if (items.length < 2) return { same: false, skipped: true };
  const cfgSources = path.resolve(cfg.sources[0].path);
  const input = items.slice(0, 5).map((q, i) => `题${i + 1}：${q.title}\n答案：${q.answer.slice(0, 2500)}`).join('\n\n');
  const content = await callDeepSeek(cfg, [
    { role: 'system', content: MERGE_PROMPT },
    { role: 'user', content: input }
  ], 4000);
  let data;
  try { data = JSON.parse(content); } catch { throw new Error('模型返回格式异常'); }
  if (!data.same) return { same: false, count: items.length };
  const mergedQ = String(data.question || items[0].title).replace(/\s*\n\s*/g, ' ').trim();
  const mergedA = String(data.answer || items[0].answer).trim();
  if (!mergedQ || !mergedA) return { same: false, count: items.length };
  // 按文件聚合修改
  const ops = new Map();
  const getOps = rel => { if (!ops.has(rel)) ops.set(rel, { replace: null, remove: [] }); return ops.get(rel); };
  getOps(items[0].file).replace = { title: items[0].title, newTitle: mergedQ, newBody: mergedA };
  for (const q of items.slice(1)) getOps(q.file).remove.push(q.title);
  let removed = 0;
  for (const [rel, op] of ops) {
    const filePath = path.join(cfgSources, rel);
    if (!fs.existsSync(filePath)) continue;
    backupOnce(filePath, rel);
    let sections = fileSections(filePath);
    if (op.replace) {
      const s = sections.find(x => x.title === op.replace.title);
      if (s) { s.title = op.replace.newTitle; s.body = op.replace.newBody; }
    }
    if (op.remove.length) {
      const before = sections.length;
      sections = sections.filter(x => !op.remove.includes(x.title));
      removed += before - sections.length;
    }
    writeSections(filePath, sections);
  }
  return { same: true, question: mergedQ, removed };
}

async function aiDedupeScan() {
  const cfg = loadConfig();
  if (!cfg.apiKey) { const e = new Error('未配置 API Key'); e.status = 400; throw e; }
  const all = [];
  for (const cat of scanLibrary()) for (const q of cat.questions) all.push({ id: q.id, title: q.title });
  const byId = new Map(all.map(q => [q.id, q]));
  const groups = [];
  const batchSize = 120;
  for (let i = 0; i < all.length; i += batchSize) {
    const batch = all.slice(i, i + batchSize);
    try {
      const content = await callDeepSeek(cfg, [
        { role: 'system', content: '你是面试题库去重助手。下面是一批面试题（每行"id: 题目"）。只把"问的是同一个具体问题"的题目分组（措辞不同但同一件事才算）。同一知识点的不同侧面/子问题（如"原理"与"应用场景"与"内存泄漏"）不是重复，禁止分到同一组。只输出 json：{"groups":[["id1","id2"]]}，没有则 {"groups":[]}。不要输出单题，不要编造 id。' },
        { role: 'user', content: batch.map(q => q.id + ': ' + q.title).join('\n') }
      ], 3000);
      const d = JSON.parse(content);
      for (const g of d.groups || []) {
        const ids = (Array.isArray(g) ? g : []).filter(id => batch.some(b => b.id === id));
        if (ids.length > 1) groups.push(ids.map(id => ({ id, title: byId.get(id).title })));
      }
    } catch (e) {
      console.error('scan-ai 批次失败:', i / batchSize, e.message);
    }
  }
  return groups;
}

/* ---------------- AI 二次整理 ---------------- */

const ORGANIZE_PROMPT = `你是面试题整理助手。用户会给你一份面试笔记/面经原文，可能格式混乱、只有题目没有答案、或夹杂无关内容。请把它二次整理成规范的"题目+答案"。
要求：
1. 每个知识点整理成一道完整、自然的面试问句。禁止只写"老年代""volatile"这类孤立的词，要写成"JVM 堆内存中老年代存放什么对象？对象什么时候会进入老年代？"这样的完整问句。
2. 答案完整、准确、条理清晰，用 markdown（可用列表/代码块/表格）。以笔记内容为基础；笔记没有答案或答案不全的，用你的专业知识补全。每题答案控制在 100~400 字，突出面试得分点。
3. 笔记中的图片引用（如 ![](xxx.png)）原样保留在对应答案里。
4. 丢弃与面试无关的内容：复习计划、博客推广链接、闲聊、目录等。
5. 重复的知识点合并成一道题。
6. 每道题必须是能直接念给候选人听的完整问句，至少 8 个字。严禁输出"思路""复杂度""示例""核心区别""原理""概述"这类短语当题目，必须补全成"请描述……？""……的原理是什么？"这样的完整问句。
7. category 必须从已有分类中选最合适的一个；含义相近的分类一律视为同一个（例如"算法""数据结构"都归入"数据结构与算法"），禁止新建与已有分类近义的分类。只有内容完全不属于任何已有分类时，才允许新建一个简短分类名。
只输出 json，格式：
{"category": "分类名", "items": [{"question": "完整面试问句", "answer": "markdown 答案"}]}
已有分类：{categories}。`;

function isOrganized(raw) {
  return /^---\r?\n[\s\S]*?organized:\s*true[\s\S]*?\r?\n---/.test(raw);
}
function safeName(s) {
  return String(s).replace(/[\\/:*?"<>|\r\n]/g, '_').trim().slice(0, 80) || '未命名';
}
function listOrganizeFiles() {
  const cfg = loadConfig();
  const libRoot = cfg.sources[0].path;
  const inbox = [];
  walkMd(INBOX_DIR, inbox);
  const library = [];
  const libFiles = [];
  walkMd(libRoot, libFiles);
  for (const f of libFiles) {
    try { if (!isOrganized(fs.readFileSync(f, 'utf8'))) library.push(path.relative(libRoot, f)); } catch {}
  }
  return {
    inbox: inbox.filter(f => !f.includes(path.sep + '已整理' + path.sep)).map(f => path.relative(INBOX_DIR, f)),
    library
  };
}

async function organizeOne(scope, rel) {
  rel = String(rel).replace(/\//g, path.sep);
  const cfg = loadConfig();
  if (!cfg.apiKey) { const e = new Error('未配置 API Key'); e.status = 400; throw e; }
  const libRoot = path.resolve(cfg.sources[0].path);
  const srcFile = path.join(scope === 'inbox' ? INBOX_DIR : libRoot, rel);
  if (!srcFile.startsWith(scope === 'inbox' ? INBOX_DIR : libRoot)) { const e = new Error('非法路径'); e.status = 400; throw e; }
  const raw = fs.readFileSync(srcFile, 'utf8');
  const body = stripFrontmatter(raw);
  const categories = scanLibrary().map(c => c.name).join('、');
  const badQ = q => q.length < 8 || !(/[？?]/.test(q) || /什么|如何|为什么|哪些|怎么|怎样|请|介绍|简述|区别|原理|过程|说说|谈谈/.test(q));
  let data = null, items = [], bad = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    const msgs = [
      { role: 'system', content: ORGANIZE_PROMPT.replace('{categories}', categories) },
      { role: 'user', content: `文件：${rel}\n\n原文：\n${body.slice(0, 12000)}` }
    ];
    if (attempt > 0) {
      msgs.push({ role: 'assistant', content: JSON.stringify({ category: data && data.category, items }) });
      msgs.push({ role: 'user', content: `上面输出中这些题目不合格（太短或不是完整问句）：${bad.join('、')}。请把它们改写成完整面试问句，其它题目保持不变，重新输出完整 json。` });
    }
    const content = await callDeepSeek(cfg, msgs, 8000);
    try { data = JSON.parse(content); } catch { continue; }
    items = (Array.isArray(data.items) ? data.items : [])
      .filter(it => it && it.question && it.answer)
      .map(it => ({ question: String(it.question).replace(/\s*\n\s*/g, ' ').trim(), answer: String(it.answer).trim() }));
    bad = items.filter(it => badQ(it.question)).map(it => it.question);
    if (items.length && !bad.length) break;
  }
  if (!items.length) throw new Error('未整理出任何题目');
  if (bad.length) throw new Error('整理结果中仍有不合格题目：' + bad.slice(0, 3).join('、'));
  const md = '---\norganized: true\n---\n\n' + items.map(it => `## ${it.question}\n\n${it.answer}`).join('\n\n') + '\n';
  const fileBase = path.basename(rel, path.extname(rel));
  if (scope === 'inbox') {
    const fallbackCat = rel.includes(path.sep) ? rel.split(path.sep)[0] : '未分类';
    const category = canonicalCategory(safeName(data.category || fallbackCat)).replace(/^\.+$/, '未分类');
    const dir = path.join(libRoot, category);
    fs.mkdirSync(dir, { recursive: true });
    let target = path.join(dir, fileBase + '.md');
    for (let i = 2; fs.existsSync(target); i++) target = path.join(dir, `${fileBase}-${i}.md`);
    fs.writeFileSync(target, md, 'utf8');
    const archive = path.join(INBOX_DIR, '已整理', rel);
    fs.mkdirSync(path.dirname(archive), { recursive: true });
    fs.renameSync(srcFile, archive);
    return { file: rel, ok: true, count: items.length, category };
  }
  // 题库重整理：先备份原文件再覆盖
  const backup = path.join(BACKUP_DIR, rel);
  if (!fs.existsSync(backup)) {
    fs.mkdirSync(path.dirname(backup), { recursive: true });
    fs.copyFileSync(srcFile, backup);
  }
  fs.writeFileSync(srcFile, md, 'utf8');
  return { file: rel, ok: true, count: items.length, category: rel.split(path.sep)[0] || '未分类' };
}

/* ---------------- HTTP 服务 ---------------- */

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error('bad json')); } });
    req.on('error', reject);
  });
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  try {
    if (p === '/api/library' && req.method === 'GET') {
      return sendJson(res, 200, { categories: scanLibrary() });
    }
    if (p === '/api/config' && req.method === 'GET') {
      const c = loadConfig();
      return sendJson(res, 200, {
        hasKey: !!c.apiKey, keyTail: c.apiKey ? c.apiKey.slice(-4) : '',
        baseUrl: c.baseUrl, model: c.model, sources: c.sources
      });
    }
    if (p === '/api/config' && req.method === 'POST') {
      const body = await readBody(req);
      const c = loadConfig();
      if (typeof body.apiKey === 'string' && body.apiKey.trim()) c.apiKey = body.apiKey.trim();
      if (body.clearKey) c.apiKey = '';
      if (typeof body.baseUrl === 'string' && body.baseUrl.trim()) c.baseUrl = body.baseUrl.trim();
      if (typeof body.model === 'string' && body.model.trim()) c.model = body.model.trim();
      saveConfig(c);
      return sendJson(res, 200, { ok: true, hasKey: !!c.apiKey });
    }
    if (p === '/api/test' && req.method === 'POST') {
      const c = loadConfig();
      if (!c.apiKey) return sendJson(res, 400, { error: '未配置 API Key' });
      const content = await callDeepSeek(c, [{ role: 'user', content: '请以 json 格式回复 {"ok":true}，不要输出其他内容。' }], 20);
      return sendJson(res, 200, { ok: true, reply: content.slice(0, 50) });
    }
    if (p === '/api/grade' && req.method === 'POST') {
      const body = await readBody(req);
      const q = findQuestion(body.questionId);
      if (!q) return sendJson(res, 404, { error: '题目不存在（笔记可能已改动），请返回首页重新选题' });
      const record = {
        id: crypto.randomUUID(), time: Date.now(), questionId: q.id,
        title: q.title, context: q.context, category: q.category, source: q.source,
        answer: String(body.answer || '').slice(0, 6000)
      };
      if (body.skip) {
        record.score = 0; record.skipped = true; record.result = null;
        appendHistory(record);
        return sendJson(res, 200, { score: 0, skipped: true, reference: q.answer, record });
      }
      if (!record.answer.trim()) return sendJson(res, 400, { error: '回答为空' });
      const result = await gradeAnswer(q, record.answer);
      record.score = result.score; record.result = result;
      appendHistory(record);
      return sendJson(res, 200, { ...result, reference: q.answer, record });
    }
    if (p === '/api/prefs' && req.method === 'GET') {
      return sendJson(res, 200, loadPrefs());
    }
    if (p === '/api/prefs' && req.method === 'POST') {
      const body = await readBody(req);
      const cats = Array.isArray(body?.selection?.cats) ? body.selection.cats.filter(x => typeof x === 'string').slice(0, 100) : [];
      const ids = Array.isArray(body?.selection?.ids) ? body.selection.ids.filter(x => typeof x === 'string').slice(0, 2000) : [];
      savePrefs({ selection: { cats, ids } });
      return sendJson(res, 200, { ok: true });
    }
    if (p === '/api/history' && req.method === 'GET') {
      return sendJson(res, 200, { records: loadHistory().slice(-1000).reverse() });
    }
    if (p === '/api/organize/list' && req.method === 'GET') {
      return sendJson(res, 200, listOrganizeFiles());
    }
    if (p === '/api/organize/one' && req.method === 'POST') {
      const body = await readBody(req);
      if (!['inbox', 'library'].includes(body.scope) || typeof body.file !== 'string') {
        return sendJson(res, 400, { error: '参数错误' });
      }
      try {
        return sendJson(res, 200, await organizeOne(body.scope, body.file));
      } catch (e) {
        return sendJson(res, e.status || 500, { file: body.file, ok: false, error: e.message });
      }
    }
    if (p === '/api/import/urls' && req.method === 'POST') {
      const body = await readBody(req);
      const text = String(body.text || '');
      const urls = [...new Set((text.match(/https?:\/\/[^\s"'<>]+nowcoder\.com\/[^\s"'<>]+/g) || []))]
        .filter(u => /\/(discuss|creation\/detail)\/[A-Za-z0-9_-]+/.test(u)).slice(0, 20);
      if (!urls.length) return sendJson(res, 400, { error: '没有识别到牛客帖子链接' });
      const results = [];
      for (let i = 0; i < urls.length; i++) {
        try { results.push(await importNowcoderUrl(urls[i])); }
        catch (e) { results.push({ ok: false, url: urls[i], error: e.message }); }
        if (i < urls.length - 1) await new Promise(r => setTimeout(r, 2500));
      }
      return sendJson(res, 200, { results });
    }
    if (p === '/api/dedupe/scan' && req.method === 'GET') {
      return sendJson(res, 200, { groups: dedupeCandidates() });
    }
    if (p === '/api/dedupe/scan-ai' && req.method === 'POST') {
      try { return sendJson(res, 200, { groups: await aiDedupeScan() }); }
      catch (e) { return sendJson(res, e.status || 500, { error: e.message }); }
    }
    if (p === '/api/dedupe/one' && req.method === 'POST') {
      const body = await readBody(req);
      const ids = Array.isArray(body.ids) ? body.ids.filter(x => typeof x === 'string') : [];
      try { return sendJson(res, 200, await dedupeGroupByIds(ids)); }
      catch (e) { return sendJson(res, e.status || 500, { error: e.message }); }
    }
    if (p.startsWith('/api/')) return sendJson(res, 404, { error: 'not found' });

    // 笔记图片（题库/images 目录）
    if (p.startsWith('/images/')) {
      const cfg = loadConfig();
      const name = path.basename(decodeURIComponent(p));
      const img = path.join(cfg.sources[0].path, 'images', name);
      return fs.readFile(img, (err, data) => {
        if (err) { res.writeHead(404); return res.end('not found'); }
        res.writeHead(200, { 'Content-Type': MIME[path.extname(img).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'max-age=86400' });
        res.end(data);
      });
    }

    // 静态文件
    let file = p === '/' ? '/index.html' : p;
    file = path.normalize(file).replace(/^([/\\])+/, '');
    const full = path.join(PUBLIC_DIR, file);
    if (!full.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end(); }
    fs.readFile(full, (err, data) => {
      if (err) { res.writeHead(404); return res.end('not found'); }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' });
      res.end(data);
    });
  } catch (e) {
    sendJson(res, e.status || 500, { error: e.message || String(e) });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  if (!fs.existsSync(INBOX_DIR)) fs.mkdirSync(INBOX_DIR, { recursive: true });
  const url = `http://127.0.0.1:${PORT}`;
  console.log('模拟面试平台已启动: ' + url);
  if (process.platform === 'win32') exec(`cmd /c start "" "${url}"`);
});