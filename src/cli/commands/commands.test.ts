/* Copyright(C) 2019-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * commands.test.ts: Per-command unit tests driving each CLI command through the injected openClient hook - parse, render, dispatch, and error paths. The offline
 * decode command runs over files and stdin in each of its modes: one frame's bytes lifted on their own, and a recording of the raw firehose replayed line by
 * line through one classifier. On stdin, each mode ends quietly when the command's signal aborts.
 */
import type { LivestreamDescription, LivestreamFrame, LivestreamSubscriptionStats, ProtectClient, ProtectStateRecord, RawPacket, Segment,
  TypedEvent } from "../../index.ts";
import { PassThrough, Readable } from "node:stream";
import { ProtectAbortedError, ProtectAuthError, ProtectLivestreamAudioError, ProtectNetworkError, ProtectProtocolError, ProtectRequestError, ProtectUnsupportedError,
  channels, formatErrorChain } from "../../index.ts";
import { TestClock, present, settle } from "homebridge-plugin-utils/testing";
import { adtsFrame, opusPacket } from "../../protocol/media/codecs/codecs.helpers.ts";
import { buildPacket, jsonActionFrame, jsonDataFrame, makeActionHeader } from "../../protocol/realtime/packet.helpers.ts";
import { describe, test } from "node:test";
import { expectAt, settlement, withTempDir } from "../../shared/testing.helpers.ts";
import { makeAudioDetectAdd, makeAudioDetectUpdate } from "../../shared/fixtures.helpers.ts";
import { makeCommandContext, makeFakeClient } from "../fake-client.helpers.ts";
import { oggPages, opusHead, opusTags } from "../../protocol/media/ogg.helpers.ts";
import { readFile, writeFile } from "node:fs/promises";
import { CliError } from "../shared.ts";
import type { CommandSpec } from "../shared.ts";
import type { FakeCameraSpec } from "../fake-client.helpers.ts";
import assert from "node:assert/strict";
import { camera } from "./camera/camera.ts";
import { cameraFlashlight } from "./camera/flashlight.ts";
import { cameraSnapshot } from "./camera/snapshot.ts";
import { cameraTalkback } from "./camera/talkback.ts";
import { cameraUnlock } from "./camera/unlock.ts";
import { capture } from "./capture/capture.ts";
import { chime } from "./chime/chime.ts";
import { chimePlayBuzzer } from "./chime/play-buzzer.ts";
import { chimePlaySpeaker } from "./chime/play-speaker.ts";
import { decode } from "./decode.ts";
import { diagnostics } from "./diagnostics.ts";
import { doctor } from "./doctor.ts";
import { getEventListeners } from "node:events";
import { info } from "./info.ts";
import path from "node:path";
import { reboot } from "./reboot.ts";
import { relay } from "./relay/relay.ts";
import { relayToggle } from "./relay/toggle.ts";
import { serializeJson } from "../output/format.ts";
import { update } from "./update.ts";
import { watch } from "./watch/watch.ts";
import { watchEvents } from "./watch/events.ts";
import { watchLivestream } from "./watch/livestream.ts";
import { watchRaw } from "./watch/raw.ts";
import { watchState } from "./watch/state.ts";

// Encode a realtime packet from an action header and a JSON data payload - the wire bytes `ufp decode` reads. Mirrors the encoder the EventStream tests use.
function encodeFrame(header: Partial<{ action: string; id: string; modelKey: string }>, payload: object): Buffer {

  return buildPacket(jsonActionFrame(makeActionHeader(header)), jsonDataFrame(payload));
}

// What `ufp decode --replay` printed, each { event, raw } line parsed back from its JSON.
function replayed(stdout: string): { event: unknown; raw: unknown }[] {

  return stdout.split("\n").filter((line) => line.length > 0).map((line) => JSON.parse(line) as { event: unknown; raw: unknown });
}

// Run with a stream standing in for stdin. process.stdin is a getter-only property, so the stream is defined over it for the run and the original descriptor is
// restored afterwards. The stream is destroyed as the run ends, so an input a row holds open ends with the row.
async function withStdin<T extends Readable>(input: T, fn: (input: T) => Promise<void>): Promise<void> {

  const descriptor = Object.getOwnPropertyDescriptor(process, "stdin");

  try {

    Object.defineProperty(process, "stdin", { configurable: true, value: input });

    await fn(input);
  } finally {

    input.destroy();

    if(descriptor !== undefined) {

      Object.defineProperty(process, "stdin", descriptor);
    }
  }
}

// Two scripted raw packets for the watch/raw tests: a modeled camera update and an unmodeled "garage" add (a modelKey the classifier drops but the raw firehose keeps).
const rawCamera: RawPacket = { header: { action: "update", id: "c1", modelKey: "camera", newUpdateId: "u1" }, payload: { name: "Renamed" } };
const rawGarage: RawPacket = { header: { action: "add", id: "g1", modelKey: "garage", newUpdateId: "u2" }, payload: { id: "g1" } };

describe("info", () => {

  test("renders the controller summary and a device inventory", async () => {

    const { calls, client } = makeFakeClient({ cameras: [{ id: "c1", name: "Front Door" }], controllerName: "Winterfell", lights: [{ id: "l1", name: "Porch" }] });
    const { ctx, stdout } = makeCommandContext({ args: [], client });

    await info.run(ctx);

    const out = stdout();

    assert.match(out, /Winterfell/);
    assert.match(out, /Cameras \(1\)/);
    assert.match(out, /Front Door/);
    assert.match(out, /Lights \(1\)/);
    assert.equal(calls.disposed, 1, "the client must be disposed via await using");
  });

  test("the inventory row falls back to the hardware type and then to unknown when the controller omits the market name", async () => {

    // The controller leaves the market name off some units and the hardware type off others, so one camera stands in for each case the model column renders.
    const { client } = makeFakeClient({ cameras: [ { id: "c1", name: "Front Door", omits: ["marketName"] },
      { id: "c2", name: "Side Yard", omits: [ "marketName", "type" ] } ] });
    const { ctx, stdout } = makeCommandContext({ args: [], client });

    await info.run(ctx);

    const out = stdout();

    assert.match(out, /Front Door.*FAKE/, "a unit without a market name shows its hardware type in the model column");
    assert.match(out, /Side Yard.*unknown/, "a unit without either member shows unknown in the model column");
  });

  test("--json emits a structured summary", async () => {

    const { client } = makeFakeClient({ cameras: [{ id: "c1", name: "Front Door" }], controllerName: "Winterfell" });
    const { ctx, stdout } = makeCommandContext({ args: ["--json"], client });

    await info.run(ctx);

    const parsed = JSON.parse(stdout()) as { devices: { name: string }[]; isAdmin: boolean };

    assert.equal(parsed.isAdmin, true);
    assert.equal(parsed.devices[0]?.name, "Front Door");
  });

  test("--json includes the session identity: authUser, controllerName, isAdmin", async () => {

    const { client } = makeFakeClient({ authUser: { id: "u1", name: "admin" }, controllerName: "Winterfell", isAdmin: true });
    const { ctx, stdout } = makeCommandContext({ args: ["--json"], client });

    await info.run(ctx);

    const parsed = JSON.parse(stdout()) as { authUser: { name: string } | null; controllerName: string; isAdmin: boolean };

    assert.equal(parsed.controllerName, "Winterfell");
    assert.equal(parsed.isAdmin, true);
    assert.equal(parsed.authUser?.name, "admin");
  });

  test("--raw dumps the full reduced state, with collections as arrays", async () => {

    const { client } = makeFakeClient({ cameras: [{ id: "c1", name: "Front Door" }] });
    const { ctx, stdout } = makeCommandContext({ args: ["--raw"], client });

    await info.run(ctx);

    const parsed = JSON.parse(stdout()) as { cameras: { id: string }[]; nvr: unknown };

    assert.ok(Array.isArray(parsed.cameras), "collections serialize as arrays, not empty maps");
    assert.equal(parsed.cameras[0]?.id, "c1");
    assert.ok(parsed.nvr !== null);
  });

  test("--raw ignores a category positional and dumps every collection", async () => {

    const { client } = makeFakeClient({ cameras: [{ id: "c1", name: "Cam" }], lights: [{ id: "l1", name: "Lamp" }] });
    const { ctx, stdout } = makeCommandContext({ args: [ "lights", "--raw" ], client });

    await info.run(ctx);

    const parsed = JSON.parse(stdout()) as { cameras: { id: string }[]; lights: { id: string }[] };

    assert.equal(parsed.cameras[0]?.id, "c1", "the cameras collection survives a lights category");
    assert.equal(parsed.lights[0]?.id, "l1");
  });

  test("--bootstrap dumps the raw controller JSON from a fresh fetch", async () => {

    const { client } = makeFakeClient();
    const { ctx, stdout } = makeCommandContext({ args: ["--bootstrap"], client });

    await info.run(ctx);

    const parsed = JSON.parse(stdout()) as { raw: boolean };

    assert.equal(parsed.raw, true);
  });

  test("--bootstrap takes precedence over --json and --raw", async () => {

    // The fake's fresh-fetch document carries raw: true, and neither the curated summary nor the state dump carries a raw member, so the member names the view that ran.
    for(const flag of [ "--json", "--raw" ]) {

      const { client } = makeFakeClient();
      const { ctx, stdout } = makeCommandContext({ args: [ "--bootstrap", flag ], client });

      // eslint-disable-next-line no-await-in-loop
      await info.run(ctx);

      assert.equal((JSON.parse(stdout()) as { raw?: boolean }).raw, true, "--bootstrap takes precedence over " + flag);
    }
  });

  test("a category positional narrows the inventory to that class", async () => {

    const { client } = makeFakeClient({ cameras: [{ id: "c1", name: "Cam" }], lights: [{ id: "l1", name: "Lamp" }] });
    const { ctx, stdout } = makeCommandContext({ args: ["lights"], client });

    await info.run(ctx);

    const out = stdout();

    assert.match(out, /Lights \(1\)/);
    assert.match(out, /Lamp/);
    assert.doesNotMatch(out, /Cameras/, "only the requested category is shown");
  });

  test("a category narrows the --json devices array, keeping the object shape", async () => {

    const { client } = makeFakeClient({ cameras: [{ id: "c1", name: "Cam" }], lights: [{ id: "l1", name: "Lamp" }] });
    const { ctx, stdout } = makeCommandContext({ args: [ "lights", "--json" ], client });

    await info.run(ctx);

    const parsed = JSON.parse(stdout()) as { controllerName: string | null; devices: { modelKey: string }[] };

    assert.equal(parsed.devices.length, 1);
    assert.equal(parsed.devices[0]?.modelKey, "light");
    assert.ok("controllerName" in parsed, "the object shape is unchanged - only the devices array is narrowed");
  });

  test("an unknown category positional is a usage error", async () => {

    const { client } = makeFakeClient();
    const { ctx } = makeCommandContext({ args: ["widgets"], client });

    await assert.rejects(info.run(ctx), { constructor: CliError, exitCode: 2 });
  });

  test("--bootstrap --scrub emits a dump with no real identifiers, coordinates included", async () => {

    // The share-safely promise driven through the command's own path rather than the module's. The coordinates are the part no string rule could reach, so they are
    // asserted beside the names and addresses...and so is the ordinary setting sitting next to them, because the coordinate rule has to leave that one alone.
    const bootstrap = {

      cameras: [{ host: "10.0.0.7", mac: "112233445566", name: "Front Door" }],
      nvr: { locationSettings: { latitude: 40.741895, longitude: -73.989308, radius: 200 }, mac: "112233445567", name: "Winterfell" }
    };
    const { client } = makeFakeClient({ bootstrap });
    const { ctx, stdout } = makeCommandContext({ args: [ "--bootstrap", "--scrub" ], client });

    await info.run(ctx);

    const out = stdout();
    const parsed = JSON.parse(out) as {

      cameras: [{ host: string; mac: string; name: string }];
      nvr: { locationSettings: { latitude: number; longitude: number; radius: number } };
    };

    assert.doesNotMatch(out, /Front Door|Winterfell|11223344|10\.0\.0\.7/, "nothing identifying survives anywhere in the emitted document");
    assert.match(parsed.cameras[0].mac, /^[0-9A-F]{12}$/, "the stand-in is still address-shaped");
    assert.match(parsed.cameras[0].name, /^Test Device \d+$/);
    assert.match(parsed.cameras[0].host, /^192\.0\.2\.\d+$/);
    assert.equal(parsed.nvr.locationSettings.latitude, 0);
    assert.equal(parsed.nvr.locationSettings.longitude, 0);
    assert.equal(parsed.nvr.locationSettings.radius, 200, "the settings beside the coordinates are evidence and come through untouched");
  });

  test("--raw --scrub pseudonymizes the state dump while collections still serialize as arrays", async () => {

    // The state holds its collections as Maps, which the scrub carries through untouched for the serializer to then render as `{}`. Scrubbing what the serializer
    // produced rather than the snapshot is what keeps the dump readable, so the array shape is asserted beside the pseudonyms.
    const { client } = makeFakeClient({ cameras: [{ id: "c1", name: "Front Door" }] });
    const { ctx, stdout } = makeCommandContext({ args: [ "--raw", "--scrub" ], client });

    await info.run(ctx);

    const out = stdout();
    const parsed = JSON.parse(out) as { cameras: { mac: string; name: string }[]; nvr: { host: string } };

    assert.ok(Array.isArray(parsed.cameras), "collections serialize as arrays, not empty maps");
    assert.equal(parsed.cameras.length, 1);
    assert.doesNotMatch(out, /Front Door/, "the camera's name does not survive the dump");
    assert.match(parsed.cameras[0]?.name ?? "", /^Test Device \d+$/);
    assert.match(parsed.nvr.host, /^192\.0\.2\.\d+$/);
  });

  test("--json --scrub pseudonymizes the curated summary, one value reading as one thing", async () => {

    // The fake derives a device's mac from its id, so this camera id makes the camera and the NVR report one address - the input a referential check needs. The
    // controller name is the other half: it is a copy of the NVR record's own name, and both have to land on the same stand-in.
    const { client } = makeFakeClient({ cameras: [{ id: "DDEEFF", name: "Front Door" }], controllerName: "Winterfell",
      nvr: { mac: "AABBCCDDEEFF", name: "Winterfell" } });
    const { ctx, stdout } = makeCommandContext({ args: [ "--json", "--scrub" ], client });

    await info.run(ctx);

    const out = stdout();
    const parsed = JSON.parse(out) as { controller: { mac: string; name: string }; controllerName: string; devices: { mac: string; name: string }[] };

    assert.doesNotMatch(out, /Winterfell|Front Door/, "no real name survives the summary");
    assert.match(parsed.controllerName, /^Test Device \d+$/);
    assert.equal(parsed.controllerName, parsed.controller.name, "the controller name reads the same as the NVR record it is taken from");
    assert.equal(parsed.controller.mac, parsed.devices[0]?.mac, "one address is one stand-in across the controller block and the device record");
    assert.match(parsed.controller.mac, /^[0-9A-F]{12}$/);
  });

  test("--scrub without a JSON view is a usage error", async () => {

    const { client } = makeFakeClient();
    const { ctx } = makeCommandContext({ args: ["--scrub"], client });

    await assert.rejects(info.run(ctx), { constructor: CliError, exitCode: 2 });
  });

  test("--scrub --help prints usage rather than rejecting", async () => {

    // The help early return runs ahead of every validation, so asking for help never has to be a well-formed invocation.
    const { client } = makeFakeClient();
    const { ctx, stdout } = makeCommandContext({ args: [ "--scrub", "--help" ], client });

    await info.run(ctx);

    assert.match(stdout(), /Usage: ufp info .*\[--scrub\]/);
  });
});

