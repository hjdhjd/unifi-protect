/* Copyright(C) 2019-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * chime.ts: The Chime device projection - read-through config plus the chime-specific play commands (speaker, buzzer).
 */
import type { DeviceContext } from "./context.ts";
import { DeviceProjection } from "./device.ts";
import type { ProtectChimeConfig } from "../types/index.ts";

/**
 * Options for {@link Chime.playSpeaker}. The ringtone and playback fields (`repeatTimes`, `ringtoneId`, `volume`) map 1:1 to the controller's `play-speaker` payload,
 * and the controller accepts two shapes of it: omit all of them to play the chime's first built-in ringtone at the chime's own `volume` and `repeatTimes`, or supply
 * `volume` and `repeatTimes` together, with `ringtoneId` optional beside them. The type admits only those shapes, so a TypeScript caller cannot write another
 * combination, and a JavaScript caller that sends one gets the controller's refusal as a {@link ProtectRequestError}. `signal` is the client-side abort signal for the
 * request and is never sent to the controller.
 *
 * To play a doorbell's ring the way the controller plays it on a press, take that doorbell's entry from the read-through `chime.config.ringSettings` and pass its
 * `ringtoneId`, `volume` and `repeatTimes` here. The chime holds one entry per paired doorbell, keyed by `cameraId`. That join is deliberately left to the consumer:
 * which doorbell's entry to use and what to fall back to when none matches are policy decisions the library does not make on the caller's behalf, and a command that
 * read state internally would be a second, invisible reader of `ringSettings`.
 *
 * @category Devices
 */
export type PlaySpeakerOptions = {

  // The empty playback declares each playback field as undefined, so a caller can read any of them without narrowing the union first. Each member carries `signal`
  // itself rather than the union sitting under an intersection with it, because the API reference renders a union's members, with their field descriptions, only
  // when the union is the type's top level.
  repeatTimes?: undefined;
  ringtoneId?: undefined;
  signal?: AbortSignal;
  volume?: undefined;
} | {

  /** How many times to repeat the ringtone. Supply it together with `volume`, or omit both to use the chime's own repeat count and volume. */
  repeatTimes: number;

  /**
   * The id of the ringtone to play (from the controller's `ringtones` list), supplied alongside `volume` and `repeatTimes`. Omit it to play the chime's first built-in
   * ringtone, which the controller also plays in place of a ringtone the chime does not have loaded.
   */
  ringtoneId?: string;
  signal?: AbortSignal;

  /** The playback volume, 0-100. Supply it together with `repeatTimes`, or omit both to use the chime's own volume and repeat count. */
  volume: number;
};

/**
 * A chime projection. Inherits the read-through getters, live `observe`, and write-through `update` / `reboot` from {@link DeviceProjection}; chime *configuration*
 * (default volume, per-camera ringtone assignment) is expressed through `update` payloads, while the things a chime can be told to *do* are first-class commands.
 *
 * The controller exposes each of the chime's sound sources through its own endpoint, so each is a distinct method rather than a single parameterized call:
 * {@link Chime.playSpeaker} plays a ringtone through the speaker, and {@link Chime.playBuzzer} plays the piezo buzzer. None is capability-gated - every chime has them
 * all, and the controller advertises no per-chime flag for any of them - so, like {@link DeviceProjection.reboot}, they are universal operations of the chime class.
 *
 * @category Devices
 */
export class Chime extends DeviceProjection<ProtectChimeConfig> {

  readonly modelKey = "chime";

  constructor(ctx: DeviceContext, id: string) {

    super(ctx, id, ctx.store.selectors.chime.byId);
  }

  /**
   * Play a ringtone through the chime's speaker. Write-through: the command is issued and the method returns; it does not fold any response into the store. With no
   * options the controller plays the chime's first built-in ringtone at the chime's own volume and repeat count; supply {@link PlaySpeakerOptions} to set the playback.
   *
   * @param opts - The ringtone selection and playback settings, plus an optional abort signal, in a shape {@link PlaySpeakerOptions} admits: no playback field, or
   *   `volume` and `repeatTimes` together.
   *
   * @throws The classified `FatalError` on a non-2xx (e.g., {@link ProtectRequestError} when the controller refuses a playback value, or a combination of fields a
   *   JavaScript caller sends that the type does not admit), or a transport-level `ProtectError` on failure.
   */
  async playSpeaker(opts: PlaySpeakerOptions = {}): Promise<void> {

    const { repeatTimes, ringtoneId, signal, volume } = opts;

    // The payload maps 1:1 to the endpoint: we include only the fields the caller supplied, so an empty options object sends `{}` and the controller plays the chime's
    // first built-in ringtone. We do not read `ringSettings` here - sourcing a doorbell's configured ringtone, volume and repeat count is a consumer-composed join.
    const payload: { repeatTimes?: number; ringtoneId?: string; volume?: number } = {

      ...((repeatTimes !== undefined) && { repeatTimes }),
      ...((ringtoneId !== undefined) && { ringtoneId }),
      ...((volume !== undefined) && { volume })
    };

    await this.dispatch("/play-speaker", { payload, signal });
  }

  /**
   * Play the chime's buzzer - the simple piezo tone, distinct from a ringtone. The buzzer takes no parameters. Write-through: the command is issued and the method
   * returns; it does not fold any response into the store.
   *
   * @param opts - An optional abort signal.
   *
   * @throws The classified `FatalError` on a non-2xx, or a transport-level `ProtectError` on failure.
   */
  async playBuzzer(opts: { signal?: AbortSignal } = {}): Promise<void> {

    await this.dispatch("/play-buzzer", { signal: opts.signal });
  }
}
