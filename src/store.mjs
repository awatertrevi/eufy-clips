// Event index persisted as one JSON file; a HomeBase holds a few thousand records, which fits in memory.
import fs from "node:fs";
import path from "node:path";

const DETECTION = { 1: "motion", 2: "person", 3: "pet", 4: "vehicle", 5: "crying", 6: "sound" };

/**
 * Event ids are unique per station only: every camera with its own database (the wired T8410s) counts
 * from 1, so the station serial is part of the id.
 */
export const eventId = (station, record) => `${station}-${record}`;

/** Project a history_record_info row (plus its crop pictures) to what the UI and clip fetcher need. */
export function toEvent(row, pictures = []) {
  return {
    id: eventId(row.station_sn, row.record_id),
    station: row.station_sn,
    device: row.device_sn,
    start: row.start_time,
    end: row.end_time,
    frames: row.frame_num,
    path: row.storage_path,
    thumb: row.thumb_path,
    cipher: row.cipher_id,
    detections: [...new Set(pictures.map(p => DETECTION[p.detection_type] ?? `type${p.detection_type}`))],
  };
}

/**
 * Normalise a time bound from the UI ("2026-12-03T19:48" or with seconds, T or space) to the format of
 * event.start, so bounds compare as strings. A bound without seconds covers its whole minute: pass "59"
 * for an upper bound. Returns undefined for anything else.
 */
export function timeBound(value, seconds = "00") {
  const m = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2})(?::(\d{2}))?)?$/.exec(value ?? "");
  if (!m) return undefined;
  return `${m[1]} ${m[2] ?? (seconds === "59" ? "23:59" : "00:00")}:${m[3] ?? seconds}`;
}

/** What an event was detected as for filtering: its AI detections, or "motion" when it has none. */
export const kinds = event => (event.detections?.length ? event.detections : ["motion"]);

export class EventStore {
  #file;
  #events = new Map();
  #dirty = false;
  /** Events loaded with a bare record id (before ids included the station), as { legacyId, event }. */
  legacy = [];

  constructor(dataDir) {
    this.#file = path.join(dataDir, "events.json");
    try {
      for (const event of JSON.parse(fs.readFileSync(this.#file, "utf8"))) {
        if (typeof event.id === "number") {
          this.legacy.push({ legacyId: event.id, event });
          event.id = eventId(event.station, event.id);
          this.#dirty = true;
        }
        this.#events.set(event.id, event);
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    setInterval(() => this.flush(), 30_000).unref();
  }

  /** Insert or update events; returns how many were new. */
  upsert(events) {
    let added = 0;
    for (const event of events) {
      if (!this.#events.has(event.id)) added++;
      this.#events.set(event.id, event);
    }
    if (events.length) this.#dirty = true;
    return added;
  }

  get(id) {
    return this.#events.get(id);
  }

  /**
   * `from` and `to` are inclusive and in the format of event.start (see timeBound). `detections` keeps events
   * with at least one of those kinds (see kinds()).
   */
  list({ stations, devices, detections, before, from, to, limit = 100 } = {}) {
    return [...this.#events.values()]
      .filter(e => (!stations || stations.includes(e.station)) && (!devices || devices.includes(e.device)) && (!before || e.start < before) && (!from || e.start >= from) && (!to || e.start <= to))
      .filter(e => !detections || kinds(e).some(k => detections.includes(k)))
      .sort((a, b) => (a.start < b.start ? 1 : -1))
      .slice(0, limit);
  }

  countsByDevice(stations) {
    const counts = {};
    for (const e of this.#events.values()) if (!stations || stations.includes(e.station)) counts[e.device] = (counts[e.device] ?? 0) + 1;
    return counts;
  }

  /** How many events there are of each kind, so the UI only offers kinds that occur. */
  countsByDetection(stations) {
    const counts = {};
    for (const e of this.#events.values()) {
      if (stations && !stations.includes(e.station)) continue;
      for (const k of kinds(e)) counts[k] = (counts[k] ?? 0) + 1;
    }
    return counts;
  }

  flush() {
    if (!this.#dirty) return;
    const tmp = `${this.#file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify([...this.#events.values()]));
    fs.renameSync(tmp, this.#file);
    this.#dirty = false;
  }
}
