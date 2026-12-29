/**
 * Execute a tool call as a real HTTP request against the public API.
 *
 * Held identically in both channels: an MCP tool
 * call is a transport adapter, not a second implementation of the API. This
 * module maps a `ToolEntry` plus the model's arguments onto an ordinary
 * `/v1/...` request carrying the user's key as a Bearer token. Authentication,
 * the `x-fettle-public-api` scope marker, the per-organization rate bucket,
 * validation and pagination all happen in the API, unchanged, because
 * it is a real request hitting the real route.
 *
 * The argument-routing rules and the success/failure boundary are deliberately
 * the same as in the remote channel, so a tool
 * behaves identically whichever channel a user picked.
 */

import type { ToolEntry } from "./contract.js";
import { describeFailure, describeTransportFailure } from "./errors.js";

/**
 * The MCP `tools/call` result shape.
 *
 * The index signature is what MCP's own result type requires — the protocol
 * lets a result carry `_meta` and forward-compatible extras alongside the
 * fields this package sets.
 */
export interface ToolResult {
  content: Array<{ type: "text"; text: string }>;
  isError: boolean;
  [key: string]: unknown;
}

/**
 * An argument the model can fix: missing, wrongly typed, or aimed at a
 * parameter this tool does not declare. Surfaces as an error *tool result*, so
 * the model reads the explanation and retries.
 */
export class ToolArgumentError extends Error {}

/**
 * A failure the model cannot fix by retrying with different arguments — the
 * API answered 5xx (a `too_many_changes` 503 apart), the request never got
 * there, or the answer did not arrive whole. Surfaces as a JSON-RPC error, the
 * same choice the remote channel makes for a 5xx. A write that may have been
 * applied carries `CHECK_CHANGE_FIRST`.
 */
export class ToolProtocolError extends Error {}

/**
 * Status codes at or above this boundary are protocol-level failures (the API
 * itself is broken), not something the calling model can act on.
 */
const SERVER_ERROR_THRESHOLD = 500;

/**
 * Added to a write whose outcome is unknown: it may have committed before the
 * failure. The remote channel uses the same sentence.
 */
const CHECK_CHANGE_FIRST =
  "Check whether the change went through before you try again.";

/** Added to a read that failed on the API's side, in the remote channel's words. */
const READ_FAILED =
  "The API failed to answer. Try again in a minute; if it repeats, ask for less " +
  "data (fewer monitors or a shorter period) or write to support@fettle.sh.";

/** Failures before a connection existed, so nothing can have been applied. */
const NEVER_SENT_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED"]);

/** Whether fetch failed before the request could leave; undici nests the code. */
function neverSent(cause: unknown): boolean {
  const inner = cause instanceof Error ? (cause.cause as { code?: unknown }) : null;
  return typeof inner?.code === "string" && NEVER_SENT_CODES.has(inner.code);
}

