import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { createServer } from 'node:http';
import { build } from 'esbuild';
import { testBrowser } from './helpers/browser.ts';

test('Text selection popover supports inline Quote and Side Question right-panel across Antigravity, Claude, Codex, DeepSeek (DSH) and Qoder', { timeout: 60000 }, async (t) => {
  const browser = await testBrowser(t);
  if (!browser) return;
  const source = path.resolve('packages/workbench/src').replaceAll('\\', '/');
  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(),
      loader: 'tsx',
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { ConversationDetail } from ${JSON.stringify(source + '/view-sessions.tsx')};
        import { TaskBrowserWorkspace } from ${JSON.stringify(source + '/ui-task-browser.tsx')};
        import ${JSON.stringify(source + '/styles.css')};
        import ${JSON.stringify(source + '/styles-theme.css')};
        import ${JSON.stringify(source + '/styles-chat.css')};
        import ${JSON.stringify(source + '/styles-redesign.css')};

        const time = '2026-11-23T06:00:00.000Z';
        const settings = { work_mode: 'default', authorization: { modes: ['read', 'edit', 'execute'], command_profiles: [], browser_ids: [], visual_origins: [], artifact_ids: [], approval_tools: [], ttl_seconds: 3600 }, disabled_extension_ids: [], timeout_ms: null, auto_renew_grant: true, idle_warning_ms: 900000 };
        const longReply = '正在从你本机运行中的 Antigravity 2.0 读取主对话与代码上下文，并验证长文本引用在输入框内的单行省略截断与点击展开完整内容处理逻辑。\\n第二行说明：旁路提问会开启独立只读会话，不计入主对话上下文。';

        const makeTurn = (id, conversationId, text, reply, provider) => ({
          id, session_id: id, conversation_id: conversationId, text, assistant_text: reply,
          attachments: [], input_anchors: [], status: 'succeeded', created_at: time, updated_at: time, kind: 'message',
          context_reset: false, error: null, output_truncated: false,
          changes_summary: { files: [], additions: 0, deletions: 0 },
          timing: { accepted_at: time, started_at: time, finished_at: time, response_completed_at: time, cleanup_pending: false, elapsed_ms: 420 },
          session: { id, project_id: 'project', provider, status: 'succeeded', native_session_id: 'native-' + conversationId, created_at: time, updated_at: time, result: {}, agent_profile: { profile_id: 'agent-' + provider }, runtime: {} },
          assistant_output: { version: 1, messages: [{ id: id + '-msg', text: reply, channel: 'answer', status: 'complete', basis: 'protocol' }], final_message_id: id + '-msg', status: 'completed', truncated: false },
        });

        window.recordedRpcs = [];
        const sideQuestions = [];
        const sideMessages = new Map();
        const mainTurns = [makeTurn('turn-1', 'chat-agc', '请说明当前机制', longReply, 'antigravity')];

        const providerMeta = {
          antigravity: { name: 'Antigravity', model: 'gemini-4-neon' },
          claude: { name: 'Claude Code', model: 'claude-opus-4-7' },
          codex: { name: 'Codex', model: 'gpt-5.4' },
          dsh: { name: 'DeepSeek Harness', model: 'deepseek-reasoner' },
          qoder: { name: 'Qoder', model: 'qmodel' },
        };
        const makeChat = (provider, id) => {
          const meta = providerMeta[provider] ?? { name: provider, model: 'model-x' };
          return {
            id, project_id: 'project', agent_profile_id: 'agent-' + provider,
            agent_profile: { id: 'agent-' + provider, name: meta.name, provider, revision: 1, node_id: 'local', archived_at: null, model: meta.model },
            expected_profile_revision: 1, title: meta.name + ' 测试会话', title_source: 'manual', revision: mainTurns.length,
            runtime_options: { model: meta.model }, settings, created_at: time, updated_at: time,
            turn_count: mainTurns.length, last_session_id: mainTurns.at(-1).id, active_session_id: null,
            status: 'idle', cleanup_pending: false, unread: false, attention: 'none', archived: false, deleted: false,
            forked: false, native_fork_pending: false, branch_id: null, branch_count: 0,
          };
        };
        const chatProviderById = (cid) => {
          if (cid === 'chat-claude') return 'claude';
          if (cid === 'chat-codex') return 'codex';
          if (cid === 'chat-dsh') return 'dsh';
          if (cid === 'chat-qoder') return 'qoder';
          return 'antigravity';
        };

        window.fetch = async (url, init = {}) => {
          if (String(url).includes('/session-events?')) {
            return new Response(new ReadableStream({ start() {} }), { headers: { 'Content-Type': 'text/event-stream' } });
          }
          const req = JSON.parse(init.body);
          window.recordedRpcs.push({ method: req.method, params: req.params });
          let data = [];
          if (req.method === 'conversations.get') {
            const p = chatProviderById(req.params.conversation_id);
            data = makeChat(p, req.params.conversation_id);
          } else if (req.method === 'conversations.messages') {
            data = req.params.conversation_id.startsWith('chat-sq-')
              ? (sideMessages.get(req.params.conversation_id) ?? [])
              : [...mainTurns];
          } else if (req.method === 'conversations.send') {
            const p = chatProviderById(req.params.conversation_id);
            const turn = makeTurn(req.params.id, req.params.conversation_id, req.params.text, '已收到引用消息', p);
            mainTurns.push(turn);
            data = { conversation: makeChat(p, req.params.conversation_id), turn };
          } else if (req.method === 'conversations.side_questions.list') {
            data = { items: sideQuestions.filter((sq) => sq.host_conversation_id === req.params.conversation_id) };
          } else if (req.method === 'conversations.side_questions.create') {
            const p = chatProviderById(req.params.conversation_id);
            const meta = providerMeta[p] ?? { name: p, model: 'model-x' };
            const sidecarId = 'chat-sq-' + req.params.id;
            const item = {
              id: req.params.id, project_id: 'project', host_conversation_id: req.params.conversation_id,
              sidecar_conversation_id: sidecarId, agent_profile_id: 'agent-' + p, agent_name: meta.name,
              provider: p, source_turn_id: req.params.source_turn_id ?? null, source_role: req.params.source_role ?? null,
              quoted_text: req.params.quoted_text ?? '', title: '旁路提问', title_is_default: true,
              status: 'empty', turn_count: 0, active_session_id: null, last_session_id: null,
              runtime_options: { model: meta.model }, created_at: time, updated_at: time,
            };
            sideQuestions.push(item);
            sideMessages.set(sidecarId, []);
            data = item;
          } else if (req.method === 'conversations.side_questions.send') {
            const item = sideQuestions.find((sq) => sq.id === req.params.side_question_id);
            item.title = req.params.text.slice(0, 30);
            item.title_is_default = false;
            item.status = 'idle';
            item.turn_count += 1;
            item.last_session_id = req.params.id;
            const turn = makeTurn(req.params.id, item.sidecar_conversation_id, req.params.text, '这是独立旁路回复，不计入主上下文。', item.provider);
            sideMessages.get(item.sidecar_conversation_id).push(turn);
            data = { side_question: { ...item }, turn };
          } else if (req.method === 'conversations.side_questions.delete') {
            const index = sideQuestions.findIndex((sq) => sq.id === req.params.side_question_id);
            if (index >= 0) {
              const [removed] = sideQuestions.splice(index, 1);
              sideMessages.delete(removed.sidecar_conversation_id);
            }
            data = { deleted: true, id: req.params.side_question_id };
          } else if (req.method === 'extensions.preview') data = { blocking_issues: [], effective_hash: 'sha256:' + '0'.repeat(64) };
          else if (req.method === 'conversations.interjections') data = [];
          else if (req.method === 'conversations.changes_summary') data = { files: [], additions: 0, deletions: 0 };
          else if (req.method === 'conversations.calls.list') data = { calls: [], seats: [] };
          else if (req.method === 'conversations.feedback.list') data = { feedback: [] };
          else if (req.method === 'task_browsers.list') data = { tabs: [], services: [], web_enabled: true, auto_open: false };
          else if (req.method === 'files.external_capabilities') data = { editors: [], open_in_folder: false };
          else if (req.method === 'agent_profiles.controls') data = { provider: req.params?.provider ?? 'antigravity', permissions: [], functions: { compact: { supported: true }, plan: { supported: true }, goal: { supported: true, implementation: 'crossnode' } } };
          else if (req.method === 'agent_profiles.list') data = ['antigravity', 'claude', 'codex', 'dsh', 'qoder'].map((p) => makeChat(p, 'chat-' + (p === 'antigravity' ? 'agc' : p)).agent_profile);
          else if (req.method === 'subagents.list') data = [];
          else if (req.method === 'questions.list') data = [];
          else if (req.method === 'approvals.list') data = [];
          else if (req.method === 'agent_profiles.antigravity_account') data = { status: 'unknown' };
          else if (req.method === 'system.capabilities') data = { features: {} };
          else if (req.method === 'agents.models' || req.method === 'agent_profiles.models') data = { models: [] };
          return new Response(JSON.stringify({ api_version: '1', ok: true, request_id: req.request_id, data }), { headers: { 'Content-Type': 'application/json' } });
        };

        const project = { id: 'project', name: 'work', root: 'D:/PythonCode/Agent/work', open: true, node_id: 'local' };
        window.appState = { projectTick: 0, systemTick: 0, go: () => {}, project, projects: [project], route: { project: 'project', view: 'sessions', item: 'chat-agc' } };
        const root = createRoot(document.getElementById('root'));
        window.mountProvider = (provider) => {
          const cid = provider === 'antigravity' ? 'chat-agc' : 'chat-' + provider;
          window.appState = { ...window.appState, route: { project: 'project', view: 'sessions', item: cid } };
          root.render(
            <div className="page chat-page" style={{ height: '100vh', width: '100vw' }}>
              <TaskBrowserWorkspace key={cid} projectId="project" target={{ kind: 'conversation', id: cid }}>
                <ConversationDetail
                  key={cid}
                  project={project}
                  conversationId={cid}
                  initialConversation={makeChat(provider, cid)}
                  listToggle={null}
                  onChanged={() => {}}
                  managementTick={0}
                />
              </TaskBrowserWorkspace>
            </div>
          );
        };
        window.mountProvider('antigravity');
      `,
    },
    plugins: [{
      name: 'sq-fixture',
      setup(b) {
        b.onResolve({ filter: /view-shell\.tsx$/ }, () => ({ path: 'app-context', namespace: 'fixture' }));
        b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: 'export const useApp = () => window.appState; export const Beacon = () => null;', loader: 'js' }));
        b.onResolve({ filter: /ui-dashboard\.tsx$/ }, () => ({ path: 'dashboard', namespace: 'fixture-chrome' }));
        b.onLoad({ filter: /.*/, namespace: 'fixture-chrome' }, () => ({ contents: 'export const SessionDashboard = () => null;', loader: 'js' }));
      },
    }],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    jsx: 'automatic',
    outdir: 'out',
    loader: { '.woff': 'empty', '.woff2': 'empty', '.png': 'empty', '.jpg': 'empty', '.webp': 'empty', '.svg': 'empty', '.mp4': 'empty' },
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  const files = new Map(bundle.outputFiles.map((file) => ['/' + path.basename(file.path), file.text]));
  const entryJs = '/' + path.basename(bundle.outputFiles.find((file) => file.path.endsWith('.js'))!.path);
  const css = bundle.outputFiles.find((file) => file.path.endsWith('.css'))!.text;
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body><div id="root"></div><script type="module" src="${entryJs}"></script></body></html>`;

  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (files.has(pathname)) {
      res.writeHead(200, { 'Content-Type': pathname.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8' });
      res.end(files.get(pathname));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const page = await browser.newPage({ viewport: { width: 1360, height: 840 } });
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.setDefaultTimeout(8000);
  await page.goto(`http://127.0.0.1:${address.port}/`);
  try {
    await page.waitForSelector('.chat-turn .md');
  } catch (err) {
    const bodyText = await page.evaluate(() => document.body.innerText);
    assert.fail(`Page failed to render .chat-turn .md. pageErrors=${JSON.stringify(pageErrors)} body=${JSON.stringify(bodyText.slice(0, 500))} err=${String(err)}`);
  }

  // 1. Header side-question button is visible for AGC
  const headerBtn = page.locator('.chat-header-tool[data-tool="side_questions"]');
  await headerBtn.waitFor({ state: 'visible' });

  const selectAssistantText = async () => {
    await page.evaluate(() => {
      const target = document.querySelector('.chat-turn .md p');
      if (!target || !target.firstChild) throw new Error('missing assistant text node');
      const range = document.createRange();
      range.selectNodeContents(target);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
  };

  // 2. Select text -> floating popover with Quote & Side Question appears
  await selectAssistantText();
  const popover = page.locator('.quote-selection-popover');
  await popover.waitFor({ state: 'visible' });
  const buttons = popover.locator('.quote-selection-btn');
  assert.equal(await buttons.count(), 2);

  // 3. Click Quote -> inline quote token is inserted INSIDE .chat-input (equal to text, not a separate column)
  await buttons.nth(0).click();
  const chatInput = page.locator('.chat-composer .chat-input');
  const mainQuoteToken = chatInput.locator('.composer-quote-inline').first();
  await mainQuoteToken.waitFor({ state: 'visible' });
  const mainQuoteMark = mainQuoteToken.locator('.composer-quote-mark');
  assert.equal((await mainQuoteMark.textContent())?.trim(), '“');
  // A quote counts as typed content: data-empty is 0 (no placeholder), and Send is offered.
  assert.equal(await chatInput.getAttribute('data-empty'), '0');
  assert.equal(await chatInput.getAttribute('data-placeholder'), null);
  await page.locator('.chat-composer .chat-send').waitFor({ state: 'visible' });
  const quotePreview = mainQuoteToken.locator('.composer-quote-preview');
  await quotePreview.waitFor({ state: 'visible' });

  // A long quote must truncate inside the composer, never widen it past its column.
  const widths = await page.evaluate(() => {
    const composer = document.querySelector('.chat-composer') as HTMLElement;
    const box = composer.querySelector('.chat-composer-box') as HTMLElement;
    const token = composer.querySelector('.composer-quote-inline') as HTMLElement;
    const parent = composer.parentElement as HTMLElement;
    return {
      parent: parent.getBoundingClientRect().width,
      composer: composer.getBoundingClientRect().width,
      box: box.getBoundingClientRect().width,
      boxRight: box.getBoundingClientRect().right,
      tokenWidth: token.getBoundingClientRect().width,
      tokenRight: token.getBoundingClientRect().right,
      viewport: window.innerWidth,
    };
  });
  assert.ok(widths.box <= widths.composer + 1, `composer box overflowed: ${JSON.stringify(widths)}`);
  assert.ok(widths.composer <= widths.parent + 1, `composer overflowed its column: ${JSON.stringify(widths)}`);
  assert.ok(widths.tokenRight <= widths.boxRight + 1, `inline quote overflowed composer: ${JSON.stringify(widths)}`);
  assert.ok(widths.tokenWidth <= 422, `inline quote should stay compact: ${JSON.stringify(widths)}`);
  assert.ok(widths.boxRight <= widths.viewport, `composer exceeded viewport: ${JSON.stringify(widths)}`);

  // Click the inline quote -> floating portal peek card shows full text; Escape closes it; Remove deletes it.
  await mainQuoteToken.click();
  await page.locator('.composer-quote-peek .composer-quote-full').waitFor({ state: 'visible' });
  await page.keyboard.press('Escape');
  await page.locator('.composer-quote-peek').waitFor({ state: 'detached' });

  // Backspace right after the quote removes it atomically, and Ctrl+Z brings it right back!
  await chatInput.click();
  await page.keyboard.press('End');
  await page.keyboard.press('Backspace');
  assert.equal(await chatInput.locator('.composer-quote-inline').count(), 0);
  await page.keyboard.press('Control+z');
  assert.equal(await chatInput.locator('.composer-quote-inline').count(), 1);

  // Remove via peek card Remove button, then build a multi-line message with quotes inserted inline (Image 2 flow).
  await chatInput.locator('.composer-quote-inline').first().click();
  await page.locator('.composer-quote-peek .composer-quote-peek-remove').click();
  assert.equal(await chatInput.locator('.composer-quote-inline').count(), 0);

  // Type line 1 -> Shift+Enter -> type prefix -> insert quote -> Shift+Enter -> type middle -> insert SAME quote again -> Shift+Enter -> type suffix
  await chatInput.click();
  await page.keyboard.type('第一行完整宽度文字内容测试');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('前文引导 ');
  await selectAssistantText();
  await popover.waitFor({ state: 'visible' });
  await popover.locator('.quote-selection-btn').nth(0).click();
  assert.equal(await chatInput.locator('.composer-quote-inline').count(), 1);

  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('中段对比说明 ');
  await selectAssistantText();
  await popover.waitFor({ state: 'visible' });
  await popover.locator('.quote-selection-btn').nth(0).click();
  assert.equal(await chatInput.locator('.composer-quote-inline').count(), 2);

  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('最后一行回到最左边界对齐');

  // Verify full-width multiline layout: line 1 and line 4 start at the EXACT same left coordinate (no side-column indent bug!),
  // and each inline quote aligns vertically with the text on its own line!
  const layout = await page.evaluate(() => {
    const input = document.querySelector('.chat-composer .chat-input') as HTMLElement;
    const tokens = Array.from(input.querySelectorAll<HTMLElement>('.composer-quote-inline'));
    const textNodes: Text[] = [];
    for (const node of Array.from(input.childNodes)) {
      if (node.nodeType === Node.TEXT_NODE && (node.nodeValue ?? '').trim()) textNodes.push(node as Text);
    }
    const rectOfTextAt = (node: Text, index: number) => {
      const r = document.createRange();
      r.setStart(node, index);
      r.setEnd(node, Math.min(index + 1, node.length));
      return r.getBoundingClientRect();
    };
    const firstChar = rectOfTextAt(textNodes[0]!, 0);
    const secondLineChar = rectOfTextAt(textNodes[0]!, textNodes[0]!.nodeValue!.indexOf('前'));
    const lastNode = textNodes.at(-1)!;
    const lastLineChar = rectOfTextAt(lastNode, lastNode.nodeValue!.indexOf('最'));
    const q1 = tokens[0]!.getBoundingClientRect();
    const q2 = tokens[1]!.getBoundingClientRect();
    return {
      firstLeft: firstChar.left,
      secondLineLeft: secondLineChar.left,
      lastLineLeft: lastLineChar.left,
      secondLineTop: secondLineChar.top,
      q1Top: q1.top,
      q1Left: q1.left,
      q2Top: q2.top,
      lastLineTop: lastLineChar.top,
    };
  });
  assert.ok(
    Math.abs(layout.firstLeft - layout.lastLineLeft) <= 2,
    `multiline text must align at the full left edge, not stay indented: ${JSON.stringify(layout)}`,
  );
  assert.ok(
    Math.abs(layout.q1Top - layout.secondLineTop) <= 4,
    `inline quote 1 must share line 2 with its preceding text: ${JSON.stringify(layout)}`,
  );
  assert.ok(
    layout.q2Top > layout.q1Top + 14 && layout.lastLineTop > layout.q2Top + 14,
    `quotes and following line should flow cleanly across lines: ${JSON.stringify(layout)}`,
  );

  // Submit the multi-line interleaved quoted message in main conversation
  await page.keyboard.press('Enter');
  await page.locator('.msg-user-quote').first().waitFor({ state: 'visible' });
  assert.equal(await page.locator('.msg-user-flow .msg-user-quote').count(), 2);
  assert.equal(await page.locator('.msg-user-flow .msg-user-text-body').count(), 3);

  const sentMain = await page.evaluate(() =>
    (window as any).recordedRpcs.find((r: any) => r.method === 'conversations.send'),
  );
  assert.ok(sentMain, 'main conversations.send fired');
  assert.match(sentMain.params.text, /^第一行完整宽度文字内容测试\n前文引导\n\n> 正在从你本机运行中的 Antigravity 2\.0/);
  assert.match(sentMain.params.text, /\n\n中段对比说明\n\n> 正在从你本机运行中的 Antigravity 2\.0/);
  assert.match(sentMain.params.text, /最后一行回到最左边界对齐$/);

  // 3b. Inserting a quote at a saved caret in the MIDDLE of existing text splits the text cleanly.
  await chatInput.click();
  await page.keyboard.type('左右');
  await page.keyboard.press('ArrowLeft');
  await selectAssistantText();
  await popover.waitFor({ state: 'visible' });
  await popover.locator('.quote-selection-btn').nth(0).click();
  await page.keyboard.press('Enter');
  await page.waitForFunction(
    () => (window as any).recordedRpcs.filter((r: any) => r.method === 'conversations.send').length === 2,
  );
  const sentMid = await page.evaluate(() =>
    (window as any).recordedRpcs.filter((r: any) => r.method === 'conversations.send')[1],
  );
  assert.match(sentMid.params.text, /^左\n\n> 正在从你本机运行中的 Antigravity 2\.0[\s\S]*\n\n右$/);

  // 4. Select text again -> click Side Question -> right-side panel opens with prefilled inline “ quote
  await selectAssistantText();
  await popover.waitFor({ state: 'visible' });
  await popover.locator('.quote-selection-btn').nth(1).click();

  const sqPane = page.locator('.task-browser-panel[data-active-tool="side_questions"] .sq-pane');
  await sqPane.waitFor({ state: 'visible' });
  const sqInput = sqPane.locator('.sq-input');
  const sqQuoteMark = sqInput.locator('.composer-quote-mark');
  await sqQuoteMark.waitFor({ state: 'visible' });
  assert.equal((await sqQuoteMark.textContent())?.trim(), '“');
  assert.equal(await sqInput.getAttribute('data-empty'), '0');
  assert.equal(await sqInput.getAttribute('data-placeholder'), null);

  // Type and send inside Side Question pane (typing at caret right after the prefilled inline quote)
  await sqInput.click();
  await page.keyboard.press('End');
  await page.keyboard.type(' 这里为什么这样设计？');
  await page.keyboard.press('Enter');
  await sqPane.locator('.sq-turn .md').waitFor({ state: 'visible' });
  const sqReply = await sqPane.locator('.sq-turn .md').textContent();
  assert.match(sqReply ?? '', /这是独立旁路回复，不计入主上下文。/);

  // Verify source_role was captured accurately from TurnTimeline assistant output
  const createdSqRpc = await page.evaluate(() =>
    (window as any).recordedRpcs.find((r: any) => r.method === 'conversations.side_questions.create'),
  );
  assert.equal(createdSqRpc?.params?.source_role, 'assistant');
  assert.equal(createdSqRpc?.params?.source_turn_id, 'turn-1');

  // Ensure main conversations.send was NOT called an extra time
  const mainSendCount = await page.evaluate(() =>
    (window as any).recordedRpcs.filter((r: any) => r.method === 'conversations.send').length,
  );
  assert.equal(mainSendCount, 2);

  // 4b. Closing the last persisted side-question tab deletes it, clears the badge, and collapses the panel directly (never respawns a fresh draft).
  await sqPane.locator('.task-browser-pill .task-browser-tab-close').first().click();
  await sqPane.waitFor({ state: 'detached' });
  assert.equal(await headerBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(await headerBtn.locator('.chat-header-tool-count').count(), 0);
  const deleteRpcCount = await page.evaluate(() =>
    (window as any).recordedRpcs.filter((r: any) => r.method === 'conversations.side_questions.delete').length,
  );
  assert.equal(deleteRpcCount, 1);

  // 4c. Reopening an empty side-question panel creates one fresh draft; closing its X closes the panel directly instead of refreshing a new draft.
  await headerBtn.click();
  await sqPane.waitFor({ state: 'visible' });
  await sqPane.locator('.task-browser-pill').first().waitFor({ state: 'visible' });
  assert.equal(await sqPane.locator('.task-browser-pill').count(), 1);
  assert.equal(await sqPane.locator('.sq-input .composer-quote-inline').count(), 0);

  // Adding a second draft and closing one keeps the panel open; closing the last remaining tab closes the panel.
  await sqPane.locator('.sq-head-add').click();
  assert.equal(await sqPane.locator('.task-browser-pill').count(), 2);
  await sqPane.locator('.task-browser-pill .task-browser-tab-close').first().click();
  assert.equal(await sqPane.locator('.task-browser-pill').count(), 1);
  await sqPane.locator('.task-browser-pill .task-browser-tab-close').first().click();
  await sqPane.waitFor({ state: 'detached' });
  assert.equal(await headerBtn.getAttribute('aria-expanded'), 'false');

  // Closing a quoted draft opened from selection does not replay the old quote when reopening via header button.
  await selectAssistantText();
  await popover.waitFor({ state: 'visible' });
  await popover.locator('.quote-selection-btn').nth(1).click();
  await sqPane.waitFor({ state: 'visible' });
  await sqPane.locator('.sq-input .composer-quote-inline').first().waitFor({ state: 'visible' });
  await sqPane.locator('.task-browser-pill .task-browser-tab-close').first().click();
  await sqPane.waitFor({ state: 'detached' });
  await headerBtn.click();
  await sqPane.waitFor({ state: 'visible' });
  await sqPane.locator('.task-browser-pill').first().waitFor({ state: 'visible' });
  assert.equal(await sqPane.locator('.sq-input .composer-quote-inline').count(), 0);
  await sqPane.locator('.task-browser-pill .task-browser-tab-close').first().click();
  await sqPane.waitFor({ state: 'detached' });

  // 5. Switch to Claude, Codex, DeepSeek (dsh) and Qoder -> inline Quote, Side Question right panel, and /btw are all enabled!
  for (const provider of ['claude', 'codex', 'dsh', 'qoder'] as const) {
    await page.evaluate((p) => (window as any).mountProvider(p), provider);
    await page.waitForSelector('.chat-turn .md');
    await page.locator('.chat-header-tool[data-tool="side_questions"]').waitFor({ state: 'visible' });
    assert.equal(
      await page.locator('.chat-composer .chat-input.composer-rich-input').count(),
      1,
      `${provider} should render InlineQuoteInput`,
    );

    // Selection popover shows Quote + Side Question
    await selectAssistantText();
    await popover.waitFor({ state: 'visible' });
    assert.equal(await popover.locator('.quote-selection-btn').count(), 2, `${provider} popover buttons`);

    // Quote inserts inline token inside composer, Backspace removes it, and /btw slash command appears
    await popover.locator('.quote-selection-btn').nth(0).click();
    const providerInput = page.locator('.chat-composer .chat-input');
    await providerInput.locator('.composer-quote-inline').first().waitFor({ state: 'visible' });
    await providerInput.click();
    await page.keyboard.press('End');
    await page.keyboard.press('Backspace');
    assert.equal(await providerInput.locator('.composer-quote-inline').count(), 0, `${provider} Backspace removes quote`);

    await page.keyboard.type('/bt');
    const btwItem = page.locator('.chat-slash-menu [role="option"]', { hasText: '/btw' });
    await btwItem.waitFor({ state: 'visible' });
    await page.keyboard.press('Escape');
    await page.keyboard.press('Control+a');
    await page.keyboard.press('Backspace');

    // Side Question opens right panel with prefilled inline quote and non-AGC-hardcoded labels
    await selectAssistantText();
    await popover.waitFor({ state: 'visible' });
    await popover.locator('.quote-selection-btn').nth(1).click();
    const providerSqPane = page.locator('.task-browser-panel[data-active-tool="side_questions"] .sq-pane');
    await providerSqPane.waitFor({ state: 'visible' });
    await providerSqPane.locator('.sq-input .composer-quote-inline').first().waitFor({ state: 'visible' });
    const paneText = (await providerSqPane.textContent()) ?? '';
    assert.doesNotMatch(paneText, /\(AGC\)|（AGC）/, `${provider} side-question pane must not hardcode AGC label`);
  }
});
