import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SegmentIndex, segmentStart } from "../src/segments.mjs";

const pad = n => String(n).padStart(2, "0");
const name = ms => {
  const d = new Date(ms);
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.ts`;
};
const BASE = new Date(2026, 11, 1, 12, 0, 0).getTime();
const at = i => BASE + i * 30_000;

function fixture(count) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "segments-"));
  const write = (i, content = "x") => fs.writeFileSync(path.join(dir, name(at(i))), content);
  for (let i = 0; i < count; i++) write(i);
  return { dir, write, index: new SegmentIndex(dir) };
}

/** Count directory listings while `run` runs: they are what made every request slow. */
function listings(run) {
  const original = fs.readdirSync;
  let count = 0;
  fs.readdirSync = (...args) => { count++; return original(...args); };
  try { run(); } finally { fs.readdirSync = original; }
  return count;
}

test("a segment name gives its local start time, anything else none", () => {
  assert.equal(segmentStart(name(at(3))), at(3));
  assert.equal(segmentStart("20260329-033000.ts"), new Date(2026, 2, 29, 3, 30, 0).getTime());
  assert.equal(segmentStart("notes.txt"), null);
  assert.equal(segmentStart("20261201-120000.ts.tmp"), null);
});

test("between() gives the segments that overlap a window, oldest first", () => {
  const { index } = fixture(10);
  assert.deepEqual(index.between(at(3) + 1, at(5)).map(s => s.start), [at(3), at(4)]);
  assert.deepEqual(index.between(at(3), at(3) + 1).map(s => [s.start, s.end]), [[at(3), at(4)]]);
  assert.deepEqual(index.between(at(-10), at(-5)), []);
  assert.deepEqual(index.between(at(50), at(60)), []);
  index.close();
});

test("a segment before a hole ends at its cap, not at the next one", () => {
  const { index, write } = fixture(2);
  write(100);
  assert.deepEqual(index.between(at(1), at(99)).map(s => s.end), [at(1) + 45_000]);
  index.close();
});

test("asking again does not list the directory again", () => {
  const { index } = fixture(50);
  assert.equal(listings(() => index.between(at(0), at(9))), 1);
  assert.equal(listings(() => {
    for (let i = 0; i < 100; i++) index.between(at(i % 50), at(i % 50 + 1));
    index.last();
    index.summary();
  }), 0);
  index.close();
});

test("a new segment and a deleted one are noticed, also without a watcher", () => {
  const { dir, index, write } = fixture(3);
  assert.equal(index.length, 3);
  index.close();
  write(3);
  assert.equal(index.last().start, at(3));
  fs.rmSync(path.join(dir, name(at(0))));
  assert.equal(index.first().start, at(1));
});

test("the watcher picks up a new segment without listing the directory", async () => {
  const { index, write } = fixture(3);
  assert.equal(index.length, 3);
  // Give the watcher time to attach (FSEvents on a Mac), then let its event arrive before asking.
  await new Promise(resolve => setTimeout(resolve, 300));
  write(3, "abcd");
  await new Promise(resolve => setTimeout(resolve, 700));
  assert.equal(listings(() => assert.equal(index.last().start, at(3))), 0);
  assert.equal(index.summary().files, 4);
  index.close();
});

test("remove() deletes the file and forgets it without listing the directory", () => {
  const { dir, index } = fixture(4);
  index.items();
  const file = path.join(dir, name(at(0)));
  assert.equal(listings(() => {
    index.remove(file);
    assert.equal(index.first().start, at(1));
    assert.deepEqual(index.summary(), { files: 3, bytes: 3, oldest: at(1) });
  }), 0);
  assert.equal(fs.existsSync(file), false);
  index.close();
});

test("items(bytes) stops once the oldest segments free that much, not counting fresh ones", () => {
  const { dir, index } = fixture(6);
  const old = (Date.now() - 3_600_000) / 1000;
  for (let i = 1; i < 6; i++) fs.utimesSync(path.join(dir, name(at(i))), old, old);
  const items = index.items(2);
  assert.deepEqual(items.map(i => [i.at, i.fresh]), [[at(0), true], [at(1), false], [at(2), false]]);
  assert.equal(index.items().length, 6);
  index.close();
});

test("a camera without a directory has no segments", () => {
  const index = new SegmentIndex(path.join(os.tmpdir(), "segments-does-not-exist"));
  assert.equal(index.length, 0);
  assert.equal(index.last(), null);
  assert.deepEqual(index.between(0, Date.now()), []);
  assert.deepEqual(index.summary(), { files: 0, bytes: 0, oldest: null });
});

test("sizes are collected in the background, also when the directory is listed again halfway", async () => {
  const { index } = fixture(300);
  assert.equal(index.length, 300);
  index.invalidate();
  assert.equal(index.length, 300);
  for (let i = 0; i < 50 && index.summary().bytes < 300; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(index.summary().bytes, 300);
  index.close();
});
