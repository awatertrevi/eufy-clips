import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventStore, toEvent, timeBound } from "../src/store.mjs";
import { ClipCache } from "../src/clips.mjs";

const log = { info() {}, warn() {} };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "eufy-clips-"));
const row = (station, record) => ({ record_id: record, station_sn: station, device_sn: station, start_time: "2026-11-25 19:14:29", storage_path: "/x.dat" });

test("two wired cameras with the same record id are two events", () => {
  const store = new EventStore(tmp());
  store.upsert([toEvent(row("T8410MEERKOET", 2)), toEvent(row("T8410REINDER", 2))]);
  assert.equal(store.get("T8410MEERKOET-2").station, "T8410MEERKOET");
  assert.equal(store.get("T8410REINDER-2").station, "T8410REINDER");
});

test("events saved with bare record ids are loaded with station ids", () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "events.json"), JSON.stringify([{ id: 1607431, station: "T8010HB", device: "T8113CAM" }]));
  const store = new EventStore(dir);
  assert.equal(store.get("T8010HB-1607431").device, "T8113CAM");
  assert.deepEqual(store.legacy.map(l => l.legacyId), [1607431]);
});

test("legacy cache files: HomeBase clips are kept, wired camera files are dropped", () => {
  const dir = tmp();
  const cacheDir = path.join(dir, "cache");
  fs.mkdirSync(cacheDir);
  for (const f of ["1607431.v2.mp4", "1607431.v2.jpg", "2.v2.jpg", "99.v2.jpg"]) fs.writeFileSync(path.join(cacheDir, f), "x");
  const cache = new ClipCache(null, null, { dataDir: dir, cacheMaxMb: 1, minFreeMb: 0 }, log);
  cache.adoptLegacy([
    { legacyId: 1607431, event: { id: "T8010HB-1607431", station: "T8010HB", device: "T8113CAM" } },
    { legacyId: 2, event: { id: "T8410REINDER-2", station: "T8410REINDER", device: "T8410REINDER" } },
  ]);
  assert.deepEqual(fs.readdirSync(cacheDir).sort(), ["T8010HB-1607431.v2.jpg", "T8010HB-1607431.v2.mp4"]);
});

test("time bounds from the UI are normalised to the event time format", () => {
  assert.equal(timeBound("2026-12-03T19:48"), "2026-12-03 19:48:00");
  assert.equal(timeBound("2026-12-03T19:48", "59"), "2026-12-03 19:48:59");
  assert.equal(timeBound("2026-12-03 19:48:27", "59"), "2026-12-03 19:48:27");
  assert.equal(timeBound("2026-12-03"), "2026-12-03 00:00:00");
  assert.equal(timeBound("2026-12-03", "59"), "2026-12-03 23:59:59");
  assert.equal(timeBound("yesterday"), undefined);
  assert.equal(timeBound(null), undefined);
});

test("list filters on a date and time range, both ends inclusive", () => {
  const store = new EventStore(tmp());
  const at = (record, start) => toEvent({ ...row("T8010HB", record), start_time: start });
  store.upsert([at(1, "2026-12-03 19:47:59"), at(2, "2026-12-03 19:48:00"), at(3, "2026-12-03 20:15:30"), at(4, "2026-12-03 20:16:00")]);
  const ids = options => store.list(options).map(e => e.id);
  assert.deepEqual(ids({ from: timeBound("2026-12-03T19:48"), to: timeBound("2026-12-03T20:15", "59") }), ["T8010HB-3", "T8010HB-2"]);
  assert.deepEqual(ids({ from: timeBound("2026-12-03T20:15") }), ["T8010HB-4", "T8010HB-3"]);
  assert.deepEqual(ids({ to: timeBound("2026-12-03T19:47", "59") }), ["T8010HB-1"]);
  assert.deepEqual(ids({ from: timeBound("2026-12-03T19:48"), before: "2026-12-03 20:15:30" }), ["T8010HB-2"]);
});

test("list filters on detection kind; an event without AI detection counts as motion", () => {
  const store = new EventStore(tmp());
  const event = (record, detections) => ({ ...toEvent(row("T8010HB", record)), detections });
  store.upsert([event(1, ["person"]), event(2, []), event(3, ["pet", "person"]), event(4, ["vehicle"])]);
  const ids = detections => store.list({ detections }).map(e => e.id.split("-")[1]).sort();
  assert.deepEqual(ids(["person"]), ["1", "3"]);
  assert.deepEqual(ids(["motion"]), ["2"]);
  assert.deepEqual(ids(["motion", "vehicle"]), ["2", "4"]);
  assert.deepEqual(ids(undefined), ["1", "2", "3", "4"]);
  assert.deepEqual(store.countsByDetection(), { person: 2, motion: 1, pet: 1, vehicle: 1 });
  assert.deepEqual(store.countsByDetection(["OTHER"]), {});
});
