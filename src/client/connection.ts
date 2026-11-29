/* Copyright(C) 2019-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * connection.ts: ConnectionMonitor - the connection-state FSM, reboot detection, and auto-recovery coordinator that folds the transport throttle and the events-stream
 * stall into one observable health surface.
 */

/**
 * `ConnectionMonitor` is the single coordinator that responds to the detection signals the lower layers emit: the {@link Transport}'s throttle rails (the half-open
 * circuit breaker's reachability verdict) and the {@link EventStream}'s `error` rail (the silence watchdog's channel-liveness verdict). Detection lives with the resource
 * that owns the signal; the response - verify, re-bootstrap, relaunch, and the state machine that narrates it - lives here. This is the same detect-here/respond-there
 * split the throttle and the stall already use; the monitor is the responder half of that split.
 *
 * **The monitor is pure FSM and policy; it does not own a raw `EventStream`.** The events WebSocket must be relaunched on recovery (the stream never self-reconnects - it
 * tears down on a stall), which means the packet bridge and the stall subscription re-attach to each new socket. Fusing that lifecycle into the monitor would pile two
 * responsibilities into one class and force per-relaunch `.on`/`.off` bookkeeping. So the replaceable stream lives behind {@link ManagedEventStream} - the structural
 * sibling of the livestream pool's managed session - which exposes a stable surface (`opened` / `relaunch` / a once-wired `onError` callback / a `packetSink`) so the
 * monitor wires in exactly once and never re-attaches across relaunches.
 *
 * **`state` is derived, never a stored enum.** `state = (transport.isThrottled && (phase === "healthy")) ? "throttled" : phase`, where `phase` is the recovery sub-state.
 * `throttled` surfaces only when the breaker is the *sole* fault (phase `healthy`); once recovery is underway the recovery phase (`degraded`/`reconnecting`/`lost`) takes
 * precedence, because the monitor - not the breaker - owns reachability re-probing, and `lost`/`reconnecting` is the more actionable truth than a cooldown. A transition
 * is just "recompute the derived value after any input and emit when it differs," so there is no transition table to drift out of sync.
 *
 * **Coupling is narrow and inverted.** The transport dependency is the structural {@link ThrottleSource} (exactly `isThrottled` plus the two throttle rails), not the
 * concrete class; the store is read only through its public `observe`/`snapshot`; every other I/O is an injected dependency wired at the composition root (the
 * events-stream factory, the packet sink, `reBootstrap`, `verify`). The monitor imports no live object from below: its value imports from the transport are the
 * pure failure classifier the lost line names its cause by, the connection-fault level table it levels that line by, and the sign-in refusal vocabulary it words
 * a refused sign-in from, code that holds no connection, no timer and no state.
 *
 * @module ConnectionMonitor
 */
import type { ConnectionRebootDetectedPayload, EventsReconnectingPayload } from "../shared/diagnostics.ts";
import { PROTECT_REBOOT_ANTICIPATION_WINDOW_MS, PROTECT_REBOOT_DETECTION_THRESHOLD, PROTECT_RECOVERY_BACKOFF_KNOWN_MS, PROTECT_RECOVERY_BACKOFF_UNKNOWN_MS,
  PROTECT_RECOVERY_REFUSAL_SCHEDULE_MS, PROTECT_RECOVERY_STEADY_INTERVAL_MS } from "../shared/settings.ts";
import { ProtectAbortedError, ProtectAuthError, ProtectAuthorizationError, ProtectError, ProtectNetworkError, ProtectRequestError, ProtectStallError,
  ProtectTimeoutError, causeChain, formatErrorChain, isControllerRefusal, isSignInRefusal, unwrapBootstrapError } from "../shared/errors.ts";
import { millisecondsSince, wallClock } from "../shared/clock.ts";
import type { Clock } from "../shared/clock.ts";
import { EventBus } from "../shared/event-bus.ts";
import type { EventStream } from "../transport/events-stream.ts";
import type { ProtectLogging } from "../shared/logging.ts";
import type { RawPacket } from "../protocol/realtime/packet.ts";
import type { StateStore } from "../state/store.ts";
import type { StreamOptions } from "../shared/event-bus.ts";
import type { TypedEvent } from "../protocol/realtime/events.ts";
import { channels } from "../shared/diagnostics.ts";
import { classifyTransportError } from "../transport/failure.ts";
import { connectionFaultLevel } from "../transport/connection-fault.ts";
import { noopLog } from "../shared/logging.ts";
import { readSignInRefusal } from "../transport/sign-in-refusal.ts";
import { selectControllerUpSince } from "../state/selectors.ts";

// The recovery sub-state the monitor maintains internally. `state` exposes this widened with the derived `throttled` value (see ConnectionState), so the throttle verdict
// never has to be mirrored into a stored field - it is read live from the transport.
/** @internal */
type RecoveryPhase = "degraded" | "healthy" | "lost" | "reconnecting";

// Which network backoff curve a recovery episode opens on, chosen by how certain the fault's cause is. A `known` reboot (a self-initiated controller reboot, the one
// case where the cause is certain) opens on the long, return-time-anticipating curve; everything else is `unknown` and opens on the prompt curve. A track sets the
// episode's delay schedule (see #recoveryDelays, which also gives way to the refusal schedule while the controller refuses the sign-in or limits the request rate)
// and is what isRebooting reports; the phase machinery is identical.
/** @internal */
type RecoveryTrack = "known" | "unknown";

/* The shape every recovery schedule the delay generator walks takes: staged delays, then a steady floor. The refusal schedule is published in this shape, and the
 * network tracks are published as separate constants for their ladders and their shared floor, so each track is composed into it once here. The readonly members are
 * what let one variable hold any schedule, the refusal constant's readonly tuple included.
 */
interface RecoverySchedule {

  readonly backoff: readonly number[];
  readonly steady: number;
}

const NETWORK_RECOVERY_SCHEDULES_MS: Readonly<Record<RecoveryTrack, RecoverySchedule>> = {

  known: { backoff: PROTECT_RECOVERY_BACKOFF_KNOWN_MS, steady: PROTECT_RECOVERY_STEADY_INTERVAL_MS },
  unknown: { backoff: PROTECT_RECOVERY_BACKOFF_UNKNOWN_MS, steady: PROTECT_RECOVERY_STEADY_INTERVAL_MS }
};

