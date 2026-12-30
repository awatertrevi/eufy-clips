# Eufy Clips

Browse the motion events and **recorded clips** of an Eufy **HomeBase 2** (T8010) with eufyCam 2/2C cameras, from
Home Assistant or any browser.

Existing Home Assistant integrations can show live video and the latest event image, but not the clips the HomeBase
has stored on its own storage. Eufy Clips reads the HomeBase's event database over the same P2P connection the Eufy
app uses, downloads a clip when you press play, decrypts it and serves it as a normal MP4.

- Timeline of events per day with thumbnails and detection type (person, motion, …), filterable per camera,
  per period (one date menu: today, yesterday, last 7 or 30 days, or a range picked on the calendar with optional
  times) and per kind of detection (only the kinds your cameras actually report are offered)
- **All cameras at one moment**: from a clip ("All cameras at this moment") or any time you pick, one view with
  the cameras side by side on one clock, and per camera a lane showing where it has video or events
- Clips of the last 7 days are prefetched in the background and play instantly; older clips are fetched on demand
  (typically 7–25 s the first time, instant from the cache afterwards)
- Several HomeBases (also in different houses) in one service, with a per-HomeBase view
- One small Node service, no cloud storage subscription needed

![Timeline of events per day, with camera, period and detection filters](docs/screenshots/timeline.png)

<sub>The screenshots show the real UI on demo data: the camera pictures are drawings, not footage.</sub>

> Unofficial and not affiliated with Anker/Eufy. It relies on undocumented protocols that can change with any
> firmware or app update. Use a dedicated Eufy guest account.

## Tested with

| Device | Model | Notes |
| --- | --- | --- |
| HomeBase 2 | T8010, firmware 3.4.2.6h | local P2P and P2P over the internet |
| eufyCam 2C / 2C Pro | T8113 | 1920×1080, 15 fps, with audio |
| Video Doorbell (battery) | T8210 | 2048×1536 |
| Video Doorbell Dual | T8224 | recording on the HomeBase |
| Indoor Cam Pan & Tilt 2K | T8410, firmware 2.3.2.6 | standalone, recordings on its own SD card; clips come from RTSP (see below) |

