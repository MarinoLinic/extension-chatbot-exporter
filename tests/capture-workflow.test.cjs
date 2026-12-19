const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { browser, setup } = require('./helpers.cjs');
let chrome;
before(async () => { chrome = await browser(); });
after(async () => { await chrome?.close(); });
const turn = i => `<div class="conversation-container" id="t-${i}" style="height:100px"><user-query><div class="query-text">Question ${i}</div></user-query><model-response><model-response-content><p>Answer ${i}</p></model-response-content></model-response></div>`;

test('fully retained history uses endpoint checks without any downward scan', async () => {
  const page = await setup(chrome, `<div id="chat-history" style="height:220px;overflow:auto">${Array.from({ length: 40 }, (_, i) => turn(i)).join('')}</div>`);
  const result = await page.evaluate(async () => {
    const sc = document.getElementById('chat-history');
    sc.scrollTop = sc.scrollHeight;
    const original = sc.scrollTop;
    const archive = await ChatExport.capture({ provider: ChatExport.provider(location.href), settings: ChatExport.settings({ waitMs: 300, maxSeconds: 15 }) });
    return { capture: archive.capture, messages: archive.messages.map(m => m.markdown), original, restored: sc.scrollTop };
  });
  assert.equal(result.messages.length, 80);
  assert.equal(result.capture.strategy, 'retained-dom');
  assert.equal(result.capture.scrollSteps, 0);
  assert.equal(result.capture.status, 'observed-edges');
  assert.equal(result.restored, result.original);
  assert.ok(result.capture.elapsedMs < 3500, JSON.stringify(result.capture));
  console.log('Retained DOM benchmark:', result.capture.elapsedMs + ' ms, 80 messages, 0 scan steps');
  await page.close();
});

test('a complete reported total needs no scrolling and rejects duplicate indices', async () => {
  const html = `<div role="feed" style="height:180px;overflow:auto">${Array.from({ length: 6 }, (_, i) => `<div data-testid="transcript-row" data-index="${i}" style="height:80px"><div role="article" aria-label="Message ${i + 1} of 6"><div data-testid="${i % 2 ? 'assistant-message' : 'user-message'}"><p>Message ${i}</p></div></div></div>`).join('')}</div>`;
  const page = await setup(chrome, html, 'https://claude.ai/chat/count');
  const result = await page.evaluate(async () => {
    const sc = document.querySelector('[role=feed]');
    sc.scrollTop = sc.scrollHeight;
    const archive = await ChatExport.capture({ provider: ChatExport.provider(location.href), settings: ChatExport.settings() });
    document.querySelector('[data-index="5"]').setAttribute('data-index', '4');
    return { capture: archive.capture, count: archive.messages.length, invalid: ChatExport.reportedComplete(ChatExport.read(document, ChatExport.provider(location.href))) };
  });
  assert.equal(result.count, 6);
  assert.equal(result.capture.status, 'reported-total');
  assert.equal(result.capture.scrollSteps, 0);
  assert.equal(result.invalid, false);
  assert.ok(result.capture.elapsedMs < 500);
  await page.close();
});

