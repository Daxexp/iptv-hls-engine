const CONFIG = {
  CHANNEL_PREFIX: "ch293-live-edge-v4/",
  TARGET_SEGMENT_SECONDS: 2,
  // Fresh DO identity and R2 prefix reset the stored target duration.
  // Segment on keyframes from 2 seconds onward; target duration starts at 4 seconds.
  MIN_TARGET_DURATION_SECONDS: 4,
  GENERATION: "live-edge-v4",
  PLAYLIST_WINDOW_SECONDS: 13,
  MIN_PLAYLIST_SEGMENTS: 3,
  IDLE_TIMEOUT_MS: 12000,
  CONNECT_TIMEOUT_MS: 15000,
  ALARM_RUN_MS: 13 * 60 * 1000,
  NEXT_ALARM_MS: 13 * 60 * 1000 + 2000,
  RETRY_MIN_MS: 1000,
  RETRY_MAX_MS: 8000,
  MAX_REPLAY_BEHIND_SECONDS: 180,
  MAX_FORWARD_PCR_GAP_SECONDS: 15,
  PCR_REPLAY_GUARD_SECONDS: 0.10,
  MIN_FLUSH_SEGMENT_SECONDS: 0.50,
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return new Response("IPTV HLS Engine Ready", {
        headers: { "Cache-Control": "no-store" }
      });
    }

    if (
      url.pathname !== "/live.m3u8" &&
      !/^\/seg_[0-9]{8}\.ts$/.test(url.pathname) &&
      url.pathname !== "/status"
    ) {
      return new Response("Not Found", { status: 404 });
    }

    if (!env.HLS_PACKAGER || !env.HLS_BUCKET) {
      return new Response("HLS bindings are missing", { status: 500 });
    }

    const id = env.HLS_PACKAGER.idFromName("channel-293-live-edge-v4");
    return env.HLS_PACKAGER.get(id).fetch(request);
  }
};

