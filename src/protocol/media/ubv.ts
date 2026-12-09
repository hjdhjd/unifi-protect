/* Copyright(C) 2019-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * ubv.ts: The UBV reader - a livestream's record stream, read incrementally into media frames and clock records.
 */

/**
 * The UBV reader: a livestream's record stream, read incrementally into media frames and clock records. This module is Layer 1: no I/O, no time, no side
 * effects - bytes in, frames and clock records out, or a {@link ProtectProtocolError} naming the fault.
 *
 * The stream is a run of records, each a header, its payload padded with zero bytes to a four-byte boundary, and a 32-bit trailer counting the header and the padded
 * payload. A record's header is 20 bytes when its timestamp is 64 bits wide, or 16 when it is 32 bits wide:
 *
 * | Byte offset | Field     | Bits | Values                                                                                                  |
 * |-------------|-----------|------|---------------------------------------------------------------------------------------------------------|
 * | 0           | marker    | 8    | `a0`                                                                                                    |
 * | 1-2         | track     | 16   | the track id                                                                                            |
 * | 3           | kind      | 8    | not read                                                                                                |
 * | 4           | flags     | 8    | `04` marks a 64-bit timestamp and so the 20-byte header, and `20` marks a keyframe                      |
 * | 5           | clock     | 8    | the clock code, naming the rate the record's timestamp counts at                                        |
 * | 6-7         | counter   | 16   | a per-track counter, not read                                                                           |
 * | 8-15        | timestamp | 64   | the 20-byte header: ticks at the record's clock, read as two 32-bit halves                              |
 * | 16-19       | size      | 32   | the 20-byte header: the payload's length in bytes                                                       |
 * | 8-11        | timestamp | 32   | the 16-byte header: ticks at the record's clock                                                         |
 * | 12-15       | size      | 32   | the 16-byte header: the payload's length in bytes                                                       |
 *
 * A record's clock code is the one Protect's media server writes for the rate its timestamp counts at:
 *
 * | Code | Rate       |
 * |------|------------|
 * | 2    | 1000       |
 * | 3    | 8000       |
 * | 4    | 11025      |
 * | 5    | 12000      |
 * | 6    | 16000      |
 * | 7    | 22050      |
 * | 8    | 24000      |
 * | 9    | 32000      |
 * | 10   | 44100      |
 * | 11   | 48000      |
 * | 12   | 90000      |
 * | 13   | 1000000    |
 * | 14   | 1000000000 |
 *
 * A UniFi camera's video carries the 90 kHz code and its audio the code of its sampling rate, while every track of a third-party camera carries code 2, the
 * millisecond clock, so each record states its own clock and no list of camera models is needed. A code outside the table keeps the clock the track table below
 * gives its track.
 *
 * The track names what a record carries and the clock its timestamp counts at when its record carries no known clock code:
 *
 * | Track   | Payload                                         | Clock without a known code                         |
 * |---------|-------------------------------------------------|----------------------------------------------------|
 * | 7       | an H.264 frame                                  | 90000                                              |
 * | 1000    | an AAC frame in its ADTS header                 | the sampling frequency its ADTS header names       |
 * | 1002    | an Opus packet                                  | 48000                                              |
 * | 1003    | an HEVC frame                                   | 90000                                              |
 * | 1004    | an AV1 temporal unit                            | 90000                                              |
 * | `da7e`  | the wall clock: Unix seconds, then nanoseconds  | 1000, the camera's uptime in milliseconds          |
 *
 * A clock record yields a {@link ClockSync}: its payload is eight bytes, the camera's wall clock as 32-bit Unix seconds and then the 32-bit nanoseconds past them,
 * each unsigned, at the instant its timestamp names. A clock payload of another length, or one whose nanoseconds count reaches a second, is one the reader cannot
 * use, and it is read past and yields nothing, as is every track outside this vocabulary, so a track the stream adds never ends it. Either header carries the
 * timestamp a frame or a clock record needs, so each is read under either: one stream can carry tracks under each, and a track's records can move from one header
 * to the other.
 *
 * The reader is fed the stream in chunks cut anywhere, and answers the frames and clock records each chunk completes. A record whole within a chunk yields a frame
 * that is a view into that chunk. A record a chunk's end cuts is joined into one buffer, allocated once its length is known, and its frame is a view into that
 * buffer; a header a chunk's end cuts before its length can be read is held, as a copy of its few bytes, until the next chunk completes it. A record's structure is
 * checked as it is read: a record that does not open with the marker, declares a payload past any frame a camera sends, or ends in a trailer other than its length
 * is refused. There is no resynchronization, because a stream that has lost its framing cannot be trusted again.
 *
 * @module ProtectUbv
 */