describe("watch raw", () => {

  test("renders each decoded frame - modelKey, action, resolved device, payload summary - including unmodeled frames", async () => {

    const { client } = makeFakeClient({ cameras: [{ id: "c1", name: "Front Door" }], rawPackets: [ rawCamera, rawGarage ] });
    const { ctx, stdout } = makeCommandContext({ args: [], client });

    await watchRaw.run(ctx);

    const out = stdout();

    // The context's palette is the identity, so the line is plain text and its columns read in the order they render, two spaces apart.
    assert.match(out, /camera {2}update {2}Front Door {2}fields=name/, "the modelKey, the action, the resolved device and the payload summary render in turn");
    assert.match(out, /Front Door/, "the header id resolves to the device name");
    assert.match(out, /fields=name/, "the payload summary lists the changed fields");
    assert.match(out, /garage/, "the unmodeled frame is shown, unlike on watch events");
  });

  test("--model-key filters the raw firehose", async () => {

    const { client } = makeFakeClient({ cameras: [{ id: "c1", name: "Front Door" }], rawPackets: [ rawCamera, rawGarage ] });
    const { ctx, stdout } = makeCommandContext({ args: [ "--model-key", "garage" ], client });

    await watchRaw.run(ctx);

    const out = stdout();

    assert.match(out, /garage/);
    assert.doesNotMatch(out, /Front Door/, "the camera frame is filtered out");
  });

  test("--exclude-device drops the frames of a matching device and keeps the rest", async () => {

    const { client } = makeFakeClient({ cameras: [{ id: "c1", name: "Front Door" }], rawPackets: [ rawCamera, rawGarage ] });
    const { ctx, stdout } = makeCommandContext({ args: [ "--exclude-device", "front" ], client });

    await watchRaw.run(ctx);

    const out = stdout();

    // The flag reaches the device axis in its substring mode, so a lowercase fragment of the resolved name drops the camera's frame and keeps the unresolved one.
    assert.match(out, /garage {2}add {2}g1/, "a frame from another device is kept");
    assert.doesNotMatch(out, /Front Door/, "the matching device's frame is dropped");
  });

  test("--json emits one full { header, payload } object per line", async () => {

    const { client } = makeFakeClient({ rawPackets: [ rawCamera, rawGarage ] });
    const { ctx, stdout } = makeCommandContext({ args: ["--json"], client });

    await watchRaw.run(ctx);

    const lines = stdout().trim().split("\n");

    assert.equal(lines.length, 2);

    const parsed = JSON.parse(lines[0] ?? "") as { header: { modelKey: string }; payload: unknown };

    assert.equal(parsed.header.modelKey, "camera");
    assert.deepEqual(parsed.payload, { name: "Renamed" });
  });

  test("renders a null data-frame payload as null, not as a fieldless object", async () => {

    const rawNull: RawPacket = { header: { action: "update", id: "c1", modelKey: "camera", newUpdateId: "u3" }, payload: null };
    const { client } = makeFakeClient({ rawPackets: [rawNull] });
    const { ctx, stdout } = makeCommandContext({ args: [], client });

    await watchRaw.run(ctx);

    const out = stdout();

    assert.match(out, /null/, "a null payload is named explicitly");
    assert.doesNotMatch(out, /fields=/, "a null payload is not mislabeled as a fieldless object");
  });

  test("summarizes a raw byte payload by its length", async () => {

    const rawBytes: RawPacket = { header: { action: "update", id: "c1", modelKey: "camera", newUpdateId: "u" }, payload: new Uint8Array([ 1, 2, 3 ]) };
    const { client } = makeFakeClient({ rawPackets: [rawBytes] });
    const { ctx, stdout } = makeCommandContext({ args: [], client });

    await watchRaw.run(ctx);

    assert.match(stdout(), /bytes=3/, "a raw byte frame is summarized by its byte length");
  });

  test("summarizes an array payload by its length", async () => {

    const rawArray: RawPacket = { header: { action: "update", id: "c1", modelKey: "camera", newUpdateId: "u" }, payload: [ 1, 2 ] };
    const { client } = makeFakeClient({ rawPackets: [rawArray] });
    const { ctx, stdout } = makeCommandContext({ args: [], client });

    await watchRaw.run(ctx);

    assert.match(stdout(), /len=2/, "an array payload is summarized by its length");
  });
});

describe("decode", () => {

  test("decodes a captured frame from a file, printing the raw frame and its classification", async () => {

    await withTempDir(async (dir) => {

      const file = path.join(dir, "frame.bin");

      await writeFile(file, encodeFrame({ action: "add", id: "c1", modelKey: "camera" }, { id: "c1", name: "Front" }));

      const { client } = makeFakeClient();
      const { ctx, stdout } = makeCommandContext({ args: [file], client });

      await decode.run(ctx);

      const parsed = JSON.parse(stdout()) as { event: { kind: string } | null; raw: { header: { modelKey: string } } };

      assert.equal(parsed.raw.header.modelKey, "camera");
      assert.equal(parsed.event?.kind, "deviceAdded");
    });
  });

  test("classifies an unmodeled frame as null while still showing the decoded raw frame", async () => {

    await withTempDir(async (dir) => {

      const file = path.join(dir, "frame.bin");

      await writeFile(file, encodeFrame({ action: "add", id: "g1", modelKey: "garage" }, { id: "g1" }));

      const { client } = makeFakeClient();
      const { ctx, stdout } = makeCommandContext({ args: [file], client });

      await decode.run(ctx);

      const parsed = JSON.parse(stdout()) as { event: unknown; raw: { header: { modelKey: string } } };

      assert.equal(parsed.event, null);
      assert.equal(parsed.raw.header.modelKey, "garage");
    });
  });

  test("a malformed frame throws the codec's typed protocol error", async () => {

    await withTempDir(async (dir) => {

      const file = path.join(dir, "frame.bin");

      await writeFile(file, Buffer.from([ 1, 2, 3 ]));

      const { client } = makeFakeClient();
      const { ctx } = makeCommandContext({ args: [file], client });

      await assert.rejects(decode.run(ctx), ProtectProtocolError);
    });
  });

  test("a missing source argument is a usage error", async () => {

    const { client } = makeFakeClient();
    const { ctx } = makeCommandContext({ args: [], client });

    await assert.rejects(decode.run(ctx), { constructor: CliError, exitCode: 2 });
  });

  test("decodes a frame from stdin when the source is -", async () => {

    const frame = encodeFrame({ action: "add", id: "c1", modelKey: "camera" }, { id: "c1", name: "Front" });
    const { client } = makeFakeClient();
    const { ctx, stdout } = makeCommandContext({ args: ["-"], client });

    await withStdin(Readable.from([frame]), async () => {

      await decode.run(ctx);

      const parsed = JSON.parse(stdout()) as { event: { kind: string } | null; raw: { header: { modelKey: string } } };

      assert.equal(parsed.raw.header.modelKey, "camera");
      assert.equal(parsed.event?.kind, "deviceAdded");
    });
  });

  test("an unreadable file surfaces as a CliError naming the read failure", async () => {

    const { client } = makeFakeClient();
    const { ctx } = makeCommandContext({ args: ["/no/such/file.bin"], client });

    await assert.rejects(decode.run(ctx), { constructor: CliError, message: /Unable to read packet bytes/ });
  });

  test("--replay lifts a recording file's frames in order through one classifier, printing one { event, raw } line a frame", async () => {

    await withTempDir(async (dir) => {

      const file = path.join(dir, "frames.ndjson");
      const frames = [ makeAudioDetectAdd(), makeAudioDetectUpdate() ];

      await writeFile(file, frames.map((frame) => serializeJson(frame) + "\n").join(""));

      const { client } = makeFakeClient();
      const { ctx, stdout } = makeCommandContext({ args: [ "--replay", file ], client });

      await decode.run(ctx);

      const lines = replayed(stdout());

      assert.deepEqual(lines.map((line) => line.raw), frames.map((frame) => JSON.parse(serializeJson(frame)) as unknown), "one line for each frame, in order");
      assert.deepEqual(lines[1]?.event, { at: 1000, cameraId: "camera-1", eventId: "event-1", kind: "smartDetect", objectTypes: ["smoke"] },
        "the classed update that names no camera lifts with the camera and start its add named");
    });
  });

  test("--replay - reads the recording from stdin as it arrives", async () => {

    const recording = serializeJson(makeAudioDetectAdd()) + "\n" + serializeJson(makeAudioDetectUpdate()) + "\n";
    const { client } = makeFakeClient();
    const { ctx, stdout } = makeCommandContext({ args: [ "--replay", "-" ], client });

    // The recording arrives in chunks split inside its second frame, so a line that arrives in pieces is read whole.
    const split = recording.length - 10;

    await withStdin(Readable.from([ Buffer.from(recording.slice(0, split)), Buffer.from(recording.slice(split)) ]), async () => {

      await decode.run(ctx);

      const lines = replayed(stdout());

      assert.equal(lines.length, 2);
      assert.deepEqual(lines[1]?.event, { at: 1000, cameraId: "camera-1", eventId: "event-1", kind: "smartDetect", objectTypes: ["smoke"] });
    });
  });

  test("--replay - prints a frame's line while stdin is still open", async () => {

    const { client } = makeFakeClient();
    const { ctx, stdout } = makeCommandContext({ args: [ "--replay", "-" ], client });

    // The row holds stdin open. The first frame arrives with the input still open, so its line printing before the input ends is what shows a line is lifted as it
    // arrives rather than once stdin is read whole.
    await withStdin(new PassThrough(), async (input) => {

      input.write(serializeJson(makeAudioDetectAdd()) + "\n");

      const run = decode.run(ctx);
      const ended = settlement(run);

      await expectAt(() => replayed(stdout()).length === 1, { message: "the first frame printed while stdin was still open" });

      assert.equal(ended(), false, "the replay is still reading the open input");

      input.end(serializeJson(makeAudioDetectUpdate()) + "\n");

      await run;

      assert.equal(replayed(stdout()).length, 2, "the frame that arrived last printed once the input ended");
    });
  });

  test("--replay skips blank lines", async () => {

    await withTempDir(async (dir) => {

      const file = path.join(dir, "frames.ndjson");

      await writeFile(file, "\n" + serializeJson(makeAudioDetectAdd()) + "\n\n   \n" + serializeJson(makeAudioDetectUpdate()) + "\n\n");

      const { client } = makeFakeClient();
      const { ctx, stdout } = makeCommandContext({ args: [ "--replay", file ], client });

      await decode.run(ctx);

      const lines = replayed(stdout());

      assert.equal(lines.length, 2, "a blank line holds no frame");
      assert.equal((lines[1]?.event as { kind: string } | null)?.kind, "smartDetect");
    });
  });

  test("--replay rejects a line the codec refuses with a CliError naming its line number, the codec's refusal its cause", async () => {

    await withTempDir(async (dir) => {

      const file = path.join(dir, "frames.ndjson");

      // The third line's header names no newUpdateId, which the decoder's header rule refuses. The blank line before it still counts, so the number is the one an
      // editor shows.
      await writeFile(file, serializeJson(makeAudioDetectAdd()) + "\n\n" +
        serializeJson({ header: { action: "update", id: "event-1", modelKey: "event" }, payload: {} }) + "\n" + serializeJson(makeAudioDetectUpdate()) + "\n");

      const { client } = makeFakeClient();
      const { ctx, stdout } = makeCommandContext({ args: [ "--replay", file ], client });

      await assert.rejects(decode.run(ctx), (error: unknown) => {

        assert.ok(error instanceof CliError);
        assert.match(error.message, /^Line 3 of the recording /);
        assert.ok(error.cause instanceof ProtectProtocolError, "the codec's refusal is the cause");

        return true;
      });

      assert.equal(replayed(stdout()).length, 1, "the frame before the refused line printed as it arrived");
    });
  });

  test("--replay - pauses stdin and leaves it open when a refused line ends the replay before the input ends", async () => {

    const { client } = makeFakeClient();
    const { ctx } = makeCommandContext({ args: [ "--replay", "-" ], client });

    // The row holds stdin open. The refusal comes while the input is still open, as on a live pipe, where an input left flowing holds the process until the pipe ends.
    await withStdin(new PassThrough(), async (input) => {

      input.write("{not-json,\n");

      const run = decode.run(ctx);

      await expectAt(settlement(run), { message: "the refused line ended the replay while stdin was still open" });
      await assert.rejects(run, { constructor: CliError, message: /^Line 1 of the recording / });

      assert.equal(input.readableFlowing, false, "the replay paused the input it read");
      assert.equal(input.destroyed, false, "stdin is the process's own, so the replay leaves it open");
    });
  });

  test("--replay - ends quietly when the signal aborts while stdin is still open, having printed the frames it lifted", async () => {

    const controller = new AbortController();
    const { client } = makeFakeClient();
    const { ctx, stdout } = makeCommandContext({ args: [ "--replay", "-" ], client, signal: controller.signal });

    // The abort comes while the input is still open, as Ctrl-C does on an interactive stdin, which only its end would otherwise finish.
    await withStdin(new PassThrough(), async (input) => {

      input.write(serializeJson(makeAudioDetectAdd()) + "\n");

      const run = decode.run(ctx);
      const ended = settlement(run);

      await expectAt(() => replayed(stdout()).length === 1, { message: "the first frame printed while stdin was still open" });

      assert.equal(ended(), false, "the replay is still reading the open input");

      controller.abort();

      await expectAt(ended, { message: "the abort ended the replay while stdin was still open" });
      await run;

      assert.equal(replayed(stdout()).length, 1, "the replay's output is the frame it lifted before the abort");
      assert.equal(getEventListeners(controller.signal, "abort").length, 0, "the replay left no listener on the signal");
      assert.equal(input.readableFlowing, false, "the replay paused the input it read");
      assert.equal(input.destroyed, false, "stdin is the process's own, so the replay leaves it open");
    });
  });

  test("- ends quietly, printing nothing, when the signal aborts while stdin is still open", async () => {

    const controller = new AbortController();
    const { client } = makeFakeClient();
    const { ctx, stdout } = makeCommandContext({ args: ["-"], client, signal: controller.signal });

    // A whole frame arrives with the input still open, so the read holds bytes it could decode, and only the input's end would finish it.
    await withStdin(new PassThrough(), async (input) => {

      input.write(encodeFrame({ action: "add", id: "c1", modelKey: "camera" }, { id: "c1", name: "Front" }));

      const run = decode.run(ctx);
      const ended = settlement(run);

      await expectAt(() => input.readableLength === 0, { message: "the read took the bytes stdin held" });

      assert.equal(ended(), false, "the read is still waiting on the open input");

      controller.abort();

      await expectAt(ended, { message: "the abort ended the read while stdin was still open" });
      await run;

      assert.equal(stdout(), "", "an aborted read prints nothing");
      assert.equal(getEventListeners(controller.signal, "abort").length, 0, "the read left no listener on the signal");
      assert.equal(input.readableFlowing, false, "the read paused the input it took");
      assert.equal(input.destroyed, false, "stdin is the process's own, so the read leaves it open");
    });
  });

  test("- ends at once, printing nothing, when the signal is aborted before the run", async () => {

    const { client } = makeFakeClient();
    const { ctx, stdout } = makeCommandContext({ args: ["-"], client, signal: AbortSignal.abort() });

    await withStdin(new PassThrough(), async (input) => {

      input.write(encodeFrame({ action: "add", id: "c1", modelKey: "camera" }, { id: "c1", name: "Front" }));

      const run = decode.run(ctx);

      await expectAt(settlement(run), { message: "the aborted signal ended the read while stdin was still open" });
      await run;

      assert.equal(stdout(), "", "an aborted read prints nothing");
      assert.equal(getEventListeners(ctx.signal, "abort").length, 0, "the read left no listener on the signal");
    });
  });

  test("--replay - ends at once, printing nothing, when the signal is aborted before the run", async () => {

    const { client } = makeFakeClient();
    const { ctx, stdout } = makeCommandContext({ args: [ "--replay", "-" ], client, signal: AbortSignal.abort() });

    await withStdin(new PassThrough(), async (input) => {

      input.write(serializeJson(makeAudioDetectAdd()) + "\n");

      const run = decode.run(ctx);

      await expectAt(settlement(run), { message: "the aborted signal ended the replay while stdin was still open" });
      await run;

      assert.equal(stdout(), "", "an aborted replay prints nothing");
      assert.equal(getEventListeners(ctx.signal, "abort").length, 0, "the replay left no listener on the signal");
    });
  });

  test("--replay restores a Buffer payload written through the CLI's serializer, so a device frame carrying one lifts as null", async () => {

    await withTempDir(async (dir) => {

      const file = path.join(dir, "frames.ndjson");
      const frame: RawPacket = { header: makeActionHeader({ action: "update", id: "camera-1", modelKey: "camera" }), payload: Buffer.from([ 1, 2, 3 ]) };

      await writeFile(file, serializeJson(frame) + "\n");

      const { client } = makeFakeClient();
      const { ctx, stdout } = makeCommandContext({ args: [ "--replay", file ], client });

      await decode.run(ctx);

      const [line] = replayed(stdout());

      // A record payload would lift as a patch of the camera, so a null event is what shows the payload was a Buffer again when it was lifted.
      assert.equal(line?.event, null, "a device frame whose payload is a Buffer carries no record to patch");
      assert.deepEqual(line.raw, JSON.parse(serializeJson(frame)) as unknown, "the restored payload prints in the form it was recorded in");
    });
  });

  test("--replay rejects an unreadable recording with a CliError naming the read failure", async () => {

    const { client } = makeFakeClient();
    const { ctx } = makeCommandContext({ args: [ "--replay", "/no/such/frames.ndjson" ], client });

    await assert.rejects(decode.run(ctx), { constructor: CliError, message: /Unable to read the recording/ });
  });
});

