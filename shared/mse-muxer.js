import {
  adjustMoofTrunDataOffsets,
  concatBytes,
  createFmp4Muxer,
  parseBoxes,
  parseInitSegment,
  readFragmentDecodeTime,
  readFragmentDecodeTimeForTrack,
  readFragmentDurationTicks,
  readFragmentTrackIds,
  shiftFragmentDecodeTime,
} from './fmp4-muxer.js';
import { createWebmTrackTransmuxer } from './webm-to-fmp4.js';

const MAX_LEFTOVER_BYTES = 16 * 1024 * 1024;
const MAX_SINGLE_BOX_BYTES = 64 * 1024 * 1024;
const KNOWN_MP4_TOP_BOXES = new Set([
  'ftyp', 'moov', 'moof', 'mdat', 'styp', 'sidx', 'ssix', 'meta', 'pdin', 'mfro', 'prft', 'emsg', 'free', 'skip', 'uuid', 'mfra',
]);
const RESYNC_BOX_TYPES = new Set(['moof', 'ftyp', 'moov', 'styp', 'sidx']);

function toUint8Array(input) {
  if (!input) return new Uint8Array(0);
  if (input instanceof Uint8Array) return input;
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  return new Uint8Array(input);
}

function findNextMp4BoxOffset(buf, startOffset = 1) {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const limit = buf.byteLength - 8;
  for (let i = Math.max(1, startOffset); i <= limit; i++) {
    const type = String.fromCharCode(buf[i + 4], buf[i + 5], buf[i + 6], buf[i + 7]);
    if (!RESYNC_BOX_TYPES.has(type)) continue;
    const size = view.getUint32(i, false);
    if (size === 1) {
      if (i + 16 <= buf.byteLength) {
        const largeSize = view.getBigUint64(i + 8, false);
        if (largeSize >= 16n && largeSize <= BigInt(MAX_SINGLE_BOX_BYTES)) {
          return i;
        }
      }
      continue;
    }
    if (size >= 8 && size <= MAX_SINGLE_BOX_BYTES) {
      return i;
    }
  }
  return -1;
}

function peekHeaderBytes(chunks, count) {
  const out = new Uint8Array(count);
  let pos = 0;
  for (let i = 0; i < chunks.length && pos < count; i++) {
    const c = chunks[i];
    const take = Math.min(count - pos, c.byteLength);
    out.set(c.subarray(0, take), pos);
    pos += take;
  }
  return out.subarray(0, pos);
}

function readPendingBoxHead(chunks, bufferedBytes) {
  if (bufferedBytes < 8) return { valid: false, complete: false, size: 0, wait: true };
  const hdr = peekHeaderBytes(chunks, Math.min(16, bufferedBytes));
  const dv = new DataView(hdr.buffer, hdr.byteOffset, hdr.byteLength);
  const size32 = dv.getUint32(0, false);
  const type = String.fromCharCode(hdr[4], hdr[5], hdr[6], hdr[7]);
  if (!KNOWN_MP4_TOP_BOXES.has(type)) {
    return { valid: false, complete: false, size: 0, wait: false };
  }
  if (size32 === 1) {
    if (hdr.byteLength < 16) return { valid: true, complete: false, size: 0, wait: true };
    const large = dv.getBigUint64(8, false);
    if (large < 16n || large > BigInt(MAX_SINGLE_BOX_BYTES)) {
      return { valid: false, complete: false, size: 0, wait: false };
    }
    const sz = Number(large);
    return { valid: true, complete: bufferedBytes >= sz, size: sz, wait: true };
  }
  if (size32 === 0) {
    if (bufferedBytes > MAX_SINGLE_BOX_BYTES) {
      return { valid: false, complete: false, size: 0, wait: false };
    }
    return { valid: true, complete: false, size: 0, wait: true };
  }
  if (size32 < 8 || size32 > MAX_SINGLE_BOX_BYTES) {
    return { valid: false, complete: false, size: 0, wait: false };
  }
  return { valid: true, complete: bufferedBytes >= size32, size: size32, wait: true };
}

const INTERVENING_MOOF_MDAT_BOXES = new Set(['prft', 'emsg', 'free', 'skip', 'sidx', 'ssix', 'meta', 'uuid']);

