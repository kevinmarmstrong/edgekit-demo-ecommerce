import '@kevinmarmstrong/edgekit-ui'
import { chromeAI, createModelProvider, modelOptional, tool, webLLM } from '@kevinmarmstrong/edgekit'
import type { LanguageModelV3 } from '@kevinmarmstrong/edgekit'
import { z } from 'zod'
import './styles.css'

type Product = {
  id: string
  name: string
  category: string
  price: number
  sizes: string[]
  color: string
  support: string
}

type CartItem = {
  productId: string
  quantity: number
  size?: string
}

type WorkflowEvent = {
  type: string
  mode: string
  sequence: number
  timestamp: string
  [key: string]: unknown
}

type AuditEntry = {
  action: string
  mode: string
  sequence: number
  timestamp: string
  [key: string]: unknown
}

type CartMutationInput = {
  productId?: unknown
  quantity?: unknown
  size?: unknown
}

type ProductSearchInput = {
  query: string
  maxPrice?: number
  size?: string
  color?: string
}

const products: Product[] = [
  {
    id: 'pegasus',
    name: 'Nike Air Zoom Pegasus',
    category: 'running shoes',
    price: 89.99,
    sizes: ['9', '10', '10.5', '11'],
    color: 'Volt / Black',
    support: 'Daily road trainer',
  },
  {
    id: 'fresh-foam',
    name: 'New Balance Fresh Foam',
    category: 'running shoes',
    price: 74.99,
    sizes: ['10', '10.5', '11', '12'],
    color: 'Sea Salt',
    support: 'Soft neutral cushion',
  },
  {
    id: 'ghost',
    name: 'Brooks Ghost 16',
    category: 'running shoes',
    price: 94.99,
    sizes: ['9.5', '10', '10.5'],
    color: 'Blue / Lime',
    support: 'Stable everyday miles',
  },
  {
    id: 'ultraboost',
    name: 'Adidas Ultraboost Light',
    category: 'running shoes',
    price: 119.99,
    sizes: ['9', '10', '11'],
    color: 'Cloud White',
    support: 'Responsive long runs',
  },
  {
    id: 'dunk',
    name: 'Nike Dunk Low',
    category: 'casual shoes',
    price: 64.99,
    sizes: ['9', '10', '11'],
    color: 'White / Black',
    support: 'Streetwear',
  },
]

const cart: CartItem[] = []
const workflowTelemetry: WorkflowEvent[] = []
const auditEntries: AuditEntry[] = []
let workflowSequence = 0

const searchProducts = tool({
  description: 'Search the product catalog by query, maximum price, size, and color. CRITICAL: Always return exact product ids (pegasus, fresh-foam, ghost, ultraboost, dunk). Nike Air Zoom Pegasus queries use pegasus; Nike Dunk queries use dunk. Never mix brands.',
  inputSchema: z.object({
    query: z.string().describe('Product search terms, such as running shoes or Nike Air Zoom Pegasus'),
    maxPrice: modelOptional(z.number()).describe('Maximum price in dollars'),
    size: modelOptional(z.string()).describe('Shoe size'),
    color: modelOptional(z.string()).describe('Requested product color'),
  }),
  execute: async input => executeSearchProducts(input, 'edge-chat-tool'),
})

const addToCart = tool({
  description: 'Add a product to the shopping cart after the user approves. productId MUST be exactly one of: pegasus (Nike Air Zoom Pegasus), fresh-foam, ghost, ultraboost, dunk. Match the requested product name and brand exactly.',
  inputSchema: z.object({
    productId: z.string().describe('The product id to add (pegasus for Nike Air Zoom Pegasus)'),
    quantity: z.number().default(1).describe('Quantity to add'),
    size: modelOptional(z.string()).describe('Selected shoe size'),
  }),
  execute: async input => addProductToCart(input, 'edge-chat-tool'),
  needsApproval: true,
})

