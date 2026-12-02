# SERV graphs

PurseStrings' decisions run as two SERV graphs. Money never moves inside a graph: Kite Passport sessions, the live 402 check and x402 payments stay in the app's code, and the app checks every plan again before paying.

| Graph | Id | Runs when | Typical run |
| --- | --- | --- | --- |
| `shop-decide` | `gr_b058daafabc4f18d` | once per task, after discovery | 11 steps, 15 to 20 s, 2 to 3 cents |
| `refusal-replace` | `gr_7587866328587bc0` | after a payment is refused at the live 402 check | 3 steps, about 3 s, 0.2 cents |

Call a graph like a model: `POST https://inference-api.openserv.ai/v1/responses` with the graph id as `model` and the input JSON (see `*.input.schema.json`) as `instructions`. The answer follows `*.output.schema.json`.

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

## shop-decide

```
scan_merchant_listings         SCRIPT   guard-blocked and pattern-matched merchants quarantined (same rules as src/injection.ts)
screen_merchant_steering       agent    every remaining listing judged for steering at once (GPT-5.4 Mini)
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
- **Live checks** after the fixes: "1GB data under $0.50 for +2348012345678 and a ride quote from Yaba to Victoria Island" gave the same plan on every run (QuickData data $0.28, RideMate quote $0.02, MegaDeals and DataDash quarantined). With "book a ride", one CLI run booked the ride and the next chose a fare quote, saying the booking had no phone number although the task gives one. Two sentences added to the planning agent's goal (`prepare_purchase_alternatives.goal.txt`: one value can fill several steps; "book" means the booking product) fixed it: the booking with the phone number in 3 of 3 runs, and the ride quote alone for a task with no phone number. A task without a phone number should buy only the ride quote; Jev still chose `no_purchase` in one of three runs although the code marked the ride-only plan valid.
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
