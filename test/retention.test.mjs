import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DiskRetention, diskLevel, oldestFirst } from "../src/retention.mjs";
import { ClipCache } from "../src/clips.mjs";

const MB = 1024 * 1024;
const DAY = 86_400_000;
const log = { info() {}, warn() {}, error() {} };

/** A file of `size` bytes last written `ageMs` ago. */
function file(dir, name, size, ageMs = DAY) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, Buffer.alloc(size));
  const t = (Date.now() - ageMs) / 1000;
  fs.utimesSync(p, t, t);
  return p;
}

test("oldestFirst picks the oldest items until enough is freed, never a fresh one", () => {
  const items = [
    { file: "c", size: 5, at: 3 },
    { file: "a", size: 5, at: 1, fresh: true },
    { file: "b", size: 5, at: 2 },
    { file: "d", size: 5, at: 4 },
  ];
  assert.deepEqual(oldestFirst(items, 6).map(i => i.file), ["b", "c"]);
  assert.deepEqual(oldestFirst(items, 0), []);
  assert.deepEqual(oldestFirst(items, 100).map(i => i.file), ["b", "c", "d"]);
});

test("removes the oldest footage across clips and recordings until the disk has its minimum free", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "retention-"));
  const clips = path.join(dir, "cache");
  const recordings = path.join(dir, "segments");
  fs.mkdirSync(clips);
  fs.mkdirSync(recordings);
  const now = Date.now();
  const item = (p, at, fresh = false) => ({ file: p, size: fs.statSync(p).size, at, fresh });
  const july = item(file(clips, "july.mp4", MB), now - 150 * DAY);
  const october = item(file(recordings, "october.ts", MB), now - 60 * DAY);
  const november = item(file(clips, "november.mp4", MB), now - 20 * DAY);
  const today = item(file(recordings, "today.ts", MB), now - DAY);
  const sources = [
    { name: "clips", dir: clips, items: () => [july, november].filter(i => fs.existsSync(i.file)) },
    { name: "recordings", dir: recordings, items: () => [october, today].filter(i => fs.existsSync(i.file)) },
  ];
  // 1.5 MB short of the minimum: two files have to go, the two oldest whatever their kind.
  const retention = new DiskRetention(sources, { minFreeMb: 10 }, log, { free: () => 8.5 * MB });
  retention.run();
  assert.equal(fs.existsSync(july.file), false);
  assert.equal(fs.existsSync(october.file), false);
  assert.equal(fs.existsSync(november.file), true);
  assert.equal(fs.existsSync(today.file), true);

  const status = retention.status();
  assert.equal(status.clips.files, 1);
  assert.equal(status.clips.oldest, new Date(november.at).toISOString());
  assert.equal(status.recordings.oldest, new Date(today.at).toISOString());
  assert.equal(status.clips.disk.minFreeBytes, 10 * MB);
});

test("leaves everything alone while the disk has enough free space", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "retention-"));
  const p = file(dir, "old.mp4", MB);
  const sources = [{ name: "clips", dir, items: () => [{ file: p, size: MB, at: 0 }] }];
  new DiskRetention(sources, { minFreeMb: 10 }, log, { free: () => 20 * MB }).run();
  assert.equal(fs.existsSync(p), true);
});

test("the clip cache evicts the oldest recording, not the least recently played, and keeps fresh clips", () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "clips-"));
  const starts = { "S-1": Date.now() - 90 * DAY, "S-2": Date.now() - 10 * DAY, "S-3": Date.now() - 5 * DAY, "S-4": Date.now() - 200 * DAY };
  const cache = new ClipCache({}, null, { dataDir, cacheMaxMb: 1, minFreeMb: 0 }, log, id => starts[id] ?? null);
  const dir = path.join(dataDir, "cache");
  file(dir, "S-1.v2.mp4", 400 * 1024);
  file(dir, "S-2.v2.mp4", 400 * 1024);
  // Just fetched (someone is playing it), although recorded long ago.
  file(dir, "S-4.v2.mp4", 400 * 1024, 60_000);
  file(dir, "S-3.v2.mp4", 400 * 1024);
  assert.equal(cache.oldest(), starts["S-4"]);
  cache.evict();
  assert.deepEqual(fs.readdirSync(dir).sort(), ["S-3.v2.mp4", "S-4.v2.mp4"]);
});

test("a cache limit of 0 leaves only the disk as the bound", () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "clips-"));
  const cache = new ClipCache({}, null, { dataDir, cacheMaxMb: 0, minFreeMb: 0 }, log);
  file(path.join(dataDir, "cache"), "S-1.v2.mp4", 2 * MB);
  cache.evict();
  assert.equal(cache.items().length, 1);
  assert.ok(cache.budget() > 2 * MB);
});

test("diskLevel grades a disk by how much of the space above the reserve is taken", () => {
  const GB = 1024 * MB;
  const disk = freeGb => ({ freeBytes: freeGb * GB, totalBytes: 916 * GB, minFreeBytes: 10 * GB });
  assert.deepEqual(diskLevel(disk(808)), { usedPct: 12, level: "ok" });
  assert.deepEqual(diskLevel(disk(150)), { usedPct: 85, level: "warn" });
  assert.deepEqual(diskLevel(disk(40)), { usedPct: 97, level: "warn" });
  // At the reserve the oldest footage is making room for the newest: that is what full means here.
  assert.deepEqual(diskLevel(disk(10)), { usedPct: 100, level: "full" });
  // Something else filled the disk past the reserve: still 100 %, never more.
  assert.deepEqual(diskLevel(disk(2)), { usedPct: 100, level: "full" });
  assert.deepEqual(diskLevel({ freeBytes: GB, totalBytes: 8 * GB, minFreeBytes: 8 * GB }), { usedPct: 100, level: "full" });
});

test("status reports the level of the disk each source is on", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "retention-"));
  const retention = new DiskRetention([{ name: "clips", dir, items: () => [] }], { minFreeMb: 1 }, log);
  const { disk } = retention.status().clips;
  assert.deepEqual({ usedPct: disk.usedPct, level: disk.level }, diskLevel(disk));
  assert.ok(disk.usedPct >= 0 && disk.usedPct <= 100);
});

test("a source with a summary is only listed when the disk is short, and deletes through its own index", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "retention-"));
  const asked = [], removed = [];
  const source = {
    name: "recordings", dir,
    items: bytes => { asked.push(bytes); return [{ file: "a.ts", size: 5 * MB, at: 1, fresh: false }]; },
    summary: () => ({ files: 9 - removed.length, bytes: 9 * MB, oldest: 1000 }),
    remove: file => removed.push(file),
  };
  let free = 20 * MB;
  const retention = new DiskRetention([source], { minFreeMb: 10 }, log, { free: () => free });
  retention.run();
  assert.deepEqual(asked, []);
  assert.equal(retention.status().recordings.oldest, new Date(1000).toISOString());
  free = 7 * MB;
  retention.run();
  assert.deepEqual(asked, [3 * MB]);
  assert.deepEqual(removed, ["a.ts"]);
  assert.equal(retention.status().recordings.files, 8);
});