const catalog = document.querySelector<HTMLElement>('#catalog')
const chat = document.querySelector('edge-chat')
const telemetryOutput = document.querySelector<HTMLElement>('#telemetry-output')
const auditOutput = document.querySelector<HTMLElement>('#audit-output')
const laneSummary = document.querySelector<HTMLElement>('#lane-summary')
const params = new URLSearchParams(window.location.search)
const scriptedMode = params.get('agentMode') === 'scripted'
const modelMode = params.get('modelMode') ?? 'chrome'
const downloadPolicy = params.get('downloadPolicy') === 'auto' ? 'auto' : 'never'

renderCatalog()
renderCart()
renderWorkflowEvidence()
installDeterministicQaHarness()
if (scriptedMode) {
  chat?.configure({
    model: [scriptedProvider()],
    streamText: createScriptedCommerceStream() as never,
  })
} else {
  chat?.configure({
    model: commerceModelCascade(modelMode),
    downloadPolicy,
    toolChoice: 'required',
    systemPrompt: commerceSystemPrompt(),
    toolProvider: ({ input }) => commerceToolsForInput(input),
    onNoModel: ({ input }) => answerFromCatalog(input),
  })
}
chat?.registerTools({ searchProducts, addToCart })
chat?.registerActions(({ toolName, output }) => {
  if (toolName !== 'searchProducts') return []
  return extractProducts(output).map(product => ({
    id: `add-${product.id}`,
    label: `Add ${product.name} to cart`,
    toolName: 'addToCart',
    description: `$${product.price.toFixed(2)}. Available sizes: ${product.sizes.join(', ')}. Color: ${product.color}. Choose a size and add it directly from the sidecar.`,
    input: { productId: product.id, quantity: 1 },
    fields: [
      {
        name: 'size',
        label: 'Size',
        type: 'select',
        required: true,
        options: product.sizes.map(size => ({ label: size, value: size })),
      },
    ],
    successMessage: (_output, input) =>
      `Added ${product.name} to your cart${input.size ? ` (size ${input.size})` : ''}.`,
  }))
})


function executeSearchProducts(input: ProductSearchInput, source: string) {
  const output = searchProductCatalog(input)
  recordTelemetry({
    type: 'search.completed',
    mode: scriptedMode ? 'deterministic-scripted-browser' : 'browser-agent',
    source,
    toolName: 'searchProducts',
    query: input.query,
    maxPrice: input.maxPrice,
    size: input.size,
    color: input.color,
    resultCount: output.total,
    strategy: output.strategy,
    resultIds: output.results.map(product => product.id),
  })
  recordAudit({
    action: 'catalog-search',
    mode: scriptedMode ? 'deterministic-scripted-browser' : 'browser-agent',
    source,
    toolName: 'searchProducts',
    input: scrubUndefined(input),
    resultCount: output.total,
  })
  return output
}

async function addProductToCart(input: CartMutationInput, source: string) {
  const productId = typeof input.productId === 'string' ? input.productId : ''
  const quantity = typeof input.quantity === 'number' ? input.quantity : 1
  const size = typeof input.size === 'string' ? input.size : undefined
  const product = products.find(item => item.id === productId)
  recordTelemetry({
    type: 'mutation.started',
    mode: 'host-owned-cart-mutation',
    source,
    toolName: 'addToCart',
    productId,
    quantity,
    size,
  })
  recordAudit({
    action: 'cart-mutation-started',
    mode: 'host-owned-cart-mutation',
    source,
    toolName: 'addToCart',
    input: { productId, quantity, size },
  })
  if (!product) {
    recordTelemetry({
      type: 'mutation.completed',
      mode: 'host-owned-cart-mutation',
      source,
      toolName: 'addToCart',
      outcome: 'failed',
      reason: 'Product not found',
    })
    return { success: false, error: 'Product not found' }
  }
  cart.push({ productId, quantity, size })
  renderCart()
  renderWorkflowEvidence()
  const cartState = currentCartSummary()
  const output = { success: true, product: product.name, quantity, size, cartState }
  recordTelemetry({
    type: 'mutation.completed',
    mode: 'host-owned-cart-mutation',
    source,
    toolName: 'addToCart',
    outcome: 'success',
    productId,
    cartState,
  })
  recordTelemetry({
    type: 'cart.outcome',
    mode: 'host-owned-cart-state',
    source,
    itemCount: cart.length,
    cartState,
  })
  recordAudit({
    action: 'cart-mutation-completed',
    mode: 'host-owned-cart-mutation',
    source,
    toolName: 'addToCart',
    output,
  })
  return output
}

