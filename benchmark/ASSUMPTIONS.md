# Assumptions

Every input is one of:
- **(A)** measured input (historical observation);
- **(B)** published hardware characteristic;
- **(C)** modeled exposure;
- **(D)** assumed failure parameter;
- **(E)** simulated outcome.

Everything in this file is (C) or (D) unless it says otherwise. Each assumption was fixed **before** any evaluation run. Those that drive results are swept in the one-at-a-time sensitivity arms (`experiments/run_all.py`, `SENS`), with results in `BENCHMARK_REPORT.md`.

## Radiation exposure (C)

| # | Assumption | Nominal | Swept | Basis |
|---|---|---|---|---|
| C1 | The device-relevant particle flux is the omnidirectional flux of protons above 30 MeV. Lower-energy protons do not reach the die through spacecraft shielding. | 30 MeV | – | Typical few-mm Al shielding stops protons below about 20–30 MeV. Device cross-sections saturate at higher energy. |
| C2 | Solar protons outside the magnetosphere equal the GOES integral flux (GOES is at GEO), isotropic. The spectrum is log-log interpolated between the >10, >30 and >60 MeV channels and extended above 60 MeV with the 30–60 MeV slope. | – | – | Standard practice for GOES integral channels |
| C3 | Geomagnetic shielding uses the Störmer vertical cutoff with the epoch's IGRF dipole. No shielding above 5 Earth radii (GEO, HEO apogee). | – | – | The dipole cutoff is the textbook first approximation. Above about 5 Re the dipole formula does not apply, and GOES itself observes the flux there. |
| C4 | Storm-time cutoff suppression shifts the cutoff latitude equatorward by k × (−SYM-H)/100 nT. | k = 2.0° | 0°, 4° | Cutoff suppression during intense storms is well documented, but the coefficient is an assumption. |
| C5 | Galactic cosmic rays are an SEE-equivalent >30 MeV proton flux of 100 cm⁻² s⁻¹ outside the magnetosphere, attenuated by (1.5 GV/(Rc + 1.5 GV))^1.6 and by Earth's shadow. Heavy ions dominate GCR single-event effects, which is why the equivalent flux is much larger than the GCR proton flux. | 100 | 10, 1000 | Assumption. Solar-cycle modulation is ignored. |
| C6 | Trapped protons come from AP8 MAX (the windows are 2000–2004). AP8 is static: no storm-time belt changes and no secular drift of the SAA. | AP8 MAX | AP8 MIN | NASA AP8 |
| C7 | Earth's shadow reduces omnidirectional flux by the blocked solid angle. | – | – | Geometry |
| C8 | Every policy sees GOES data 5 min after the measurement, and the on-board flux sensor reads local truth with 5% noise. | 5 min | 30 min | GOES real-time latency is a few minutes |

## Hardware (B and D)

Profiles are in `hardware/profiles.mjs`, with a provenance tag for every parameter:
- `[PUB]`: published;
- `[ASM]`: assumed;
- `[DER]`: derived.

| # | Assumption | Nominal | Swept | Basis |
|---|---|---|---|---|
| D1 | Device-level upset cross-section to the flux index: 5×10⁻⁹ cm² for the Orin NX class, 1×10⁻⁸ cm² for the AGX Orin class, 5×10⁻¹¹ cm² for the radiation-tolerant FPGA | as stated | ×0.1, ×10 | Order of magnitude of published COTS SoC proton tests (literature exists for the Jetson TX2, Xavier, Orin NX and AGX Orin). The full papers could not be reached from the run host (arxiv.org and ntrs.nasa.gov are blocked), so **no number here is a test result for these parts**. |
| D2 | Share of upsets that are SEFIs (hang, watchdog reboot): 0.1 for COTS, 0.05 for FPGA. Share that silently corrupt an active result: 0.2 × utilisation for COTS, 0.3 × utilisation for FPGA. The rest are masked. | – | via D1 | Assumption. SEFIs dominate system-level outcomes in published SoC proton tests. |
| D3 | Micro latch-up cross-section: 1×10⁻¹¹ cm² (Orin NX class), 2×10⁻¹¹ cm² (AGX), 0 (FPGA, SEL-immune [PUB]). Latch current is 15% of maximum power, below the rail limiter. | – | ×0 | Assumption |
| D3b | Baseline E's latch-up detector flags a current residual above 8% of the part's maximum power held for 30 s. This value was chosen knowing the injected latch-up draws 15%, which favors E on latch-ups; a real design would set it from the part's own SEL characterization. Vantage's detector is the engine's own (fixed 12 W), unchanged. | – | – | Benchmark design choice, disclosed |
| D4 | Uncorrected model-weight corruption in memory: 2×10⁻¹⁰ cm² (Orin NX class), 4×10⁻¹⁰ cm² (AGX), 5×10⁻¹² cm² (FPGA). A corrupted model corrupts every output until it is reloaded. | – | ×0, ×10 | Assumption. **This parameter drives the largest result differences** (see the report). |
| D5 | Watchdog reboot time: 45 s (Orin NX class), 60 s (AGX), 20 s (FPGA) | – | – | Assumption |
| D6 | Thermal: junction-to-plate resistance and capacitances as listed. The radiator is sized for a 20 °C plate at 60% load. | – | radiator area ×0.55 ("thermal stress") | Design rule (DER) and assumption |
| D7 | Power: maximum module power 25 W (Orin NX 16GB) and 60 W (AGX Orin 64GB) **[PUB]**. Idle power, bus load, array and battery sizing are assumed or derived. | – | – | NVIDIA product briefs (maximum power modes) |
| D8 | Nominal arm: the in-orbit truth equals the datasheet apart from a ±5% unit spread, for every policy. | no gap | in-orbit upset rate ×2 hidden from every policy | The engine's built-in vendor gaps are invented, so they are not used in the nominal arm. |
| D9 | The thermal limits are the engine's LIMITS (operating limit 85 °C, DVFS throttle 90 °C, trip 100 °C), shared by every policy. | – | – | Engine design. Jetson-class modules throttle at higher junction temperatures, which makes these limits conservative. |

## Workloads and operations (D, E)

| # | Assumption |
|---|---|
| W1 | Each satellite hosts the engine's simulated Earth-observation workloads (wildfire, flood, vessel, methane, crop, change detection, air quality, cloud masking, compression, fine-tune shard), placed by the engine's PLACEMENT table. They are **simulated workloads**, not measured ones. |
| W2 | Primary arm: **no crosslinks.** The trajectories belong to unrelated satellites from different operators, so no workload can move. The crosslinked-fleet arm is labelled **hypothetical**. |
| W3 | Ground stations, pass geometry and the conventional operations timing (20-min review after a trip, 30-min for runaways, 15-min alert delay) are the engine's. |
| W4 | Vantage's on-board decision computation costs 0.5 W per satellite (swept to 5 W), and baseline E's 0.1 W. Known-answer tests are not charged compute for any policy. |
| W5 | Vantage runs with the repository's defaults (`priorities: 'balanced'`, `approval: 'auto'`, no learned history) and is not tuned on any window. Baseline E's thresholds are tuned on the 2000 calibration windows only (`results/tuned_e.json`). |

## Not modelled

- Atmospheric drag.
- Total ionizing dose and displacement damage.
- Surface and deep dielectric charging (relevant to GEO and MEO during storms).
- Solar-cycle modulation of cosmic rays.
- Storm-time changes to the radiation belts.
- Anisotropic SEP arrival and penumbral cutoffs.
- Data-link outages caused by space weather.
- Single-event burnout.
- Real flight-software behaviour of any specific processor.
