/** The board API could not be reached: a network failure, or an empty or non-JSON 5xx from the dev proxy (the API container is down). */
export class ApiDownError extends Error {
  constructor(message = 'The board API is not reachable.') {
    super(message);
    this.name = 'ApiDownError';
  }
}

/** The API answered with an error: `status`, the `{ message }` it sent, and its machine `code` (`shared/errors.ts`) when the body carries a string one. */
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code: string | null = null
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export function getJson<T>(path: string): Promise<T> {
  return sendJson<T>('GET', path);
}

export async function sendJson<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    });
  } catch {
    throw new ApiDownError();
  }
  const text = await res.text().catch(() => '');
  let parsed: unknown;
  let isJson = true;
  try {
    parsed = text === '' ? undefined : JSON.parse(text);
  } catch {
    isJson = false;
  }
  if (res.ok) {
    if (!isJson) throw new ApiDownError();
    return parsed as T;
  }
  // Vite's proxy answers an unreachable API with an empty-body 500, so an empty or non-JSON 5xx means the API is down; a JSON 5xx is the API's own error.
  if (res.status >= 500 && (text === '' || !isJson)) throw new ApiDownError();
  const message = isJson && parsed && typeof parsed === 'object' && typeof (parsed as { message?: unknown }).message === 'string' ? (parsed as { message: string }).message : `Request failed (${res.status})`;
  const code = isJson && parsed && typeof parsed === 'object' && typeof (parsed as { code?: unknown }).code === 'string' ? (parsed as { code: string }).code : null;
  throw new ApiError(res.status, message, code);
}
