# Historical replay benchmark

Vantage's decision engine and five baselines, replayed on **measured** space weather (GOES protons, SYM-H, Kp) along **historical** satellite orbits (element sets published at the time, 2000 to 2004), with **simulated** payload computers, faults and outcomes.

Start here:

- [BENCHMARK_REPORT.md](BENCHMARK_REPORT.md): every result, with 95% intervals, including where Vantage did worse (PDF alongside).
- [VALIDATION_REPORT.md](VALIDATION_REPORT.md): what was checked and how.
- [METHODOLOGY.md](METHODOLOGY.md), [DATA_SOURCES.md](DATA_SOURCES.md), [ASSUMPTIONS.md](ASSUMPTIONS.md), [AUDIT.md](AUDIT.md) (audit of the engine before benchmarking).
- [REPRODUCE.md](REPRODUCE.md): one command, `bash benchmark/reproduce.sh`.
- Data: `RESULTS.csv` (one row per run), `SUMMARY.json` (statistics), `INCIDENTS.parquet` / `INCIDENTS.csv` (every Vantage decision in seeds 1 to 3 of the main arm; simulation-generated, conditioned on historical observations, not telemetry).
- Website: `historical/` (Historical Replay page; re-runs any of four periods in the browser).

Labels used throughout: (A) measured, (B) published specification, (C) modeled, (D) assumed, (E) simulated. Nothing here is flight data, and no satellite in the benchmark carried Vantage or the processors modeled.