/* The wait a failed recovery attempt's answer asks for, in milliseconds, or null when it asks for none. A controller asks for time with a `Retry-After`, which the
 * transport hands back at once among the headers of the `ProtectRequestError` it classifies the answer as: the liveness probe throws that error as itself, the
 * re-bootstrap as the cause of a `ProtectBootstrapError`, and a relogin a 401 on one of them triggers throws its own answer's error as itself, unwrapped, so this
 * reads the fault or the cause such a wrapper carries, by the one wrapper rule the readings of a refusal share. No other fault carries an answer's headers: a
 * refused sign-in is classified without them, and a socket that fails, the live stream's or a relaunch's, has no answer to carry. A value of digits alone is
 * delay-seconds, and any other value is read as an HTTP-date, a time of day, so its distance is taken from `now`, the clock's time of day at the read, rather than
 * from the monotonic reading, whose origin is the platform's and not the epoch a date is written against. A value that reads as neither, or a distance of zero or
 * less, asks for nothing. The wait is capped at the refusal schedule's steady interval, the slowest rung recovery walks, so a controller that asks for hours or
 * names a date far out never parks recovery past it.
 */
function recoveryHint(fault: ProtectError | null, options: { now: number }): number | null {

  const answer = unwrapBootstrapError(fault);

  if(!(answer instanceof ProtectRequestError)) {

    return null;
  }

  const value = answer.headers?.["retry-after"];

  if(value === undefined) {

    return null;
  }

  const wait = /^\d+$/.test(value) ? (Number(value) * 1000) : (Date.parse(value) - options.now);

  // A value that reads as no date is NaN here, and NaN fails this comparison as a distance of zero or less does.
  if(!(wait > 0)) {

    return null;
  }

  return Math.min(wait, PROTECT_RECOVERY_REFUSAL_SCHEDULE_MS.steady);
}

// The class a lost connection is announced as, chosen by what clears the loss: the controller stops refusing the sign-in, it stops limiting the request rate, a
// person fixes the certificate or the address, or the fault heals itself. Each class carries its own level, the lost line's sentence names the cause within it, and
// an episode announces its loss again whenever the class changes.
/** @internal */
type LossClass = "mustFix" | "rateLimited" | "refused" | "selfHealing";

/* The lost line's level for each class. A refused sign-in and a fault a person must fix log at error, because nothing changes until someone acts. A rate limit,
 * the controller asking to be asked less often, and a fault that heals itself log at warning, which is the floor, because a lost connection always matters to a
 * user even when recovery will clear it.
 */
const LOSS_LEVELS: Readonly<Record<LossClass, "error" | "warn">> = {

  mustFix: "error",
  rateLimited: "warn",
  refused: "error",
  selfHealing: "warn"
};

/* The class a loss is announced as. The refusals are read first, above the level table, which reads a refused sign-in and a rate limit alike as a codeless failure
 * like any other error type of this library's own: a refused sign-in, then any other refusal, which is a rate limit. Each is read by its published reading, so
 * the class sees through the bootstrap wrapper exactly as the recovery schedule does, and a rate limit the re-bootstrap meets is announced as one. Every other
 * reason asks the table with `open` false, and that is the rule's own answer rather than a choice: every reason a loss is concluded on is a one-shot request (the
 * verify probe, the re-bootstrap) or a relaunch whose stream never opened, because a relaunch whose stream opens is a recovery. The table's error, a certificate
 * nothing trusts or a host name that does not resolve, is a fault a person must fix, and every other answer, quiet among them, is a fault that heals itself, which
 * is what holds the lost line at warning or above.
 */
function lossClassOf(reason: ProtectError): LossClass {

  if(isSignInRefusal(reason)) {

    return "refused";
  }

  if(isControllerRefusal(reason)) {

    return "rateLimited";
  }

  return (connectionFaultLevel(classifyTransportError(reason), { open: false }) === "error") ? "mustFix" : "selfHealing";
}

/* The lost line's sentence: what happened, in plain words, and what recovery does next, chosen by the fault's cause within the class it is announced as, so the
 * wording adds no announcement edge. A refused sign-in is named in its refusal's own clause, as the sign-in refusal vocabulary reads the code the error carries,
 * and a rate limit has a sentence of its own. Every other fault is read by its transport classification and by the bootstrap wrapper's rule, in this order: a
 * certificate nothing trusts; an address that does not resolve, whichever class its code puts it in, named by the host name the resolver's error carries where
 * one does; an answer with an HTTP error status; a connection attempt that timed out; a reply that did not arrive in time; and any other failure.
 */
function lostSentence(reason: ProtectError, lossClass: LossClass): string {

  if(lossClass === "refused") {

    const answer = unwrapBootstrapError(reason);
    const { clause, remedy } = readSignInRefusal(((answer instanceof ProtectAuthError) || (answer instanceof ProtectAuthorizationError)) ?
      answer.signInReason?.code : undefined);

    return "Unable to sign in to the UniFi Protect controller: " + clause + "." + ((remedy !== undefined) ? (" " + remedy) : "") + " Retrying periodically.";
  }

  if(lossClass === "rateLimited") {

    return "The UniFi Protect controller is limiting requests. Retrying more slowly until it allows them again.";
  }

  const failure = classifyTransportError(reason);

  if(failure.kind === "certificate") {

    return "Unable to connect to the UniFi Protect controller: its certificate could not be verified. Retrying periodically.";
  }

  if(failure.kind === "dns") {

    // The platform's resolver error carries the name it could not resolve, so the first link of the chain that carries a host name is the resolver's own.
    const hostname = causeChain(reason).find((link): link is { hostname: string } => (typeof link === "object") && (link !== null) && ("hostname" in link) &&
      (typeof link.hostname === "string"))?.hostname;

    return "Unable to reach the UniFi Protect controller: its address" + ((hostname !== undefined) ? (" (" + hostname + ")") : "") +
      " could not be found. Retrying until it responds.";
  }

  if(unwrapBootstrapError(reason) instanceof ProtectRequestError) {

    return "Unable to connect to the UniFi Protect controller: it answered with an error. Retrying until it recovers.";
  }

  if(failure.kind === "connect-timeout") {

    return "Unable to reach the UniFi Protect controller: the connection timed out. Retrying until it responds.";
  }

  if(failure.kind === "timeout") {

    return "Unable to reach the UniFi Protect controller: it did not respond in time. Retrying until it responds.";
  }

  return "Unable to reach the UniFi Protect controller: a network error occurred. Retrying until it responds.";
}

/**
 * The connection's observable state. `healthy` is steady operation; `degraded` means a fault was detected and reachability is being probed; `reconnecting` means the
 * controller is reachable and the monitor is re-bootstrapping and relaunching the events stream; `lost` means the controller is unreachable, is refusing the
 * sign-in or is limiting the request rate, and recovery is retrying on the schedule that cause calls for; `throttled` means the transport's circuit breaker is open
 * (HTTP is paused on a cooldown). `throttled` is derived live from the transport and takes precedence.
 *
 * @category Client
 */
