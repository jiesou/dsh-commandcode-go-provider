/**
 * Command Code Go model discovery: read the model catalog the official
 * `command-code` CLI itself reads, and keep the models a Go-plan subscription
 * can call.
 *
 * `/provider/v1/models?view=client` is open (no auth) and discloses what the
 * plain Provider-API listing withholds: `minimumPlan` (plan membership),
 * `inputModalities` (image support) and `reasoningEfforts`, plus `hidden` for
 * the rows the CLI does not offer. Nothing is guessed and no model is
 * hard-coded, so a new model shows up as soon as the catalog carries it.
 *
 * @module dsh-commandcode-go-provider/models
 */

export interface GoModel {
  id: string
  name: string
  contextWindow: number
  /** Reasoning-effort ids the gateway accepts for this model, in catalog order. */
  efforts?: string[]
  /** Whether the model accepts image input per the catalog's own modalities. */
  imageInput: boolean
}

/** Lowest plan that includes a model the Go plan can call. */
const GO_PLAN = 'individual-go'

/** Context capacity assumed when the catalog discloses none. */
const FALLBACK_CONTEXT_WINDOW = 262_144

/** The client catalog: plan membership, modalities and efforts in one response. */
const CATALOG_URL = 'https://api.commandcode.ai/provider/v1/models?view=client'
/** Per-request fetch budget for the upstream catalog. */
const FETCH_TIMEOUT_MS = 30_000

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function nonEmptyStrings(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items = value.filter((item): item is string => typeof item === 'string' && item.length > 0)
  return items.length > 0 ? items : undefined
}

/**
 * The catalog reuses one display label across the paid and free tier of the
 * same model (`MiniMaxAI/MiniMax-M3` and `minimax/minimax-m3-free` are both
 * "MiniMax M3"). Free tiers are marked by a `-free` / `:free` id suffix, so
 * surface that in the name to keep the two apart.
 */
export function displayName(id: string, name: string): string {
  return /[-:]free$/i.test(id) && !/free/i.test(name) ? `${name} (free)` : name
}

/** Fetch the client catalog and keep the models it puts on the Go plan. */
export async function fetchGoModels(
  url: string = CATALOG_URL,
  fetchImpl: typeof fetch = fetch,
): Promise<GoModel[]> {
  const response = await fetchImpl(url, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  if (!response.ok) {
    throw new Error(`Command Code catalog answered HTTP ${response.status}`)
  }
  const payload: unknown = await response.json()
  if (!isRecord(payload) || !Array.isArray(payload.data)) {
    throw new Error('Command Code catalog returned an unexpected shape')
  }
  const models: GoModel[] = []
  for (const raw of payload.data) {
    if (!isRecord(raw)) continue
    const id = nonEmptyString(raw.id)
    if (id === undefined || raw.minimumPlan !== GO_PLAN || raw.hidden === true) continue
    const label = isRecord(raw.display) ? nonEmptyString(raw.display.label) : undefined
    const efforts = nonEmptyStrings(raw.reasoningEfforts)
    models.push({
      id,
      name: displayName(id, label ?? nonEmptyString(raw.name) ?? id),
      contextWindow: positiveNumber(raw.context_length) ?? FALLBACK_CONTEXT_WINDOW,
      imageInput: nonEmptyStrings(raw.inputModalities)?.includes('image') ?? false,
      ...efforts === undefined ? {} : { efforts },
    })
  }
  // Stable order keeps the diff against a persisted catalog deterministic.
  models.sort((a, b) => a.id.localeCompare(b.id))
  return models
}