export class HlsPackager {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const cors = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
      "Access-Control-Allow-Headers": "Range",
      "Access-Control-Expose-Headers": "Content-Length, Content-Range",
      "Cache-Control": "no-store"
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }
    if (!["GET", "HEAD"].includes(request.method)) {
      return new Response("Method Not Allowed", { status: 405, headers: cors });
    }

    if (url.pathname === "/status") {
      const [status, segments, lastError, lastSegmentAt, reconnects, nextSequence, targetDuration, retiredSegments, replaySkips] = await Promise.all([
        this.ctx.storage.get("status"),
        this.ctx.storage.get("segments"),
        this.ctx.storage.get("lastError"),
        this.ctx.storage.get("lastSegmentAt"),
        this.ctx.storage.get("reconnects"),
        this.ctx.storage.get("nextSequence"),
        this.ctx.storage.get("targetDuration"),
        this.ctx.storage.get("retiredSegments"),
        this.ctx.storage.get("replaySkips")
      ]);
      const active = segments || [];
      return Response.json({
        status: status || "not-started",
        generation: CONFIG.GENERATION,
        publishedSegments: active.length,
        playlistDurationSeconds: Number(active.reduce((sum, item) => sum + (item.duration || 0), 0).toFixed(2)),
        segmentDurationsSeconds: active.map(item => item.duration),
        targetDurationSeconds: targetDuration || CONFIG.MIN_TARGET_DURATION_SECONDS,
        retiredSegmentsAwaitingSafeDelete: (retiredSegments || []).length,
        nextSequence: nextSequence || 1,
        lastSegmentAt: lastSegmentAt || null,
        secondsSinceLastSegment: lastSegmentAt ? Math.round((Date.now() - lastSegmentAt) / 1000) : null,
        reconnects: reconnects || 0,
        replaySkips: replaySkips || 0,
        lastError: lastError || null
      }, { headers: cors });
    }

    if (url.pathname === "/live.m3u8") {
      if (!this.env.SOURCE_URL) {
        return new Response("SOURCE_URL secret is missing", { status: 500, headers: cors });
      }

      // Mark this new, isolated playlist generation before starting ingestion.
      await this.ctx.storage.put("generation", CONFIG.GENERATION);
      const alarm = await this.ctx.storage.getAlarm();
      if (alarm === null) {
        await this.ctx.storage.put("status", "starting");
        await this.ctx.storage.setAlarm(Date.now() + 250);
      }

      const segments = (await this.ctx.storage.get("segments")) || [];
      const storedTargetDuration = (await this.ctx.storage.get("targetDuration")) || CONFIG.MIN_TARGET_DURATION_SECONDS;
      const maxDuration = segments.length ? Math.max(...segments.map(s => s.duration)) : 0;
      const targetDuration = Math.max(CONFIG.MIN_TARGET_DURATION_SECONDS, storedTargetDuration, Math.ceil(maxDuration));
      const availableDuration = segments.reduce((sum, item) => sum + (item.duration || 0), 0);
      const requiredStartupDuration = Math.max(
        CONFIG.PLAYLIST_WINDOW_SECONDS,
        3 * targetDuration
      );

      // Do not expose an undersized live playlist during startup. Wait until
      // the rolling window has enough media for stable HLS playback.
      if (segments.length < CONFIG.MIN_PLAYLIST_SEGMENTS || availableDuration < requiredStartupDuration) {
        return new Response(`#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:${targetDuration}\n`, {
          status: 503,
          headers: {
            ...cors,
            "Content-Type": "application/vnd.apple.mpegurl",
            "Retry-After": "2"
          }
        });
      }
      const discontinuitySequence = (await this.ctx.storage.get("discontinuitySequence")) || 0;
      const lines = [
        "#EXTM3U",
        "#EXT-X-VERSION:3",
        `#EXT-X-TARGETDURATION:${targetDuration}`,
        `#EXT-X-MEDIA-SEQUENCE:${segments[0].sequence}`,
        `#EXT-X-DISCONTINUITY-SEQUENCE:${discontinuitySequence}`
      ];

      for (const segment of segments) {
        if (segment.discontinuity) lines.push("#EXT-X-DISCONTINUITY");
        lines.push(`#EXTINF:${segment.duration.toFixed(3)},`);
        lines.push(segment.filename);
      }

      return new Response(lines.join("\n") + "\n", {
        headers: {
          ...cors,
          "Content-Type": "application/vnd.apple.mpegurl",
          "Cache-Control": "no-store, no-cache, must-revalidate"
        }
      });
    }

    const match = url.pathname.match(/^\/seg_([0-9]{8})\.ts$/);
    if (match) {
      const key = `${CONFIG.CHANNEL_PREFIX}seg_${match[1]}.ts`;
      const object = await this.env.HLS_BUCKET.get(key);
      if (!object) return new Response("Segment not found", { status: 404, headers: cors });
      return new Response(request.method === "HEAD" ? null : object.body, {
        headers: {
          ...cors,
          "Content-Type": "video/mp2t",
          "Content-Length": String(object.size),
          "Cache-Control": "public, max-age=30"
        }
      });
    }

    return new Response("Not Found", { status: 404, headers: cors });
  }

  async alarm() {
    // Retire the previous Durable Object instance. Its old persisted alarm must not
    // compete with the new live13-v2 instance after this deployment.
    if ((await this.ctx.storage.get("generation")) !== CONFIG.GENERATION) {
      await this.ctx.storage.put("status", "retired");
      return;
    }

    // Schedule the next ingestion window before starting this one.
    await this.ctx.storage.setAlarm(Date.now() + CONFIG.NEXT_ALARM_MS);
    await this.ctx.storage.put("status", "connecting");
    await this.ctx.storage.delete("lastError");

    const segmenter = new TsHlsSegmenter(this.env, this.ctx);
    await segmenter.initialize();

    const startedAt = Date.now();
    let retryDelay = CONFIG.RETRY_MIN_MS;
    let fatalStatus = false;

    while (Date.now() - startedAt < CONFIG.ALARM_RUN_MS) {
      let controller;
      let response;
      let reader;

      try {
        controller = new AbortController();
        const connectTimer = setTimeout(() => controller.abort(), CONFIG.CONNECT_TIMEOUT_MS);
        try {
          response = await fetch(this.env.SOURCE_URL, {
            method: "GET",
            redirect: "follow",
            headers: { "Accept": "*/*" },
            signal: controller.signal
          });
        } finally {
          clearTimeout(connectTimer);
        }

        if (!response.ok || !response.body) {
          const status = response.status;
          try { await response.body?.cancel(); } catch {}
          controller.abort();
          await this.ctx.storage.put("lastError", `Source returned HTTP ${status}`);
          if ([401, 403, 404, 410].includes(status)) {
            fatalStatus = true;
            break;
          }
          await sleep(retryDelay);
          retryDelay = Math.min(retryDelay * 2, CONFIG.RETRY_MAX_MS);
          continue;
        }

        await this.ctx.storage.put("status", "running");
        reader = response.body.getReader();
        let received = false;
        let connectionEnded = false;

        while (!connectionEnded && Date.now() - startedAt < CONFIG.ALARM_RUN_MS) {
          const result = await readWithTimeout(reader, CONFIG.IDLE_TIMEOUT_MS);
          if (result.timeout) {
            await this.ctx.storage.put("lastError", "Source idle timeout; reconnecting");
            await this.ctx.storage.put("reconnects", ((await this.ctx.storage.get("reconnects")) || 0) + 1);
            break;
          }
          if (result.value.done) {
            await this.ctx.storage.put("lastError", "Source connection ended; reconnecting");
            await this.ctx.storage.put("reconnects", ((await this.ctx.storage.get("reconnects")) || 0) + 1);
            break;
          }
          if (result.value.value && result.value.value.byteLength) {
            received = true;
            await segmenter.push(result.value.value);
          }
        }

        try { await reader.cancel(); } catch {}
        try { reader.releaseLock(); } catch {}
        reader = null;
        controller.abort();
        controller = null;

        await segmenter.endConnection();
        retryDelay = received ? CONFIG.RETRY_MIN_MS : Math.min(retryDelay * 2, CONFIG.RETRY_MAX_MS);
        if (Date.now() - startedAt < CONFIG.ALARM_RUN_MS) await sleep(retryDelay);
      } catch (error) {
        try { await reader?.cancel(); } catch {}
        try { controller?.abort(); } catch {}
        await segmenter.endConnection();
        await this.ctx.storage.put("lastError", String(error?.message || error).slice(0, 300));
        if (Date.now() - startedAt < CONFIG.ALARM_RUN_MS) {
          await sleep(retryDelay);
          retryDelay = Math.min(retryDelay * 2, CONFIG.RETRY_MAX_MS);
        }
      }

      if (fatalStatus) break;
    }

    await segmenter.endConnection();
    await this.ctx.storage.put("status", fatalStatus ? "source-auth-or-not-found-error" : "waiting-for-next-ingestion-window");
  }
}