export type ConnectionState = RecoveryPhase | "throttled";

/**
 * One edge of the connection-state machine, yielded by {@link ConnectionMonitor.observe} and carried on the `stateChanged` event. `reason` is present when a typed fault
 * (a stall, a failed liveness probe) drove the edge, and it holds that failure's whole cause chain as {@link formatErrorChain} renders it, so the controller's own
 * diagnosis reaches a consumer rather than the wrapper's sentence alone: the edge into `lost` renders its fault exactly as the debug line beside the lost line
 * logs it.
 *
 * @category Client
 */
export interface ConnectionTransition {

  from: ConnectionState;
  reason?: string;
  to: ConnectionState;
}

/**
 * The events {@link ConnectionMonitor} publishes on its state, controller-lifecycle, and throttle rails.
 *
 * - `stateChanged` fires on every connection-state edge.
 * - `controllerLost` fires when the connection is concluded lost, and again whenever the cause of the loss changes class among a refused sign-in, a rate limit, a
 *   fault a person must fix and a fault that heals itself, carrying the typed fault that settled it.
 * - `controllerRebooted` fires when the controller's self-reported boot time changes, carrying the previous and new values.
 * - `controllerRecovered` fires when recovery completes after the connection was lost, into `healthy` or into `throttled` when the transport's breaker is open.
 * - `throttleEntered` / `throttleExited` forward the transport breaker's transitions.
 *
 * @category Client
 */
export interface ConnectionEvents {

  controllerLost: [reason: ProtectError];
  controllerRebooted: [info: { newUpSince: number; previousUpSince: number }];
  controllerRecovered: [];
  stateChanged: [transition: ConnectionTransition];
  throttleEntered: [];
  throttleExited: [];
}

/**
 * The narrow Transport surface the monitor depends on - exactly the throttle verdict and the two throttle rails, nothing more. Expressing the dependency as this
 * structural type (rather than the concrete {@link Transport}) is what makes the contract's "narrow coupling to Transport" a compile-time guarantee: the monitor cannot
 * reach into the transport's request path or breaker internals because the type does not expose them. The concrete `Transport` satisfies this structurally.
 *
 * @category Client
 */
export interface ThrottleSource {

  readonly isThrottled: boolean;
  on(event: "throttleEntered" | "throttleExited", handler: () => void): Disposable;
}

/**
 * Construction options for {@link ConnectionMonitor}. Every I/O dependency is injected and wired at the composition root, mirroring how every other subsystem in the
 * library inverts its dependencies.
 *
 * - `eventStreamFactory` builds an events stream for a given `lastUpdateId`; it is the single construction path, used for the initial stream and every relaunch. The
 *   optional `signal` is bound only to the initial connect, never to a relaunch (a relaunch must not inherit a possibly-stale connect signal).
 * - `packetSink` receives every decoded {@link TypedEvent} from whichever inner stream is live (the composition root fans it into the store and the client firehose).
 * - `rawPacketSink` receives the {@link RawPacket} of every decoded frame from whichever inner stream is live (the composition root fans it into the client's raw
 *   firehose); it carries the unmodeled frames `packetSink` never sees. Bridged across relaunches exactly as `packetSink` is, so the raw firehose survives recovery.
 * - `reBootstrap` fetches a fresh bootstrap, dispatches it, and returns its `lastUpdateId` to seed the relaunch - wired to the shared bootstrap fetch and the store's
 *   single dispatch chokepoint, so there is one fetch source and one write path.
 * - `verify` is the liveness probe - a GET against the bootstrap endpoint (the controller does not answer HEAD there), surfaced as {@link ConnectionMonitor.verify}.
 * - `store` is read only through `observe`/`snapshot` (reboot detection); `transport` is the narrow {@link ThrottleSource}.
 * - `signal` cancels the initial events-stream connect.
 *
 * @category Client
 */
export interface ConnectionMonitorOptions {

  clock?: Clock;
  eventStreamFactory: (lastUpdateId: string, signal?: AbortSignal) => EventStream;
  initialLastUpdateId: string;
  log?: ProtectLogging;
  packetSink: (event: TypedEvent) => void;
  rawPacketSink: (packet: RawPacket) => void;
  reBootstrap: (signal?: AbortSignal) => Promise<string>;
  signal?: AbortSignal;
  store: StateStore;
  transport: ThrottleSource;
  verify: (signal?: AbortSignal) => Promise<void>;
}

/**
 * Owns the *replaceable* events stream behind a stable surface, so the monitor subscribes once and never re-attaches across relaunches. It is the structural sibling of
 * the livestream pool's managed session: it builds the inner stream through the single injected factory (the initial stream and every relaunch), bridges the inner
 * stream's packets to the injected `packetSink` (and its raw packets to `rawPacketSink`), and forwards the inner stream's `error` to the stable `onError` callback the
 * monitor wires once.
 *
 * Both bridges are attached synchronously at build time, before any await, preserving the race-free "subscribe before open" property the composition root relies on. On
 * `relaunch` the subscriptions are disposed *before* the old stream is torn down, so a dying socket's late frames never reach the monitor or the firehose. For fault
 * detection it listens only to `error`, never `closed`: the `EventStream` routes every unsolicited termination of an open stream there - a stall, a socket error, and
 * an unsolicited close (the peer dropping a live socket, e.g. a controller reboot, which arrives as a `close` with no socket `error`). A self-initiated close (relaunch
 * / dispose) stays informational on `closed`, and a failure before the open reaches whoever awaits `opened` alone - the composition root's connect, or `relaunch`'s
 * caller, which marks the monitor lost with it - so the error rail alone is the failure signal of an open stream and `closed` needs no handling.
 */
class ManagedEventStream implements AsyncDisposable {

  readonly #factory: (lastUpdateId: string, signal?: AbortSignal) => EventStream;
  readonly #onError: (err: ProtectError) => void;
  readonly #packetSink: (event: TypedEvent) => void;
  readonly #rawPacketSink: (packet: RawPacket) => void;

  // Whether the owner has been disposed, which a relaunch reads once its teardown settles, so a disposal that landed during that teardown builds nothing after it.
  #disposed = false;
  // The current inner stream and the bridges into it. The subscriptions are disposed and rebuilt on every relaunch; the stream reference is replaced in lockstep.
  #stream: EventStream;
  #subscriptions: Disposable[] = [];

