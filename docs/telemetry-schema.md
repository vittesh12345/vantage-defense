# Telemetry schema: vantage.telemetry/1

Replay (Mission Control, mode 4) reads telemetry you export from your own
spacecraft and plays it through the same detectors and decision engine that
run in the guided scenario and the sandbox. This page is the contract for
that file. The code is `sim/telemetry.js` (parsing, mapping, units,
validation) and `sim/replay.js` (the replay itself).

## Privacy

The file is read with the browser's FileReader. Nothing is uploaded. The
normalized rows (not the raw file), its name and the hardware profiles you
chose are kept in this browser's IndexedDB (`vantage-replay`) until you
press Delete. They leave the browser only if you press Export. Vantage is
not connected to your spacecraft: recommendations are shown, never sent.

## Shape

One row per satellite per sample, in CSV or JSON.

- **CSV**: RFC 4180 (quoted fields, doubled quotes, CR LF or LF). Comma,
  semicolon or tab separated, detected from the header. Lines starting with
  `#` and blank lines are skipped. The first other line is the header.
- **JSON**: an array of row objects, `{ "rows": [...] }`, or
  `{ "satellites": { "SAT-A": [ {...}, ... ] } }` (the export format).

Only `time` and `satellite` are required. Leave out any column you do not
have: each detector runs only when the columns it reads are present, and the
importer says which ones will run before you apply.

## Channels

Column names are matched for you (case and punctuation ignored, exact names
first, then names that start with a known alias); every choice can be
changed in the importer. Values are converted to the units in the "Valid
range" column, and a value outside that range is an error for its row.

| Key | Channel | Units accepted | Valid range (converted) | Some names matched |
|---|---|---|---|---|
| time | Time (required) | ISO 8601 (Z or offset; no zone means UTC), Unix s, Unix ms, seconds from start, minutes from start |  | time, timestamp, t, datetime, utc |
| sat | Satellite (required) | any text, up to 40 characters |  | satellite, sat, satid, spacecraft, vehicle |
| Tj | Processor junction temperature | °C, K, °F | -60 to 150 | junctiontemp, junction, tj, dietemp, chiptemp |
| Tp | Radiator plate temperature | °C, K, °F | -120 to 120 | radiatortemp, radiator, platetemp, tp, baseplatetemp |
| pProc | Processor power | W, kW, mW | 0 to 2000 | processorpower, procpower, pproc, gpupower, cpupower |
| util | Processor utilization | 0 to 1, % | 0 to 1 | utilization, utilisation, util, gpuutil, cpuutil |
| plannedUtil | Scheduled utilization | 0 to 1, % | 0 to 1 | scheduledutilization, plannedutilization, plannedutil, scheduledutil, schedutil |
| soc | Battery state of charge | 0 to 1, % | 0 to 1 | batterysoc, soc, stateofcharge, battery, batterypct |
| gen | Solar array power | W, kW, mW | 0 to 50000 | solarpower, solar, gen, generation, arraypower |
| load | Bus load | W, kW, mW | 0 to 50000 | load, busload, busloadw, buspower, consumption |
| flux | Particle flux index | index | 0 to 100000 | fluxindex, flux, particleflux, radiationindex, radiation |
| mode | Processor mode | primary, backup, off, tripped |  | mode, processormode, procmode, state, status |

Processor modes are read from these words (case ignored):

| Mode | Accepted |
|---|---|
| primary | primary, on, run, running, nominal, computing, 1, true |
| backup | backup, spare, secondary |
| off | off, idle, 0, false, safe, shed, standby |
| tripped | tripped, trip, fault, failed |

When there is no mode column, a processor drawing under 5 W is read as off,
otherwise as running on its primary processor.

## Limits

- Up to 25 MB, 400,000 rows, 24 satellites and 24 h per file.
- Rows are sorted by time per satellite. Two rows with the same time keep the later one, with a warning.
- A gap longer than 60 s between samples is shown as no data, and the detectors pause for that satellite until data returns. Shorter gaps are interpolated linearly on the engine's 5 s grid (mode is held, not interpolated).