class TsHlsSegmenter {
  constructor(env, ctx) {
    this.env = env;
    this.ctx = ctx;
    this.sequence = 1;
    this.segments = [];
    this.retiredSegments = [];
    this.targetDuration = CONFIG.MIN_TARGET_DURATION_SECONDS;
    this.carry = new Uint8Array(0);
    this.synced = false;
    this.pmtPid = null;
    this.videoPid = null;
    this.videoCodec = "h264";
    this.patPackets = [];
    this.pmtPackets = [];
    this.group = null;
    this.segmentPackets = [];
    this.segmentStart = 0;
    this.segmentEndAt = 0;
    this.segmentDiscontinuity = false;
    this.nextDiscontinuity = false;
    this.lastPcrTicks = null;
    this.awaitingReconnectPcr = false;
    this.skipUntilPcr = null;
    this.replaySkips = 0;
  }

  async initialize() {
    this.sequence = (await this.ctx.storage.get("nextSequence")) || 1;
    this.segments = (await this.ctx.storage.get("segments")) || [];
    this.retiredSegments = (await this.ctx.storage.get("retiredSegments")) || [];
    const storedTargetDuration = (await this.ctx.storage.get("targetDuration")) || CONFIG.MIN_TARGET_DURATION_SECONDS;
    const existingMaxDuration = this.segments.length
      ? Math.max(...this.segments.map(item => item.duration || 0))
      : CONFIG.TARGET_SEGMENT_SECONDS;
    // Preserve the target duration already implied by the published segments.
    // Lowering it mid-playlist can make existing clients stall or reject the stream.
    this.targetDuration = Math.max(CONFIG.MIN_TARGET_DURATION_SECONDS, storedTargetDuration, Math.ceil(existingMaxDuration));
    await this.ctx.storage.put("targetDuration", this.targetDuration);
    this.discontinuitySequence = (await this.ctx.storage.get("discontinuitySequence")) || 0;
    this.lastPcrTicks = await this.ctx.storage.get("lastPcrTicks");
    this.awaitingReconnectPcr = this.lastPcrTicks !== null && this.lastPcrTicks !== undefined;
    this.replaySkips = (await this.ctx.storage.get("replaySkips")) || 0;
    // Do not mark a discontinuity just because the Durable Object/alarm reconnects.
    // PCR continuity is checked when the next source connection begins.
    this.nextDiscontinuity = false;
    await this.cleanupRetiredSegments();
  }

