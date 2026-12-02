import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import OpenAI from "openai";
import type { Config, ServMode } from "../config.js";
import { promptGuard, shadowAgent, type FunctionTool, type ShadowAgentOptions } from "./tools.js";

export interface ReasonRequest {
  /** Stable label used for logs, the cache key and the mock responder, e.g. "plan". */
  purpose: string;
  model: string;
  /** SERV rejects requests without a system prompt. */
  system: string;
  user: string;
  /** Declare serv_prompt_guard on this request. */
  guard?: boolean;
  /** Declare serv_shadow_agent, optionally with a validation hint. */
  shadow?: boolean | ShadowAgentOptions;
  maxTokens?: number;
  /** Skip the response cache, e.g. for health probes that must reach SERV. */
  noCache?: boolean;
}

export interface ReasonResult {
  text: string;
  model: string;
  /** SERV's request id (x-openserv-request-id): the console's Usage > Activity log lists it. Falls back to the completion id. */
  requestId: string | undefined;
  /** The completion id from the response body (msg_…). */
  completionId?: string | undefined;
  finishReason: string | undefined;
  mode: ServMode;
  cached: boolean;
  usage: { inputTokens: number | undefined; outputTokens: number | undefined } | undefined;
  latencyMs: number;
  /** The untouched response body, kept for the audit trail. */
  raw: unknown;
}

/** A run of a SERV graph: POST /v1/responses with the graph id as the model. */
export interface GraphRequest {
  /** Stable label for logs, the cache key and the mock responder, e.g. "graph:decide". */
  purpose: string;
  /** The graph's public id (gr_…). */
  graph: string;
  /** The run input; it must match the graph's input schema. Sent JSON-encoded as the instructions. */
  input: unknown;
  noCache?: boolean;
}

export interface GraphResult {
  /** The graph's final output, as text (JSON matching its output schema). */
  text: string;
  graph: string;
  /** SERV's request id (x-openserv-request-id); the console's run list shows the run. */
  requestId: string | undefined;
  /** The response id from the body (resp_…). */
  responseId?: string | undefined;
  status: string | undefined;
  mode: ServMode;
  cached: boolean;
  usage: { inputTokens: number | undefined; outputTokens: number | undefined } | undefined;
  latencyMs: number;
  raw: unknown;
}

export interface ServClient {
  readonly mode: ServMode;
  reason(request: ReasonRequest): Promise<ReasonResult>;
  runGraph(request: GraphRequest): Promise<GraphResult>;
}

export class ServError extends Error {
  readonly status: number | undefined;
  readonly purpose: string;

  constructor(message: string, status: number | undefined, purpose: string) {
    super(message);
    this.name = "ServError";
    this.status = status;
    this.purpose = purpose;
  }
}

/** The slice of a chat completion PurseStrings reads. */
export interface ChatCompletionLike {
  id?: string;
  /** From the x-openserv-request-id response header, added by the client. */
  openservRequestId?: string;
  model?: string;
  choices: Array<{ message?: { content?: string | null }; finish_reason?: string | null }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number } | null;
}

export interface ChatCompletionBody {
  model: string;
  messages: Array<{ role: "system" | "user"; content: string }>;
  tools?: FunctionTool[];
  max_tokens?: number;
}

export type CreateCompletion = (body: ChatCompletionBody) => Promise<ChatCompletionLike>;

export type MockResponder = (request: ReasonRequest) => string;

/** The body SERV takes for a graph run. Streaming is not allowed for graphs. */
export interface ResponsesBody {
  model: string;
  instructions: string;
  input: string;
}

/** The slice of a Responses API answer PurseStrings reads. */
export interface ResponseLike {
  id?: string;
  openservRequestId?: string;
  status?: string;
  output_text?: string;
  output?: Array<{ content?: Array<{ text?: string }> }>;
  usage?: { input_tokens?: number; output_tokens?: number } | null;
  incomplete_details?: { reason?: string } | null;
}

export type CreateResponse = (body: ResponsesBody) => Promise<ResponseLike>;