function recordApprovalRequested(toolCall: ApprovalToolCall, source: string) {
  recordTelemetry({
    type: 'approval.requested',
    mode: 'approval-gate',
    source,
    approvalId: 'approval-add-to-cart',
    toolName: toolCall.toolName,
    productId: typeof toolCall.input.productId === 'string' ? toolCall.input.productId : undefined,
    size: typeof toolCall.input.size === 'string' ? toolCall.input.size : undefined,
    status: 'pending',
  })
  recordAudit({
    action: 'approval-requested',
    mode: 'approval-gate',
    source,
    approvalId: 'approval-add-to-cart',
    toolCall: scrubUndefined(toolCall),
    status: 'pending',
  })
}

function recordApprovalDecision(toolCall: ApprovalToolCall | null, approved: boolean, source: string) {
  recordTelemetry({
    type: approved ? 'approval.approved' : 'approval.rejected',
    mode: 'approval-gate',
    source,
    approvalId: 'approval-add-to-cart',
    toolName: toolCall?.toolName ?? 'addToCart',
    productId: typeof toolCall?.input.productId === 'string' ? toolCall.input.productId : undefined,
    status: approved ? 'approved' : 'rejected',
  })
  recordAudit({
    action: approved ? 'approval-approved' : 'approval-rejected',
    mode: 'approval-gate',
    source,
    approvalId: 'approval-add-to-cart',
    toolCall: scrubUndefined(toolCall ?? {}),
    status: approved ? 'approved' : 'rejected',
  })
  if (!approved) {
    recordTelemetry({
      type: 'cart.outcome',
      mode: 'host-owned-cart-state',
      source,
      itemCount: cart.length,
      cartState: currentCartSummary(),
      outcome: 'unchanged-after-rejection',
    })
  }
}

function recordTelemetry(event: Omit<WorkflowEvent, 'sequence' | 'timestamp'>) {
  workflowTelemetry.push({ ...scrubUndefined(event), sequence: ++workflowSequence, timestamp: new Date().toISOString() } as WorkflowEvent)
  renderWorkflowEvidence()
}

function recordAudit(entry: Omit<AuditEntry, 'sequence' | 'timestamp'>) {
  auditEntries.push({ ...scrubUndefined(entry), sequence: ++workflowSequence, timestamp: new Date().toISOString() } as AuditEntry)
  renderWorkflowEvidence()
}

function renderWorkflowEvidence() {
  if (telemetryOutput) telemetryOutput.textContent = JSON.stringify(workflowTelemetry, null, 2)
  if (auditOutput) auditOutput.textContent = JSON.stringify(auditEntries, null, 2)
  if (laneSummary) {
    const eventTypes = workflowTelemetry.map(event => event.type)
    const summary = [
      `Mode: ${scriptedMode ? 'deterministic scripted lane (?agentMode=scripted)' : `provider cascade (${modelMode})`}`,
      `Telemetry events: ${eventTypes.length === 0 ? 'none yet' : eventTypes.join(' -> ')}`,
      `Audit entries: ${auditEntries.length}`,
      `Cart: ${currentCartSummary()}`,
    ]
    laneSummary.textContent = summary.join('\n')
  }
}

function currentCartSummary() {
  if (cart.length === 0) return 'No items yet'
  return cart
    .map(item => {
      const product = products.find(candidate => candidate.id === item.productId)
      const size = item.size ? ` (size ${item.size})` : ''
      return `${item.quantity}x ${product?.name ?? item.productId}${size}`
    })
    .join(', ')
}

function resetWorkflowEvidence() {
  cart.splice(0, cart.length)
  workflowTelemetry.splice(0, workflowTelemetry.length)
  auditEntries.splice(0, auditEntries.length)
  workflowSequence = 0
  renderCart()
  renderWorkflowEvidence()
}