  async cleanupRetiredSegments() {
    const now = Date.now();
    const keep = [];
    for (const item of this.retiredSegments) {
      if (item.deleteAfter > now) {
        keep.push(item);
        continue;
      }
      try {
        await this.env.HLS_BUCKET.delete(`${CONFIG.CHANNEL_PREFIX}${item.filename}`);
      } catch {
        // Keep failed deletions queued for the next cleanup pass.
        keep.push({ ...item, deleteAfter: now + 30000 });
      }
    }
    this.retiredSegments = keep;
    await this.ctx.storage.put("retiredSegments", this.retiredSegments);
  }

  async observePcr(packet) {
    const pcr = parsePcrTicks(packet);
    if (pcr === null) return this.skipUntilPcr !== null;

    if (this.awaitingReconnectPcr && this.lastPcrTicks !== null) {
      const delta = signedPcrDelta(pcr, this.lastPcrTicks);
      this.awaitingReconnectPcr = false;

      if (delta < -(CONFIG.PCR_REPLAY_GUARD_SECONDS * 27000000)) {
        const behindSeconds = -delta / 27000000;
        if (behindSeconds <= CONFIG.MAX_REPLAY_BEHIND_SECONDS) {
          // The provider has started this response from footage already emitted.
          // Skip the duplicate media until its PCR catches the last published edge.
          this.skipUntilPcr = (this.lastPcrTicks +
            CONFIG.PCR_REPLAY_GUARD_SECONDS * 27000000) % PCR_MODULUS;
          this.group = null;
          this.segmentPackets = [];
          this.segmentStart = 0;
          this.segmentEndAt = 0;
          this.replaySkips += 1;
          await this.ctx.storage.put("replaySkips", this.replaySkips);
          await this.ctx.storage.put("status", "skipping-replayed-media");
        } else {
          // A large clock reset is treated as a real new timeline.
          this.nextDiscontinuity = true;
        }
      } else if (delta > CONFIG.MAX_FORWARD_PCR_GAP_SECONDS * 27000000) {
        this.nextDiscontinuity = true;
      }
    }

    if (this.skipUntilPcr !== null) {
      if (signedPcrDelta(pcr, this.skipUntilPcr) < 0) return true;
      this.skipUntilPcr = null;
      await this.ctx.storage.put("status", "running");
    }

    this.lastPcrTicks = pcr;
    return false;
  }

  async push(chunk) {
    if (!chunk || !chunk.byteLength) return;
    const data = joinBytes(this.carry, chunk);
    let offset = 0;

    if (!this.synced) {
      let found = -1;
      for (let i = 0; i + 188 < data.length; i++) {
        if (data[i] === 0x47 && data[i + 188] === 0x47) {
          found = i;
          break;
        }
      }
      if (found < 0) {
        this.carry = data.length > 376 ? data.slice(data.length - 376) : data;
        return;
      }
      offset = found;
      this.synced = true;
    }

    while (offset + 188 <= data.length) {
      if (data[offset] !== 0x47) {
        this.synced = false;
        this.carry = data.slice(offset);
        return;
      }
      await this.processPacket(data.subarray(offset, offset + 188));
      offset += 188;
    }
    this.carry = data.slice(offset);
  }

