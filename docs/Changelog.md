# Changelog

All notable changes to this project will be documented in this file.

## 5.7.3 (2026-12-09)
  * Fix: third-party cameras on UBV livestreams. `upstream: "ubv"`, `audio: "opus"` and `output: "frames"` streams from a third-party camera now run at the right speed instead of stalling, with each frame's `rate` the real one.
  * Fix: Opus from third-party cameras. Opus livestreams from third-party cameras now play through in sync with the video, instead of ending on the uneven audio timing Protect sends.
  * Housekeeping.

## 5.7.2 (2026-11-30)
  * New feature: wall-clock time in UBV livestreams. Segments from `audio: "opus"` and `upstream: "ubv"` streams now carry the camera's own time in a `prft` box, so you know when each one was captured, across reconnects too.
  * Improvement: quieter connection logs. A lost connection or a dropped realtime events stream now logs one short line saying why and what happens next, and throttling now logs only at debug - listen for `throttleEntered` and `throttleExited` to tell your own users.
  * Housekeeping.

## 5.7.1 (2026-11-28)
  * Improvement: clearer sign-in errors. A refused sign-in now tells you why - a wrong password, a locked account, multi-factor authentication, or a console with no internet, for example - and the error's `signInReason` gives you UniFi OS's own code and message.
  * Improvement: accounts without access to the console now raise `ProtectAuthorizationError` when they sign in, so you can tell them apart from a wrong password.
  * Improvement: stricter `chime.playSpeaker()` options. Pass `volume` and `repeatTimes` together, with or without `ringtoneId`, or none of the three - TypeScript now catches any other combination, which the controller would refuse anyway, and so does `ufp chime play-speaker`.
  * Housekeeping.

## 5.7.0 (2026-11-27)
  * New feature: Opus talkback. `camera.talkback({ audio: "opus" })` sends your Opus audio straight to the camera - send it a packet at a time, in real time - and the session's `samplingRate` tells you the rate the camera plays at, for AAC too.
  * New feature: `ufp camera talkback` gains `--audio opus`, for Ogg Opus files and pipes.
  * Fix: `ufp camera talkback` now sends audio in real time, so playing a file with `--file` now works.
  * Fix: JSON parse errors now say where the text went wrong without echoing any of it.
  * Housekeeping.

## 5.6.0 (2026-11-26)
  * New feature: livestream routes. `camera.livestream({ route })` chooses how a stream reaches the controller: `"proxied"`, the default, goes through UniFi OS as before; `"direct"` goes straight to the controller's media server, at a fraction of the controller's CPU cost, without certificate verification; and `"preferDirect"` tries direct first and falls back to proxied with a warning. Each stream's diagnostics `key` now ends in its route, upstream, and audio codec, `:proxied:fmp4:aac` by default.
  * New feature: Opus livestream audio. `camera.livestream({ audio: "opus" })` gives you Opus in the same fMP4 segments, on every route, read from the camera's UBV stream, and `upstream: "ubv"` reads that stream for AAC too.
  * New feature: livestream frames. `camera.livestream({ output: "frames" })` gives you each video and audio frame as the camera sent it, with its codec and timestamp, instead of fMP4 segments.
  * New feature: `ProtectLivestreamRouteError` ends a `"direct"` or Opus stream when the controller offers no direct address, and `ProtectLivestreamAudioError` ends an Opus stream when the controller sends a different audio codec.
  * New feature: `ufp watch livestream` gains `--route`, `--audio`, `--upstream`, and `--output`, and `ufp doctor` now checks both routes and Opus.
  * Fix: unreadable stream addresses from the controller now raise `ProtectProtocolError`.
  * Housekeeping.

## 5.5.0 (2026-11-22)
  * New feature: recording replay. `ProtectClient.parsePacket()` reads back a packet you recorded from `rawPackets()`, and `ProtectClient.createClassifier()` turns a recorded connection's packets into the same events `events()` gave you live. `ufp decode --replay` does this from the command line, from a file or straight from `ufp watch raw --json`.
  * Fix: audio smart detections now reach `events()` with the sound that was detected, so a smoke alarm or speech detection arrives as a `smartDetect` naming its camera and the sound in `objectTypes`, not just the empty detection that opened it.
  * Fix: loitering detections now reach `events()` as `smartDetect` events from the moment they begin, as zone and line crossing detections do.
  * Housekeeping.

