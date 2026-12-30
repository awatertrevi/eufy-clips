// An in-memory index of one wired camera's archive directory. A camera adds a segment every 30 s, so after a
// month its directory holds close to a hundred thousand files. Listing it for every question took a second on
// a Raspberry Pi, during which the whole service stood still: the page, a cached clip, the P2P heartbeats.
// So the directory is listed once, and a watcher keeps the index up to date from there.
import fs from "node:fs";
import path from "node:path";
import { FRESH_MS } from "./retention.mjs";

export const SEGMENT_SECONDS = 30;
// A segment never outlives its clock slot by much, so anything beyond this is not one long recording
// but the hole an outage left: without the cap a seven-hour gap looks like one very long segment and
// the archive would claim to cover events it has no video of.
export const MAX_SEGMENT_MS = SEGMENT_SECONDS * 1500;
// How many files the background pass that collects sizes looks at in one go.
const STAT_BATCH = 64;

const hours = new Map();

/** "20261125-002448.ts" (local time, as ffmpeg's strftime writes it) → epoch ms, or null for another file. */
export function segmentStart(file) {
  if (!/^\d{8}-\d{6}\.ts$/.test(file)) return null;
  // Building a local Date is most of the work of a scan, and 120 segments share each hour.
  const key = file.slice(0, 11);
  let hour = hours.get(key);
  if (hour === undefined) {
    hour = new Date(+key.slice(0, 4), key.slice(4, 6) - 1, +key.slice(6, 8), +key.slice(9, 11)).getTime();
    if (hours.size > 20_000) hours.clear();
    hours.set(key, hour);
  }
  return hour + (file.slice(11, 13) * 60 + +file.slice(13, 15)) * 1000;
}

export class SegmentIndex {
  #dir;
  /** { name, start, size }, oldest first; `size` is null until it is known. */
  #list = [];
  #bytes = 0;
  /** The directory's mtime the list matches; null = never listed. A difference means a change was missed. */
  #dirTime = null;
  #watcher = null;
  #closed = false;
  #sizing = false;

  constructor(dir) {
    this.#dir = dir;
  }

  /** Stop watching. The index still answers, listing the directory again whenever that changed. */
  close() {
    this.#closed = true;
    this.#watcher?.close();
    this.#watcher = null;
  }

  get length() {
    this.#refresh();
    return this.#list.length;
  }

  first() {
    this.#refresh();
    return this.#list.length ? this.#segment(0) : null;
  }

  /** The newest segment. Usually it is still being written; its end is how far the recorder has got. */
  last() {
    this.#refresh();
    return this.#list.length ? this.#segment(this.#list.length - 1) : null;
  }

  /** The segments that overlap (from, to), oldest first, as { file, start, end }. */
  between(from, to) {
    this.#refresh();
    const out = [];
    for (let i = this.#position(from - MAX_SEGMENT_MS); i < this.#list.length && this.#list[i].start < to; i++) {
      const segment = this.#segment(i);
      if (segment.end > from) out.push(segment);
    }
    return out;
  }