function getWorkflowEvidence() {
  return {
    telemetry: workflowTelemetry,
    auditEntries,
    cart: [...cart],
    cartState: currentCartSummary(),
  }
}

function installDeterministicQaHarness() {
  window.__edgekitEcommerceQa = {
    reset: resetWorkflowEvidence,
    getEvidence: getWorkflowEvidence,
    runApprovedAndRejectedFlow: async () => {
      resetWorkflowEvidence()
      const request = parseShoppingRequest('Find Nike Air Zoom Pegasus in size 10 under $100, explain the match, and add it to cart only after approval.')
      const searchOutput = executeSearchProducts(request.searchInput, 'qa-harness-approved')
      const product = selectProductForRequest(request) ?? searchOutput.results[0]
      if (!product) throw new Error('No product available for deterministic approved flow')
      const toolCall: ApprovalToolCall = {
        type: 'tool-call',
        toolCallId: 'qa-tool-add-to-cart-approved',
        toolName: 'addToCart',
        input: { productId: product.id, quantity: 1, size: request.searchInput.size },
      }
      recordApprovalRequested(toolCall, 'qa-harness-approved')
      recordApprovalDecision(toolCall, true, 'qa-harness-approved')
      await addProductToCart(toolCall.input, 'qa-harness-approved')

      const rejectedRequest = parseShoppingRequest('add Nike Dunk to cart in size 10')
      const rejectedSearchOutput = executeSearchProducts(rejectedRequest.searchInput, 'qa-harness-rejected')
      const rejectedProduct = selectProductForRequest(rejectedRequest) ?? rejectedSearchOutput.results[0]
      if (!rejectedProduct) throw new Error('No product available for deterministic rejected flow')
      const rejectedToolCall: ApprovalToolCall = {
        type: 'tool-call',
        toolCallId: 'qa-tool-add-to-cart-rejected',
        toolName: 'addToCart',
        input: { productId: rejectedProduct.id, quantity: 1, size: rejectedRequest.searchInput.size },
      }
      recordApprovalRequested(rejectedToolCall, 'qa-harness-rejected')
      recordApprovalDecision(rejectedToolCall, false, 'qa-harness-rejected')
      return getWorkflowEvidence()
    },
  }
}

function scrubUndefined<T>(value: T): T {
  return JSON.parse(JSON.stringify(value))
}

declare global {
  interface Window {
    __edgekitEcommerceQa?: {
      reset: () => void
      getEvidence: () => { telemetry: WorkflowEvent[]; auditEntries: AuditEntry[]; cart: CartItem[]; cartState: string }
      runApprovedAndRejectedFlow: () => Promise<{ telemetry: WorkflowEvent[]; auditEntries: AuditEntry[]; cart: CartItem[]; cartState: string }>
    }
  }
}

function commerceSystemPrompt() {
  return `You are a precise ecommerce shopping assistant for a 5-product running shoe catalog.

STRICT RULES:
- When the user prompt contains "Nike Air Zoom Pegasus", "Pegasus", "nike air zoom", or "Nike" running shoes, you MUST propose ONLY the Nike product (id: 'pegasus'). Never output fresh-foam, ghost, or any non-Nike id for Nike queries.
- productId values are strictly: pegasus (Nike), fresh-foam (New Balance), ghost (Brooks), ultraboost (Adidas), dunk (Nike casual). Always match brand exactly from query.
- Always call searchProducts first with the exact query terms. Use only ids returned in search results.
- addToCart requires user approval; cart MUST remain empty until approval decision.
- Every step must emit telemetry (search.completed, mutation.started, approval.requested, approval.approved, mutation.completed, cart.outcome) and audit entries for full visibility.
- If no exact match, say so clearly. Never hallucinate product ids or brands.`
}

function commerceModelCascade(mode: string) {
  if (mode === 'none') return [createModelProvider({ id: 'no-model', label: 'No model provider', resolve: async () => null })]
  if (mode === 'webllm') return [webLLM({ modelSize: 'about 400 MB' })]
  if (mode === 'cascade') return [chromeAI(), webLLM({ modelSize: 'about 400 MB' })]
  return [chromeAI()]
}