  async processPacket(packet) {
    if (await this.observePcr(packet)) return;
    const pid = ((packet[1] & 0x1f) << 8) | packet[2];
    const payloadStart = (packet[1] & 0x40) !== 0;
    const adaptationControl = (packet[3] >> 4) & 0x03;
    if (adaptationControl === 0) return;

    let payloadOffset = 4;
    let randomAccess = false;
    if (adaptationControl & 0x02) {
      const adaptationLength = packet[4];
      if (adaptationLength > 0) randomAccess = (packet[5] & 0x40) !== 0;
      payloadOffset = 5 + adaptationLength;
    }
    const hasPayload = (adaptationControl & 0x01) !== 0 && payloadOffset < 188;
    const payload = hasPayload ? packet.subarray(payloadOffset) : null;

    if (pid === 0 && payloadStart && payload) {
      this.patPackets = [packet.slice()];
      const parsedPmtPid = parsePat(payload);
      if (parsedPmtPid !== null) this.pmtPid = parsedPmtPid;
    } else if (this.pmtPid !== null && pid === this.pmtPid && payloadStart && payload) {
      this.pmtPackets = [packet.slice()];
      const info = parsePmt(payload);
      if (info) {
        this.videoPid = info.pid;
        this.videoCodec = info.codec;
      }
    }

    const isVideoPesStart = this.videoPid !== null && pid === this.videoPid && payloadStart && payload &&
      payload.length >= 6 && payload[0] === 0 && payload[1] === 0 && payload[2] === 1;

    if (isVideoPesStart) {
      await this.finishGroup();
      this.group = {
        packets: [],
        startedAt: Date.now(),
        keyframe: randomAccess,
        scanTail: new Uint8Array(0)
      };
      this.group.packets.push(packet.slice());
      const esOffset = getPesPayloadOffset(payload);
      if (esOffset < payload.length) this.scanForKeyframe(this.group, payload.subarray(esOffset));
      return;
    }

    if (this.group) {
      this.group.packets.push(packet.slice());
      if (randomAccess) this.group.keyframe = true;
      if (pid === this.videoPid && payload && !payloadStart) {
        this.scanForKeyframe(this.group, payload);
      }
    }
  }