## 5.4.3 (2026-11-20)
  * New feature: `unifi-protect/testing` lets your own tests run a real talkback session with only the controller connection faked. `TestTalkbackFactory` answers `camera.talkback()` for you, and `TestTalkbackSocket` lets you open, fail or close the connection and read every chunk sent.
  * Fix: event streams now end when you dispose of the client, so a `for await` over `events()`, `rawPackets()`, or `stream()` finishes on its own instead of waiting forever. Any `once()` still pending at that point rejects with `ProtectAbortedError`.
  * Housekeeping.

## 5.4.2 (2026-11-08)
  * Fix: livestreams and talkback now connect through UniFi OS at the controller address you configured, port included, so they pass `verifyTls` with the certificate you've installed and work wherever that address does.
  * Housekeeping.

## 5.4.1 (2026-11-05)
  * Housekeeping.

## 5.4.0 (2026-11-03)
  * Breaking change: init `Segment` records now require a `description`, and `ProtectCodecChangeError` and the `channels.livestreamCodecChanged` payload now carry `LivestreamInit` records in `from` and `to` rather than codec-label strings. If you only read segments, you're unaffected...if you construct an init segment yourself or read those two fields as strings, you'll need to update your code.
  * Breaking change: `livestreamAudioSampleRate` is removed. Audio format - sample rate and channel count - now comes from the stream's own init description rather than a guess from the camera's type.
  * Breaking change: `deviceSelectors` is no longer exported. Each client now carries its own selector catalog as `client.state.selectors`, typed `DeviceSelectors`, so one controller's `adoptedIds` set no longer changes reference because of another's updates. Replace `deviceSelectors.<category>` with `client.state.selectors.<category>`. Consumers using the `client.cameras` / `client.camera(id)` projections are unaffected.
  * Breaking change: `Clock` gains `monotonic` and `schedule`, `wait` is renamed `delay`, and `setInterval` is removed. If you pass a custom clock to `ProtectClient.connect()` or `createStateStore()`, or call `wallClock.wait()` or `wallClock.setInterval()` directly, you'll need to update your code.
  * New feature: track descriptions for livestream init segments. You now get the video codec, dimensions, profile, and level, and the audio codec, sample rate, and channel count. A reconnect that keeps the same codec label but changes any of these ends the stream with `ProtectCodecChangeError` instead of handing you frames your pipeline can't decode, and `ProtectClient.describeInitSegment()` describes init bytes of your own.
  * New feature: `client.connection.isLost` and `client.connection.isRebooting`, so you can check whether the controller is lost or restarting after `reboot()` without listening for events.
  * New feature: library helpers for your own code. Use `isControllerRefusal`, `isSignInRefusal`, and `PROTECT_RECOVERY_REFUSAL_SCHEDULE_MS` for your connection retries, `formatErrorChain` and `maskAddressCredentials` for your error messages and logs, `isMacAddress` and `normalizeMacAddress` for hardware addresses, and `isPlainObject` for parsed JSON.
  * Improvement: type updates for Protect 7.2.105 - new camera, NVR, sensor, and user fields, new event types, and new model keys - plus sirens, through `ProtectSirenConfig` and a `sirens` bootstrap collection. Members the controller reports as null are now nullable, and a device's `marketName` and `type` and a sensor's `bridge` are optional, so TypeScript may ask you to handle those cases.
  * Improvement: unchanged nested objects now keep their references across a bootstrap, so an observer of an untouched part of a device fires only when that part changes.
  * Improvement: `connect()` now checks the controller address up front and reports a clear `ProtectConfigurationError` for a missing host or an address it can't use, without echoing any credentials written into it. Bare IPv6 addresses now connect, and a trailing slash is accepted.
  * Improvement: single-attempt sign-in, so a mistyped password counts once against the controller's lockout. Controllers that are starting up, limiting requests, or just rebooted are no longer reported as a wrong password.
  * Improvement: gentler connection recovery. When the controller refuses a sign-in or limits requests, recovery backs off on a slower schedule (30 seconds out to 5 minutes) and honors a `Retry-After` up to that ceiling. The connection also reports `lost` in those cases, and `controllerLost` fires again if the cause of the loss changes during an outage.
  * Improvement: timeouts on every connection attempt.
  * Improvement: immediate cancellation of connection attempts, livestream negotiations, and talkback sends, and cancelled requests now surface as a typed aborted error that doesn't count against the request throttle. Aborting the signal passed to `connect()` after it succeeds no longer closes the live event stream.
  * Improvement: clearer connection logging. Problems log at a level that matches how serious they are, error messages include their underlying causes, and shutting the client down no longer logs as an error.
  * Improvement: `ProtectCertificateError` for a certificate that fails `verifyTls`, naming the controller and the reason. The library keeps retrying, so a newly installed certificate is picked up without a restart.
  * Improvement: `ufp capture` bundles now include a few scrubbed examples of any modeled device reporting members this library doesn't declare, so a new device inside a known collection needs no separate bootstrap dump.
  * Improvement: stricter `ufp` input handling. A bad flag value, an unexpected argument, or a device name matching nothing or several devices now exits as a usage error (exit code 2).
  * Improvement: `ufp watch livestream` and `ufp doctor` now print each stream's tracks, and `ufp doctor` shows whether the connection is lost or rebooting.
  * Fix: `connect()` now rejects with `ProtectBootstrapError` at a new `apply` stage on a bootstrap the library can't apply, and shuts down what it started. During recovery, the same error reaches `controllerLost` and recovery keeps trying.
  * Fix: requests that outlast their retries on a status such as a 503 now fail as a `FatalError` - `ProtectRequestError` carrying that status - rather than a recoverable `ProtectNetworkError` saying the controller could not be reached.
  * Fix: steadier long-running processes. An event listener that throws no longer stops reboot detection or recovery, a system clock change no longer disrupts timeouts, watchdogs, or recovery timing, and listeners no longer accumulate as connections open and close.
  * Fix: devices now stay adopted when the controller spells the two addresses in a self-contradictory adoption record differently.
  * Fix: passwords that begin or end with a space now work at the `ufp` credentials prompt.
  * Housekeeping.