## Validation

Every problem names the line in the file (the header is line 1, comment
lines count), the column, the value, and what is wrong. Problems are grouped
by column and kind, with a suggested fix where the importer can see one:

- **Unit**: when most values in a column fall outside the valid range but at
  least 98 % fit it in another unit, the message names that unit (for
  example, "The values fit Processor junction temperature in °F. Set the
  unit of "die_temp" to °F.") and offers a button that sets it.
- **Time**: unparseable times name the formats accepted.
- **Not a number**, **unknown mode**, **empty satellite**, and missing
  required columns (with the columns still unused).

Rows with problems block the replay until they are fixed, or until you
choose "Skip rows with problems", which replays only the valid rows and
says how many were skipped.

## Which detectors run

| Detector | Needs |
|---|---|
| Thermal prognosis and heat-path degradation | Tj, Tp, pProc |
| Latch-up (power the workload does not explain) | pProc, util |
| Runaway process (load nobody scheduled) | util, plannedUtil |
| Battery prognosis | soc, gen, load |
| Processor thermal trip | mode |
| Radiation-aware verification | flux |
| Corrupted model weights | known-answer test results, which this schema does not carry: never runs in Replay |

## What is modelled in a replay

The channels from your file are used as they are (badge: Imported). The file
does not describe everything the engine reasons about, so these are modelled
and badged as such:

- **Hardware datasheet**: profile A, B or C from `sim/hardware.js`, picked per
  satellite. The thermal model, power model and limits come from it.
- **Orbit**: used to look ahead (sunlight and eclipse in the thermal and
  battery forecasts). Sunlight now is read from solar power when the file
  has it.
- **Workloads and crosslinks**: each satellite gets the simulator's workload
  mix for its slot, sized to the utilization at the start of its file, so
  recovery options that move or slow work have something to move.

Decisions are recommendations from a rules-based policy over mathematical
models (not a trained AI model). Nothing is executed: a replay cannot change
what happened. A recommendation is made again every 5 minutes from newer
numbers while the file still shows the condition, and the incident closes as
cleared when the condition has not been seen for 10 minutes. "No valid
action" (every option breaks a hard constraint) is a possible outcome.

The same file, profiles and seed always give the same replay
(`tests/replay.test.mjs`).

## Template and sample

- `data/samples/telemetry-template.csv`: every column with its unit and three
  rows that show the format. Values are illustrative, not data.
- `data/samples/telemetry-sample.csv`: **synthetic**, generated by
  `tools/make-telemetry-sample.mjs` from a seeded simulator run (its first
  line says so). Three satellites over 54 minutes at 10 s: SAT-A's processor
  heat pipe starts losing fluid at minute 10 and nobody intervenes, so its
  processor trips at about minute 47; SAT-B is healthy and lightly loaded;
  SAT-C is healthy with a two-minute dropout. Its `die_temp` column is in
  degrees Fahrenheit, so the importer's first guess (Celsius) fails on the
  hotter rows and the message shows how to fix it.

Regenerate both with `node tools/make-telemetry-sample.mjs`;
`tests/telemetry.test.mjs` fails if the committed files differ from the
generator's output.

## Export format

```json
{
  "schema": "vantage.telemetry/1",
  "units": "engine",
  "source": "telemetry-sample.csv",
  "exportedAt": "2026-12-20T21:50:00.000Z",
  "satellites": {
    "SAT-A": [ { "time": "2026-09-21T06:01:00.000Z", "Tj": 37.6, "Tp": 18.2, "pProc": 218.4, "util": 0.472, "mode": "primary" } ]
  }
}
```

Values are in engine units (degrees C, W, fractions from 0 to 1); times are
ISO 8601 when the file had absolute times, seconds from the start otherwise.
The importer reads this file back with no mapping changes.
