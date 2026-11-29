/* Copyright(C) 2019-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * errors.ts: The typed error hierarchy for the UniFi Protect library.
 */
import type { LivestreamInit } from "../protocol/media/fmp4/init-segment.ts";

/**
 * The error model in one sentence: every failure the library raises is a subclass of {@link ProtectError}, and the *first* level of the hierarchy answers the only
 * question a caller universally needs answered - should I retry, or should I propagate?
 *
 * - {@link RecoverableError} means the operation could plausibly succeed if retried or deferred (a throttle window, a timeout, a transient network blip, a caller
 *   abort, a livestream stall). The caller decides the retry policy, and the owned HTTP pool's transparent retries of a transient answer or connection fault are the
 *   layer beneath that policy rather than a part of it.
 * - {@link FatalError} means retrying the same call will fail the same way (bad credentials, insufficient privileges, a 4xx/5xx the controller will keep returning,
 *   a protocol violation, a structural bootstrap failure), except that a {@link ProtectRequestError} carrying a status in the transport's retried set or a 429 is
 *   the controller's readiness answer or its rate limit rather than a verdict on the request: a status in the retried set is the answer a controller gives while
 *   restarting, starting a service or shedding load, and a 429 is the controller asking to be asked later, its `Retry-After` among the error's headers when it sent
 *   one, so a caller on a reconnect schedule retries such a request again later. The caller should surface or propagate it.
 *
 * Consumers branch on the abstract base for policy (`if(err instanceof RecoverableError) { defer(); }`) and on the concrete class for specific handling
 * (`if(err instanceof ProtectThrottledError) { waitFor(err.cooldownMs); }`). This is the Node idiom - a class hierarchy with `instanceof` - chosen deliberately over
 * a Result/Either return type, because it composes naturally with `try`/`catch`, `await`, and the platform's own error-cause chaining.
 *
 * Every error chains its underlying `cause` so `resolveErrnoCause` keeps working one hop down the chain (the shape undici raises for connection failures).
 *
 * @category Errors
 */
export abstract class ProtectError extends Error {

  // The constructor is protected: ProtectError, RecoverableError, and FatalError are abstract classification layers that are never instantiated directly. Only the
  // concrete leaf classes below are constructed. We derive `name` from `new.target` so each thrown error reports its precise class name in stack traces and logs
  // without every subclass having to restate it.
  protected constructor(message: string, options?: { cause?: unknown }) {

    super(message, { cause: options?.cause });

    this.name = new.target.name;
  }
}

/**
 * Abstract base for failures the caller may retry or defer. The library classifies the failure as recoverable and returns control so the caller can apply its own
 * backoff, escalation, or alternative-path policy, and the owned HTTP pool's transparent retries of a transient answer or connection fault are the layer beneath
 * that policy rather than a part of it.
 *
 * @category Errors
 */
export abstract class RecoverableError extends ProtectError {}

/**
 * Abstract base for failures the caller should propagate. Retrying the identical call will reproduce the identical failure, so the correct response is to surface it.
 * The exception is a {@link ProtectRequestError} carrying a status in the transport's retried set or a 429, which is the controller's readiness answer or its rate
 * limit rather than a verdict on the call, and which a later retry can clear.
 *
 * @category Errors
 */
export abstract class FatalError extends ProtectError {}

/**
 * We are inside the throttle cooldown window. The library has seen enough consecutive failures to back off from the controller, and this request was rejected
 * locally rather than sent. Retry once the cooldown elapses.
 *
 * @category Errors
 */
export class ProtectThrottledError extends RecoverableError {

  /** Milliseconds remaining (at throw time) before the cooldown window is expected to clear. */
  readonly cooldownMs: number;

  constructor(message: string, options: { cause?: unknown; cooldownMs: number }) {

    super(message, { cause: options.cause });

    this.cooldownMs = options.cooldownMs;
  }
}

/**
 * The controller did not answer in time. The request path raises it when the deadline the transport arms on its clock for each request elapses, when a connection
 * attempt times out, and when the controller stops responding before its reply is complete; each socket raises it when its connection attempt times out.
 *
 * Distinct from {@link ProtectAbortedError}: the deadline raises this when it wins the race, whereas an aborted error fires when the caller's signal wins. The
 * transport tells the two apart by identity - the failure a cancelled or expired request rejects with is the reason of the signal that fired - never by whether the
 * caller's signal happens to read aborted once the failure arrives.
 *
 * @category Errors
 */
export class ProtectTimeoutError extends RecoverableError {

