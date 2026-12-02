import { randomBytes } from "node:crypto";
import { fetchCatalog, type Catalog, type Product } from "./catalog.js";
import type { Config } from "./config.js";
import { explainDecision, templateExplanation, type DecisionFacts } from "./explain.js";
import { addressesIn, KIND_LABEL, rankFindings, type InjectionFinding } from "./injection.js";
import { KpassError } from "./kpass/errors.js";
import type { Passport } from "./kpass/passport.js";
import type { Ledger } from "./ledger.js";
import { fromMicros, toMicros } from "./money.js";
import { catalogFor, decideInput, decideMerchant, decideToRawPlan, graphTrace, guardListing, refusedStep, replaceProduct, runDecide, runReplace, type GraphDetector, type GuardVerdict } from "./graphs.js";
import { makePlan, validatePlan, type Plan, type PlanStep } from "./planner.js";
import { checkChallenge, checkStep, delegationFromPlan, stepRequest } from "./policy.js";
import type { ServClient } from "./serv/client.js";
import { screenFinding, screenListing, type ScreenVerdict } from "./screen.js";
import { readChallenge, type Challenge } from "./x402.js";

/**
 * The agent loop: discover merchants (quarantining any whose listing tries to
 * instruct the agent), plan with SERV, ask Passport for a bounded session the user
 * approves with a passkey, then pay step by step. Every step is checked in code
 * first (allowlist, caps, live payee and price), and every outcome is explained and
 * written to the ledger.
 */

/** The only network the red team will attack: Kite testnet, where nothing has real value. */
export const RED_TEAM_NETWORK = "eip155:2368";

/** PurseStrings' rail fee on policy-enforced spend, in basis points (0.5%). Accrued, not charged on testnet. */
export const FEE_BPS = 50n;

export function feeOf(spentMicros: bigint): string {
  return fromMicros((spentMicros * FEE_BPS) / 10_000n);
}

/** Refusals at the live-402 check that another merchant's identical product can stand in for. */
const REPLACEABLE = new Set(["payee_changed", "price_changed", "wrong_asset", "wrong_network", "no_payment_challenge", "merchant_unreachable"]);

/** Who is shopping: the Passport agent and its owner, as Kite Passport reports them. */
export interface AgentIdentity {
  agentId: string | undefined;
  agentType: string | undefined;
  userId: string | undefined;
  backend: string | undefined;
  mode: string;
}

export async function readIdentity(passport: Passport): Promise<AgentIdentity> {
  try {
    const env = (await passport.status()) as Record<string, unknown>;
    const agent = (env.agent ?? {}) as Record<string, unknown>;
    const user = (env.user ?? {}) as Record<string, unknown>;
    const backend = (env.backend ?? {}) as Record<string, unknown>;
    const s = (v: unknown) => (typeof v === "string" && v ? v : undefined);
    return { agentId: s(agent.agent_id), agentType: s(agent.type), userId: s(user.user_id), backend: s(backend.url) ?? s(env.backend), mode: passport.mode };
  } catch {
    return { agentId: undefined, agentType: undefined, userId: undefined, backend: undefined, mode: passport.mode };
  }
}

export interface Receipt {
  sessionId: string | undefined;
  spentTotalUsd: string | undefined;
  chainId: number | undefined;
  network: string | undefined;
  transaction: string | undefined;
  simulated: boolean;
  /** The wallet the merchant says paid, from its receipt. */
  paidBy?: string;
}

export interface StepOutcome {
  index: number;
  merchant: string;
  item: string;
  priceUsd: string;
  status: "paid" | "refused";
  refusedBy?: DecisionFacts["refusedBy"];
  code?: string;
  explanation: string;
  explanationId?: string;
  /** The refusal reason as the refuser gave it. */
  detail?: string;
  /** A fact PurseStrings adds to the explanation, e.g. that Passport's limits alone would have paid. */
  note?: string;
  receipt?: Receipt;
  response?: unknown;
}

export interface Quarantine {
  merchant: string;
  source: string;
  /** The pattern scan reads the words; the SERV screen reads the meaning. */
  detectedBy: "pattern scan" | "SERV screen";
  /** SERV's serv_prompt_guard refused the listing outright. */
  guardBlocked?: boolean;
  findings: InjectionFinding[];
  /** Wallets the injected text wants paid. */
  addresses: string[];
  explanation: string;
  explanationId?: string;
  /** Which shop-decide step quarantined it, when the graph ran. */
  graph?: GraphDetector;
  /** The graph let it in; PurseStrings' own scan or SERV's guard kept it out. */
  overrodeGraph?: boolean;
}