test('delayed older-page loading is awaited and original bottom position is retained', async () => {
  const page = await setup(chrome, `<div id="chat-history" style="height:180px;overflow:auto">${[3, 4, 5].map(turn).join('')}</div>`);
  const result = await page.evaluate(async () => {
    const sc = document.getElementById('chat-history');
    sc.scrollTop = sc.scrollHeight;
    await new Promise(resolve => setTimeout(resolve, 40));
    let requested = false;
    sc.addEventListener('scroll', () => {
      if (sc.scrollTop !== 0 || requested) return;
      requested = true;
      sc.setAttribute('aria-busy', 'true');
      setTimeout(() => {
        for (let i = 2; i >= 0; i--) {
          const row = document.createElement('div');
          row.className = 'conversation-container'; row.id = 't-' + i; row.style.height = '100px';
          const query = document.createElement('user-query'); query.textContent = 'Question ' + i;
          const answer = document.createElement('model-response'); answer.textContent = 'Answer ' + i;
          row.append(query, answer); sc.prepend(row);
        }
        sc.setAttribute('aria-busy', 'false');
      }, 850);
    });
    const archive = await ChatExport.capture({ provider: ChatExport.provider(location.href), settings: ChatExport.settings({ waitMs: 300, maxSeconds: 15 }) });
    return { count: archive.messages.length, capture: archive.capture, atBottom: sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 3 };
  });
  assert.equal(result.count, 12);
  assert.equal(result.capture.status, 'observed-edges');
  assert.equal(result.capture.scrollSteps, 0);
  assert.ok(result.atBottom);
  await page.close();
});

test('ChatGPT scans transcript spacers even when both endpoints stay mounted', async () => {
  const page = await setup(chrome, `
    <div data-app-action-timeline-scroll style="height:200px;overflow:auto">
      <div style="height:200px" data-turn-key="first">
        <div data-message-author-role="user" data-message-id="first">First</div>
      </div>
      <div style="height:400px" data-virtualized-turns-below="true"></div>
      <div style="height:200px" data-message-author-role="assistant" data-message-id="last">Last</div>
    </div>`, 'https://chatgpt.com/c/transcript');
  const result = await page.evaluate(async () => {
    const timeline = document.querySelector('[data-app-action-timeline-scroll]');
    const spacer = timeline.querySelector('[data-virtualized-turns-below]');
    timeline.scrollTop = timeline.scrollHeight;
    timeline.addEventListener('scroll', () => {
      if (timeline.scrollTop + timeline.clientHeight >= timeline.scrollHeight) {
        timeline.querySelector('[data-markdown-text-style]')?.setAttribute('data-chatgpt-selection-message-id', 'final-reply');
        return;
      }
      if (timeline.scrollTop === 0 || !spacer.hasAttribute('data-virtualized-turns-below')) return;
      spacer.removeAttribute('data-virtualized-turns-below');
      spacer.innerHTML = `<div data-turn-key="voice" data-turn-transcript="live" style="height:400px">
        <div data-transcript-key="user-message-0" style="height:200px">
          <div data-chatgpt-search-message-ids="prompt" data-user-message-bubble>Voice prompt</div>
        </div>
        <div data-transcript-key="assistant-message-0">
          <div data-chatgpt-search-message-ids="reply" data-markdown-text-style="assistant-message"><p>Voice reply</p></div>
        </div>
        <div data-transcript-key="assistant-message-1">
          <div data-markdown-text-style="assistant-message"></div>
        </div>
      </div>`;
    });
    const archive = await ChatExport.capture({ provider: ChatExport.provider(location.href), settings: ChatExport.defaults });
    return {
      messages: archive.messages.map(({ role, markdown }) => [role, markdown]),
      status: archive.capture.status,
      warnings: archive.capture.warnings,
      restored: timeline.scrollTop
    };
  });
  assert.deepEqual(result, {
    messages: [['user', 'First'], ['user', 'Voice prompt'], ['assistant', 'Voice reply'], ['assistant', 'Last']],
    status: 'partial',
    warnings: ['1 placeholder had no rendered content.'],
    restored: 600
  });
  await page.close();
});