  /** Milliseconds elapsed from the start of the request, or of a socket's connection attempt, to the timeout. */
  readonly elapsedMs: number;

  constructor(message: string, options: { cause?: unknown; elapsedMs: number }) {

    super(message, { cause: options.cause });

    this.elapsedMs = options.elapsedMs;
  }
}

/**
 * A connect, DNS, TLS, or socket-level failure reaching the controller, or a response whose bytes did not match the range or length the request expected, which the
 * transport classifies here because the controller was reached but no whole response arrived. The originating Node `ErrnoException` is preserved on the `cause`
 * chain (the shape undici raises as `TypeError("fetch failed", { cause: errnoError })`); `code` lifts the errno string out for convenient branching.
 *
 * @category Errors
 */
export class ProtectNetworkError extends RecoverableError {

  /** The Node errno string (e.g., `"ECONNREFUSED"`, `"ETIMEDOUT"`), when one could be resolved from the cause chain. */
  readonly code: string | undefined;

  constructor(message: string, options?: { cause?: unknown; code?: string }) {

    super(message, { cause: options?.cause });

    this.code = options?.code ?? resolveErrnoCause(options?.cause)?.code;
  }
}

/**
 * The controller presented a certificate the platform's verification refused. The request path and every socket raise it, so a caller reads one class wherever the
 * refusal was met, and its sentence names the address that was dialed and the verifier's own reason.
 *
 * Recoverable, and deliberately so: an operator who installs a certificate the verifier accepts fixes this while the process runs, so the connection monitor keeps
 * trying on its own cadence and finds the controller answering rather than stopping on a fault it would never retry. Subclassing {@link ProtectNetworkError} is what
 * keeps that true without any policy being restated - every reading that treats a reachability failure as recoverable treats this one the same way, and a caller that
 * wants the certificate case in particular branches on this class.
 *
 * @category Errors
 */
export class ProtectCertificateError extends ProtectNetworkError {

  /**
   * The address that was dialed, exactly as the transport or the socket dialed it: the host and port of the request path's origin, or of the socket's URL, each the
   * controller authority the consumer configured.
   */
  readonly host: string;

  constructor(options: { cause: unknown; host: string }) {

    super(ProtectCertificateError.#sentence(options), { cause: options.cause });

    this.host = options.host;
  }

  /* The sentence the class carries, composed from the address and what the platform said about the certificate. Every site that raises the class wants the same
   * words, so the composition lives here rather than at any of them, and a reader who wants to know exactly what a user is told reads this method.
   *
   * The reason clause is the platform's own message, trimmed, because the platform owns that text: a hand-kept map from code to prose would be a second source of
   * truth, and it would drift from Node's the moment the verifier's wording moved. A cause the errno resolution cannot read carries neither a reason nor a code, and
   * the sentence simply states the refusal - which is what a caller constructing this class outside the transport sites still gets.
   */
  static #sentence({ cause, host }: { cause: unknown; host: string }): string {

    const errno = resolveErrnoCause(cause);
    const code = errno?.code ?? "";
    const reason = errno?.message.trim() ?? "";

    return "The UniFi Protect controller at " + host + " presented a certificate that could not be verified" + ((reason.length > 0) ? (": " + reason) : "") +
      ((code.length > 0) ? (" (" + code + ")") : "") + ".";
  }
}

/**
 * The operation was cancelled rather than failed: the caller's `AbortSignal` fired, or the resource the operation needed closed - a wait pending on the events of a
 * subsystem that was disposed or tore down, or a request sent to a transport already disposed. Neither is the library's own deadline. Recoverable in the sense that
 * nothing went wrong with the controller - re-issuing the operation with a fresh signal, or on a fresh resource, is valid.
 *
 * @category Errors
 */
export class ProtectAbortedError extends RecoverableError {

  constructor(message: string, options?: { cause?: unknown }) {

    super(message, { cause: options?.cause });
  }
}

/**
 * A realtime channel produced no data for longer than its heartbeat watchdog window - either the events WebSocket (silent beyond `PROTECT_EVENTS_WATCHDOG_TIMEOUT`)
 * or a livestream session (silent beyond `PROTECT_LIVESTREAM_HEARTBEAT_TIMEOUT`). The underlying channel is presumed dead. As a `RecoverableError`, the error type
 * itself is the signal to recover: the events stream's subscriber (the `ConnectionMonitor`) re-bootstraps and relaunches, and a stalled livestream session's owner (the
 * pool's `ManagedSession`) drives a recovery loop that reconnects under the injected policy - the bare `LivestreamSession` escape hatch is the only livestream surface
 * that surfaces this verbatim to a direct consumer without recovering on its behalf.
 *
 * @category Errors
 */
