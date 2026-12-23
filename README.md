# Chartools

**Live:** https://chartools.gustavocluna81.workers.dev

**Two-way converter between [osu!mania](https://osu.ppy.sh/), [Quaver](https://quavergame.com/) and [Friday Night Funkin'](https://www.newgrounds.com/portal/view/770371) (Psych Engine)** — right in the browser, with no upload, no build and no installation.

| Source ↓ / Target → | osu!mania | Quaver | FNF (Psych Engine) |
| --- | --- | --- | --- |
| **osu!mania** (`.osu`, `.osz`) | — | `.qua`, `.qp` | `.json`, `.zip` |
| **Quaver** (`.qua`, `.qp`) | `.osu`, `.osz` | — | `.json`, `.zip` |
| **FNF** (`.json`, `.zip`) | `.osu`, `.osz` | `.qua`, `.qp` | — |

The source format tab is disabled; the other two remain available. If the chart came from a package with several difficulties (`.osz`, `.qp` or `.zip`), the **Export all difficulties** option appears: a single `.qp`, `.osz` or `.zip` is generated with all of them at once. Everything is processed locally; the only third-party code is [JSZip 3.10.1](https://github.com/Stuk/jszip), [js-yaml 4.1.0](https://github.com/nodeca/js-yaml) and [wasm-media-encoders 0.7.0](https://github.com/arsnyder16/wasm-media-encoders) (WebAssembly OGG Vorbis encoder, used in the YouTube flow), vendored in `vendor/`. The interface uses an **arcade HUD** look: dark ink surfaces, triangle texture (Quaver), halftone (FNF), osu! pink and a signature cyan → blue → pink → lime gradient. The fonts are Chakra Petch (headings), Archivo (body) and Space Mono (data), all SIL OFL in `assets/fonts/`.

The Quaver → osu! conversion uses [qua3osu](https://github.com/IceDynamix/qua3osu) as a reference: SV modes (BPM-compensated, direct or ignored), a default audio offset of -23 ms and handling of extreme SV/BPM values.

## Running

The modules use ES Modules, so they must be served over HTTP (do not open `index.html` via `file://`).

```bash
node dev-server.mjs          # http://localhost:5180/
node dev-server.mjs 8080     # another port
```

The development server is static and dependency-free, and sends `Cache-Control: no-store`. It also responds to `POST /api/chart`, `POST /api/youtube` and `GET /api/youtube/audio` locally using the same Worker modules — so the MP3 and YouTube flows work on `localhost:5180`.

**Production (Cloudflare Workers):** the site is deployed with `node cloudflare/deploy.mjs` (authenticated Wrangler). The Worker serves static files through the `ASSETS` binding, the `/api/chart` API and the YouTube routes (`/api/youtube`, `/api/youtube/audio` and `/api/youtube/thumbnail`); the current version is at https://chartools.lunai.monster (custom domain configured as a Custom Domain in wrangler, alongside https://chartools.gustavocluna81.workers.dev). Without the Worker (purely static hosting), MP3 upload and YouTube links have no generation API; everything else keeps working.

Tests:

```bash
npm test        # 80 tests: parsers, conversions, SV/offset, batches, MP3 DSP, draft generator, API, YouTube, covers/thumbnails and ZIPs
npm run check   # module syntax check
```

## How to use

1. **Add a chart.** Drag (or select) one of the accepted formats:
   - **osu!mania:** `.osu` or `.osz` (an `.osz` can bring several difficulties);
   - **Quaver:** `.qua` or `.qp` (a `.qp` can bring several difficulties);
   - **FNF:** `.json` (Psych Engine/base chart) or `.zip` (mod package with one or more charts).
2. **Audio and background are optional.** If the chart arrives on its own, also drop the audio (`.mp3`, `.ogg`, `.wav`) and the background image (`.png`, `.jpg`, `.jpeg`, `.webp`, `.bmp`, `.gif`) with the names referenced by the chart. Inside `.osz`, `.qp` or `.zip` the files are found automatically (case-insensitive, including subfolders). For FNF charts, loose `Inst.ogg`, `Inst.mp3` or `Inst.wav` are also accepted.
3. **Check the preview.** The canvas shows the notes already adapted to the output format; the bar scrubs through the map and the player plays the original audio.
4. **Choose one of the two output tabs**, adjust the options and download. The download starts immediately and the result card lets you download again.
5. **Several difficulties at once.** When the selected chart belongs to a package with more than one difficulty, all three panels show the **Export all difficulties (N)** checkbox — enabled by default. When checked, the main button downloads a single `.qp`, `.osz` or `.zip` with every difficulty in the package; when unchecked, it downloads only the selected difficulty. The secondary buttons (`.qua`, `.json`, `.osu`) always export only the selected chart.

The **Load example** button adds the osu!mania example. In the empty state there are also ready-made **Quaver** and **FNF** examples, generated and read back by the converter itself — useful for testing all six directions without needing an external file (they have no audio, so `.qp`/`.osz`/`.zip` packages have no audio or are disabled).

## MP3 / YouTube → 5 4K difficulties (beta, no LLM)

In the **MP3 / YouTube → 4K draft** panel of the library you can drag an `.mp3` (or `.ogg`/`.wav`) or paste a YouTube link. The flow is:

1. **Local decoding:** the browser decodes the audio with Web Audio (`OfflineAudioContext`), downmixes to mono and resamples to 11,025 Hz. The audio file **is not uploaded** anywhere.
2. **Browser-side DSP analysis** (`js/audio-analysis.js`, pure JS):
   - 1024-sample STFT / hop 256 with spectral flux per band (kick 28–170 Hz, body 170–620 Hz, mid 620–2300 Hz, high 2300–5450 Hz);
   - BPM by autocorrelation of the onset envelope with a comb of up to 12 harmonics, search from 65–200 BPM in 0.1 steps, local refinement down to 0.002 and half/double-tempo correction (e.g. 75 → 150, 92.3 → 184.6; hardtekk tracks at ~200–240 BPM locked at half-time are doubled when the 8th-note offbeats have as much kick energy as the beats — so ~113 BPM pop tracks with hats on the offbeats are not doubled by mistake);
   - beat-grid phase by offset sweep maximizing alignment with the envelope;
   - onset peaks with adaptive prominence (minimum ~70 ms between attacks), normalized by strength and `kick`/`snare`/`high`/`mid` bands.
3. **`POST /api/chart` API:** only the compact features (BPM, offset, duration and the list of onsets with strength/bands) go to the Worker. It uses `shared/chart-gen.mjs`, a **deterministic rule-based** generator (zero LLM calls, zero keys; **long notes only in vocal-only stretches**):
   - aligns the 16th-note grid phase to the detected onsets (the beat estimator phase can vary by tens of ms) and quantizes onsets onto each profile's grid;
   - measures **local energy** (onsets within ±2 beats) and only fills patterns where the music is active; quiet stretches keep only detected strong onsets (with a per-profile threshold) — no flood of invented notes;
   - **vocal-only stretches → long notes:** runs of at least ~2 beats without kick/snare percussion (only mid-band vocal/melodic onsets) are detected like the vocal intros/breaks in the *Tell Me What You Want* reference. Those stretches skip pattern taps and chords entirely and get sparse long notes instead: snapped to the profile grid, at most one every 2 beats (Beginner/Easy) or every beat (Normal/Dense/Insane), length capped at 3/16 note (≈281 ms at 160 BPM, matching the reference vocal-intro LNs). Every other section stays tap-only, so LNs never stack on top of the rhythmic patterns and the gaps are not left empty or flooded with 16ths;
   - **fixed patterns per profile** (positions inside a 4-beat bar, no randomness): quarter notes always present in active parts; 8th and 16th notes enter according to the profile and the stretch's energy;
   - **chords on kicks (hardstyle/hardtekk style):** every detected kick becomes a **double note**; in continuous-kick stretches (high kick energy around the beat — four-on-the-floor, hardstyle, hardtekk) beats become chords even when the detector did not mark an individual kick, interleaving hits with streams. **Triples** only on strong kicks on heavy beats (downbeat/backbeat): Normal one per bar, Dense one per bar, Insane can triple both heavy beats of the bar (one on each). A strong snare accent also becomes a double in Dense/Insane. After a chord, the following 16th fill is skipped so density does not explode;
   - **columns (read from reference maps — Bass Slut, R4V3 B0Y, Pika Girl, Feel The Melody):** real examples never keep a stair ("snake") for more than 4 notes; runs have median 2, break with jumps of 2–3 columns (~15–25%), short jacks (~5–10%) and chords. The generator follows the same rule: short stairs (2–4 notes, per-profile limit), broken with a ±2/±3 jump or short jack, isolated notes on the least-used column and chords in complementary pairs (`[0,3]`, `[1,2]`, `[0,2]`, `[1,3]`) coming from alternating sides — all deterministic and balanced;
   - **profiles (target notes/beat, v5 — easier scale):** **Beginner** 1.15 (half-note anchors + kick doubles), **Easy** 1.15 (quarter anchors + one 8th offbeat per bar + kick doubles), **Normal** 1.45 (quarter anchors + two 8th offbeats per bar, rare triples on strong downbeats), **Dense** 2.15 (continuous 8th offbeats + kick chords), **Insane** 3.05 (8ths + two 16th pickups per bar + kick doubles/triples and short stairs broken by chords/jumps/jacks). In practice the 2:24 *be around you (FoxTune Remix)* hardtekk track at 161.5 BPM yields ~238 / 481 / 564 / 935 / 1323 notes (~1.7 / 3.4 / 3.9 / 6.5 / 9.2 notes/s) instead of the old ~476 / 695 / 1265 / 1560 / 1857;
   - **result:** taps in rhythmic sections and sparse long notes only in vocal-only, percussion-free stretches (intros, breakdowns, bridges); no holds anywhere else.
4. **Result:** **5 4K drafts at once** (Beginner, Easy, Normal, Dense, Insane), with the audio attached, playing in the preview and automatically included in the `.qp`/`.osz`/`.zip`. By default the selected draft is Normal; **Export all difficulties** takes all 5 together in a single package. The title comes from the file name (or the video); the artist becomes `Unknown` (or the YouTube channel) and the mapper `Chartools MP3`/`Chartools YouTube`.
5. **Cover / thumbnail:** if the MP3 has embedded cover art (ID3v2 APIC/PIC), it becomes the **background** of the 5 drafts (and of the extra draft from **Generate only this**); on YouTube, the video thumbnail (`/api/youtube/thumbnail`) does the same. The image enters the asset pool and goes along in the `.qp`, `.osz`, FNF `.zip` and in the upload to **Test in Quaver Web** — Quaver Web shows the cover as the mapset banner. Without a cover, the drafts have no background.
6. **Generate only this:** the analysis is cached in memory; change the density in the selector and click **Generate only this** to create another draft for that difficulty without recomputing.

### YouTube

Pasting a link (`youtube.com/watch?v=…`, `youtu.be/…`, `/shorts/…`, `/live/…` or the 11-character ID) triggers the same pipeline:

1. **Browser-side yt-dlp downloader (primary).** The page embeds the `yt-downloader` app
   (`https://xyztavo.github.io/yt-downloader/?embed=1`) in a hidden iframe and hands it the link over `postMessage`.
   The downloader runs yt-dlp on Pyodide and ffmpeg.wasm in the browser and transfers back the MP3 bytes, the
   title/artist and the video thumbnail; no file has to be downloaded by hand. All YouTube-specific UI stays in the
   downloader: if YouTube asks for a bot check, the same iframe is shown in a modal with the downloader's own page,
   where you can load a `cookies.txt` under its Cookies panel and click Analyze; the audio still comes back here and
   the modal closes. The iframe is removed when the job ends (or is canceled).
2. **Fallback — built-in Worker API.** Only if the downloader page cannot be loaded at all, the old path runs:
   `POST /api/youtube` resolves the video via InnerTube (Android VR, iOS, visionOS, TV embedded, Web embedded, MWEB,
   WEB, with a Range probe before choosing a stream), the browser fetches the thumbnail (`/api/youtube/thumbnail`) and
   the audio (`/api/youtube/audio`, Range), and the Worker only proxies `*.googlevideo.com`.
3. **Same draft pipeline.** The returned audio (MP3 or M4A) is decoded to 44.1 kHz stereo PCM and converted to **OGG
   Vorbis** with the vendored `wasm-media-encoders`, entering the MP3 flow as an `.ogg` file, so exported packages
   carry audio that Quaver, osu! and FNF can play; the thumbnail becomes the background of the 5 drafts.

Everything stays in the browser; only metadata, the media stream and the thumbnail pass through the proxies used for
CORS. Datacenter IPs can still be flagged by YouTube — with the embedded downloader, load a valid `cookies.txt` (or
switch the downloader's Proxy URL to a residential proxy) when that happens.

The `POST /api/chart` endpoint accepts `density` (one draft) or `densities` (a list, up to 8; by default the site requests all 5). It accepts `POST` only, a JSON body up to 512 KB, and at most 8000 onsets. Validation errors come back as JSON `{ "error": "..." }` with status 400/405/413/422.

**Draft limitations:** it is a starting point to edit in the game, not a final chart. 4K with taps and sparse long notes only in vocal-only, percussion-free stretches (vocal intros/breakdowns); patterns come only from the detected onsets (no melodic intent or verse/chorus structure), so maximum density depends on the attacks the analysis finds, BPM/offset can be wrong on ambiguous tracks or tracks without clear percussion, and very long MP3s (>40 MB) are blocked. On YouTube, videos with persistent bot-checks, live streams and private/regional videos are not supported. If using an LLM (OpenRouter) to refine patterns/structure ever becomes worthwhile, the natural hook is after the analysis — today it is neither necessary nor used.

## What each source provides

### osu!mania → internal model

- `Mode: 3`; `CircleSize` defines the keys (1–18); column = `floor(x * keys / 512)`.
- Taps and holds (`type & 128`), including combo bits.
- Red lines become BPM (`60000 / beatLength`); green lines become SV (`-100 / beatLength`). The parser also accepts the old format without the `uninherited` column.
- Metadata, `PreviewTime`, `AudioFilename` and the first background event `0,0,"file"` in `[Events]`.

### Quaver → internal model

- `.qua` is read as YAML with js-yaml (the same schema used by the Quaver client/loader).
- `Mode: Keys4`/`Keys7` (and legacy values `1`/`2`/`KeysN`); if `Mode` is missing, it is inferred from the lanes. Lanes outside the mode are ignored.
- `TimingPoints` (`StartTime`, `Bpm`; omitted `StartTime` = 0) and `SliderVelocities` (`StartTime`, `Multiplier`). On duplicate times, the last one wins.
- `HitObjects`: 1-indexed `Lane`, `StartTime` (omitted = 0), optional `EndTime` for holds.
- `Title`, `Artist`, `Creator`, `DifficultyName`, `Source`, `Tags`, `SongPreviewTime`, `AudioFile`, `BackgroundFile`.
- `.qp` is opened as a ZIP and every `.qua` found becomes a chart in the library, sharing the package's audio/background.

### FNF (Psych Engine) → internal model

- Accepts JSON wrapped in `{"song": {...}}` or unwrapped, in the Psych Engine 0.6–1.x and base FNF section format (`notes: [{ sectionNotes, sectionBeats | lengthInSteps, changeBPM, bpm, ... }]`).
- **Both sides become 4K.** Each `noteData` 0–7 is folded into `noteData % 4` (left/down/up/right). Opponent and player notes on the same column at the same instant are merged (the longest hold wins) and the collision count appears in the interface.
- Holds: `[time, noteData, sustainMs]` becomes `start`/`end`. Legacy event notes (negative `noteData`) are ignored.
- **BPM:** `song.bpm` is the base BPM; each section with `changeBPM: true` creates a BPM point at the section start, computed from `sectionBeats`/`lengthInSteps` and the current BPM. The result is a timeline compatible with `Conductor.mapBPMChanges()`.
- **Metadata:** `song.song` becomes the title; `artist`/`songArtist`/`songCredit` (if present) become the artist; `creator`/`mapper` become the mapper; `difficulty` (if present) or the file name defines the difficulty. In `.zip` packages, audio is looked up at `songs/<slug>/Inst.{ogg,mp3,wav}` (also with an `assets/` prefix), in other `<slug>/Inst.*` folders or next to the chart; if there is a single chart and a single `Inst.*` in the ZIP, it is used.
- **Not supported:** the official FNF 0.3+ *ChartData v2* format (`notes: { default: [{ t, d, l }] }`). It is detected and rejected with a message explaining why.

## What each output produces

### Quaver (`.qua` / `.qp`)

- **Mode:** `Keys4` or `Keys7`. A 4K/7K source is preserved; other counts (5K, 6K, 8K…) offer `Keys4` or `Keys7` with proportional mapping by column center and symmetric tie-breaking:
  - 7K → 4K: `[0, 0, 1, 2, 2, 3, 3]`
  - 6K → 4K: `[0, 0, 1, 2, 3, 3]`
  - 5K → 4K: `[0, 1, 2, 2, 3]`
  - 5K → 7K: `[0, 2, 3, 4, 6]`
  - Notes that land on the same column at the same instant are merged (the longest hold wins); the collision count appears in the interface.
- **`.qua`:** flat YAML like official mapsets (`AudioFile`, `SongPreviewTime`, `BackgroundFile`, `Mode`, metadata, `TimingPoints`, `SliderVelocities`, `HitObjects`). Strings are always safely quoted and escaped. `HitObjects` use 1-indexed `Lane`; holds carry `EndTime`.
- **SV:** SV points become `SliderVelocities` (`StartTime`, `Multiplier`). The *Preserve SV* checkbox lets you omit them.
- **`.qp`:** a ZIP with everything at the root — one `<Difficulty>.qua` per exported difficulty, audio and background (when present). `.qua` and media names are deduplicated (`audio.ogg`, `audio-2.ogg`). In a batch, each 4K/7K chart keeps its native mode (a `.qp` can contain `Keys4` and `Keys7` together); charts of other counts use the mode selected in the panel. Audio is required to generate a `.qp`; a standalone `.qua` works without it.

### osu!mania (`.osu` / `.osz`)

- **v14 format, `Mode: 3`.** The writer keeps the current columns (Quaver 4K/7K source or FNF 4K). `CircleSize` gets the key count and the `x` coordinates follow `floor((column + 0.5) * 512 / keys)` — 4K: `64, 192, 320, 448`; 7K: `36, 109, 182, 256, 329, 402, 475`.
- **SV — three modes** (inspired by qua3osu):
  - **Compensate BPM (default):** SVs within `0.01x–10x` become normal green lines. Outside that range, the excess is moved into a synthetic BPM point (e.g. BPM 120 with SV 20x → BPM 240 with SV 10x), preserving `BPM × SV`; the synthetic point uses meter 1000 and `omit first barline` to avoid polluting barlines, and barlines resync at the next real measure.
  - **Pass SV:** original BPMs and SVs go through directly; osu! itself clamps multipliers to `0.01x–10x`. SV ≤ 0 becomes `0.01x` with a warning.
  - **Ignore SV (normalized):** red lines only, no SVs.
  - Extreme cases follow qua3osu: BPM 0 becomes beat length `100000000000`; negative/zero SV in compensated mode becomes a BPM compensation of `1e-6` + SV `0.01x` (with a warning for negative SV).
- **Audio offset:** applied to notes, holds, timing points, SVs and `PreviewTime`. The default is **-23 ms when the source is Quaver** (Quaver times by waveform and osu! by ear, as in qua3osu); for FNF sources the default is **0 ms**. The field accepts any value between -5000 and 5000 ms.
- **Difficulty and mapper (optional):** `OD` and `HP` (0–10, default 8) and a mapper name to override `Creator` (also used in the file name).
- **Metadata:** `Title`/`TitleUnicode`, `Artist`/`ArtistUnicode`, `Creator`, `Version`, `Source`, `Tags`, `PreviewTime` and `[Events]` with the background. Line breaks in metadata become spaces; unknown `PreviewTime` becomes `-1`; `BeatmapID: 0`, `BeatmapSetID: -1`.
- **`.osz`:** a ZIP with one `.osu` per difficulty (`<Artist> - <Title> (<Mapper>) [<Difficulty>].osu`) + audio + background at the root. In a batch, all `.osu` files share the selected chart's audio/background and duplicate names get `(2)`, `(3)`… Audio is required for `.osz`; a standalone `.osu` works without it (referencing the original audio name).

### FNF / Psych Engine (`.json` / `.zip`)

- **4K per side only.** Any chart is adapted to 4 columns (same proportional mapping). All notes go to the player side: `noteData` 0–3 and `mustHitSection: true`.
- **`psych_v1` format compatible with older engines.** The JSON includes `format: "psych_v1"`, `sectionBeats` (Psych 1.0+) and `lengthInSteps` (older engines). Because notes use `0–3` with `mustHitSection: true`, the same convention works for Psych 1.0, Psych 0.6/0.7 and base FNF without relying on conversion.
- **Sections and BPM:** each section has 16 steps (4 beats), except the last one before a BPM change or the end of the chart. BPM changes open a new section with `changeBPM: true` and the updated `bpm`, so `Conductor.mapBPMChanges()` lands at the expected time. Changes closer than half a 1/16 step are absorbed; if the first BPM era is too short to produce a section, the next BPM becomes the base BPM from the start (section 0 never has a BPM different from `song.bpm`).
- **Holds:** the duration in ms is preserved in the JSON, but Psych renders the body in section BPM steps — small visual rounding is normal.
- **Optional extra metadata:** the JSON includes `artist`, `creator` and `difficulty` in the `song` object. FNF engines ignore unknown fields; Chartools uses these fields when reading the chart back (including restoring credits on round trips). Third-party FNF charts without these fields come in as `Artist: Unknown` / mapper `Unknown` and the difficulty is inferred from the file name (`song-hard.json` → `Hard`, `data/song/hard.json` → `Hard`, `<slug>.json` → `Normal`).
- **Options:** scroll speed (0.5–10), song name (`song`), `player1`, `player2`, `gfVersion`, `stage` and `needsVoices`. Characters/stage are saved in `localStorage`.
- **`.zip` (one difficulty):**

  ```text
  data/<slug>/<slug>.json     chart (default difficulty)
  songs/<slug>/Inst.<ext>     original audio, when available
  README.txt                  install instructions and warnings
  ```

- **`.zip` (batch, all difficulties):** a single ZIP with one JSON per difficulty in the same `data/<slug>/` folder, sharing `songs/<slug>/Inst.<ext>`:
  - the difficulty named **Normal** (or the first in the package, if there is no Normal) becomes `<slug>.json`, the default file Psych loads;
  - the others become `<slug>-<difficulty>.json` (e.g. `song-hard.json`, `song-easy.json`), which is exactly Psych's built-in Easy/Normal/Hard mapping; custom versions like `7K Normal` become `song-7k-normal.json`; duplicate names get `-2`, `-3`…;
  - `README.txt` lists each difficulty with its file, notes and holds, plus install instructions.
  - The `<slug>` follows Psych's `Paths.formatToSongPath()` rule (lowercase, spaces and `~&;<>#` become `-`, punctuation like `. , ' " % ? !` is removed, parentheses remain).
- **Audio:** the original file is included without transcoding. Psych desktop expects `Inst.ogg` (Ogg Vorbis); if the audio is `.mp3`/`.wav`, the `.zip` includes `Inst.<ext>` with a warning and a ready-to-use `ffmpeg` command in `README.txt`. In `.osz`/`.qp` with `.ogg`, the path is already correct.
- **Vocals:** they are not separated or generated. `needsVoices` comes as `false`; if you add `Voices.ogg`, change it to `true` in the JSON.

## Round trips: what survives

- **Notes, holds and times:** preserved in any 4K cycle (e.g. osu!mania → Quaver → FNF → osu!mania) within each format's ms/step rounding.
- **BPM:** round BPM points survive cycles; very close changes (< half a 1/16 step) may be absorbed by FNF, and FNF repositions changes onto the section grid (up to half a 1/16 step of the previous BPM).
- **Columns:** Quaver ↔ osu!mania preserve 4K/7K. Passing through FNF reduces to 4K (with collision merging); there is no way to get back to 7K automatically.
- **SV:** osu!mania ↔ Quaver preserve SV (on Quaver → osu! choose the desired mode); in compensated mode, extreme SVs may generate synthetic BPM points. FNF has no concept of SV, so it is lost when passing through there (Quaver → FNF → Quaver comes back without SV, by design).
- **Metadata:** title, artist, mapper, difficulty, source/tags and preview survive between Chartools formats; third-party FNF only brings the song name. Background is not included in the FNF package (there is no standard slot), so FNF → osu/Quaver comes out without a background.

## Known limitations

- FNF: only 4 columns per side and all notes on the player (there is no 2-player/duet mode); official ChartData v2 is not supported.
- FNF: LNs may be visually quantized to the section step; hit time remains in ms.
- FNF: no audio transcoding (MP3/WAV → OGG) and no vocal generation.
- Quaver: only `Keys4` and `Keys7`; SV is mapped from/to green lines. The osu! writer does not convert Quaver maps with `BPMDoesNotAffectScrollVelocity: true` to the normalized format (SVs are treated as denormalized, Quaver's default).
- osu!mania: `CircleSize` from 1 to 18 in the writer; in practice the targets are 4K (FNF) and 4K/7K (Quaver). Quaver's time signature (3/4) is not preserved — the writer uses 4/4 (and 1000 on synthetic compensation points).
- In a multi-difficulty batch, all charts share the selected chart's audio/background; charts from an `.osz`/`.qp` that use different media are not split automatically.
- Extremely close BPM changes (< half a 1/16 step) may be absorbed by the next section.
- There is no conversion of osu!standard/taiko/catch, storyboards, videos, custom hitsounds or samples.
- The whole `.osz`/`.qp`/`.zip` is read into browser memory; very large files depend on available RAM.

## Structure

```text
index.html               interface (arcade HUD, 3 output tabs, library, MP3 panel, demos)
css/style.css            dark theme with signature gradient, triangles/halftone and per-format accents
js/osu.js                .osu parser (pure, no DOM)
js/quaver.js             .qua parser (YAML via injected js-yaml)
js/fnf.js                FNF/Psych chart parser (object/text, difficulty)
js/convert.js            canonical model + column adaptation + .osu, .qua and FNF writers
js/archive.js            ZIP reading, .qp/.osz media, .osz, .qp and FNF .zip
js/audio-analysis.js     MP3 DSP: STFT, bands, BPM, phase, onset peaks (pure, testable in Node)
js/mp3.js                Web Audio decoding + analysis + call to /api/chart
js/app.js                interface state, canvas preview, audio, MP3, downloads
js/demo.js               built-in example chart
shared/chart-gen.mjs     deterministic 4K draft generator v5 (5 easier profiles, vocal-only long notes, kick chords, energy-based patterns) — used by the Worker and dev-server
shared/youtube.mjs       InnerTube resolution + googlevideo audio proxy
shared/chart-api.mjs     HTTP validation and POST /api/chart handler
cloudflare/worker.mjs    Worker: ASSETS + /api/chart + /api/youtube
cloudflare/deploy.mjs    staging + deploy via Wrangler (workers.dev)
assets/fonts/            Chakra Petch (700 normal/italic), Archivo (variable) and Space Mono (WOFF2, SIL OFL)
assets/favicon.svg       brand icon
vendor/jszip.min.js      JSZip 3.10.1 (MIT)
vendor/js-yaml.min.js    js-yaml 4.1.0 (MIT)
vendor/WasmMediaEncoder.min.js  wasm-media-encoders 0.7.0 UMD (MIT)
vendor/ogg.wasm          Ogg Vorbis encoder from wasm-media-encoders (MIT)
fixtures/demo.osu        same example chart, used in tests
tests/core.test.mjs      osu!mania, Quaver and FNF output tests
tests/reverse.test.mjs   Quaver/FNF parser tests, osu!mania writer, SV/offset and full round trips
tests/batch.test.mjs     file naming and multi-difficulty package tests (.qp, .osz and FNF .zip)
tests/audio.test.mjs     synthetic BPM/offset/onset tests, draft generator (5 profiles) and /api/chart API
tests/youtube.test.mjs   URL parsing, client resolution/fallback, proxy and YouTube handler tests
dev-server.mjs           dependency-free static server + local /api/chart and /api/youtube
```

The core modules (`osu.js`, `quaver.js`, `fnf.js`, `convert.js`, `archive.js`) do not touch the DOM and can be imported directly in Node 22+ for automation or a future CLI.