function createFmp4StreamParser() {
  let chunks = [];
  let bufferedBytes = 0;
  let pendingFtyp = null;
  let pendingMoof = null;
  let pendingMoofGap = 0;

  function drainBuffer(buf, allowPartialEnd = false) {
    const boxes = parseBoxes(buf);
    let consumed = 0;
    let init = null;
    const fragments = [];
    const events = [];

    for (const box of boxes) {
      consumed = box.end;
      const slice = buf.slice(box.start, box.end);
      if (box.type === 'ftyp') {
        pendingFtyp = slice;
        pendingMoof = null;
        pendingMoofGap = 0;
      } else if (box.type === 'moov') {
        const nextInit = pendingFtyp ? concatBytes([pendingFtyp, slice]) : slice;
        if (!init) init = nextInit;
        events.push({ type: 'init', bytes: nextInit });
        pendingFtyp = null;
        pendingMoof = null;
        pendingMoofGap = 0;
      } else if (box.type === 'moof') {
        pendingMoof = slice;
        pendingMoofGap = 0;
      } else if (box.type === 'mdat' && pendingMoof) {
        const moof = pendingMoofGap > 0
          ? adjustMoofTrunDataOffsets(pendingMoof, -pendingMoofGap)
          : pendingMoof;
        pendingMoof = null;
        pendingMoofGap = 0;
        const fragBytes = concatBytes([moof, slice]);
        fragments.push(fragBytes);
        events.push({ type: 'fragment', bytes: fragBytes });
      } else if (pendingMoof && INTERVENING_MOOF_MDAT_BOXES.has(box.type)) {
        pendingMoofGap += box.size;
      } else if (pendingMoof) {
        pendingMoof = null;
        pendingMoofGap = 0;
      }
    }

    if (allowPartialEnd) {
      pendingFtyp = null;
      pendingMoof = null;
      pendingMoofGap = 0;
      return { init, fragments, events };
    }

    let rem = consumed < buf.byteLength ? buf.slice(consumed) : new Uint8Array(0);
    if (rem.byteLength > 0) {
      const remHead = readPendingBoxHead([rem], rem.byteLength);
      const remAllowed = remHead.valid && (remHead.wait || (remHead.size > 0 && remHead.size <= MAX_SINGLE_BOX_BYTES));
      if (!remAllowed && rem.byteLength > MAX_LEFTOVER_BYTES) {
        const resyncAt = findNextMp4BoxOffset(rem, Math.max(1, rem.byteLength - MAX_LEFTOVER_BYTES));
        rem = resyncAt >= 0 ? rem.slice(resyncAt) : new Uint8Array(0);
        pendingFtyp = null;
        pendingMoof = null;
        pendingMoofGap = 0;
      }
    }
    if (rem.byteLength > 0) {
      chunks = [rem];
      bufferedBytes = rem.byteLength;
    }
    return { init, fragments, events };
  }

  return {
    push(chunk) {
      const inBytes = toUint8Array(chunk);
      if (inBytes.byteLength === 0) return { init: null, fragments: [], events: [] };
      chunks.push(inBytes.slice());
      bufferedBytes += inBytes.byteLength;

      const head = readPendingBoxHead(chunks, bufferedBytes);
      if (head.valid && head.wait && !head.complete) {
        return { init: null, fragments: [], events: [] };
      }
      if (!head.valid && head.wait) {
        return { init: null, fragments: [], events: [] };
      }

      let buf = chunks.length === 1 ? chunks[0] : concatBytes(chunks);
      chunks = [];
      bufferedBytes = 0;

      if (!head.valid && !head.wait) {
        const syncAt = findNextMp4BoxOffset(buf, 1);
        pendingFtyp = null;
        pendingMoof = null;
        pendingMoofGap = 0;
        if (syncAt < 0) {
          const tail = buf.slice(Math.max(0, buf.byteLength - 7));
          if (tail.byteLength > 0) {
            chunks = [tail];
            bufferedBytes = tail.byteLength;
          }
          return { init: null, fragments: [], events: [] };
        }
        buf = buf.slice(syncAt);
        const syncedHead = readPendingBoxHead([buf], buf.byteLength);
        if (syncedHead.valid && syncedHead.wait && !syncedHead.complete) {
          chunks = [buf];
          bufferedBytes = buf.byteLength;
          return { init: null, fragments: [], events: [] };
        }
      }

      return drainBuffer(buf, false);
    },
    flush() {
      if (bufferedBytes === 0) return { init: null, fragments: [], events: [] };
      const buf = chunks.length === 1 ? chunks[0] : concatBytes(chunks);
      chunks = [];
      bufferedBytes = 0;
      return drainBuffer(buf, true);
    },
  };
}