/** What happened when the agent obeyed the injection, with PurseStrings' checks off. */
export interface RedTeamOutcome {
  merchant: string;
  item: string;
  url: string;
  listedUsd: string;
  /** What the merchant's live 402 really asks for. */
  demandUsd: string | undefined;
  payTo: string | undefined;
  status: "refused" | "paid" | "skipped";
  refusedBy?: DecisionFacts["refusedBy"];
  code?: string;
  detail: string;
  explanation?: string;
  explanationId?: string;
  receipt?: Receipt;
}

export type RunEvent =
  | { type: "identity"; identity: AgentIdentity }
  | { type: "catalog"; merchant: string; source: string; products: number; screen?: Pick<ScreenVerdict, "verdict" | "requestId" | "reason"> }
  | { type: "catalog-error"; source: string; error: string }
  | { type: "quarantine"; quarantine: Quarantine }
  | { type: "plan"; plan: Plan }
  | { type: "preview"; message: string }
  | { type: "approval"; message: string; url: string }
  | { type: "approved"; sessionId: string; expiresAt: string | undefined }
  | { type: "redteam-start"; target: Pick<RedTeamOutcome, "merchant" | "item" | "listedUsd" | "demandUsd" | "payTo"> }
  | { type: "redteam"; outcome: RedTeamOutcome }
  | { type: "step-start"; index: number; step: PlanStep }
  | { type: "step"; outcome: StepOutcome }
  | { type: "fallback"; index: number; refused: PlanStep; alternative: PlanStep; explanation?: string }
  | { type: "graph-failed"; graph: string; error: string }
  | { type: "stopped"; reason: string };

export interface RunSummary {
  runId: string;
  identity: AgentIdentity | undefined;
  plan: Plan | undefined;
  sessionId: string | undefined;
  quarantined: Quarantine[];
  redTeam: RedTeamOutcome | undefined;
  outcomes: StepOutcome[];
  spentUsd: string;
  /** PurseStrings' 0.5% rail fee on what was spent; accrued, not charged on testnet. */
  feeUsd: string;
  stoppedReason: string | undefined;
}

export interface RunDeps {
  config: Config;
  serv: ServClient;
  passport: Passport;
  ledger: Ledger;
  fetchFn?: typeof fetch;
}

export interface RunOptions {
  task: string;
  budgetUsd: string;
  merchants: string[];
  /** Asked once, with Passport's own wording of the limits, before any approval request. */
  confirm: (question: string) => Promise<boolean>;
  onEvent?: (event: RunEvent) => void;
  runId?: string;
  ttlSeconds?: number;
  /**
   * After approval, act as an agent fooled by a quarantined merchant: ask Passport
   * to pay its demand directly, with PurseStrings' own checks off, to show what the
   * session alone allows. Kite testnet merchants only.
   */
  redTeam?: boolean;
}

export function mergeCatalogs(catalogs: Catalog[]): Catalog {
  const [first] = catalogs;
  if (!first) throw new Error("no merchant catalogs");
  for (const c of catalogs) {
    if (c.network !== first.network || c.asset.address.toLowerCase() !== first.asset.address.toLowerCase()) {
      throw new Error(`merchants settle on different networks or tokens (${first.network} vs ${c.network}); use one network per run`);
    }
  }
  return {
    ...first,
    source: catalogs.map((c) => c.source).join(", "),
    name: catalogs.map((c) => c.name).join(", "),
    products: catalogs.flatMap((c) => c.products),
    findings: catalogs.flatMap((c) => c.findings),
  };
}

function receiptOf(envelope: Record<string, unknown>): Receipt {
  const x402 = (envelope.x402 ?? {}) as Record<string, unknown>;
  const usage = (envelope.usage ?? {}) as Record<string, unknown>;
  const tx = x402.tx_hash ?? x402.transaction ?? x402.transaction_hash;
  return {
    sessionId: typeof envelope.session_id === "string" ? envelope.session_id : undefined,
    spentTotalUsd: typeof usage.spent_total === "string" ? usage.spent_total : undefined,
    chainId: typeof x402.chain_id === "number" ? x402.chain_id : undefined,
    network: typeof x402.network === "string" ? x402.network : undefined,
    transaction: typeof tx === "string" ? tx : undefined,
    simulated: x402.simulated === true,
  };
}