  constructor(options: {
    factory: (lastUpdateId: string, signal?: AbortSignal) => EventStream;
    initialLastUpdateId: string;
    onError: (err: ProtectError) => void;
    packetSink: (event: TypedEvent) => void;
    rawPacketSink: (packet: RawPacket) => void;
    signal?: AbortSignal;
  }) {

    this.#factory = options.factory;
    this.#onError = options.onError;
    this.#packetSink = options.packetSink;
    this.#rawPacketSink = options.rawPacketSink;
    this.#stream = this.#build(options.initialLastUpdateId, options.signal);
  }

  /** The current inner stream's open handshake. The composition root awaits it (via the monitor) to complete the atomic connect. */
  get opened(): Promise<void> {

    return this.#stream.opened;
  }

  /**
   * Tear the current stream down and bring up a fresh one seeded with the latest `lastUpdateId` (so the controller replays the gap), then await its open. The bridges
   * re-attach to the new stream inside `#build`, so the monitor's wiring is untouched. A disposal that lands during the teardown has ended the owner, so the
   * relaunch then resolves having built nothing, since a stream built after disposal would have no owner left to close it; the monitor reads its own lifetime
   * before it acts on the answer.
   *
   * @param lastUpdateId - The freshest update id from the recovery re-bootstrap.
   */
  async relaunch(lastUpdateId: string): Promise<void> {

    await this.#teardown();

    if(this.#disposed) {

      return;
    }

    this.#stream = this.#build(lastUpdateId);

    await this.#stream.opened;
  }

  /**
   * Dispose the owner: detach the bridges and tear the current stream down. Safe to call more than once, via the underlying stream's own repeat-safe close.
   */
  async [Symbol.asyncDispose](): Promise<void> {

    this.#disposed = true;

    await this.#teardown();
  }

  // Build one inner stream and attach the stable bridges - packets to the sink, raw packets to the raw sink, errors to onError - synchronously, before the socket can
  // deliver anything, tracking them as Disposables so teardown detaches them before the stream is disposed.
  #build(lastUpdateId: string, signal?: AbortSignal): EventStream {

    const stream = this.#factory(lastUpdateId, signal);

    this.#subscriptions = [ stream.on("packet", (event): void => this.#packetSink(event)),
      stream.on("rawPacket", (packet): void => this.#rawPacketSink(packet)), stream.on("error", (err): void => this.#onError(err)) ];

    return stream;
  }

  // Detach the bridges, then tear the current stream down. Disposing the subscriptions first guarantees that the close this triggers (and any late frame) cannot reach
  // the monitor or the firehose.
  async #teardown(): Promise<void> {

    for(const subscription of this.#subscriptions) {

      subscription[Symbol.dispose]();
    }

    this.#subscriptions = [];

    await this.#stream[Symbol.asyncDispose]();
  }
}

/**
 * The connection-state coordinator. Constructed by `ProtectClient.connect()`; consumers read it as `client.connection`.
 *
 * @category Client
 */
export class ConnectionMonitor {

  readonly #bus: EventBus<ConnectionEvents>;
  readonly #clock: Clock;
  // One AbortController for the monitor's lifetime. It ends the reboot-observation loop and any recovery-interval wait; disposal aborts it.
  readonly #controller = new AbortController();
  readonly #log: ProtectLogging;
  readonly #managed: ManagedEventStream;
  readonly #reBootstrap: (signal?: AbortSignal) => Promise<string>;
  readonly #store: StateStore;
  readonly #throttleSubscriptions: Disposable[];
  readonly #transport: ThrottleSource;
  readonly #verifyProbe: (signal?: AbortSignal) => Promise<void>;

  // The recovery sub-state and the bookkeeping the FSM needs. `state` is derived from #phase and the transport's live throttle verdict, never stored. #lastFault is the
  // most recent typed fault: it supplies the transition reason and the controllerLost payload, whether it is a refusal, a refused sign-in or a rate limit alike,
  // chooses the recovery schedule, and a `Retry-After` its answer carries can lengthen the next wait.
  // #announcedLoss is the class the episode's loss was last announced as, null until an episode reaches `lost`, so a loss is announced again only when its class
  // changes, controllerRecovered fires only after a genuine loss, and isLost is its public reading. #episodeTrack is the backoff track of the episode in progress,
  // chosen by its opening fault, and "unknown" outside one, since a connection with no outage in progress is not a known reboot: recovery opens its network schedule
  // on it and isRebooting reads it, so the track and the fact are one value decided once.
  // #reportedState caches the last emitted derived state purely to dedup stateChanged.
  // #recovering guards against re-entrant recovery. #recoveryWake holds the abort handle for the in-flight backoff wait, or is null when recovery is not currently
  // parked on a wait. #lastUpSince tracks the controller's last-seen boot time for reboot detection. #rebootAnticipatedAt is the clock's monotonic reading when
  // expectReboot() armed the self-expiring anticipation, null when none is armed; the fault that opens the next episode inside the window that follows it takes the
  // known-reboot backoff track, and one after it the unknown one.
  #announcedLoss: LossClass | null = null;
  #episodeTrack: RecoveryTrack = "unknown";
  #lastFault: ProtectError | null = null;
  #lastUpSince: number | null;
  #phase: RecoveryPhase = "healthy";
  #rebootAnticipatedAt: number | null = null;
  #recovering = false;
  #recoveryWake: AbortController | null = null;
  #reportedState: ConnectionState;