export interface ExecutorOptions {
  apiUrl: string;
  apiKey: string;
  timeoutMs: number;
  userAgent: string;
  /** Injected in tests; defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
}

function substitutePathParams(tool: ToolEntry, args: Record<string, unknown>): string {
  let path = tool.operation.path;
  for (const name of tool.operation.path_params) {
    if (!(name in args)) {
      throw new ToolArgumentError(`Tool '${tool.name}' requires argument '${name}'.`);
    }
    const raw = args[name];
    delete args[name];
    // A boolean is not a sane identifier even though JavaScript would happily
    // stringify it — reject it explicitly rather than send "true" as an id.
    if (
      typeof raw === "boolean" ||
      (typeof raw !== "string" && typeof raw !== "number")
    ) {
      throw new ToolArgumentError(
        `Tool '${tool.name}' argument '${name}' must be a string or number; ` +
          `got ${raw === null ? "null" : typeof raw}.`,
      );
    }
    const value = String(raw);
    // An empty value changes which route answers exactly the way a stray '/'
    // does: DELETE /v1/monitors/ is not the route DELETE
    // /v1/monitors/{monitor_id}, and the redirect it earns would be reported
    // as something other than the delete the model asked for.
    if (value === "") {
      throw new ToolArgumentError(
        `Tool '${tool.name}' argument '${name}' must not be empty.`,
      );
    }
    // A raw '/' or '?' would add a path segment or open a query string of its
    // own. Percent-encoding is applied below anyway, but a value containing
    // either is refused outright rather than quietly retargeted at a
    // different route — the same rule the remote channel enforces.
    if (value.includes("/") || value.includes("?")) {
      throw new ToolArgumentError(
        `Tool '${tool.name}' argument '${name}' may not contain '/' or '?'.`,
      );
    }
    // The URL parser resolves '.' and '..' segments, so '..' would turn
    // /v1/status-pages/{id}/incidents into /v1/incidents, another route. The
    // remote channel refuses the same values.
    if (value === "." || value === ".." || value.toLowerCase().includes("%2e")) {
      throw new ToolArgumentError(
        `Tool '${tool.name}' argument '${name}' may not be '.' or '..' ` +
          "or contain '%2e'.",
      );
    }
    path = path.replace(`{${name}}`, encodeURIComponent(value));
  }
  return path;
}

/** The type name both channels print for a JSON value. */
function jsonTypeName(value: unknown): string {
  if (typeof value === "string") {
    return "str";
  }
  if (typeof value === "number") {
    return Number.isInteger(value) ? "int" : "float";
  }
  if (typeof value === "boolean") {
    return "bool";
  }
  if (Array.isArray(value)) {
    return "list";
  }
  return "dict";
}

function buildQuery(tool: ToolEntry, args: Record<string, unknown>): URLSearchParams {
  const params = new URLSearchParams();
  // Names of query parameters that received a non-null value, an empty array
  // included: `[]` counts as passed even though it adds no pair.
  const filled = new Set<string>();
  // Local flags (`all_time`) steer the request but are never sent: read and
  // drop them first, exactly as the remote channel does.
  const flags = new Map<string, boolean>();
  for (const name of tool.operation.local_flags) {
    if (!(name in args)) {
      continue;
    }
    const flag = args[name];
    delete args[name];
    if (flag === undefined || flag === null) {
      continue;
    }
    if (typeof flag !== "boolean") {
      throw new ToolArgumentError(
        `Tool '${tool.name}' argument '${name}' must be true or false; ` +
          `got ${jsonTypeName(flag)}.`,
      );
    }
    flags.set(name, flag);
  }
  for (const name of tool.operation.query) {
    if (!(name in args)) {
      continue;
    }
    const value = args[name];
    delete args[name];
    if (value === undefined || value === null) {
      continue;
    }
    filled.add(name);
    // Arrays become repeated parameters (`regions=eu&regions=us`), which is
    // how the API reads a list query parameter — a single comma-joined value
    // would arrive as one malformed member.
    if (Array.isArray(value)) {
      for (const item of value) {
        params.append(name, typeof item === "boolean" ? String(item) : String(item));
      }
      continue;
    }
    params.append(name, String(value));
  }
  // A default applies unless the caller passed one of the names that suppress
  // it. A flag set to true contradicts a suppressing parameter (all_time with
  // period_days) and is refused; false counts as not passed.
  const unless = tool.operation.default_query_unless;
  const passed = unless.filter((name) => filled.has(name));
  for (const name of unless) {
    if (flags.get(name) === true && passed.length > 0) {
      throw new ToolArgumentError(
        `Tool '${tool.name}' argument '${name}' cannot be combined with ` +
          `${passed.join(", ")}.`,
      );
    }
  }
  const suppressed =
    passed.length > 0 || unless.some((name) => flags.get(name) === true);
  if (!suppressed) {
    for (const [name, value] of Object.entries(tool.operation.default_query)) {
      if (!filled.has(name)) {
        params.set(name, value);
      }
    }
  }
  // Pinned parameters go last and with `set`, so they replace anything of the
  // same name: the contract pins them precisely so the model cannot choose a
  // different value (agents get the compact monitor list this way).
  for (const [name, value] of Object.entries(tool.operation.fixed_query)) {
    params.set(name, value);
  }
  return params;
}

function isTimeout(cause: unknown): boolean {
  return cause instanceof Error && cause.name === "TimeoutError";
}

async function readBody(response: Response): Promise<unknown | undefined> {
  const text = await response.text();
  if (text === "") {
    return undefined;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // Not JSON at all — a proxy's HTML error page, say. Returning the raw text
    // is more useful to the reader than pretending there was no body.
    return text;
  }
}

/**
 * The API's own words for a 503 that refused a change because the organization
 * sent too many at once. Nothing was changed, so the call is safe to repeat,
 * unlike any other 5xx of a write. `null` for every other 503, a body that did
 * not arrive whole included.
 */
async function describeBusy(response: Response): Promise<string | null> {
  try {
    const body = (await response.json()) as {
      code?: unknown;
      message?: unknown;
    } | null;
    // Without words to pass on, it is answered like any other 503.
    return body?.code === "too_many_changes" &&
      typeof body.message === "string" &&
      body.message.trim() !== ""
      ? body.message
      : null;
  } catch {
    return null;
  }
}

/**
 * What to tell the user when a status page post was published but emailed to no
 * subscriber; `null` otherwise. The same words as the remote channel's.
 */
function describeNotMailed(payload: unknown): string | null {
  const until = (
    payload as { subscribers_not_mailed_until?: unknown } | null | undefined
  )?.subscribers_not_mailed_until;
  if (typeof until !== "string") {
    return null;
  }
  // The post is already published: throwing here would invite a second one.
  const date = new Date(until);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  // "Sat, 26 Dec 2026 00:00:00 GMT" → "Sat, Dec 26, 00:00".
  const [weekday, day, month, , time] = date.toUTCString().split(" ");
  const resetsAt = `${weekday} ${month} ${Number(day)}, ${time!.slice(0, 5)}`;
  return (
    "The post is published, but the page's subscribers were not emailed: the " +
    "organization reached its daily limit of subscriber emails, which resets " +
    `on ${resetsAt} UTC.`
  );
}

/** Dispatches `tools/call` invocations as requests against the public API. */
export class ToolExecutor {
  private readonly options: ExecutorOptions;
  private readonly fetchImpl: typeof fetch;

