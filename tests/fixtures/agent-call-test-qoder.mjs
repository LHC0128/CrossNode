// Synthetic ACP peer only. Never contacts a model or provider.
import { createInterface } from 'node:readline';

const mode = process.env.AGENT_TEST_FIXTURE_MODE ?? 'success';
const sessionId = 'qoder-native';
const NONCE_LABEL = 'CROSSNODE_CONNECTION_TEST_NONCE=';
let promptId;

const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
const update = (value) => send({ method: 'session/update', params: { sessionId, update: value } });
/** The prompt repeats the label in its instruction, so only the last occurrence carries the nonce. */
const replyFor = (params) => {
  const text = params?.prompt?.[0]?.text ?? '';
  const at = text.lastIndexOf(NONCE_LABEL);
  return at < 0 ? '' : text.slice(at + NONCE_LABEL.length).trim();
};

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') {
    send({
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'qoder-cli-cn', version: mode === 'old-version' ? '1.1.106' : '1.1.107' },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { fork: {} },
          promptCapabilities: { image: true },
          _meta: { qoder: { promptQueueing: true } },
        },
      },
    });
  } else if (method === 'session/new') {
    send({
      id,
      result: {
        sessionId,
        modes: {
          availableModes: [{ id: 'default' }, { id: 'acceptEdits' }, { id: 'yolo' }],
          currentModeId: 'default',
        },
        configOptions: [],
      },
    });
  } else if (method === 'session/set_mode') {
    send({ id, result: {} });
  } else if (method === 'session/prompt') {
    promptId = id;
    if (mode === 'tool-call') {
      // Keep the turn open: the runner must abort on its own and cancel this prompt.
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'tool-1',
        status: 'pending',
        kind: 'other',
        title: 'mcp_call',
        rawInput: { toolName: 'mcp__crossnode__workspace_info' },
        _meta: { qoder: { toolName: 'mcp_call' } },
      });
      return;
    }
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: replyFor(params) } });
    send({ id, result: { stopReason: 'end_turn' } });
  } else if (method === 'session/cancel') {
    if (promptId === undefined) return;
    send({ id: promptId, result: { stopReason: 'cancelled' } });
    promptId = undefined;
  } else if (id !== undefined) {
    send({ id, error: { code: -32601, message: 'Method not found.' } });
  }
});

// The runtime waits for this process to exit, so a closed stdin ends it immediately.
let exiting = false;
const exit = () => {
  if (exiting) return;
  exiting = true;
  process.stdout.write('', () => process.exit(0));
};
process.stdout.on('error', () => {});
process.stdin.on('end', exit);
process.stdin.on('close', exit);
rl.on('close', exit);