function commerceToolsForInput(input: string) {
  return hasCartMutationIntent(input)
    ? { searchProducts, addToCart }
    : { searchProducts }
}

function hasCartMutationIntent(input: string) {
  return /\b(add|cart|buy|purchase|checkout|order)\b/i.test(input)
}

function renderCatalog() {
  if (!catalog) return
  catalog.innerHTML = products
    .map(
      product => `
        <article class="product-card" data-testid="product-card">
          <div class="product-art" aria-hidden="true">${product.name.slice(0, 2)}</div>
          <div>
            <h2>${product.name}</h2>
            <p>${product.support}</p>
          </div>
          <dl>
            <div><dt>Price</dt><dd>$${product.price.toFixed(2)}</dd></div>
            <div><dt>Sizes</dt><dd>${product.sizes.join(', ')}</dd></div>
            <div><dt>Color</dt><dd>${product.color}</dd></div>
          </dl>
        </article>
      `,
    )
    .join('')
}

function answerFromCatalog(input: string) {
  const maxPrice = input.match(/under\s+\$?(\d+)/i)?.[1]
  const requestedSize = extractSize(input)
  const requestedColor = input.match(/\b(white|black|blue|green|volt)\b/i)?.[1]?.toLowerCase()
  const { results } = searchProductCatalog({
    query: input,
    maxPrice: maxPrice == null ? undefined : Number(maxPrice),
    size: requestedSize,
    color: requestedColor,
  })

  if (results.length === 0) {
    return 'Local browser AI is unavailable here, and basic catalog mode did not find matching products.'
  }

  return [
    'Local browser AI is unavailable here, so edgekit answered through basic catalog mode.',
    '',
    ...results.map(
      product =>
        `${product.name} - $${product.price.toFixed(2)} - sizes ${product.sizes.join(', ')} - ${product.color} - ${product.support}`,
    ),
    '',
    'Enable Chrome AI for tool-calling recommendations and guarded add-to-cart actions.',
  ].join('\n')
}

function renderCart() {
  const cartState = document.querySelector<HTMLElement>('#cart-state')
  if (!cartState) return
  cartState.textContent = currentCartSummary()
  renderWorkflowEvidence()
}

function scriptedProvider() {
  const scriptedModel = {
    provider: 'scripted',
    modelId: 'ecommerce-workflow',
    specificationVersion: 'v3',
  } as LanguageModelV3

  return createModelProvider({
    id: 'scripted',
    label: 'Scripted agent',
    resolve: async () => scriptedModel,
  })
}

function createScriptedCommerceStream() {
  return (options: { messages?: unknown[]; tools?: Record<string, unknown> }) => {
    const messages = options.messages ?? []
    const approval = findLatestApprovalResponse(messages)

    if (approval) {
      return approval.approved
        ? createApprovedCartStream(options.tools ?? {}, approval.toolCall)
        : createRejectedCartStream(approval.toolCall)
    }

    const input = latestUserInput(messages)
    const request = parseShoppingRequest(input)
    return createShoppingStream(options.tools ?? {}, request)
  }
}