## 5.3.1 (2026-08-21)
  * Improvement: a `--scrub` option for the `ufp info` JSON views - `--json`, `--raw`, and `--bootstrap`.
  * Improvement: when the controller reports a device collection this library does not model at all, the `ufp capture` bundle now carries a few scrubbed example records of it - enough to show what the collection's records look like - together with a count of how many were set aside.
  * Improvement: the sensor types now include the NOx air-quality metric and its threshold settings.
  * Fix: the scrub now reaches geographic coordinates, the site's timezone and country code, stream share links and aliases, hardware serial numbers, and additional name and address spellings the wire uses, so a shared bundle or dump carries no site location or stream access.
  * Housekeeping.

## 5.3.0 (2026-08-18)
  * New feature: `ufp capture`, a one-command support workflow for new and unrecognized hardware - it watches the controller against the schema this version was built with and writes a single scrubbed, self-contained bundle describing anything the controller reports that this library does not model, together with the traffic that evidences it. Every identifying value is replaced by a stable pseudonym before anything is written, so the bundle can be sent on as-is.
  * New feature: a build-generated schema manifest ships in the package - the field-path trees, model-key vocabulary, and event-type vocabulary this version knows, generated from the type definitions at build time. It is what `ufp capture` diffs the controller against, so updating the types to support a new device silences that device's novelty automatically.
  * New feature: `verifyTls`, an opt-in connect option for strict TLS certificate validation, applied to the request pool and every WebSocket the library opens. It defaults to `false`, preserving today's behavior for the self-signed certificates controllers ship, and the `ufp` CLI reads it from `ufp.json` as `verifyTls`.
  * Improvement: typed subscriptions for the diagnostics channels - `subscribeToChannel()` returns a `Disposable` and types the handler's payload from the channel it observes, with `ProtectDiagnosticsChannel`, `AnyProtectDiagnosticsChannel`, and `ThrottleSource` joining the exported surface.
  * Improvement: the `ufp` CLI now prompts for the controller address and credentials on a first run at a terminal when no `ufp.json` exists, and offers to save them - scripted and headless use is unchanged.
  * Fix: a state observation begun after the client has been disposed now completes immediately, and a disposed client quietly ignores any updates that arrive afterward.
  * Fix: when the session reauthenticates, overlapping attempts now share a single handshake, and a relogin that crosses paths with a logout or a fresh login defers to the newer session.
  * Housekeeping.