const auth: TypedEvent = { at: 0, cameraId: "c1", eventId: "e3", kind: "authDetected", method: "fingerprint" };
const motion: TypedEvent = { at: 0, cameraId: "c1", eventId: "e1", kind: "motionDetected" };
const patched: TypedEvent = { id: "c1", kind: "devicePatched", modelKey: "camera", patch: {} };
const tamper: TypedEvent = { at: 0, cameraId: "c1", eventId: "e2", kind: "tamperDetected" };

describe("watch events", () => {

  test("renders each event and stops after the scripted stream ends", async () => {

    const { client } = makeFakeClient({ cameras: [{ id: "c1", name: "Front Door" }], events: [ motion, patched ] });
    const { ctx, stdout } = makeCommandContext({ args: [], client });

    await watchEvents.run(ctx);

    const out = stdout();

    assert.match(out, /motionDetected/);
    assert.match(out, /Front Door/);
    assert.match(out, /devicePatched/);
  });

  test("an invalid --duration is a usage error, surfaced before connecting", async () => {

    const { client } = makeFakeClient({ events: [motion] });
    const { ctx } = makeCommandContext({ args: [ "--duration", "30" ], client });

    ctx.openClient = (): Promise<ProtectClient> => Promise.reject(new ProtectAuthError("not authenticated", { statusCode: 401 }));

    // A bare number has no unit. The opener rejects, so the duration's usage error surfacing in its place shows --duration is parsed before a client is opened.
    await assert.rejects(watchEvents.run(ctx), { constructor: CliError, exitCode: 2, message: /--duration value must be/ });
  });

  test("renders a tamper event with its camera name and occurrence id", async () => {

    const { client } = makeFakeClient({ cameras: [{ id: "c1", name: "Front Door" }], events: [tamper] });
    const { ctx, stdout } = makeCommandContext({ args: [], client });

    await watchEvents.run(ctx);

    const out = stdout();

    // Attribution flows through ProtectClient.eventSubjects, so the camera name resolves; the detail suffix carries the occurrence id.
    assert.match(out, /tamperDetected/);
    assert.match(out, /Front Door/);
    assert.match(out, /id=e2/);
  });

  test("renders an auth event with its camera name, lifted method, and occurrence id", async () => {

    const { client } = makeFakeClient({ cameras: [{ id: "c1", name: "Front Door" }], events: [auth] });
    const { ctx, stdout } = makeCommandContext({ args: [], client });

    await watchEvents.run(ctx);

    const out = stdout();

    // authDetected is camera-attributed (so the doorbell name resolves) and its detail suffix carries the lifted method alongside the occurrence id, mirroring
    // smartDetect's objects= suffix.
    assert.match(out, /authDetected/);
    assert.match(out, /Front Door/);
    assert.match(out, /method=fingerprint/);
    assert.match(out, /id=e3/);
  });

  test("--device filters a tamper event by its attributed camera", async () => {

    const backYard: TypedEvent = { at: 0, cameraId: "c2", eventId: "e4", kind: "tamperDetected" };
    const { client } = makeFakeClient({ cameras: [ { id: "c1", name: "Front Door" }, { id: "c2", name: "Back Yard" } ], events: [ tamper, backYard, patched ] });
    const { ctx, stdout } = makeCommandContext({ args: [ "--device", "Front Door" ], client });

    await watchEvents.run(ctx);

    const out = stdout();

    // A tamper event is camera-attributed, so it must match a camera --device filter by name or id rather than being silently dropped...and the same event on the
    // other camera is the one the filter leaves out.
    assert.match(out, /tamperDetected {2}Front Door {2}id=e2/);
    assert.doesNotMatch(out, /Back Yard/, "the other camera's tamper event is filtered out");
    assert.doesNotMatch(out, /id=e4/);
  });

  test("--exclude-device drops the events of a matching device and keeps the rest", async () => {

    const backYard: TypedEvent = { at: 0, cameraId: "c2", eventId: "e4", kind: "motionDetected" };
    const { client } = makeFakeClient({ cameras: [ { id: "c1", name: "Front Door" }, { id: "c2", name: "Back Yard" } ], events: [ motion, backYard ] });
    const { ctx, stdout } = makeCommandContext({ args: [ "--exclude-device", "front" ], client });

    await watchEvents.run(ctx);

    const out = stdout();

    // The flag reaches the device axis in its substring mode, so a lowercase fragment of the resolved name drops that camera's event and keeps the other camera's.
    assert.match(out, /motionDetected {2}Back Yard {2}id=e4/, "the other camera's event is kept");
    assert.doesNotMatch(out, /Front Door/, "the matching camera's event is dropped");
  });

  test("--kind filters the stream", async () => {

    const { client } = makeFakeClient({ cameras: [{ id: "c1", name: "Front Door" }], events: [ motion, patched ] });
    const { ctx, stdout } = makeCommandContext({ args: [ "--kind", "motionDetected" ], client });

    await watchEvents.run(ctx);

    const out = stdout();

    assert.match(out, /motionDetected/);
    assert.doesNotMatch(out, /devicePatched/);
  });

  test("--count limits the count and --json emits NDJSON", async () => {

    const { client } = makeFakeClient({ events: [ motion, patched, motion ] });
    const { ctx, stdout } = makeCommandContext({ args: [ "--json", "--count", "2" ], client });

    await watchEvents.run(ctx);

    const lines = stdout().trimEnd().split("\n");

    assert.equal(lines.length, 2);
    assert.equal((JSON.parse(lines[0] ?? "{}") as { kind: string }).kind, "motionDetected");
  });

  test("renders a smartDetect event with its object classes and occurrence id", async () => {

    const smart: TypedEvent = { at: 0, cameraId: "c1", eventId: "e1", kind: "smartDetect", objectTypes: [ "person", "vehicle" ] };
    const { client } = makeFakeClient({ cameras: [{ id: "c1", name: "Front Door" }], events: [smart] });
    const { ctx, stdout } = makeCommandContext({ args: [], client });

    await watchEvents.run(ctx);

    const out = stdout();

    // The smartDetect detail suffix lists the detected object classes and carries the occurrence id.
    assert.match(out, /smartDetect/);
    assert.match(out, /Front Door/);
    assert.match(out, /objects=person,vehicle/);
    assert.match(out, /id=e1/);
  });

  test("renders an access event with its action and occurrence id", async () => {

    const access: TypedEvent = { action: "access", at: 0, deviceId: "d1", eventId: "e9", kind: "accessEvent" };
    const { client } = makeFakeClient({ events: [access] });
    const { ctx, stdout } = makeCommandContext({ args: [], client });

    await watchEvents.run(ctx);

    const out = stdout();

    // An access occurrence is access-device-attributed; its detail suffix carries the access action and the occurrence id.
    assert.match(out, /accessEvent/);
    assert.match(out, /action=access/);
    assert.match(out, /id=e9/);
  });

  test("renders device add/remove transitions, each naming its modelKey", async () => {

    const added: TypedEvent = { data: {} as ProtectStateRecord, id: "c1", kind: "deviceAdded", modelKey: "camera" };
    const removed: TypedEvent = { id: "l1", kind: "deviceRemoved", modelKey: "light" };
    const { client } = makeFakeClient({ events: [ added, removed ] });
    const { ctx, stdout } = makeCommandContext({ args: [], client });

    await watchEvents.run(ctx);

    const out = stdout();

    // A lifecycle add/remove names the modelKey of the device that came or went, so the two transitions are distinguishable on the stream.
    assert.match(out, /deviceAdded/);
    assert.match(out, /modelKey=camera/);
    assert.match(out, /deviceRemoved/);
    assert.match(out, /modelKey=light/);
  });

  test("a held-open events() rail with a live signal ends when the fake is disposed", async () => {

    const { client } = makeFakeClient({ events: [motion], eventsHoldOpen: true });
    const controller = new AbortController();
    const received: TypedEvent[] = [];
    const drained = (async (): Promise<void> => {

      for await(const event of client.events({ signal: controller.signal })) {

        received.push(event);
      }
    })();
    const ended = settlement(drained);

    // The script runs out while the signal stays live, so the rail holds open as a controller with nothing more to say would, and only the fake's disposal ends
    // it, as the real client's rails end at its disposal.
    await expectAt(() => received.length === 1, { message: "the rail delivered its script" });
    assert.equal(ended(), false, "the rail holds open past its script while the signal is live");

    await client[Symbol.asyncDispose]();

    await expectAt(ended, { message: "the held-open rail ended at the fake's disposal" });
    await drained;
    assert.equal(controller.signal.aborted, false, "the signal stayed live, so the disposal alone ended the rail");
  });
});

describe("camera snapshot", () => {

  test("writes the JPEG to a file and reports it", async () => {

    await withTempDir(async (dir) => {

      const out = path.join(dir, "snap.jpg");
      const { client } = makeFakeClient({ cameras: [{ id: "c1", name: "Front Door", snapshot: Buffer.from([ 0xFF, 0xD8, 0x42, 0xFF, 0xD9 ]) }] });
      const { ctx, stdout } = makeCommandContext({ args: [ "Front Door", "--out", out ], client });

      await cameraSnapshot.run(ctx);

      const bytes = await readFile(out);

      assert.deepEqual([...bytes], [ 0xFF, 0xD8, 0x42, 0xFF, 0xD9 ]);
      assert.match(stdout(), /Wrote Front Door snapshot/);
    });
  });

  test("a missing camera target is a usage error", async () => {

    const { client } = makeFakeClient();
    const { ctx } = makeCommandContext({ args: [], client });

    await assert.rejects(cameraSnapshot.run(ctx), { constructor: CliError, exitCode: 2 });
  });

  test("refuses to write image bytes to an interactive terminal", async () => {

    const { client } = makeFakeClient({ cameras: [{ id: "c1", name: "Front Door" }] });
    const { ctx } = makeCommandContext({ args: ["Front Door"], client });

    // With no --out and an interactive stdout there is nowhere safe to put the JPEG, so the command refuses before connecting. We stub the real isTTY the command reads.
    const savedTTY = process.stdout.isTTY;

    try {

      process.stdout.isTTY = true;

      await assert.rejects(cameraSnapshot.run(ctx), { constructor: CliError, exitCode: 2, message: /Refusing to write image bytes to a terminal/ });
    } finally {

      process.stdout.isTTY = savedTTY;
    }
  });

  test("pipes the JPEG to stdout and routes the confirmation to stderr", async () => {

    const { client } = makeFakeClient({ cameras: [{ id: "c1", name: "Front Door", snapshot: Buffer.from([ 0xFF, 0xD8, 0x42, 0xFF, 0xD9 ]) }] });
    const { ctx } = makeCommandContext({ args: [ "Front Door", "--out", "-" ], client });

    // --out - forces the byte stream onto process.stdout while the human confirmation goes to a stderr Output, so we capture both real streams and assert the split.
    const outChunks: Buffer[] = [];
    const errChunks: string[] = [];
    const realStdout = process.stdout.write.bind(process.stdout);
    const realStderr = process.stderr.write.bind(process.stderr);

    try {

      process.stdout.write = (chunk: string | Uint8Array): boolean => (outChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)), true);
      process.stderr.write = (chunk: string | Uint8Array): boolean => (errChunks.push((typeof chunk === "string") ? chunk : Buffer.from(chunk).toString()), true);

      await cameraSnapshot.run(ctx);
    } finally {

      process.stdout.write = realStdout;
      process.stderr.write = realStderr;
    }

    // The exact JPEG bytes landed on stdout (a byte-for-byte match also proves the confirmation never polluted the image stream), and the confirmation landed on stderr.
    assert.deepEqual([...Buffer.concat(outChunks)], [ 0xFF, 0xD8, 0x42, 0xFF, 0xD9 ]);
    assert.match(errChunks.join(""), /Wrote Front Door snapshot .* to stdout\./);
  });
});

// A synthetic AAC-LC frame in its ADTS header, mono at the rate a sampling-frequency index names, its raw data filler of the given length.
function aacFrame(samplingFrequencyIndex: number, length: number): Buffer {

  return adtsFrame({ channelConfiguration: 1, objectType: 2, payload: Buffer.alloc(length, 0x21), samplingFrequencyIndex });
}

// One chunk a talkback session received: when it arrived on the row's clock, and its size.
interface ReceivedChunk {

  at: number;
  bytes: number;
}

// A client whose one camera answers talkback with a session whose send() is the given drain, covering only what the talkback command reads, so a row scripts the drain
// itself. The return is cast directly to the nominal ProtectClient type at this boundary, the same structural-fake-to-nominal coercion makeFakeClient documents for its
// own cast.
function talkbackClient(send: (source: AsyncIterable<Uint8Array>) => Promise<void>): ProtectClient {

  const camera = {

    id: "c1",
    modelKey: "camera",
    name: "Cam",
    talkback: (): Promise<Record<string, unknown>> => Promise.resolve({

      close: (): Promise<void> => Promise.resolve(),
      send,
      state: "live",
      [Symbol.asyncDispose]: (): Promise<void> => Promise.resolve()
    })
  };

  return { camera: (token: string) => (token === "c1") ? camera : undefined, cameras: [camera], chimes: [], fobs: [], lights: [], relays: [], sensors: [],
    viewers: [], [Symbol.asyncDispose]: (): Promise<void> => Promise.resolve() } as unknown as ProtectClient;
}

// A client whose talkback session records each chunk as it arrives, on the given clock, so a row reads the pace the command sent at.
function pacedClient(clock: TestClock): { client: ProtectClient; received: ReceivedChunk[] } {

  const received: ReceivedChunk[] = [];
  const client = talkbackClient(async (source: AsyncIterable<Uint8Array>): Promise<void> => {

    for await(const chunk of source) {

      received.push({ at: clock.monotonic(), bytes: chunk.length });
    }
  });

  return { client, received };
}

// Let a command's pending work run and then step the clock to its next deadline, once, so every wait the command asks for elapses at once in virtual time.
async function step(clock: TestClock): Promise<void> {

  await settle();
  clock.advanceToNext();
}