async function* createFullStream(
  tools: Record<string, unknown>,
  request: ShoppingRequest,
): AsyncGenerator<Record<string, unknown>> {
  const searchCallId = 'tool-search-products'
  yield {
    type: 'tool-call',
    toolCallId: searchCallId,
    toolName: 'searchProducts',
    input: request.searchInput,
  }

  const searchOutput = await executeTool(tools.searchProducts, request.searchInput)
  yield {
    type: 'tool-result',
    toolCallId: searchCallId,
    toolName: 'searchProducts',
    output: searchOutput,
  }

  const results = extractProducts(searchOutput)
  const product = request.productId
    ? products.find(item => item.id === request.productId)
    : results[0]

  if (!request.addToCart) {
    const names = results.map(item => item.name).join(', ')
    yield {
      type: 'text-delta',
      delta: names.length > 0
        ? `I found ${names}.`
        : 'I could not find matching products in the catalog.',
    }
    return
  }

  const cartProduct = product ?? results[0]
  if (!cartProduct) {
    yield {
      type: 'text-delta',
      delta: 'I could not find a matching product to add to your cart.',
    }
    return
  }

  yield {
    type: 'text-delta',
    delta: `I found ${cartProduct.name}. Approval is required before adding it to your cart.`,
  }
  const approvalToolCall: ApprovalToolCall = {
    type: 'tool-call',
    toolCallId: 'tool-add-to-cart',
    toolName: 'addToCart',
    input: { productId: cartProduct.id, quantity: 1, size: request.searchInput.size },
  }
  recordApprovalRequested(approvalToolCall, 'scripted-stream')
  yield {
    type: 'tool-approval-request',
    approvalId: 'approval-add-to-cart',
    toolCall: approvalToolCall,
  }
}

function createShoppingStream(tools: Record<string, unknown>, request: ShoppingRequest) {
  const previewProduct = selectProductForRequest(request)
  const responseText = request.addToCart
    ? previewProduct
      ? `I found ${previewProduct.name}. Approval is required before adding it to your cart.`
      : 'I could not find a matching product to add to your cart.'
    : 'I searched the catalog and returned matching products.'

  return {
    fullStream: createFullStream(tools, request),
    response: Promise.resolve({
      messages: [
        {
          role: 'assistant',
          content: request.addToCart && previewProduct
            ? [
                { type: 'text', text: responseText },
                {
                  type: 'tool-approval-request',
                  approvalId: 'approval-add-to-cart',
                  toolCall: {
                    type: 'tool-call',
                    toolCallId: 'tool-add-to-cart',
                    toolName: 'addToCart',
                    input: { productId: previewProduct.id, quantity: 1, size: request.searchInput.size },
                  },
                },
              ]
            : [{ type: 'text', text: responseText }],
        },
      ],
    }),
  }
}

function createApprovedCartStream(tools: Record<string, unknown>, approvedToolCall: ApprovalToolCall | null) {
  recordApprovalDecision(approvedToolCall, true, 'scripted-stream')
  const toolCall = approvedToolCall ?? {
    type: 'tool-call',
    toolCallId: 'tool-add-to-cart',
    toolName: 'addToCart',
    input: {},
  }
  const productId = typeof toolCall.input.productId === 'string' ? toolCall.input.productId : undefined
  const product = products.find(item => item.id === productId)
  const size = typeof toolCall.input.size === 'string' ? toolCall.input.size : undefined
  const addedText = product
    ? `Added ${product.name} to your cart${size ? ` (size ${size})` : ''}.`
    : 'Added the approved product to your cart.'

  return {
    fullStream: (async function* () {
      yield {
        type: 'tool-call',
        toolCallId: toolCall.toolCallId,
        toolName: toolCall.toolName,
        input: toolCall.input,
      }
      const output = await executeTool(tools[toolCall.toolName], toolCall.input)
      yield {
        type: 'tool-result',
        toolCallId: toolCall.toolCallId,
        toolName: toolCall.toolName,
        output,
      }
      yield {
        type: 'text-delta',
        delta: addedText,
      }
    })(),
    response: Promise.resolve({
      messages: [{ role: 'assistant', content: [{ type: 'text', text: addedText }] }],
    }),
  }
}

function createRejectedCartStream(rejectedToolCall: ApprovalToolCall | null) {
  recordApprovalDecision(rejectedToolCall, false, 'scripted-stream')
  const productId = typeof rejectedToolCall?.input.productId === 'string' ? rejectedToolCall.input.productId : undefined
  const product = products.find(item => item.id === productId)
  const rejectedText = product
    ? `I did not add ${product.name} to your cart.`
    : 'I did not run the approved cart action.'

  return {
    fullStream: (async function* () {
      yield {
        type: 'text-delta',
        delta: rejectedText,
      }
    })(),
    response: Promise.resolve({
      messages: [{ role: 'assistant', content: [{ type: 'text', text: rejectedText }] }],
    }),
  }
}