  scanForKeyframe(group, bytes) {
    if (group.keyframe || !bytes || !bytes.length) return;
    const data = joinBytes(group.scanTail, bytes);

    for (let i = 0; i + 4 < data.length; i++) {
      let header = -1;
      if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
        header = i + 3;
      } else if (i + 4 < data.length && data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 0 && data[i + 3] === 1) {
        header = i + 4;
      }
      if (header < 0 || header >= data.length) continue;

      if (this.videoCodec === "h264") {
        if ((data[header] & 0x1f) === 5) {
          group.keyframe = true;
          break;
        }
      } else if (this.videoCodec === "hevc") {
        const nalType = (data[header] >> 1) & 0x3f;
        if (nalType >= 16 && nalType <= 21) {
          group.keyframe = true;
          break;
        }
      } else if (this.videoCodec === "mpeg2") {
        if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1 && data[i + 3] === 0 && i + 5 < data.length) {
          if (((data[i + 5] >> 3) & 0x07) === 1) {
            group.keyframe = true;
            break;
          }
        }
      }
    }

    group.scanTail = data.slice(Math.max(0, data.length - 4));
  }

  async finishGroup() {
    const group = this.group;
    if (!group) return;
    this.group = null;

    if (this.segmentPackets.length === 0) {
      if (!group.keyframe) return;
      this.segmentDiscontinuity = this.nextDiscontinuity;
      this.nextDiscontinuity = false;
      this.segmentPackets = [
        ...this.patPackets.map(p => p.slice()),
        ...this.pmtPackets.map(p => p.slice()),
        ...group.packets
      ];
      this.segmentStart = group.startedAt;
      this.segmentEndAt = group.startedAt + 20;
      return;
    }

    const elapsed = (group.startedAt - this.segmentStart) / 1000;
    if (group.keyframe && elapsed >= CONFIG.TARGET_SEGMENT_SECONDS) {
      await this.writeSegment(Math.max(0.5, elapsed));
      this.segmentDiscontinuity = this.nextDiscontinuity;
      this.nextDiscontinuity = false;
      this.segmentPackets = [
        ...this.patPackets.map(p => p.slice()),
        ...this.pmtPackets.map(p => p.slice()),
        ...group.packets
      ];
      this.segmentStart = group.startedAt;
      this.segmentEndAt = group.startedAt + 20;
    } else {
      this.segmentPackets.push(...group.packets);
      this.segmentEndAt = group.startedAt + 20;
    }
  }

  async endConnection() {
    // Discard only the last unfinished PES group. Preserve and publish the
    // complete keyframe-led media already accumulated in segmentPackets.
    this.group = null;
    if (this.segmentPackets.length && this.segmentStart && this.segmentEndAt) {
      const duration = (this.segmentEndAt - this.segmentStart) / 1000;
      if (duration >= CONFIG.MIN_FLUSH_SEGMENT_SECONDS) {
        await this.writeSegment(duration);
      }
    }

    this.carry = new Uint8Array(0);
    this.synced = false;
    this.pmtPid = null;
    this.videoPid = null;
    this.videoCodec = "h264";
    this.patPackets = [];
    this.pmtPackets = [];
    this.group = null;
    this.segmentPackets = [];
    this.segmentStart = 0;
    this.segmentEndAt = 0;
    this.segmentDiscontinuity = false;
    this.awaitingReconnectPcr = this.lastPcrTicks !== null;
    this.skipUntilPcr = null;
    if (this.lastPcrTicks !== null) {
      await this.ctx.storage.put("lastPcrTicks", this.lastPcrTicks);
    }
    // A reconnection is not automatically a media discontinuity. The next
    // connection's PCR is compared with the previous high-water mark.
  }

  async writeSegment(duration) {
    if (!this.segmentPackets.length) return;
    const body = concatPackets(this.segmentPackets);
    const filename = `seg_${String(this.sequence).padStart(8, "0")}.ts`;
    const key = `${CONFIG.CHANNEL_PREFIX}${filename}`;

    await this.env.HLS_BUCKET.put(key, body, {
      httpMetadata: {
        contentType: "video/mp2t",
        cacheControl: "public, max-age=30"
      }
    });

    this.segments.push({
      sequence: this.sequence,
      filename,
      duration: Number(duration.toFixed(3)),
      discontinuity: this.segmentDiscontinuity
    });
    this.sequence += 1;

    // HLS target duration is an integer and must cover the longest segment.
    // Keep it non-decreasing for this live playlist.
    this.targetDuration = Math.max(CONFIG.MIN_TARGET_DURATION_SECONDS, this.targetDuration, Math.ceil(duration));

    const playlistDurationBeforeTrim = this.segments.reduce(
      (sum, item) => sum + item.duration, 0
    );
    const requiredWindowSeconds = Math.max(
      CONFIG.PLAYLIST_WINDOW_SECONDS,
      3 * this.targetDuration
    );

    let currentDuration = playlistDurationBeforeTrim;
    const removed = [];
    while (this.segments.length > CONFIG.MIN_PLAYLIST_SEGMENTS) {
      const oldest = this.segments[0];
      if (currentDuration - oldest.duration < requiredWindowSeconds) break;
      removed.push(this.segments.shift());
      currentDuration -= oldest.duration;
    }

    // Keep retired segments briefly so clients holding the previous playlist
    // can finish fetching them. This is a rolling live buffer, not an archive.
    const now = Date.now();
    for (const item of removed) {
      this.retiredSegments.push({
        filename: item.filename,
        deleteAfter: now + Math.ceil((item.duration + playlistDurationBeforeTrim) * 1000)
      });
    }

    // HLS requires this counter when discontinuity tags roll out of the live window.
    this.discontinuitySequence += removed.filter(item => item.discontinuity).length;

    await this.ctx.storage.put("nextSequence", this.sequence);
    await this.ctx.storage.put("segments", this.segments);
    await this.ctx.storage.put("retiredSegments", this.retiredSegments);
    await this.ctx.storage.put("targetDuration", this.targetDuration);
    await this.ctx.storage.put("discontinuitySequence", this.discontinuitySequence);
    if (this.lastPcrTicks !== null) {
      await this.ctx.storage.put("lastPcrTicks", this.lastPcrTicks);
    }
    await this.ctx.storage.put("lastSegmentAt", now);
    await this.cleanupRetiredSegments();
    this.segmentPackets = [];
  }
}

