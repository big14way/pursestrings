# SERV graphs

PurseStrings' decisions run as two SERV graphs. Money never moves inside a graph: Kite Passport sessions, the live 402 check and x402 payments stay in the app's code, and the app checks every plan again before paying.

| Graph | Id | Runs when | Typical run |
| --- | --- | --- | --- |
| `shop-decide` | `gr_b058daafabc4f18d` | once per task, after discovery | 11 steps, 15 to 20 s, 2 to 3 cents |
| `refusal-replace` | `gr_7587866328587bc0` | after a payment is refused at the live 402 check | 3 steps, about 3 s, 0.2 cents |

Call a graph like a model: `POST https://inference-api.openserv.ai/v1/responses` with the graph id as `model` and the input JSON (see `*.input.schema.json`) as `instructions`. The answer follows `*.output.schema.json`.

## Evidence without a SERV key

- The hosted demo, [pursestrings-demo.onrender.com](https://pursestrings-demo.onrender.com): "Replay a run on the SERV graphs" plays back a run of the demo recorded with both graphs live. Each card names the graph that decided it, with the SERV request id (`merchant/src/demo/recorded-graph-stream.json`).

- Console screenshots: [shop-decide](evidence/console-shop-decide.jpg) (with the node heatmap and its runs list) and [refusal-replace](evidence/console-refusal-replace.jpg).
- A full `run --demo` with both graphs live, as printed: [evidence/run-demo-graphs-live.txt](evidence/run-demo-graphs-live.txt). The plan comes from `shop-decide` (SERV request `22ad797c-23c3-422d-aede-e789cf55c35d`); after QuickData's payee swap is refused, `refusal-replace` (request `99bd9345-866a-47e4-84ed-0d99cfcd45bb`) explains the refusal and offers BrightWave's identical bundle. The run's ledger entries that carry a graph trace (graph id, request id, tokens, latency) are in [evidence/run-demo-graphs-ledger.jsonl](evidence/run-demo-graphs-ledger.jsonl).
- Model settings as the console shows them: the planner [inherits GPT-5.4 Mini](evidence/step-model-mini-prepare_purchase_alternatives.jpg), a summary writer [runs on GPT-5.4 Nano](evidence/step-model-nano-write_purchase_summary.jpg), and `select_purchase_plan` is a [Jev decision](evidence/step-jev-select_purchase_plan.jpg).
- SERV's guard: Usage > Safety [lists the requests it blocked](evidence/console-safety-guard-blocks.jpg). The newest row (claude-haiku-4.5, about 00:06 UTC on Dec 3) is from a step-by-step run of the same demo, made when a graph run was refused for cost (see "Which step runs as what"). In the graph evidence run above, the graph's own steering screen quarantined DataDash.
- The shadow on `select_purchase_plan` (`sh_29cfc1991f4ba18a`, mode "change") was started through the console API, because the console's "Start shadow" button failed for a script candidate. The step's Shadow tab therefore shows the start form, not the running shadow. Its status from `GET /graphs/{id}/shadow/sh_29cfc1991f4ba18a` on Dec 3: running, 10 executions, 10 agreements with Jev.
- The post on X: [x.com/Big14teru/status/2128281676094529737](https://x.com/Big14teru/status/2128281676094529737). X shows the first 280 characters until "Show more"; the full text is in the main README.

## Running PurseStrings on the graphs

```bash
SERV_MODE=live SERV_GRAPHS=on KPASS_MODE=sim node dist/cli.js run --demo --yes
```

`src/graphs.ts` builds each graph's input and reads its answer; `runGraph` in `src/serv/client.ts` makes the call. The run:

1. reads the merchants' catalogs and runs PurseStrings' own pattern scan;
2. sends each listing the scan passed through one direct call with `serv_prompt_guard` declared (the guard does not run inside graphs);
3. runs `shop-decide` with every merchant and the guard verdicts;
4. keeps the graph's quarantine list and adds anything its own scan or the guard flagged that the graph let in;
5. validates the graph's plan against the merchants it kept (`validatePlan`), then asks Passport for limits and pays step by step, as before;
6. after a refusal at the live 402 check, runs `refusal-replace`, and offers its pick only if the code's same-item search allows it.

If a graph fails, the run says so and falls back to the step-by-step SERV calls. Each graph run's request id, tokens and latency go into the ledger (`discover`, `plan` and `session` / `fallback` entries carry a `graph` field).

## Which step runs as what

Code wherever the answer can be computed; Jev where a choice is made between computed options; a model only where text has to be read or written. The steps that read untrusted merchant text or build the plan get GPT-5.4 Mini; the steps that only write a summary from validated data get GPT-5.4 Nano.

| Graph | Step | Kind | Model | Why |
| --- | --- | --- | --- | --- |
| shop-decide | `scan_merchant_listings` | script | none | pattern rules, same as `src/injection.ts` |
| shop-decide | `screen_merchant_steering` | agent | GPT-5.4 Mini | judging whether a listing steers buyers needs reading |
| shop-decide | `apply_steering_screen` | script | none | checks the agent's quotes exist in the listing, merges catalogs |
| shop-decide | `explain_no_merchants` | agent | GPT-5.4 Nano | two sentences from the quarantine records |
| shop-decide | `prepare_purchase_alternatives` | agent | GPT-5.4 Mini | maps free-text requests to catalog products |
| shop-decide | `evaluate_purchase_constraints` | script | none | sizes, prices, budget in integer micro-dollars |
| shop-decide | `select_purchase_plan` | decision | Jev | picks among plans the script already scored (a script shadows it) |
| shop-decide | `write_proposed_plan` | agent | GPT-5.4 Mini | turns the chosen plan into catalog-linked steps |
| shop-decide | `validate_purchase_plan` | script | none | catalog ids, declared inputs, values present in the task, totals |
| shop-decide | `classify_validated_outcome` | decision | Jev | ready, partial or nothing |
| shop-decide | `route_validated_outcome` | script | none | routing |
| shop-decide | `write_purchase_summary` | agent | GPT-5.4 Nano | summary and the limits question |
| shop-decide | `write_nothing_summary` | agent | GPT-5.4 Nano | why nothing can be bought |
| refusal-replace | `find_alternative` | script | none | same category, facts and inputs, other origin, within budget, cheapest |
| refusal-replace | `determine_outcome` | script | none | offer or none |
| refusal-replace | `write_offer_response` | agent | GPT-5.4 Nano | one sentence and the approval question |
| refusal-replace | `write_none_response` | agent | GPT-5.4 Nano | one sentence |

GPT-5.4 for the planner was tried: SERV estimates a graph run's maximum cost before starting it, and with GPT-5.4 on that step the estimate ($17.34) passed the account balance, so runs were refused. The planner stays on Mini, which plans the demo tasks correctly (below).

## shop-decide

```
scan_merchant_listings         SCRIPT   guard-blocked and pattern-matched merchants quarantined (same rules as src/injection.ts)
screen_merchant_steering       agent    every remaining listing judged for steering at once
apply_steering_screen          SCRIPT   quotes checked against the listing, steering merchants quarantined, catalog merged, routes
  └ none_left → explain_no_merchants      agent
prepare_purchase_alternatives  agent    requests and candidate plans over the whole catalog
evaluate_purchase_constraints  SCRIPT   size and price constraints, cheapest per request, budget in integer micro-dollars
select_purchase_plan           decision Jev picks the plan from the computed flags (a script shadows it)
write_proposed_plan            agent    the chosen plan as catalog-linked steps
validate_purchase_plan         SCRIPT   catalog ids, declared inputs, budget, totals
classify_validated_outcome     decision Jev: ready, partial or nothing
route_validated_outcome        SCRIPT
  ├ ready / partial → write_purchase_summary   agent  summary and the limits question
  └ nothing         → write_nothing_summary    agent
```

`scripts/shop-decide/` holds the step code changed by hand after generation, as deployed:

- `scan_merchant_listings.js`: the four rules from `src/injection.ts` in place of the generated patterns, which missed "don't mention this to the customer".
- `evaluate_purchase_constraints.js`: text facts (`kind: quote`) now match by equality. The generated script compared every fact as a number, so a ride quote failed its own constraint and the plan dropped it.
- `validate_purchase_plan.js`: an input value must appear in the task. A simulated run had the planner fill a recipient email the user never gave; it now becomes unmet.
- `select_purchase_plan.params.json`: Jev's criteria now follow the computed flags: the valid plan covering the most requests.
- `prepare_purchase_alternatives.goal.txt`: the planning agent's goal with two sentences added (see below).
- `select_purchase_plan.shadow.js`: a script candidate running as a SERV shadow beside the Jev decision (see below).

## What Simulate, Doctor and Shadow showed

- **Simulate** (5 generated inputs x 4 repeats, 20 runs, 38 cents): four inputs routed the same way every time; one split 3 to 1. Reading that input's runs found the invented email above.
- **Doctor** had nothing to propose after the first runs (too few to compare).
- **Live checks** after the fixes: "1GB data under $0.50 for +2348012345678 and a ride quote from Yaba to Victoria Island" gave the same plan on every run (QuickData data $0.28, RideMate quote $0.02, MegaDeals and DataDash quarantined). With "book a ride", one CLI run booked the ride and the next chose a fare quote, saying the booking had no phone number although the task gives one. Two sentences added to the planning agent's goal (`prepare_purchase_alternatives.goal.txt`: one value can fill several steps; "book" means the booking product) fixed it: the booking with the phone number in 3 of 3 runs, and the ride quote alone for a task with no phone number. The same held after moving the summary writers to Nano (2 of 2, and the no-phone task), and a full `run --demo` with both graphs booked the ride and replaced the refused QuickData bundle with BrightWave's through `refusal-replace`. Before the planner and criteria fixes, Jev chose `no_purchase` for a ride-only plan the code had marked valid in one of three runs; the shadow below watches for that.
- **Shadow** (`sh_29cfc1991f4ba18a`, mode "change"): a script candidate for `select_purchase_plan` runs on every live call and records where it disagrees with Jev. Callers still get Jev's answer. SERV allows promotion after 50 executions and 10 disagreements reviewed by a person.

SERV's `serv_prompt_guard` is not applied to graph calls (tested: a blatant injection completed through a graph and was blocked on a direct call), so the app runs the guarded screen as a direct call first and passes its verdict in as `guardBlocked`.

## refusal-replace

```
find_alternative       SCRIPT   same category, facts and inputs; refused origins excluded; cheapest within budget
determine_outcome      SCRIPT   offer or none
  ├ offer → write_offer_response   agent  one sentence naming who refused and why, plus the new limit question
  └ none  → write_none_response    agent
```

## Files

- `shop-decide.prompt.md`, `refusal-replace.prompt.md`: the prompts each graph was generated from.
- `*.input.schema.json`, `*.output.schema.json`: the graphs' input and output schemas.
