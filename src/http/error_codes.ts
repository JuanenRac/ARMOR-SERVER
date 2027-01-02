/**
 * Every refusal carries a fixed `code` a program can act on, whatever the sentence in `error` says. A route that names its own `code` keeps it; an `error` that already is one (snake case)
 * is it; anything else gets the code of its HTTP status (the list is ERROR_CODE_BY_STATUS, and docs/INTEGRATION.md). `error` is never changed.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import type { NextFunction, Request, Response } from "express";

export const ERROR_CODE_BY_STATUS: Readonly<Record<number, string>> = {
  400: "bad_request", 401: "forbidden", 403: "forbidden", 404: "not_found", 405: "method_not_allowed", 409: "conflict", 410: "gone", 413: "too_large", 415: "unsupported_type",
  422: "invalid_request", 423: "locked", 429: "rate_limited", 500: "internal_error", 501: "not_supported", 502: "bad_gateway", 503: "unavailable", 504: "timeout",
};

export function withCode(status: number, body: unknown): unknown {
  if (status < 400 || typeof body !== "object" || body === null || Array.isArray(body)) return body;
  const { error, code } = body as { error?: unknown; code?: unknown };
  if (typeof error !== "string" || typeof code === "string") return body;
  return { ...body, code: /^[a-z][a-z0-9_]*$/.test(error) ? error : ERROR_CODE_BY_STATUS[status] ?? (status >= 500 ? "internal_error" : "bad_request") };
}

export function codedErrors(_request: Request, response: Response, next: NextFunction): void {
  const json = response.json.bind(response);
  response.json = (body?: unknown) => json(withCode(response.statusCode, body));
  next();
}