export class ProtectStallError extends RecoverableError {

  /** Milliseconds of silence observed before the watchdog tripped. */
  readonly silentForMs: number;

  constructor(message: string, options: { cause?: unknown; silentForMs: number }) {

    super(message, { cause: options.cause });

    this.silentForMs = options.silentForMs;
  }
}

/**
 * Authentication failed: the controller refused the sign-in, an expired session could not be renewed, or a CSRF-token rotation did not complete. A refused sign-in
 * carries the controller's reason as `signInReason` when its answer named one, and its message names that reason in the library's words, which can be a condition
 * of the console rather than of the account, such as a console with no internet connection. Fatal because retrying with the same credentials reproduces the
 * failure until the account is corrected or the console's condition clears.
 *
 * @category Errors
 */
export class ProtectAuthError extends FatalError {

  /** The controller's reason for refusing the sign-in, when the failure is a refused sign-in whose answer named one. */
  readonly signInReason: ProtectSignInReason | undefined;

  /**
   * The HTTP status that triggered the classification, when the failure originated from a response: typically `401` for a request, and the login's own status for
   * a refused sign-in, `403` for most reasons and `499` for an account that requires multi-factor authentication.
   */
  readonly statusCode: number | undefined;

  constructor(message: string, options?: { cause?: unknown; signInReason?: ProtectSignInReason; statusCode?: number }) {

    super(message, { cause: options?.cause });

    this.signInReason = options?.signInReason;
    this.statusCode = options?.statusCode;
  }
}

/**
 * The credentials authenticated but lack the privilege the operation requires (typically a `403`; Protect reserves many operations for administrator accounts), or
 * the controller refused the sign-in of an account it knows but that has no access to this console, which carries the controller's reason as `signInReason`.
 * Fatal because the same account will keep being refused.
 *
 * @category Errors
 */
export class ProtectAuthorizationError extends FatalError {

  /** The controller's reason for refusing the sign-in, when the failure is a refused sign-in whose answer named one. */
  readonly signInReason: ProtectSignInReason | undefined;

  /** The HTTP status that triggered the classification, when the failure originated from a response (typically `403`, a refused sign-in's included). */
  readonly statusCode: number | undefined;

  constructor(message: string, options?: { cause?: unknown; signInReason?: ProtectSignInReason; statusCode?: number }) {

    super(message, { cause: options?.cause });

    this.signInReason = options?.signInReason;
    this.statusCode = options?.statusCode;
  }
}

/**
 * The reason a UniFi OS console gave for refusing a sign-in, carried as `signInReason` on the {@link ProtectAuthError} or {@link ProtectAuthorizationError} the
 * refusal throws. It holds the `code` and `message` of the controller's answer and nothing else from it. The error's own message is the library's sentence for the
 * code, so the controller's text is read here rather than from that message.
 *
 * @category Errors
 */
export interface ProtectSignInReason {

  /** The controller's code for the refusal, such as `"AUTHENTICATION_FAILED_INVALID_CREDENTIALS"`. */
  readonly code: string;

  /** The controller's own description of the refusal, in its words. */
  readonly message: string;
}

/**
 * The controller returned a non-2xx status the library does not classify more specifically (a 3xx, a 4xx other than 401/403, or any 5xx). The status, body, and
 * headers are preserved so the caller can inspect the controller's own explanation.
 *
 * @category Errors
 */
export class ProtectRequestError extends FatalError {

  /** The response body, when one was read. Left as `unknown` because it may be parsed JSON, raw text, or absent. */
  readonly body: unknown;

  /** The response headers, when captured. */
  readonly headers: Readonly<Record<string, string>> | undefined;

  /** The HTTP status code the controller returned. */
  readonly statusCode: number;

  constructor(message: string, options: { body?: unknown; cause?: unknown; headers?: Record<string, string>; statusCode: number }) {

    super(message, { cause: options.cause });

    this.body = options.body;
    this.headers = options.headers;
    this.statusCode = options.statusCode;
  }
}

/**
 * A wire- or response-level violation the library cannot make sense of: an event packet that does not match the documented frame structure, a WebSocket message that
 * breaks the spec the library decodes against, an HTTP response body that fails to parse, or a response missing data the operation requires. Fatal because the same
 * bytes will not decode or validate differently on retry - the defect is in the payload, not in reaching it.
 *
 * @category Errors
 */