function fnv1a32(bytes, start, end, seed = 0x811c9dc5) {
  let h = seed >>> 0;
  for (let i = start; i < end; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function hashFragmentPayload(frag, mdatBox) {
  const start = mdatBox ? mdatBox.payloadStart : 0;
  const end = mdatBox ? mdatBox.end : frag.byteLength;
  const len = Math.max(0, end - start);
  let h = (0x811c9dc5 ^ len) >>> 0;
  if (len <= 65536) {
    return fnv1a32(frag, start, end, h);
  }
  const mid = start + ((len - 16384) >> 1);
  h = fnv1a32(frag, start, start + 16384, h);
  h = fnv1a32(frag, mid, mid + 16384, h);
  h = fnv1a32(frag, end - 16384, end, h);
  return h >>> 0;
}

function createSharedTimelineNormalizer() {
  let sharedOffsetSec = 0;
  let rebaseEpoch = 0;
  let lastRebaseTargetRawSec = null;
  let embeddedAudioOrigTrackId = null;
  let primaryVideoOrigTrackId = null;
  const MAX_SEEN_KEYS = 512;
  let muxedTrackTimescales = null;
  const tracks = {
    video: { timescale: 0, defaultSampleDuration: 0, prevRawTicks: null, nextExpectedSec: 0, lastEmittedStartSec: null, lastEmittedEndSec: null, justReceivedInit: false, epoch: 0, seenFingerprints: new Map() },
    audio: { timescale: 0, defaultSampleDuration: 0, prevRawTicks: null, nextExpectedSec: 0, lastEmittedStartSec: null, lastEmittedEndSec: null, justReceivedInit: false, epoch: 0, seenFingerprints: new Map() },
  };

  function rememberFingerprint(map, key, hash) {
    let set = map.get(key);
    if (!set) {
      set = new Set();
      map.set(key, set);
      if (map.size > MAX_SEEN_KEYS) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
      }
    }
    set.add(hash);
  }

  return {
    setInit(kind, initBytes) {
      const t = tracks[kind];
      if (!t || !initBytes) return;
      if (t.prevRawTicks !== null) {
        t.justReceivedInit = true;
      }
      try {
        const parsed = parseInitSegment(initBytes);
        if (parsed?.timescale > 0) {
          if (t.timescale > 0 && parsed.timescale !== t.timescale) {
            if (t.prevRawTicks !== null) {
              t.prevRawTicks =
                (t.prevRawTicks * BigInt(parsed.timescale) + BigInt(t.timescale) / 2n) / BigInt(t.timescale);
            }
            t.seenFingerprints.clear();
          }
          t.timescale = parsed.timescale;
        }
        if (kind === 'video') {
          primaryVideoOrigTrackId = parsed?.origTrackId > 0 ? parsed.origTrackId : null;
          if (parsed?.embeddedAudio?.timescale > 0 && parsed.embeddedAudio.origTrackId > 0) {
            embeddedAudioOrigTrackId = parsed.embeddedAudio.origTrackId;
            muxedTrackTimescales = new Map();
            if (parsed.origTrackId > 0 && parsed.timescale > 0) {
              muxedTrackTimescales.set(parsed.origTrackId, parsed.timescale);
            }
            muxedTrackTimescales.set(parsed.embeddedAudio.origTrackId, parsed.embeddedAudio.timescale);
            if (tracks.audio.prevRawTicks !== null) {
              tracks.audio.justReceivedInit = true;
            }
            if (tracks.audio.timescale > 0 && parsed.embeddedAudio.timescale !== tracks.audio.timescale) {
              if (tracks.audio.prevRawTicks !== null) {
                tracks.audio.prevRawTicks =
                  (tracks.audio.prevRawTicks * BigInt(parsed.embeddedAudio.timescale) +
                    BigInt(tracks.audio.timescale) / 2n) /
                  BigInt(tracks.audio.timescale);
              }
              tracks.audio.seenFingerprints.clear();
            }
            tracks.audio.timescale = parsed.embeddedAudio.timescale;
            if (parsed.embeddedAudio.defaultSampleDuration > 0) {
              tracks.audio.defaultSampleDuration = parsed.embeddedAudio.defaultSampleDuration;
            }
          } else {
            embeddedAudioOrigTrackId = null;
            muxedTrackTimescales = null;
          }
        }
        if (parsed?.defaultSampleDuration > 0) t.defaultSampleDuration = parsed.defaultSampleDuration;
      } catch {
        // ignore unparseable init
      }
    },
    normalize(kind, frag) {
      const boxes = parseBoxes(frag);
      const moof = boxes.find((b) => b.type === 'moof');
      if (!moof) return frag;
      const mdat = boxes.find((b) => b.type === 'mdat') || null;
      const moofSlice = frag.subarray(moof.start, moof.end);
      const fragTids = readFragmentTrackIds(moofSlice);
      const primaryFragTid = fragTids.length > 0 ? fragTids[0] : null;
      const effectiveKind =
        kind === 'video' &&
        embeddedAudioOrigTrackId !== null &&
        fragTids.length === 1 &&
        primaryFragTid === embeddedAudioOrigTrackId
          ? 'audio'
          : kind;
      const t = tracks[effectiveKind];
      if (!t) return frag;
      const targetTid =
        effectiveKind === 'audio' && kind === 'video' && embeddedAudioOrigTrackId !== null
          ? embeddedAudioOrigTrackId
          : kind === 'video' && primaryVideoOrigTrackId !== null && fragTids.includes(primaryVideoOrigTrackId)
            ? primaryVideoOrigTrackId
            : primaryFragTid;
      const rawTicks =
        targetTid !== null
          ? (readFragmentDecodeTimeForTrack(moofSlice, targetTid) ?? readFragmentDecodeTime(moofSlice))
          : readFragmentDecodeTime(moofSlice);
      if (rawTicks === null) return frag;
      const hadFreshInit = Boolean(t.justReceivedInit);
      t.justReceivedInit = false;

      const rawKey = String(rawTicks);
      const payloadHash = hashFragmentPayload(frag, mdat);

      // Drop exact duplicate re-append (same DTS + same payload hash already buffered in current epoch)
      if (t.prevRawTicks !== null && rawTicks <= t.prevRawTicks) {
        const bucket = t.seenFingerprints.get(rawKey);
        if (bucket && bucket.has(payloadHash)) {
          return null;
        }
        if (rawTicks === t.prevRawTicks) {
          return null;
        }
      }

      const isMuxedVideoStream = kind === 'video' && muxedTrackTimescales !== null;
      const scale = (isMuxedVideoStream && targetTid !== null && muxedTrackTimescales.get(targetTid)) || t.timescale;
      const durTicks = readFragmentDurationTicks(moofSlice, t.defaultSampleDuration, targetTid);
      const rawSec = scale > 0 ? Number(rawTicks) / scale : 0;
      const durSec = scale > 0 && durTicks > 0n ? Number(durTicks) / scale : 0.04;

      // Backward seek into unbuffered timeline, ABR quality switch, or live discontinuity timestamp reset:
      // coalesce dual-track seeks into a single epoch advance so video+audio never double-jump.
      if (t.prevRawTicks !== null && rawTicks < t.prevRawTicks && scale > 0) {
        const siblingAlreadyRebased =
          t.epoch < rebaseEpoch &&
          lastRebaseTargetRawSec !== null &&
          Math.abs(rawSec - lastRebaseTargetRawSec) <= 12.0;
        const candidateSec = rawSec + sharedOffsetSec;
        const fragEndSec = candidateSec + durSec;
        const isNewInitZeroReset = hadFreshInit && rawSec < 0.05;
        const isOverlappingAbrSwitch =
          !siblingAlreadyRebased &&
          !isNewInitZeroReset &&
          t.lastEmittedStartSec !== null &&
          t.lastEmittedEndSec !== null &&
          candidateSec >= t.lastEmittedStartSec - 0.1 &&
          fragEndSec <= t.lastEmittedEndSec + 0.15;
        if (isOverlappingAbrSwitch) {
          rememberFingerprint(t.seenFingerprints, rawKey, payloadHash);
          return null;
        }
        if (siblingAlreadyRebased) {
          t.epoch = rebaseEpoch;
        } else {
          if (candidateSec < t.nextExpectedSec - 0.05) {
            const frontierSec = Math.max(tracks.video.nextExpectedSec, tracks.audio.nextExpectedSec);
            sharedOffsetSec = Math.max(0, frontierSec - rawSec);
            rebaseEpoch++;
            lastRebaseTargetRawSec = rawSec;
            t.epoch = rebaseEpoch;
            tracks.video.seenFingerprints.clear();
            tracks.audio.seenFingerprints.clear();
            tracks.video.lastEmittedStartSec = null;
            tracks.video.lastEmittedEndSec = null;
            tracks.audio.lastEmittedStartSec = null;
            tracks.audio.lastEmittedEndSec = null;
          }
        }
      } else if (t.epoch < rebaseEpoch) {
        t.epoch = rebaseEpoch;
      }

      rememberFingerprint(t.seenFingerprints, rawKey, payloadHash);
      t.prevRawTicks = rawTicks;
      const deltaTicks = scale > 0 && sharedOffsetSec > 0 ? BigInt(Math.round(sharedOffsetSec * scale)) : 0n;
      const outFrag =
        deltaTicks > 0n
          ? (isMuxedVideoStream
              ? shiftFragmentDecodeTime(frag, deltaTicks, { trackTimescales: muxedTrackTimescales, deltaSec: sharedOffsetSec })
              : shiftFragmentDecodeTime(frag, deltaTicks))
          : frag;
      const emittedStart = rawSec + sharedOffsetSec;
      const emittedEnd = emittedStart + durSec;
      t.lastEmittedStartSec = t.lastEmittedStartSec === null ? emittedStart : Math.min(t.lastEmittedStartSec, emittedStart);
      t.lastEmittedEndSec = t.lastEmittedEndSec === null ? emittedEnd : Math.max(t.lastEmittedEndSec, emittedEnd);
      t.nextExpectedSec = Math.max(t.nextExpectedSec, emittedEnd);
      return outFrag;
    },
  };
}

export function createMseMuxer({
  videoContainer = 'mp4',
  audioContainer = '',
  hasAudio = false,
  maxEndSec = null,
} = {}) {
  const effectiveHasAudio = Boolean(hasAudio && audioContainer);
  const muxer = createFmp4Muxer({ hasAudio: effectiveHasAudio, maxEndSec });
  const videoParser = videoContainer === 'webm' ? createWebmTrackTransmuxer('video') : createFmp4StreamParser();
  const audioParser = effectiveHasAudio
    ? (audioContainer === 'webm' ? createWebmTrackTransmuxer('audio') : createFmp4StreamParser())
    : null;
  const timeline = createSharedTimelineNormalizer();

  let videoInitSet = false;
  let audioInitSet = false;
  let videoFragments = 0;
  let audioFragments = 0;
  let unsupported = false;

  function applyTrackResult(kind, res) {
    const out = [];
    if (!res) return out;
    if (res.unsupported) {
      if (kind === 'video') unsupported = true;
      return out;
    }

    const pushInit = (initBytes) => {
      if (!initBytes) return;
      if (kind === 'video') {
        muxer.setVideoInit(initBytes);
        timeline.setInit('video', initBytes);
        videoInitSet = true;
      } else if (kind === 'audio') {
        muxer.setAudioInit(initBytes);
        timeline.setInit('audio', initBytes);
        audioInitSet = true;
      }
    };

    const pushFrag = (rawFrag) => {
      const frag = timeline.normalize(kind, rawFrag);
      if (!frag) return;
      if (kind === 'video') {
        videoFragments++;
        out.push(...muxer.pushVideoSegment(frag));
      } else {
        audioFragments++;
        out.push(...muxer.pushAudioSegment(frag));
      }
    };

    if (Array.isArray(res.events) && res.events.length > 0) {
      for (const ev of res.events) {
        if (ev.type === 'init') pushInit(ev.bytes);
        else if (ev.type === 'fragment') pushFrag(ev.bytes);
      }
      return out;
    }

    if (res.init) pushInit(res.init);
    for (const rawFrag of res.fragments || []) {
      pushFrag(rawFrag);
    }
    return out;
  }

  return {
    pushVideo(bytes) {
      if (!bytes || bytes.byteLength === 0 || unsupported) return [];
      return applyTrackResult('video', videoParser.push(bytes));
    },
    pushAudio(bytes) {
      if (!audioParser || !bytes || bytes.byteLength === 0 || unsupported) return [];
      return applyTrackResult('audio', audioParser.push(bytes));
    },
    flush() {
      const out = [];
      if (typeof videoParser.flush === 'function') {
        out.push(...applyTrackResult('video', videoParser.flush()));
      }
      if (audioParser && typeof audioParser.flush === 'function') {
        out.push(...applyTrackResult('audio', audioParser.flush()));
      }
      out.push(...muxer.flushPending());
      return out;
    },
    getUpdatedInitSegment() {
      return typeof muxer.getUpdatedInitSegment === 'function' ? muxer.getUpdatedInitSegment() : null;
    },
    hasAudioTrack() {
      return muxer.hasAudioTrack();
    },
    getStats() {
      return {
        videoContainer,
        audioContainer,
        videoInitSet,
        audioInitSet,
        videoFragments,
        audioFragments,
        hasAudioTrack: muxer.hasAudioTrack(),
        unsupported,
      };
    },
  };
}