  constructor(options: ConnectionMonitorOptions) {

    this.#clock = options.clock ?? wallClock;
    this.#log = options.log ?? noopLog;
    this.#bus = new EventBus<ConnectionEvents>(this.#log);
    this.#reBootstrap = options.reBootstrap;
    this.#store = options.store;
    this.#transport = options.transport;
    this.#verifyProbe = options.verify;

    // Build the events-channel lifecycle owner. Its packet sink and stall callback are wired once here; the owner re-attaches them internally across relaunches, so the
    // monitor never does paired on/off bookkeeping. Construction begins connecting the initial stream synchronously, attaching its bridges before anything awaits open.
    this.#managed = new ManagedEventStream({

      factory: options.eventStreamFactory,
      initialLastUpdateId: options.initialLastUpdateId,
      onError: (err: ProtectError): void => this.#onStreamFault(err),
      packetSink: options.packetSink,
      rawPacketSink: options.rawPacketSink,
      ...((options.signal !== undefined) && { signal: options.signal })
    });

    // Seed reboot detection from the bootstrap connect() already dispatched, and seed the dedup baseline from the derived state at construction (healthy in the common
    // case; throttled if the injected transport is already breaker-open).
    this.#lastUpSince = selectControllerUpSince(this.#store.snapshot());
    this.#reportedState = this.#derive();

    // Fold the transport's throttle rails into the FSM: forward them on our own surface and recompute the derived state. The transport already logs the breaker
    // transitions, so we do not re-log them here.
    this.#throttleSubscriptions = [
      this.#transport.on("throttleEntered", (): void => this.#onThrottle(true)),
      this.#transport.on("throttleExited", (): void => this.#onThrottle(false))
    ];

    // Watch the controller's boot time for reboots. The loop runs detached for the monitor's lifetime; the controller's abort ends it.
    void this.#watchReboots();
  }

  /** The current connection state. Derived live from the recovery phase and the transport's throttle verdict, so it can never drift from a separately-stored enum. */
  get state(): ConnectionState {

    return this.#derive();
  }

  /** Whether the connection is in steady operation. */
  get isHealthy(): boolean {

    return this.#derive() === "healthy";
  }

  /**
   * Whether the current recovery episode has concluded the connection lost. It turns true at the episode's first loss, the edge into `lost` that fires
   * `controllerLost`, holds through every failed attempt and every `reconnecting` that follows, and turns false at the edge recovery completes on, into `healthy` or
   * into `throttled` when the transport's breaker is open, which is the edge `controllerRecovered` follows. A fault that recovers before any attempt fails never
   * turns it on.
   *
   * It changes only on a `stateChanged` transition: it is set before the edge into `lost` emits and cleared before the edge recovery completes on emits, so a
   * listener reads at each edge the value that edge stands for. It can read true together with {@link ConnectionMonitor.isRebooting}, since an anticipated reboot
   * can be lost too. Disposal emits no edge, so a disposed monitor keeps the value it last held.
   */
  get isLost(): boolean {

    return this.#announcedLoss !== null;
  }

  /**
   * Whether the current recovery episode is an anticipated controller reboot. It turns true at the edge into `degraded` when the fault that opens the episode lands
   * inside the window {@link ProtectClient.reboot} arms once the controller accepts the reboot, holds through every phase recovery walks, a refusal or a long outage
   * among them, and turns false at the edge recovery completes on, into `healthy` or into `throttled` when the transport's breaker is open. A reboot armed while an
   * episode is underway leaves that episode as it opened and colors the next one if that episode opens inside the window.
   *
   * It changes only on a `stateChanged` transition: it is set before the edge into `degraded` emits and cleared before the edge recovery completes on emits, so a
   * listener reads at each edge the value that edge stands for. It can read true together with {@link ConnectionMonitor.isLost}, since a controller that is slow to
   * return from its reboot is lost as well. Disposal emits no edge, so a disposed monitor keeps the value it last held.
   *
   * This describes the connection to the controller, unlike the `isRebooting` field of a device record, which is the controller's report on that device. Recovery
   * never gives up, so a controller that never returns keeps this true for as long as the monitor lives: a consumer that quiets its own presentation on it brings its
   * own time limit.
   */
  get isRebooting(): boolean {

    return this.#episodeTrack === "known";
  }

  /** Whether the transport's throttle breaker is open. Delegates verbatim to the transport - the single source of truth for reachability backoff. */
  get isThrottled(): boolean {

    return this.#transport.isThrottled;
  }

  /** The initial events-channel open handshake. The composition root awaits this to complete the atomic connect; a failure tears the client down. */
  get opened(): Promise<void> {

    return this.#managed.opened;
  }

  /**
   * Subscribe to a connection event. Returns a `Disposable`; prefer `using sub = connection.on(...)` so the listener detaches at scope exit.
   *
   * @param event   - The event to listen for.
   * @param handler - Invoked on each emission.
   *
   * @returns A `Disposable` that removes the listener when disposed.
   */
  on<K extends keyof ConnectionEvents>(event: K, handler: (...args: ConnectionEvents[K]) => void): Disposable {

    return this.#bus.on(event, handler);
  }

  /**
   * Wait for the next emission of a connection event. A wait still pending when the monitor is disposed rejects with a {@link ProtectAbortedError}, so a wait that is
   * never awaited needs a rejection handler; an abort of the signal rejects it with an `AbortError` whose `cause` is the signal's reason.
   *
   * @param event - The event to await.
   * @param opts  - Optional abort signal that cancels the wait.
   *
   * @returns A promise resolving to the event's argument tuple.
   */
  async once<K extends keyof ConnectionEvents>(event: K, opts: { signal?: AbortSignal } = {}): Promise<ConnectionEvents[K]> {

    return this.#bus.once(event, opts);
  }

  /**
   * Stream every subsequent emission of a connection event until the signal aborts or the monitor is disposed. The disposal ends the iteration cleanly once every
   * emission made before it has been delivered; an abort rejects it with an `AbortError` whose `cause` is the signal's reason.
   *
   * @param event - The event to stream.
   * @param opts  - Stream options, including the abort signal.
   *
   * @returns An async iterable of the event's argument tuples.
   */
  stream<K extends keyof ConnectionEvents>(event: K, opts: StreamOptions = {}): AsyncIterable<ConnectionEvents[K]> {

    return this.#bus.stream(event, opts);
  }

  /**
   * Observe the connection-state machine: every {@link ConnectionTransition} until the signal aborts or the monitor is disposed. Sugar over `stream("stateChanged")`
   * that unwraps the single-element argument tuple and ends quietly on the caller's own abort.
   *
   * @param opts - Optional abort signal that terminates the iteration.
   *
   * @returns An async iterable of state transitions.
   */
  async *observe(opts: { signal?: AbortSignal } = {}): AsyncGenerator<ConnectionTransition> {

    try {

      for await(const [transition] of this.#bus.stream("stateChanged", opts)) {

        yield transition;
      }
    } catch(error) {

      if(opts.signal?.aborted === true) {

        return;
      }

      throw error;
    }
  }

  /**
   * Explicitly probe the controller's liveness (a GET against the bootstrap endpoint). Resolves when the controller answers, throws the classified error otherwise. The
   * same probe the recovery loop uses; exposed so a consumer can check reachability on demand.
   *
   * @param opts - Optional abort signal.
   *
   * @throws The classified `FatalError` on a non-2xx, or a transport-level `ProtectError` when the controller is unreachable.
   */
  async verify(opts: { signal?: AbortSignal } = {}): Promise<void> {

    await this.#verifyProbe(opts.signal);
  }

  /**
   * Arm the monitor to treat the fault that opens the next recovery episode as a *known* controller reboot, so recovery enters the long, return-time-anticipating
   * backoff track rather than the prompt one and {@link ConnectionMonitor.isRebooting} reads true until recovery. Called by {@link ProtectClient.reboot} after the
   * controller accepts the reboot - the one moment a fault's cause is certain. Package-internal: it is not a consumer recovery trigger, only a hint that colors the
   * recovery episode the imminent fault will trigger on its own.
   *
   * The anticipation is bounded: it self-expires {@link PROTECT_REBOOT_ANTICIPATION_WINDOW_MS} after this call, and is consumed by the fault that opens the next episode,
   * while a fault inside an episode already underway neither consumes it nor changes that episode's track. So a reboot whose fault never arrives cannot mis-route a
   * much-later unrelated fault into the known track, and a fault after the window correctly takes the unknown track.
   */
  expectReboot(): void {

    this.#rebootAnticipatedAt = this.#clock.monotonic();
  }

  /**
   * Dispose the monitor: end the reboot-observation loop and any recovery wait, detach the throttle subscriptions, tear the events stream down, and end every stream
   * and pending wait on the monitor's events. A no-op on repeat.
   */
  async [Symbol.asyncDispose](): Promise<void> {

    this.#controller.abort();

    for(const subscription of this.#throttleSubscriptions) {

      subscription[Symbol.dispose]();
    }

    await this.#managed[Symbol.asyncDispose]();

    // The bus closes last, after the events stream's teardown has settled, so the close follows every emission the monitor makes.
    this.#bus.close(new ProtectAbortedError("The UniFi Protect connection monitor was disposed."));
  }

  // The single derivation of the observable state. `throttled` is surfaced only when the breaker is the sole fault - the recovery phase is `healthy` - so it reads
  // straight from the transport without being mirrored into a field. Once recovery is underway (any non-healthy phase) the recovery phase takes precedence, because then
  // the monitor (not the breaker) owns reachability re-probing, and `lost` / `reconnecting` is the more actionable truth than a tripped breaker during a reboot. The
  // precedence mirrors the ownership boundary exactly: throttle in the breaker's regime, the recovery phase in the monitor's.
  #derive(): ConnectionState {

    return (this.#transport.isThrottled && (this.#phase === "healthy")) ? "throttled" : this.#phase;
  }

  // Recompute the derived state and emit a transition when it changed. The one place stateChanged fires, so the event and the diagnostic always agree.
  #recompute(): void {

    const next = this.#derive();

    if(next === this.#reportedState) {

      return;
    }

    const from = this.#reportedState;

    this.#reportedState = next;

    const transition: ConnectionTransition = { from, to: next, ...((this.#lastFault !== null) && { reason: formatErrorChain(this.#lastFault) }) };

    this.#bus.emit("stateChanged", transition);

    if(channels.connectionTransition.hasSubscribers) {

      channels.connectionTransition.publish(transition);
    }
  }

  // Move to a recovery phase and recompute. Used for the non-terminal phases; entering `lost` goes through #enterLost instead, which owns the lost line and the
  // controllerLost announcement.
  #enterPhase(phase: RecoveryPhase): void {

    this.#phase = phase;
    this.#recompute();
  }

  /* Conclude the connection is lost, recording the fault and the class it is announced as, which also marks the episode so a later return to healthy fires
   * controllerRecovered. One rule announces the loss, in the lost line and on controllerLost alike: the episode's first loss, and each turn of its class among a
   * refused sign-in, a rate limit, a fault a person must fix and a fault that heals itself, never a failed attempt that leaves its class unchanged - including one
   * that answered the probe and passed through reconnecting before it failed. The one derivation of the class chooses the line's level and frames its sentence,
   * which names the cause within that class, while the recovery schedule keeps its own refusal-or-not reading of the same fault, so a refused sign-in turning into
   * a rate limit is announced again on the rung it stood on. The line carries no context, and the fault's whole chain logs beside it at debug.
   */
  #enterLost(reason: ProtectError): void {

    const announced = lossClassOf(reason);
    const announce = announced !== this.#announcedLoss;

    this.#lastFault = reason;
    this.#phase = "lost";
    this.#announcedLoss = announced;
    this.#recompute();

    if(announce) {

      this.#log[LOSS_LEVELS[announced]](lostSentence(reason, announced));
      this.#log.debug("Lost the connection to the UniFi Protect controller.", { reason: formatErrorChain(reason) });
      this.#bus.emit("controllerLost", reason);
    }
  }

  // A throttle rail fired. Forward it and recompute the derived state (which now reflects, or stops reflecting, "throttled").
  #onThrottle(entered: boolean): void {

    this.#bus.emit(entered ? "throttleEntered" : "throttleExited");
    this.#recompute();
  }

  // The events channel reported an unsolicited fault (a watchdog stall or a socket error). Record it, and if the connection was healthy, open an episode: choose its
  // backoff track, consuming the one-shot reboot anticipation, before marking the connection degraded, so isRebooting already reads the episode's track at that
  // edge. Then kick the guarded recovery sequence. A deliberate relaunch/close fires no error, so this runs only for genuine faults.
  #onStreamFault(err: ProtectError): void {

    this.#lastFault = err;
    this.#log.debug("The UniFi Protect realtime events channel faulted; beginning recovery.", { reason: formatErrorChain(err) });

    if(this.#phase === "healthy") {

      this.#episodeTrack = this.#consumeRecoveryTrack();
      this.#enterPhase("degraded");
    }

    void this.#recover();
  }

  // The guarded recovery sequence: a network schedule, opened on the track fault certainty chooses, and a slower refusal schedule, picked per attempt by the cause of the
  // most recent fault and each walked out to a steady floor that recovery then polls at until the controller returns or the monitor is disposed. The #recoveryDelays
  // generator yields the delay before each probe (the chosen schedule's staged prefix, then its floor forever, any of them lengthened to the wait a hinted probe or
  // bootstrap answer asks for, up to the refusal schedule's steady interval), so the single loop is "wait the next delay, then attempt." The wait ends when its delay
  // elapses and we probe on schedule, when a reachability wake aborts it (a detected reboot proves the controller is back, so we probe now rather than sleeping out
  // the rest of the backoff), or when disposal aborts it and we end. Recovery therefore polls a slow-to-return or refusing controller for as long as the monitor
  // lives - it never gives up after a handful of failures. The #recovering guard makes re-entrant faults no-ops, and the track the loop opens on is the one the
  // episode's opening fault chose in #onStreamFault, so it is chosen (and the one-shot reboot anticipation consumed) once per episode.
  async #recover(): Promise<void> {

    if(this.#recovering) {

      return;
    }

    this.#recovering = true;

    try {

      // #onStreamFault is the one caller, and the phase leaves healthy only through its degraded edge, which sets the episode's track first, so the loop opens on
      // the track this episode's opening fault chose.
      for(const delay of this.#recoveryDelays(this.#episodeTrack)) {

        // Park on the next scheduled delay, but make the wait interruptible by a reachability wake distinct from disposal. We compose the monitor's lifetime
        // signal with a per-iteration wake controller: disposal aborts the former, #wakeRecovery() the latter. AbortSignal.any handles a pre-aborted lifetime signal
        // cleanly, and Node holds the composite's dependents weakly, so the per-poll composites are GC-reclaimed - bounded and negligible at the steady cadence.
        // Sequential by design: each probe must wait and complete before the next is scheduled.
        const wake = new AbortController();

        this.#recoveryWake = wake;

        try {

          // eslint-disable-next-line no-await-in-loop
          await this.#clock.delay(delay, { signal: AbortSignal.any([ this.#controller.signal, wake.signal ]) });
        } catch {

          // The wait aborted. A monitor-lifetime abort means disposal, so we end recovery. Otherwise a reachability wake (a detected reboot) fired, so we fall
          // through and probe now instead of sleeping out the rest of the backoff.
          if(this.#controller.signal.aborted) {

            return;
          }
        } finally {

          this.#recoveryWake = null;
        }

        // eslint-disable-next-line no-await-in-loop
        if(await this.#attemptRecovery()) {

          return;
        }
      }
    } catch {

      // A real backstop, not dead code. #attemptRecovery's own catch calls #enterLost, which logs the lost line through the injected logger and emits through the
      // EventBus, whose wrapper contains a listener's throw by logging it through that same logger. The injected logger is therefore what this still guards: one that
      // throws would propagate back here, and swallowing it keeps the detached `void this.#recover()` from surfacing as an unhandled rejection. The wait's own abort
      // (wake or disposal) is handled inside the loop, so this does not fire on disposal.
    } finally {

      this.#recovering = false;
    }
  }

  // Wake an in-flight recovery wait so its next probe fires immediately. This is a no-op when recovery is not parked on a wait (between probes, or not recovering).
  #wakeRecovery(): void {

    this.#recoveryWake?.abort();
  }

  /* The delays, in milliseconds, before each successive recovery probe, chosen per attempt from the most recent recorded fault: a refusal, a refused sign-in or a
   * rate limit alike, walks the published refusal schedule, and anything else walks the network schedule, the episode's track and then the shared steady floor. A
   * known reboot opens on the long, return-time-anticipating curve; an unknown fault on the prompt one (its leading zero reproduces "probe at once on the fault").
   * The choice is made when the loop asks for its next wait, which is after the attempt before it recorded its own fault, so each wait answers the attempt just
   * made, and the first wait, read before any attempt, is the network schedule's.
   *
   * A failed attempt whose answer carries a `Retry-After`, read off the probe's error, the cause of the bootstrap error, or the unwrapped failure of a relogin a 401
   * on the re-bootstrap triggers, waits the longer of its scheduled delay and the hint, the hint capped at the refusal schedule's steady interval, so recovery waits
   * as long as a hinted probe or bootstrap answer asks up to its slowest rung and never parks longer. The hint is read on the same pull as the schedule and from the
   * same fault, so it lengthens the wait after the attempt it answered and no other, and it moves no rung: a controller that stops hinting finds the schedule where
   * it would stand had it never hinted.
   *
   * A change of cause starts the other schedule at its first rung, because each ladder's delays are measured from when its cause began: a refusal that follows a
   * stretch of unreachability backs off from its own first refusal. A refusal that clears into a network fault restarts the unknown track rather than the episode's,
   * because a refusal is the controller answering - any reboot the known track anticipated is over - so the controller is probed at once. A refused sign-in that
   * turns into a rate limit, or back, changes no schedule, so it keeps its rung. The infinite steady tail is what makes recovery poll indefinitely - the loop ends
   * only on success or disposal, never by exhausting the schedule.
   */
  *#recoveryDelays(track: RecoveryTrack): Generator<number> {

    let network = NETWORK_RECOVERY_SCHEDULES_MS[track];
    let schedule: RecoverySchedule | null = null;
    let rung = 0;

    for(;;) {

      const refused = isControllerRefusal(this.#lastFault);

      if(!refused && (schedule === PROTECT_RECOVERY_REFUSAL_SCHEDULE_MS)) {

        network = NETWORK_RECOVERY_SCHEDULES_MS.unknown;
      }

      const chosen: RecoverySchedule = refused ? PROTECT_RECOVERY_REFUSAL_SCHEDULE_MS : network;

      if(chosen !== schedule) {

        schedule = chosen;
        rung = 0;
      }

      const scheduled = chosen.backoff[rung] ?? chosen.steady;
      const hint = recoveryHint(this.#lastFault, { now: this.#clock.now() }) ?? 0;

      if(hint > scheduled) {

        this.#log.debug("The UniFi Protect controller asked for more time, so recovery waits longer than its schedule before the next attempt.", { hintMs: hint });
      }

      yield Math.max(scheduled, hint);
      rung++;
    }
  }

  // Choose the backoff track for an episode at its opening fault and consume the one-shot reboot anticipation. A fault inside the anticipation window armed by
  // expectReboot() is a known reboot (the long track); anything else is unknown (the prompt track). We clear the anticipation unconditionally so it is strictly
  // one-shot - an expired or absent window simply yields the unknown track. (A reboot issued while an unknown episode is already recovering does not upgrade the
  // in-flight track or turn isRebooting on; the steady floor still recovers it within an interval of the controller's return, and the window self-expires - an
  // acceptable, rare degradation, not a correctness gap.)
  #consumeRecoveryTrack(): RecoveryTrack {

    const anticipated = (this.#rebootAnticipatedAt !== null) &&
      (millisecondsSince(this.#rebootAnticipatedAt, { clock: this.#clock }) < PROTECT_REBOOT_ANTICIPATION_WINDOW_MS);

    this.#rebootAnticipatedAt = null;

    return anticipated ? "known" : "unknown";
  }

  // One recovery attempt: the verify -> re-bootstrap -> relaunch sequence. The verify probe and the re-bootstrap fetch both carry `probe: true` (wired at the
  // composition root), so they dispatch through an open breaker at this loop's cadence rather than waiting out the breaker's cooldown - the unification that makes the
  // monitor the single owner of re-probe cadence during recovery. A successful probe closes the breaker as a side effect of its own booking; the monitor never touches
  // breaker internals. Success returns true (the caller stops); a failure at any step drops to `lost` and returns false so the caller retries. Announcing `lost` is
  // a no-op on repeat while the fault keeps its class (controllerLost fires on the episode's first loss and on each change of class), so repeated failures while a
  // sluggish controller returns do not spam. Disposal can land while any step is pending, so once each step settles the monitor's own signal is read before
  // anything else runs: a disposed monitor returns true (the caller stops) with no further edge, line or event, whether the step resolved or rejected.
  async #attemptRecovery(): Promise<boolean> {

    // Read through a call rather than as a property, because the compiler would otherwise carry the first reading across the awaits below as a constant.
    const disposed = (): boolean => this.#controller.signal.aborted;

    try {

      await this.#verifyProbe(this.#controller.signal);

      if(disposed()) {

        return true;
      }

      this.#enterPhase("reconnecting");
      this.#publishReconnecting();

      const lastUpdateId = await this.#reBootstrap(this.#controller.signal);

      if(disposed()) {

        return true;
      }

      await this.#managed.relaunch(lastUpdateId);

      if(disposed()) {

        return true;
      }

      this.#onRecovered();

      return true;
    } catch(error) {

      if(disposed()) {

        return true;
      }

      this.#enterLost((error instanceof ProtectError) ? error :
        new ProtectNetworkError("Recovery of the UniFi Protect connection failed.", { cause: error }));

      return false;
    }
  }

  // Recovery completed. Clear the fault and end the episode, its loss cleared and its track reset before the edge recovery completes on, so isLost and isRebooting read
  // false on it, return to healthy, which reads as throttled while the breaker is open, and announce recovery only if the episode had reached `lost` (a transient stall
  // that re-bootstrapped without the controller ever going unreachable does not warrant a controllerRecovered). The non-lost path still logs a quieter stream-level
  // confirmation in the `else` so a transient relaunch whose warning announced the reconnect still has a visible resolution.
  #onRecovered(): void {

    const recovered = this.#announcedLoss !== null;

    this.#announcedLoss = null;
    this.#episodeTrack = "unknown";
    this.#lastFault = null;
    this.#enterPhase("healthy");

    if(recovered) {

      this.#log.info("Recovered the connection to the UniFi Protect controller.");
      this.#bus.emit("controllerRecovered");
    } else {

      // A transient relaunch that recovered before the controller was ever declared unreachable warned that the events stream timed out or was interrupted when the
      // relaunch began, so confirm it returned. This is the stream-level past-tense complement of #publishReconnecting's warning; the louder controller-level
      // "Recovered the connection" above already covers the genuine-loss case, so the branches are mutually exclusive and each recovery logs exactly one success line.
      this.#log.info("Reconnected the UniFi Protect realtime events stream.");
    }
  }

  /* Announce the relaunch in the log and on the diagnostics channel. The channel publishes here rather than from the events stream, which does not reconnect, per
   * its contract. A relaunch while the controller still answers and no loss has been announced is one warning, naming a timeout for a stream that timed out or went
   * silent and an interruption for any other fault, so a stream drop logs one line. Inside an episode that has announced a loss the line logs at debug, because the
   * lost and recovered lines already tell that story.
   */
  #publishReconnecting(): void {

    if(this.#announcedLoss !== null) {

      this.#log.debug("Reconnecting the UniFi Protect realtime events stream.");
    } else if((this.#lastFault instanceof ProtectTimeoutError) || (this.#lastFault instanceof ProtectStallError)) {

      this.#log.warn("The UniFi Protect realtime events stream timed out. Reconnecting.");
    } else {

      this.#log.warn("The UniFi Protect realtime events stream was interrupted. Reconnecting.");
    }

    if(channels.eventsReconnecting.hasSubscribers) {

      const reason = (this.#lastFault !== null) ? formatErrorChain(this.#lastFault) : "the events channel faulted";

      channels.eventsReconnecting.publish({ reason } satisfies EventsReconnectingPayload);
    }
  }

  // Watch the controller's self-reported boot time. `upSince` is a noisy measurement of the boot instant (live validation observed millisecond-level jitter across
  // bootstraps, plausibly because it is recomputed as now - uptime), so a naive change test fires on every refresh. A genuine reboot instead moves the boot time by at
  // least the prior uptime - minutes to hours - so we treat a change below PROTECT_REBOOT_DETECTION_THRESHOLD as noise and only announce a reboot beyond it. We still
  // track the latest value each yield, so accumulated jitter never crosses the floor. This catches a reboot whether the fresh bootstrap arrived via the periodic refresh
  // or a recovery re-bootstrap.
  async #watchReboots(): Promise<void> {

    try {

      for await(const upSince of this.#store.observe(selectControllerUpSince, { signal: this.#controller.signal })) {

        // The observer drains a value it queued before the abort, so a disposal that lands between a boot-time change and its delivery still reaches this loop with
        // a value. The lifetime signal is read first, so a disposed monitor ends detection with no further line, event or diagnostic.
        if(this.#controller.signal.aborted) {

          return;
        }

        const previousUpSince = this.#lastUpSince;

        this.#lastUpSince = upSince;

        if((previousUpSince !== null) && (upSince !== null) && (Math.abs(upSince - previousUpSince) >= PROTECT_REBOOT_DETECTION_THRESHOLD)) {

          this.#log.info("The UniFi Protect controller restarted.");

          // A detected reboot is proof the controller is reachable again - this detection follows a successful bootstrap fetch - so we wake any parked recovery wait
          // to relaunch the events stream now rather than sleeping out the backoff. We wake before the emit: the bus contains a throwing controllerRebooted listener by
          // logging it, so what the order still guards against is the injected logger throwing from inside that emit, which must not skip the wake.
          this.#wakeRecovery();
          this.#bus.emit("controllerRebooted", { newUpSince: upSince, previousUpSince });

          if(channels.connectionRebootDetected.hasSubscribers) {

            channels.connectionRebootDetected.publish({ newUpSince: upSince, previousUpSince } satisfies ConnectionRebootDetectedPayload);
          }
        }
      }
    } catch {

      // The observe iterator ends on abort when the monitor is disposed, and that is the loop's end. A listener's throw never reaches here, since the bus contains it,
      // so the one other thing this still guards is the injected logger throwing from the loop's own lines, which also ends the loop rather than surfacing as an
      // unhandled rejection from the detached `void this.#watchReboots()`.
    }
  }
}
