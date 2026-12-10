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
    id: string;
    name: string;
    contextWindow: number;
    /** Reasoning-effort ids the gateway accepts for this model, in catalog order. */
    efforts?: string[];
    /** Whether the model accepts image input per the catalog's own modalities. */
    imageInput: boolean;
}
/**
 * The catalog reuses one display label across the paid and free tier of the
 * same model (`MiniMaxAI/MiniMax-M3` and `minimax/minimax-m3-free` are both
 * "MiniMax M3"). Free tiers are marked by a `-free` / `:free` id suffix, so
 * surface that in the name to keep the two apart.
 */
export declare function displayName(id: string, name: string): string;
/** Fetch the client catalog and keep the models it puts on the Go plan. */
export declare function fetchGoModels(url?: string, fetchImpl?: typeof fetch): Promise<GoModel[]>;
