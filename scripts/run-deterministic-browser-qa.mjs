import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const chromePath = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const today = new Date().toISOString().slice(0, 10)
const artifactDir = path.join(repoRoot, 'qa-artifacts', today, 'ecommerce-deterministic-browser-lane')
const chromeFlags = [
  '--headless=new',
  '--remote-debugging-port=0',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-background-networking',
]

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

async function waitFor(predicate, { timeoutMs = 15_000, intervalMs = 100, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs
  let lastError
  while (Date.now() < deadline) {
    try {
      const value = await predicate()
      if (value) return value
    } catch (error) {
      lastError = error
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`)
}

function launchVite() {
  const child = spawn('npm', ['run', 'dev', '--', '--host', '127.0.0.1', '--port', '5173'], {
    cwd: repoRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, BROWSER: 'none' },
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => { stdout += chunk.toString() })
  child.stderr.on('data', (chunk) => { stderr += chunk.toString() })
  return { child, stdout: () => stdout, stderr: () => stderr }
}

function launchChrome(url, userDataDir) {
  return new Promise((resolve, reject) => {
    const child = spawn(chromePath, [...chromeFlags, `--user-data-dir=${userDataDir}`, url], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stderr = ''
    let stdout = ''
    const failTimer = setTimeout(() => {
      reject(new Error(`Chrome did not expose DevTools endpoint. stdout=${stdout} stderr=${stderr}`))
    }, 15_000)
    child.stdout.on('data', (chunk) => { stdout += chunk.toString() })
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString()
      const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/)
      if (match) {
        clearTimeout(failTimer)
        resolve({ child, browserWsUrl: match[1], stdout: () => stdout, stderr: () => stderr })
      }
    })
    child.once('error', (error) => {
      clearTimeout(failTimer)
      reject(error)
    })
    child.once('exit', (code, signal) => {
      if (!stderr.includes('DevTools listening on')) {
        clearTimeout(failTimer)
        reject(new Error(`Chrome exited before DevTools endpoint was ready: code=${code} signal=${signal}`))
      }
    })
  })
}

class CdpSession {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl)
    this.nextId = 1
    this.pending = new Map()
    this.console = []
    this.ws.addEventListener('message', (event) => {
      const message = JSON.parse(event.data)
      if (message.method === 'Runtime.consoleAPICalled') this.console.push(message.params)
      if (message.method === 'Runtime.exceptionThrown') this.console.push({ type: 'exception', ...message.params })
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id)
        this.pending.delete(message.id)
        if (message.error) reject(new Error(JSON.stringify(message.error)))
        else resolve(message.result)
      }
    })
  }

  async ready() {
    if (this.ws.readyState === WebSocket.OPEN) return
    await once(this.ws, 'open')
  }

  send(method, params = {}) {
    const id = this.nextId++
    const promise = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }))
    this.ws.send(JSON.stringify({ id, method, params }))
    return promise
  }

  close() {
    this.ws.close()
  }
}

async function getPageWebSocket(baseDevtoolsUrl, expectedUrl) {
  return waitFor(async () => {
    const response = await fetch(`${baseDevtoolsUrl}/json/list`)
    const pages = await response.json()
    return pages.find((page) => page.type === 'page' && page.url?.startsWith(expectedUrl))?.webSocketDebuggerUrl
  }, { label: 'Chrome page target' })
}

async function evaluate(session, expression) {
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      const result = await session.send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
      })
      if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails, null, 2))
      return result.result.value
    } catch (error) {
      if (!/Execution context was destroyed|Cannot find context/.test(error.message) || attempt === 5) throw error
      await new Promise((resolve) => setTimeout(resolve, 250 * attempt))
    }
  }
}

async function main() {
  await fs.mkdir(artifactDir, { recursive: true })
  const vite = launchVite()
  let chrome
  let session
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'edgekit-ecommerce-qa-'))
  const baseUrl = 'http://127.0.0.1:5173/?agentMode=scripted'
  try {
    await waitFor(async () => {
      const response = await fetch(baseUrl)
      return response.ok
    }, { label: 'Vite ecommerce dev server' })

    chrome = await launchChrome(baseUrl, userDataDir)
    const devtoolsBaseUrl = chrome.browserWsUrl.replace(/^ws:/, 'http:').replace(/\/devtools\/browser\/.+$/, '')
    const pageWsUrl = await getPageWebSocket(devtoolsBaseUrl, 'http://127.0.0.1:5173/')
    session = new CdpSession(pageWsUrl)
    await session.ready()
    await session.send('Page.enable')
    await session.send('Runtime.enable')
    await waitFor(() => evaluate(session, 'document.readyState === "complete"'), { label: 'document complete' })
    await waitFor(() => evaluate(session, '!!window.__edgekitEcommerceQa'), { label: 'deterministic QA harness' })

    const surfaceEvidence = await evaluate(session, `(() => ({
      title: document.title,
      hasDeterministicPanel: !!document.querySelector('[data-testid="deterministic-lane-panel"]'),
      hasTelemetryPanel: !!document.querySelector('[data-testid="telemetry-panel"]'),
      hasAuditPanel: !!document.querySelector('[data-testid="audit-panel"]'),
      initialSummary: document.querySelector('#lane-summary')?.textContent,
      url: location.href,
      userAgent: navigator.userAgent,
    }))()`)

    const sidecarFlow = await evaluate(session, `(async () => {
      const prompt = 'Find Nike Air Zoom Pegasus in size 10 under $100, explain the match, and add it to cart only after approval.'
      const wait = (predicate, timeoutMs = 20000) => new Promise((resolve, reject) => {
        const deadline = Date.now() + timeoutMs
        const tick = () => {
          try { if (predicate()) return resolve(true) } catch {}
          if (Date.now() > deadline) return reject(new Error('wait timed out'))
          setTimeout(tick, 100)
        }
        tick()
      })
      const allElements = (root = document) => {
        const elements = Array.from(root.querySelectorAll('*'))
        for (const el of [...elements]) {
          if (el.shadowRoot) elements.push(...allElements(el.shadowRoot))
        }
        return elements
      }
      const pageText = () => [document.body.innerText, ...allElements().map((el) => el.shadowRoot ? el.shadowRoot.textContent : '')].filter(Boolean).join('\\n')
      const input = allElements().find((el) => /^(TEXTAREA|INPUT)$/.test(el.tagName) && !el.disabled)
        || allElements().find((el) => el.isContentEditable || el.getAttribute('role') === 'textbox')
      if (!input) throw new Error('No prompt input found')
      input.focus()
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set
      if (setter) setter.call(input, prompt)
      else if ('value' in input) input.value = prompt
      else input.textContent = prompt
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.dispatchEvent(new Event('change', { bubbles: true }))
      const send = allElements().find((el) => el.tagName === 'BUTTON' && /send/i.test(el.textContent || '') && !el.disabled)
      if (!send) throw new Error('No send button found')
      send.click()
      await wait(() => /Approve addToCart\\?|Approval is required/i.test(pageText()))
      const awaiting = pageText()
      const payloadStart = awaiting.indexOf('{"productId"')
      const approvalPayload = payloadStart >= 0 ? awaiting.slice(payloadStart).split(String.fromCharCode(10))[0] : ''
      const cartBefore = document.querySelector('#cart-state')?.textContent || ''
      const approve = allElements().find((el) => el.tagName === 'BUTTON' && /approve/i.test(el.textContent || '') && !el.disabled)
      if (!approve) throw new Error('No approval button found')
      approve.click()
      await wait(() => /Added Nike Air Zoom Pegasus|CART\\n1x Nike Air Zoom Pegasus|Nike Air Zoom Pegasus \\(size 10\\)/i.test(pageText()))
      return {
        awaiting,
        approvalPayload,
        cartBefore,
        cartAfter: document.querySelector('#cart-state')?.textContent || '',
        pageText: pageText(),
      }
    })()`)

    const flowEvidence = await evaluate(session, `window.__edgekitEcommerceQa.runApprovedAndRejectedFlow().then((evidence) => ({
      evidence,
      laneSummary: document.querySelector('#lane-summary')?.textContent,
      telemetryText: document.querySelector('#telemetry-output')?.textContent,
      auditText: document.querySelector('#audit-output')?.textContent,
      cartText: document.querySelector('#cart-state')?.textContent,
      visibleText: document.body.innerText,
    }))`)

    const eventTypes = flowEvidence.evidence.telemetry.map((event) => event.type)
    const requestedApproval = flowEvidence.evidence.telemetry.find((event) => event.type === 'approval.requested')
    for (const required of ['search.completed', 'approval.requested', 'approval.approved', 'approval.rejected', 'mutation.started', 'mutation.completed', 'cart.outcome']) {
      assert(eventTypes.includes(required), `missing telemetry event ${required}`)
    }
    assert(surfaceEvidence.hasDeterministicPanel, 'deterministic lane panel is not visible')
    assert(surfaceEvidence.hasTelemetryPanel, 'telemetry panel is not visible')
    assert(surfaceEvidence.hasAuditPanel, 'audit panel is not visible')
    assert(sidecarFlow.cartBefore === 'No items yet', 'sidecar mutated cart before approval')
    assert(sidecarFlow.approvalPayload.includes('"productId":"pegasus"'), 'sidecar approval payload did not target pegasus')
    assert(sidecarFlow.cartAfter === '1x Nike Air Zoom Pegasus (size 10)', 'sidecar approval did not add Nike Air Zoom Pegasus')
    assert(!sidecarFlow.cartAfter.includes('New Balance Fresh Foam'), 'sidecar approval added New Balance Fresh Foam')
    assert(flowEvidence.evidence.auditEntries.length >= 7, 'audit trail missing expected entries')
    assert(flowEvidence.evidence.cart.length === 1, 'approved cart mutation did not add exactly one item')
    assert(requestedApproval?.productId === 'pegasus', 'Nike Pegasus prompt did not request approval for pegasus')
    assert(flowEvidence.evidence.cart[0]?.productId === 'pegasus', 'Nike Pegasus prompt did not add pegasus after approval')
    assert(flowEvidence.cartText === flowEvidence.evidence.cartState && !flowEvidence.cartText.includes('No items yet'), 'approved cart mutation did not update visible cart')
    assert(flowEvidence.cartText.includes('Nike Air Zoom Pegasus'), 'approved cart mutation did not show Nike Air Zoom Pegasus')
    assert(!flowEvidence.cartText.includes('New Balance Fresh Foam'), 'approved cart mutation incorrectly selected New Balance Fresh Foam')
    assert(flowEvidence.laneSummary.includes('approval.rejected'), 'lane summary does not include rejected approval evidence')
    assert(flowEvidence.visibleText.includes('Use ?agentMode=scripted'), 'operator discoverability copy missing')

    const screenshot = await session.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true })
    const screenshotPath = path.join(artifactDir, 'ecommerce-deterministic-lane.png')
    await fs.writeFile(screenshotPath, Buffer.from(screenshot.data, 'base64'))

    const evidence = {
      generatedAt: new Date().toISOString(),
      chromePath,
      chromeFlags,
      baseUrl,
      surfaceEvidence,
      sidecarFlow,
      flowEvidence: flowEvidence.evidence,
      consoleMessages: session.console,
      screenshotPath: path.relative(repoRoot, screenshotPath),
    }
    const evidenceJsonPath = path.join(artifactDir, 'evidence.json')
    await fs.writeFile(evidenceJsonPath, `${JSON.stringify(evidence, null, 2)}\n`)

    const report = `Audience: demo-team

# Ecommerce deterministic browser lane QA evidence

Generated: ${evidence.generatedAt}

## What ran

A real headless Chrome session opened ${baseUrl} from the repo-local Vite server, verified the deterministic lane/telemetry/audit panels are visible, and executed the browser-resident deterministic QA harness.

## Required surfaces observed

- deterministic lane panel: ${surfaceEvidence.hasDeterministicPanel}
- telemetry panel: ${surfaceEvidence.hasTelemetryPanel}
- audit panel: ${surfaceEvidence.hasAuditPanel}
- sidecar approval payload: ${sidecarFlow.approvalPayload}
- sidecar cart before approval: ${sidecarFlow.cartBefore}
- sidecar cart after approval: ${sidecarFlow.cartAfter}
- telemetry events: ${eventTypes.join(', ')}
- audit entries: ${flowEvidence.evidence.auditEntries.length}
- canary approval product: ${requestedApproval?.productId}
- cart outcome: ${flowEvidence.evidence.cartState}

The sidecar prompt path proposes ${sidecarFlow.approvalPayload} while the cart remains ${sidecarFlow.cartBefore}, then approved host-owned mutation changes the cart to ${sidecarFlow.cartAfter}. The deterministic harness also covers search, approval requested, approval approved, approval rejected, host-owned mutation started/completed, and cart outcome; the rejected path records an unchanged cart outcome.

## Artifacts

- raw evidence: ${path.relative(repoRoot, evidenceJsonPath)}
- screenshot: ${path.relative(repoRoot, screenshotPath)}
`
    const reportPath = path.join(artifactDir, 'report.md')
    await fs.writeFile(reportPath, report)

    console.log(JSON.stringify({
      ok: true,
      reportPath: path.relative(repoRoot, reportPath),
      evidenceJsonPath: path.relative(repoRoot, evidenceJsonPath),
      screenshotPath: path.relative(repoRoot, screenshotPath),
      eventTypes,
      auditEntries: flowEvidence.evidence.auditEntries.length,
      cartState: flowEvidence.evidence.cartState,
    }, null, 2))
  } finally {
    if (session) session.close()
    if (chrome?.child && !chrome.child.killed) chrome.child.kill('SIGTERM')
    if (vite.child && !vite.child.killed) vite.child.kill('SIGTERM')
    await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {})
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