import type { LivestreamAudioCodec, LivestreamVideoCodec } from "./codecs/codecs.ts";
import { OPUS_DECODE_RATE } from "./codecs/opus.ts";
import { ProtectProtocolError } from "../../shared/errors.ts";
import type { StreamItem } from "./frames.ts";
import { asBuffer } from "../buffer.ts";
import { readAdtsHeader } from "./codecs/aac.ts";
import { readUInt64 } from "./boxes.ts";

// The byte every record opens with.
const RECORD_MARKER = 0xa0;

// The two header lengths. The 16-byte header carries a 32-bit timestamp and the 20-byte header a 64-bit one, each ahead of the payload's size, which is the last
// field of either header.
const SHORT_HEADER_SIZE = 16;
const LONG_HEADER_SIZE = 20;

// The header's fields at fixed offsets: the track id, the flags, the clock code and the timestamp, whose width the flags select.
const HeaderOffset = {

  CLOCK: 5,
  FLAGS: 4,
  TIMESTAMP: 8,
  TRACK: 1
} as const;

// The flag bits the reader acts on: one marks a 64-bit timestamp, which selects the 20-byte header, and one marks a video record as a keyframe.
const RecordFlag = {

  KEYFRAME: 0x20,
  LONG_HEADER: 0x04
} as const;

// The width of the payload's size field and of the trailer, each a 32-bit count of bytes.
const COUNT_SIZE = 4;

// The boundary a payload is padded to with zero bytes.
const PAYLOAD_ALIGNMENT = 4;

/* The largest payload a record may declare, 16 MiB. It sits far above any frame a camera sends, and it is checked as soon as a header is read, before anything is
 * allocated for the record, so a corrupt size never becomes an allocation.
 */
const UBV_PAYLOAD_LIMIT = 16777216;

// The rate each clock code names, the media server's own table. A code absent here keeps the clock its record's track counts at.
const CLOCK_RATES: ReadonlyMap<number, number> = new Map<number, number>([

  [ 2, 1000 ],
  [ 3, 8000 ],
  [ 4, 11025 ],
  [ 5, 12000 ],
  [ 6, 16000 ],
  [ 7, 22050 ],
  [ 8, 24000 ],
  [ 9, 32000 ],
  [ 10, 44100 ],
  [ 11, 48000 ],
  [ 12, 90000 ],
  [ 13, 1000000 ],
  [ 14, 1000000000 ]
]);

// The clock a video track counts at when its record carries no known clock code.
const VIDEO_CLOCK_RATE = 90000;

// The clock a clock record's timestamp counts at when its record carries no known clock code, the camera's uptime in milliseconds.
const CLOCK_RECORD_RATE = 1000;

// A clock record's payload: its length, and its fields at fixed offsets, the Unix seconds and then the nanoseconds past them, each 32 bits.
const CLOCK_PAYLOAD_SIZE = 8;

const ClockOffset = {

  NANOSECONDS: 4,
  SECONDS: 0
} as const;

// A second in nanoseconds, which a clock record's nanoseconds count stays below.
const NANOSECONDS_PER_SECOND = 1000000000;

// What a track carries: a media track the codec of its frames and whether they are video or audio, and the clock track the camera's wall clock.
type TrackFormat = { readonly codec: LivestreamAudioCodec; readonly kind: "audio" } | { readonly kind: "clock" } |
  { readonly codec: LivestreamVideoCodec; readonly kind: "video" };

