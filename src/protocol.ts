/**
 * Command Code Go wire protocol: translate between the harness LLM vocabulary
 * and Command Code's private `/alpha/generate` gateway.
 *
 * The Go plan is the only Command Code plan without Provider-API access, so
 * the standard OpenAI-compatible endpoints answer 403 `upgrade_required` for
 * a Go subscription. The CLI gateway at `POST /alpha/generate` is the
 * transport every Go-plan request must use. This module serializes the
 * gateway request body and parses its line-delimited JSON stream back into
 * harness `StreamChunk`s.
 *
 * The request envelope shape mirrors the `cmd` CLI (`command-code` npm
 * package) and the opencode commandcode-go provider plugin:
 * - `config.environment` is a plain string (`<os>-<arch>`), not an object.
 * - Gateway compatibility rides on the `x-command-code-version` header.
 *
 * @module dsh-commandcode-go-provider/protocol
 */

import { contentHasImage, LlmError, ToolCallId } from '@deepseek-ai/dsh-llm'
import type {
  ContentBlock,
  FinishReason,
  GenerateOptions,
  RequestMessage,
  RequestUserInput,
  StreamChunk,
  ToolResultMessage,
  ToolSchema,
  UserMessage,
} from '@deepseek-ai/dsh-llm'
import type { ImageAttachmentRef, RequestImageAttachment } from '@deepseek-ai/dsh-attachment'
import { platform, arch } from 'node:os'

/**
 * Gateway version pinned to a known-good Command Code CLI release.
 *
 * The gateway refuses a request whose version is missing (`403
 * upgrade_required`) and reads the client's feature set off this header, so it
 * tracks the published CLI rather than a release we happened to test against:
 * this is what `command-code@latest` ships.
 */
export const CC_VERSION = '1.74.0'

/** Last-resort output cap when a request carries no maxTokens (matches the adapter default). */
export const DEFAULT_MAX_TOKENS = 64_000

/**
 * Reasoning-effort values the gateway accepts (the CLI's own
 * `isReasoningEffort` list), mapped to their selector labels. There is
 * deliberately no `off`: a request that names no effort is what "let the model
 * decide" means on this gateway, so omitting the field IS the default.
 */
export const GATEWAY_EFFORTS: Readonly<Record<string, string>> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'X-High',
  max: 'Max',
}

/** Line-delimited JSON stream: one JSON object per line (not SSE `data:` framing). */
export interface CcStreamEvent {
  type: string
  [key: string]: unknown
}

export interface CcUsage {
  inputTokens?: number
  outputTokens?: number
  inputTokenDetails?: {
    noCacheTokens?: number
    cacheReadTokens?: number
  }
  outputTokenDetails?: {
    textTokens?: number
    reasoningTokens?: number
  }
}

/** Tool call inside an assistant message, as the gateway wants it. */
interface CcToolCallContent {
  type: 'tool-call'
  toolCallId: string
  toolName: string
  input: unknown
}

/** Tool result inside a tool-role message. */
interface CcToolResultContent {
  type: 'tool-result'
  toolCallId: string
  toolName: string
  output: { type: 'text' | 'error-text'; value: string }
}

/** One user-content part: text or an inline base64 image. */
type CcUserPart = { type: 'text'; text: string } | { type: 'image'; image: string; mimeType: string }

type CcMessage =
  | { role: 'user'; content: string | CcUserPart[] }
  | { role: 'assistant'; content: Array<{ type: 'text'; text: string } | { type: 'reasoning'; text: string } | CcToolCallContent> }
  | { role: 'tool'; content: CcToolResultContent[] }

/** Resolved request bytes per attachment id, prepared by the adapter before serialization. */
export type RequestImages = ReadonlyMap<string, RequestImageAttachment>

interface CcTool {
  name: string
  description?: string
  input_schema: unknown
}

