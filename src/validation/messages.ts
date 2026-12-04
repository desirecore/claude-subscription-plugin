import { badRequest } from '../http/errors.js';
import { effortLevels, type Effort, type MessagesRequest } from '../types/wire.js';
import {
  assertNoDuplicates,
  assertNonEmptyArray,
  assertObject,
  assertOptionalBoolean,
  assertOptionalPositiveInt,
  assertOptionalString,
  assertPattern,
} from './assert.js';

/**
 * Tool names are routed as `mcp__bridge__<name>`, so they must survive that
 * concatenation without becoming ambiguous.
 */
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;

const ROLES = new Set(['user', 'assistant', 'system']);

function validateMessages(value: unknown): void {
  const messages = assertNonEmptyArray(value, 'messages');

  messages.forEach((raw, i) => {
    const m = assertObject(raw, `messages.${i}`);
    if (typeof m.role !== 'string' || !ROLES.has(m.role)) {
      throw badRequest(`messages.${i}.role: must be "user" or "assistant"`);
    }
    if (typeof m.content !== 'string' && !Array.isArray(m.content)) {
      throw badRequest(`messages.${i}.content: must be a string or an array of content blocks`);
    }
    if (Array.isArray(m.content)) {
      m.content.forEach((item, index) => {
        const block = assertObject(item, 'messages.' + i + '.content.' + index);
        if (typeof block.type !== 'string') throw badRequest('消息块需要 type。');
      });
    }
  });
}

function validateTools(value: unknown): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) throw badRequest('tools: must be an array');

  const names = value.map((raw, i) => {
    const tool = assertObject(raw, `tools.${i}`);
    if (typeof tool.name !== 'string' || tool.name.length === 0) {
      throw badRequest(`tools.${i}.name: required, must be a string`);
    }
    assertPattern(tool.name, TOOL_NAME, `tools.${i}.name`);
    assertOptionalString(tool.description, `tools.${i}.description`);
    return tool.name;
  });

  assertNoDuplicates(names, 'tools');
}


/**
 * Generation controls the harness does not expose.
 *
 * The Agent SDK offers no way to set sampling or output limits — `maxOutputTokens`
 * and `maxTokens` in its types are reporting fields, not inputs — so a request
 * carrying these would be answered as though they had been applied. Measured:
 * `max_tokens: 16` returned 452 output tokens, and `stop_sequences: ["STOP"]`
 * came back with STOP still in the text.
 *
 * Refused rather than dropped, for the same reason `count_tokens` returns 501:
 * a caller that sets a bound and is quietly given something else is worse off
 * than one told plainly that the bound is unavailable.
 *
 * `max_tokens` is deliberately absent — the Messages API requires it, so
 * rejecting it would turn away every conforming client. It is documented as
 * unenforced instead.
 */
const UNSUPPORTED: Array<[string, string]> = [
  ['temperature', 'sampling is fixed by the harness'],
  ['top_p', 'sampling is fixed by the harness'],
  ['top_k', 'sampling is fixed by the harness'],
  ['stop_sequences', 'the harness ends turns on its own'],
];

function assertNoUnsupported(req: Record<string, unknown>): void {
  for (const [field, why] of UNSUPPORTED) {
    if (req[field] !== undefined) {
      throw badRequest(
        `${field}: not supported by this service — ${why}. ` +
          'Remove it, or call api.anthropic.com directly if you need it.',
      );
    }
  }
}

/** Validates and narrows a `/v1/messages` body. */
export function validateMessagesRequest(body: unknown): MessagesRequest {
  const req = assertObject(body, 'body');

  assertNoUnsupported(req);
  validateMessages(req.messages);
  validateTools(req.tools);
  assertOptionalString(req.model, 'model');
  assertOptionalBoolean(req.stream, 'stream');
  assertOptionalPositiveInt(req.max_tokens, 'max_tokens');

  if (req.thinking !== undefined) {
    const thinking = assertObject(req.thinking, 'thinking');
    if (thinking.type !== 'adaptive' && thinking.type !== 'disabled' && thinking.type !== 'enabled') {
      throw badRequest('thinking.type: must be adaptive, disabled, or enabled');
    }
    assertOptionalPositiveInt(thinking.budget_tokens, 'thinking.budget_tokens');
    if (thinking.budget_tokens !== undefined && thinking.type !== 'enabled') {
      throw badRequest('thinking.budget_tokens requires enabled thinking');
    }
    if (thinking.display !== undefined && thinking.display !== 'summarized' && thinking.display !== 'omitted') {
      throw badRequest('thinking.display must be summarized or omitted');
    }
  }
  if (req.output_config !== undefined) {
    const output = assertObject(req.output_config, 'output_config');
    if (output.effort !== undefined && !effortLevels.includes(output.effort as Effort)) {
      throw badRequest('output_config.effort: unsupported effort');
    }
  }

  if (req.system !== undefined && typeof req.system !== 'string' && !Array.isArray(req.system)) {
    throw badRequest('system: must be a string or an array of content blocks');
  }

  return req as unknown as MessagesRequest;
}
