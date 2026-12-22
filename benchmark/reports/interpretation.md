
## 11. Interpretation (hand-written; every number is from the generated sections above)

### What the results say

1. **Against the strongest baseline, Vantage is not more reliable.** Baseline E is a conventional autonomous FDIR with a flux-adaptive verification scheduler, tuned only on the year-2000 calibration periods. Against E in the main arm, Vantage:
   - let through 33.2% more undetected wrong outputs [95% CI 28.3% to 40.1% more];
   - detected faults 6.1% more slowly and recovered 4.7% more slowly;
   - had a correct-output completion lower by 0.00058 percentage points of its 0.99998 (negligible in size, but the interval excludes zero).

   Vantage did use 6.6% less energy [6.4%, 6.7%], had 0.6% less payload downtime [0.3%, 0.8%], and delivered 7.0% more correct outputs per Wh [6.8%, 7.2%]. On undetected wrong outputs, Vantage is also worse than E on the AGX Orin class (12.0% more), the FPGA class, the crosslink arm, the calibration periods and in every sensitivity variant; in two variants (weights x10, sigma x0.1) the interval reaches zero. Against E, Vantage trades some error protection for energy, and the energy side depends on the agent's own power (point 6).

2. **The large wins over A, B and D come from one modeled mechanism.** Against no intervention (A) and conventional FDIR (B), Vantage removed about 99.9% of undetected wrong outputs and raised completion by 3.2% [1.0%, 5.4%]. Almost all of that is one effect: the model assumes a radiation upset in stored model weights latches, so it keeps corrupting outputs until the weights are reloaded. Vantage's periodic known-answer test finds and reloads all 1,683 such corruptions, while A, B and D find none. When that assumption is removed (sensitivity "no-latch-weights", so only transient upsets remain), Vantage lets through 146 transient wrong outputs against 17 for A and B and 2 for E: 7.6 times worse than doing nothing. Whether weight corruption really latches on the target hardware is therefore the single most important open question, and only a beam test can answer it.

3. **Two weaknesses in the Vantage engine, found by this benchmark and not fixed here.**
   - **Latch-ups are invisible to it on these parts.** Its latch-up detector fires on a current residual above a fixed 12 W, a threshold sized for the 380 W processor the site's default simulation models. The micro latch-up assumed here draws 15% of maximum power: 3.75 W on the Orin NX class, 9 W on the AGX class. Vantage detected 0 of 75 latch-ups (Orin NX) and 0 of 50 (AGX). E, whose threshold is relative to the part's own maximum power, detected all of them. In the model a latch-up wears the part until a power cycle clears it; it does not stop the payload, so it never appears as downtime. In runs with a latch-up, the worst part's modeled health index fell to a mean of 0.17 under Vantage (0.03 on AGX), against 0.95 under E. Health is not one of the 16 requested metrics; it is reported in the supplementary table so this result is not hidden.
   - **It verifies less than the simplest baselines.** Its verification guard turned verification down to 0.036% of compute, where the fixed default kept by A, B and C is 13%. Main arm, transient wrong outputs let through: Vantage 2,405, A and B 319, E 68, D 1. Most of Vantage's energy advantage over E and its 0.8% advantage over A and B come from this reduced verification.

   Neither was changed after the results were seen: the benchmark reports the engine as committed. Both have direct fixes: a latch-up threshold relative to the part's power envelope, and a verification floor no lower than the conventional default. Any fix must be evaluated in a fresh, pre-registered run, not by editing these results.

4. **Where Vantage helps most against B is in proton events.** The completion gain over B is largest in the two periods with large solar proton events: S20031027 (Halloween 2003) +11.1% [9.3%, 12.8%] and S20011103 +8.2% [7.3%, 9.4%]. It is +0.3% to +0.7% in quiet periods. This again reflects how fast latched weight corruptions accumulate when proton flux is high.

5. **Against conservative suspend (C) and static TMR (D):**
   - C avoids radiation by switching the payload off during alerts. It used 13.3% less energy than Vantage [4.4%, 21.6%], but lost 40% of its availability.
   - D (triple modular redundancy on everything) used 18.2% more energy than Vantage. It caught transient upsets best (1 let through), but none of the latched weight corruptions, because all three copies read the same corrupted weights.

