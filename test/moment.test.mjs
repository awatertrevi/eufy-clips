import { test } from "node:test";
import assert from "node:assert/strict";
import { moment } from "../src/moment.mjs";
import { localStamp } from "../src/wired.mjs";

const at = new Date(2026, 11, 4, 14, 32, 0).getTime();
const min = 60_000;
const event = (id, device, startMs, seconds) => ({ id, device, start: localStamp(startMs), end: localStamp(startMs + seconds * 1000), detections: ["person"] });

test("wired cameras get their archive, HomeBase cameras their events around the moment", () => {
  const events = [
    event("H-1", "CAM1", at - 2 * min, 20),
    event("H-2", "CAM1", at - 9 * min, 30), // before the window
    event("H-3", "CAM1", at - 5 * min - 10_000, 30), // started before, still running in the window
    event("W-1", "WIRED1", at + min, 10),
  ];
  const store = {
    list: ({ devices, from, to }) => events.filter(e => devices.includes(e.device) && e.start >= from && e.start <= to),
  };
  const wired = {
    has: serial => serial === "WIRED1",
    ranges: (serial, from, to) => [[from, at - min], [at, to]],
  };
  const cameras = [
    { serial: "CAM1", name: "Front door", members: ["CAM1"] },
    { serial: "WIRED1", name: "Shed", members: ["WIRED1"] },
  ];
  const m = moment({ cameras, wired, store, at });
  assert.equal(m.from, at - 5 * min);
  assert.equal(m.to, at + 5 * min);
  const [front, shed] = m.cameras;
  assert.equal(front.wired, false);
  assert.deepEqual(front.ranges, []);
  assert.deepEqual(front.events.map(e => e.id), ["H-3", "H-1"]);
  assert.equal(front.events[1].start, at - 2 * min);
  assert.equal(shed.wired, true);
  assert.equal(shed.serial, "WIRED1");
  assert.deepEqual(shed.ranges, [[at - 5 * min, at - min], [at, at + 5 * min]]);
  assert.deepEqual(shed.events.map(e => e.id), ["W-1"]);
});

test("the window is kept between one minute and two hours", () => {
  const store = { list: () => [] };
  assert.equal(moment({ cameras: [], store, at, span: 1 }).to - at, 30_000);
  assert.equal(moment({ cameras: [], store, at, span: 1e9 }).to - at, 3_600_000);
});