  constructor(options: ExecutorOptions) {
    this.options = options;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  private timeoutError(tool: ToolEntry, mayHaveApplied: boolean): ToolProtocolError {
    return new ToolProtocolError(
      `Tool '${tool.name}' timed out after ${this.options.timeoutMs}ms ` +
        `waiting for ${this.options.apiUrl}. ` +
        (mayHaveApplied ? `${CHECK_CHANGE_FIRST} Raise ` : "Retry, or raise ") +
        "FETTLE_TIMEOUT_MS if this endpoint is legitimately slow.",
    );
  }

  /**
   * Execute one tool call and return an MCP `tools/call` result.
   *
   * Flow:
   * 1. Substitute the operation's declared path parameters into the URL
   *    template, percent-encoding each value so it cannot introduce extra path
   *    segments or a query string of its own.
   * 2. Read the operation's local flags and drop them (they steer the request
   *    and are never sent), then route the declared query parameters into the
   *    query string. `default_query` is added unless a `default_query_unless`
   *    parameter was passed or a flag of that name is true; a true flag
   *    together with such a parameter is refused. Then the operation's pinned
   *    `fixed_query` pairs, which override any same name.
   * 3. Route whatever arguments remain into the JSON body when the operation
   *    declares one; otherwise an argument that matched no declared parameter
   *    is rejected rather than silently dropped.
   * 4. Dispatch the request with the user's key as a Bearer token, following
   *    no redirects: a 3xx is reported, never chased, so the credential cannot
   *    be replayed to a host the contract did not name.
   * 5. Map the response — 2xx is a result, any other non-5xx is an actionable
   *    tool error, 5xx, timeouts and transport failures raise, and say to
   *    check first when a write may have been applied. The one exception is
   *    the 503 `too_many_changes`, a tool error: nothing was changed.
   *
   * Throws:
   *   ToolArgumentError: an argument is missing, wrongly typed, or matched no
   *   declared parameter on a tool with no request body.
   *   ToolProtocolError: the API answered 5xx (other than that 503), or no
   *   complete answer arrived.
   */
  async execute(tool: ToolEntry, args: Record<string, unknown>): Promise<ToolResult> {
    const remaining = { ...args };
    const path = substitutePathParams(tool, remaining);
    const query = buildQuery(tool, remaining);

    let body: string | undefined;
    if (tool.operation.body) {
      body = JSON.stringify(remaining);
    } else if (Object.keys(remaining).length > 0) {
      const unexpected = Object.keys(remaining).sort().join(", ");
      throw new ToolArgumentError(
        `Tool '${tool.name}' does not accept argument(s): ${unexpected}.`,
      );
    }

    const url = `${this.options.apiUrl}${path}${query.size > 0 ? `?${query}` : ""}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.options.apiKey}`,
      Accept: "application/json",
      "User-Agent": this.options.userAgent,
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    const write = tool.scope === "write";
    const checkFirst = write ? ` ${CHECK_CHANGE_FIRST}` : "";

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: tool.operation.method,
        headers,
        ...(body === undefined ? {} : { body }),
        redirect: "manual",
        signal: AbortSignal.timeout(this.options.timeoutMs),
      });
    } catch (cause) {
      if (isTimeout(cause)) {
        throw this.timeoutError(tool, write);
      }
      throw new ToolProtocolError(
        describeTransportFailure(this.options.apiUrl, cause) +
          (neverSent(cause) ? "" : checkFirst),
      );
    }

