// Optional: push the service's health to Home Assistant as sensors, so an automation can warn when the
// Eufy session is gone or a wired camera stops being recorded. Uses HA's REST API (POST /api/states), so
// no integration or MQTT broker is needed; states set this way disappear when HA restarts and come back
// with the next push.
const INTERVAL_MS = 5 * 60_000;

/** "Front Door" → "front_door", for entity ids. */
export const slug = name => String(name).toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "") || "camera";

/** The sensors to set, as [entity_id, { state, attributes }], from what the service knows right now. */
export function sensors({ eufy, sync, events, storage, wired }) {
  const gb = bytes => (bytes == null ? null : Math.round(bytes / 1e8) / 10);
  const disk = Object.values(storage ?? {}).find(s => s.disk)?.disk;
  const out = [["sensor.eufy_clips", {
    state: eufy,
    attributes: {
      friendly_name: "Eufy Clips",
      icon: "mdi:cctv",
      last_sync: sync?.at ?? null,
      events,
      oldest_clip: storage?.clips?.oldest ?? null,
      oldest_recording: storage?.recordings?.oldest ?? null,
      disk_free_gb: gb(disk?.freeBytes),
      disk_min_free_gb: gb(disk?.minFreeBytes),
    },
  }]];
  for (const camera of Object.values(wired ?? {})) {
    if (!camera.coverage) continue;
    out.push([`sensor.eufy_clips_${slug(camera.name)}_coverage`, {
      state: camera.coverage.percent,
      attributes: {
        friendly_name: `${camera.name} recorded (24 h)`,
        icon: "mdi:video-check",
        unit_of_measurement: "%",
        state_class: "measurement",
        recording: camera.recording,
        gaps: camera.coverage.gaps,
        longest_gap_minutes: camera.coverage.longestGapMinutes,
        last_video: camera.coverage.lastVideo,
      },
    }]);
  }
  return out;
}

export class HomeAssistant {
  #config;
  #log;
  #collect;
  #fetch;
  #timer = null;
  #failing = false;

  /** `collect()` returns the input of sensors(); `fetch` is only replaced in tests. */
  constructor(config, log, collect, { fetch = globalThis.fetch } = {}) {
    this.#config = config;
    this.#log = log;
    this.#collect = collect;
    this.#fetch = fetch;
  }

  get configured() {
    return Boolean(this.#config.haUrl && this.#config.haToken);
  }

  start() {
    if (!this.configured || this.#timer) return;
    this.#log.info(`homeassistant: reporting to ${this.#config.haUrl}`);
    this.#timer = setInterval(() => this.push(), INTERVAL_MS).unref();
  }

  stop() {
    clearInterval(this.#timer);
    this.#timer = null;
  }

  /** Set every sensor once; failures are logged once per outage, not on every push. */
  async push() {
    if (!this.configured) return;
    const base = this.#config.haUrl.replace(/\/+$/, "");
    try {
      for (const [entity, body] of sensors(await this.#collect())) {
        const res = await this.#fetch(`${base}/api/states/${entity}`, {
          method: "POST",
          headers: { authorization: `Bearer ${this.#config.haToken}`, "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) throw new Error(`${entity}: HTTP ${res.status}`);
      }
      if (this.#failing) this.#log.info("homeassistant: reporting again");
      this.#failing = false;
    } catch (error) {
      if (!this.#failing) this.#log.warn(`homeassistant: ${error.message}`);
      this.#failing = true;
    }
  }
}
