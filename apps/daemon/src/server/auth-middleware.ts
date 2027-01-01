import crypto from "node:crypto";
import type { MiddlewareHandler } from "hono";

const LOCAL_HOST_RE = /^(127\.0\.0\.1|localhost)(:\d{1,5})?$/i;
const ALLOWED_ORIGIN_RE = /^(https?:\/\/(127\.0\.0\.1|localhost)(:\d{1,5})?|app:\/\/-|file:\/\/|null)$/i;

export function verifyToken(candidate: string | undefined, expected: string): boolean {
  if (!candidate) return false;
  const a = Buffer.from(candidate, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export interface ScopedMcpTokens {
  worker: string;
  lead: string;
}

/** Binds an MCP token to its workspace, chat, tool list and run, so editing the query string invalidates it. */
export function scopeMcpToken(secret: string, query: URLSearchParams): string {
  const scope = JSON.stringify([query.get("workspaceId"), query.get("chatSessionId"), query.get("tools"), query.get("runId")]);
  return crypto.createHmac("sha256", secret).update(scope).digest("hex");
}

export function createSecurityMiddleware(token: string, mcpTokens?: ScopedMcpTokens): MiddlewareHandler {
  return async (c, next) => {
    const host = c.req.header("host") ?? "";
    if (!LOCAL_HOST_RE.test(host)) {
      return c.json({ error: "Forbidden host" }, 403);
    }

    const origin = c.req.header("origin");
    if (origin !== undefined) {
      if (!ALLOWED_ORIGIN_RE.test(origin)) {
        return c.json({ error: "Forbidden origin" }, 403);
      }
      c.header("Access-Control-Allow-Origin", origin);
      c.header("Vary", "Origin");
      c.header("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
      c.header("Access-Control-Allow-Headers", "Authorization, Content-Type");
    }

    if (c.req.method === "OPTIONS") {
      return c.body(null, 204);
    }

    const authHeader = c.req.header("authorization");
    const bearer = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : undefined;
    const isWsPath = c.req.path === "/ws" || c.req.path === "/ws/terminal" || c.req.path === "/ws/account-login";
    const queryToken = isWsPath ? c.req.query("token") : undefined;
    const candidate = bearer ?? queryToken;
    const scopeSecret = c.req.path === "/mcp/worker"
      ? mcpTokens?.worker
      : c.req.path === "/mcp/lead"
        ? mcpTokens?.lead
        : undefined;
    const scopedToken = scopeSecret && scopeMcpToken(scopeSecret, new URL(c.req.url).searchParams);

    if (!verifyToken(candidate, token) && !(scopedToken && verifyToken(candidate, scopedToken))) {
      return c.json({ error: "Unauthorized" }, 401);
    }

    await next();
  };
}