test('ChatGPT keeps offscreen turns when the final window has no spacer flags', async () => {
  const page = await setup(chrome, `
    <main data-app-action-timeline-scroll style="height:240px;overflow:auto;overflow-anchor:none">
      <div id="timeline" style="height:1200px;position:relative"></div>
      <footer style="height:140px"></footer>
    </main>`, 'https://chatgpt.com/c/slots');
  const result = await page.evaluate(async () => {
    const scroller = document.querySelector('main');
    const timeline = document.querySelector('#timeline');
    function render() {
      const start = Math.max(0, Math.floor(scroller.scrollTop / 200) - 1);
      timeline.replaceChildren();
      for (let i = start; i < Math.min(start + 5, 6); i++) {
        const slot = document.createElement('div');
        slot.dataset.virtualizedTurn = '';
        slot.style.cssText = `position:absolute;top:${200 * i}px;height:188px`;
        slot.innerHTML = `<div data-turn-key="turn-${i}" data-turn-transcript="live">
          <div aria-hidden="true"><div data-transcript-key="chatgpt-reasoning-group-0">
            <div data-markdown-text-style="assistant-message">Collapsed activity</div>
          </div></div>
          <div data-transcript-key="assistant-message-0">
            <div data-markdown-text-style="assistant-message">Answer ${i}</div>
          </div>
        </div>`;
        timeline.append(slot);
      }
    }
    scroller.scrollTop = scroller.scrollHeight;
    render();
    scroller.addEventListener('scroll', render);
    const provider = ChatExport.provider(location.href);
    const store = new ChatExport.MessageStore();
    ChatExport.loadedArchive({ provider, store });
    scroller.scrollTop = 0;
    render();
    const loaded = ChatExport.loadedArchive({ provider, store });
    const archive = await ChatExport.capture({ provider, settings: ChatExport.defaults, store });
    return { retained: loaded.messages.length, messages: archive.messages.map(m => m.markdown), warnings: archive.capture.warnings };
  });
  assert.equal(result.retained, 6);
  assert.deepEqual(result.messages, Array.from({ length: 6 }, (_, i) => 'Answer ' + i));
  assert.deepEqual(result.warnings, []);
  await page.close();
});

test('persistent endpoint anchors cannot hide virtualized middle messages and restores scroll position', async () => {
  const page = await setup(chrome, '<div data-testid="chat-transcript-scroller" style="height:220px;overflow:auto"><div id="plane" style="position:relative;height:2750px"></div></div>', 'https://grok.com/c/anchors');
  const result = await page.evaluate(async () => {
    const sc = document.querySelector('[data-testid="chat-transcript-scroller"]'), plane = document.getElementById('plane');
    function draw() {
      plane.replaceChildren();
      const start = Math.max(0, Math.floor(sc.scrollTop / 110) - 1), end = Math.min(25, Math.ceil((sc.scrollTop + 220) / 110) + 1);
      const indices = [...new Set([0, ...Array.from({ length: end - start }, (_, i) => start + i), 24])].sort((a, b) => a - b);
      for (const i of indices) {
        const row = document.createElement('div'); row.dataset.planeRow = 'row-' + i;
        row.style.cssText = `position:absolute;top:${i * 110}px;height:110px`;
        const body = document.createElement('div'); body.dataset.testid = i % 2 ? 'assistant-message' : 'user-message'; body.textContent = 'Message ' + i;
        row.append(body); plane.append(row);
      }
    }
    let timer;
    sc.addEventListener('scroll', () => { clearTimeout(timer); timer = setTimeout(draw, 260); });
    sc.scrollTop = 1100; draw();
    await new Promise(resolve => setTimeout(resolve, 300));
    const archive = await ChatExport.capture({ provider: ChatExport.provider(location.href), settings: ChatExport.settings({ waitMs: 500, maxSeconds: 30 }) });
    return { messages: archive.messages.map(m => m.markdown), capture: archive.capture, restored: sc.scrollTop };
  });
  assert.deepEqual(result.messages, Array.from({ length: 25 }, (_, i) => 'Message ' + i));
  assert.equal(result.restored, 1100);
  assert.equal(result.capture.strategy, 'virtual-scan');
  assert.equal(result.capture.status, 'observed-edges');
  assert.equal(result.capture.topConfirmed, true);
  assert.equal(result.capture.bottomConfirmed, true);
  assert.ok(result.capture.scrollSteps > 0);
  await page.close();
});
