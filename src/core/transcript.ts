/**
 * 请求即状态：把一次无状态 Messages 请求规划成 Claude CLI 会话文件（ADR-161 D1 步骤 1–4 的纯函数部分）。
 *
 * 本模块只做规划，不读写文件。规范性算法见 ADR-161 D1，这里逐条实现：
 *
 * 1. 切分：`tail` = 最后一条 assistant 之后的全部 user 消息；`history` = 其余部分。
 *    没有 assistant 时是 fresh 请求（不写文件、不 resume），但 tail 仍要合并。
 * 2. 结构归一只做三件事，不改写任何块的内容：
 *    - history 内相邻同角色消息合并（按顺序拼接 content，不插入分隔字符）；tail 合并为一条 user prompt；
 *    - 每条 user（history 与 tail 一视同仁）内 tool_result 块排最前，其余块保持相对顺序——
 *      Messages API 要求如此，只重排 tail 会让本轮被接受的请求在下一轮作为 history 时 400；
 *    - history 中 assistant 的 tool_use.name 加上工具桥前缀 `mcp__desirecore__`。
 * 3. 末条 history assistant 含 tool_use 时，追加一条占位 tool_result 条目，
 *    并令 resumeSessionAt 指向该 assistant——CLI 恢复时会丢掉未配对的 tool_use（ADR-161 F3）。
 * 4. 条目字段取值固定，uuid / 时钟 / message id 由调用方注入，测试可确定。
 *
 * CLI 会话文件格式不是 SDK 公开契约；任何对本模块输出形状的修改都必须同步
 * `transcript-golden-cases.json`，并由原生冒烟（三个必跑目标）用真实 CLI 验证。
 */
import { addPrefix as addToolPrefix } from './tools.js';
import type { ContentBlock as AnthropicContentBlock, AnthropicMessage } from '../types/wire.js';

/** 占位 tool_result 的固定文本：它只让 CLI 认为 tool_use 已配对，随后被 resumeSessionAt 截掉，永不发往上游。 */
export const CLAUDE_SDK_TRANSCRIPT_PLACEHOLDER_RESULT = 'DesireCore transcript placeholder; replaced by the request tail.'

/** CLI 会话文件中的一行。字段集合固定为 ADR-161 D1 步骤 4 列出的键。 */
export interface ClaudeSdkTranscriptEntry {
  type: 'user' | 'assistant'
  uuid: string
  parentUuid: string | null
  timestamp: string
  sessionId: string
  cwd: string
  version: string
  isSidechain: false
  userType: 'external'
  entrypoint: 'sdk-ts'
  message: Record<string, unknown>
}

export interface ClaudeSdkTranscriptPlanInput {
  messages: AnthropicMessage[]
  /** 本次请求模型；写进 assistant 条目的 message.model（CLI 不外发该值） */
  model: string
  sessionId: string
  cwd: string
  /** SDK 包内置 CLI 的版本号 */
  cliVersion: string
  newUuid: () => string
  newMessageId: () => string
  now: () => Date
}

export type ClaudeSdkTranscriptPlan =
  | {
    ok: true
    /** true：没有 assistant 历史，不写文件、不 resume */
    fresh: boolean
    entries: ClaudeSdkTranscriptEntry[]
    resumeSessionAt?: string
    /** 合并后的 tail，作为本轮唯一的 SDK 输入消息 */
    prompt: AnthropicMessage
  }
  | { ok: false; error: string }

function toBlocks(content: string | AnthropicContentBlock[]): AnthropicContentBlock[] {
  return typeof content === 'string' ? [{ type: 'text', text: content }] : content
}

/** 相邻同角色消息合并；单条消息保持原 content 形态（字符串不转数组）。 */
function mergeAdjacentSameRole(messages: AnthropicMessage[]): AnthropicMessage[] {
  const merged: AnthropicMessage[] = []
  for (const message of messages) {
    const last = merged[merged.length - 1]
    if (last && last.role === message.role) {
      merged[merged.length - 1] = {
        role: last.role,
        content: [...toBlocks(last.content), ...toBlocks(message.content)],
      }
    } else {
      merged.push(message)
    }
  }
  return merged
}