6. **Capabilities history did not exercise:**
   - **Crosslinks:** in the hypothetical crosslink arm, no policy, Vantage included, migrated a single workload (0 transfers), so migration success is undefined. The communication metrics there say nothing about Vantage's migration logic.
   - **Thermal:** no policy had a thermal shutdown or any time over the temperature limit on these historical orbits under these hardware assumptions, so thermal management was not tested by history. In the synthetic thermal-stress sensitivity, Vantage completed 11.0% more than E [8.0%, 13.3%], but let through more wrong outputs (77.9% more).
   - **Agent power:** if Vantage's own agent draws 5 W (sensitivity "agent-5W"), its energy advantage over E becomes a 3.4% deficit [2.9%, 3.8%].

7. **No valid action.** Across 1,683 main-arm decisions, Vantage never reported "no valid action" and no action failed. All 147 decisions in the incident dataset (seeds 1 to 3) were weight reloads after a failed known-answer test, so the incident record exercises one branch of the decision engine, not its general trade-off logic.

8. **The earlier ~77% figure was not reproduced.** No benchmark result supports it. Against the strongest baseline the downtime improvement is 0.6%, and on undetected errors Vantage is worse. No parameter was changed to move any result toward or away from that figure.

### Storms requested but not replayed

The CelesTrak historical archive (the only time-matched, no-login source of historical element sets reachable from the run host) ends in 2004. Space-Track requires an account, and CelesTrak's request form requires a CAPTCHA; neither was bypassed. As a result:
- May 2024 (Gannon), February 2022, March 2015 and September 2017 are characterized from recorded space weather only, and were not replayed on trajectories.
- Of the requested storms, only Halloween 2003 was replayed. It is joined by five other recorded storm periods from 2001 and 2003 and seven quiet periods, chosen by objective rules (see METHODOLOGY.md).
- The February 2022 Starlink losses were caused by storm-enhanced atmospheric drag on satellites just after launch. They were not processor failures, and nothing here bears on whether Vantage would have changed them.

### Top three limitations

1. **The fault model is assumed, and the headline depends on it.** Every cross-section, the latch-up magnitude and the assumption that weight corruption latches are category D assumptions, not test results for any part. Removing latching weight faults reverses the comparison with A and B.
2. **Radiation at each satellite is modeled, not measured.** Protons are from GOES at geostationary orbit, mapped to each orbit with a storm-adjusted Störmer cutoff, plus a static AP8 trapped-belt model (no storm-time belt dynamics) and a GCR term. Orbits come from historical element sets, whose position error reaches thousands of km for elements several days old (VALIDATION_REPORT.md, section 3). The satellites are used only as realistic orbits for hypothetical hosted payloads: none of them carried these processors or Vantage.
3. **The baselines are this benchmark's own implementations, not flight FDIR.** E's latch-up threshold (8% of maximum power) was set knowing the injected latch-up draws 15%, which favors E on latch-ups; a real designer would set it from the part's own characterization. Crosslink migration and thermal management were never exercised, so the benchmark says nothing about them.

### What needs hardware testing, in priority order

1. **Persistence of weight corruption under protons** (Vantage's main advantage rests on it): beam-test the target processor and memory running the inference workload. Measure:
   - whether upsets in stored weights persist until reload or are transient, and their rate per fluence;
   - the detection coverage and latency of the known-answer test.
2. **Single-event latch-up signature:** heavy-ion and proton testing for micro latch-ups. Measure the current step relative to idle and maximum draw, the threshold LET and the wear rate. This sets the detection threshold Vantage currently lacks for small parts.
3. **Transient silent-data-corruption rate and verification coverage:** the per-output rate of transient wrong outputs during inference under beam, and what ABFT, DMR and TMR each catch. This sets a defensible verification floor.
4. **SEFI rate and recovery time** of the part, which drive downtime in this model.
5. **Power and latency of the decision agent itself** on flight-like hardware: at 5 W the energy advantage disappears.
6. **Hardware-in-the-loop replay:** run the engine on the flight-like computer while these recorded space-weather periods are played back as sensor inputs, checking that its decisions match this simulation's.
7. **Thermal-vacuum characterization** at the modeled duty cycles. Thermal limits never bound in this benchmark, so that result needs confirmation on hardware, not assumption.