  /**
   * Segments as { file, size, at, fresh } for the disk retention, oldest first. With `bytes` only as many as it
   * takes to free that much, so making room does not mean looking at the whole archive.
   */
  items(bytes = Infinity) {
    this.#refresh();
    const now = Date.now();
    const out = [];
    let freed = 0;
    for (const entry of this.#list) {
      if (freed >= bytes) break;
      const file = path.join(this.#dir, entry.name);
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      if (!stat) continue;
      this.#setSize(entry, stat.size);
      const fresh = now - stat.mtimeMs < FRESH_MS;
      if (!fresh) freed += stat.size;
      out.push({ file, size: stat.size, at: entry.start, fresh });
    }
    return out;
  }

  /** Every segment as { file, start, size } from memory; a size not seen yet is looked up. */
  entries() {
    this.#refresh();
    return this.#list.map(entry => {
      const file = `${this.#dir}/${entry.name}`;
      if (!entry.size) this.#setSize(entry, fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0);
      return { file, start: entry.start, size: entry.size };
    });
  }

  /** { files, bytes, oldest }; just after a start `bytes` still grows while the sizes are being collected. */
  summary() {
    this.#refresh();
    return { files: this.#list.length, bytes: this.#bytes, oldest: this.#list[0]?.start ?? null };
  }

  /** Delete a segment's file and forget it. */
  remove(file) {
    fs.rmSync(file, { force: true });
    if (this.#dirTime === null) return;
    this.#drop(path.basename(file));
    this.#dirTime = this.#mtime();
  }

  /** List the directory again at the next question, in case the watcher missed something. */
  invalidate() {
    this.#dirTime = null;
  }

  #mtime() {
    return fs.statSync(this.#dir, { throwIfNoEntry: false })?.mtimeMs ?? null;
  }

  /** One stat when nothing was missed, which is the normal case. */
  #refresh() {
    const time = this.#mtime();
    if (time !== null && time === this.#dirTime) return;
    if (time === null) {
      this.#list = [];
      this.#bytes = 0;
      this.#dirTime = null;
      return;
    }
    // Watch before listing, so a segment that starts in between is not lost.
    this.#watch();
    const sizes = new Map(this.#list.map(e => [e.name, e.size]));
    // The segment that was the newest has grown since.
    if (this.#list.length) sizes.delete(this.#list.at(-1).name);
    this.#list = [];
    this.#bytes = 0;
    for (const name of fs.readdirSync(this.#dir)) {
      const start = segmentStart(name);
      if (start === null) continue;
      const size = sizes.get(name) ?? null;
      this.#list.push({ name, start, size });
      this.#bytes += size ?? 0;
    }
    this.#list.sort((a, b) => a.start - b.start);
    this.#dirTime = time;
    this.#collectSizes();
  }

  #watch() {
    if (this.#watcher || this.#closed) return;
    try {
      this.#watcher = fs.watch(this.#dir, { persistent: false }, (event, name) => {
        // "change" is the recorder writing to the newest segment, dozens of times a second.
        if (event === "rename") this.#changed(name);
      });
      this.#watcher.on("error", () => {
        this.#watcher?.close();
        this.#watcher = null;
      });
    } catch {
      // No watcher (out of inotify watches, a network disk): the directory's mtime still tells.
    }
  }

  /** The watcher saw a file appear or disappear. */
  #changed(name) {
    if (this.#dirTime === null) return;
    if (!name) return this.invalidate();
    const start = segmentStart(name);
    if (start !== null) {
      const stat = fs.statSync(path.join(this.#dir, name), { throwIfNoEntry: false });
      if (!stat) this.#drop(name);
      else if (this.#find(name) < 0) {
        const previous = this.#list.at(-1);
        this.#list.splice(this.#position(start), 0, { name, start, size: null });
        // The segment before it is finished now, so this is its final size.
        if (previous) this.#setSize(previous, fs.statSync(path.join(this.#dir, previous.name), { throwIfNoEntry: false })?.size ?? 0);
      }
    }
    this.#dirTime = this.#mtime();
  }

  /** Index of the first entry that starts at or after `time`. */
  #position(time) {
    let low = 0;
    let high = this.#list.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (this.#list[mid].start < time) low = mid + 1;
      else high = mid;
    }
    return low;
  }

  #find(name) {
    const i = this.#position(segmentStart(name));
    return this.#list[i]?.name === name ? i : -1;
  }

  #drop(name) {
    const i = this.#find(name);
    if (i < 0) return;
    const [entry] = this.#list.splice(i, 1);
    this.#bytes -= entry.size ?? 0;
  }

  #setSize(entry, size) {
    this.#bytes += size - (entry.size ?? 0);
    entry.size = size;
  }

  #segment(i) {
    const { name, start } = this.#list[i];
    const file = path.join(this.#dir, name);
    // The next file starting later does not mean this one ran that long: between the two there may be
    // hours in which nothing was recorded at all, so a segment never reaches past its own slot.
    const limit = start + MAX_SEGMENT_MS;
    if (i + 1 < this.#list.length) return { file, start, end: Math.min(this.#list[i + 1].start, limit) };
    const written = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? start;
    return { file, start, end: Math.min(Math.max(start, written), limit) };
  }

  /** Look up the unknown sizes in the background, a few files at a time, so nobody waits for it. */
  async #collectSizes() {
    if (this.#sizing || this.#closed) return;
    this.#sizing = true;
    try {
      // Again until none is left: a new listing halfway replaces the entries this pass was working on.
      for (let unknown; !this.#closed && (unknown = this.#list.filter(e => e.size === null)).length;) {
        for (let i = 0; i < unknown.length && !this.#closed; i += STAT_BATCH) {
          await Promise.all(unknown.slice(i, i + STAT_BATCH).map(async entry => {
            const stat = await fs.promises.stat(path.join(this.#dir, entry.name)).catch(() => null);
            // A deleted file counts for nothing; the next look at the directory drops it.
            if (entry.size === null && this.#list[this.#find(entry.name)] === entry) this.#setSize(entry, stat?.size ?? 0);
          }));
        }
      }
    } finally {
      this.#sizing = false;
    }
  }
}