const PCR_MODULUS = (2 ** 33) * 300;

function parsePcrTicks(packet) {
  const adaptationControl = (packet[3] >> 4) & 0x03;
  if (!(adaptationControl & 0x02) || packet[4] < 7) return null;
  const flags = packet[5];
  if (!(flags & 0x10)) return null;
  const p = packet.subarray(6, 12);
  const base =
    p[0] * 33554432 +
    p[1] * 131072 +
    p[2] * 512 +
    p[3] * 2 +
    (p[4] >> 7);
  const extension = ((p[4] & 0x01) << 8) | p[5];
  return base * 300 + extension;
}

function signedPcrDelta(a, b) {
  let delta = (a - b) % PCR_MODULUS;
  if (delta < 0) delta += PCR_MODULUS;
  if (delta > PCR_MODULUS / 2) delta -= PCR_MODULUS;
  return delta;
}

function parsePat(payload) {
  if (!payload || payload.length < 8) return null;
  const pointer = payload[0];
  const start = 1 + pointer;
  if (start + 12 > payload.length || payload[start] !== 0x00) return null;
  const sectionLength = ((payload[start + 1] & 0x0f) << 8) | payload[start + 2];
  const end = Math.min(start + 3 + sectionLength - 4, payload.length);
  for (let i = start + 8; i + 4 <= end; i += 4) {
    const program = (payload[i] << 8) | payload[i + 1];
    const pid = ((payload[i + 2] & 0x1f) << 8) | payload[i + 3];
    if (program !== 0) return pid;
  }
  return null;
}

function parsePmt(payload) {
  if (!payload || payload.length < 16) return null;
  const pointer = payload[0];
  const start = 1 + pointer;
  if (start + 16 > payload.length || payload[start] !== 0x02) return null;
  const sectionLength = ((payload[start + 1] & 0x0f) << 8) | payload[start + 2];
  const end = Math.min(start + 3 + sectionLength - 4, payload.length);
  const programInfoLength = ((payload[start + 10] & 0x0f) << 8) | payload[start + 11];
  let offset = start + 12 + programInfoLength;
  while (offset + 5 <= end) {
    const streamType = payload[offset];
    const pid = ((payload[offset + 1] & 0x1f) << 8) | payload[offset + 2];
    const infoLength = ((payload[offset + 3] & 0x0f) << 8) | payload[offset + 4];
    if (streamType === 0x1b) return { pid, codec: "h264" };
    if (streamType === 0x24) return { pid, codec: "hevc" };
    if (streamType === 0x02) return { pid, codec: "mpeg2" };
    offset += 5 + infoLength;
  }
  return null;
}

function getPesPayloadOffset(payload) {
  if (payload.length >= 9 && (payload[6] & 0xc0) === 0x80) {
    return Math.min(payload.length, 9 + payload[8]);
  }
  return Math.min(payload.length, 6);
}

function joinBytes(a, b) {
  if (!a || a.length === 0) return b.slice();
  if (!b || b.length === 0) return a.slice();
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function concatPackets(packets) {
  let total = 0;
  for (const packet of packets) total += packet.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const packet of packets) {
    out.set(packet, offset);
    offset += packet.length;
  }
  return out;
}

async function readWithTimeout(reader, timeoutMs) {
  let timer;
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => resolve({ timeout: true }), timeoutMs);
  });
  const read = reader.read().then(value => ({ timeout: false, value }));
  try {
    return await Promise.race([read, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}