export class ProtectProtocolError extends FatalError {

  constructor(message: string, options?: { cause?: unknown }) {

    super(message, { cause: options?.cause });
  }
}

/**
 * Compile-time exhaustiveness assertion for a closed discriminated union. Pass the value from a `default` branch (any point the type system has narrowed to `never`) and
 * adding an unhandled variant to the union becomes a *compile* error at this call site. At runtime - reachable only when untyped code smuggles in an unmodeled variant -
 * it throws a {@link ProtectProtocolError} rather than silently absorbing the value, surfacing the defect loudly. This is the single guard every exhaustive switch in the
 * library shares, so there is exactly one exhaustiveness primitive rather than one re-implemented per module.
 *
 * Correctness-critical switches use this - a missed variant there is a silent data defect. Presentation-only switches that must never crash use the inline
 * `value satisfies never` form with a safe fallback instead, getting the same compile-time enforcement without the runtime throw.
 *
 * @param value - The value the compiler has narrowed to `never`.
 *
 * @returns Never returns - always throws.
 *
 * @throws {@link ProtectProtocolError} always, naming the unhandled variant's `kind` when the variant is an object that carries one, or the variant's coerced
 * string form otherwise.
 *
 * @category Errors
 */
export function assertNever(value: never): never {

  // `value` is statically `never`, so we read its runtime shape defensively: an object variant carrying a `kind` property surfaces that tag, and anything else -
  // a bare string such as a modelKey, or an object variant tagged some other way (a `type`-tagged union, for instance) - falls back to its coerced string form,
  // which for a plain object without a `kind` property is the generic "[object Object]" rather than a name that distinguishes the variant.
  const variant = value as unknown;
  const detail = ((typeof variant === "object") && (variant !== null) && ("kind" in variant)) ? String(variant.kind) : String(variant);

  throw new ProtectProtocolError("Encountered an unhandled variant in an exhaustive switch: " + detail + ".");
}

/**
 * A connect option the library cannot act on, refused by `connect()` before any request is sent: a host that is missing or not a string, or a controller address no
 * URL can carry, such as an IPv6 literal with a zone (`fe80::1%en0`), a value carrying a userinfo before its last `@`, which a host never does, or one carrying a
 * path, a query or a fragment. An empty marker before the `@` (`@nvr.local`, `:@nvr.local`) names no account and folds away rather than being refused. Each refusal
 * that names the address quotes it with its userinfo masked by {@link maskAddressCredentials}, so a userinfo written into the address is never
 * printed. A livestream session raises it too, as it tears down, when it must send on a socket that has no `send` method: a stream asking for Opus over UBV on
 * its proxied route asks for its codec by a message on its socket, and a socket an injected `webSocket` factory builds may carry no way to send one. Fatal because
 * the same configuration is refused the same way on every attempt, so the caller corrects it rather than retrying.
 *
 * @category Errors
 */
export class ProtectConfigurationError extends FatalError {

  constructor(message: string, options?: { cause?: unknown }) {

    super(message, { cause: options?.cause });
  }
}

/**
 * The bootstrap sequence failed while fetching, parsing or applying the controller bootstrap document. `stage` marks which - `"fetch"` when the bootstrap endpoint
 * returns a non-2xx status, `"parse"` when the body cannot be decoded, `"apply"` when a decoded document cannot be folded into the state model - so the caller and the
 * diagnostics surface can report the precise point of failure rather than a generic "connect failed." A login or reachability failure is not wrapped here: a
 * transport-level failure reaching the endpoint propagates as its own typed error
 * (`ProtectNetworkError`, `ProtectTimeoutError`, `ProtectThrottledError`, `ProtectAbortedError`), and a login failure as `ProtectAuthError` when the controller
 * refused the sign-in, or `ProtectAuthorizationError` when it refused an account that has no access to this console, each carrying the controller's reason, or as
 * `ProtectRequestError` when it answered with a status that is no verdict on the credentials (a readiness answer in the transport's retried set, a rate limit, a
 * 3xx, or a 5xx outside the retried set).
 *
 * @category Errors
 */
export class ProtectBootstrapError extends FatalError {

  /** The stage of the connect sequence at which the failure occurred. */
  readonly stage: ProtectBootstrapStage;

  constructor(message: string, options: { cause?: unknown; stage: ProtectBootstrapStage }) {

    super(message, { cause: options.cause });

    this.stage = options.stage;
  }
}