## 5.2.0 (2026-07-19)
  * Breaking change: the flat per-category selector exports (`selectCameras`, `selectOnlineCameras`, `selectAdoptedCameraIds`, `selectCamera`, and their siblings across every device category) are replaced by `deviceSelectors`, a single category-keyed selector catalog - one exactly-typed selector set per device category (`all`, `online`, `adoptedIds`, `byId`), with the collection vocabulary (`DeviceCollectionKey`, `DEVICE_COLLECTION_KEYS`) exported alongside it. Consumers using the `client.cameras` / `client.camera(id)` projections are unaffected.
  * Improvement: `livestreamAudioSampleRate`, an exported helper returning the audio sample rate a camera's livestream delivers - 48 kHz on a doorbell, 16 kHz on everything else - so consumers can configure a downstream audio pipeline from the camera's capabilities instead of hardcoding the rates.
  * Improvement: the HTTP diagnostics payloads now carry the controller host, verbatim as supplied to `ProtectClient.connect()`, so a multi-controller consumer can attribute every payload on the process-global diagnostics channel to the controller that produced it.
  * Improvement: `createStateStore`, a test-construction factory for the state store, so consumers can drive state-dependent code in their own tests without a live controller.
  * Improvement: a livestream session's closure now records its typed cause - a caller abort, a failed negotiation, a socket error, or a watchdog stall - on the diagnostics surface, so an initiated teardown is distinguishable from a spontaneous close.
  * Improvement: calling `reassess()` on a livestream subscription you have already disposed is now a no-op, so a departed consumer can no longer re-decide an in-flight recovery episode that its sibling subscribers still own.
  * Housekeeping.

## 5.1.0 (2026-07-14)
  * New feature: `discardOnDispose`, an opt-in on livestream subscriptions that drops undelivered segments when a subscription is disposed, for consumers that would rather abandon a backlog than drain it.
  * Improvement: a livestream subscription's establishment wait now settles immediately when the subscription is disposed or its signal aborts, instead of waiting out the connection attempt.
  * Improvement: aborting a talkback session or the event stream through your own `AbortSignal` now surfaces as a typed aborted error on both transports, so a caller-initiated abort is distinguishable from a genuine failure.
  * Fix: a device is now kept adopted when its record briefly claims another controller owns it while still naming this controller as the owner, instead of dropping out of the device list on a self-contradictory adoption record.
  * Housekeeping.

## 5.0.0 (2026-07-08)

