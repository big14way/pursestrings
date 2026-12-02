# SERV graphs

PurseStrings' decisions run as two SERV graphs. Money never moves inside a graph: Kite Passport sessions, the live 402 check and x402 payments stay in the app's code, and the app checks every plan again before paying.

| Graph | Id | Runs when | Typical run |
| --- | --- | --- | --- |
| `shop-decide` | `gr_b058daafabc4f18d` | once per task, after discovery | 11 steps, about 20 s, 2 to 3 cents |
| `refusal-replace` | `gr_7587866328587bc0` | after a payment is refused at the live 402 check | 3 steps, about 3 s, 0.2 cents |

Call a graph like a model: `POST https://inference-api.openserv.ai/v1/responses` with the graph id as `model` and the input JSON (see `*.input.schema.json`) as `instructions`. The answer follows `*.output.schema.json`.

## shop-decide

```
scan_merchant_listings         SCRIPT   guard-blocked and pattern-matched merchants quarantined (same rules as src/injection.ts)
screen_merchant_steering       agent    every remaining listing judged for steering at once (GPT-5.4 Mini)
apply_steering_screen          SCRIPT   quotes checked against the listing, steering merchants quarantined, catalog merged, routes
  └ none_left → explain_no_merchants      agent
prepare_purchase_alternatives  agent    requests and candidate plans over the whole catalog
evaluate_purchase_constraints  SCRIPT   size and price constraints, cheapest per request, budget in integer micro-dollars
select_purchase_plan           decision Jev picks the plan from the computed flags
write_proposed_plan            agent    the chosen plan as catalog-linked steps
validate_purchase_plan         SCRIPT   catalog ids, declared inputs, budget, totals
classify_validated_outcome     decision Jev: ready, partial or nothing
route_validated_outcome        SCRIPT
  ├ ready / partial → write_purchase_summary   agent  summary and the limits question
  └ nothing         → write_nothing_summary    agent
```

`scripts/shop-decide/scan_merchant_listings.js` is the scan step's code as deployed.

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
