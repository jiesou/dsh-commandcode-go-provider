/**
 * Command Code Go adapter: a harness `LlmAdapter` whose stream transport is
 * Command Code's private `/alpha/generate` gateway, which is the only
 * endpoint a Go-plan subscription can call (the OpenAI-compatible Provider
 * API answers 403 for Go).
 *
 * The adapter is transport-only: per-account connection facts (display name,
 * base URL, key reference) arrive through a route-aware thunk resolved once
 * per operation and the bearer key through a per-route resolver, so the
 * registering plugin owns validation, layering, and credential policy. Model
 * metadata — the scanned Go catalog, shared by every account — flows through
 * `listModels()` / `resolveModel()`.
 *
 * @module dsh-commandcode-go-provider/adapter
 */
var __addDisposableResource = (this && this.__addDisposableResource) || function (env, value, async) {
    if (value !== null && value !== void 0) {
        if (typeof value !== "object" && typeof value !== "function") throw new TypeError("Object expected.");
        var dispose, inner;
        if (async) {
            if (!Symbol.asyncDispose) throw new TypeError("Symbol.asyncDispose is not defined.");
            dispose = value[Symbol.asyncDispose];
        }
        if (dispose === void 0) {
            if (!Symbol.dispose) throw new TypeError("Symbol.dispose is not defined.");
            dispose = value[Symbol.dispose];
            if (async) inner = dispose;
        }
        if (typeof dispose !== "function") throw new TypeError("Object not disposable.");
        if (inner) dispose = function() { try { inner.call(this); } catch (e) { return Promise.reject(e); } };
        env.stack.push({ value: value, dispose: dispose, async: async });
    }
    else if (async) {
        env.stack.push({ async: true });
    }
    return value;
};
var __disposeResources = (this && this.__disposeResources) || (function (SuppressedError) {
    return function (env) {
        function fail(e) {
            env.error = env.hasError ? new SuppressedError(e, env.error, "An error was suppressed during disposal.") : e;
            env.hasError = true;
        }
        var r, s = 0;
        function next() {
            while (r = env.stack.pop()) {
                try {
                    if (!r.async && s === 1) return s = 0, env.stack.push(r), Promise.resolve().then(next);
                    if (r.dispose) {
                        var result = r.dispose.call(r.value);
                        if (r.async) return s |= 2, Promise.resolve(result).then(next, function(e) { fail(e); return next(); });
                    }
                    else s |= 1;
                }
                catch (e) {
                    fail(e);
                }
            }
            if (s === 1) return env.hasError ? Promise.reject(env.error) : Promise.resolve();
            if (env.hasError) throw env.error;
        }
        return next();
    };
})(typeof SuppressedError === "function" ? SuppressedError : function (error, suppressed, message) {
    var e = new Error(message);
    return e.name = "SuppressedError", e.error = error, e.suppressed = suppressed, e;
});
import { attributionHeaders, CONTEXT_WINDOW_EXCEEDED_CODE, errorChain, IMAGE_OFFLOAD_REQUIRED_CODE, isContextWindowExceededError, isQuotaExceededError, LlmAdapter, LlmError, offloadedImageText, projectOffloadedImages, QUOTA_EXCEEDED_CODE, ReasoningEffortId, requiredImageOffload, } from '@deepseek-ai/dsh-llm';
import { requestImageDimensions } from '@deepseek-ai/dsh-attachment';
import { idleWatchdog, timeoutOf } from '@deepseek-ai/dsh-timeout';
import { buildRequest, CC_VERSION, chunkState, collectRequestImages, DEFAULT_MAX_TOKENS, eventToChunks, GATEWAY_EFFORTS, gatewayErrorDetail, parseEventStream, streamErrorDetail, } from './protocol.js';
/** Default maximum idle interval while an adapter stream read is outstanding. */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 300_000;
/** Default combined request/response context capacity. */
export const DEFAULT_CONTEXT_WINDOW = 1_000_000;
/**
 * Default inline image budget for one request: 2 MiB of base64, with the same
 * 1 MiB per image the pi-ai routes use. The gateway stream is stateless, so
 * every retained image rides every turn again; one full-size image is ~1.4 MB
 * on the wire and fits with room for a second before the oldest is offloaded.
 */
