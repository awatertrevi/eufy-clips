import { test } from "node:test";
import assert from "node:assert/strict";
import { HomeAssistant, sensors, slug } from "../src/homeassistant.mjs";

const log = { info() {}, warn() {}, error() {} };
const health = {
  eufy: "connected",
  sync: { at: "2026-12-04T12:00:00.000Z", added: 3 },
  events: 1200,
  storage: {
    clips: { oldest: "2026-10-13T15:06:52.000Z", disk: { freeBytes: 906e9, minFreeBytes: 10737418240 } },
    recordings: { oldest: "2026-11-27T12:08:00.000Z", disk: { freeBytes: 906e9, minFreeBytes: 10737418240 } },
  },
  wired: {
    A: { name: "Front Door", recording: true, coverage: { percent: 95.6, gaps: 4, longestGapMinutes: 12, lastVideo: "2026-12-04T12:04:30.000Z" } },
    B: { name: "Zolder", recording: false, coverage: { percent: 24.1, gaps: 69, longestGapMinutes: 508, lastVideo: null } },
  },
};

test("entity ids are made from camera names", () => {
  assert.equal(slug("Front Door"), "front_door");
  assert.equal(slug("Kamer Ö 2"), "kamer_o_2");
  assert.equal(slug("!!"), "camera");
});

test("one sensor for the service and one coverage sensor per wired camera", () => {
  const out = Object.fromEntries(sensors(health));
  assert.deepEqual(Object.keys(out), ["sensor.eufy_clips", "sensor.eufy_clips_front_door_coverage", "sensor.eufy_clips_zolder_coverage"]);
  assert.equal(out["sensor.eufy_clips"].state, "connected");
  assert.equal(out["sensor.eufy_clips"].attributes.disk_free_gb, 906);
  assert.equal(out["sensor.eufy_clips"].attributes.disk_min_free_gb, 10.7);
  assert.equal(out["sensor.eufy_clips"].attributes.oldest_recording, "2026-11-27T12:08:00.000Z");
  const zolder = out["sensor.eufy_clips_zolder_coverage"];
  assert.equal(zolder.state, 24.1);
  assert.equal(zolder.attributes.unit_of_measurement, "%");
  assert.equal(zolder.attributes.longest_gap_minutes, 508);
  assert.equal(zolder.attributes.recording, false);
});

test("pushes every sensor with the token, and does nothing without configuration", async () => {
  const calls = [];
  const fetch = async (url, init) => { calls.push({ url, init }); return { ok: true, status: 200 }; };
  await new HomeAssistant({}, log, () => health, { fetch }).push();
  assert.equal(calls.length, 0);
  await new HomeAssistant({ haUrl: "http://ha.local:8123/", haToken: "secret" }, log, () => health, { fetch }).push();
  assert.equal(calls.length, 3);
  assert.equal(calls[0].url, "http://ha.local:8123/api/states/sensor.eufy_clips");
  assert.equal(calls[0].init.headers.authorization, "Bearer secret");
  assert.equal(JSON.parse(calls[1].init.body).state, 95.6);
});

test("a failing Home Assistant is logged once per outage", async () => {
  const warnings = [];
  const infos = [];
  let ok = false;
  const fetch = async () => ({ ok, status: ok ? 200 : 401 });
  const ha = new HomeAssistant({ haUrl: "http://ha", haToken: "t" }, { info: m => infos.push(m), warn: m => warnings.push(m) }, () => health, { fetch });
  await ha.push();
  await ha.push();
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /HTTP 401/);
  ok = true;
  await ha.push();
  assert.deepEqual(infos, ["homeassistant: reporting again"]);
});