/**
 * The stages of the `connect()` sequence, used to tag a {@link ProtectBootstrapError}. The sequence authenticates, fetches the bootstrap document, parses it, applies
 * it, then subscribes to the realtime stream; only the fetch, parse and apply stages are wrapped as a bootstrap error. A login failure already propagates as its own
 * typed error - `ProtectAuthError` (fatal) when the controller refused the sign-in, `ProtectAuthorizationError` (fatal) when it refused an account that has no access
 * to this console, `ProtectRequestError` (fatal) when it answered with a status that is no verdict on the credentials - and a reachability failure as
 * `ProtectNetworkError` (recoverable). A failure to open the realtime subscription propagates unwrapped rather than
 * tagged with any stage, so `"login"` and `"subscribe"` name stages of the sequence without either one being a tag a caller will observe on a thrown
 * `ProtectBootstrapError`.
 *
 * @category Errors
 */
export type ProtectBootstrapStage = "apply" | "fetch" | "login" | "parse" | "subscribe";

/**
 * A pooled livestream delivered a different stream than the one in flight, on a reconnect or on a live session: an init whose codec label, description or a track's
 * sample description differs from the stream's (H.264 to HEVC, a channel reconfigured mid-stream, a sample rate, channel count or dimensions that moved under the
 * same label, or parameter sets that changed under both). The reserved bits of an AV1 track's `av1C` record are no part of its sample description, because the
 * format reserves them and no decoder reads them. Fatal because no fixed-format consumer can adapt in place: an FFmpeg pipe cannot re-initialize, and HKSV
 * tolerates no second init segment. The pool surfaces this as a terminal a live or a recovering stream can raise - alongside
 * {@link ProtectLivestreamUnavailableError} when the recovery policy gives up instead - after which the consumer re-subscribes for a fresh stream against the new
 * format. `from` and `to` are the inits themselves, each with its codec label, its bytes and its description, so a consumer can log precisely what changed.
 *
 * @category Errors
 */
export class ProtectCodecChangeError extends FatalError {

  /** The init the stream began with: its codec label, bytes and description. */
  readonly from: LivestreamInit;

  /** The later init that differs from it, on a reconnect or on a live session: its codec label, bytes and description. */
  readonly to: LivestreamInit;

  constructor(message: string, options: { cause?: unknown; from: LivestreamInit; to: LivestreamInit }) {

    super(message, { cause: options.cause });

    this.from = options.from;
    this.to = options.to;
  }
}

/**
 * A livestream asked for one audio codec, and the controller is streaming another. A UBV stream drops audio of a codec other than the one it asked for, and ends on
 * this once that audio has run, on its own clock and with none of the asked codec between, for as long as the library waits for a stream's audio
 * (`PROTECT_LIVESTREAM_AUDIO_WAIT_MS`): the controller is not honoring the request. The pool ends the stream on it at once, the way a codec change ends one,
 * rather than through the recovery policy, so `livestreamRecoveryExhausted` never publishes for it. A `"preferDirect"` stream whose direct socket carries the other
 * codec ends on it without trying the proxied route, because the fallback answers a failed dial and this is none. Fatal because no retry changes what the
 * controller streams; the consumer re-subscribes asking for the codec it gets.
 *
 * @category Errors
 */
export class ProtectLivestreamAudioError extends FatalError {

  constructor(message: string, options?: { cause?: unknown }) {

    super(message, { cause: options?.cause });
  }
}

/**
 * A livestream's request needs a direct address the controller's negotiation did not offer: none at all, one that does not parse, or one that is not `wss:`. A
 * request needs one when it is a stream on its `"direct"` route, which dials it, or a stream asking for Opus over UBV, whose proxied route names its stream by
 * that address's path. A session raises it as it tears down, before it builds any socket, and the pool ends such a stream on it, the way a codec change ends one,
 * rather than through the recovery policy, so `livestreamRecoveryExhausted` never publishes for a request that could never succeed. A `"preferDirect"` stream
 * asking for Opus ends on it at its direct attempt, since its proxied route needs the same address. Fatal because the controller answers every renegotiation the
 * same way; the consumer re-subscribes on the `"proxied"` or `"preferDirect"` route, or asking for AAC.
 *
 * @category Errors
 */
export class ProtectLivestreamRouteError extends FatalError {

  constructor(message: string, options?: { cause?: unknown }) {

    super(message, { cause: options?.cause });
  }
}