type ApprovalToolCall = {
  type?: string
  toolCallId: string
  toolName: string
  input: Record<string, unknown>
}

type ShoppingRequest = {
  searchInput: {
    query: string
    maxPrice?: number
    size?: string
    color?: string
  }
  addToCart: boolean
  productId?: string
}

function parseShoppingRequest(input: string): ShoppingRequest {
  const normalized = input.toLowerCase()
  const maxPrice = normalized.match(/under\s+\$?(\d+)/)?.[1]
  const requestedSize = extractSize(normalized)
  const color = normalized.match(/\b(white|black|blue|green|volt)\b/)?.[1]
  const wantsPegasus = normalized.includes('pegasus') || normalized.includes('air zoom pegasus') || normalized.includes('nike air zoom')
  const wantsDunks = normalized.includes('dunk')
  const addToCart = /\b(cart|bag|checkout|buy)\b/.test(normalized) || normalized.includes('addtocart')

  let query = 'running shoes'
  let productId: string | undefined
  if (wantsPegasus) {
    query = 'nike air zoom pegasus'
    productId = 'pegasus'
  } else if (wantsDunks) {
    query = 'nike dunk'
    productId = 'dunk'
  }

  return {
    searchInput: {
      query,
      maxPrice: maxPrice == null ? undefined : Number(maxPrice),
      size: requestedSize,
      color,
    },
    addToCart,
    productId,
  }
}

function selectProductForRequest(request: ShoppingRequest) {
  if (request.productId) {
    const exact = products.find(item => item.id === request.productId)
    if (exact) return exact
  }
  return searchProductCatalog(request.searchInput).results[0]
}

function latestUserInput(messages: unknown[]) {
  const userMessage = [...messages]
    .reverse()
    .find((message): message is { role: string; content: unknown } => {
      return isRecord(message) && message.role === 'user'
    })
  return typeof userMessage?.content === 'string' ? userMessage.content : ''
}

function findLatestApprovalResponse(messages: unknown[]) {
  const toolMessage = [...messages]
    .reverse()
    .find((message): message is { role: string; content: unknown } => {
      return isRecord(message) && message.role === 'tool'
    })
  const content = Array.isArray(toolMessage?.content) ? toolMessage.content : []
  const approval = content.find(
    (part): part is { type: string; approved: boolean; toolCall?: unknown } =>
      isRecord(part) && part.type === 'tool-approval-response' && typeof part.approved === 'boolean',
  )
  return approval ? { ...approval, toolCall: normalizeToolCall(approval.toolCall) } : undefined
}

function normalizeToolCall(value: unknown): ApprovalToolCall | null {
  if (!isRecord(value)) return null
  if (typeof value.toolCallId !== 'string') return null
  if (typeof value.toolName !== 'string') return null
  if (!isRecord(value.input)) return null
  return {
    type: typeof value.type === 'string' ? value.type : undefined,
    toolCallId: value.toolCallId,
    toolName: value.toolName,
    input: value.input,
  }
}

async function executeTool(toolDefinition: unknown, input: Record<string, unknown>) {
  const candidate = toolDefinition as { execute?: (input: Record<string, unknown>) => unknown | Promise<unknown> }
  if (!candidate.execute) return { error: 'Tool is not executable.' }
  return candidate.execute(input)
}

function extractProducts(output: unknown): Product[] {
  if (!isRecord(output) || !Array.isArray(output.results)) return []
  return output.results.filter((item): item is Product => {
    return isRecord(item) && typeof item.id === 'string' && typeof item.name === 'string'
  })
}