// Run a command to its end on a clock a row steps by hand.
async function runOnClock(run: Promise<void>, clock: TestClock): Promise<void> {

  const settled = settlement(run);

  await expectAt(async () => {

    await step(clock);

    return settled();
  }, { message: "expected the command to finish" });
  await run;
}

describe("camera talkback", () => {

  test("streams a file's audio bytes to the camera and reports them", async () => {

    await withTempDir(async (dir) => {

      const audio = path.join(dir, "clip.aac");

      // Synthetic frames of 500 bytes each at 48000 Hz, which the command paces on the wall clock, each a frame's duration after the one before it.
      await writeFile(audio, Buffer.concat([ aacFrame(3, 493), aacFrame(3, 493), aacFrame(3, 493) ]));

      const { calls, client } = makeFakeClient({ cameras: [{ id: "c1", name: "Front Door" }] });
      const { ctx, stdout } = makeCommandContext({ args: [ "Front Door", "--file", audio ], client });

      await cameraTalkback.run(ctx);

      assert.deepEqual(calls.talkback, [{ audio: "aac", bytes: 1500, camera: "c1" }]);
      assert.match(stdout(), /Streamed .* of talkback audio to Front Door/);
    });
  });

  test("requires a camera target", async () => {

    const { client } = makeFakeClient();
    const { ctx } = makeCommandContext({ args: [], client });

    await assert.rejects(cameraTalkback.run(ctx), { constructor: CliError, exitCode: 2 });
  });

  test("a send failure propagates as an error, but an aborted send ends quietly", async () => {

    // A camera whose talkback session rejects on send(), so we can drive both the error path (propagate) and the abort path (swallow) off the same fake.
    const makeClient = (sendError: Error): ProtectClient => talkbackClient(async (): Promise<void> => Promise.reject(sendError));

    // Un-aborted signal: a genuine send failure is not a stop, so it propagates to the entry point.
    const failing = makeCommandContext({ args: ["c1"], client: makeClient(new Error("boom")) });

    await assert.rejects(cameraTalkback.run(failing.ctx), { constructor: Error, message: "boom" });

    // Already-aborted signal: the same send failure is treated as a clean Ctrl-C stop, so the command swallows it and reports the interrupted tally instead.
    const aborted = makeCommandContext({ args: ["c1"], client: makeClient(new Error("late")), signal: AbortSignal.abort() });

    await cameraTalkback.run(aborted.ctx);

    assert.match(aborted.stdout(), /Talkback interrupted after/);
  });

  test("refuses to read from an interactive stdin when no --file is given", async () => {

    const { client } = makeFakeClient({ cameras: [{ id: "c1", name: "Cam" }] });
    const { ctx } = makeCommandContext({ args: ["c1"], client });

    // Without --file the audio must arrive on a pipe; an interactive stdin has nothing to read, so the command refuses rather than hanging. We stub the isTTY it reads.
    const savedTTY = process.stdin.isTTY;

    try {

      process.stdin.isTTY = true;

      await assert.rejects(cameraTalkback.run(ctx), { constructor: CliError, exitCode: 2, message: /No audio on stdin/ });
    } finally {

      process.stdin.isTTY = savedTTY;
    }
  });

  // Frames at 16000 Hz, sampling-frequency index 8, where an AAC-LC frame's 1024 samples are 64 ms, so each wait the command asks for is a whole number.
  const FRAME_MS = 64;

  test("sends one ADTS frame per chunk, each once the frame before it has played, on the command's clock", async () => {

    const clock = new TestClock();
    const { client, received } = pacedClient(clock);
    const frames = [ aacFrame(8, 40), aacFrame(8, 60), aacFrame(8, 80) ];

    await withStdin(new PassThrough(), async (input) => {

      const { ctx, stdout } = makeCommandContext({ args: ["c1"], client, clock });
      const run = cameraTalkback.run(ctx);

      input.end(Buffer.concat(frames));

      await runOnClock(run, clock);

      assert.match(stdout(), /Streamed 201 B of talkback audio to Cam\./);
    });

    assert.deepEqual(received, frames.map((frame, index) => ({ at: index * FRAME_MS, bytes: frame.length })), "one frame a chunk, each a frame's duration apart");
    assert.deepEqual(clock.requested, [ FRAME_MS, FRAME_MS ], "each wait is one clock delay of a frame's duration");
  });

  test("a frame that arrives after its time re-anchors the timeline, so a stalled source resumes at the pace it plays at rather than in a burst", async () => {

    const clock = new TestClock();
    const { client, received } = pacedClient(clock);

    await withStdin(new PassThrough(), async (input) => {

      const { ctx } = makeCommandContext({ args: ["c1"], client, clock });
      const run = cameraTalkback.run(ctx);

      input.write(Buffer.concat([ aacFrame(8, 40), aacFrame(8, 40) ]));

      await expectAt(async () => {

        await step(clock);

        return received.length === 2;
      }, { message: "expected the frames before the stall" });

      // The source stalls for a second with nothing pending on the clock, then sends the rest at once.
      clock.advance(1000);
      input.end(Buffer.concat([ aacFrame(8, 40), aacFrame(8, 40), aacFrame(8, 40) ]));

      await runOnClock(run, clock);
    });

    assert.deepEqual(received.map(({ at }) => at), [ 0, FRAME_MS, 1064, 1064 + FRAME_MS, 1064 + (2 * FRAME_MS) ]);
  });

  test("a frame at another rate starts a pacing timeline of its own at its arrival", async () => {

    const clock = new TestClock();
    const { client, received } = pacedClient(clock);

    // Frames at 8000 Hz, sampling-frequency index 11, where an AAC-LC frame's 1024 samples are 128 ms.
    const slowFrameMs = 128;

    await withStdin(new PassThrough(), async (input) => {

      const { ctx } = makeCommandContext({ args: ["c1"], client, clock });
      const run = cameraTalkback.run(ctx);

      input.end(Buffer.concat([ aacFrame(8, 40), aacFrame(8, 40), aacFrame(11, 40), aacFrame(11, 40) ]));

      await runOnClock(run, clock);
    });

    // The first 8000 Hz frame goes as it arrives, because the samples counted at 16000 Hz are no time at 8000 Hz, and the frame after it waits out its duration.
    assert.deepEqual(received.map(({ at }) => at), [ 0, FRAME_MS, FRAME_MS, FRAME_MS + slowFrameMs ]);
    assert.deepEqual(clock.requested, [ FRAME_MS, slowFrameMs ], "each timeline waits out its own frames' duration");
  });

  test("a frame the input's end cuts is never sent", async () => {

    const clock = new TestClock();
    const { client, received } = pacedClient(clock);
    const whole = [ aacFrame(8, 40), aacFrame(8, 40) ];

    await withStdin(new PassThrough(), async (input) => {

      const { ctx, stdout } = makeCommandContext({ args: ["c1"], client, clock });
      const run = cameraTalkback.run(ctx);

      input.end(Buffer.concat([ ...whole, aacFrame(8, 40).subarray(0, 20) ]));

      await runOnClock(run, clock);

      assert.match(stdout(), /Streamed 94 B of talkback audio/);
    });

    assert.deepEqual(received.map(({ bytes }) => bytes), whole.map((frame) => frame.length));
  });

  test("an input that is not an ADTS stream fails the command with the reader's protocol error", async () => {

    const clock = new TestClock();
    const { client, received } = pacedClient(clock);

    await withStdin(new PassThrough(), async (input) => {

      const { ctx } = makeCommandContext({ args: ["c1"], client, clock });
      const run = cameraTalkback.run(ctx);

      input.end(Buffer.alloc(64, 0x41));

      await assert.rejects(run, { constructor: ProtectProtocolError, message: /syncword/ });
    });

    assert.deepEqual(received, []);
  });

  test("--audio opus opens an Opus session and sends each packet of an Ogg Opus stream once the packet before it has played", async () => {

    const clock = new TestClock();
    const { calls, client } = makeFakeClient({ cameras: [{ id: "c1", name: "Cam" }] });

    // A CELT-only 20 ms packet, a SILK-only 60 ms packet, and another 20 ms packet, each a TOC byte and filler.
    const packets = [ opusPacket({ config: 19, payload: Buffer.alloc(30, 0x01), stereo: false }),
      opusPacket({ config: 3, payload: Buffer.alloc(50, 0x02), stereo: false }), opusPacket({ config: 19, payload: Buffer.alloc(30, 0x03), stereo: false }) ];

    await withStdin(new PassThrough(), async (input) => {

      const { ctx, stdout } = makeCommandContext({ args: [ "c1", "--audio", "opus" ], client, clock });
      const run = cameraTalkback.run(ctx);

      input.end(Buffer.concat(oggPages([ opusHead(), opusTags(), ...packets ])));

      await runOnClock(run, clock);

      assert.match(stdout(), /Streamed 113 B of talkback audio to Cam\./);
    });

    assert.deepEqual(calls.talkback, [{ audio: "opus", bytes: 113, camera: "c1" }], "the session carries the packets alone, the Ogg framing removed");
    assert.deepEqual(clock.requested, [ 20, 60 ], "each packet waits out the one before it, at that packet's own duration");
  });

  test("an --audio naming no talkback codec is refused before anything is opened", async () => {

    const { calls, client } = makeFakeClient({ cameras: [{ id: "c1", name: "Cam" }] });
    const { ctx } = makeCommandContext({ args: [ "c1", "--audio", "mp3" ], client });

    await assert.rejects(cameraTalkback.run(ctx), { constructor: CliError, exitCode: 2, message: "The --audio value must be one of aac, opus, but received \"mp3\"." });
    assert.deepEqual(calls.talkback, []);
  });

  test("a Ctrl-C during a pacing wait ends the command quietly with the bytes sent so far", async () => {

    const clock = new TestClock();
    const controller = new AbortController();
    const { client, received } = pacedClient(clock);

    await withStdin(new PassThrough(), async (input) => {

      const { ctx, stdout } = makeCommandContext({ args: ["c1"], client, clock, signal: controller.signal });
      const run = cameraTalkback.run(ctx);

      input.end(Buffer.concat([ aacFrame(8, 40), aacFrame(8, 40), aacFrame(8, 40) ]));

      await expectAt(() => clock.requested.length === 1, { message: "expected the command to wait on the second frame" });

      controller.abort();

      await run;

      assert.match(stdout(), /Talkback interrupted after 47 B\./);
    });

    assert.equal(received.length, 1);
  });
});

// A description an init built for the CLI rows carries, so a row can read the track summary a command prints from it.
const STREAM_DESCRIPTION: LivestreamDescription = {

  tracks: [

    { codec: "h264", height: 1080, id: 1, kind: "video", level: 40, profile: 100, width: 1920 },
    { channels: 1, codec: "aac", id: 2, kind: "audio", sampleRate: 16000 }
  ]
};