/**
 * A pooled livestream's recovery policy gave up. The `phase` names which regime the pool gave up in: `establishing` means no media segment arrived within the
 * bounded establishment deadline (the stream may have connected and sent its init, but never produced media), and `recovering` means a previously-live stream could
 * not be re-established and the policy elected to stop. Fatal because the policy, which decides whether to keep trying, has declared the stream unrecoverable; the
 * consumer re-subscribes if it still wants the stream. `attempts` carries how many failed attempts the episode counted before the policy returned `giveUp`, which
 * leaves out a `"preferDirect"` stream's direct attempt that ended before its first media and fell back at once.
 *
 * @category Errors
 */
export class ProtectLivestreamUnavailableError extends FatalError {

  /** The number of failed attempts the recovery episode counted before the policy gave up. */
  readonly attempts: number;

  /** Which regime the give-up occurred in: bounded establishment, or unbounded live recovery. */
  readonly phase: "establishing" | "recovering";

  constructor(message: string, options: { attempts: number; cause?: unknown; phase: "establishing" | "recovering" }) {

    super(message, { cause: options.cause });

    this.attempts = options.attempts;
    this.phase = options.phase;
  }
}

/**
 * The requested operation is not available on this device. This is a *client-side precondition* failure - distinct from {@link ProtectRequestError}, which classifies a
 * status the controller actually returned - raised before any request is issued because the device lacks the capability the operation requires (for example, a package
 * snapshot on a camera that has no secondary package sensor). Fatal because a device's capabilities do not change on retry; the caller should pick a different operation
 * or device. The optional `feature` names the missing capability flag, for precise logging and programmatic branching.
 *
 * @category Errors
 */
export class ProtectUnsupportedError extends FatalError {

  /** The device capability flag whose absence triggered the rejection (e.g., `"hasPackageCamera"`), when the call site identified one. */
  readonly feature: string | undefined;

  constructor(message: string, options?: { cause?: unknown; feature?: string }) {

    super(message, { cause: options?.cause });

    this.feature = options?.feature;
  }
}

/* How far below the value that was caught any reader of a `cause` chain descends. Real chains are short - a client wraps a transport failure, the transport wraps
 * a socket failure - and the bound is what makes the descent terminate at all: a chain that refers back to itself simply exhausts it, so no cycle bookkeeping has
 * to exist. Counted in descents, so the value handed in is depth zero and this many links below it are still read.
 */
const CAUSE_CHAIN_DEPTH = 8;

/**
 * Yield a thrown value and then each link beneath it down its `cause` chain, ending at a link that carries no further cause or at the depth bound.
 *
 * A wrapped failure presents what a reader needs below what it caught, so every reader asking such a question descends the same chain, and the descent lives here
 * once: {@link formatErrorChain} takes the sentences from each link, and the transport failure classifier takes the codes and the cancellation markers. The library
 * takes no runtime dependency on homebridge-plugin-utils, so the descent its `causeChain` states is implemented here as well, and the differential tests that hold
 * each reader to homebridge-plugin-utils' own are what keep the two descents one rule.
 *
 * Every link is yielded verbatim, including a final one that is not an object, and what a link means is left to the reader. It is not published from the library's
 * public surface, because its readers are the library's own.
 *
 * @param error - Whatever was thrown or rejected. Any value at all can be handed to it, including values that are not errors.
 *
 * @returns A generator yielding the value handed in, then each `cause` beneath it.
 *
 * @category Utilities
 */
export function *causeChain(error: unknown): Generator<unknown, void, undefined> {

  let link: unknown = error;

  for(let depth = 0; depth <= CAUSE_CHAIN_DEPTH; depth++) {

    yield link;

    // A value that is not an object holds nothing beneath it, and neither does one carrying no `cause` key at all, so either ends the descent. A key present with
    // the value `undefined` is a link like any other: the descent yields it, finds nothing beneath it, and ends on the following pass.
    if((typeof link !== "object") || (link === null) || !("cause" in link)) {

      return;
    }

    link = link.cause;
  }
}