// The tracks the reader yields an item for: each media track and the clock. Every other id is absent, so its records are read past.
const TRACKS: ReadonlyMap<number, TrackFormat> = new Map<number, TrackFormat>([

  [ 7, { codec: "h264", kind: "video" } ],
  [ 1000, { codec: "aac", kind: "audio" } ],
  [ 1002, { codec: "opus", kind: "audio" } ],
  [ 1003, { codec: "h265", kind: "video" } ],
  [ 1004, { codec: "av1", kind: "video" } ],
  [ 0xda7e, { kind: "clock" } ]
]);

// What an earlier chunk's end cut: nothing, a header whose length could not yet be read, held as a copy of its bytes, or a record whose length was known, joined
// into one buffer as its bytes arrive.
type Cut = { readonly kind: "none" } | { readonly bytes: Buffer; readonly kind: "header" } |
  { readonly filled: number; readonly kind: "record"; readonly record: Buffer };

const NOTHING_CUT: Cut = { kind: "none" };

/**
 * An incremental reader of a UBV record stream. The stream's chunks are pushed as they arrive, cut anywhere, and each push answers the frames and clock records
 * that chunk completes. One reader serves one stream, carrying a record a chunk cuts into the next chunk; after a refusal the stream's framing cannot be trusted, so
 * its caller ends the stream rather than pushing more.
 *
 * @category Codec
 */
export class UbvReader {

  #cut: Cut = NOTHING_CUT;

  /**
   * Read the frames and clock records a chunk of the stream completes.
   *
   * @param chunk - The stream's next bytes, cut anywhere. Accepts any `Uint8Array` (a `Buffer` included) and reads it without copying.
   *
   * @returns Every media frame and clock record the chunk completes, in record order. A frame whose record lies whole within the chunk is a view into the chunk, and
   *   one whose record the chunk completes is a view into the buffer that record was joined into.
   *
   * @throws {@link ProtectProtocolError} if a record does not open with the marker, declares a payload above 16 MiB or ends in a trailer other than its length,
   *   or if an AAC record's ADTS header is malformed.
   */
  push(chunk: Uint8Array): StreamItem[] {

    const bytes = asBuffer(chunk);
    const items: StreamItem[] = [];
    let offset = 0;

    while(offset < bytes.length) {

      const cut = this.#cut;

      // A record an earlier chunk cut takes the chunk's bytes until it is whole, and is read once it is.
      if(cut.kind === "record") {

        const filled = cut.filled + bytes.copy(cut.record, cut.filled, offset);

        offset += filled - cut.filled;

        if(filled < cut.record.length) {

          this.#cut = { filled, kind: "record", record: cut.record };

          continue;
        }

        this.#cut = NOTHING_CUT;
        readRecord(cut.record, items);

        continue;
      }

      // A header an earlier chunk cut is joined with the chunk's leading bytes, up to the longest header's length. Every record is at least that long, so the
      // joined bytes all belong to the cut record, and they stay in the chunk for the record to take once its length is known.
      const head = (cut.kind === "header") ? Buffer.concat([ cut.bytes, bytes.subarray(offset, offset + LONG_HEADER_SIZE - cut.bytes.length) ]) :
        bytes.subarray(offset);
      const length = recordLength(head);

      // The chunk ends inside a header: its bytes are held as a copy, so the chunk is never kept alive for the few bytes the next one completes.
      if(length === undefined) {

        this.#cut = { bytes: Buffer.from(head), kind: "header" };

        break;
      }

      // A record whole within the chunk is read in place.
      if((cut.kind === "none") && (length <= head.length)) {

        readRecord(bytes.subarray(offset, offset + length), items);
        offset += length;

        continue;
      }

      // A record the chunk does not complete is joined into one buffer of its length, which takes any header bytes an earlier chunk held and then the chunk's own.
      const record = Buffer.alloc(length);

      this.#cut = { filled: (cut.kind === "header") ? cut.bytes.copy(record) : 0, kind: "record", record };
    }

    return items;
  }
}