v5 is a ground-up rewrite around a single model: the controller's state is a reducer over a typed realtime packet stream, with a periodic re-bootstrap as a permanent failsafe. The entry point, error handling, resource lifetimes, and event model are all new.

  * Breaking change: the entry point is now `ProtectClient.connect()` - a single atomic operation that logs in, bootstraps, and opens the realtime channel, returning a fully-ready client or throwing. The `new ProtectApi()` + `login()` + `getBootstrap()` sequence and its half-constructed-object state are gone.
  * Breaking change: failures throw a typed `ProtectError` hierarchy split into `RecoverableError` (throttle, timeout, network, abort, stall) and `FatalError` (auth, authorization, request, protocol, bootstrap, capability, codec change, livestream availability). The v4 `Nullable<T>`-on-failure return pattern is removed - methods resolve with their value or throw.
  * Breaking change: devices are live projections, not cached entities. `client.cameras` / `client.camera(id)` return handles whose getters read through to the current state; per-device operations (`snapshot`, `update`, `reboot`, `livestream`) are methods on the projection.
  * Breaking change: state is observable - `client.state.observe(selector)` yields a selector's output only when it changes, and `client.events()` is an async-iterable firehose of typed events. The v4 `on("message", ...)` raw-packet listener is replaced by the typed event model.
  * Breaking change: every long-lived resource is an `AsyncDisposable`; `await using client = await ProtectClient.connect(...)` cleans up the events stream, livestream sessions, refresh timer, and connection pool at scope exit. There are no `.stop()` methods to forget.
  * Breaking change: the event surface is a three-rail facade - `on` returns a `Disposable`, `once` returns a `Promise`, `stream` returns an `AsyncIterable`. The library no longer extends `EventEmitter`, so its inherited methods no longer leak onto the public surface.
  * Breaking change: `camera.enableRtsp()` is removed - enable RTSP with a configuration write, `camera.update({ channels })`.
  * Breaking change: the minimum supported Node version is now Node 22.18 or later.
  * New feature: multi-subscriber livestream pooling - `camera.livestream()` subscriptions with identical parameters share one underlying WebSocket, late joiners are replayed the cached init segment, and each subscriber has its own unbounded queue so a slow consumer never blocks a fast one. The pool is resilient by default: it reconnects across a controller fault or reboot, a media-stall watchdog surfaces a stream that has gone silent, the first segment after a reconnect is flagged so a pipe consumer can resynchronize, and a codec change across a reconnect ends the stream cleanly rather than feeding a downstream decoder mismatched media.
  * New feature: first-class two-way audio - `camera.talkback()` opens a send-direction session to a camera's speaker and drains a caller-supplied audio stream with built-in backpressure.
  * New feature: relay and fob device support. Both are first-class devices - `client.relays` / `client.fobs` return live projections that reduce into state and are observable like every other device; a relay exposes per-output state and `relay.toggleOutput(outputId)`, and a fob button press surfaces as a typed event on the firehose.
  * New feature: capability-gated device operations as methods on the projections - `camera.unlock()` (a paired Access door), `camera.turnOnFlashlight()`, the package-camera variant of `camera.snapshot()`, and `chime.playSpeaker()` / `chime.playBuzzer()` - each guarded so a device lacking the capability throws `ProtectUnsupportedError` instead of issuing a doomed request.
  * New feature: doorbell fingerprint and NFC authentication scans are classified as a typed `authDetected` event on the firehose.
  * New feature: a connection-health monitor (`client.connection`) with an observable state machine, controller reboot detection, throttle status, and automatic events-channel recovery after an outage.
  * New feature: a `node:diagnostics_channel` observability surface - 23 named channels across HTTP, auth relogin, realtime events, connection state, livestream lifecycle, talkback, and schema drift. Part of the public contract.
  * Improvement: the `ufp` CLI is rebuilt as a first-class reference consumer with rich filters, device-class command groups (`ufp camera unlock`, `ufp relay toggle`), and a `doctor` health probe.
  * Housekeeping.

## 4.29.0 (2026-04-09)
  * Breaking change: `DeepIndexable` has been removed. Device interfaces now include index signatures directly for accessing untyped API fields. `ProtectNvrBootstrapData` is now simply `Nullable<ProtectNvrBootstrap>`.
  * Breaking change: the named payload type aliases (e.g. `ProtectCameraConfigPayload`) have been removed. Use `DeepPartial<ProtectCameraConfig>` directly instead.
  * Breaking change: `getInitSegment()` now rejects with an `AbortError` when the livestream session is stopped, rather than leaving the promise unsettled. Callers using timeouts will see no difference, but those relying on the promise never settling should update their error handling.
  * Improvement: comprehensive type system overhaul with shared base interfaces, index signatures for untyped API field passthrough, and literal `modelKey` discriminants across all device types.
  * Improvement: hundreds of new device properties added for cameras, sensors, lights, chimes, and viewers to reflect the current Protect API surface.
  * Improvement: livestream session lifecycle now uses an `AbortController` for clean teardown of all WebSocket listeners and pending promises through a single mechanism.
  * Improvement: CLI `--device` filter now searches entire event packets for the device ID, picking up events regardless of which field references the device.
  * Improvement: CLI flags that accept a value now support both `--flag VALUE` and `--flag=VALUE` syntax.
  * Improvement: CLI input validation for `--timeout`, `--count`, numeric filters, and regex patterns.
  * Housekeeping.

## 4.28.0 (2026-03-17)
  * Breaking change: `decodePacket` is now an async standalone export rather than a static method on the `ProtectApiEvents` class. Consumers should update imports accordingly.
  * New feature: ufp CLI event filtering, output formatting, device management, and command registry.
  * Improvement: connection efficiency and non-blocking event processing.
  * Improvement: dedicated livestream heartbeat timeout.
  * Housekeeping.

