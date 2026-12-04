// Clip and thumbnail cache. Clips are fetched from the HomeBase when played or prefetched, muxed to MP4
// with ffmpeg and kept until the cache exceeds its size budget; then the oldest recordings go first.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { repairThumbnail } from "./thumbnail.mjs";
import { FRESH_MS, oldestFirst } from "./retention.mjs";

export class ClipCache {
  #client;
  #wired;
  #dir;
  #maxBytes;
  #minFreeBytes;
  #log;
  #startOf;
  #inflight = new Map();

  /** `startOf(eventId)` gives when an event was recorded (epoch ms), so eviction can go oldest first. */
  constructor(client, wired, config, log, startOf = () => null) {
    this.#client = client;
    this.#wired = wired;
    this.#dir = path.join(config.dataDir, "cache");
    // 0 = no cache limit of its own: only the minimum free space on the disk bounds it.
    this.#maxBytes = config.cacheMaxMb > 0 ? config.cacheMaxMb * 1024 * 1024 : Infinity;
    this.#minFreeBytes = config.minFreeMb * 1024 * 1024;
    this.#log = log;
    this.#startOf = startOf;
    fs.mkdirSync(this.#dir, { recursive: true });
    for (const file of fs.readdirSync(this.#dir)) {
      if (/\.(mp4|jpg)$/.test(file) && !/\.v2\.(mp4|jpg)$/.test(file)) fs.rmSync(path.join(this.#dir, file));
    }
  }

  /**
   * Carry cached files over from bare record ids to station-qualified ones. Wired cameras all counted
   * from 1, so their old files may belong to another camera's event: drop those, they are cut again
   * from the archive or fetched again as a thumbnail.
   */
  adoptLegacy(legacy) {
    let moved = 0, dropped = 0;
    for (const { legacyId, event } of legacy) {
      for (const ext of ["mp4", "jpg"]) {
        const old = path.join(this.#dir, `${legacyId}.v2.${ext}`);
        if (!fs.existsSync(old)) continue;
        const target = ext === "mp4" ? this.clipPath(event) : this.thumbPath(event);
        // A wired camera is its own station; the wired list itself is only known once Eufy is connected.
        if (event.station === event.device || fs.existsSync(target)) { fs.rmSync(old); dropped++; }
        else { fs.renameSync(old, target); moved++; }
      }
    }
    for (const file of fs.readdirSync(this.#dir)) {
      if (/^\d+\.v2\.(mp4|jpg)$/.test(file)) { fs.rmSync(path.join(this.#dir, file)); dropped++; }
    }
    if (moved || dropped) this.#log.info(`cache: ${moved} files renamed to station ids, ${dropped} dropped`);
  }

  // v2: clips cached before the completeness and channel checks may be truncated or mixed up.
  clipPath(event) {
    return path.join(this.#dir, `${event.id}.v2.mp4`);
  }

  thumbPath(event) {
    return path.join(this.#dir, `${event.id}.v2.jpg`);
  }

  has(event) {
    return fs.existsSync(this.clipPath(event));
  }

  /** False when the event can never get a clip, so the UI can say so instead of offering play. */
  playable(event) {
    return this.#wired?.has(event.station) ? this.has(event) || this.#wired.covers(event) : true;
  }

  hasThumbnail(event) {
    return fs.existsSync(this.thumbPath(event));
  }

  get dir() {
    return this.#dir;
  }

  /**
   * Cached clips as { file, size, at, fresh }: `at` is when the event was recorded (the download time for
   * an event the index no longer knows), `fresh` marks a clip fetched minutes ago that may still be playing.
   */
  items() {
    const now = Date.now();
    return fs.readdirSync(this.#dir).filter(f => f.endsWith(".mp4")).flatMap(f => {
      const file = path.join(this.#dir, f);
      let stat;
      try {
        stat = fs.statSync(file);
      } catch {
        return [];
      }
      // A block cut for the moment view carries its start in the name: moment-<serial>-<from>-<to>.mp4.
      const block = /^moment-[A-Za-z0-9]+-(\d+)-\d+\.mp4$/.exec(f);
      const at = block ? Number(block[1]) : this.#startOf(f.replace(/\.v2\.mp4$/, "")) ?? stat.mtimeMs;
      return [{ file, size: stat.size, at, fresh: now - stat.mtimeMs < FRESH_MS }];
    });
  }

  /** When the oldest cached clip was recorded (epoch ms), or null when there is none. */
  oldest() {
    const items = this.items();
    return items.length ? Math.min(...items.map(i => i.at)) : null;
  }

  /** Bytes of cached clips. */
  size() {
    return this.items().reduce((sum, c) => sum + c.size, 0);
  }

  /** The configured budget, lowered when the disk would otherwise drop below the minimum free space. */
  budget() {
    const disk = fs.statfsSync(this.#dir);
    return Math.max(0, Math.min(this.#maxBytes, this.size() + disk.bavail * disk.bsize - this.#minFreeBytes));
  }

  /** Path to a playable MP4 for the event, downloading it once even when requested concurrently. */
  clip(event, { background = false } = {}) {
    const file = this.clipPath(event);
    if (fs.existsSync(file)) return Promise.resolve(file);
    return this.#once(`clip:${event.id}`, async () => {
      const started = Date.now();
      this.#log.info(`clip ${event.id}: ${background ? "prefetch" : "requested"}`);
      // A wired camera's own recording is encrypted with a key the account never hands out; its clip is
      // cut from the RTSP archive this service keeps instead.
      if (this.#wired?.has(event.station)) {
        await this.#wired.cut(event, file);
        this.#log.info(`clip ${event.id}: ${(fs.statSync(file).size / 1e6).toFixed(1)} MB cut from the archive in ${((Date.now() - started) / 1000).toFixed(1)} s`);
        this.evict();
        return file;
      }
      const { video, audio, fps, stats } = await this.#client.downloadClip(event, { background });
      await mux(video, audio, fps, file);
      this.#log.info(`clip ${event.id}: ${(fs.statSync(file).size / 1e6).toFixed(1)} MB in ${((Date.now() - started) / 1000).toFixed(1)} s ${JSON.stringify(stats)}`);
      this.evict();
      return file;
    });
  }

  /** A stretch of a wired camera's archive as an MP4 (see WiredCameras.block), cut once and then cached. */
  range(serial, from, to) {
    const file = path.join(this.#dir, `moment-${serial}-${from}-${to}.mp4`);
    if (fs.existsSync(file)) return Promise.resolve(file);
    return this.#once(`range:${serial}:${from}:${to}`, async () => {
      await this.#wired.cutRange(serial, from, to, file);
      this.evict();
      return file;
    });
  }

  thumbnail(event, { background = false } = {}) {
    const file = this.thumbPath(event);
    if (fs.existsSync(file)) return Promise.resolve(file);
    return this.#once(`thumb:${event.id}`, async () => {
      const data = await this.#client.thumbnail(event.station, event.thumb, { background });
      if (!data?.length) throw new Error("empty thumbnail");
      fs.writeFileSync(file, repairThumbnail(data));
      return file;
    });
  }

  #once(key, task) {
    if (!this.#inflight.has(key)) {
      this.#inflight.set(key, task().finally(() => this.#inflight.delete(key)));
    }
    return this.#inflight.get(key);
  }

  /** Remove the oldest recordings once the cache is over budget; thumbnails are small and stay. */
  evict() {
    const clips = this.items();
    const over = clips.reduce((sum, c) => sum + c.size, 0) - this.budget();
    if (over <= 0) return;
    for (const clip of oldestFirst(clips, over)) fs.rmSync(clip.file, { force: true });
  }
}

/** Wrap H.264 and ADTS AAC into a faststart MP4 without re-encoding video. */
async function mux(video, audio, fps, file) {
  const tmp = `${file}.tmp`;
  fs.mkdirSync(tmp, { recursive: true });
  try {
    const h264 = path.join(tmp, "v.h264");
    const aac = path.join(tmp, "a.aac");
    fs.writeFileSync(h264, video);
    const args = ["-loglevel", "error", "-y", "-fflags", "+genpts", "-r", String(fps), "-i", h264];
    if (audio.length) {
      fs.writeFileSync(aac, audio);
      args.push("-f", "aac", "-i", aac, "-map", "0:v:0", "-map", "1:a:0", "-c:a", "aac");
    }
    args.push("-c:v", "copy", "-movflags", "+faststart", path.join(tmp, "out.mp4"));
    await run("ffmpeg", args);
    fs.renameSync(path.join(tmp, "out.mp4"), file);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", chunk => (stderr += chunk));
    child.on("error", reject);
    child.on("close", code => (code === 0 ? resolve() : reject(new Error(`${command} exited ${code}: ${stderr.slice(0, 300)}`))));
  });
}
