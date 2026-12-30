// Eufy Clips: index and play back clips recorded on Eufy HomeBase 2 stations.
// Configuration comes from the environment (see README.md); secrets live in /etc/eufy-clips.env.
import fs from "node:fs";
import { EufyClient } from "./eufy.mjs";
import { EventStore } from "./store.mjs";
import { ClipCache } from "./clips.mjs";
import { Sync } from "./sync.mjs";
import { Prefetch } from "./prefetch.mjs";
import { WiredCameras, localTime } from "./wired.mjs";
import { DiskRetention } from "./retention.mjs";
import { HomeAssistant } from "./homeassistant.mjs";
import { createLog } from "./log.mjs";
import { startHttp } from "./http.mjs";

const env = (name, fallback) => {
  const value = process.env[name] ?? fallback;
  if (value === undefined) throw new Error(`missing environment variable ${name}`);
  return value;
};

const config = {
  username: env("EUFY_USERNAME"),
  password: env("EUFY_PASSWORD"),
  country: env("EUFY_COUNTRY", "NL"),
  stations: env("EUFY_STATIONS", "").split(",").map(s => s.trim()).filter(Boolean),
  token: env("EUFY_CLIPS_TOKEN"),
  dataDir: env("EUFY_CLIPS_DATA", "./data"),
  host: env("EUFY_CLIPS_HOST", "0.0.0.0"),
  port: Number(env("EUFY_CLIPS_PORT", "8787")),
  syncIntervalMs: Number(env("EUFY_CLIPS_SYNC_MINUTES", "5")) * 60_000,
  backfillDays: Number(env("EUFY_CLIPS_BACKFILL_DAYS", "30")),
  cacheMaxMb: Number(env("EUFY_CLIPS_CACHE_MB", "1024")),
  minFreeMb: Number(env("EUFY_CLIPS_MIN_FREE_MB", "1024")),
  prefetchDays: Number(env("EUFY_CLIPS_PREFETCH_DAYS", "7")),
  // Wired cameras: how long the RTSP archive their clips are cut from is kept, and where it lives.
  wiredDir: env("EUFY_CLIPS_WIRED_DIR", ""),
  wiredDays: Number(env("EUFY_CLIPS_WIRED_DAYS", "7")),
  wiredMaxGb: Number(env("EUFY_CLIPS_WIRED_MAX_GB", "200")),
  // Optional: report health to Home Assistant as sensors (long-lived access token of an HA user).
  haUrl: env("EUFY_CLIPS_HA_URL", ""),
  haToken: env("EUFY_CLIPS_HA_TOKEN", ""),
  // Cameras are named in the Eufy app, which allows duplicates: an indoor and an outdoor camera in the
  // same room end up with one name. "SERIAL=Name,SERIAL=Name" renames them here.
  names: Object.fromEntries(env("EUFY_CLIPS_NAMES", "").split(",").map(p => p.trim()).filter(Boolean)
    .map(pair => { const i = pair.indexOf("="); return [pair.slice(0, i).trim(), pair.slice(i + 1).trim()]; })
    .filter(([serial, name]) => serial && name)),
};
if (!config.wiredDir) config.wiredDir = `${config.dataDir}/segments`;
if (config.token.length < 24) throw new Error("EUFY_CLIPS_TOKEN must be at least 24 characters");
fs.mkdirSync(config.dataDir, { recursive: true });

const log = createLog();

const client = new EufyClient(config, log);
const store = new EventStore(config.dataDir);
const wired = new WiredCameras(config, log);
const cache = new ClipCache(client, wired, config, log, id => {
  const start = store.get(id)?.start;
  return start ? localTime(start) : null;
});
cache.adoptLegacy(store.legacy);
store.flush();
const sync = new Sync(client, store, config, log);
const prefetch = new Prefetch(client, store, cache, config, log);
sync.onSynced = () => prefetch.kick();
// When the disk runs below EUFY_CLIPS_MIN_FREE_MB, the oldest clips and recordings go first.
const retention = new DiskRetention([
  { name: "clips", dir: cache.dir, items: () => cache.items() },
  { name: "recordings", dir: wired.dir, items: bytes => wired.items(bytes), summary: () => wired.summary(), remove: file => wired.remove(file) },
], config, log);
retention.start();
startHttp({ client, store, cache, sync, wired, retention, config, log });
const homeAssistant = new HomeAssistant(config, log, () => ({
  eufy: client.state,
  sync: sync.last,
  events: Object.values(store.countsByDevice()).reduce((a, b) => a + b, 0),
  storage: retention.status(),
  wired: wired.status(),
}));
homeAssistant.start();
// A camera that stops serving its stream needs its RTSP switch flipped, not another connection attempt.
wired.onRefused = serial => client.enableRtsp(serial);
client.on("state", async state => {
  // A lost or regained Eufy session is worth telling Home Assistant straight away, not in five minutes.
  homeAssistant.push();
  if (state !== "connected") return;
  try {
    wired.start(await client.wiredCameras());
    retention.run();
    // Now the wired cameras are known, their coverage sensors can be set without waiting five minutes.
    homeAssistant.push();
  } catch (error) {
    log.warn(`wired: ${error.message}`);
  }
  sync.run().catch(error => log.warn(`sync: ${error.message}`));
});
sync.start();
await client.start();

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    store.flush();
    retention.stop();
    homeAssistant.stop();
    wired.stop();
    client.close();
    process.exit(0);
  });
}