## 4.27.7 (2026-01-24)
  * Housekeeping.

## 4.27.6 (2026-01-02)
  * Housekeeping.

## 4.27.5 (2025-11-24)
  * Housekeeping.

## 4.27.4 (2025-09-27)
  * Housekeeping.

## 4.27.3 (2025-09-15)
  * Improvement: additional typing refinements.
  * Housekeeping.

## 4.27.2 (2025-09-04)
  * Improvement: additional typing refinements.
  * Housekeeping.

## 4.27.1 (2025-09-04)
  * Improvement: additional typing refinements.
  * Improvement: support for SuperLink sensors.
  * Housekeeping.

## 4.27.0 (2025-09-01)
  * Improvement: the livestream API semantics have been expanded to provide additional options that can be tailored.
  * Housekeeping.

## 4.26.0 (2025-08-08)
  * Housekeeping.

## 4.25.0 (2025-07-14)
  * Improvement: refinements to the livestream API.
  * Housekeeping.

## 4.24.0 (2025-07-13)
  * Breaking change: `unifi-protect` now uses the modern Undici library for network requests to the Protect controller to improve connection resilience. If you rely on custom `retrieve` options, you may need to revise your code. Documentation has been updated to reflect the changes.
  * Improvement: added a utility helper, `requestOk` to validate that responses from `retrieve` are valid, given we no longer use the `fetch` API and `response.ok` is no longer available to us.
  * Improvement: livestream refinements.
  * Housekeeping.

## 4.23.0 (2025-06-22)
  * New feature: UniFi Protect v6 support.
  * Improvement: updates to various Protect JSON descriptions.
  * Housekeeping.

## 4.22.0 (2025-06-14)
  * Breaking change: the semantics for starting a livestream API session have changed to be more future-proof.
  * New feature: the livestream API semantics now support creating a Node Readable stream to process the live video. The benefit for users is this frees up the semantics of handling backpressure and edge cases in many instances for more straightforward and simple use cases.
  * Improvement: optimizations to the livestream API pipeline.
  * Housekeeping.

## 4.21.0 (2025-04-11)
  * Breaking change: the `retrieve` method has updated semantics to make it more future-proof as options and capabilities evolve.
  * Improvement: minor updates to the Protect JSON descriptions.
  * Fix: address edge cases in the livestream API.
  * Housekeeping.

## 4.20.3 (2025-01-05)
  * Improvement: refinements to Protect controller connectivity and recovery.
  * Housekeeping.

## 4.20.2 (2025-01-05)
  * Housekeeping.

## 4.20.1 (2025-01-03)
  * Fix: address a regression related to type exports.
  * Housekeeping.

## 4.20.0 (2025-01-03)
  * Improvement: further refinements to Protect controller connectivity and recovery.
  * Housekeeping.

## 4.19.0 (2024-12-27)
  * Improvement: refinements to Protect controller connectivity and recovery.
  * Improvement: minor updates to the Protect JSON descriptions.
  * Housekeeping.

## 4.18.0 (2024-12-22)
  * Breaking change: the minimum supported node version is now node 20.
  * Improvement: we've adjusted strategies to deal with Protect controller quirkiness/bugginess that results in network disconnects from the controller, while ensuring we have reasonable backpressure measures.
  * Housekeeping.

## 4.17.0 (2024-12-08)
  * Improvement: minor updates to the Protect JSON descriptions.
  * Housekeeping.

## 4.16.0 (2024-10-05)
  * New feature: ufp - a command line utility to query and execute some utility commands using the Protect API. You'll need to create either ~/.ufp.json or ufp.json in your current directory with the properties `controller`, `username`, `password` all defined in a valid JSON.
  * Housekeeping.

## 4.15.1 (2024-09-29)
  * Improvement: minor updates to the Protect JSON descriptions.
  * Housekeeping.

## 4.15.0 (2024-09-26)
  * New feature: added the `isThrottled` as a publicly accessible readonly property that returns whether the API connection is currently throttled due to connectivity issues.
  * Housekeeping.

## 4.14.0 (2024-09-22)
  * Improvement: minor updates to the Protect JSON descriptions.
  * Housekeeping.