export type MockGraphResponder = (request: GraphRequest) => unknown;

export function graphBody(request: GraphRequest): ResponsesBody {
  if (!/^gr_[A-Za-z0-9]+$/.test(request.graph)) throw new ServError(`not a graph id: "${request.graph}"`, 400, request.purpose);
  return { model: request.graph, instructions: JSON.stringify(request.input), input: "Run." };
}

export function responseText(response: ResponseLike): string {
  if (typeof response.output_text === "string" && response.output_text) return response.output_text;
  return (response.output ?? []).flatMap((o) => o.content ?? []).map((c) => c.text ?? "").join("");
}

export const defaultMockResponders: Record<string, MockResponder> = {
  ping: () => "pong",
};

export function buildBody(request: ReasonRequest): ChatCompletionBody {
  if (!request.system.trim()) throw new ServError("SERV requires a system prompt", 400, request.purpose);
  if (!request.user.trim()) throw new ServError("request has no user content", 400, request.purpose);
  const tools: FunctionTool[] = [];
  if (request.guard) tools.push(promptGuard());
  if (request.shadow) tools.push(shadowAgent(request.shadow === true ? {} : request.shadow));
  const body: ChatCompletionBody = {
    model: request.model,
    messages: [
      { role: "system", content: request.system },
      { role: "user", content: request.user },
    ],
  };
  if (tools.length > 0) body.tools = tools;
  if (request.maxTokens !== undefined) body.max_tokens = request.maxTokens;
  return body;
}

export function cacheKey(body: ChatCompletionBody | ResponsesBody): string {
  return createHash("sha256").update(JSON.stringify(body)).digest("hex");
}

interface CacheEntry<R = Omit<ReasonResult, "cached" | "latencyMs">> {
  savedAt: string;
  purpose: string;
  result: R;
}

class FileCache {
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  async get<R>(key: string): Promise<CacheEntry<R> | undefined> {
    try {
      return JSON.parse(await readFile(join(this.dir, `${key}.json`), "utf8")) as CacheEntry<R>;
    } catch {
      return undefined;
    }
  }

  async set<R>(key: string, entry: CacheEntry<R>): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await writeFile(join(this.dir, `${key}.json`), JSON.stringify(entry, null, 2));
  }
}

export interface ServClientOptions {
  /** Overrides the network call; used by tests. */
  create?: CreateCompletion;
  /** Overrides the graph call; used by tests. */
  createResponse?: CreateResponse;
  mockResponders?: Record<string, MockResponder>;
  mockGraphResponders?: Record<string, MockGraphResponder>;
  now?: () => number;
}