describe("watch livestream", () => {

  test("writes the concatenated segments to a file and reports the total", async () => {

    await withTempDir(async (dir) => {

      const out = path.join(dir, "stream.mp4");
      const { client } = makeFakeClient({ cameras: [{ id: "c1", name: "Front Door", segments: [

        { codec: "avc1", data: Buffer.from([ 1, 2, 3 ]), description: { tracks: [] }, type: "init" },
        { data: Buffer.from([ 4, 5, 6 ]), mdat: Buffer.alloc(0), moof: Buffer.alloc(0), type: "media" }
      ] }] });
      const { ctx, stdout } = makeCommandContext({ args: [ "Front Door", "--out", out ], client });

      await watchLivestream.run(ctx);

      const bytes = await readFile(out);

      assert.deepEqual([...bytes], [ 1, 2, 3, 4, 5, 6 ]);
      assert.match(stdout(), /Received 2 segment\(s\)/);
      assert.match(stdout(), /codec avc1/);
    });
  });

  test("--diagnostics subscribes to the livestream channels and routes them to stderr, leaving stdout clean", async () => {

    // A camera whose livestream publishes a livestream diagnostic as it streams - the only thing that exercises the in-process feed (the pool is not involved in the
    // fake, so nothing publishes on its own). The published codec-change event stands in for the recovery/codec telemetry the feed exists to surface.
    const makeClient = (): ProtectClient => {

      const camera = {

        id: "c1",
        livestream: (): AsyncIterable<Segment> & AsyncDisposable & { stats: LivestreamSubscriptionStats } => ({

          async *[Symbol.asyncIterator](): AsyncGenerator<Segment> {

            channels.livestreamCodecChanged.publish({ cameraId: "c1", from: { codec: "avc1.640028", data: Buffer.from([ 1, 2, 3 ]), description: STREAM_DESCRIPTION },
              key: "c1:0:0:100:4096:false:proxied:fmp4:aac", to: { codec: "hev1.1.6.L150.90", data: Buffer.from([ 4, 5 ]), description: { tracks: [] } } });

            yield { codec: "avc1.640028", data: Buffer.from([ 1, 2, 3 ]), description: STREAM_DESCRIPTION, type: "init" };
          },
          [Symbol.asyncDispose]: (): Promise<void> => Promise.resolve(),
          stats: { delivered: 1, discarded: 0, lastSegmentAt: 0, peakQueueDepth: 0, queueDepth: 0 }
        }),
        modelKey: "camera",
        name: "Cam"
      };

      // The camera stub above covers only what watchLivestream.run reads, so the return value is cast directly to the nominal ProtectClient type at
      // this boundary, the same structural-fake-to-nominal coercion makeFakeClient documents for its own cast.
      return { camera: (token: string) => (token === "c1") ? camera : undefined, cameras: [camera], chimes: [], fobs: [], lights: [], relays: [], sensors: [],
        viewers: [], [Symbol.asyncDispose]: (): Promise<void> => Promise.resolve() } as unknown as ProtectClient;
    };

    // Capture process.stderr (the dedicated diagnostics sink, distinct from the command's stdout Output) for the duration of one run.
    const run = async (args: string[]): Promise<{ stderr: string; stdout: string }> => {

      const errChunks: string[] = [];
      const realWrite = process.stderr.write.bind(process.stderr);
      const capture = (chunk: string | Uint8Array): boolean => (errChunks.push((typeof chunk === "string") ? chunk : Buffer.from(chunk).toString()), true);

      process.stderr.write = capture;

      try {

        const { ctx, stdout } = makeCommandContext({ args, client: makeClient() });

        await watchLivestream.run(ctx);

        return { stderr: errChunks.join(""), stdout: stdout() };
      } finally {

        process.stderr.write = realWrite;
      }
    };

    // With --diagnostics, the published codec-change event is rendered to stderr (JSON, honoring --json) and never pollutes the stdout NDJSON metadata stream. The
    // event's inits render their bytes as a length, while the init record on stdout carries the stream's description and no bytes at all.
    const withDiag = await run([ "c1", "--diagnostics", "--json", "--count", "1" ]);

    assert.match(withDiag.stderr, /unifi-protect:livestream:codec:changed/);
    assert.match(withDiag.stderr, /hev1\.1\.6\.L150\.90/);
    assert.match(withDiag.stderr, /"data":"<3 bytes>"/);
    assert.match(withDiag.stderr, /"data":"<2 bytes>"/);
    assert.doesNotMatch(withDiag.stdout, /unifi-protect:livestream/);
    assert.deepEqual((JSON.parse(withDiag.stdout) as { description: unknown }).description, STREAM_DESCRIPTION);

    // Without the flag, no feed is subscribed, so the same published event reaches neither stream.
    const withoutDiag = await run([ "c1", "--json", "--count", "1" ]);

    assert.doesNotMatch(withoutDiag.stderr, /unifi-protect:livestream/);
  });

  test("--json emits the per-segment metadata for a media segment", async () => {

    // A camera whose stream yields a single media segment, carrying the stats segmentMeta reads. The subscription exposes `stats`, which the basic fake camera omits.
    const camera = {

      id: "c1",
      livestream: (): AsyncIterable<Segment> & AsyncDisposable & { stats: LivestreamSubscriptionStats } => ({

        async *[Symbol.asyncIterator](): AsyncGenerator<Segment> {

          yield { data: Buffer.from([ 4, 5, 6 ]), mdat: Buffer.alloc(0), moof: Buffer.alloc(0), timestamps: [ 10, 20 ], type: "media" };
        },
        [Symbol.asyncDispose]: (): Promise<void> => Promise.resolve(),
        stats: { delivered: 1, discarded: 0, lastSegmentAt: 0, peakQueueDepth: 0, queueDepth: 0 }
      }),
      modelKey: "camera",
      name: "Cam"
    };

    // The camera stub above covers only what watchLivestream.run reads, so the client wrapping it is cast directly to the nominal ProtectClient type
    // at this boundary, the same structural-fake-to-nominal coercion makeFakeClient documents for its own cast.
    const client = { camera: (token: string) => (token === "c1") ? camera : undefined, cameras: [camera], chimes: [], fobs: [], lights: [], relays: [], sensors: [],
      viewers: [], [Symbol.asyncDispose]: (): Promise<void> => Promise.resolve() } as unknown as ProtectClient;
    const { ctx, stdout } = makeCommandContext({ args: [ "c1", "--json", "--count", "1" ], client });

    await watchLivestream.run(ctx);

    const meta = JSON.parse(stdout()) as { bytes: number; delivered: number; queueDepth: number; timestamps: number[] | null; type: string };

    assert.equal(meta.type, "media");
    assert.equal(meta.bytes, 3);
    assert.equal(meta.delivered, 1);
    assert.equal(meta.queueDepth, 0);
    assert.deepEqual(meta.timestamps, [ 10, 20 ]);
  });

  test("a missing camera target is a usage error", async () => {

    const { client } = makeFakeClient();
    const { ctx } = makeCommandContext({ args: [], client });

    await assert.rejects(watchLivestream.run(ctx), { constructor: CliError, exitCode: 2 });
  });

  test("--channel and --lens are mutually exclusive", async () => {

    const { client } = makeFakeClient();
    const { ctx } = makeCommandContext({ args: [ "c1", "--channel", "0", "--lens", "1" ], client });

    // The guard runs before the client is opened, so no camera fixture is needed to exercise it.
    await assert.rejects(watchLivestream.run(ctx), { constructor: CliError, exitCode: 2 });
  });

  test("--lens opens the stream on that lens rather than on a channel", async () => {

    // --json with no scripted segments keeps the run off the real stdout and away from the subscription stats the basic fake camera leaves out.
    const { calls, client } = makeFakeClient({ cameras: [{ id: "c1", name: "Front Door" }] });
    const { ctx } = makeCommandContext({ args: [ "c1", "--lens", "1", "--json" ], client });

    await watchLivestream.run(ctx);

    assert.deepEqual(calls.livestreams.map((call) => [ call.camera, call.opts.source ]), [[ "c1", { lens: 1, type: "lens" } ]]);
  });

  test("--route opens the stream on that route", async () => {

    // --json with no scripted segments keeps the run off the real stdout and away from the subscription stats the basic fake camera leaves out.
    const { calls, client } = makeFakeClient({ cameras: [{ id: "c1", name: "Front Door" }] });
    const { ctx } = makeCommandContext({ args: [ "c1", "--route", "direct", "--json" ], client });

    await watchLivestream.run(ctx);

    assert.deepEqual(calls.livestreams.map((call) => [ call.camera, call.opts.route ]), [[ "c1", "direct" ]]);
  });

  test("no --route leaves the route out of the stream's options, so the library's default applies", async () => {

    const { calls, client } = makeFakeClient({ cameras: [{ id: "c1", name: "Front Door" }] });
    const { ctx } = makeCommandContext({ args: [ "c1", "--json" ], client });

    await watchLivestream.run(ctx);

    assert.equal(calls.livestreams.length, 1);
    assert.equal(Object.hasOwn(present(calls.livestreams[0], "the one livestream opened").opts, "route"), false);
  });

  test("an unknown --route is a usage error before the client opens", async () => {

    const { client } = makeFakeClient({ cameras: [{ id: "c1", name: "Front Door" }] });
    const { ctx } = makeCommandContext({ args: [ "c1", "--route", "nope" ], client });

    let opened = false;

    ctx.openClient = (): Promise<ProtectClient> => {

      opened = true;

      return Promise.resolve(client);
    };

    await assert.rejects(watchLivestream.run(ctx), { constructor: CliError, exitCode: 2,
      message: "The --route value must be one of direct, preferDirect, proxied, but received \"nope\"." });
    assert.equal(opened, false);
  });

  test("--audio, --upstream and --output reach the library as typed, and each is left out of the stream's options when unset", async () => {

    // --json with no scripted segments keeps the run off the real stdout and away from the subscription stats the basic fake camera leaves out.
    const { calls, client } = makeFakeClient({ cameras: [{ id: "c1", name: "Front Door" }] });

    await watchLivestream.run(makeCommandContext({ args: [ "c1", "--audio", "opus", "--upstream", "ubv", "--output", "segments", "--json" ], client }).ctx);
    await watchLivestream.run(makeCommandContext({ args: [ "c1", "--json" ], client }).ctx);

    const [ named, unset ] = calls.livestreams.map((call) => call.opts);

    assert.deepEqual([ named?.audio, named?.upstream, named?.output ], [ "opus", "ubv", "segments" ]);
    assert.deepEqual([ "audio", "output", "upstream" ].filter((option) => Object.hasOwn(present(unset, "the run naming no flag"), option)), []);
  });

  test("an unknown --audio, --upstream or --output is a usage error before the client opens", async () => {

    for(const [ flag, value, choices ] of [ [ "--audio", "mp3", "aac, opus" ], [ "--upstream", "fmp4", "ubv" ], [ "--output", "bytes", "frames, segments" ] ] as const) {

      const { client } = makeFakeClient({ cameras: [{ id: "c1", name: "Front Door" }] });
      const { ctx } = makeCommandContext({ args: [ "c1", flag, value ], client });

      let opened = false;

      ctx.openClient = (): Promise<ProtectClient> => {

        opened = true;

        return Promise.resolve(client);
      };

      // eslint-disable-next-line no-await-in-loop
      await assert.rejects(watchLivestream.run(ctx), { constructor: CliError, exitCode: 2,
        message: "The " + flag + " value must be one of " + choices + ", but received \"" + value + "\"." });
      assert.equal(opened, false, flag);
    }
  });

  // Frames as a UBV stream carries them, each with its payload, its rate and its timestamp: a video keyframe, an audio frame, and a video frame that is not a
  // keyframe and carries the discontinuity marker the pool sets on the first frame after a gap.
  const FRAMES: LivestreamFrame[] = [

    { codec: "h264", data: Buffer.from([ 1, 2, 3 ]), keyframe: true, kind: "video", rate: 90000, timestamp: 0 },
    { codec: "aac", data: Buffer.from([ 4, 5 ]), kind: "audio", rate: 48000, timestamp: 960 },
    { codec: "h264", data: Buffer.from([ 6, 7, 8, 9 ]), discontinuity: true, keyframe: false, kind: "video", rate: 90000, timestamp: 3600 }
  ];

  test("--output frames prints a line per frame, to a pipe as to a terminal, and closes with the frame count and bytes", async () => {

    // Run the frames output with stdout a terminal or a pipe, reading the command's lines with the time each opens with cut away.
    const run = async (isTTY: boolean): Promise<string[]> => {

      const { calls, client } = makeFakeClient({ cameras: [{ frames: FRAMES, id: "c1", name: "Cam" }] });
      const { ctx, stdout } = makeCommandContext({ args: [ "c1", "--output", "frames" ], client });
      const savedTTY = process.stdout.isTTY;

      try {

        process.stdout.isTTY = isTTY;

        await watchLivestream.run(ctx);
      } finally {

        process.stdout.isTTY = savedTTY;
      }

      assert.equal(present(calls.livestreams[0], "the one livestream opened").opts.output, "frames");

      return stdout().split("\n").filter((line) => line.length > 0).map((line) => line.replace(/^\d{2}:\d{2}:\d{2}\.\d{3} {2}/, ""));
    };

    const expected = [ "video  h264  3 B  ts=0  key", "audio  aac  2 B  ts=960", "video  h264  4 B  ts=3600", "Received 3 frame(s), 9 B." ];

    assert.deepEqual(await run(true), expected);
    assert.deepEqual(await run(false), expected);
  });

  test("--output frames --json prints one JSON object per frame, and --count stops at that many frames", async () => {

    const { client } = makeFakeClient({ cameras: [{ frames: FRAMES, id: "c1", name: "Cam" }] });
    const { ctx, stdout } = makeCommandContext({ args: [ "c1", "--output", "frames", "--json", "--count", "1" ], client });

    await watchLivestream.run(ctx);

    assert.deepEqual(stdout().split("\n").filter((line) => line.length > 0).map((line) => JSON.parse(line) as unknown),
      [{ bytes: 3, codec: "h264", keyframe: true, kind: "video", rate: 90000, timestamp: 0 }]);
  });

  test("--output frames --json carries a video frame's keyframe flag, set or not, and a frame's discontinuity", async () => {

    const { client } = makeFakeClient({ cameras: [{ frames: FRAMES, id: "c1", name: "Cam" }] });
    const { ctx, stdout } = makeCommandContext({ args: [ "c1", "--output", "frames", "--json" ], client });

    await watchLivestream.run(ctx);

    assert.deepEqual(stdout().split("\n").filter((line) => line.length > 0).map((line) => JSON.parse(line) as unknown), [
      { bytes: 3, codec: "h264", keyframe: true, kind: "video", rate: 90000, timestamp: 0 },
      { bytes: 2, codec: "aac", kind: "audio", rate: 48000, timestamp: 960 },
      { bytes: 4, codec: "h264", discontinuity: true, keyframe: false, kind: "video", rate: 90000, timestamp: 3600 }
    ]);
  });

  test("--output frames refuses --out before the client opens", async () => {

    const { client } = makeFakeClient({ cameras: [{ frames: FRAMES, id: "c1", name: "Cam" }] });
    const { ctx } = makeCommandContext({ args: [ "c1", "--output", "frames", "--out", "clip.mp4" ], client });

    let opened = false;

    ctx.openClient = (): Promise<ProtectClient> => {

      opened = true;

      return Promise.resolve(client);
    };

    await assert.rejects(watchLivestream.run(ctx), { constructor: CliError, exitCode: 2,
      message: "The --out option writes fMP4 bytes, which --output frames does not produce." });
    assert.equal(opened, false);
  });

  test("pipes the concatenated segment bytes to stdout, keeping the summary off it", async () => {

    const { client } = makeFakeClient({ cameras: [{ id: "c1", name: "Cam", segments: [

      { codec: "avc1", data: Buffer.from([ 1, 2, 3 ]), description: { tracks: [] }, type: "init" },
      { data: Buffer.from([ 4, 5, 6 ]), mdat: Buffer.alloc(0), moof: Buffer.alloc(0), type: "media" }
    ] }] });
    const { ctx, stdout } = makeCommandContext({ args: ["c1"], client });

    // With no --out/--json and a non-TTY stdout, bytes go to process.stdout and the closing summary is diverted to a stderr Output. We capture stdout and force
    // isTTY off.
    const outChunks: Buffer[] = [];
    const savedTTY = process.stdout.isTTY;
    const realStdout = process.stdout.write.bind(process.stdout);

    try {

      process.stdout.isTTY = false;
      process.stdout.write = (chunk: string | Uint8Array): boolean => (outChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)), true);

      await watchLivestream.run(ctx);
    } finally {

      process.stdout.write = realStdout;
      process.stdout.isTTY = savedTTY;
    }

    // The byte stream is exactly the concatenated segment data, and the command's own Output captured nothing - the summary went to the stderr sink, not stdout.
    assert.deepEqual([...Buffer.concat(outChunks)], [ 1, 2, 3, 4, 5, 6 ]);
    assert.equal(stdout(), "");
  });

  test("the default TTY summary lists the init, codec, media, and queue stats", async () => {

    const camera = {

      id: "c1",
      livestream: (): AsyncIterable<Segment> & AsyncDisposable & { stats: LivestreamSubscriptionStats } => ({

        async *[Symbol.asyncIterator](): AsyncGenerator<Segment> {

          yield { codec: "avc1", data: Buffer.from([ 1, 2, 3 ]), description: STREAM_DESCRIPTION, type: "init" };
          yield { data: Buffer.from([ 4, 5, 6 ]), mdat: Buffer.alloc(0), moof: Buffer.alloc(0), type: "media" };
        },
        [Symbol.asyncDispose]: (): Promise<void> => Promise.resolve(),
        stats: { delivered: 2, discarded: 0, lastSegmentAt: 0, peakQueueDepth: 0, queueDepth: 0 }
      }),
      modelKey: "camera",
      name: "Cam"
    };

    // The camera stub above covers only what watchLivestream.run reads, so the client wrapping it is cast directly to the nominal ProtectClient type
    // at this boundary, the same structural-fake-to-nominal coercion makeFakeClient documents for its own cast.
    const client = { camera: (token: string) => (token === "c1") ? camera : undefined, cameras: [camera], chimes: [], fobs: [], lights: [], relays: [], sensors: [],
      viewers: [], [Symbol.asyncDispose]: (): Promise<void> => Promise.resolve() } as unknown as ProtectClient;
    const { ctx, stdout } = makeCommandContext({ args: ["c1"], client });

    // An interactive stdout selects the per-segment summary mode (no bytes, no NDJSON), written to the command's own Output.
    const savedTTY = process.stdout.isTTY;

    try {

      process.stdout.isTTY = true;

      await watchLivestream.run(ctx);
    } finally {

      process.stdout.isTTY = savedTTY;
    }

    const out = stdout();

    assert.match(out, /init/);
    assert.match(out, /avc1 {2}h264 1920x1080 L40, aac 16000 Hz mono/);
    assert.match(out, /media/);
    assert.match(out, /q=0 peak=0/);
    assert.match(out, /Received 2 segment\(s\)/);
  });
});

describe("update", () => {

  test("--dry-run previews the patch without contacting the controller", async () => {

    const { calls, client } = makeFakeClient({ lights: [{ id: "l1", name: "Porch" }] });
    const { ctx, stdout } = makeCommandContext({ args: [ "Porch", "--patch", "{\"name\":\"Front Porch\"}", "--dry-run" ], client });

    await update.run(ctx);

    assert.match(stdout(), /Dry run/);
    assert.equal(calls.updates.length, 0, "a dry run must not PATCH");
  });

  test("applies the patch through the device's write-through update", async () => {

    const { calls, client } = makeFakeClient({ lights: [{ id: "l1", name: "Porch" }] });
    const { ctx } = makeCommandContext({ args: [ "Porch", "--patch", "{\"name\":\"Front Porch\"}" ], client });

    await update.run(ctx);

    assert.equal(calls.updates.length, 1);
    assert.deepEqual(calls.updates[0], { id: "l1", patch: { name: "Front Porch" } });
  });

  test("rejects a non-object or malformed patch", async () => {

    const { client } = makeFakeClient({ lights: [{ id: "l1", name: "Porch" }] });
    const bad = makeCommandContext({ args: [ "Porch", "--patch", "not json" ], client });
    const array = makeCommandContext({ args: [ "Porch", "--patch", "[1,2]" ], client });

    await assert.rejects(update.run(bad.ctx), { constructor: CliError, exitCode: 2, message: /is not valid JSON/ });
    await assert.rejects(update.run(array.ctx), { constructor: CliError, exitCode: 2, message: /must be a JSON object/ });
  });

  test("a missing device target is a usage error", async () => {

    const { client } = makeFakeClient();
    const { ctx } = makeCommandContext({ args: [ "--patch", "{}" ], client });

    await assert.rejects(update.run(ctx), { constructor: CliError, exitCode: 2 });
  });

  test("a target that matches no device is a usage error, and nothing is patched", async () => {

    const { calls, client } = makeFakeClient({ lights: [{ id: "l1", name: "Porch" }] });
    const { ctx } = makeCommandContext({ args: [ "Back Yard", "--patch", "{\"name\":\"Front Porch\"}" ], client });

    await assert.rejects(update.run(ctx), { constructor: CliError, exitCode: 2, message: /No device matches "Back Yard" by id or name/ });
    assert.equal(calls.updates.length, 0, "an unresolved target must not PATCH");
  });

  test("a missing --patch is a usage error", async () => {

    const { client } = makeFakeClient({ lights: [{ id: "l1", name: "Porch" }] });
    const { ctx } = makeCommandContext({ args: ["Porch"], client });

    await assert.rejects(update.run(ctx), { constructor: CliError, exitCode: 2, message: /via --patch/ });
  });
});