## 4.13.0 (2024-09-15)
  * Improvement: minor updates to the Protect JSON descriptions.
  * Housekeeping.

## 4.12.0 (2024-09-14)
  * Change: API has been updated to reflect the recent changes to the Protect API by Ubiquiti to snapshots. Specifically, you can no longer specify a timestamp.
  * Minor updates to the Protect JSON descriptions.
  * Housekeeping.

## 4.11.1 (2024-06-06)
  * Housekeeping.

## 4.11.0 (2024-06-03)
  * Performance improvements and housekeeping.

## 4.10.0 (2024-06-01)
  * Improvement: device JSON updates for Protect 4.0.
  * Improvement: added the codec event to the livestream API so you can retrieve the codec information associated with a particular livestream.
  * Documentation updates.
  * Housekeeping.

## 4.9.0 (2024-04-20)
  * Improvement: minor updates to the Protect JSON descriptions.
  * Housekeeping.

## 4.8.2 (2024-03-17)
  * Housekeeping.

## 4.8.1 (2024-03-17)
  * Housekeeping.

## 4.8.0 (2023-11-05)
  * New feature: added the `logout()` and `reset()` functions. These replace the `clearLoginCredentials()` function and provide more granular control for when you truly want to logout of the API versus just close all open connections and start over.

## 4.7.0 (2023-10-02)
  * Housekeeping and add additional event telemetry for new Protect event types.

## 4.6.1 (2023-08-19)
## 4.6.0 (2023-08-19)
  * Housekeeping and minor enhancements to error handling.

## 4.5.0 (2023-07-16)
  * Snapshot convenience function added.
  * Documentation updates.
  * Housekeeping.

## 4.4.0 (2023-06-19)
  * New feature: support for livestreams from secondary cameras on Protect devices.

## 4.3.0 (2023-06-04)
  * New feature: added the `isAdminUser` as a publicly accessible readonly property that returns whether the currently logged in user is an administrator or not.

## 4.2.4 (2023-06-03)
  * Housekeeping.

## 4.2.3 (2023-05-11)
  * Housekeeping.

## 4.2.2 (2023-04-30)
  * Housekeeping.

## 4.2.1 (2023-04-13)
  * Housekeeping.

## 4.2.0 (2023-04-10)
  * Only communicate to the Protect controller using HTTP 2 to further improve performance.

## 4.1.3 (2023-04-08)
  * Improve resiliency of the events API when controller connectivity issues occur.

## 4.1.2 (2023-04-06)
  * Address potential login race condition.

## 4.1.1 (2023-04-05)
  * Housekeeping.

## 4.1.0 (2023-04-02)
  * New feature: chime API endpoints.
  * Housekeeping.

## 4.0.0 (2023-03-26)
  * Rewrite and refactor of the API library for performance, efficiency, and future-proofing.
  * Shifted to ESM-only. If you need common Javascript (CJS) version, stick to 3.x.

## 3.0.4 (2022-02-20)
  * Housekeeping.

## 3.0.3 (2022-02-19)
  * Adjustments to the livestream API, and improved error handling.
  * Improve error handling in the events API.
  * Housekeeping.

## 3.0.2 (2022-02-12)
  * Housekeeping update.

## 3.0.1 (2022-02-12)
  * Housekeeping update.

## 3.0.0 (2022-02-12)
  * New feature: websockets API endpoint support.
  * New feature: websockets livestreaming API support.
  * Breaking change: make `protectLogging` camel case to `ProtectLogging` for consistency.
  * Breaking change: rename `eventsListener` to `eventsWs` for consistency.
  * Improvements: don't arbitrarily close the connection to the realtime updates API - only reconnect if we lose the connection somehow.
  * Improvements: further encapsulate the library to avoid spurious access of properties that shouldn't be modified by consumers of the library.

## 2.1.1 (2022-01-10)
  * Housekeeping.

## 2.1.0 (2022-01-09)
  * Full support for all known UniFi Protect device types (cameras, lights, sensors, viewers)
  * Code cleanup.

## 2.0.0 (2022-01-02)
  * Initial release: separated from [homebridge-unifi-protect](https://github.com/hjdhjd/homebridge-unifi-protect) for wider availability in other projects.
