'use strict';
// 批量 AI 整理题库：node batch-organize.js
const BASE = 'http://127.0.0.1:8787';
async function main() {
  const { library } = await (await fetch(BASE + '/api/organize/list')).json();
  console.log(`待整理 ${library.length} 个文件`);
  let ok = 0, fail = 0, q = 0;
  const failed = [];
  for (let i = 0; i < library.length; i++) {
    const file = library[i];
    let r;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch(BASE + '/api/organize/one', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ scope: 'library', file })
        });
        r = await res.json();
        if (r.ok) break;
      } catch (e) { r = { ok: false, error: e.message }; }
    }
    if (r && r.ok) { ok++; q += r.count; console.log(`[${i + 1}/${library.length}] OK ${file} -> ${r.count} 题`); }
    else { fail++; failed.push(file); console.log(`[${i + 1}/${library.length}] FAIL ${file}: ${r && r.error}`); }
  }
  console.log(`完成: 成功 ${ok} 个文件, 失败 ${fail} 个, 共 ${q} 题`);
  if (failed.length) console.log('失败文件: ' + failed.join(' | '));
}
main().catch(e => { console.error(e); process.exit(1); });