/**
 * Render an arbitrary thrown value as clean text, carrying every further diagnosis its `cause` chain holds. An `Error` surfaces its `message`; anything else is
 * coerced through `String(...)`.
 *
 * A wrapped failure presents its diagnosis below the sentence that was caught: a {@link ProtectBootstrapError} wraps the transport's classified failure, and a
 * socket's {@link ProtectNetworkError} wraps the platform's own error, so a reader that takes the top message alone drops exactly the part an operator needs. This
 * follows the `cause` chain down and appends each further message after a colon. The following rules decide what it appends:
 *
 * 1. Only an `Error` link contributes text. A cause that is a plain object is structured context for code to read - a code, a status, a response body - so
 *    rendering it would print `[object Object]` at best and a secret at worst. Such a link contributes nothing and the descent continues below it, which is what
 *    lets an error sitting under one still be rendered.
 * 2. A link whose words the text so far already carries contributes nothing. A wrapper that builds its own message around its cause therefore names that cause
 *    once rather than twice, and a rendering nested inside another stays stable.
 * 3. One terminal period is removed from every message taken, the top one included, so the text carries none of its own and the sentence that embeds it supplies
 *    the period.
 * 4. The descent is bounded, which is also what ends a chain that refers back to itself: such a chain repeats messages the text already holds, so rule 2 appends
 *    nothing and the bound stops the walk.
 *
 * The library takes no runtime dependency on homebridge-plugin-utils, so the rule its `formatErrorMessage` states is implemented here as well. A differential test
 * feeds a table of error shapes through both and asserts equal output, which is what keeps the two of them one rule. Every place the library renders an error for
 * a person reads this, so a consumer reading a connection transition's reason sees the words the debug line beside the lost line logged.
 *
 * @param error - The thrown value. Typed `unknown` because catch bindings, event handlers, and rejected promises all deliver untyped values.
 *
 * @returns The rendered text, carrying each further diagnosis the cause chain held and no terminal period of its own.
 *
 * @category Utilities
 */
export function formatErrorChain(error: unknown): string {

  let rendered = ((error instanceof Error) ? error.message : String(error)).replace(/\.$/, "");

  /* Each link below the one that was caught may hold the diagnosis the wrapper's own sentence lacks. An empty message is contained in every string, so it falls
   * out of the containment rule with no case of its own.
   */
  for(const link of causeChain(error).drop(1)) {

    if(!(link instanceof Error)) {

      continue;
    }

    const text = link.message.replace(/\.$/, "");

    // The containment check reads everything rendered so far rather than the top message alone, so a link whose words an earlier link already appended is not
    // repeated either.
    if(!rendered.includes(text)) {

      rendered += ": " + text;
    }
  }

  return rendered;
}

/**
 * Whether a failure is the controller refusing in a way that asking again sooner cannot change: a refused identity or privilege, as {@link isSignInRefusal} reads
 * one, or a refused request rate, the HTTP 429 the transport classifies as a {@link ProtectRequestError}. In each the controller answered, and its answer stands
 * until a person corrects the credentials or the privilege, the console's condition that kept it from checking a sign-in clears, or the controller lifts its
 * limit, so a caller retrying a connection waits for any of them on the slower `PROTECT_RECOVERY_REFUSAL_SCHEDULE_MS` rather than at the pace it keeps for a
 * controller it cannot reach. The library's own recovery chooses its schedule by this reading, so a connect retry that branches on it walks that schedule for
 * exactly the failures recovery walks it for.
 *
 * It pairs with {@link isSignInRefusal}, the narrower reading: this one chooses the schedule, and that one chooses how a loss is announced, because a refused
 * sign-in waits on a person to correct the credentials while a rate limit is the controller asking to be asked less often.
 *
 * A {@link ProtectBootstrapError} handed in is read by the `cause` it carries, because a refused bootstrap read arrives wrapped in that error at the fetch stage,
 * and no further, so a bootstrap error wrapping another bootstrap error answers false. Every other error is read as itself, so a network fault carrying a refusal
 * somewhere below it is the network fault it is. The answer is a plain `boolean` rather than a type guard, because in the wrapped case the refusal is the `cause`
 * of the value handed in rather than that value.
 *
 * @param error - The error value to classify. Typed `unknown` because catch bindings, event handlers, and rejected promises all deliver untyped values.
 *
 * @returns `true` when the failure, or the cause a bootstrap error carries, is a refused identity, a refused privilege or a refused request rate; `false` for
 *   anything else.
 *
 * @category Utilities
 */
export function isControllerRefusal(error: unknown): boolean {

  const answer = unwrapBootstrapError(error);

  return isSignInRefusal(error) || ((answer instanceof ProtectRequestError) && (answer.statusCode === 429));
}