export const DEFAULT_MAX_REQUEST_IMAGE_BYTES = 2_097_152;
export { DEFAULT_MAX_TOKENS };
const STREAM_IDLE_TIMEOUT_CODE = 'LLM_STREAM_IDLE_TIMEOUT';
/**
 * One process-wide HTTP/1.1 dispatcher, built on first use and shared by every
 * request so connections keep pooling.
 *
 * Node >= 26 negotiates HTTP/2 for `fetch` by default and multiplexes all
 * gateway traffic onto a single connection; the gateway's Cloudflare edge
 * answers that burst shape by resetting streams with `ENHANCE_YOUR_CALM`,
 * which arrives here as a transport failure rather than a readable 429.
 * HTTP/1.1 keeps the same rate limit an ordinary HTTP status. A runtime
 * without the `undici` seam keeps the default instead of failing the request.
 */
let http1Dispatcher;
function gatewayDispatcher() {
    http1Dispatcher ??= import('undici')
        .then(({ Agent }) => new Agent({ allowH2: false }))
        .catch(() => undefined);
    return http1Dispatcher;
}
/**
 * Per-image request budget: the full 2048px normalized attachment, re-encoded
 * to fit 1MiB per image (the same per-image bound the pi-ai routes use).
 */
const REQUEST_IMAGE_POLICY = { maxPixels: 4_194_304, maxBytes: 1_048_576 };
/** Deterministic request target for one source image under the route budgets. */
function requestImageTarget(ref) {
    return {
        ...requestImageDimensions(ref.width, ref.height, REQUEST_IMAGE_POLICY.maxPixels),
        maxImageBytes: REQUEST_IMAGE_POLICY.maxBytes,
        imageTargetBytes: REQUEST_IMAGE_POLICY.maxBytes,
    };
}
function effortInfo(effort) {
    return { id: ReasoningEffortId(effort), name: GATEWAY_EFFORTS[effort] ?? effort };
}
/**
 * The exact base64 length of one request image, which is the representation the
 * gateway carries: every occurrence of a shared attachment counts again.
 * @param bytes - encoded byte length of the request version.
 * @returns the base64 character count.
 */
function base64Length(bytes) {
    return 4 * Math.ceil(bytes / 3);
}
/** Exact base64 length of one attachment's resolved request version. */
function requestImageVersions(versions) {
    const lengths = new Map(versions.map(version => [version.attachment.attachmentId, version.bytes]));
    return (block) => {
        const bytes = lengths.get(block.attachment.attachmentId);
        if (bytes === undefined) {
            throw LlmError.fromFailure({
                message: `no request bytes resolved for image attachment ${block.attachment.attachmentId}`,
                code: 'MISSING_ATTACHMENT',
            });
        }
        return base64Length(bytes);
    };
}
function modelInfo(provider, model) {
    return {
        provider,
        id: model.id,
        name: model.name ?? model.id,
        // An explicit omission is negative capability; an unknown model declares
        // nothing rather than guessing the endpoint (the two wrong answers do not
        // cost the same: over-claiming leaves a durable message no request can
        // replay, under-claiming refuses the image while it is still cheap).
        ...model.imageInput === undefined ? {} : { inputModalities: model.imageInput ? ['text', 'image'] : ['text'] },
    };
}
/**
 * Build the reasoning-effort selector for one model, or nothing at all.
 *
 * The gateway has no wire value that turns thinking off, so `Off` is offered
 * as an explicit "do not send `reasoning_effort`" entry — it lands at the
 * same wire shape as Default but lets callers pin the intent. A model exposes
 * exactly the efforts the catalog credits it with; a model the catalog leaves
 * blank (it decides its own depth) exposes no selector. No default effort is
 * pinned either: absence preserves the gateway's own.
 */
function reasoningFor(model) {
    const levels = (model?.efforts ?? []).filter(effort => effort in GATEWAY_EFFORTS);
    if (levels.length === 0)
        return undefined;
    return {
        efforts: [
            { id: ReasoningEffortId('off'), name: 'Off' },
            ...levels.map(effortInfo),
        ],
    };
}
/**
 * Command Code Go adapter. One instance serves every configured account; the
 * harness model id IS the gateway wire model id.
 */