/** user 消息内 tool_result 块排最前，其余块保持相对顺序；已满足时原样返回（字符串 content 不转数组）。 */
function orderToolResultsFirst(message: AnthropicMessage): AnthropicMessage {
  if (typeof message.content === 'string') return message
  const firstNonResult = message.content.findIndex((block) => block.type !== 'tool_result')
  const resultAfterOther = firstNonResult >= 0
    && message.content.slice(firstNonResult).some((block) => block.type === 'tool_result')
  if (!resultAfterOther) return message
  return {
    role: message.role,
    content: [
      ...message.content.filter((block) => block.type === 'tool_result'),
      ...message.content.filter((block) => block.type !== 'tool_result'),
    ],
  }
}

/** tail 合并为一条 user，再按 tool_result 优先排序。单条消息保持原 content 形态。 */
function mergeTail(tail: AnthropicMessage[]): AnthropicMessage {
  const merged = tail.length === 1
    ? tail[0]
    : { role: 'user' as const, content: tail.flatMap((message) => toBlocks(message.content)) }
  return orderToolResultsFirst(merged)
}

function prefixToolUseNames(content: string | AnthropicContentBlock[]): string | AnthropicContentBlock[] {
  if (typeof content === 'string') return content
  return content.map((block) =>
    block.type === 'tool_use' && typeof block.name === 'string'
      ? { ...block, name: addToolPrefix(block.name) }
      : block)
}

export function planClaudeSdkTranscript(input: ClaudeSdkTranscriptPlanInput): ClaudeSdkTranscriptPlan {
  const { messages } = input
  if (!Array.isArray(messages) || messages.length === 0) {
    return { ok: false, error: 'messages must be a non-empty array for the Claude Agent SDK backend' }
  }
  let lastAssistant = -1
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index].role === 'assistant') {
      lastAssistant = index
      break
    }
  }
  const tail = messages.slice(lastAssistant + 1)
  if (tail.length === 0) {
    return {
      ok: false,
      error: 'Claude Agent SDK cannot preserve an Anthropic assistant prefill; use an API-key Anthropic provider',
    }
  }
  const prompt = mergeTail(tail)
  if (lastAssistant < 0) return { ok: true, fresh: true, entries: [], prompt }

  const history = mergeAdjacentSameRole(messages.slice(0, lastAssistant + 1))
  const entries: ClaudeSdkTranscriptEntry[] = []
  let parentUuid: string | null = null
  const append = (type: 'user' | 'assistant', message: Record<string, unknown>): ClaudeSdkTranscriptEntry => {
    const entry: ClaudeSdkTranscriptEntry = {
      type,
      uuid: input.newUuid(),
      parentUuid,
      timestamp: input.now().toISOString(),
      sessionId: input.sessionId,
      cwd: input.cwd,
      version: input.cliVersion,
      isSidechain: false,
      userType: 'external',
      entrypoint: 'sdk-ts',
      message,
    }
    entries.push(entry)
    parentUuid = entry.uuid
    return entry
  }

  let lastAssistantEntry: ClaudeSdkTranscriptEntry | undefined
  let lastAssistantToolUseIds: string[] = []
  for (const message of history) {
    if (message.role === 'user') {
      append('user', { role: 'user', content: orderToolResultsFirst(message).content })
      continue
    }
    const content = prefixToolUseNames(message.content)
    const toolUseIds = toBlocks(content)
      .filter((block) => block.type === 'tool_use' && typeof block.id === 'string')
      .map((block) => block.id as string)
    lastAssistantEntry = append('assistant', {
      id: input.newMessageId(),
      type: 'message',
      role: 'assistant',
      model: input.model,
      content,
      stop_reason: toolUseIds.length > 0 ? 'tool_use' : 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    })
    lastAssistantToolUseIds = toolUseIds
  }

  if (lastAssistantEntry && lastAssistantToolUseIds.length > 0) {
    append('user', {
      role: 'user',
      content: lastAssistantToolUseIds.map((id) => ({
        type: 'tool_result',
        tool_use_id: id,
        content: CLAUDE_SDK_TRANSCRIPT_PLACEHOLDER_RESULT,
        is_error: true,
      })),
    })
    return { ok: true, fresh: false, entries, resumeSessionAt: lastAssistantEntry.uuid, prompt }
  }
  return { ok: true, fresh: false, entries, prompt }
}
