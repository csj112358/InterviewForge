'use strict';
// 批量去重合并：node batch-dedupe.js
const BASE = 'http://127.0.0.1:8787';
function mergeGroups(local, ai) {
  const titleOf = new Map();
  for (const g of [...local, ...ai]) for (const x of g) titleOf.set(x.id, x.title);
  const parent = new Map();
  const find = id => { let r = id; while (parent.has(r) && parent.get(r) !== r) r = parent.get(r); return r; };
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
async function main() {
  console.log('本地扫描...');
  const local = await (await fetch(BASE + '/api/dedupe/scan')).json();
  console.log('本地疑似重复组:', local.groups.length);
  console.log('AI 语义扫描...');
  const ai = await (await fetch(BASE + '/api/dedupe/scan-ai', { method: 'POST' })).json();
  if (ai.error) throw new Error('AI 扫描失败: ' + ai.error);
  console.log('AI 语义疑似重复组:', ai.groups.length);
  const groups = mergeGroups(local.groups, ai.groups);
  console.log('合并后共', groups.length, '组待判断');
  let merged = 0, kept = 0, fail = 0;
  const mergedLog = [];
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i];
    try {
      const res = await fetch(BASE + '/api/dedupe/one', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: g.map(x => x.id) })
      });
      const r = await res.json();
      if (r.same) { merged++; mergedLog.push(`合并: ${g.map(x => x.title).join(' | ')} => ${r.question}`); console.log(`[${i + 1}/${groups.length}] 合并: ${r.question}`); }
      else kept++;
    } catch (e) { fail++; console.log(`[${i + 1}/${groups.length}] 失败:`, e.message); }
  }
  console.log(`\n完成：合并 ${merged} 组，判定不同 ${kept} 组，失败 ${fail} 组`);
  if (mergedLog.length) console.log('\n=== 合并明细 ===\n' + mergedLog.join('\n'));
}
main().catch(e => { console.error(e); process.exit(1); });