/**
 * Whether a failure is the controller refusing the sign-in: the identity itself, or a condition of the console that kept it from checking the identity, which the
 * library classifies as a {@link ProtectAuthError}, or a privilege the identity lacks, which it classifies as a {@link ProtectAuthorizationError}. It is the
 * narrower reading of a refusal, and it chooses the library's refused announcement, because nothing changes until a person corrects the credentials or the
 * privilege, or the console's condition clears. It chooses no schedule: a caller retrying a connection chooses its schedule by {@link isControllerRefusal}, which
 * reads a refused sign-in and a rate limit alike.
 *
 * A {@link ProtectBootstrapError} handed in is read by the `cause` it carries, because a refused bootstrap read arrives wrapped in that error at the fetch stage,
 * and no further, so a bootstrap error wrapping another bootstrap error answers false. Every other error is read as itself, so a network fault carrying a refusal
 * somewhere below it is the network fault it is.
 *
 * The answer is a plain `boolean` rather than a type guard, because in the wrapped case the value handed in is the wrapper and the refusal is its `cause`, so
 * narrowing the value handed in would claim something untrue of it.
 *
 * @param error - The error value to classify. Typed `unknown` because catch bindings, event handlers, and rejected promises all deliver untyped values.
 *
 * @returns `true` when the failure, or the cause a bootstrap error carries, is a refused identity or a refused privilege; `false` for anything else, a rate limit
 *   among them.
 *
 * @category Utilities
 */
export function isSignInRefusal(error: unknown): boolean {

  const answer = unwrapBootstrapError(error);

  return (answer instanceof ProtectAuthError) || (answer instanceof ProtectAuthorizationError);
}

/**
 * Safely resolve an unknown error to a Node `ErrnoException` shape.
 *
 * The following error shapes are recognized:
 *
 * 1. An `Error` whose `cause` chain wraps a Node `ErrnoException`. Undici raises this shape from upstream connection errors (DNS, TCP, TLS), where the surface
 *    error is the generic `TypeError("fetch failed")` and the actual errno data lives one hop down the cause chain.
 * 2. A bare `ErrnoException`. Filesystem reads, stream errors, and direct socket events surface this way - the error object itself carries `.code` and `.message`.
 *
 * Both shapes are validated to require `code` as a string before returning, guarding against the (rare but legal) case where an Error has a `code` property of a
 * non-string type. A non-string `code` would otherwise be returned under the `ErrnoException` type, which promises a string, so a consumer reading or comparing it
 * would be working from a false type.
 *
 * Anything outside these shapes (locally thrown TypeErrors with no cause, custom errors without `code`, non-Error throws) returns `undefined`. Internal callers
 * such as `ProtectNetworkError`'s constructor and `ProtectCertificateError`'s sentence treat that as no matching code and continue past it via optional chaining,
 * rather than treating the absence as an error condition in its own right.
 *
 * @param error - The error value to inspect. Typed `unknown` because catch bindings and event handlers receive untyped values.
 *
 * @returns The narrowed `NodeJS.ErrnoException` if the error matches either recognized shape, or `undefined` for unknown shapes.
 *
 * @category Utilities
 */
export function resolveErrnoCause(error: unknown): NodeJS.ErrnoException | undefined {

  // Shape 1: an Error wrapping a Node ErrnoException through the standard `cause` chain. Matches Undici's TypeError("fetch failed", { cause: errnoError }) idiom.
  if((error instanceof Error) && (error.cause instanceof Error) && ("code" in error.cause) && (typeof (error.cause as NodeJS.ErrnoException).code === "string")) {

    return error.cause as NodeJS.ErrnoException;
  }

  // Shape 2: a bare ErrnoException, as Node delivers from filesystem, stream, and socket APIs.
  if((error instanceof Error) && ("code" in error) && (typeof (error as NodeJS.ErrnoException).code === "string")) {

    return error as NodeJS.ErrnoException;
  }

  return undefined;
}

/**
 * The failure a reading of what went wrong reads. The readings of a refusal and the recovery hint all open the bootstrap wrapper through this one rule, so they
 * never disagree on which error they read.
 *
 * What is read is the error handed in, or the `cause` of a {@link ProtectBootstrapError} handed in, and no further. A bootstrap read the controller answered with
 * a failure, a refusal or an answer carrying a `Retry-After` among them, arrives wrapped in that error at the fetch stage, so this opens that one wrapper. Every
 * other error is read as itself, so a network fault carrying a refusal somewhere below it is the network fault it is, and a bootstrap error wrapping another
 * bootstrap error yields the inner wrapper, which no reading recognizes.
 *
 * It is not published from the library's public surface, because its readers are the library's own.
 *
 * @param error - Whatever was thrown or rejected. Any value at all can be handed to it, including values that are not errors.
 *
 * @returns The cause a bootstrap error carries, or the value handed in when it is anything else.
 *
 * @category Utilities
 */
export function unwrapBootstrapError(error: unknown): unknown {

  return (error instanceof ProtectBootstrapError) ? error.cause : error;
}