HomeBase 3 has its own protocol and is not supported (see [eufy-mega-security](https://github.com/mscodemonkey/eufy-mega-security)
for HomeBase 3).

### Wired cameras (T8410)

A wired Indoor Cam is its own station: it answers the same database and thumbnail commands, so its event list
and thumbnails work exactly like a HomeBase camera's. Its **clips cannot be decrypted**. Every keyframe of a
recording carries a 128-byte RSA-wrapped media key, and the matching private key is not the station cipher the
account hands out: `get_ciphers` answers an empty set for the `cipher_id 1` these rows carry, over both the v2
and the v3 endpoint. The app plays the same recordings, so it holds that key already, and it never sends one to
the camera — a playback request (`CMD_RECORD_VIEW 1025`) yields byte-identical keyframes to a plain download.

So the clip comes from the camera's RTSP stream instead. The service switches RTSP on, records every wired
camera continuously into clock-aligned 30-second MPEG-TS segments, and cuts a clip out of that archive when
one is asked for. The container matters: a recorder killed mid-segment leaves a readable TS file, while an
MP4 without its closing index cannot be opened at all and fails every cut that touches it. The event index and thumbnails still come from the camera.

The recorder writes each packet to the segment as it arrives (`flush_packets=1`) instead of in ffmpeg's 256 KB
blocks. The camera serves a single RTSP client, and that client is the recorder, so a live view has to read
along with the newest segment; at a quiet camera's bitrate a block is ten seconds of video, a packet is a frame.

The archive has holes: a camera drops off the wifi, the Pi loses its network for a night, a recorder is
restarted. Those holes are found before the cut rather than during it, because a concat across one fails
outright, and an empty segment (ffmpeg opens the next file before it has anything to write, so a kill at that
moment leaves one of zero bytes) is left out of every cut. An event with no video at all is marked "no clip"
in the UI; an event the recorder caught only part of yields the longest unbroken run it does have.

A camera can also go quiet without its recorder noticing — the wifi congests, or something else takes the
single RTSP slot the camera serves — and ffmpeg then waits instead of exiting. A watchdog restarts a recorder
that has written nothing for 90 seconds, and a camera that keeps refusing is retried with a growing delay
instead of every five seconds.

A T8410 also drops its RTSP server now and then without saying so: the `rtspStream` property still reports
"on" while every request is answered with 404, and no amount of reconnecting brings it back. A refused
recorder therefore asks for the switch to be turned off and on again over P2P (at most once every two
minutes) instead of only retrying the connection.

That request only helps if it arrives. A P2P session can stay "connected" while the camera stops acknowledging
commands; every later command then waits in eufy-security-client's send queue until it ages out, hours later, so
the camera keeps answering 404 all night. An aged-out command (return code -134) is taken as the sign: the session
is closed, which empties the queue, and the next request connects afresh (at most once every two minutes per station).

A month of archive is close to a hundred thousand files per camera. Listing such a directory takes a Raspberry Pi
a quarter of a second and looking at every file in it a second, and Node does nothing else meanwhile: a clip that is
ready in the cache waits too, and P2P heartbeats are missed. `src/segments.mjs` therefore lists the archive once
and keeps an index in memory, which a file watcher (or, without one, the directory's modification time) keeps
up to date. Ask that index, never the directory.

Budget roughly 11 GB per camera per day (1080p15 H.264 plus 16 kHz mono AAC); `EUFY_CLIPS_WIRED_DAYS` and
`EUFY_CLIPS_WIRED_MAX_GB` bound it, and `EUFY_CLIPS_WIRED_DIR` should point at a disk that can take it.
Set `EUFY_CLIPS_WIRED_DAYS=0` to leave wired cameras as an index with thumbnails only.

## How it works

| Step | Protocol (all over the HomeBase P2P session) |
| --- | --- |
| Event list | `CMD_SET_PAYLOAD 1350` → `CMD_DATABASE 1306` → `10017` on table `history_record_info`, with `start_date < end_date` and `start_time` as a newest-first cursor (`"0"` = newest). Rows carry `storage_path`, `thumb_path`, `cipher_id` and times; `record_crop_picture_info` carries the detection type. |
| Thumbnail | `CMD_DATABASE_IMAGE 1308` for `thumb_path`. The library substitutes a fixed 288×176 JPEG header; `src/thumbnail.mjs` recovers the real geometry and contrast. |
| Clip key | `cipher_id` has a flag in the high byte (`134217735` = `0x08000000 \| 7`); `get_ciphers([cipher_id & 0xffffff])` returns `ecc_private_key`. The RSA `private_key` in that response comes back lower-cased and is unusable. |
| Clip | `CMD_DOWNLOAD_VIDEO 1024` (path + account). Video `1300` keyframes (sign > 0) carry an ECIES-wrapped AES-256 media key and an AES-256-GCM payload; delta frames (sign 0) are clear. Audio `1301` is AES-256-GCM with the same media key and decrypts to ADTS AAC. See `src/decode.mjs`. |

Notes for anyone building on this:

- eufy-security-client cancels a download (`CMD_DOWNLOAD_CANCEL`) when *its* stream timer sees no data for 5 s. When
  you handle the frames yourself, refresh that timer (`session.waitForStreamData`) or long clips stop at ~2 MB.
- A cancelled download can keep arriving; only count frames whose P2P channel matches the camera's channel.
- A service that loses its network repeats the same failure endlessly: one outage produced 222,757 identical
  `send ENETUNREACH` lines, which filled the journal and pushed out the kernel messages that said why the wifi
  had gone. `src/log.mjs` writes the first occurrence and then only a count per minute.
- The library only emits "download finished" for streams it handled itself, so completion is detected as "all
  `frame_num` frames received".
- All P2P work runs one task at a time with priorities (clip > thumbnail > sync), otherwise a clip waits behind
  the index sync and dozens of thumbnails.

The index syncs today/yesterday every few minutes and back-fills five older days per run (30 days by default).

After each sync, clips and thumbnails of the last `EUFY_CLIPS_PREFETCH_DAYS` days are downloaded in the background,
newest first. Prefetching only starts P2P work when the queue is empty, so a clip you click waits for at most the
one download already running. Once the cache is at 90 % of its budget, a newer clip still comes in and pushes out
the oldest recording; the pass stops at the first event older than everything cached, so it never churns. A clip
that fails twice is skipped until the service restarts. Expect roughly 2 MB and 10–20 s of HomeBase
time per clip. Recordings stay on the HomeBase, so prefetching does not wake the cameras.

### Keeping as much as the disk holds

Clips and the wired archive each have an optional limit of their own, but the disk is the one that always applies.
Every five minutes the service checks the free space of the disk(s) under `cache/` and the archive; below
`EUFY_CLIPS_MIN_FREE_MB` it deletes the oldest footage first, clip or segment, by when it was recorded (not when it
was last played). A file written in the last ten minutes is never the one that goes: that is a segment still being
recorded or a clip someone may be watching. Thumbnails are small and stay.

To keep the longest history the disk allows, turn the own limits off and let free space decide:

```
EUFY_CLIPS_CACHE_MB=0
EUFY_CLIPS_WIRED_MAX_GB=0
EUFY_CLIPS_WIRED_DAYS=365      # still the upper bound for the archive; 0 would switch recording off
EUFY_CLIPS_MIN_FREE_MB=10240
EUFY_CLIPS_PREFETCH_DAYS=30    # optional: also build a history of the HomeBase cameras, not only of what was played
```

The UI's status line shows how far back stored video goes ("video since …"; hover for the details), and
`/api/status` has the same under `storage`.

The meter at the top right shows how full the disk is: the share taken of the space above the reserve
(`EUFY_CLIPS_MIN_FREE_MB`). It is green while there is room, orange from 85 % and red from 98 %, which is when
the oldest footage starts making room for new recordings. With clips and recordings on different disks it
shows the fullest one; hover for the free space in GB.

## Filters

One date menu holds the quick choices, a calendar to pick a range on (with optional times) and the jump to
"All cameras at a moment"; the control next to it narrows the list to one kind of detection.

![Date menu with a range picked on the calendar and the person filter on](docs/screenshots/filters.png)

## Install

Requires Node ≥ 22 and `ffmpeg`.

```sh
git clone https://github.com/awatertrevi/eufy-clips.git /opt/eufy-clips
cd /opt/eufy-clips && npm ci --omit=dev
sudo cp deploy/eufy-clips.env.example /etc/eufy-clips.env   # fill in, then: sudo chmod 600 /etc/eufy-clips.env
sudo useradd --system --home /var/lib/eufy-clips --create-home eufy-clips
sudo cp deploy/eufy-clips.service /etc/systemd/system/ && sudo systemctl enable --now eufy-clips
```

Or with Docker (host networking is needed for local P2P discovery):

```sh
docker build -t eufy-clips .
docker run -d --name eufy-clips --network host --env-file eufy-clips.env -v eufy-clips:/data eufy-clips
```

Open `http://<host>:8787/?token=<EUFY_CLIPS_TOKEN>`. On the first login Eufy mails a verification code; the page
shows a field to enter it. The session is kept in the data directory, so restarts do not ask again.

### Configuration

| Variable | Default | |
| --- | --- | --- |
| `EUFY_USERNAME` / `EUFY_PASSWORD` | – | Eufy account (use a guest account with only the home shared) |
| `EUFY_COUNTRY` | `NL` | account country |
| `EUFY_STATIONS` | all | comma-separated HomeBase 2 serials to include |
| `EUFY_CLIPS_TOKEN` | – | shared secret for the UI, ≥ 24 characters (`openssl rand -hex 24`) |
| `EUFY_CLIPS_PORT` / `EUFY_CLIPS_HOST` | `8787` / `0.0.0.0` | |
| `EUFY_CLIPS_DATA` | `./data` | event index, Eufy session and clip cache |
| `EUFY_CLIPS_SYNC_MINUTES` | `5` | |
| `EUFY_CLIPS_BACKFILL_DAYS` | `30` | |
| `EUFY_CLIPS_CACHE_MB` | `1024` | clip cache budget (the oldest recordings are removed first); `0` = no own limit, only free space |
| `EUFY_CLIPS_MIN_FREE_MB` | `1024` | the disk keeps at least this much free: below it the oldest clips and segments are deleted |
| `EUFY_CLIPS_PREFETCH_DAYS` | `7` | prefetch clips and thumbnails of the last N days after each sync; `0` = on demand only |
| `EUFY_CLIPS_WIRED_DIR` | `<data>/segments` | RTSP archive of the wired cameras; put it on a disk with room |
| `EUFY_CLIPS_WIRED_DAYS` | `7` | how long that archive is kept; `0` disables recording wired cameras |
| `EUFY_CLIPS_WIRED_MAX_GB` | `200` | size ceiling for the archive; the oldest segments go first; `0` = no own limit, only free space |
| `EUFY_CLIPS_HA_URL` | – | Home Assistant base URL for the health sensors, e.g. `http://homeassistant.local:8123` |
| `EUFY_CLIPS_HA_TOKEN` | – | long-lived access token for that; both empty = no sensors |
| `EUFY_CLIPS_NAMES` | – | rename cameras: `SERIAL=Name,SERIAL=Name`. Two cameras given the same name are shown as one, with their events in a single timeline — useful for two angles on the same room |

## All cameras at one moment

"What happened at 14:32 everywhere?" Open it from the player ("All cameras at this moment") or from the date
menu ("All cameras at a moment"). The view shows ten minutes around that moment:

![All cameras at one moment: one camera large, the others as tiles, a lane per camera under one clock](docs/screenshots/all-cameras.png)

- One camera large, the others as tiles beside it (below it on a phone). Click a tile, or a lane's name, to
  make that camera the large one. One clock drives everything: play, pause (Space), ±5 s (←/→), ±30 s (Shift),
  1×/2×/4×, or click and drag on the timeline. The window moves along as the clock reaches its edge.
- Per camera a lane: green where a wired camera's archive has video (holes show as gaps), blue marks for the
  events of HomeBase cameras. Where a camera has nothing, the picture or tile says so and offers a jump to the
  next video or event.
- Only the large camera plays video. The tiles show a still of the same moment, refreshed every few seconds:
  several 1080p streams at once are too much for a Pi on wifi. A still is the keyframe at or just before that
  moment (a second or two early); the keyframes of recent segments are kept in memory, so a tile costs a
  fraction of a second after the first.
- Wired cameras play their archive in ten-minute blocks on a fixed grid (`api/wired/:serial/block`), cut once
  with `-c copy` and cached like clips (and removed oldest first like them). HomeBase cameras play the clip of
  the event under the clock.

The cameras' RTSP streams jump in time within a segment now and then ("timestamp discontinuity"), so seeking
inside a segment by timestamp lands nowhere; stills are picked by keyframe position instead.

On a phone the timeline is a single column, and the moment view puts the clock and lanes between the large
camera and the tiles:

<p>
  <img src="docs/screenshots/phone-timeline.png" width="260" alt="Timeline on a phone">
  <img src="docs/screenshots/phone-all-cameras.png" width="260" alt="All cameras at one moment on a phone">
</p>

## Home Assistant

Add a dashboard with a single **Webpage** card in a panel view:

```yaml
views:
  - title: Clips
    type: panel
    cards:
      - type: iframe
        url: https://clips.example.com/?token=YOUR_TOKEN&station=T8010XXXXXXXXXXX
        aspect_ratio: 100%
```

- `station=` (comma-separated serials) limits the view to one HomeBase, handy when one service serves several houses.
- `detection=person` (comma-separated) preselects kinds of detection, `from=`/`to=` a period (`2026-12-03` or
  `2026-12-03T19:30`), e.g. for a link from a notification.
- The token is passed on every request because, inside the Home Assistant iframe, the cookie is third-party and
  browsers do not send it.
- If you open Home Assistant over https (e.g. Nabu Casa), the iframe must be https too. A Cloudflare Tunnel is an
  easy way: `cloudflared tunnel create clips`, ingress `https://clips.example.com` → `http://localhost:8787`.
  Anyone with the URL *and* token can watch your clips, so keep the token secret (or add Cloudflare Access).

### A Live button, if the dashboard can show live video

Eufy Clips shows recordings; it has no live view of its own. Embedded in a page that does have one, it offers a
**Live** button for the selected camera and leaves showing it to that page. The two talk over `postMessage`:

| Message | Direction | Meaning |
| --- | --- | --- |
| `{ type: "eufy-clips:hello" }` | Clips → host | sent on load (and twice more, for a host script that loads later) |
| `{ type: "eufy-clips:host", live: { "<serial>": "<title>" } }` | host → Clips | the cameras the host can show live |
| `{ type: "eufy-clips:live", serial }` | Clips → host | the Live button of that camera was pressed |
| `{ type: "eufy-clips:show", serial }` | host → Clips | select that camera's recordings (also as `show: "<serial>"` in the `eufy-clips:host` answer, for a page that is still loading) |

A host that does not answer gets no button. An entry that merges two cameras under one name gets a button for
each camera the host names, labelled with the host's title. The player of a recording offers **Live** too, so
"what happened" is one click from "what is happening". The other direction is `show`: a host that links from its
live view to this page names the camera, and the page opens on that camera's recordings.

A live view for wired cameras can read along with the archive: the recorder owns the camera's only RTSP
connection, and the newest segment is at most a packet behind (see [Wired cameras](#wired-cameras-t8410)).

### Health sensors

With `EUFY_CLIPS_HA_URL` and `EUFY_CLIPS_HA_TOKEN` (a long-lived access token of an HA user) set, the service
pushes its health to Home Assistant every five minutes, and at once when the Eufy session changes state. It
uses the REST API (`POST /api/states`), so no integration or MQTT broker is needed; the sensors disappear when
HA restarts and return with the next push.

| Entity | State | Attributes |
| --- | --- | --- |
| `sensor.eufy_clips` | session state (`connected`, `needs-2fa`, `disconnected`, …) | `last_sync`, `events`, `oldest_clip`, `oldest_recording`, `disk_free_gb`, `disk_min_free_gb` |
| `sensor.eufy_clips_<camera>_coverage` | % of the last 24 h the wired camera's archive covers | `recording`, `gaps` (holes of a minute or more), `longest_gap_minutes`, `last_video` |

An automation can then warn, for example, when coverage stays under 80 % or the session is not `connected`
for an hour.

## API

All endpoints except `/healthz` need `?token=` (or the cookie set from it).

| Path | |
| --- | --- |
| `GET /` | UI |
| `GET /api/status` | session state (`connected`, `needs-2fa`, …), last sync, event counts per camera and per detection kind, per store (`clips`, `recordings`) the files, bytes, oldest recording and the disk (free and total space, `usedPct`, `level` `ok`/`warn`/`full`); per wired camera the archive and its `coverage` of the last 24 h |
| `POST /api/2fa` `{code}` / `POST /api/captcha` `{answer}` | finish an Eufy login |
| `GET /api/cameras?station=` | cameras on the configured HomeBases |
| `GET /api/events?station=&device=&detection=&from=&to=&before=&limit=` | newest-first event list; `detection=person,vehicle` keeps events with any of those (`motion` = no AI detection); `from`/`to` are inclusive, in the cameras' local time (`2026-12-03T19:30`, or a bare date for the whole day) |
| `GET /api/moment?at=&span=` | every camera around `at` (epoch ms, ±`span`/2, default 10 min): wired cameras' archive as `ranges`, HomeBase cameras' `events` |
| `GET /api/wired/:serial/block?at=` | the stretch of archive to play for `at` (`from`, `to`, `url`) |
| `GET /api/wired/:serial/clip.mp4?from=&to=` | that stretch as MP4 (cached; Range supported) |
| `GET /api/wired/:serial/frame.jpg?at=&w=` | a still of the archive at `at`, `w` pixels wide |
| `GET /api/events/:id/thumb.jpg` / `clip.mp4` | fetched from the HomeBase on first request, then cached (Range supported); `?download=1` serves it as a file to save |
| `POST /api/sync` | sync now |

## Development

```sh
npm install
npm test
EUFY_CLIPS_DATA=./data node --env-file=.env src/main.mjs
```

## Credits

- [eufy-security-client](https://github.com/bropat/eufy-security-client) (MIT) for login, P2P and the HomeBase
  database commands. It is archived; its successor is [eufy-sdk](https://github.com/mega-yfue/eufy-sdk).
- [eufy-mega-security](https://github.com/mscodemonkey/eufy-mega-security) (MIT) for the ECC media-key format and
  the JPEG header recovery used in `src/thumbnail.mjs`.

## License

MIT