export function createServClient(config: Config, options: ServClientOptions = {}): ServClient {
  const now = options.now ?? Date.now;
  const cache = config.serv.cache ? new FileCache(join(config.stateDir, "serv-cache")) : undefined;

  if (config.serv.mode === "mock") {
    const responders = { ...defaultMockResponders, ...options.mockResponders };
    return {
      mode: "mock",
      async reason(request) {
        const body = buildBody(request);
        const responder = responders[request.purpose];
        const text = responder ? responder(request) : `[mock SERV, no responder for "${request.purpose}"]`;
        return {
          text,
          model: body.model,
          requestId: `mock_${cacheKey(body).slice(0, 12)}`,
          finishReason: "stop",
          mode: "mock",
          cached: false,
          usage: undefined,
          latencyMs: 0,
          raw: { mock: true, body },
        };
      },
      async runGraph(request) {
        const body = graphBody(request);
        const responder = options.mockGraphResponders?.[request.purpose];
        if (!responder) throw new ServError(`SERV is in mock mode and has no stand-in for graph ${request.graph}`, undefined, request.purpose);
        return {
          text: JSON.stringify(responder(request)),
          graph: request.graph,
          requestId: `mock_${cacheKey(body).slice(0, 12)}`,
          status: "completed",
          mode: "mock",
          cached: false,
          usage: undefined,
          latencyMs: 0,
          raw: { mock: true, body },
        };
      },
    };
  }

  let sdk: OpenAI | undefined;
  const client = () => (sdk ??= new OpenAI({ baseURL: config.serv.baseURL, apiKey: config.serv.apiKey }));
  const create: CreateCompletion =
    options.create ??
    (() => {
      return async (body) => {
        const { data, response } = await client().chat.completions.create(body as never).withResponse();
        const openservRequestId = response.headers.get("x-openserv-request-id") ?? undefined;
        return { ...(data as unknown as ChatCompletionLike), ...(openservRequestId ? { openservRequestId } : {}) };
      };
    })();

  const createResponse: CreateResponse =
    options.createResponse ??
    (async (body) => {
      const { data, response } = await client().responses.create({ ...body, stream: false } as never, { maxRetries: 1 }).withResponse();
      const openservRequestId = response.headers.get("x-openserv-request-id") ?? undefined;
      return { ...(data as unknown as ResponseLike), ...(openservRequestId ? { openservRequestId } : {}) };
    });

  return {
    mode: "live",
    async runGraph(request) {
      const body = graphBody(request);
      const key = cacheKey(body);
      const useCache = cache !== undefined && !request.noCache;
      if (useCache) {
        const hit = await cache.get<Omit<GraphResult, "cached" | "latencyMs">>(key);
        if (hit) return { ...hit.result, cached: true, latencyMs: 0 };
      }
      const started = now();
      let response: ResponseLike;
      try {
        response = await createResponse(body);
      } catch (error) {
        const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : undefined;
        const message = error instanceof Error ? error.message : String(error);
        throw new ServError(`SERV graph ${request.graph} (${request.purpose}) failed: ${message}`, status, request.purpose);
      }
      if (response.status && response.status !== "completed") {
        const reason = response.incomplete_details?.reason;
        throw new ServError(`SERV graph ${request.graph} (${request.purpose}) ended ${response.status}${reason ? ` (${reason})` : ""}`, undefined, request.purpose);
      }
      const result: Omit<GraphResult, "cached" | "latencyMs"> = {
        text: responseText(response),
        graph: request.graph,
        requestId: response.openservRequestId ?? response.id,
        responseId: response.id,
        status: response.status,
        mode: "live",
        usage: response.usage ? { inputTokens: response.usage.input_tokens, outputTokens: response.usage.output_tokens } : undefined,
        raw: response,
      };
      const latencyMs = now() - started;
      if (useCache) await cache.set(key, { savedAt: new Date().toISOString(), purpose: request.purpose, result });
      return { ...result, cached: false, latencyMs };
    },
    async reason(request) {
      const body = buildBody(request);
      const key = cacheKey(body);
      const useCache = cache !== undefined && !request.noCache;
      if (useCache) {
        const hit = await cache.get<Omit<ReasonResult, "cached" | "latencyMs">>(key);
        if (hit) return { ...hit.result, cached: true, latencyMs: 0 };
      }
      const started = now();
      let response: ChatCompletionLike;
      try {
        response = await create(body);
      } catch (error) {
        const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : undefined;
        const message = error instanceof Error ? error.message : String(error);
        throw new ServError(`SERV ${request.purpose} call failed: ${message}`, status, request.purpose);
      }
      const choice = response.choices[0];
      const result: Omit<ReasonResult, "cached" | "latencyMs"> = {
        text: choice?.message?.content ?? "",
        model: response.model ?? body.model,
        requestId: response.openservRequestId ?? response.id,
        completionId: response.id,
        finishReason: choice?.finish_reason ?? undefined,
        mode: "live",
        usage: response.usage
          ? { inputTokens: response.usage.prompt_tokens, outputTokens: response.usage.completion_tokens }
          : undefined,
        raw: response,
      };
      const latencyMs = now() - started;
      if (useCache) await cache.set(key, { savedAt: new Date().toISOString(), purpose: request.purpose, result });
      return { ...result, cached: false, latencyMs };
    },
  };
}