describe("reboot", () => {

  test("nvr reboots the controller via client.reboot", async () => {

    const { calls, client } = makeFakeClient();
    const { ctx, stdout } = makeCommandContext({ args: ["nvr"], client });

    await reboot.run(ctx);

    assert.deepEqual(calls.reboots, ["nvr"]);
    assert.match(stdout(), /Rebooting the UniFi Protect controller/);
  });

  test("controller is a second spelling of nvr and reboots the controller", async () => {

    const { calls, client } = makeFakeClient();
    const { ctx, stdout } = makeCommandContext({ args: ["controller"], client });

    await reboot.run(ctx);

    assert.deepEqual(calls.reboots, ["nvr"]);
    assert.match(stdout(), /Rebooting the UniFi Protect controller/);
  });

  test("a device target reboots that device", async () => {

    const { calls, client } = makeFakeClient({ cameras: [{ id: "c1", name: "Front Door" }] });
    const { ctx } = makeCommandContext({ args: ["Front Door"], client });

    await reboot.run(ctx);

    assert.deepEqual(calls.reboots, ["c1"]);
  });

  test("a missing target is a usage error", async () => {

    const { client } = makeFakeClient();
    const { ctx } = makeCommandContext({ args: [], client });

    await assert.rejects(reboot.run(ctx), { constructor: CliError, exitCode: 2 });
  });

  test("a category reboots every online device of that class and skips offline ones", async () => {

    const { calls, client } = makeFakeClient({ cameras: [ { id: "c1", name: "A" }, { id: "c2", name: "B", online: false }, { id: "c3", name: "C" } ] });
    const { ctx, stdout } = makeCommandContext({ args: ["cameras"], client });

    await reboot.run(ctx);

    assert.deepEqual(calls.reboots, [ "c1", "c3" ], "the two online cameras rebooted; the offline one was skipped");
    assert.match(stdout(), /skipped \(offline\)/);
    assert.match(stdout(), /Rebooted 2 cameras\./);
  });

  test("device-first resolution: a device named like a category reboots that device, not the class", async () => {

    const { calls, client } = makeFakeClient({ cameras: [ { id: "x1", name: "cameras" }, { id: "x2", name: "Other" } ] });
    const { ctx, stdout } = makeCommandContext({ args: ["cameras"], client });

    await reboot.run(ctx);

    assert.deepEqual(calls.reboots, ["x1"], "the device named \"cameras\" rebooted; the class was not bulk-rebooted");
    assert.match(stdout(), /Rebooting camera "cameras"/);
  });

  test("a category reboot continues past a failure, reports its whole cause chain, and exits non-zero", async () => {

    const { calls, client } = makeFakeClient({ cameras: [ { id: "c1", name: "A" }, { id: "c2", name: "B", rebootFails: true }, { id: "c3", name: "C" } ] });
    const { ctx, stdout } = makeCommandContext({ args: ["cameras"], client });
    const failing = present(client.camera("c2"), "the camera whose reboot fails");
    const fakeReboot = failing.reboot.bind(failing);

    // The fake fails this camera's reboot with a plain error of its own; wrapping it as the request path wraps a controller's answer gives the failure a cause chain.
    Object.assign(failing, { reboot: async (opts?: { signal?: AbortSignal }): Promise<void> => {

      try {

        await fakeReboot(opts);
      } catch(cause) {

        throw new ProtectRequestError("The UniFi Protect controller rejected the reboot request.", { cause, statusCode: 500 });
      }
    } });

    // The whole run still throws (non-zero exit), but the healthy devices were rebooted - the failure did not abort the loop.
    await assert.rejects(reboot.run(ctx), { constructor: CliError, exitCode: 1 });

    assert.deepEqual(calls.reboots, [ "c1", "c3" ], "the failing camera is absent; the other two rebooted despite it");
    assert.ok(stdout().includes("B (c2) - failed: The UniFi Protect controller rejected the reboot request: simulated reboot failure"),
      "the failure names the cause below the library's sentence");
  });

  test("a token matching neither a device nor a category is a usage error", async () => {

    const { client } = makeFakeClient({ cameras: [{ id: "c1", name: "Front Door" }] });
    const { ctx } = makeCommandContext({ args: ["bogus"], client });

    await assert.rejects(reboot.run(ctx), { constructor: CliError, exitCode: 2 });
  });

  test("an empty device class reports there is nothing to reboot", async () => {

    const { calls, client } = makeFakeClient();
    const { ctx, stdout } = makeCommandContext({ args: ["sensors"], client });

    await reboot.run(ctx);

    assert.match(stdout(), /No sensors to reboot/);
    assert.deepEqual(calls.reboots, [], "an empty class issues no reboots");
  });

  test("an ambiguous device name is a usage error naming the conflict count", async () => {

    const { client } = makeFakeClient({ cameras: [ { id: "c1", name: "Dup" }, { id: "c2", name: "Dup" } ] });
    const { ctx } = makeCommandContext({ args: ["Dup"], client });

    await assert.rejects(reboot.run(ctx), { constructor: CliError, exitCode: 2, message: /matches 2 devices by name/ });
  });

  test("a ProtectAbortedError from a device halts the bulk run rather than being counted as a failure", async () => {

    // A category whose single online camera's reboot rejects with ProtectAbortedError - the Ctrl-C surfacing the bulk loop must rethrow rather than swallow-and-continue.
    const camera = { id: "c1", isOnline: true, modelKey: "camera", name: "Cam", reboot: (): Promise<void> => Promise.reject(new ProtectAbortedError("aborted")) };

    // The camera stub above covers only what reboot.run reads for this bulk-loop path, so the client wrapping it is cast directly to the nominal
    // ProtectClient type at this boundary, the same structural-fake-to-nominal coercion makeFakeClient documents for its own cast.
    const client = { camera: (token: string) => (token === "c1") ? camera : undefined, cameras: [camera], chimes: [], controllerName: "NVR", fobs: [], lights: [],
      reboot: (): Promise<void> => Promise.resolve(), relays: [], sensors: [], state: { snapshot: (): Record<string, unknown> => ({ nvr: { name: "NVR" } }) },
      viewers: [], [Symbol.asyncDispose]: (): Promise<void> => Promise.resolve() } as unknown as ProtectClient;
    const { ctx } = makeCommandContext({ args: ["cameras"], client });

    await assert.rejects(reboot.run(ctx), ProtectAbortedError);
  });

  test("an already-aborted signal breaks the bulk loop before any reboot is issued", async () => {

    const { calls, client } = makeFakeClient({ cameras: [ { id: "c1", name: "A" }, { id: "c2", name: "B" } ] });
    const { ctx, stdout } = makeCommandContext({ args: ["cameras"], client, signal: AbortSignal.abort() });

    await reboot.run(ctx);

    assert.deepEqual(calls.reboots, [], "the aborted signal breaks the loop on the first iteration, so nothing reboots");
    assert.match(stdout(), /Rebooted 0 cameras/);
  });
});

describe("command help paths", () => {

  // Every command short-circuits on --help before connecting (or, for the file-reading commands, before reading a byte), so these need no fake behavior - just the usage
  // banner. This table is the home for --help-path coverage: each command and device group gets a row rather than a duplicate inline per-command test. The one
  // exception is the top-level `watch` group, whose usage is read by its no-subcommand row in the subcommand-groups table, which also reads the subcommand listing.
  const cases: [ string, CommandSpec, RegExp ][] = [

    [ "camera (group)", camera, /Usage: ufp camera <subcommand>/ ],
    [ "camera flashlight", cameraFlashlight, /Usage: ufp camera flashlight/ ],
    [ "camera snapshot", cameraSnapshot, /Usage: ufp camera snapshot/ ],
    [ "camera talkback", cameraTalkback, /Usage: ufp camera talkback/ ],
    [ "camera unlock", cameraUnlock, /Usage: ufp camera unlock/ ],
    [ "capture", capture, /Usage: ufp capture/ ],
    [ "chime (group)", chime, /Usage: ufp chime <subcommand>/ ],
    [ "chime play-buzzer", chimePlayBuzzer, /Usage: ufp chime play-buzzer/ ],
    [ "chime play-speaker", chimePlaySpeaker, /Usage: ufp chime play-speaker/ ],
    [ "decode", decode, /Usage: ufp decode/ ],
    [ "diagnostics", diagnostics, /Usage: ufp diagnostics/ ],
    [ "doctor", doctor, /Usage: ufp doctor/ ],
    [ "info", info, /Usage: ufp info/ ],
    [ "reboot", reboot, /Usage: ufp reboot/ ],
    [ "relay (group)", relay, /Usage: ufp relay <subcommand>/ ],
    [ "relay toggle", relayToggle, /Usage: ufp relay toggle/ ],
    [ "update", update, /Usage: ufp update/ ],
    [ "watch events", watchEvents, /Usage: ufp watch events/ ],
    [ "watch livestream", watchLivestream, /Usage: ufp watch livestream/ ],
    [ "watch raw", watchRaw, /Usage: ufp watch raw/ ],
    [ "watch state", watchState, /Usage: ufp watch state/ ]
  ];

  for(const [ name, command, pattern ] of cases) {

    test(name + " --help prints usage", async () => {

      const { client } = makeFakeClient();
      const { ctx, stdout } = makeCommandContext({ args: ["--help"], client });

      await command.run(ctx);

      assert.match(stdout(), pattern);
    });
  }
});

describe("commands that take no target", () => {

  // Each of these reads its flags alone, so a stray word is a usage mistake rather than input: the parser refuses it, which the entry point renders at exit 2,
  // and the refusal comes before any client is opened. Capture, the other such command, has its row beside its own fixtures.
  const cases: [ string, CommandSpec ][] = [

    [ "diagnostics", diagnostics ],
    [ "doctor", doctor ],
    [ "watch events", watchEvents ],
    [ "watch raw", watchRaw ]
  ];

  for(const [ name, command ] of cases) {

    test(name + " refuses a stray positional before opening a client", async () => {

      const { calls, client } = makeFakeClient();
      const { ctx } = makeCommandContext({ args: ["stray"], client });

      await assert.rejects(command.run(ctx), { code: /^ERR_PARSE_ARGS/ });
      assert.equal(calls.disposed, 0, "no client was opened, so none was disposed");
    });
  }
});

describe("subcommand groups", () => {

  // Each group's usage and unknown-subcommand rows read from one table. The usage patterns are the group's banner and, where the group prints one, the line only it
  // carries: camera's cross-reference to the livestream operation under watch, and the summary watch lists for its raw subcommand, which is this suite's one read of
  // that registration. The unknown pattern is the group's whole subcommand list, so the diagnostic is read naming every subcommand the group dispatches.
  const groups: [ string, CommandSpec, RegExp[], RegExp ][] = [

    [ "camera", camera, [ /Usage: ufp camera <subcommand>/, /See also: ufp watch livestream <camera>/ ], /Expected one of: flashlight, snapshot, talkback, unlock\./ ],
    [ "chime", chime, [/Usage: ufp chime <subcommand>/], /Expected one of: play-buzzer, play-speaker\./ ],
    [ "relay", relay, [/Usage: ufp relay <subcommand>/], /Expected one of: toggle\./ ],
    [ "watch", watch, [ /Usage: ufp watch <subcommand>/, /protocol-capture surface/ ], /Expected one of: events, livestream, raw, state\./ ]
  ];

  for(const [ name, spec, usage, unknown ] of groups) {

    test(name + " with no subcommand prints the group usage", async () => {

      const { client } = makeFakeClient();
      const { ctx, stdout } = makeCommandContext({ args: [], client });

      await spec.run(ctx);

      const out = stdout();

      for(const pattern of usage) {

        assert.match(out, pattern);
      }
    });

    test(name + " rejects an unknown subcommand as a usage error naming every subcommand", async () => {

      const { client } = makeFakeClient();
      const { ctx } = makeCommandContext({ args: ["bogus"], client });

      await assert.rejects(spec.run(ctx), { constructor: CliError, exitCode: 2, message: unknown });
    });
  }

  test("a subcommand named like an inherited object property is reported as unknown", async () => {

    // Every object inherits a constructor, so a group that looked its table up without asking for an own entry would take that function for a command and fail on it
    // with a TypeError rather than a usage error.
    const { client } = makeFakeClient();
    const { ctx } = makeCommandContext({ args: ["constructor"], client });

    await assert.rejects(camera.run(ctx), { constructor: CliError, exitCode: 2, message: /Unknown camera subcommand "constructor"/ });
  });

  test("camera dispatches a known subcommand, forwarding the remaining args to it", async () => {

    const { calls, client } = makeFakeClient({ cameras: [{ id: "c1", name: "Front Door" }] });
    const { ctx } = makeCommandContext({ args: [ "unlock", "Front Door" ], client });

    await camera.run(ctx);

    assert.deepEqual(calls.unlocks, ["c1"], "the forwarded camera unlock subcommand invoked the method");
  });

  test("chime dispatches a known subcommand, forwarding the remaining args to it", async () => {

    const { calls, client } = makeFakeClient({ chimes: [{ id: "ch1", name: "Hallway" }] });
    const { ctx } = makeCommandContext({ args: [ "play-buzzer", "Hallway" ], client });

    await chime.run(ctx);

    assert.deepEqual(calls.playBuzzers, ["ch1"], "the forwarded chime play-buzzer subcommand invoked the method");
  });

  test("relay dispatches a known subcommand, forwarding the remaining args to it", async () => {

    const { calls, client } = makeFakeClient({ relays: [{ id: "r1", name: "Garage", outputs: [{ id: 3, state: "off" }] }] });
    const { ctx } = makeCommandContext({ args: [ "toggle", "Garage" ], client });

    await relay.run(ctx);

    assert.deepEqual(calls.toggles, [{ outputId: 3, relay: "r1" }], "the forwarded relay toggle subcommand invoked the method");
  });

  test("watch dispatches a known subcommand, forwarding the remaining args to it", async () => {

    const { client } = makeFakeClient({ cameras: [{ id: "c1", name: "Cam" }], observations: 1 });
    const { ctx, stdout } = makeCommandContext({ args: [ "state", "cameras", "--json" ], client });

    await watch.run(ctx);

    // The watch state subcommand takes its target from its first positional, so the one change it prints shows it received exactly the arguments after its own
    // name: with none forwarded it has no target, and with its own name forwarded too "state" becomes the target.
    assert.deepEqual(JSON.parse(stdout()), { count: 1, devices: [{ id: "c1", name: "Cam", state: "CONNECTED" }], selector: "cameras" },
      "the forwarded watch state subcommand observed the cameras category");
  });
});

