import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { normalizeSystemMessages, turn } from './core/messages.js';
import { createProvider, type ProviderDependencies } from './core/provider.js';
import { readJson } from './http/body.js';
import { ApiError, badRequest, sdkError, unauthorized } from './http/errors.js';
import { openSse, sendError, sendJson, writeSse } from './http/respond.js';
import { validateMessagesRequest } from './validation/messages.js';
import releasePackage from '../package.json' with { type:'json' };
import type { ContentBlock } from './types/wire.js';

function tokenMatches(actual: string | undefined, expected: Buffer) {
  if (!actual) return false;
  const value = Buffer.from(actual);
  return value.length === expected.length && timingSafeEqual(value, expected);
}

type Stream = ReturnType<typeof turn>;
async function sendTurn(events: Stream, stream: boolean, response: ServerResponse) {
  const id = 'msg_' + randomUUID().replaceAll('-', '');
  let message: Record<string,unknown> = {};
  const content: ContentBlock[] = [];
  const inputs = new Map<number,string>();
  for await (const ev of events) {
    const { type } = ev;
    if (type === 'message_start') {
      message = { ...(ev.message as object), id };
      if (stream) openSse(response);
    }
    if (stream) {
      writeSse(response, type, type === 'message_start' ? { ...ev, message } : ev);
      continue;
    }
    const index = ev.index as number;
    if (type === 'content_block_start') content[index] = { ...(ev.content_block as ContentBlock) };
    if (type === 'content_block_delta') {
      const target = content[index];
      const delta = ev.delta as Record<string, string>;
      if (delta.type === 'text_delta') target.text = (target.text ?? '') + delta.text;
      if (delta.type === 'thinking_delta') target.thinking = (target.thinking ?? '') + delta.thinking;
      if (delta.type === 'signature_delta') target.signature = (target.signature ?? '') + delta.signature;
      if (delta.type === 'input_json_delta') inputs.set(index, (inputs.get(index) ?? '') + delta.partial_json);
    }
    if (type === 'content_block_stop' && inputs.has(index)) {
      content[index].input = JSON.parse(inputs.get(index)!);
    }
    if (type === 'message_delta') {
      Object.assign(message, ev.delta);
      message.usage = { ...(message.usage as object), ...(ev.usage as object) };
    }
  }
  if (stream) response.end();
  else sendJson(response, 200, { ...message, content });
}

const connectionTool = 'desirecore_provider_connection';
const actionTool = 'desirecore_provider_action';
const tools = [
  { name:connectionTool, description:'读取本机 Claude Code 订阅和模型状态', inputSchema:{ type:'object', properties:{} } },
  { name:actionTool, description:'刷新或选择 Claude Code 登录来源', inputSchema:{
    type:'object', required:['id'], properties:{
      id:{ enum:['refresh','select-source'], description:'要执行的操作' },
      value:{ type:'string', description:'select-source 所选择的来源 ID' },
    },
  } },
];

export async function startPlugin(dependencies: ProviderDependencies = {}) {
  const token = randomBytes(32).toString('hex');
  const secret = Buffer.from(token);
  const calls = new Set<AbortController>();
  const server = createServer(async (req, res) => {
    let controller: AbortController | undefined;
    try {
      const key = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : undefined;
      if (!tokenMatches(key, secret) && !tokenMatches(req.headers.authorization?.replace(/^Bearer /i, ''), secret)) {
        throw unauthorized('本机插件连接凭据无效。');
      }
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      if (req.method === 'GET' && path === '/v1/models') {
        const { active } = await provider.current();
        if (!active?.status.loggedIn) throw unauthorized('请登录所选的 Claude Code 环境。');
        const models = await provider.inventory(active);
        return sendJson(res, 200, { data:models.map(model => ({ type:'model', id:model.id, display_name:model.name })), has_more:false });
      }
      if (req.method !== 'POST' || path !== '/v1/messages') throw new ApiError(404, 'not_found_error', '接口不存在。');
      const body = validateMessagesRequest(normalizeSystemMessages(await readJson(req)));
      if (calls.size >= 4) throw new ApiError(429, 'rate_limit_error', 'Claude Code 并发达到上限。', 2);
      const requestController = new AbortController();
      controller = requestController;
      calls.add(controller);
      res.once('close', () => requestController.abort());
      const { active } = await provider.current();
      if (!active?.status.loggedIn) throw unauthorized('请登录所选的 Claude Code 环境。');
      const model = (await provider.inventory(active)).find(model => model.id === body.model);
      if (!model) {
        throw badRequest('所选 Claude Code 登录未报告此模型。');
      }
      await sendTurn(turn(body, active.env, active.source.configDir, controller.signal, model), !!body.stream, res);
    } catch (error) {
      if (res.destroyed) return;
      const api = sdkError(error);
      if (!res.headersSent) sendError(res, api);
      else {
        writeSse(res, 'error', { type:'error', error:{ type:api.errorType, message:api.message } });
        res.end();
      }
    } finally {
      if (controller) calls.delete(controller);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as { port:number };
  const provider = createProvider({ baseUrl:'http://127.0.0.1:' + address.port, auth:{ type:'bearer', token } }, dependencies);
  const stop = () => {
    for (const call of calls) call.abort();
    server.closeAllConnections();
    server.close();
  };
  return { provider, stop };
}

export async function runResident(dependencies: ProviderDependencies = {}) {
  const { provider, stop } = await startPlugin(dependencies);
  const input = createInterface({ input:process.stdin });
  const send = (id:unknown, result:unknown) => process.stdout.write(JSON.stringify({ jsonrpc:'2.0', id, result }) + '\n');
  input.on('line', async (line) => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    const { id, method, params } = message;
    if (id === undefined) return;
    if (method === 'initialize') return send(id, {
      protocolVersion:params.protocolVersion, capabilities:{ tools:{} }, serverInfo:{ name:'claude-subscription', version:releasePackage.version },
    });
    if (method === 'tools/list') return send(id, { tools });
    if (method === 'ping') return send(id, {});
    if (method !== 'tools/call') {
      process.stdout.write(JSON.stringify({ jsonrpc:'2.0', id, error:{ code:-32601, message:'Method not found' } }) + '\n');
      return;
    }
    try {
      const result = params?.name === connectionTool ? await provider.document()
        : params?.name === actionTool ? await provider.action(params.arguments ?? {}) : null;
      if (!result) throw new Error('Unknown management tool');
      send(id, { content:[{ type:'text', text:JSON.stringify(result) }] });
    } catch {
      send(id, { isError:true, content:[{ type:'text', text:JSON.stringify({
        error:{ code:'claude_provider_error', message:'Claude 订阅状态暂时无法读取或更新，请重新检测。' },
      }) }] });
    }
  });
  input.once('close', stop);
  for (const signal of ['SIGTERM','SIGINT'] as const) process.once(signal, () => { input.close(); stop(); });
}