interface CcRequestEnvelope {
  config: {
    workingDir: string
    date: string
    environment: string
    structure: unknown[]
    isGitRepo: boolean
    currentBranch: string
    mainBranch: string
    gitStatus: string
    recentCommits: unknown[]
  }
  memory: string
  taste: string
  skills: null
  permissionMode: string
  params: {
    model: string
    messages: CcMessage[]
    tools: CcTool[]
    system: string
    max_tokens: number
    stream: true
    temperature?: number
    top_p?: number
    reasoning_effort?: string
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * How the gateway wire spells an argument the model does not need to send.
 *
 * The gateway forwards every tool to the OpenAI Responses API as a function
 * tool and never fills in that API's `strict` field, which defaults to `true`:
 * the upstream then reads the schema as if *every* declared property were
 * required. A `bash` call asked only to list a directory comes back carrying an
 * invented `timeoutMs`, `workdir` and `run_in_background`, and a property the
 * schema marks optional but the model has nothing to say about arrives holding
 * its own description text as the value.
 *
 * Optionality therefore has to be spelled as nullability on this wire: an
 * optional property accepts `null` and says so in its description. The adapter
 * drops those nulls again on the way back ({@link dropNullArguments}), so the
 * harness sees exactly the arguments the model meant to pass.
 */
const NULL_ARGUMENT_HINT = 'Leave this out by passing null unless you need a value other than the default.'

/** Whether a schema node already accepts an explicit `null`. */
function allowsNull(schema: unknown): boolean {
  if (!isRecord(schema)) return false
  if (schema.type === 'null') return true
  if (Array.isArray(schema.type) && schema.type.includes('null')) return true
  if (schema.const === null) return true
  if (Array.isArray(schema.enum) && schema.enum.includes(null)) return true
  return Array.isArray(schema.anyOf) && schema.anyOf.some(allowsNull)
}

/** One optional property as the wire's nullable shape, hinting at the null. */
function optionalAsNull(property: Record<string, unknown>): Record<string, unknown> {
  const description = typeof property.description === 'string' && property.description.length > 0
    ? `${property.description} ${NULL_ARGUMENT_HINT}`
    : NULL_ARGUMENT_HINT
  return {
    anyOf: [
      { ...property, description },
      { type: 'null', description: 'Use null when you do not need this argument.' },
    ],
  }
}

/**
 * One tool's argument schema in the shape the gateway wire expects: every
 * property the declaration leaves optional becomes nullable, at every depth.
 * A property that already accepts null, and every other schema node, is left
 * as the harness declared it.
 */
function clientSchema(parameters: unknown): unknown {
  if (!isRecord(parameters)) return parameters
  const schema: Record<string, unknown> = { ...parameters }
  if (isRecord(parameters.properties)) {
    const required = new Set(Array.isArray(parameters.required) ? parameters.required : [])
    const properties: Record<string, unknown> = {}
    for (const [name, property] of Object.entries(parameters.properties)) {
      const declared = clientSchema(property)
      properties[name] = !required.has(name) && isRecord(declared) && !allowsNull(declared)
        ? optionalAsNull(declared)
        : declared
    }
    schema.properties = properties
  }
  if (parameters.items !== undefined) schema.items = clientSchema(parameters.items)
  if (Array.isArray(parameters.anyOf)) schema.anyOf = parameters.anyOf.map(clientSchema)
  return schema
}

/**
 * Drop the nulls {@link clientSchema} invites: a null in an optional property's
 * place means "not passed", so the harness reads the argument as absent and the
 * tool's own default applies. A null the declaration sanctions stays put.
 */
function dropNullArguments(value: unknown, schema: unknown): unknown {
  if (Array.isArray(value)) {
    const items = isRecord(schema) ? schema.items : undefined
    return value.map(entry => dropNullArguments(entry, items))
  }
  if (!isRecord(value)) return value
  const properties = isRecord(schema) && isRecord(schema.properties) ? schema.properties : undefined
  const required = new Set(isRecord(schema) && Array.isArray(schema.required) ? schema.required : [])
  const dropped: Record<string, unknown> = {}
  for (const [name, entry] of Object.entries(value)) {
    if (entry === null) {
      const declared = properties?.[name]
      if (declared !== undefined && !required.has(name) && !allowsNull(declared)) continue
    }
    dropped[name] = dropNullArguments(entry, properties?.[name])
  }
  return dropped
}

/** The flattened text of a message's content blocks. */
function flattenText(blocks: readonly ContentBlock[]): string {
  return blocks
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('')
}

/**
 * The attachment refs of the image blocks in one content list that still need
 * request bytes. An occurrence the harness already offloaded is deliberately
 * absent: it reaches the gateway as placeholder text, never as bytes.
 */
function imageRefs(blocks: readonly ContentBlock[]): ImageAttachmentRef[] {
  return blocks
    .filter((block): block is Extract<ContentBlock, { type: 'image' }> => block.type === 'image' && block.offloaded !== true)
    .map(block => block.attachment)
}

/**
 * The text value of one tool result. Images the tool returned are deliberately
 * not carried here: the gateway's tool output is text-only, so they ride the
 * user turn {@link serializeTool} appends after it. A text-only route never
 * sees them at all — the harness projects them to placeholder text first.
 */
function toolResultOutput(result: ToolResultMessage): CcToolResultContent['output'] {
  const value = flattenText(result.content)
  return result.isError === true
    ? { type: 'error-text', value: value || 'Execution denied' }
    : { type: 'text', value: value || '(no output)' }
}

/**
 * Sanitize a tool call id for the gateway wire protocol.
 *
 * Handles composite ids encoded by other providers (e.g. OpenAI Responses
 * `call_xxx|fc_xxx`) by taking the call id head, and caps length to 64 to
 * satisfy downstream model validators.
 */
function sanitizeToolCallId(id: string): string {
  const head = id.includes('|') ? id.split('|')[0]! : id
  return head.length > 64 ? head.slice(0, 64) : head
}

function serializeAssistant(message: Extract<RequestMessage, { role: 'assistant' }>): Extract<CcMessage, { role: 'assistant' }> {
  const parts: Extract<CcMessage, { role: 'assistant' }>['content'] = []
  for (const block of message.content) {
    if (block.type === 'text') {
      parts.push({ type: 'text', text: block.text })
    } else if (block.type === 'reasoning') {
      parts.push({ type: 'reasoning', text: block.text })
    } else if (block.type === 'image') {
      throw new LlmError('the gateway cannot represent an image in assistant history', 'UNSUPPORTED_CONTENT')
    } else if (block.type === 'tool-call') {
      parts.push({
        type: 'tool-call',
        toolCallId: sanitizeToolCallId(block.id),
        toolName: block.name,
        input: safeParseJson(block.arguments),
      })
    }
  }
  return { role: 'assistant', content: parts }
}

function safeParseJson(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

/** One inline image part, in the exact wire shape the CLI's `toWireMessages` emits. */
function imagePart(ref: ImageAttachmentRef, images: RequestImages | undefined): CcUserPart {
  const version = images?.get(ref.attachmentId)
  if (version === undefined) {
    throw LlmError.fromFailure({
      message: `no request bytes resolved for image attachment ${ref.attachmentId}`,
      code: 'MISSING_ATTACHMENT',
    })
  }
  return {
    type: 'image',
    image: `data:${version.mediaType};base64,${Buffer.from(version.data).toString('base64')}`,
    mimeType: version.mediaType,
  }
}

/**
 * One harness user message as gateway turns: its text and image parts, in block
 * order, like the CLI's own user serialization. A text-only message keeps the
 * flat string shape.
 */
function serializeUser(message: UserMessage | RequestUserInput, images: RequestImages | undefined): CcMessage[] {
  const parts: CcUserPart[] = []
  for (const block of message.content) {
    if (block.type === 'text') parts.push({ type: 'text', text: block.text })
    else if (block.type === 'image') parts.push(imagePart(block.attachment, images))
  }
  if (parts.length === 0) return []
  return [parts.every(part => part.type === 'text')
    ? { role: 'user', content: parts.map(part => (part as { text: string }).text).join('') }
    : { role: 'user', content: parts }]
}

/**
 * One harness tool-result message as gateway turns: its own `tool` turn, plus
 * the user turn carrying any images the tool returned.
 *
 * A tool result is a first-class `role: 'tool'` message whose call id lives on
 * the message, so one message is exactly one result. The `tool` turn ALWAYS
 * comes first: dropping or reordering it leaves its assistant tool-call
 * unmatched and the gateway answers "Tool result is missing for tool call …".
 * Images cannot ride the gateway's text-only tool output, so they follow as a
 * plain user turn — the only role the gateway carries inline images in — and
 * {@link buildRequest} holds that turn past the end of the tool run.
 *
 * `toolName` is resolved from the assistant tool-call that produced the result
 * (the CLI's own `toWireMessages` looks the name up the same way), falling back
 * to `'unknown'` only for a call the history does not carry.
 */
function serializeTool(
  message: ToolResultMessage,
  images: RequestImages | undefined,
  toolNames: ReadonlyMap<string, string>,
): CcMessage[] {
  const toolCallId = sanitizeToolCallId(message.toolCallId)
  const wire: CcMessage[] = [{
    role: 'tool',
    content: [{
      type: 'tool-result',
      toolCallId,
      toolName: toolNames.get(toolCallId) ?? 'unknown',
      output: toolResultOutput(message),
    }],
  }]
  const refs = imageRefs(message.content)
  if (refs.length > 0) {
    wire.push({ role: 'user', content: refs.map(ref => imagePart(ref, images)) })
  }
  return wire
}

/**
 * The ordered, de-duplicated image refs a request needs bytes for, rejecting
 * images in roles the gateway cannot carry (assistant and developer history).
 * Occurrences the harness already offloaded need no bytes and are never
 * returned, so a caller cannot resolve an image the route must not send.
 */
export function collectRequestImages(messages: readonly RequestMessage[]): ImageAttachmentRef[] {
  const refs = new Map<string, ImageAttachmentRef>()
  for (const message of messages) {
    if (message.role !== 'user' && message.role !== 'tool' && contentHasImage(message.content)) {
      throw new LlmError(
        `a ${message.role} message carries an image the gateway cannot replay`,
        'UNSUPPORTED_CONTENT',
      )
    }
    for (const ref of imageRefs(message.content)) refs.set(ref.attachmentId, ref)
  }
  return [...refs.values()]
}

/**
 * Whether a wire turn is a textless image-only user turn. Only the nested
 * image fallout of tool results is ever deferred past a tool run; turns
 * carrying text keep their position.
 */
function isImageOnlyUserTurn(turn: CcMessage): boolean {
  return turn.role === 'user'
    && Array.isArray(turn.content)
    && turn.content.length > 0
    && turn.content.every(part => part.type === 'image')
}

/** Build the gateway request envelope for one harness call. */
export function buildRequest(options: GenerateOptions, images?: RequestImages): CcRequestEnvelope {
  let system = options.system ?? ''
  const messages: CcMessage[] = []
  // Image-only user turns split from tool results (read_image bytes) must not
  // land between tool turns: the gateway ends tool collection at the first user
  // turn and rejects any later result with "Tool result is missing for tool
  // call …". A tool run spans assistant tool-calling turns, so hold these until
  // the run is over — the next real user turn, or the end of the request.
  const deferred: CcMessage[] = []
  const flushDeferred = (): void => {
    if (deferred.length > 0) messages.push(...deferred.splice(0))
  }
  const pushTurn = (turn: CcMessage): void => {
    if (isImageOnlyUserTurn(turn)
      && (messages[messages.length - 1]?.role === 'tool' || deferred.length > 0)) {
      deferred.push(turn)
      return
    }
    if (turn.role === 'user') flushDeferred()
    messages.push(turn)
  }
  // A tool result's `toolName` names the tool whose schema produced the call, so
  // it is read off the assistant tool-call the result answers — the same lookup
  // the CLI's `toWireMessages` does — rather than stamped with a constant.
  const toolNames = new Map<string, string>()
  for (const message of options.messages) {
    if (message.role !== 'assistant') continue
    for (const block of message.content) {
      if (block.type === 'tool-call') toolNames.set(sanitizeToolCallId(block.id), block.name)
    }
  }
  for (const message of options.messages) {
    switch (message.role) {
      case 'system':
        system += (system ? '\n\n' : '') + flattenText(message.content)
        break
      case 'developer':
        // The gateway has one static tool list per request and no tool-update
        // channel, so a mid-conversation declaration change cannot be honoured.
        // Refusing loud beats silently serving a stale tool list.
        throw new LlmError(
          'the gateway cannot represent a developer tool-change message',
          'UNSUPPORTED_CONTENT',
        )
      case 'assistant':
        pushTurn(serializeAssistant(message))
        break
      case 'tool':
        for (const turn of serializeTool(message, images, toolNames)) pushTurn(turn)
        break
      default:
        for (const turn of serializeUser(message, images)) pushTurn(turn)
    }
  }
  flushDeferred()

  const tools: CcTool[] = (options.tools ?? [])
    .map((tool: ToolSchema) => ({
      name: tool.name,
      ...tool.description === undefined ? {} : { description: tool.description },
      input_schema: clientSchema(tool.parameters),
    }))

  const params: CcRequestEnvelope['params'] = {
    model: options.model,
    messages,
    tools,
    system,
    max_tokens: options.maxTokens ?? DEFAULT_MAX_TOKENS,
    stream: true,
  }
  if (options.temperature !== undefined) params.temperature = options.temperature
  // An effort the gateway has no value for (a stale `off` from an older
  // selector) is dropped rather than rejected upstream.
  if (options.reasoningEffort !== undefined && options.reasoningEffort in GATEWAY_EFFORTS) {
    params.reasoning_effort = options.reasoningEffort
  }

  return {
    config: {
      workingDir: process.cwd(),
      date: new Date().toISOString().split('T')[0],
      environment: `${platform()}-${arch()}`,
      structure: [],
      isGitRepo: false,
      currentBranch: '',
      mainBranch: '',
      gitStatus: '',
      recentCommits: [],
    },
    memory: '',
    taste: '',
    skills: null,
    permissionMode: 'standard',
    params,
  }
}

/**
 * Mutable per-stream translation state, owned by the adapter and threaded
 * through every {@link eventToChunks} call in arrival order.
 *
 * The harness invariant requires every delta to address an open block of its
 * own type and the stream to finish with no open block, while the gateway's
 * `reasoning-end` / `text-end` events carry no content — so delta text is
 * accumulated here to assemble the closing `block-end`.
 */
export interface ChunkState {
  blockIndex: number
  /** Accumulated delta text per open block index. */
  texts: Map<number, string>
  /** Accumulated tool-call identity and raw arguments per open block index. */
  toolCalls: Map<number, { id: string, name?: string, arguments: string }>
  /** Open textual block type per block index (cleared by the matching end event). */
  openTextual: Map<number, 'text' | 'reasoning'>
  /** Whether a `usage` chunk was already emitted (`finish-step` precedes `finish`). */
  usageSeen: boolean
  /** The request's declared argument schemas per tool, for {@link dropNullArguments}. */
  toolSchemas?: ReadonlyMap<string, unknown>
}

/** Fresh translation state for one gateway stream. */
export function chunkState(toolSchemas?: ReadonlyMap<string, unknown>): ChunkState {
  return { blockIndex: 0, texts: new Map(), toolCalls: new Map(), openTextual: new Map(), usageSeen: false, toolSchemas }
}

function closeTextual(state: ChunkState, index: number, type: 'text' | 'reasoning'): StreamChunk[] {
  state.openTextual.delete(index)
  return [{ type: 'block-end', index, block: { type, text: state.texts.get(index) ?? '' } }]
}

/**
 * Close the most recently opened block of one textual type. The gateway's
 * `reasoning-end` / `text-end` events carry no block id, and `reasoning-end`
 * arrives after `text-start` (the reasoning stream closes once the text
 * stream opens), so the current block index is the wrong block to close.
 */
function closeLatest(state: ChunkState, type: 'text' | 'reasoning'): StreamChunk[] {
  let latest: number | undefined
  for (const [index, open] of state.openTextual) {
    if (open === type && (latest === undefined || index > latest)) latest = index
  }
  return latest === undefined ? [] : closeTextual(state, latest, type)
}

/**
 * Translate one gateway stream event into one or more harness StreamChunks.
 * @returns an empty array when the event has no harness representation.
 */
export function eventToChunks(
  event: CcStreamEvent,
  state: ChunkState,
): StreamChunk[] {
  const chunks: StreamChunk[] = []
  switch (event.type) {
    case 'text-start': {
      state.openTextual.set(state.blockIndex, 'text')
      chunks.push({ type: 'block-start', index: state.blockIndex, blockType: 'text' })
      break
    }
    case 'text-end': {
      chunks.push(...closeLatest(state, 'text'))
      break
    }
    case 'text-delta': {
      const text = typeof event.text === 'string' ? event.text : ''
      if (text.length > 0) {
        state.texts.set(state.blockIndex, (state.texts.get(state.blockIndex) ?? '') + text)
        chunks.push({ type: 'text-delta', index: state.blockIndex, text })
      }
      break
    }
    case 'reasoning-start': {
      state.openTextual.set(state.blockIndex, 'reasoning')
      chunks.push({ type: 'block-start', index: state.blockIndex, blockType: 'reasoning' })
      break
    }
    case 'reasoning-end': {
      chunks.push(...closeLatest(state, 'reasoning'))
      break
    }
    case 'reasoning-delta': {
      const text = typeof event.text === 'string' ? event.text : ''
      if (text.length > 0) {
        state.texts.set(state.blockIndex, (state.texts.get(state.blockIndex) ?? '') + text)
        chunks.push({ type: 'reasoning-delta', index: state.blockIndex, text })
      }
      break
    }
    case 'tool-call': {
      const callId = typeof event.toolCallId === 'string' ? event.toolCallId
        : typeof event.id === 'string' ? event.id
          : ''
      const name = typeof event.toolName === 'string' ? event.toolName : undefined
      const raw = event.input ?? event.args ?? event.arguments
      const declared = name === undefined ? undefined : state.toolSchemas?.get(name)
      const input = declared === undefined ? raw : dropNullArguments(raw, declared)
      const argumentsDelta = JSON.stringify(input ?? {})
      chunks.push({ type: 'block-start', index: state.blockIndex, blockType: 'tool-call' })
      const known = state.toolCalls.get(state.blockIndex)
      const id = callId || known?.id || ''
      state.toolCalls.set(state.blockIndex, {
        id,
        name: name ?? known?.name,
        arguments: (known?.arguments ?? '') + argumentsDelta,
      })
      chunks.push({
        type: 'tool-call-delta',
        index: state.blockIndex,
        id: ToolCallId(id),
        ...name === undefined ? {} : { name },
        argumentsDelta,
      })
      // The gateway emits each tool call as one complete event, so the block
      // opens and closes here; the invariant forbids finishing with it open.
      chunks.push({
        type: 'block-end',
        index: state.blockIndex,
        block: { type: 'tool-call', id: ToolCallId(id), name: name ?? known?.name ?? '', arguments: state.toolCalls.get(state.blockIndex)?.arguments ?? argumentsDelta },
      })
      state.toolCalls.delete(state.blockIndex)
      break
    }
    // The gateway ends a step with `finish-step` carrying the step usage and
    // closes the turn with a bare `finish` carrying `totalUsage`, like the
    // CLI's own reader: only `finish` terminates, and usage is emitted once.
    case 'finish-step': {
      if (!state.usageSeen) {
        const usage = finishUsage(event.usage ?? event.totalUsage)
        if (usage !== undefined) {
          state.usageSeen = true
          chunks.push({ type: 'usage', usage })
        }
      }
      break
    }
    case 'finish': {
      if (!state.usageSeen) {
        const usage = finishUsage(event.usage ?? event.totalUsage)
        if (usage !== undefined) {
          state.usageSeen = true
          chunks.push({ type: 'usage', usage })
        }
      }
      // Close any block the gateway left open (a truncated stream may skip
      // `reasoning-end` / `text-end`); the invariant forbids finishing open.
      for (const [index, type] of state.openTextual) {
        chunks.push(...closeTextual(state, index, type))
      }
      state.toolCalls.clear()
      const reason = event.finishReason ?? event.rawFinishReason ?? 'stop'
      chunks.push({ type: 'finish', reason: mapFinishReason(reason) })
      break
    }
  }
  return chunks
}

/** The harness usage of a gateway step/finish usage payload, if recognizable. */
function finishUsage(raw: unknown): { inputTokens: number, outputTokens: number, cacheReadTokens?: number, reasoningTokens?: number } | undefined {
  const usage = isRecord(raw) ? raw as unknown as CcUsage : undefined
  if (!usage) return undefined
  const inputDetails = isRecord(usage.inputTokenDetails) ? usage.inputTokenDetails : undefined
  const outputDetails = isRecord(usage.outputTokenDetails) ? usage.outputTokenDetails : undefined
  const cacheRead = inputDetails?.cacheReadTokens
  const totalInput = usage.inputTokens
  const noCache = inputDetails?.noCacheTokens
  const inputTokens = noCache ?? (totalInput !== undefined && cacheRead !== undefined
    ? Math.max(0, totalInput - cacheRead)
    : totalInput) ?? 0
  const outputTokens = usage.outputTokens ?? outputDetails?.textTokens ?? 0
  return {
    inputTokens,
    outputTokens,
    ...cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {},
    ...outputDetails?.reasoningTokens !== undefined ? { reasoningTokens: outputDetails.reasoningTokens } : {},
  }
}

/** Map the gateway finish-reason vocabulary to the harness FinishReason. */
function mapFinishReason(raw: unknown): FinishReason {
  const reason = typeof raw === 'string' ? raw : 'stop'
  switch (reason) {
    case 'stop':
    case 'end_turn':
      return { kind: 'stop' }
    case 'tool_calls':
    case 'tool-calls':
      return { kind: 'tool-calls' }
    case 'length':
    case 'max_tokens':
    case 'max-output-tokens':
      return { kind: 'max-tokens' }
    default:
      return {
        kind: 'error',
        failure: { message: `model stopped: ${reason}`, code: reason.toUpperCase() },
      }
  }
}

function parseEventLine(line: string): CcStreamEvent | undefined {
  if (line.length === 0 || line.startsWith(':')) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return undefined
  }
  return isRecord(parsed) && typeof parsed.type === 'string' ? parsed as unknown as CcStreamEvent : undefined
}

/**
 * Parse a line-delimited JSON byte stream from `/alpha/generate` into events.
 * Lines are bare JSON objects (the gateway sends no `data:` SSE prefix).
 */
export async function* parseEventStream(stream: ReadableStream<Uint8Array>): AsyncGenerator<CcStreamEvent> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      buffer += done ? '' : decoder.decode(value, { stream: !done })
      let newline: number
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        const event = parseEventLine(line)
        if (event !== undefined) yield event
      }
      if (done) {
        const tail = buffer.trim()
        const event = parseEventLine(tail)
        if (event !== undefined) yield event
        return
      }
    }
  } finally {
    reader.releaseLock()
  }
}