describe("camera unlock", () => {

  test("invokes only unlock, recording the camera, and touches no sibling method", async () => {

    const { calls, client } = makeFakeClient({ cameras: [{ id: "c1", name: "Front Door" }] });
    const { ctx, stdout } = makeCommandContext({ args: ["Front Door"], client });

    await cameraUnlock.run(ctx);

    // The verb hit exactly its own method. The sibling buckets prove no other special-endpoint action fired - the exactly-one-method control.
    assert.deepEqual(calls.unlocks, ["c1"]);
    assert.deepEqual(calls.flashlights, []);
    assert.deepEqual(calls.toggles, []);
    assert.deepEqual(calls.playSpeakers, []);
    assert.deepEqual(calls.playBuzzers, []);
    assert.match(stdout(), /Unlocked Front Door\./);
  });

  test("a missing camera target is a usage error", async () => {

    const { client } = makeFakeClient();
    const { ctx } = makeCommandContext({ args: [], client });

    await assert.rejects(cameraUnlock.run(ctx), { constructor: CliError, exitCode: 2 });
  });

  test("a library capability error propagates unwrapped rather than being swallowed", async () => {

    // The camera's unlock throws ProtectUnsupportedError (the library's own capability guard). This proves the verb does not swallow or re-wrap that error - it lets it
    // propagate so the entry point renders it as a calm one-line message. It does NOT prove any CLI-side guarding; there is none, and the guard is tested in the library.
    const camera = { id: "c1", modelKey: "camera", name: "Front Door",
      unlock: (): Promise<void> => Promise.reject(new ProtectUnsupportedError("no lock", { feature: "supportUnlock" })) };

    // The camera stub above covers only what cameraUnlock.run reads, so the client wrapping it is cast directly to the nominal ProtectClient type at
    // this boundary, the same structural-fake-to-nominal coercion makeFakeClient documents for its own cast.
    const client = { camera: (token: string) => (token === "c1") ? camera : undefined, cameras: [camera], chimes: [], fobs: [], lights: [], relays: [], sensors: [],
      viewers: [], [Symbol.asyncDispose]: (): Promise<void> => Promise.resolve() } as unknown as ProtectClient;
    const { ctx } = makeCommandContext({ args: ["Front Door"], client });

    await assert.rejects(cameraUnlock.run(ctx), ProtectUnsupportedError);
  });
});

