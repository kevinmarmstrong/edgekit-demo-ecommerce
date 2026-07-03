Audience: demo-team

# Ecommerce deterministic browser lane QA evidence

Generated: 2026-07-03T07:23:24.031Z

## What ran

A real headless Chrome session opened http://127.0.0.1:5173/?agentMode=scripted from the repo-local Vite server, verified the deterministic lane/telemetry/audit panels are visible, and executed the browser-resident deterministic QA harness.

## Required surfaces observed

- deterministic lane panel: true
- telemetry panel: true
- audit panel: true
- sidecar approval payload: {"productId":"pegasus","quantity":1,"size":"10"}
- sidecar cart before approval: No items yet
- sidecar cart after approval: 1x Nike Air Zoom Pegasus (size 10)
- telemetry events: search.completed, approval.requested, approval.approved, mutation.started, mutation.completed, cart.outcome, search.completed, approval.requested, approval.rejected, cart.outcome
- audit entries: 8
- canary approval product: pegasus
- cart outcome: 1x Nike Air Zoom Pegasus (size 10)

The sidecar prompt path proposes {"productId":"pegasus","quantity":1,"size":"10"} while the cart remains No items yet, then approved host-owned mutation changes the cart to 1x Nike Air Zoom Pegasus (size 10). The deterministic harness also covers search, approval requested, approval approved, approval rejected, host-owned mutation started/completed, and cart outcome; the rejected path records an unchanged cart outcome.

## Artifacts

- raw evidence: qa-artifacts/2026-07-03/ecommerce-deterministic-browser-lane/evidence.json
- screenshot: qa-artifacts/2026-07-03/ecommerce-deterministic-browser-lane/ecommerce-deterministic-lane.png