function searchProductCatalog(input: ProductSearchInput) {
  const requestedSize = normalizeSize(input.size ?? extractSize(input.query))
  const requestedColors = colorTokens(input.color ?? input.query)
  const queryTokens = queryTokensForCatalog(input.query)
  const exact = rankedProducts(queryTokens, requestedSize, requestedColors, input.maxPrice)
  const relaxedColor = exact.length > 0 ? exact : rankedProducts(queryTokens, requestedSize, [], input.maxPrice)
  const relaxedSize = relaxedColor.length > 0 ? relaxedColor : rankedProducts(queryTokens, undefined, requestedColors, input.maxPrice)
  const relaxedQuery = relaxedSize.length > 0 ? relaxedSize : rankedProducts([], requestedSize, requestedColors, input.maxPrice)
  const results = relaxedQuery.map(result => result.product)
  const strategy = exact.length > 0
    ? 'strict'
    : relaxedColor.length > 0
      ? 'relaxed-color'
      : relaxedSize.length > 0
        ? 'relaxed-size'
        : relaxedQuery.length > 0
          ? 'relaxed-query'
          : 'no-match'

  return {
    results,
    total: results.length,
    strategy,
    summary: results.map(productSummary),
  }
}

function rankedProducts(queryTokens: string[], size: string | undefined, colors: string[], maxPrice: number | undefined) {
  return products
    .map(product => ({ product, score: productScore(product, queryTokens) }))
    .filter(({ product, score }) => {
      const requiredTokens = queryTokens.filter(token => !brandTokens().has(token))
      const matchesQuery =
        queryTokens.length === 0 ||
        (requiredTokens.length > 0
          ? requiredTokens.every(token => productSearchTokens(product).includes(token))
          : score > 0)
      const matchesPrice = maxPrice == null || product.price <= maxPrice
      const matchesSize = size == null || product.sizes.includes(size)
      const matchesColor = colors.length === 0 || colors.every(color => colorTokens(product.color).includes(color))
      return matchesQuery && matchesPrice && matchesSize && matchesColor
    })
    .sort((a, b) => b.score - a.score || a.product.price - b.product.price)
}

function productScore(product: Product, queryTokens: string[]) {
  const searchable = productSearchTokens(product)
  const searchableText = searchable.join(' ')
  return queryTokens.reduce((score, token) => {
    if (searchable.includes(token)) return score + 2
    if (searchableText.includes(token)) return score + 1
    return score
  }, 0)
}

function productSearchTokens(product: Product) {
  return queryTokensForCatalog(`${product.name} ${product.category} ${product.support} ${product.color}`)
}

function brandTokens() {
  return new Set(['adidas', 'brooks', 'balance', 'new', 'nike'])
}

function productSummary(product: Product) {
  return `${product.name} costs $${product.price.toFixed(2)}; available sizes: ${product.sizes.join(', ')}; color: ${product.color}; ${product.support}.`
}

function queryTokensForCatalog(value: string) {
  const stopWords = new Set([
    'a', 'an', 'and', 'are', 'available', 'below', 'carry', 'carried', 'cheaper', 'cost', 'costs', 'dollar',
    'dollars', 'find', 'for', 'has', 'have', 'how', 'info', 'is', 'me', 'option', 'options', 'price', 'show',
    'size', 'sizes', 'the', 'under', 'what', 'with',
  ])
  return normalizeText(value)
    .split(' ')
    .map(token => singularize(token))
    .filter(token => token.length > 1 && !stopWords.has(token) && !colorTokens(token).includes(token) && !normalizeSize(token))
}

function colorTokens(value: string) {
  const colors = new Set(['black', 'blue', 'green', 'lime', 'sea', 'salt', 'volt', 'white'])
  return normalizeText(value).split(' ').filter(token => colors.has(token))
}

function normalizeText(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9.]+/g, ' ').trim()
}

function singularize(token: string) {
  return token.length > 3 && token.endsWith('s') ? token.slice(0, -1) : token
}

function normalizeSize(value?: string) {
  if (!value) return undefined
  const numeric = value.match(/\d+(?:\.\d+)?/)?.[0]
  if (numeric) return numeric
  const wordSizes: Record<string, string> = {
    nine: '9',
    ten: '10',
    eleven: '11',
    twelve: '12',
  }
  return wordSizes[value.toLowerCase()]
}

function extractSize(input: string) {
  return normalizeSize(input.match(/size\s+([\d.]+)/i)?.[1]) ??
    normalizeSize(input.match(/\b(nine|ten|eleven|twelve)\b/i)?.[1])
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}
