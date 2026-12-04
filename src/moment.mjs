// The moment view: every camera around one point in time. Wired cameras record continuously, so they
// get the stretches of archive they have; HomeBase cameras only record on motion, so they get their events.
import { localStamp, localTime } from "./wired.mjs";

export const DEFAULT_SPAN_MS = 10 * 60_000;
const MAX_SPAN_MS = 2 * 3_600_000;

/**
 * What every camera has in [at - span/2, at + span/2], times in epoch ms:
 * { at, from, to, cameras: [{ serial, name, members, wired, ranges, events }] }. A wired camera's `serial`
 * is the member that records; `ranges` are [start, end] pairs of archive, `events` the index's events.
 */
export function moment({ cameras, wired, store, at, span = DEFAULT_SPAN_MS }) {
  span = Math.min(Math.max(span, 60_000), MAX_SPAN_MS);
  const from = at - span / 2;
  const to = at + span / 2;
  return {
    at,
    from,
    to,
    cameras: cameras.map(camera => {
      const members = camera.members ?? [camera.serial];
      const recorder = members.find(m => wired?.has(m));
      const events = store.list({ devices: members, from: localStamp(from - 5 * 60_000), to: localStamp(to), limit: 500 })
        .map(e => ({ id: e.id, start: localTime(e.start), end: localTime(e.end) ?? localTime(e.start), detections: e.detections }))
        // An event that started before the window but is still running in it counts too.
        .filter(e => e.start !== null && e.end >= from)
        .sort((a, b) => a.start - b.start);
      return {
        serial: recorder ?? camera.serial,
        name: camera.name,
        members,
        wired: Boolean(recorder),
        ranges: recorder ? wired.ranges(recorder, from, to) : [],
        events,
      };
    }),
  };
}
