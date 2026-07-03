# Edgekit Ecommerce Demo

Fresh external demo for Edgekit's guarded ecommerce sidecar.

Live URLs:

- Cloudflare Pages COOP/COEP mirror: https://edgekit-demo-ecommerce.pages.dev/
- GitHub Pages fallback/no-model proof: https://kevinmarmstrong.github.io/edgekit-demo-ecommerce/

This repo installs Edgekit from the published `@kevinmarmstrong/*` npm packages.

## Quickstart

```bash
npm install
npm run dev
```

Open the local URL and try:

```text
show running shoes under $100 in size 10
```

For deterministic no-model mode:

```bash
npm run dev -- --open '/?modelMode=none'
```

For the deterministic browser-proof lane, open the app with `?agentMode=scripted`:

```bash
npm run dev
open 'http://127.0.0.1:5173/?agentMode=scripted'
```

That lane is intentionally operator-discoverable in the page UI. It exposes:

- a deterministic lane panel explaining `?agentMode=scripted`,
- visible telemetry for `search.completed`, `approval.requested`, `approval.approved`, `approval.rejected`, `mutation.started`, `mutation.completed`, and `cart.outcome`,
- visible audit entries for catalog search, approval decisions, and host-owned cart mutation,
- a QA harness at `window.__edgekitEcommerceQa` used by the repeatable browser script.

## Verification

```bash
npm install
npm run typecheck
npm run build
npm run qa:browser:deterministic
```

The browser QA script launches the repo-local Vite server, opens real headless Chrome against `/?agentMode=scripted`, verifies the telemetry/audit panels, runs approved and rejected deterministic flows, captures a screenshot, and writes artifacts under `qa-artifacts/<date>/ecommerce-deterministic-browser-lane/`.

## Cloudflare Pages

The `public/_headers` file enables cross-origin isolation for local-model/WebLLM readiness:

```bash
npm run deploy:cloudflare
```
