import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { query, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { badRequest, sdkError } from '../http/errors.js';
import { asBlocks, type ContentBlock, type MessagesRequest } from '../types/wire.js';
import { CLAUDE_CODE_VERSION, executionOptions, type ModelRow } from './cli.js';
import { planClaudeSdkTranscript } from './transcript.js';
import { addPrefix, BRIDGE, buildBridge, deferHook, isBridgeTool, stripPrefix } from './tools.js';

type WireMessage = { role: 'user' | 'assistant' | 'system'; content: string | ContentBlock[] };

export function normalizeSystemMessages(body: unknown): unknown {
  if (!body || typeof body !== 'object' || !('messages' in body) || !Array.isArray(body.messages)) return body;
  return {
    ...body,
    messages: body.messages.filter((message) => {
      if (message?.role !== 'system') return true;
      if (typeof message.content === 'string') return message.content.trim().length > 0;
      return !Array.isArray(message.content) || message.content.some(block =>
        block?.type !== 'text' || typeof block.text !== 'string' || block.text.trim().length > 0);
    }),
  };
}

function requestMessages(req: MessagesRequest): WireMessage[] {
  return (req.messages as WireMessage[]).map((message) => {
    const blocks = asBlocks(message.content);
    if (message.role === 'system') {
      if (blocks.some(block => block.type !== 'text' || typeof block.text !== 'string')) {
        throw badRequest('行内系统消息只能包含文本。');
      }
      return { role: 'system', content: blocks };
    }
    const content = blocks.map(block => message.role === 'assistant' && block.type === 'tool_use' && block.name
      ? { ...block, name: addPrefix(block.name) } : block);
    return { role: message.role, content: message.role === 'user'
      ? [...content.filter(block => block.type === 'tool_result'), ...content.filter(block => block.type !== 'tool_result')]
      : content };
  });
}

function bridgeTools(req: MessagesRequest) {
  return req.tools?.length ? {
    mcpServers: { [BRIDGE]: buildBridge(req.tools) },
    allowedTools: req.tools.map(tool => addPrefix(tool.name)),
    hooks: deferHook,
  } : { allowedTools: [] };
}

function reasoningWire(req: MessagesRequest, profile?: ModelRow): Pick<MessagesRequest, 'thinking' | 'output_config'> {
  if (req.thinking?.type === 'disabled') return { thinking:req.thinking };
  let thinking = req.thinking;
  let effort = req.output_config?.effort;
  if (thinking?.type === 'enabled' && profile?.adaptiveThinking) {
    const budget = thinking.budget_tokens;
    effort ??= budget === undefined ? undefined
      : budget < 8192 ? 'low' : budget < 16384 ? 'medium' : budget < 32768 ? 'high' : 'xhigh';
    thinking = { type:'adaptive', ...(thinking.display ? { display:thinking.display } : {}) };
  }
  if (effort && profile?.supportedEfforts?.length && !profile.supportedEfforts.includes(effort)) {
    throw badRequest('所选 Claude 模型不支持请求的思考强度。');
  }
  return { thinking, output_config:effort ? { effort } : undefined };
}

type Event = { type: string; [key: string]: unknown };
export async function* turn(req: MessagesRequest, env: Record<string, string>, configDir: string, signal: AbortSignal, profile?: ModelRow): AsyncGenerator<Event> {
  const wire = requestMessages(req);
  const model = req.model;
  if (!model) throw badRequest('需要模型 ID。');
  const sdkMessages = req.messages.filter(message => (message.role as string) !== 'system');
  if (!sdkMessages.length) throw badRequest('需要用户消息。');

  // The same native login/config directory is frozen until this query is closed.
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'dc-claude-')));
  const projectKey = cwd.replace(/[^a-z0-9]/gi, '-');
  const project = join(configDir, 'projects', projectKey);
  let ownedProject = false;
  const controller = new AbortController();
  const cancel = () => controller.abort(signal.reason);
  signal.addEventListener('abort', cancel, { once: true });
  if (signal.aborted) cancel();
  const timer = setTimeout(() => controller.abort(new Error('Claude Code timeout')), 180000);
  try {
    if (projectKey.length > 200) throw badRequest('Claude Code 临时目录路径过长。');
    const sessionId = randomUUID();
    const plan = planClaudeSdkTranscript({ messages:sdkMessages, model, sessionId, cwd, cliVersion:CLAUDE_CODE_VERSION,
      newUuid: randomUUID, newMessageId: () => 'msg_' + randomUUID().replaceAll('-', ''), now: () => new Date() });
    if (!plan.ok) throw badRequest(plan.error);
    if (!plan.fresh) {
      await mkdir(join(configDir, 'projects'), { recursive:true, mode:0o700 });
      await mkdir(project, { mode:0o700 });
      ownedProject = true;
      await writeFile(join(project, sessionId + '.jsonl'), plan.entries.map(entry => JSON.stringify(entry)).join('\n') + '\n',
        { flag:'wx', mode:0o600 });
    }
    const { settings, ...base } = executionOptions();
    const settingsPath = join(cwd, 'settings.json');
    const { thinking, output_config: output } = reasoningWire(req, profile);
    // The settings file avoids argv size limits. Preserve native Anthropic blocks
    // such as inline system, thinking and signature in the original wire order.
    await writeFile(settingsPath, JSON.stringify({
      ...settings,
      env: { CLAUDE_CODE_EXTRA_BODY: JSON.stringify({
        messages:wire,
        ...(req.max_tokens ? { max_tokens:req.max_tokens } : {}),
        ...(thinking ? { thinking } : {}),
        ...(output ? { output_config:output } : {}),
      }) },
    }), { flag:'wx', mode:0o600 });
    const topLevelSystem = typeof req.system === 'string' ? req.system : req.system?.map(block => block.text).filter(Boolean).join('\n\n');
    const promptContent = plan.prompt.content as SDKUserMessage['message']['content'];
    const prompt = (async function* () {
      yield { type:'user', session_id:sessionId, parent_tool_use_id:null, message:{ role:'user', content:promptContent } } as SDKUserMessage;
    })();
    const runtime = query({
      prompt,
      options: {
        ...base, ...bridgeTools(req),
        cwd, model, systemPrompt:topLevelSystem, settings:settingsPath,
        ...(output?.effort ? { effort:output.effort } : {}),
        env: {
          ...env, CLAUDE_CODE_MAX_RETRIES:'0', CLAUDE_CODE_DISABLE_AUTO_MEMORY:'1', CLAUDE_CODE_DISABLE_CLAUDE_MDS:'1',
          ENABLE_TOOL_SEARCH:'false',
          CLAUDE_CODE_EXTRA_BODY:'{"messages":[],"system":[],"tools":[],"max_tokens":0}',
        },
        ...(plan.fresh ? {} : { resume:sessionId, resumeSessionAt:plan.resumeSessionAt }),
        includePartialMessages:true, abortController:controller,
      },
    });
    let started = false;
    let ended = false;
    let toolCall = false;
    let stop: Event | undefined;
    try {
      for await (const message of runtime) {
        if (message.type === 'assistant' && message.error) throw sdkError(message.error);
        if (message.type === 'result') {
          const expectedToolStop = toolCall && (message.terminal_reason === 'tool_deferred' || message.subtype === 'error_max_turns');
          if (message.subtype !== 'success' && !expectedToolStop) {
            throw sdkError('errors' in message ? message.errors.join(' ') : message.subtype);
          }
          ended = !controller.signal.aborted;
          if (expectedToolStop && stop) stop = { ...stop, delta:{ ...(stop.delta as object), stop_reason:'tool_use' } };
          continue;
        }
        if (message.type !== 'stream_event') continue;
        const event = message.event as unknown as Event;
        if (event.type === 'message_start') {
          if (started) throw new Error('multiple model messages in one SDK turn');
          started = true;
        }
        if (!started) throw new Error('model stream did not start with message_start');
        if (event.type === 'content_block_start') {
          const block = event.content_block as ContentBlock;
          if (block.type === 'tool_use') {
            if (!isBridgeTool(block.name ?? '')) throw new Error('unexpected native tool');
            toolCall = true;
            yield { ...event, content_block:{ ...block, name:stripPrefix(block.name ?? '') } };
            continue;
          }
        }
        if (event.type === 'message_delta') {
          stop = event;
          continue;
        }
        if (event.type !== 'message_stop') yield event;
      }
    } finally {
      runtime.close();
    }
    if (!started || !ended || !stop) throw sdkError(controller.signal.reason ?? 'no terminal result');
    yield stop;
    yield { type:'message_stop' };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
    if (ownedProject) await rm(project, { recursive:true, force:true, maxRetries:3 }).catch(() => {
      process.stderr.write('Claude subscription could not clean its temporary transcript.\n');
    });
    await rm(cwd, { recursive:true, force:true, maxRetries:3 }).catch(() => {});
  }
}