// The length of the record a header opens - its header, its padded payload and its trailer - or undefined while the bytes so far cannot hold the header's size
// field. The marker is refused as soon as it arrives, and a size past the limit as soon as it is read, before anything is allocated for the record.
function recordLength(head: Buffer): number | undefined {

  if(head.readUInt8(0) !== RECORD_MARKER) {

    throw new ProtectProtocolError("UBV record does not open with the record marker.");
  }

  if(head.length <= HeaderOffset.FLAGS) {

    return undefined;
  }

  const headerSize = headerSizeOf(head.readUInt8(HeaderOffset.FLAGS));

  if(head.length < headerSize) {

    return undefined;
  }

  const size = head.readUInt32BE(headerSize - COUNT_SIZE);

  if(size > UBV_PAYLOAD_LIMIT) {

    throw new ProtectProtocolError("UBV record declares a payload larger than any frame a camera sends.");
  }

  return headerSize + paddedSize(size) + COUNT_SIZE;
}

// Read one whole record into the frame or the clock record it carries, checking its trailer first. A record of a track outside the vocabulary yields nothing.
// The item counts at the rate the record's clock code names, or, for a code outside the table, at the clock its track counts at.
function readRecord(record: Buffer, items: StreamItem[]): void {

  const flags = record.readUInt8(HeaderOffset.FLAGS);
  const headerSize = headerSizeOf(flags);
  const trailerOffset = record.length - COUNT_SIZE;

  if(record.readUInt32BE(trailerOffset) !== trailerOffset) {

    throw new ProtectProtocolError("UBV record ends in a trailer other than the length of its header and padded payload.");
  }

  const track = TRACKS.get(record.readUInt16BE(HeaderOffset.TRACK));

  if(track === undefined) {

    return;
  }

  const data = record.subarray(headerSize, headerSize + record.readUInt32BE(headerSize - COUNT_SIZE));
  const timestamp = (headerSize === LONG_HEADER_SIZE) ? readUInt64(record, HeaderOffset.TIMESTAMP) : record.readUInt32BE(HeaderOffset.TIMESTAMP);
  const rate = CLOCK_RATES.get(record.readUInt8(HeaderOffset.CLOCK));

  if(track.kind === "clock") {

    readClock(data, timestamp, rate ?? CLOCK_RECORD_RATE, items);

    return;
  }

  if(track.kind === "video") {

    items.push({ codec: track.codec, data, keyframe: (flags & RecordFlag.KEYFRAME) !== 0, kind: "video", rate: rate ?? VIDEO_CLOCK_RATE, timestamp });

    return;
  }

  // An AAC record's ADTS header is read whatever its clock code, so a malformed header is refused on every record, and the sampling frequency it names is the
  // track's clock when the code names none. An Opus track's clock without a known code is the rate Opus decodes at.
  const trackRate = (track.codec === "aac") ? readAdtsHeader(data).sampleRate : OPUS_DECODE_RATE;

  items.push({ codec: track.codec, data, kind: "audio", rate: rate ?? trackRate, timestamp });
}

// Read a clock record's payload into the wall clock it states at the record's timestamp, which counts at the rate given. A payload of another length, or a
// nanoseconds count that reaches a second, is one the reader cannot use, and yields nothing rather than ending the stream.
function readClock(data: Buffer, timestamp: number, rate: number, items: StreamItem[]): void {

  if(data.length !== CLOCK_PAYLOAD_SIZE) {

    return;
  }

  const nanoseconds = data.readUInt32BE(ClockOffset.NANOSECONDS);

  if(nanoseconds >= NANOSECONDS_PER_SECOND) {

    return;
  }

  items.push({ kind: "clock", nanoseconds, rate, seconds: data.readUInt32BE(ClockOffset.SECONDS), timestamp });
}

// The header length a record's flags select.
function headerSizeOf(flags: number): number {

  return ((flags & RecordFlag.LONG_HEADER) !== 0) ? LONG_HEADER_SIZE : SHORT_HEADER_SIZE;
}

// A payload's length with its padding, rounded up to the next four-byte boundary.
function paddedSize(size: number): number {

  return Math.ceil(size / PAYLOAD_ALIGNMENT) * PAYLOAD_ALIGNMENT;
}