describe("camera flashlight", () => {

  test("invokes only turnOnFlashlight, recording the camera, and touches no sibling method", async () => {

    const { calls, client } = makeFakeClient({ cameras: [{ id: "c1", name: "Front Door" }] });
    const { ctx, stdout } = makeCommandContext({ args: ["Front Door"], client });

    await cameraFlashlight.run(ctx);

    assert.deepEqual(calls.flashlights, ["c1"]);
    assert.deepEqual(calls.unlocks, []);
    assert.deepEqual(calls.toggles, []);
    assert.deepEqual(calls.playSpeakers, []);
    assert.deepEqual(calls.playBuzzers, []);
    assert.match(stdout(), /Turned on Front Door's flashlight\./);
  });

  test("a missing camera target is a usage error", async () => {

    const { client } = makeFakeClient();
    const { ctx } = makeCommandContext({ args: [], client });

    await assert.rejects(cameraFlashlight.run(ctx), { constructor: CliError, exitCode: 2 });
  });
});

describe("relay toggle", () => {

  test("with an explicit output id toggles that id and touches no sibling method", async () => {

    const { calls, client } = makeFakeClient({ relays: [{ id: "r1", name: "Garage", outputs: [ { id: 0, state: "off" }, { id: 2, state: "on" } ] }] });
    const { ctx, stdout } = makeCommandContext({ args: [ "Garage", "2" ], client });

    await relayToggle.run(ctx);

    assert.deepEqual(calls.toggles, [{ outputId: 2, relay: "r1" }]);
    assert.deepEqual(calls.unlocks, []);
    assert.deepEqual(calls.flashlights, []);
    assert.match(stdout(), /Toggled output 2 on Garage\./);
  });

  test("an explicit output id of 0 toggles output 0", async () => {

    // An output id may legitimately be 0, so the command has to accept it as a target rather than refuse it as a non-positive value.
    const { calls, client } = makeFakeClient({ relays: [{ id: "r1", name: "Garage", outputs: [ { id: 0, state: "off" }, { id: 2, state: "on" } ] }] });
    const { ctx } = makeCommandContext({ args: [ "Garage", "0" ], client });

    await relayToggle.run(ctx);

    assert.deepEqual(calls.toggles, [{ outputId: 0, relay: "r1" }]);
  });

  test("a malformed output id is a usage error, surfaced before connecting", async () => {

    const { client } = makeFakeClient({ relays: [{ id: "r1", name: "Garage", outputs: [ { id: 0, state: "off" }, { id: 2, state: "on" } ] }] });
    const { ctx } = makeCommandContext({ args: [ "Garage", "two" ], client });

    ctx.openClient = (): Promise<ProtectClient> => Promise.reject(new ProtectAuthError("not authenticated", { statusCode: 401 }));

    // The opener rejects, so the output id's usage error surfacing in its place shows the id is parsed before a client is opened.
    await assert.rejects(relayToggle.run(ctx), { constructor: CliError, exitCode: 2, message: /output-id value must be/ });
  });

  test("with a single output and no id toggles that output's id (not its index)", async () => {

    // The sole output carries id 7; the command must toggle 7, not the array position 0 - the id-versus-index distinction the controller cares about.
    const { calls, client } = makeFakeClient({ relays: [{ id: "r1", name: "Garage", outputs: [{ id: 7, state: "off" }] }] });
    const { ctx } = makeCommandContext({ args: ["Garage"], client });

    await relayToggle.run(ctx);

    assert.deepEqual(calls.toggles, [{ outputId: 7, relay: "r1" }]);
  });

  test("with several outputs and no id is a usage error listing the ids and states", async () => {

    const { calls, client } = makeFakeClient({ relays: [{ id: "r1", name: "Garage", outputs: [ { id: 1, state: "off" }, { id: 2, state: "on" } ] }] });
    const { ctx } = makeCommandContext({ args: ["Garage"], client });

    await assert.rejects(relayToggle.run(ctx), (error: unknown): boolean => {

      assert.ok(error instanceof CliError, "the failure is a CLI error");
      assert.equal(error.exitCode, 2);
      assert.match(error.message, /1 \(off\)/);
      assert.match(error.message, /2 \(on\)/);

      return true;
    });
    assert.deepEqual(calls.toggles, [], "no output was toggled when the target was ambiguous");
  });

  test("with zero outputs and no id is a usage error rather than a call with no target", async () => {

    const { calls, client } = makeFakeClient({ relays: [{ id: "r1", name: "Garage", outputs: [] }] });
    const { ctx } = makeCommandContext({ args: ["Garage"], client });

    await assert.rejects(relayToggle.run(ctx), { constructor: CliError, exitCode: 2, message: /no outputs/ });
    assert.deepEqual(calls.toggles, [], "no toggle was attempted against a relay with no outputs");
  });

  test("a missing relay target is a usage error", async () => {

    const { client } = makeFakeClient();
    const { ctx } = makeCommandContext({ args: [], client });

    await assert.rejects(relayToggle.run(ctx), { constructor: CliError, exitCode: 2 });
  });
});

describe("chime play-speaker", () => {

  test("maps the flags into the play-speaker options and touches no sibling method", async () => {

    const { calls, client } = makeFakeClient({ chimes: [{ id: "ch1", name: "Hallway" }] });
    const { ctx, stdout } = makeCommandContext({ args: [ "Hallway", "--ringtone", "abc", "--volume", "80", "--repeat", "2" ], client });

    await chimePlaySpeaker.run(ctx);

    assert.equal(calls.playSpeakers.length, 1);
    assert.equal(calls.playSpeakers[0]?.chime, "ch1");
    assert.equal(calls.playSpeakers[0].opts.ringtoneId, "abc");
    assert.equal(calls.playSpeakers[0].opts.volume, 80);
    assert.equal(calls.playSpeakers[0].opts.repeatTimes, 2);
    assert.deepEqual(calls.playBuzzers, []);
    assert.deepEqual(calls.unlocks, []);
    assert.match(stdout(), /Played Hallway's speaker\./);
  });

  test("with no flags sends no ringtone, volume, or repeat, leaving the controller its defaults", async () => {

    const { calls, client } = makeFakeClient({ chimes: [{ id: "ch1", name: "Hallway" }] });
    const { ctx } = makeCommandContext({ args: ["Hallway"], client });

    await chimePlaySpeaker.run(ctx);

    // The options carry the signal alone: an absent flag leaves its key out rather than sending it as undefined, which is what leaves the controller its default.
    assert.deepEqual(Object.keys(calls.playSpeakers[0]?.opts ?? {}), ["signal"]);
  });

  test("--volume with --repeat sends the playback with no ringtone, leaving the controller its first built-in ringtone", async () => {

    const { calls, client } = makeFakeClient({ chimes: [{ id: "ch1", name: "Hallway" }] });
    const { ctx } = makeCommandContext({ args: [ "Hallway", "--volume", "80", "--repeat", "2" ], client });

    await chimePlaySpeaker.run(ctx);

    // An absent --ringtone leaves its key out rather than sending it as undefined, so the payload carries the playback alone.
    assert.deepEqual(Object.keys(calls.playSpeakers[0]?.opts ?? {}), [ "repeatTimes", "signal", "volume" ]);
  });

  // Each flag combination the controller refuses is a usage error. The chime exists, so a run that got past the check would play and be recorded.
  const refused: [ string, string[] ][] = [

    [ "--ringtone alone", [ "--ringtone", "abc" ] ],
    [ "--volume alone", [ "--volume", "80" ] ],
    [ "--repeat alone", [ "--repeat", "2" ] ],
    [ "--ringtone with --volume", [ "--ringtone", "abc", "--volume", "80" ] ]
  ];

  for(const [ name, flags ] of refused) {

    test(name + " is a usage error that plays nothing", async () => {

      const { calls, client } = makeFakeClient({ chimes: [{ id: "ch1", name: "Hallway" }] });
      const { ctx } = makeCommandContext({ args: [ "Hallway", ...flags ], client });

      await assert.rejects(chimePlaySpeaker.run(ctx), { constructor: CliError, exitCode: 2, message: /--volume and --repeat together/ });
      assert.deepEqual(calls.playSpeakers, []);
    });
  }

  test("a missing chime target is a usage error", async () => {

    const { client } = makeFakeClient();
    const { ctx } = makeCommandContext({ args: [], client });

    await assert.rejects(chimePlaySpeaker.run(ctx), { constructor: CliError, exitCode: 2 });
  });
});

describe("chime play-buzzer", () => {

  test("invokes only playBuzzer, recording the chime, and touches no sibling method", async () => {

    const { calls, client } = makeFakeClient({ chimes: [{ id: "ch1", name: "Hallway" }] });
    const { ctx, stdout } = makeCommandContext({ args: ["Hallway"], client });

    await chimePlayBuzzer.run(ctx);

    assert.deepEqual(calls.playBuzzers, ["ch1"]);
    assert.deepEqual(calls.playSpeakers, []);
    assert.deepEqual(calls.unlocks, []);
    assert.match(stdout(), /Played Hallway's buzzer\./);
  });

  test("a missing chime target is a usage error", async () => {

    const { client } = makeFakeClient();
    const { ctx } = makeCommandContext({ args: [], client });

    await assert.rejects(chimePlayBuzzer.run(ctx), { constructor: CliError, exitCode: 2 });
  });
});

describe("doctor", () => {

  // The fixture for a connected, healthy run: an authenticated admin, an online camera that snapshots and streams (init + media), and a scriptable event firehose. A
  // row may script the camera's stream per route, which replaces the healthy stream on that route alone.
  const healthyContext = (args: string[], routes?: FakeCameraSpec["routes"]): ReturnType<typeof makeCommandContext> => {

    const { client } = makeFakeClient({ authUser: { id: "u1", name: "admin" }, cameras: [{ id: "c1", name: "Cam", ...((routes !== undefined) && { routes }), segments: [

      { codec: "avc1", data: Buffer.from([1]), description: STREAM_DESCRIPTION, type: "init" },
      { data: Buffer.from([2]), mdat: Buffer.alloc(0), moof: Buffer.alloc(0), type: "media" }
    ] }], events: [{ at: 0, cameraId: "c1", eventId: "e1", kind: "motionDetected" }] });

    return makeCommandContext({ args, client });
  };

  test("a healthy controller passes its checks and exits zero", async () => {

    const { ctx, stdout } = healthyContext([]);
    const savedExit = process.exitCode;

    try {

      await doctor.run(ctx);

      const out = stdout();

      // Every subsystem is exercised against the fake; the diagnostics-channels check warns (nothing publishes), which is not a failure, so the run exits zero. The
      // livestream check prints what the stream is beside its codec label, and the connection-monitor check prints the connection's loss and reboot facts.
      assert.match(out, /PASS/);
      assert.match(out, /codec avc1 \(h264 1920x1080 L40, aac 16000 Hz mono\)/);
      assert.match(out, /Connection monitor {2}state=healthy, throttled=false, lost=false, rebooting=false/);
      assert.match(out, /\d+ passed, \d+ warnings, 0 failed\./);
      assert.equal(process.exitCode, 0);
    } finally {

      process.exitCode = savedExit;
    }
  });

  // Run doctor in --json over a context and read back its parsed results and the exit code it set, restoring the process's own exit code after.
  const runDoctor = async (context: ReturnType<typeof makeCommandContext>): Promise<{ exitCode: typeof process.exitCode;
    results: { detail?: string; name: string; status: string }[]; }> => {

    const savedExit = process.exitCode;

    try {

      await doctor.run(context.ctx);

      return { exitCode: process.exitCode, results: (JSON.parse(context.stdout()) as { results: { detail?: string; name: string; status: string }[] }).results };
    } finally {

      process.exitCode = savedExit;
    }
  };

  test("a healthy run passes the livestream pool on its proxied route and then on its direct route", async () => {

    const { exitCode, results } = await runDoctor(healthyContext(["--json"]));
    const livestream = results.filter((result) => result.name.startsWith("Livestream pool"));

    assert.deepEqual(livestream.map((result) => [ result.name, result.status ]),
      [ [ "Livestream pool (proxied route)", "pass" ], [ "Livestream pool (direct route)", "pass" ] ]);
    assert.equal(present(livestream[1], "the direct check").detail, "Cam: init=true, media=true, codec avc1 (h264 1920x1080 L40, aac 16000 Hz mono)");
    assert.equal(exitCode, 0);
  });

  test("a direct route whose stream ends on an error warns with its whole cause chain and exits zero", async () => {

    const failure = new ProtectNetworkError("The UniFi Protect livestream API connection failed.", { cause: new Error("connect ECONNREFUSED 10.0.0.1:7446") });
    const { exitCode, results } = await runDoctor(healthyContext(["--json"], { direct: failure }));
    const direct = present(results.find((result) => result.name === "Livestream pool (direct route)"), "the direct check");

    assert.equal(direct.status, "warn");
    assert.equal(direct.detail, "The UniFi Protect livestream API connection failed: connect ECONNREFUSED 10.0.0.1:7446");
    assert.equal(present(results.find((result) => result.name === "Livestream pool (proxied route)"), "the proxied check").status, "pass");
    assert.equal(exitCode, 0, "a direct route that does not answer never fails the run");
  });

  test("a direct route that delivers no media warns that the wait cannot tell a refused port from a silent stream", async () => {

    const { exitCode, results } = await runDoctor(healthyContext(["--json"], { direct: [] }));
    const direct = present(results.find((result) => result.name === "Livestream pool (direct route)"), "the direct check");

    assert.equal(direct.status, "warn");
    assert.equal(direct.detail, "Cam: no direct media within 12s; a refused or unreachable port retries until the establishment deadline");
    assert.equal(exitCode, 0);
  });

  // The Opus check's fixtures: an init whose audio track is Opus, one whose audio track is AAC, a media segment, and a camera with a working microphone that encodes
  // Opus, whose stream asking for Opus yields the script given.
  const OPUS_INIT: Segment = { codec: "avc1.640028,Opus", data: Buffer.from([1]), description: { tracks: [ { codec: "h264", height: 1080, id: 1, kind: "video",
    level: 40, profile: 100, width: 1920 }, { channels: 1, codec: "opus", id: 2, kind: "audio", sampleRate: 48000 } ] }, type: "init" };
  const AAC_INIT: Segment = { codec: "avc1", data: Buffer.from([1]), description: STREAM_DESCRIPTION, type: "init" };
  const MEDIA: Segment = { data: Buffer.from([2]), mdat: Buffer.alloc(0), moof: Buffer.alloc(0), type: "media" };
  const opusCamera = (id: string, name: string, opus: Error | Segment[]): FakeCameraSpec => ({ id, microphone: { audioCodecs: [ "aac", "opus" ], enabled: true },
    name, opus, segments: [ AAC_INIT, MEDIA ] });
  const opusCheck = (results: { detail?: string; name: string; status: string }[]): { detail?: string; name: string; status: string } => {

    return present(results.find((result) => result.name === "Livestream Opus over UBV (proxied route)"), "the Opus check");
  };

  // A connected, healthy run over the cameras given, as `healthyContext` builds one over its own camera, with the calls the run makes against its fake.
  const opusContext = (cameras: FakeCameraSpec[]): { calls: ReturnType<typeof makeFakeClient>["calls"]; context: ReturnType<typeof makeCommandContext> } => {

    const { calls, client } = makeFakeClient({ authUser: { id: "u1", name: "admin" }, cameras, events: [{ at: 0, cameraId: "c1", eventId: "e1",
      kind: "motionDetected" }] });

    return { calls, context: makeCommandContext({ args: ["--json"], client }) };
  };

  test("the Opus check passes on the first online camera that streams Opus, passing over one whose microphone is off", async () => {

    const muted: FakeCameraSpec = { ...opusCamera("c1", "Muted", [ OPUS_INIT, MEDIA ]), microphone: { audioCodecs: [ "aac", "opus" ], enabled: false } };
    const { calls, context } = opusContext([ muted, opusCamera("c2", "Porch", [ OPUS_INIT, MEDIA ]) ]);
    const { exitCode, results } = await runDoctor(context);
    const opus = opusCheck(results);

    assert.equal(opus.status, "pass");
    assert.equal(opus.detail, "Porch: init=true, media=true, codec avc1.640028,Opus (h264 1920x1080 L40, opus 48000 Hz mono)");
    assert.deepEqual(calls.livestreams.filter((call) => call.opts.audio === "opus").map((call) => [ call.camera, call.opts.route ]), [[ "c2", "proxied" ]]);
    assert.equal(exitCode, 0);
  });

  test("the Opus check warns on an init carrying no Opus and on a terminal with its cause chain, and the run exits zero", async () => {

    const aac = await runDoctor(opusContext([opusCamera("c1", "Cam", [ AAC_INIT, MEDIA ])]).context);

    assert.deepEqual([ opusCheck(aac.results).status, opusCheck(aac.results).detail ], [ "warn",
      "Cam: init=true, media=true, codec avc1 (h264 1920x1080 L40, aac 16000 Hz mono)" ]);
    assert.equal(aac.exitCode, 0);

    const terminal = new ProtectLivestreamAudioError("The UniFi Protect controller is streaming an audio codec other than the one the livestream asked for.");
    const ended = await runDoctor(opusContext([opusCamera("c1", "Cam", terminal)]).context);

    assert.deepEqual([ opusCheck(ended.results).status, opusCheck(ended.results).detail ], [ "warn", formatErrorChain(terminal) ]);
    assert.equal(ended.exitCode, 0);
  });

  test("the Opus check skips without an online camera that streams Opus, passing over one with no microphone, one muted, one with no Opus and one offline",
    async () => {

      const { calls, context } = opusContext([ { id: "c1", name: "Silent", segments: [ AAC_INIT, MEDIA ] },
        { ...opusCamera("c2", "Muted", [ OPUS_INIT, MEDIA ]), microphone: { audioCodecs: [ "aac", "opus" ], enabled: false } },
        { ...opusCamera("c3", "Aac", [ OPUS_INIT, MEDIA ]), microphone: { audioCodecs: ["aac"], enabled: true } },
        { ...opusCamera("c4", "Away", [ OPUS_INIT, MEDIA ]), online: false } ]);
      const { exitCode, results } = await runDoctor(context);

      assert.deepEqual([ opusCheck(results).status, opusCheck(results).detail ], [ "skip", "no online camera with an enabled microphone that encodes Opus" ]);
      assert.deepEqual(calls.livestreams.filter((call) => call.opts.audio === "opus"), []);
      assert.equal(exitCode, 0);
    });

  test("a connect failure fails fast with its whole cause chain, runs no later checks, and exits one", async () => {

    const { client } = makeFakeClient();
    const { ctx, stdout } = makeCommandContext({ args: [], client });

    ctx.openClient = (): Promise<ProtectClient> => Promise.reject(new ProtectNetworkError("The UniFi Protect controller could not be reached.",
      { cause: new Error("connect ECONNREFUSED 10.0.0.1:443") }));

    const savedExit = process.exitCode;

    try {

      await doctor.run(ctx);

      const out = stdout();

      assert.match(out, /FAIL/);
      assert.match(out, /Connect and authenticate/);
      assert.ok(out.includes("The UniFi Protect controller could not be reached: connect ECONNREFUSED 10.0.0.1:443"),
        "the failed check names the platform's own words below the library's sentence");
      assert.doesNotMatch(out, /State and bootstrap/, "the early return skips every later check");
      assert.doesNotMatch(out, /Livestream pool/);
      assert.equal(process.exitCode, 1);
    } finally {

      process.exitCode = savedExit;
    }
  });

  test("a connect failure in --json emits ok:false with the single failed result", async () => {

    const { client } = makeFakeClient();
    const { ctx, stdout } = makeCommandContext({ args: ["--json"], client });

    ctx.openClient = (): Promise<ProtectClient> => Promise.reject(new ProtectAuthError("not authenticated", { statusCode: 401 }));

    const savedExit = process.exitCode;

    try {

      await doctor.run(ctx);

      const parsed = JSON.parse(stdout()) as { ok: boolean; results: { name: string; status: string }[] };

      assert.equal(parsed.ok, false);
      assert.equal(parsed.results.length, 1, "the early return records only the connect check");
      assert.equal(parsed.results[0]?.name, "Connect and authenticate");
      assert.equal(parsed.results[0].status, "fail");
      assert.equal(process.exitCode, 1);
    } finally {

      process.exitCode = savedExit;
    }
  });

  test("--json splits recognized-but-unmodeled from genuine schema drift and warns", async () => {

    const { ctx, stdout } = healthyContext(["--json"]);
    const realOpen = ctx.openClient;

    // doctor subscribes to every channel before it opens the client, so publishing inside the opener (before the fake resolves) lands on those subscriptions. The two
    // unmodeledCollection signals drive the known:true (recognized) vs known:false (drift) split; the schemaUnknownModelKey signal adds a second genuine-drift
    // signal alongside the known:false collection, so the check's warn status reflects both; the events/http signals make the diagnostics-channels check pass.
    ctx.openClient = (opts?: { debug?: boolean; refreshIntervalMs?: number | false; signal?: AbortSignal }): Promise<ProtectClient> => {

      channels.schemaUnmodeledCollection.publish({ collection: "aiports", count: 1, exampleId: "a1", known: true, modelKey: "aiport" });
      channels.schemaUnmodeledCollection.publish({ collection: "garages", count: 1, exampleId: "g1", known: false, modelKey: "garage" });
      channels.schemaUnknownModelKey.publish({ action: "add", exampleId: "g1", modelKey: "garage" });
      channels.eventsPacket.publish({ kind: "motionDetected" });
      channels.httpRequestStart.publish({ host: "controller", method: "GET", requestId: "r1", url: "https://controller/" });

      return realOpen(opts);
    };

    const savedExit = process.exitCode;

    try {

      await doctor.run(ctx);

      const parsed = JSON.parse(stdout()) as { ok: boolean; results: { detail?: string; name: string; status: string }[] };
      const schema = parsed.results.find((result) => result.name === "Schema drift");

      assert.ok(schema !== undefined, "the schema-drift check ran");
      assert.equal(schema.status, "warn", "an unknown modelKey and a known:false collection are genuine drift, so the check warns");
      assert.match(schema.detail ?? "", /unmodeled drift \(known:false\): garage/);
      assert.match(schema.detail ?? "", /recognized-but-unmodeled: aiport \(not a defect\)/);
    } finally {

      process.exitCode = savedExit;
    }
  });
});

describe("diagnostics", () => {

  test("an unmatched --channel pattern is a usage error before connecting", async () => {

    const { client } = makeFakeClient();
    const { ctx } = makeCommandContext({ args: [ "--channel", "zzznope" ], client });

    ctx.openClient = (): Promise<ProtectClient> => Promise.reject(new ProtectAuthError("not authenticated", { statusCode: 401 }));

    // The opener rejects, so the channel's usage error surfacing in its place shows the pattern is checked before a client is opened.
    await assert.rejects(diagnostics.run(ctx), { constructor: CliError, exitCode: 2, message: /No diagnostics channel matches/ });
  });

  test("--count resolves once the message budget is met, having rendered the diagnostic", async () => {

    const { client } = makeFakeClient();
    const { ctx, stdout } = makeCommandContext({ args: [ "--count", "1" ], client });
    const realOpen = ctx.openClient;

    // The feed subscribes before the client opens, so a single message published inside the opener meets the --count 1 budget and resolves the wait.
    ctx.openClient = (opts?: { debug?: boolean; refreshIntervalMs?: number | false; signal?: AbortSignal }): Promise<ProtectClient> => {

      channels.httpRequestStart.publish({ host: "controller", method: "GET", requestId: "r1", url: "https://controller/" });

      return realOpen(opts);
    };

    await diagnostics.run(ctx);

    const out = stdout();

    assert.match(out, /unifi-protect:http:request:start/, "the published diagnostic was rendered");
    assert.match(out, /Subscribed to \d+ diagnostics channel\(s\)/);
  });

  test("renders a codec change on the plain-text line with each init's bytes summarized as its length", async () => {

    const { client } = makeFakeClient();
    const { ctx, stdout } = makeCommandContext({ args: [ "--channel", "codec:changed", "--count", "1" ], client });
    const realOpen = ctx.openClient;

    // The plain-text line serializes its payload the way the JSON form does, so a codec change's inits print as their labels and descriptions, each init's bytes as
    // its own length rather than as a byte array.
    ctx.openClient = (opts?: { debug?: boolean; refreshIntervalMs?: number | false; signal?: AbortSignal }): Promise<ProtectClient> => {

      channels.livestreamCodecChanged.publish({ cameraId: "c1", from: { codec: "avc1.640028", data: Buffer.from([ 1, 2, 3 ]), description: STREAM_DESCRIPTION },
        key: "c1:0:0:100:4096:false:proxied:fmp4:aac", to: { codec: "hev1.1.6.L150.90", data: Buffer.from([ 4, 5 ]), description: { tracks: [] } } });

      return realOpen(opts);
    };

    await diagnostics.run(ctx);

    const out = stdout();

    assert.match(out, /unifi-protect:livestream:codec:changed/);
    assert.match(out, /"data":"<3 bytes>"/);
    assert.match(out, /"data":"<2 bytes>"/);
    assert.doesNotMatch(out, /"type":"Buffer"/);
  });

  test("an already-aborted signal resolves the wait immediately", async () => {

    const { client } = makeFakeClient();
    const { ctx, stdout } = makeCommandContext({ args: [], client, signal: AbortSignal.abort() });

    await diagnostics.run(ctx);

    assert.match(stdout(), /Subscribed to \d+ diagnostics channel\(s\)/);
  });
});

describe("watch state", () => {

  test("a missing target is a usage error", async () => {

    const { client } = makeFakeClient();
    const { ctx } = makeCommandContext({ args: [], client });

    await assert.rejects(watchState.run(ctx), { constructor: CliError, exitCode: 2 });
  });

  test("a target named like an inherited object property is an unknown device", async () => {

    // Every object inherits a constructor, so a fact lookup that did not ask for an own entry would observe that function as a selector and print the whole state,
    // where an unknown target is refused by the device lookup as any other unknown name is.
    const { client } = makeFakeClient();
    const { ctx } = makeCommandContext({ args: ["constructor"], client });

    await assert.rejects(watchState.run(ctx), { constructor: CliError, exitCode: 2, message: /No device matches "constructor" by id or name/ });
  });

  test("a device category renders a count header and each device's connectivity", async () => {

    const { client } = makeFakeClient({ cameras: [{ id: "c1", name: "Cam", online: true }], observations: 1 });
    const { ctx, stdout } = makeCommandContext({ args: ["cameras"], client });

    await watchState.run(ctx);

    const out = stdout();

    assert.match(out, /Cameras \(1\)/);
    assert.match(out, /Cam/);
    assert.match(out, /connected/, "the connectivity label is the library's own online predicate, lowercased");
  });

  test("--online observes the connected-only selector, dropping offline devices", async () => {

    const { client } = makeFakeClient({ cameras: [ { id: "c1", name: "OnCam", online: true }, { id: "c2", name: "OffCam", online: false } ], observations: 1 });
    const { ctx, stdout } = makeCommandContext({ args: [ "cameras", "--online" ], client });

    await watchState.run(ctx);

    const out = stdout();

    assert.match(out, /OnCam/);
    assert.doesNotMatch(out, /OffCam/, "the online selector excludes the offline camera, proving --online selects category.online");
  });

  test("a controller fact renders its current value", async () => {

    const admin = makeFakeClient({ observations: 1 });
    const adminCtx = makeCommandContext({ args: ["isAdmin"], client: admin.client });

    await watchState.run(adminCtx.ctx);

    // With no authenticated user reduced into state, isAdmin derives to false and renders as a colored "no".
    assert.match(adminCtx.stdout(), /isAdmin: no/);

    const named = makeFakeClient({ observations: 1 });
    const namedCtx = makeCommandContext({ args: ["controllerName"], client: named.client });

    await watchState.run(namedCtx.ctx);

    assert.match(namedCtx.stdout(), /controllerName: Fake NVR/);
  });

  test("a single device renders its name, connectivity, and firmware", async () => {

    const { client } = makeFakeClient({ lights: [{ id: "l1", name: "Porch", online: true }], observations: 1 });
    const { ctx, stdout } = makeCommandContext({ args: ["Porch"], client });

    await watchState.run(ctx);

    const out = stdout();

    assert.match(out, /Porch/);
    assert.match(out, /connected/);
    assert.match(out, /fw=1\.0\.0/);
  });

  test("--count bounds the change stream and the client is disposed", async () => {

    const { calls, client } = makeFakeClient({ cameras: [{ id: "c1", name: "Cam", online: true }], observations: 3 });
    const { ctx, stdout } = makeCommandContext({ args: [ "cameras", "--count", "2" ], client });

    await watchState.run(ctx);

    const headers = stdout().match(/Cameras \(1\)/g) ?? [];

    assert.equal(headers.length, 2, "take bounds three observations to two rendered changes");
    assert.equal(calls.disposed, 1, "the client is disposed via await using once the bounded stream ends");
  });

  test("--json emits each observed change as a JSON object", async () => {

    const { client } = makeFakeClient({ cameras: [{ id: "c1", name: "Cam", online: true }], observations: 3 });
    const { ctx, stdout } = makeCommandContext({ args: [ "cameras", "--count", "2", "--json" ], client });

    await watchState.run(ctx);

    const lines = stdout().trim().split("\n");

    assert.equal(lines.length, 2);

    const parsed = JSON.parse(lines[0] ?? "") as { count: number; devices: { id: string }[]; selector: string };

    assert.equal(parsed.selector, "cameras");
    assert.equal(parsed.count, 1);
    assert.equal(parsed.devices[0]?.id, "c1");
  });
});
