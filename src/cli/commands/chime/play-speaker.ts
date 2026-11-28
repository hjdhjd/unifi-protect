/* Copyright(C) 2019-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * play-speaker.ts: `ufp chime play-speaker <chime>` - play a ringtone through a chime's speaker via the first-class library method.
 */
import { COMMON_OPTIONS, CliError, parseNonNegativeInt } from "../../shared.ts";
import type { CommandHandler, CommandSpec } from "../../shared.ts";
import type { PlaySpeakerOptions } from "../../../index.ts";
import { findDeviceOfType } from "../../lookup.ts";
import { parseArgs } from "node:util";

const USAGE = [

  "Usage: ufp chime play-speaker <chime> [--ringtone <id>] [--volume <n>] [--repeat <n>] [--debug]",
  "",
  "Play a ringtone through a chime's speaker. With no options the controller plays the chime's first built-in ringtone at the chime's own",
  "volume and repeat count. To set the playback, give --volume and --repeat together, adding --ringtone to choose the ringtone; any",
  "other combination is refused before anything is sent.",
  "",
  "Options:",
  "  --ringtone <id>  Play a specific ringtone (from the controller's ringtones list). Needs --volume and --repeat.",
  "  --volume <n>     Playback volume. Needs --repeat. The controller is the authority for the valid range.",
  "  --repeat <n>     How many times to repeat the ringtone. Needs --volume.",
  "  --debug          Emit the library's debug logging to stderr.",
  "  -h, --help       Show this help.",
  "",
  "Examples:",
  "  ufp chime play-speaker \"Hallway Chime\"",
  "  ufp chime play-speaker \"Hallway Chime\" --ringtone abc123 --volume 80 --repeat 2"
].join("\n");

/**
 * `ufp chime play-speaker`. Resolves the positional to a chime and plays a ringtone through its speaker via {@link Chime.playSpeaker}, mapping the optional flags 1:1
 * into {@link PlaySpeakerOptions}. The flags follow the shapes that type admits, `--volume` and `--repeat` together with `--ringtone` optional beside them or none of
 * the three, and any other combination is a usage error before a client opens. `--volume` and `--repeat` are validated only for syntactic non-negativity: the library
 * imposes no range and treats the controller as the authority for a valid volume, so a CLI-side bound would fork that source of truth - an out-of-range value is left for
 * the controller to reject. This command is not capability-gated (every chime has a speaker).
 *
 * @category CLI
 */
const chimePlaySpeakerHandler: CommandHandler = async (ctx) => {

  const { positionals, values } = parseArgs({ allowPositionals: true, args: ctx.args,
    options: { ...COMMON_OPTIONS, repeat: { type: "string" }, ringtone: { type: "string" }, volume: { type: "string" } }, strict: true });

  if(values.help === true) {

    ctx.output.line(USAGE);

    return;
  }

  const [target] = positionals;

  if(target === undefined) {

    throw new CliError("Specify a chime by id or name. Run \"ufp chime play-speaker --help\".", { exitCode: 2 });
  }

  // --volume and --repeat set the playback together, --ringtone joins them only beside both, and a bare command sets none of the three. The options type admits no other
  // shape, so reject one here rather than open a client for a request that cannot be built.
  const { repeat, ringtone, volume } = values;
  const playback = (repeat !== undefined) && (volume !== undefined);

  if(!playback && ((repeat !== undefined) || (ringtone !== undefined) || (volume !== undefined))) {

    throw new CliError("Specify --volume and --repeat together, with or without --ringtone, or none of the three.", { exitCode: 2 });
  }

  // Map the flags 1:1 into the library options, including only those the operator supplied, so a bare command sends an empty payload and the controller plays its
  // default. `--volume`/`--repeat` are parsed for non-negative integer syntax only; the controller validates the values.
  const options: PlaySpeakerOptions = playback ? {

    repeatTimes: parseNonNegativeInt(repeat, "--repeat"),
    ...((ringtone !== undefined) && { ringtoneId: ringtone }),
    signal: ctx.signal,
    volume: parseNonNegativeInt(volume, "--volume")
  } : { signal: ctx.signal };

  await using client = await ctx.openClient({ debug: values.debug === true, refreshIntervalMs: false, signal: ctx.signal });

  const chime = findDeviceOfType(client, target, "chime");

  await chime.playSpeaker(options);

  ctx.output.line("Played " + chime.name + "'s speaker.");
};

// The command descriptor: the handler above plus the one-line summary the group usage screen lists it by, so the listing derives from the same object that dispatches.
export const chimePlaySpeaker: CommandSpec = {

  run: chimePlaySpeakerHandler,
  summary: "Play a ringtone through a chime's speaker."
};
