/** Anthropic Messages API shapes — only the fields this service reads or emits. */

export interface ContentBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: unknown;
  source?: unknown;
  [k: string]: unknown;
}

export interface AnthropicMessage {
  role: 'user' | 'assistant';
  content: string | ContentBlock[];
}

export interface JsonSchema {
  type?: string | string[];
  description?: string;
  enum?: unknown[];
  const?: unknown;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  [k: string]: unknown;
}

export interface AnthropicToolDef {
  name: string;
  description?: string;
  input_schema?: JsonSchema;
}

export const effortLevels = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = typeof effortLevels[number];
export type Thinking =
  | { type: 'disabled' | 'adaptive'; display?: 'summarized' | 'omitted' }
  | { type: 'enabled'; budget_tokens?: number; display?: 'summarized' | 'omitted' };

export interface MessagesRequest {
  model?: string;
  system?: string | ContentBlock[];
  messages: AnthropicMessage[];
  tools?: AnthropicToolDef[];
  stream?: boolean;
  max_tokens?: number;
  thinking?: Thinking;
  output_config?: { effort?: Effort };
  metadata?: Record<string, unknown>;
}

export const asBlocks = (content: string | ContentBlock[]): ContentBlock[] =>
  typeof content === 'string' ? [{ type: 'text', text: content }] : (content ?? []);