/** Upstream body budget carried into one error message (pi-ai's own cap). */
const MAX_ERROR_BODY_CHARS = 4000

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

/**
 * The upstream detail of an in-stream `error` event.
 *
 * A generation that fails after the response headers are sent carries its
 * only failure text in a `{"type":"error","error":{message,statusCode,
 * responseBody,…}}` line — there is no HTTP status left to report, so
 * dropping the event would end the turn with nothing but "stream ended".
 */
export function streamErrorDetail(event: CcStreamEvent): { detail: string, status?: number } {
  const error = isRecord(event.error) ? event.error : event
  const body = nonEmptyString(error.responseBody)
  const message = nonEmptyString(error.message)
    ?? (body === undefined ? undefined : gatewayErrorDetail(body))
    ?? JSON.stringify(event)
  const status = typeof error.statusCode === 'number' && Number.isInteger(error.statusCode)
    ? error.statusCode
    : undefined
  const detail = body === undefined || message.includes(body) ? message : `${message}: ${body}`
  return {
    detail: detail.slice(0, MAX_ERROR_BODY_CHARS),
    ...status === undefined ? {} : { status },
  }
}

/**
 * The upstream detail of a gateway error body, for an `LlmError` message.
 *
 * The gateway answers `{"success":false,"error":{"code","status","message",
 * "docs"}}`, but an edge (Cloudflare) or a proxy can answer HTML or plain text
 * instead. A body carrying no recognizable message is passed through verbatim
 * rather than dropped: an unparsed body still names the failure, while an HTTP
 * status alone names nothing.
 */
export function gatewayErrorDetail(body: string): string | undefined {
  const trimmed = body.trim()
  if (trimmed.length === 0) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return trimmed.slice(0, MAX_ERROR_BODY_CHARS)
  }
  const envelope = isRecord(parsed) && isRecord(parsed.error) ? parsed.error : parsed
  const message = isRecord(envelope)
    ? nonEmptyString(envelope.message) ?? nonEmptyString(envelope.detail)
    : nonEmptyString(envelope)
  if (message === undefined) return trimmed.slice(0, MAX_ERROR_BODY_CHARS)
  const code = isRecord(envelope) ? nonEmptyString(envelope.code) : undefined
  return code === undefined || message.includes(code) ? message : `${message} [${code}]`
}
