export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly errorType: string,
    message: string,
    readonly retryAfterSeconds?: number,
  ) { super(message); }
}

export const badRequest = (message: string) => new ApiError(400, 'invalid_request_error', message);
export const unauthorized = (message: string) => new ApiError(401, 'authentication_error', message);

export function sdkError(value: unknown): ApiError {
  if (value instanceof ApiError) return value;
  const detail = value instanceof Error ? value.message : String(value);
  if (/\b401\b|authentication|invalid api key|oauth token|not logged in/i.test(detail)) {
    return unauthorized('Claude Code 的登录已失效，请重新登录。');
  }
  if (/\b429\b|rate.limit/i.test(detail)) return new ApiError(429, 'rate_limit_error', 'Claude 暂时达到限额。');
  if (/\b529\b|overload/i.test(detail)) return new ApiError(529, 'overloaded_error', 'Claude 暂时过载。');
  if (/\b400\b|invalid.request/i.test(detail)) return badRequest('Claude Code 无法处理这次请求。');
  if (/abort|timeout/i.test(detail)) return new ApiError(504, 'timeout_error', 'Claude Code 请求已取消或超时。');
  return new ApiError(502, 'api_error', 'Claude Code 未完成请求。');
}