    if (response.status === 503) {
      const busy = await describeBusy(response);
      if (busy !== null) {
        return { content: [{ type: "text", text: busy }], isError: true };
      }
    }

    if (response.status >= SERVER_ERROR_THRESHOLD) {
      throw new ToolProtocolError(
        `Tool '${tool.name}' failed: the API returned ${response.status}.${checkFirst || ` ${READ_FAILED}`}`,
      );
    }

    let payload: unknown;
    try {
      payload = await readBody(response);
    } catch (cause) {
      // The timeout covers the body too, and a connection can break inside it.
      if (isTimeout(cause)) {
        throw this.timeoutError(tool, write && response.ok);
      }
      const reason = cause instanceof Error ? cause.message : String(cause);
      throw new ToolProtocolError(
        `Tool '${tool.name}' failed: the API returned ${response.status}, but the ` +
          `connection broke before the full response arrived: ${reason}.` +
          // A refused write (3xx, 4xx) changed nothing.
          (response.ok ? checkFirst : ""),
      );
    }

    if (response.status < 200 || response.status >= 300) {
      const errorBody =
        typeof payload === "object" && payload !== null && !Array.isArray(payload)
          ? (payload as Record<string, unknown>)
          : null;
      return {
        content: [
          {
            type: "text",
            text: describeFailure(response.status, errorBody, response.headers),
          },
        ],
        isError: true,
      };
    }

    const text =
      payload === undefined
        ? `${tool.name} succeeded (${response.status}); the response had no body.`
        : JSON.stringify(payload);
    const result: ToolResult = { content: [{ type: "text", text }], isError: false };
    const notMailed = describeNotMailed(payload);
    if (notMailed !== null) {
      result.content.push({ type: "text", text: notMailed });
    }
    // A tool that declares an output schema must answer with structured
    // content; the text block stays for clients that read only that.
    if (
      tool.output_schema !== undefined &&
      typeof payload === "object" &&
      payload !== null &&
      !Array.isArray(payload)
    ) {
      result.structuredContent = payload;
    }
    return result;
  }
}
