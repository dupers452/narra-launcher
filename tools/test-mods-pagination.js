'use strict';
// Run against an isolated Electron instance with CDP on port 9229 and the
// 45-result catalog fixture (20 results per page).
const assert = require('node:assert/strict');
(async () => {
  const targets = await (await fetch('http://127.0.0.1:9229/json')).json();
  const target = targets.find(t => t.type === 'page');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let id = 0;
  const pending = new Map();
  ws.onmessage = event => {
    const msg = JSON.parse(event.data);
    if (pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  };
  const evaluate = async expression => {
    const current = ++id;
    const result = new Promise(resolve => pending.set(current, resolve));
    ws.send(JSON.stringify({ id: current, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
    const msg = await result;
    if (msg.error || msg.result.exceptionDetails) throw new Error(JSON.stringify(msg));
    return msg.result.result.value;
  };
  const wait = expression => evaluate(`(async()=>{for(let i=0;i<100;i++){if(${expression})return true;await new Promise(r=>setTimeout(r,100));}throw new Error('UI timeout');})()`);
  const snapshot = () => evaluate(`({count:document.querySelectorAll('#mods-results .mod-row').length,first:document.querySelector('#mods-results .mod-title')?.textContent,current:document.querySelector('[aria-current="page"]')?.textContent,prev:document.querySelector('[data-mod-page="0"]')?.disabled,next:document.querySelector('[data-mod-page="4"]')?.disabled,hidden:document.getElementById('mods-pagination').hidden})`);
  try {
    await evaluate(`document.querySelector('[data-page="mods"]').click()`);
    await wait(`document.querySelectorAll('#mods-results .mod-row').length===20`);
    let s = await snapshot();
    assert.equal(s.first, 'Mod 1'); assert.equal(s.current, '1'); assert.equal(s.prev, true);
    await evaluate(`document.querySelector('[data-mod-page="2"]').click()`);
    await wait(`document.querySelector('[aria-current="page"]')?.textContent==='2' && document.querySelectorAll('#mods-results .mod-row').length===20`);
    assert.equal((await snapshot()).first, 'Mod 21');
    await evaluate(`document.querySelector('[data-mod-page="3"]').click()`);
    await wait(`document.querySelectorAll('#mods-results .mod-row').length===5`);
    s = await snapshot(); assert.equal(s.first, 'Mod 41'); assert.equal(s.next, true);
    await evaluate(`document.querySelector('[data-mod-page="2"]').click()`);
    await wait(`document.querySelector('#mods-results .mod-title')?.textContent==='Mod 21'`);
    await evaluate(`document.getElementById('mods-sort').value='downloads';document.getElementById('mods-sort').dispatchEvent(new Event('change'))`);
    await wait(`document.querySelector('#mods-results .mod-title')?.textContent==='Mod 1'`);
    assert.equal((await snapshot()).current, '1');
    for (const [query, count] of [['small', 3], ['empty', 0], ['error', 0]]) {
      await evaluate(`document.getElementById('mods-search').value=${JSON.stringify(query)};document.getElementById('mods-search').dispatchEvent(new Event('input'))`);
      await wait(query === 'error' ? `document.querySelector('[data-mod-action="retry"]')` : query === 'empty' ? `document.getElementById('mods-results').textContent.includes('ничего не найдено')` : `document.querySelectorAll('#mods-results .mod-row').length===3`);
      s = await snapshot(); assert.equal(s.count, count); assert.equal(s.hidden, true);
    }
    console.log('Passed: pages 1/2/3, previous/next boundaries, filter reset, single page, empty results, network error.');
  } finally { ws.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
