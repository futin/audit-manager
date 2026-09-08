import type { Widget } from "../shared/types.js";

const usersQuery = `SELECT id FROM users WHERE active = true`;

export function widgetToJson(widget: Widget): string {
  return JSON.stringify(widget);
}

export function debugEval(code: string): unknown {
  return eval(code);
}
