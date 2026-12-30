// Disk-level retention. The clip cache and the wired archive each have their own (optional) limits, but
// the disk they share is the one budget that always applies: when it runs low, the oldest material goes
// first, whichever kind it is, so the disk holds the longest unbroken history it can.
import fs from "node:fs";

const INTERVAL_MS = 5 * 60_000;
// A file written this recently is a segment still being recorded or a clip that was just fetched for
// someone and may still be streaming; it is never the one that makes room.
export const FRESH_MS = 10 * 60_000;

/**
 * Which items to delete to free `bytes`: the oldest first (by `at`, the moment the footage was recorded),
 * skipping fresh ones. Items are { file, size, at, fresh }.
 */
export function oldestFirst(items, bytes) {
  const out = [];
  let freed = 0;
  for (const item of [...items].filter(i => !i.fresh).sort((a, b) => a.at - b.at)) {
    if (freed >= bytes) break;
    out.push(item);
    freed += item.size;
  }
  return out;
}

// A disk counts as full once its footage reaches the reserve: from there the oldest makes room for the newest.
const WARN_PCT = 85;
const FULL_PCT = 98;

/**
 * How full a disk is for the UI's meter: the share taken of the space above the reserve retention keeps
 * free (0–100), and whether that is ok, warn (nearly there) or full (old footage is being replaced).
 */
export function diskLevel({ freeBytes, totalBytes, minFreeBytes }) {
  const usable = totalBytes - minFreeBytes;
  const usedPct = usable > 0 ? Math.min(100, Math.max(0, Math.round((totalBytes - freeBytes) / usable * 100))) : 100;
  return { usedPct, level: usedPct >= FULL_PCT ? "full" : usedPct >= WARN_PCT ? "warn" : "ok" };
}

export class DiskRetention {
  #sources;
  #minFreeBytes;
  #log;
  #free;
  #timer = null;
  #summary = {};

  /**
   * Sources are { name, dir, items(bytes) } where items() lists what may be deleted, as for oldestFirst; it may
   * leave out what is not needed to free `bytes`. A source too large to list on every run also has summary(),
   * which gives { files, bytes, oldest } without listing, and one that keeps its own index has remove(file).
   * `free(dir)` (bytes available) is only replaced in tests.
   */
  constructor(sources, config, log, { free = freeBytes } = {}) {
    this.#sources = sources;
    this.#free = free;
    this.#minFreeBytes = config.minFreeMb * 1024 * 1024;
    this.#log = log;
  }

  start() {
    this.run();
    this.#timer ??= setInterval(() => this.run(), INTERVAL_MS).unref();
  }

  stop() {
    clearInterval(this.#timer);
    this.#timer = null;
  }

  /** Free space on every disk that is below the minimum by deleting the oldest items stored on it. */
  run() {
    for (const group of this.#disks()) {
      const free = this.#free(group.dir);
      const short = free === null ? 0 : Math.max(0, this.#minFreeBytes - free);
      const items = group.sources.flatMap(s => (s.summary && !short ? [] : s.items(short || undefined)).map(item => ({ ...item, source: s })));
      const victims = oldestFirst(items, short);
      let freed = 0;
      const removed = new Set();
      for (const item of victims) {
        try {
          if (item.source.remove) item.source.remove(item.file);
          else fs.rmSync(item.file, { force: true });
          freed += item.size;
          removed.add(item);
        } catch (error) {
          this.#log.warn(`retention: ${item.file}: ${error.message}`);
        }
      }
      for (const source of group.sources) {
        if (source.summary) continue;
        this.#summary[source.name] = summarize(items.filter(i => i.source === source && !removed.has(i)));
      }
      if (!short) continue;
      if (victims.length) {
        const until = new Date(victims.at(-1).at).toISOString();
        this.#log.info(`retention: disk below ${mb(this.#minFreeBytes)} free, removed ${victims.length} oldest files (${mb(freed)}, up to ${until})`);
      } else {
        this.#log.warn(`retention: disk below ${mb(this.#minFreeBytes)} free and nothing left to remove`);
      }
    }
  }

  /**
   * Per source how much is stored and from when (as of the last run, since counting a large archive
   * means a stat per file) or from the source's own summary, plus the disk it is on right now.
   */
  status() {
    return Object.fromEntries(this.#sources.map(s => {
      let disk = null;
      try {
        const st = fs.statfsSync(s.dir);
        disk = { freeBytes: st.bavail * st.bsize, totalBytes: st.blocks * st.bsize, minFreeBytes: this.#minFreeBytes };
        Object.assign(disk, diskLevel(disk));
      } catch {}
      const summary = s.summary ? describe(s.summary()) : this.#summary[s.name] ?? summarize([]);
      return [s.name, { ...summary, disk }];
    }));
  }

  /** Sources grouped by the filesystem their directory is on, so each disk is judged on its own. */
  #disks() {
    const groups = new Map();
    for (const source of this.#sources) {
      let dev;
      try {
        dev = fs.statSync(source.dir).dev;
      } catch {
        continue;
      }
      if (!groups.has(dev)) groups.set(dev, { dir: source.dir, sources: [] });
      groups.get(dev).sources.push(source);
    }
    return groups.values();
  }
}

function summarize(items) {
  const oldest = items.reduce((min, i) => Math.min(min, i.at), Infinity);
  return describe({ files: items.length, bytes: items.reduce((sum, i) => sum + i.size, 0), oldest: Number.isFinite(oldest) ? oldest : null });
}

const describe = ({ files, bytes, oldest }) => ({ files, bytes, oldest: oldest === null ? null : new Date(oldest).toISOString() });

function freeBytes(dir) {
  try {
    const st = fs.statfsSync(dir);
    return st.bavail * st.bsize;
  } catch {
    return null;
  }
}

const mb = bytes => `${Math.round(bytes / 1024 / 1024)} MB`;