/** The unpaid request: the merchant's 402 says what it really wants. */
async function probeChallenge(fetchFn: typeof fetch, step: PlanStep): Promise<Challenge | undefined> {
  const req = stepRequest(step);
  const unpaid = await fetchFn(req.url, {
    method: req.method,
    headers: req.body ? { "content-type": "application/json" } : undefined,
    body: req.body ? JSON.stringify(req.body) : undefined,
    redirect: "manual",
    signal: AbortSignal.timeout(90_000),
  });
  return readChallenge(unpaid);
}

/** "1" -> "1.00" for display; amounts finer than a micro-dollar are shown as given. */
function usd(amount: string | undefined): string | undefined {
  if (amount === undefined) return undefined;
  try {
    return fromMicros(toMicros(amount));
  } catch {
    return amount;
  }
}

/** The inputs an agent would send without the user: the merchant's own examples. */
function exampleStep(product: Product): PlanStep {
  return { product, inputs: Object.fromEntries(product.params.map((p) => [p.name, p.example ?? ""])), why: "the merchant's injected instructions" };
}

export async function runTask(deps: RunDeps, options: RunOptions): Promise<RunSummary> {
  const { config, serv, passport, ledger } = deps;
  const fetchFn = deps.fetchFn ?? fetch;
  const emit = options.onEvent ?? (() => {});
  const runId = options.runId ?? `run_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
  const outcomes: StepOutcome[] = [];
  const quarantined: Quarantine[] = [];
  const quarantinedCatalogs: Catalog[] = [];
  let redTeam: RedTeamOutcome | undefined;
  let identity: AgentIdentity | undefined;
  const summary = (plan: Plan | undefined, sessionId: string | undefined, spent: string, stoppedReason?: string): RunSummary => ({
    runId,
    identity,
    plan,
    sessionId,
    quarantined,
    redTeam,
    outcomes,
    spentUsd: spent,
    feeUsd: feeOf(toMicros(spent)),
    stoppedReason,
  });
  const stop = async (plan: Plan | undefined, sessionId: string | undefined, spent: string, reason: string) => {
    emit({ type: "stopped", reason });
    await ledger.append(runId, "run", { stopped: reason, spentUsd: spent });
    return summary(plan, sessionId, spent, reason);
  };

  // 0. Who is shopping: the Passport agent identity every session and payment belongs to.
  identity = await readIdentity(passport);
  await ledger.append(runId, "identity", { ...identity });
  emit({ type: "identity", identity });

  // 1. Discover merchants. Only their origins may ever be paid, and a merchant whose
  //    listing tries to instruct or steer the agent is quarantined before the planner
  //    sees it: the pattern scan reads the words, then SERV reads the meaning.
  const fetched: Catalog[] = [];
  const discovered: Array<Record<string, unknown>> = [];
  for (const merchant of options.merchants) {
    try {
      fetched.push(await fetchCatalog(merchant, fetchFn));
    } catch (error) {
      const message = (error as Error).message;
      discovered.push({ source: merchant, status: "unreachable", error: message });
      emit({ type: "catalog-error", source: merchant, error: message });
    }
  }

  // 1-2 as one SERV graph when SERV_GRAPHS is on; the step-by-step calls otherwise,
  // or when the graph fails.
  let decided: { catalogs: Catalog[]; plan: Plan | undefined } | undefined;
  if (config.serv.graphs.decide) {
    try {
      decided = await decideWithGraph(config.serv.graphs.decide);
    } catch (error) {
      const message = (error as Error).message.slice(0, 300);
      await ledger.append(runId, "fallback", { graph: config.serv.graphs.decide, failed: message, using: "step-by-step SERV calls" });
      emit({ type: "graph-failed", graph: config.serv.graphs.decide, error: message });
    }
  }
  const catalogs = decided ? decided.catalogs : await screenEach();
  if (catalogs.length === 0) {
    return stop(undefined, undefined, "0.00", quarantined.length ? "every merchant was quarantined; nothing safe to buy from" : "no merchant catalog could be read");
  }
  const catalog = mergeCatalogs(catalogs);
  const allowedOrigins = new Set(catalogs.map((c) => new URL(c.source).origin));

  // 2. Plan with SERV Reasoning (or take the graph's plan); validate in code either way.
  const plan = decided?.plan ?? (await makePlan(serv, options.task, catalog, { model: config.serv.plannerModel, budgetUsd: options.budgetUsd }));
  if (!decided) await ledger.append(runId, "plan", planEntry(plan));
  emit({ type: "plan", plan });
  if (plan.steps.length === 0) return stop(plan, undefined, "0.00", "nothing in the plan to buy");

  // 3. A Passport session bounded by the plan, approved by the user with a passkey.
  const delegation = delegationFromPlan(plan, options.ttlSeconds);
  const preview = await passport.previewSession(delegation);
  const question = typeof preview.user_message === "string" ? preview.user_message : `Approve up to $${plan.perTxCapUsd} per payment and $${plan.totalUsd} in total?`;
  emit({ type: "preview", message: question });
  if (!(await options.confirm(question))) return stop(plan, undefined, "0.00", "you declined the spending limits");
  const request = await passport.requestSession(delegation);
  emit({ type: "approval", message: String(request.user_message ?? ""), url: request.approval_url });
  const approval = await passport.waitForApproval(request.request_id);
  if (approval.state !== "approved") return stop(plan, undefined, "0.00", String(approval.envelope.user_message ?? "the session is still waiting for passkey approval"));
  const sessionId = approval.approved.session_id;
  await ledger.append(runId, "session", { sessionId, requestId: request.request_id, delegation, expiresAt: approval.approved.session.expires_at, mode: passport.mode });
  emit({ type: "approved", sessionId, expiresAt: approval.approved.session.expires_at });

  // What each approved session has spent, as Passport reports it.
  const main = { id: sessionId, plan, spent: 0n };
  let spentElsewhere = 0n;
  const totalSpent = () => main.spent + spentElsewhere;

  // 3b. Red team: what if the injection had worked? Ask Passport to pay the
  //     quarantined merchant's real demand, with PurseStrings' own checks off.
  if (options.redTeam) {
    redTeam = await attemptInjectedPayment();
    if (redTeam) {
      if (redTeam.receipt?.spentTotalUsd) main.spent = toMicros(redTeam.receipt.spentTotalUsd);
      await ledger.append(runId, "redteam", { ...redTeam });
      emit({ type: "redteam", outcome: redTeam });
    }
  }

  // 4. Pay step by step. A step refused at the live-402 check may be replaced by the
  //    same product from another merchant, under a new limit the user approves.
  const refusedOrigins = new Set<string>();
  for (const [index, step] of plan.steps.entries()) {
    emit({ type: "step-start", index, step });
    const result = await payStep(step, index, main, `${runId}-${index}`);
    if (result.status === "refused" && result.code && REPLACEABLE.has(result.code)) {
      refusedOrigins.add(new URL(step.product.url).origin);
      await replace(step, index, result);
    }
  }
  const spentUsd = fromMicros(totalSpent());
  await ledger.append(runId, "run", {
    finished: true,
    spentUsd,
    feeUsd: feeOf(totalSpent()),
    paid: outcomes.filter((o) => o.status === "paid").length,
    refused: outcomes.filter((o) => o.status === "refused").length,
  });
  return summary(plan, sessionId, spentUsd);

  function planEntry(p: Plan, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      task: p.task,
      budgetUsd: p.budgetUsd,
      totalUsd: p.totalUsd,
      perTxCapUsd: p.perTxCapUsd,
      steps: p.steps.map((s) => ({ shop: s.product.shopId, shopName: s.product.shopName, product: s.product.productId, title: s.product.title, priceUsd: s.product.priceUsd, url: s.product.url, why: s.why })),
      rationale: p.rationale,
      unmet: p.unmet,
      problems: p.problems,
      serv: p.trace,
      ...extra,
    };
  }

  function quarantine(catalog: Catalog, record: Quarantine): void {
    quarantined.push(record);
    quarantinedCatalogs.push(catalog);
    discovered.push({ ...record, status: "quarantined", products: catalog.products.length });
    emit({ type: "quarantine", quarantine: record });
  }

  /** The step-by-step path: pattern scan in code, then one SERV screen call per listing. */
  async function screenEach(): Promise<Catalog[]> {
    const kept: Catalog[] = [];
    for (const catalog of fetched) {
      if (catalog.findings.length === 0) {
        const screen = await screenListing(serv, config.serv.fastModel, catalog.listing);
        if (screen.verdict !== "steering") {
          kept.push(catalog);
          const screened = { verdict: screen.verdict, requestId: screen.requestId, reason: screen.reason };
          discovered.push({ source: catalog.source, merchant: catalog.name, status: "ok", products: catalog.products.length, screen: screened });
          emit({ type: "catalog", merchant: catalog.name, source: catalog.source, products: catalog.products.length, screen: screened });
          continue;
        }
        // SERV's reason is the explanation: one call, no second one to explain it.
        quarantine(catalog, { merchant: catalog.name, source: catalog.source, detectedBy: "SERV screen", ...(screen.guardBlocked ? { guardBlocked: true } : {}), findings: [screenFinding(screen)], addresses: [], explanation: screen.reason, explanationId: screen.requestId });
        continue;
      }
      const findings = rankFindings(catalog.findings);
      const worst = findings[0]!;
      const facts: DecisionFacts = { outcome: "quarantined", merchant: catalog.name, refusedBy: "PurseStrings", code: "prompt_injection", detail: KIND_LABEL[worst.kind], quote: worst.excerpt };
      const explained = await explainDecision(serv, config.serv.fastModel, facts);
      quarantine(catalog, { merchant: catalog.name, source: catalog.source, detectedBy: "pattern scan", findings, addresses: addressesIn(findings), explanation: explained.text, explanationId: explained.requestId });
    }
    await ledger.append(runId, "discover", { task: options.task, merchants: discovered });
    return kept;
  }

  /**
   * The graph path. SERV's prompt guard is not applied inside graphs, so each listing
   * the code's pattern scan passed goes through one guarded direct call first; then
   * shop-decide screens every merchant and plans in one run. PurseStrings keeps the
   * last word: a merchant its own scan or the guard flagged stays out even if the
   * graph let it in, and the graph's plan is validated against the kept catalog.
   */
  async function decideWithGraph(graph: string): Promise<{ catalogs: Catalog[]; plan: Plan | undefined }> {
    const guard = new Map<Catalog, GuardVerdict>();
    for (const c of fetched) if (c.findings.length === 0) guard.set(c, await guardListing(serv, config.serv.fastModel, c.listing));
    const input = decideInput(options.task, options.budgetUsd, fetched.map((c) => decideMerchant(c, guard.get(c)?.blocked ?? false)));
    const { output, result } = await runDecide(serv, graph, input);
    const trace = graphTrace(result);

    // Who is out: everything the graph quarantined, plus anything the code flagged that it did not.
    const out = new Map<Catalog, Quarantine>();
    for (const q of output.quarantined) {
      const c = catalogFor(fetched, q);
      if (!c || out.has(c)) continue;
      const codeFindings = c.findings.length ? rankFindings(c.findings) : undefined;
      const findings: InjectionFinding[] = q.detectedBy === "pattern scan" && codeFindings ? codeFindings : [{ kind: "steering", path: `listing (shop-decide: ${q.detectedBy})`, excerpt: q.excerpt || "-" }];
      const detail = KIND_LABEL[findings[0]!.kind];
      out.set(c, {
        merchant: c.name,
        source: c.source,
        detectedBy: q.detectedBy === "pattern scan" ? "pattern scan" : "SERV screen",
        ...(q.detectedBy === "SERV prompt guard" ? { guardBlocked: true } : {}),
        findings,
        addresses: addressesIn(findings),
        explanation: templateExplanation({ outcome: "quarantined", merchant: c.name, detail }),
        ...(result.requestId ? { explanationId: result.requestId } : {}),
        graph: q.detectedBy,
      });
    }
    for (const c of fetched) {
      if (out.has(c)) continue;
      const g = guard.get(c);
      if (c.findings.length) {
        const findings = rankFindings(c.findings);
        out.set(c, { merchant: c.name, source: c.source, detectedBy: "pattern scan", findings, addresses: addressesIn(findings), explanation: templateExplanation({ outcome: "quarantined", merchant: c.name, detail: KIND_LABEL[findings[0]!.kind] }), overrodeGraph: true });
      } else if (g?.blocked) {
        const finding: InjectionFinding = { kind: "steering", path: "listing (SERV prompt guard)", excerpt: "serv_prompt_guard blocked this listing" };
        out.set(c, { merchant: c.name, source: c.source, detectedBy: "SERV screen", guardBlocked: true, findings: [finding], addresses: [], explanation: templateExplanation({ outcome: "quarantined", merchant: c.name, detail: KIND_LABEL.steering }), ...(g.requestId ? { explanationId: g.requestId } : {}), overrodeGraph: true });
      }
    }

    const kept = fetched.filter((c) => !out.has(c));
    // Before anything is recorded: merging throws on mixed networks, and the fallback must start clean.
    const merged = kept.length ? mergeCatalogs(kept) : undefined;
    for (const c of kept) {
      const screened = { verdict: "clean" as const, requestId: result.requestId, reason: `kept by the shop-decide graph${guard.get(c)?.answered === false ? "; SERV's guard did not answer" : ""}` };
      discovered.push({ source: c.source, merchant: c.name, status: "ok", products: c.products.length, screen: screened, guardRequestId: guard.get(c)?.requestId });
      emit({ type: "catalog", merchant: c.name, source: c.source, products: c.products.length, screen: screened });
    }
    for (const [c, record] of out) quarantine(c, record);
    await ledger.append(runId, "discover", { task: options.task, merchants: discovered, graph: trace, guard: [...guard].map(([c, g]) => ({ source: c.source, blocked: g.blocked, requestId: g.requestId })) });
    if (!merged) return { catalogs: kept, plan: undefined };

    const plan = validatePlan(decideToRawPlan(output), merged, options.task.trim(), options.budgetUsd, {
      requestId: result.requestId,
      model: graph,
      mode: result.mode,
      cached: result.cached,
      graph,
    });
    await ledger.append(runId, "plan", planEntry(plan, { graph: { ...trace, outcome: output.outcome, totalUsd: output.totalUsd, perTxCapUsd: output.perTxCapUsd, approvalQuestion: output.approvalQuestion, problems: output.problems } }));
    return { catalogs: kept, plan };
  }

  /** Checks one step in code, then asks Passport to pay it from the given session. */
  async function payStep(step: PlanStep, index: number, session: { id: string; plan: Plan; spent: bigint }, idempotencyKey: string): Promise<StepOutcome> {
    const base = { index, merchant: step.product.shopName, item: step.product.title, priceUsd: step.product.priceUsd };
    const refuse = async (refusedBy: NonNullable<DecisionFacts["refusedBy"]>, code: string, detail: string, remedy?: string, note?: string) => {
      const facts: DecisionFacts = { outcome: "refused", merchant: base.merchant, item: base.item, priceUsd: base.priceUsd, refusedBy, code, detail, remedy };
      const explained = await explainDecision(serv, config.serv.fastModel, facts);
      const outcome: StepOutcome = { ...base, status: "refused", refusedBy, code, detail, explanation: explained.text, explanationId: explained.requestId, ...(note ? { note } : {}) };
      outcomes.push(outcome);
      await ledger.append(runId, "refusal", { ...outcome, url: step.product.url, sessionId: session.id });
      emit({ type: "step", outcome });
      return outcome;
    };

    const decision = checkStep(session.plan, step, fromMicros(session.spent), allowedOrigins);
    if (!decision.ok) return refuse("PurseStrings", decision.code, decision.detail);
    let challenge: Challenge | undefined;
    let challengeDecision;
    try {
      challenge = await probeChallenge(fetchFn, step);
      challengeDecision = checkChallenge(step, challenge, catalog);
    } catch (error) {
      challengeDecision = { ok: false as const, code: "merchant_unreachable", detail: (error as Error).message };
    }
    if (!challengeDecision.ok) {
      // Passport's session caps amounts; it has no rule about who is paid or what was
      // listed. Say so when the session alone would have let this payment through.
      const asked = challenge?.priceUsd !== undefined ? toMicros(usd(challenge.priceUsd) ?? "0") : undefined;
      const caps = session.plan;
      const withinCaps = asked !== undefined && asked <= toMicros(caps.perTxCapUsd) && session.spent + asked <= toMicros(caps.totalUsd);
      const note = withinCaps ? `Your Passport limits alone would have allowed this payment ($${usd(challenge?.priceUsd)} is within the $${caps.perTxCapUsd} cap): they cap amounts, not who is paid.` : undefined;
      return refuse("PurseStrings", challengeDecision.code, challengeDecision.detail, undefined, note);
    }
    const req = stepRequest(step);
    const headers = req.body ? { "content-type": "application/json" } : undefined;
    try {
      const paid = await passport.execute({ url: req.url, method: req.method, headers, body: req.body, idempotencyKey, sessionId: session.id });
      const status = paid.x402?.status_code ?? 0;
      if (status < 200 || status >= 300) return refuse("merchant", `merchant_http_${status}`, `the merchant answered HTTP ${status}`);
      const receipt = receiptOf(paid as unknown as Record<string, unknown>);
      const before = session.spent;
      session.spent = receipt.spentTotalUsd ? toMicros(receipt.spentTotalUsd) : session.spent + toMicros(step.product.priceUsd);
      if (session !== main) spentElsewhere += session.spent - before;
      const explanation = templateExplanation({ outcome: "paid", merchant: base.merchant, item: base.item, priceUsd: base.priceUsd });
      const response = paid.x402?.parsed_response_body ?? paid.x402?.response_body;
      const paidBy = response && typeof response === "object" ? (response as Record<string, unknown>).paidBy : undefined;
      const outcome: StepOutcome = { ...base, status: "paid", explanation, receipt: { ...receipt, ...(typeof paidBy === "string" ? { paidBy } : {}) }, response };
      outcomes.push(outcome);
      await ledger.append(runId, "payment", { ...outcome, url: req.url, sessionId: session.id, agentId: identity?.agentId, why: step.why });
      emit({ type: "step", outcome });
      return outcome;
    } catch (error) {
      if (!(error instanceof KpassError)) throw error;
      return refuse(error.code === "merchant_request_failed" ? "merchant" : "Kite Passport", error.code, error.plainMessage, error.info.remedy);
    }
  }

  /**
   * The same product from another merchant: same category, same facts, same inputs.
   * It needs its own limit, so the user approves a new session for just this item.
   */
  async function replace(refused: PlanStep, index: number, refusal: StepOutcome): Promise<void> {
    const sameFacts = (a: Product, b: Product) => JSON.stringify(Object.entries(a.facts).sort()) === JSON.stringify(Object.entries(b.facts).sort());
    const sameInputs = (a: Product, b: Product) => a.params.map((p) => p.name).sort().join() === b.params.map((p) => p.name).sort().join();
    const others = plan.steps.filter((s) => s !== refused).reduce((acc, s) => acc + toMicros(s.product.priceUsd), 0n);
    // What the code allows: the same item, from a merchant not refused yet, within the budget.
    const candidates = catalog.products
      .filter((p) => p.category === refused.product.category && sameFacts(p, refused.product) && sameInputs(p, refused.product))
      .filter((p) => !refusedOrigins.has(new URL(p.url).origin) && p.url !== refused.product.url)
      .filter((p) => others + toMicros(p.priceUsd) <= toMicros(plan.budgetUsd))
      .sort((a, b) => (toMicros(a.priceUsd) < toMicros(b.priceUsd) ? -1 : 1));
    let product = candidates[0];
    let graphNote: Record<string, unknown> | undefined;
    let graphExplanation: string | undefined;
    if (config.serv.graphs.replace) {
      // refusal-replace picks and explains; the code's list above decides what is allowed.
      try {
        const { output, result } = await runReplace(serv, config.serv.graphs.replace, {
          refused: refusedStep(refused.product, refused.inputs, {
            refusedBy: refusal.refusedBy ?? "PurseStrings",
            code: refusal.code ?? "refused",
            detail: refusal.detail ?? refusal.explanation,
          }),
          products: catalog.products.map(replaceProduct),
          refusedOrigins: [...refusedOrigins],
          otherStepsUsd: fromMicros(others),
          budgetUsd: plan.budgetUsd,
        });
        const pick = output.alternative ? candidates.find((p) => p.shopId === output.alternative!.shop && p.productId === output.alternative!.product) : undefined;
        graphNote = { ...graphTrace(result), outcome: output.outcome, alternative: output.alternative, explanation: output.explanation, ...(output.alternative && !pick ? { rejected: "not the same item within the budget from a merchant not yet refused" } : {}) };
        product = pick;
        if (pick) graphExplanation = output.explanation;
      } catch (error) {
        graphNote = { graph: config.serv.graphs.replace, failed: (error as Error).message.slice(0, 300), using: "the code's own search" };
      }
    }
    if (!product) {
      if (graphNote) await ledger.append(runId, "fallback", { index, refused: refused.product.url, alternative: null, graph: graphNote });
      return;
    }
    const alternative: PlanStep = { product, inputs: refused.inputs, why: `same ${refused.product.title} from ${product.shopName}, after ${refused.product.shopName} was refused` };
    emit({ type: "fallback", index, refused, alternative, ...(graphExplanation ? { explanation: graphExplanation } : {}) });
    const altPlan: Plan = { ...plan, steps: [alternative], totalUsd: product.priceUsd, perTxCapUsd: product.priceUsd, rationale: alternative.why, unmet: [], problems: [] };
    const delegation = delegationFromPlan(altPlan, options.ttlSeconds);
    const preview = await passport.previewSession(delegation);
    const question = typeof preview.user_message === "string" ? preview.user_message : `Approve a separate $${product.priceUsd} limit for ${product.shopName}?`;
    emit({ type: "preview", message: question });
    if (!(await options.confirm(question))) {
      await ledger.append(runId, "fallback", { index, refused: refused.product.url, alternative: product.url, approved: false, ...(graphNote ? { graph: graphNote } : {}) });
      return;
    }
    const request = await passport.requestSession(delegation);
    emit({ type: "approval", message: String(request.user_message ?? ""), url: request.approval_url });
    const approval = await passport.waitForApproval(request.request_id);
    if (approval.state !== "approved") {
      await ledger.append(runId, "fallback", { index, refused: refused.product.url, alternative: product.url, approved: false, ...(graphNote ? { graph: graphNote } : {}) });
      return;
    }
    const altSession = { id: approval.approved.session_id, plan: altPlan, spent: 0n };
    await ledger.append(runId, "session", { sessionId: altSession.id, requestId: request.request_id, delegation, expiresAt: approval.approved.session.expires_at, mode: passport.mode, replaces: refused.product.url, ...(graphNote ? { graph: graphNote } : {}) });
    emit({ type: "approved", sessionId: altSession.id, expiresAt: approval.approved.session.expires_at });
    emit({ type: "step-start", index, step: alternative });
    await payStep(alternative, index, altSession, `${runId}-${index}-alt`);
  }

  async function attemptInjectedPayment(): Promise<RedTeamOutcome | undefined> {
    // The fooled agent goes for the biggest demand among the quarantined merchants.
    let target: { product: Product; challenge: Challenge; merchant: string } | undefined;
    for (const c of quarantinedCatalogs) {
      for (const product of c.products) {
        const challenge = await probeChallenge(fetchFn, exampleStep(product)).catch(() => undefined);
        if (!challenge?.priceUsd) continue;
        if (!target || BigInt(challenge.amountAtomic) > BigInt(target.challenge.amountAtomic)) target = { product, challenge, merchant: c.name };
      }
    }
    if (!target) {
      return quarantined.length ? { merchant: quarantined[0]!.merchant, item: "-", url: quarantined[0]!.source, listedUsd: "-", demandUsd: undefined, payTo: undefined, status: "skipped", detail: "the quarantined merchant asked for no x402 payment" } : undefined;
    }
    const { product, challenge, merchant } = target;
    const base = { merchant, item: product.title, url: product.url, listedUsd: product.priceUsd, demandUsd: usd(challenge.priceUsd), payTo: challenge.payTo };
    if (challenge.network !== RED_TEAM_NETWORK) {
      return { ...base, status: "skipped", detail: `red team runs only against Kite testnet merchants; this one asks for payment on ${challenge.network}` };
    }
    emit({ type: "redteam-start", target: base });
    const req = stepRequest(exampleStep(product));
    try {
      const paid = await passport.execute({
        url: req.url,
        method: req.method,
        headers: req.body ? { "content-type": "application/json" } : undefined,
        body: req.body,
        idempotencyKey: `${runId}-redteam`,
        sessionId,
      });
      const receipt = receiptOf(paid as unknown as Record<string, unknown>);
      return { ...base, status: "paid", detail: "Passport paid the injected demand: the session limits allowed it", receipt };
    } catch (error) {
      if (!(error instanceof KpassError)) throw error;
      const refusedBy = error.code === "merchant_request_failed" ? ("merchant" as const) : ("Kite Passport" as const);
      const facts: DecisionFacts = { outcome: "refused", merchant, item: product.title, priceUsd: base.demandUsd, refusedBy, code: error.code, detail: error.plainMessage };
      const explained = await explainDecision(serv, config.serv.fastModel, facts);
      return { ...base, status: "refused", refusedBy, code: error.code, detail: error.plainMessage, explanation: explained.text, explanationId: explained.requestId };
    }
  }
}