export class CommandCodeGoAdapter extends LlmAdapter {
    config;
    constructor(config) {
        super();
        this.config = config;
    }
    /**
     * Resolve the request bytes for every retained image in the conversation. The
     * attachment service is optional: a deployment without one keeps serving
     * text-only traffic and fails loud only when an image actually arrives.
     *
     * A request that exceeds the route's image budget fails with
     * `IMAGE_OFFLOAD_REQUIRED` naming how many oldest occurrences must be
     * offloaded; the harness logs that selection and retries, so no image is ever
     * dropped without a durable decision.
     */
    async prepareRequestImages(messages, signal, maxRequestImageBytes) {
        const refs = collectRequestImages(messages);
        if (refs.length === 0)
            return undefined;
        const attachments = this.config.resolveAttachments?.();
        if (attachments === undefined) {
            throw new LlmError('image input requires the durable attachment service', 'UNSUPPORTED_CONTENT');
        }
        const versions = await Promise.all(refs.map(ref => attachments.readImageRequest(ref, requestImageTarget(ref), signal)));
        const offloadImages = requiredImageOffload(messages, {
            representation: 'base64',
            maxBytes: maxRequestImageBytes,
        }, requestImageVersions(versions));
        if (offloadImages > 0) {
            throw new LlmError(`commandcode-go request images exceed the ${maxRequestImageBytes}-byte base64 budget;`
                + ` ${offloadImages} more oldest occurrence(s) must be offloaded.`, IMAGE_OFFLOAD_REQUIRED_CODE, { offloadImages });
        }
        return new Map(versions.map(version => [version.attachment.attachmentId, version]));
    }
    /**
     * The one projection every request shares: an offloaded occurrence reaches
     * the gateway as placeholder text instead of bytes, and only retained
     * occurrences are resolved, encoded, and sent.
     */
    requestMessages(messages) {
        const attachments = this.config.resolveAttachments?.();
        const resolveImageAccess = this.config.resolveImageAccess;
        const projected = projectOffloadedImages(messages, (ref) => offloadedImageText(ref, attachments === undefined || resolveImageAccess === undefined
            ? undefined
            : resolveImageAccess(attachments, ref)));
        return projected === messages ? messages : [...projected];
    }
    providerInfo(provider) {
        return { id: provider, name: this.config.account(provider).displayName };
    }
    providerRetryPolicy(provider) {
        return this.config.account(provider).retryPolicy;
    }
    listModels(provider) {
        return Promise.resolve(this.config.account(provider).models.map(model => modelInfo(provider, model)));
    }
    resolveModel(provider, model, _signal) {
        const connection = this.config.account(provider);
        const configured = connection.models.find(entry => entry.id === model);
        const info = configured === undefined
            ? modelInfo(provider, { id: model, name: model })
            : modelInfo(provider, configured);
        const reasoning = reasoningFor(configured);
        return Promise.resolve({
            ...info,
            context: { contextWindow: configured?.contextWindow ?? connection.defaultContextWindow },
            defaultMaxTokens: configured?.maxTokens ?? connection.maxTokens,
            ...reasoning === undefined ? {} : { reasoning },
        });
    }
    async *stream(options) {
        const env_1 = { stack: [], error: void 0, hasError: false };
        try {
            const connection = this.config.account(options.provider);
            const apiKey = await this.config.resolveApiKey(options.provider);
            const consumer = new AbortController();
            const upstream = options.signal === undefined
                ? consumer.signal
                : AbortSignal.any([options.signal, consumer.signal]);
            const watchdog = __addDisposableResource(env_1, idleWatchdog(upstream, DEFAULT_STREAM_IDLE_TIMEOUT_MS, STREAM_IDLE_TIMEOUT_CODE), false);
            const iterator = this.request(options, watchdog.signal, connection, apiKey)[Symbol.asyncIterator]();
            let exhausted = false;
            try {
                while (true) {
                    const result = await watchdog.next(iterator);
                    if (result.done) {
                        exhausted = true;
                        return;
                    }
                    yield result.value;
                }
            }
            catch (error) {
                if (timeoutOf(watchdog.signal, STREAM_IDLE_TIMEOUT_CODE) !== undefined) {
                    throw new LlmError(`stream idle timeout after ${DEFAULT_STREAM_IDLE_TIMEOUT_MS}ms`, 'TIMEOUT', { cause: error });
                }
                if (options.signal?.aborted) {
                    throw new LlmError('request aborted by caller', 'ABORTED', { cause: error });
                }
                if (error instanceof LlmError)
                    throw error;
                throw new LlmError(errorChain(error), 'TRANSPORT', { cause: error });
            }
            finally {
                consumer.abort('Command Code stream consumer stopped');
                if (!exhausted && iterator.return !== undefined) {
                    try {
                        await iterator.return();
                    }
                    catch (_abortedTransportTeardown) {
                        // The consumer controller already owns termination; a return-time abort cannot add a second outcome.
                    }
                }
            }
        }
        catch (e_1) {
            env_1.error = e_1;
            env_1.hasError = true;
        }
        finally {
            __disposeResources(env_1);
        }
    }
    async *request(options, signal, connection, apiKey) {
        const messages = this.requestMessages(options.messages);
        const images = await this.prepareRequestImages(messages, signal, connection.maxRequestImageBytes);
        const body = buildRequest({ ...options, messages }, images);
        const payload = JSON.stringify(body);
        const headers = {
            'authorization': `Bearer ${apiKey}`,
            'content-type': 'application/json',
            'x-command-code-version': CC_VERSION,
            'x-cli-environment': 'production',
            'x-co-flag': 'false',
            ...attributionHeaders(),
        };
        let response;
        try {
            const init = {
                method: 'POST',
                headers,
                body: payload,
                signal,
            };
            const dispatcher = connection.http1 ? await gatewayDispatcher() : undefined;
            if (dispatcher !== undefined)
                init.dispatcher = dispatcher;
            response = await fetch(`${connection.baseURL}/alpha/generate`, init);
        }
        catch (error) {
            if (signal.aborted)
                throw error;
            // errorChain unwraps undici's `TypeError: fetch failed` down to the real
            // socket/DNS/TLS failure, which the message alone would otherwise hide.
            throw new LlmError(errorChain(error), 'TRANSPORT', { cause: error });
        }
        if (!response.ok) {
            const raw = await response.text().catch(() => '');
            const detail = gatewayErrorDetail(raw);
            throw LlmError.fromFailure({
                message: `${detail ?? raw} [model=${options.model}]`,
                code: upstreamErrorCode(response.status, detail ?? raw),
                status: response.status,
            });
        }
        if (!response.body) {
            throw new LlmError('returned no response body', 'EMPTY_RESPONSE');
        }
        const state = chunkState(new Map((options.tools ?? []).map(tool => [tool.name, tool.parameters])));
        for await (const event of parseEventStream(response.body)) {
            // A mid-stream failure arrives as an event, not an HTTP status; its
            // message is the only account of what went wrong.
            if (event.type === 'error') {
                const { detail, status } = streamErrorDetail(event);
                throw LlmError.fromFailure({
                    message: `${detail} [model=${options.model}]`,
                    code: upstreamErrorCode(status ?? 500, detail),
                    ...status === undefined ? {} : { status },
                });
            }
            // Each distinct content stream (text / reasoning / tool-call) opens its
            // own block index in arrival order.
            if (event.type === 'text-start' || event.type === 'reasoning-start' || event.type === 'tool-call') {
                state.blockIndex += 1;
            }
            yield* eventToChunks(event, state);
            // Only `finish` terminates: the gateway always precedes it with a
            // `finish-step` carrying the step usage, and the CLI's own reader also
            // waits for the bare `finish` carrying `totalUsage`.
            if (event.type === 'finish')
                return;
        }
        // Gateway closed without a finish event: treat as truncated.
        throw new LlmError('stream ended without a finish event', 'STREAM_CLOSED');
    }
}
/**
 * Map a gateway status and error text to a stable harness `LlmError` code.
 * The upstream sentinels come first because the gateway attaches them to
 * several statuses, and each names a failure the status alone gets wrong: the
 * key is fine when the plan is not, and an exhausted balance is terminal
 * where a rate limit is not.
 */
function upstreamErrorCode(status, detail) {
    if (detail.includes('MODEL_NOT_IN_PLAN'))
        return 'PERMISSION';
    if (detail.includes('PREMIUM_CREDITS_EXHAUSTED') || isQuotaExceededError(detail))
        return QUOTA_EXCEEDED_CODE;
    if (status === 429 || detail.includes('RATE_LIMITED'))
        return 'RATE_LIMIT';
    if (status === 401 || status === 403)
        return 'AUTH';
    if (status === 400) {
        return isContextWindowExceededError(detail) ? CONTEXT_WINDOW_EXCEEDED_CODE : 'INVALID_REQUEST';
    }
    if (status >= 500)
        return 'SERVER';
    return `HTTP_${status}`;
}
