import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createDemoApp, DEFAULT_TASK } from "./server.ts";

/**
 * Records one run of the demo with SERV live and its decisions on the two SERV graphs,
 * approving the spending limits automatically, and writes recorded-graph-stream.json and
 * recorded-graph-run.json for the page's "Replay a run on the SERV graphs" button.
 * Needs SERV_API_KEY. Run from merchant/: node --env-file=../.env src/demo/record-graph-run.ts
 */

if (!process.env.SERV_API_KEY) throw new Error("SERV_API_KEY is required");
const { app } = createDemoApp({ env: { ...process.env, DEMO_SERV_MODE: "live", DEMO_SERV_GRAPHS: "on" }, answerTimeoutSeconds: 600 });
const created = (await (await app.request("/api/runs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ task: DEFAULT_TASK, redTeam: true }) })).json()) as { id: string };
const id = created.id;
let answered = 0;
for (;;) {
  await new Promise((r) => setTimeout(r, 1000));
  const run = (await (await app.request(`/api/runs/${id}`)).json()) as { status: string; question?: string; messages: Array<{ type: string }> };
  if (run.status === "waiting" && run.question) {
    await app.request(`/api/runs/${id}/answer`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ approve: true }) });
    answered++;
    continue;
  }
  if (run.status === "done" || run.status === "error") {
    const day = new Date().toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
    const note = `Recorded ${day} on this demo with SERV live and its decisions on the two SERV graphs: shop-decide (gr_b058daafabc4f18d) screened the merchants and planned, refusal-replace (gr_7587866328587bc0) found the stand-in after a refusal. SERV's prompt guard ran as a direct call before the graph. Kite Passport simulator; limits approved automatically (${answered}).`;
    const entries = (await (await app.request(`/api/runs/${id}/ledger`)).json()) as { entries: unknown[] };
    const dir = import.meta.dirname;
    writeFileSync(join(dir, "recorded-graph-stream.json"), JSON.stringify({ note, runId: id, task: DEFAULT_TASK, messages: run.messages }, null, 1) + "\n");
    writeFileSync(join(dir, "recorded-graph-run.json"), JSON.stringify({ note, entries: entries.entries }, null, 1) + "\n");
    console.log(run.status, id, run.messages.map((m) => (m as { type: string; event?: { type: string } }).event?.type ?? m.type).join(" "));
    process.exit(run.status === "done" ? 0 : 1);
  }
}
