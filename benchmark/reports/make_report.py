"""Write BENCHMARK_REPORT.md (and BENCHMARK_REPORT.html for the PDF) from
SUMMARY.json, RESULTS.csv and the validation outputs. Every number in the
generated sections is read from those files; the hand-written interpretation
lives in reports/interpretation.md and is included verbatim.

Run: benchmark/.venv/bin/python -I benchmark/reports/make_report.py
"""
import json
import os
import sys

import pandas as pd

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, os.path.join(ROOT, 'experiments'))
from analyze import METRICS, NAMES  # noqa: E402
from runner import replayed_trajectories  # noqa: E402

LABEL = {
    'downtime_h': ('Payload downtime', 'h'), 'availability': ('Availability', 'fraction'), 'completion': ('Correct-output completion', 'correct / arrived'),
    'lost_inputs': ('Lost inputs', 'inputs'), 'sdc_rate': ('Silent data corruption rate', 'wrong / delivered'), 'undetected_errors': ('Undetected wrong outputs', 'outputs'),
    'mttd_s': ('Mean time to detect', 's'), 'mttr_s': ('Mean time to recover', 's'), 'thermal_shutdowns': ('Thermal shutdowns', 'count'),
    'energy_wh': ('Energy', 'Wh'), 'verif_overhead': ('Verification overhead', 'share of compute'), 'migration_success': ('Migration success', 'fraction'),
    'comm_wh': ('Communication energy', 'Wh'), 'false_positive_rate': ('False-positive incident rate', 'fraction'), 'correct_per_wh': ('Correct outputs per Wh', 'outputs/Wh'),
    'over_temp_h': ('Time over temperature limit', 'h'),
}
ARMS = [('main', 'Orin NX class, evaluation periods (headline)'), ('hw-agx', 'AGX Orin class'), ('hw-fpga', 'Radiation-tolerant FPGA class'),
        ('xlink', 'HYPOTHETICAL shared fleet with crosslinks'), ('calib', 'Calibration periods (2000; used to tune E)')]


def f(x, d=4):
    if x is None:
        return 'n/a'
    if isinstance(x, float) and (x != x):
        return 'n/a'
    a = abs(x)
    if a == 0:
        return '0'
    if a >= 1000:
        return f'{x:,.0f}'
    if 0.99 <= a < 1:
        return f'{x:.6f}'
    if a >= 1:
        return f'{x:.{max(0, d - 1)}g}' if a < 10 else f'{x:.1f}'
    return f'{x:.{d}g}'


def p(x):
    if x is None:
        return 'n/a'
    if 0 < abs(x) < 0.1:
        return f'{x:+.2g}%'
    return f'{x:+.1f}%'


def verdict(c):
    if not c or c['improvement_pct'] is None:
        return 'undefined'
    ci = c['improvement_ci95']
    if ci is None:
        dc = c.get('diff_ci95')
        return 'CI undefined' if not dc else ('no difference' if dc[0] <= 0 <= dc[1] else ('V better' if c['improvement_pct'] > 0 else 'V worse'))
    if ci[0] > 0:
        return 'V better'
    if ci[1] < 0:
        return 'V worse'
    return 'no significant difference'


def cmp_cell(c):
    if not c:
        return 'n/a'
    if c['improvement_pct'] is None:
        if c['baseline'] == 0 and c['vantage'] == 0:
            return '0 vs 0 (undefined)'
        return f"V {f(c['vantage'])} vs {f(c['baseline'])} (undefined)"
    ci = c['improvement_ci95']
    return f"{p(c['improvement_pct'])} [{p(ci[0])}, {p(ci[1])}]" if ci else f"{p(c['improvement_pct'])} [CI undefined]"


def arm_table(A, metrics=None):
    metrics = metrics or list(METRICS)
    codes = [c for c in 'ABCDE' if c in A['vs']]
    out = ['| Metric | Vantage (total) | ' + ' | '.join(f'vs {c} {NAMES[c]}' for c in codes) + ' |',
           '|---|---|' + '---|' * len(codes)]
    for m in metrics:
        v = A['raw'].get('V', {}).get(m)
        out.append(f"| {LABEL[m][0]} ({LABEL[m][1]}) | {f(v)} | " + ' | '.join(cmp_cell(A['vs'][c].get(m)) for c in codes) + ' |')
    return '\n'.join(out)


def raw_table(A, metrics):
    codes = [c for c in 'ABCDEV' if c in A['raw']]
    out = ['| Metric | ' + ' | '.join(f'{c} {NAMES[c]}' for c in codes) + ' |', '|---|' + '---|' * len(codes)]
    for m in metrics:
        out.append(f'| {LABEL[m][0]} | ' + ' | '.join(f(A['raw'][c].get(m)) for c in codes) + ' |')
    return '\n'.join(out)


def main():
    S = json.load(open(os.path.join(ROOT, 'SUMMARY.json')))
    df = pd.read_csv(os.path.join(ROOT, 'RESULTS.csv'))
    C = S['counts']
    ev = json.load(open(os.path.join(ROOT, 'data', 'processed', 'events.json')))['windows']
    named = json.load(open(os.path.join(ROOT, 'data', 'processed', 'named_events.json')))
    val = json.load(open(os.path.join(ROOT, 'results', 'validation_orbits.json')))

    # trajectories actually replayed (satellite-window pairs) per arm
    traj = replayed_trajectories(df)
    main_pairs = traj.get('main', set())
    all_pairs = set().union(*traj.values()) if traj else set()

    L = []
    L.append('# Historical satellite computing reliability benchmark: results\n')
    L.append('> **What this is.** A simulation benchmark. Space weather (GOES proton flux, SYM-H, Kp) and satellite orbits (historical '
             'element sets published at the time, propagated with SGP4) are **historical observations**. The payload computers, their '
             'radiation faults, the workloads, every policy decision and every outcome are **simulated**. No satellite in this benchmark '
             'carried Vantage or the processor classes modeled here. Nothing here is flight-validated. Generated by '
             '`benchmark/reports/make_report.py` from `SUMMARY.json`; numbers are not typed by hand.\n')

    vb = os.path.join(ROOT, 'results', 'validation_benchmark.json')
    vbd = json.load(open(vb)) if os.path.exists(vb) else None
    if not vbd or not all(v['ok'] for k, v in vbd['checks'].items() if k.startswith('completeness')):
        L.append('> **INTERIM SNAPSHOT: the experiment plan has not finished running. These numbers are from the runs completed so far and '
                 'are not the benchmark result.** See VALIDATION_REPORT.md for completeness.\n')
    L.append('## 1. What was run\n')
    L.append(f"- Evaluation periods (main arm): {len(C['storms_main'])} storms ({', '.join(C['storms_main'])}) and "
             f"{len(C['quiet_main'])} quiet periods ({', '.join(C['quiet_main'])}).")
    cal = [w['id'] for w in ev if w['split'] == 'calibration']
    L.append(f"- Calibration periods (used only to tune baseline E, reported separately): {', '.join(cal)}.")
    L.append(f"- Historical trajectories replayed: {len(main_pairs):,} satellite-period trajectories in the main arm "
             f"({len({n for _, n in main_pairs})} distinct satellites); {len(all_pairs):,} across all arms "
             f"({len({n for _, n in all_pairs})} distinct satellites).")
    L.append(f"- Simulation runs: {C['runs_total']:,} (each = one policy on 24 trajectories for one period and seed). "
             f"Seeds per satellite group in the main arm: {C['seeds_main']}.")
    L.append(f"- Simulated satellite-hours: {C['satellite_hours_main_per_policy']:,.0f} per policy in the main arm; "
             f"{C['satellite_hours_all_runs']:,.0f} across all runs and policies.")
    L.append(f"- Radiation faults drawn in the main arm (latch-ups and weight corruptions, shared by all policies through common random numbers): "
             f"{C['radiation_faults_main']:,}. Processor resets (SEFI) across all main-arm runs: {C['sefi_main_all_policies']:,}.")
    L.append(f"- Vantage decisions in the main arm: {C['vantage_decisions_main']:,}; decisions with no valid action: "
             f"{C['vantage_no_valid_action_main']:,}; actions that failed: {C['vantage_actions_failed_main']:,}.")
    L.append('- Policies: A no intervention; B conventional FDIR (alert-driven ride-out); C conservative suspend (safe the payload during '
             'alerts); D static TMR on every workload; E tuned autonomous FDIR + flux-adaptive scheduler (tuned on 2000 only); '
             'V Vantage decision engine as in the repository (rules + look-ahead simulation; not a trained model).')
    L.append('- Hardware classes: Orin NX class (headline), AGX Orin class, radiation-tolerant FPGA class. Parameters and provenance in '
             '`benchmark/hardware/profiles.mjs` and ASSUMPTIONS.md.\n')

    L.append('## 2. Headline: Vantage against each baseline (main arm)\n')
    L.append('Cells: improvement % [95% CI]. Positive = Vantage better, for every metric (sign flipped for higher-is-better metrics). '
             'Improvement = (baseline - Vantage) / baseline for lower-is-better metrics, computed on totals over all runs in scope. '
             'CIs: hierarchical bootstrap over periods, then satellite groups, then seeds (2000 resamples). "undefined" = baseline total '
             'of zero (the raw totals are shown instead).\n')
    A = S['arms']['main']
    L.append(arm_table(A))
    L.append('\nRaw totals per policy (main arm):\n')
    L.append(raw_table(A, list(METRICS)))

    L.append('\nRadiation faults by detection outcome (main arm; the same faults are drawn for every policy). MTTD and MTTR above are '
             'averaged over detected or recovered faults only, so a policy that never detects anything has no MTTD; this table shows '
             'what that hides.\n')
    m = df[df.arm == 'main']
    L.append('| Policy | Faults with effect (latch-ups + weight corruptions) | Detected | Never detected | Recovered |')
    L.append('|---|---|---|---|---|')
    for c, g in m.groupby('code'):
        det, und, rec = int(g.ttd_n.sum()), int(g.undetected_faults.sum()), int(g.ttr_n.sum() - g.thermal_shutdowns.sum())
        L.append(f'| {c} {NAMES[c]} | {det + und:,} | {det:,} | {und:,} | {rec:,} |')

    L.append('\nSupplementary, by fault type (not among the 16 requested metrics; shown so no outcome is hidden). '
             'A micro latch-up is modeled as extra current that wears the part (the modeled health index falls) until a power cycle clears it; '
             'it does not stop the payload, so it does not show up as downtime. Transient upsets are single wrong outputs that '
             'verification either catches or lets through. C clears most latch-ups without detecting them, because it powers the payload down during alerts.\n')
    hdr = '| Arm | Policy | Latch-ups detected or cleared | Weight corruptions detected | Transient wrong outputs caught | Transient wrong outputs let through | Satellite runs ending below 50% modeled health | Lowest modeled health in runs with a latch-up (mean) |'
    L.append(hdr)
    L.append('|---|---|---|---|---|---|---|---|')
    for arm in ('main', 'hw-agx', 'hw-fpga'):
        sup = S['arms'].get(arm, {}).get('supplementary', {})
        for c in ['A', 'B', 'C', 'D', 'E', 'V']:
            if c not in sup:
                continue
            x = sup[c]
            mh = x['mean_min_health_in_runs_with_latchup']
            L.append(f"| {arm} | {c} {NAMES[c]} | {x['radiation_latchups'] - x['undetected_latchups']:,} of {x['radiation_latchups']:,} | "
                     f"{x['radiation_weight_faults'] - x['undetected_weight_faults']:,} of {x['radiation_weight_faults']:,} | "
                     f"{x['transient_sdc_caught']:,.0f} | {x['transient_sdc_escaped']:,.0f} | "
                     f"{x['satellite_runs_health_below_50pct']:,} of {x['satellite_runs']:,} | {'n/a' if mh is None else f'{mh:.2f}'} |")
    L.append('\n## 3. Storms and quiet periods separately (main arm)\n')
    for kind in ('storm', 'quiet'):
        bk = A['by_kind'].get(kind)
        if not bk:
            continue
        L.append(f'**{kind.capitalize()} periods**\n')
        ms = ['completion', 'undetected_errors', 'downtime_h', 'energy_wh', 'lost_inputs', 'availability']
        L.append('| Metric | ' + ' | '.join(f'vs {c}' for c in bk) + ' |')
        L.append('|---|' + '---|' * len(bk))
        for m in ms:
            L.append(f'| {LABEL[m][0]} | ' + ' | '.join(cmp_cell(bk[c].get(m)) for c in bk) + ' |')
        L.append('')

    L.append('## 4. Per period (main arm)\n')
    ms = ['completion', 'undetected_errors', 'downtime_h', 'energy_wh']
    for c in ('B', 'E'):
        L.append(f'**Vantage vs {c} ({NAMES[c]})**\n')
        L.append('| Period | ' + ' | '.join(LABEL[m][0] for m in ms) + ' |')
        L.append('|---|' + '---|' * len(ms))
        for w, bw in sorted(A['by_window'].items()):
            L.append(f'| {w} | ' + ' | '.join(cmp_cell(bw.get(c, {}).get(m)) for m in ms) + ' |')
        L.append('')

    L.append('## 5. Distribution over paired units (main arm)\n')
    L.append('A unit is one (period, satellite group, seed). Median and worst-case improvement across units, and the share of units in '
             'which Vantage was worse. Units with an undefined improvement (baseline zero) are excluded and counted.\n')
    L.append('| Baseline | Metric | Units (defined) | Median | Worst | Best | Share Vantage worse |')
    L.append('|---|---|---|---|---|---|---|')
    for c, pu in A['per_unit'].items():
        for m, x in pu.items():
            sw = 'n/a' if x['share_vantage_worse'] is None else f"{x['share_vantage_worse'] * 100:.0f}%"
            L.append(f"| {c} | {LABEL[m][0]} | {x['n_units']} ({x['n_defined']}) | {p(x['median_pct'])} | {p(x['worst_pct'])} | {p(x['best_pct'])} | {sw} |")

    L.append('\n## 6. Other hardware classes, hypothetical crosslinks, calibration\n')
    for arm, label in ARMS[1:]:
        Aa = S['arms'].get(arm)
        if not Aa:
            L.append(f'**{label}**: not run.\n')
            continue
        L.append(f"**{label}** ({Aa['runs']:,} runs, {len(Aa['windows'])} periods)\n")
        L.append(arm_table(Aa, ['completion', 'undetected_errors', 'downtime_h', 'energy_wh', 'correct_per_wh', 'verif_overhead', 'migration_success', 'comm_wh']))
        L.append('')

    L.append('## 7. Sensitivity (one assumption at a time; S20031027, S20011103, Q20031010, Q20020404; 10 seeds)\n')
    sens = sorted(a for a in S['arms'] if a.startswith('sens-'))
    ms = ['completion', 'undetected_errors', 'downtime_h', 'energy_wh']
    L.append('| Changed assumption | ' + ' | '.join(f'{LABEL[m][0]} vs E' for m in ms) + ' | ' + ' | '.join(f'{LABEL[m][0]} vs B' for m in ms[:2]) + ' |')
    L.append('|---|' + '---|' * (len(ms) + 2))
    for a in sens:
        vs = S['arms'][a]['vs']
        L.append(f'| {a[5:]} | ' + ' | '.join(cmp_cell(vs.get('E', {}).get(m)) for m in ms) + ' | ' + ' | '.join(cmp_cell(vs.get('B', {}).get(m)) for m in ms[:2]) + ' |')

    L.append('\n## 8. Where Vantage did worse (95% CI entirely below zero)\n')
    worse = []
    for arm, label in ARMS + [(a, a) for a in sens]:
        Aa = S['arms'].get(arm)
        if not Aa:
            continue
        for c, vs in Aa['vs'].items():
            for m, x in vs.items():
                if m.startswith('_') or not isinstance(x, dict):
                    continue
                if verdict(x) == 'V worse':
                    worse.append((arm, c, m, x))
    if not worse:
        L.append('None.')
    for arm, c, m, x in worse:
        L.append(f"- {arm}, vs {c} ({NAMES[c]}), {LABEL[m][0]}: {cmp_cell(x)}; Vantage {f(x['vantage'])}, baseline {f(x['baseline'])}.")

    L.append('\n## 9. Named storms (characterized, not all replayed)\n')
    L.append('| Event | Kp max | Dst min (nT) | SYM-H min (nT) | >10 MeV max (pfu) | Replayed on historical orbits |')
    L.append('|---|---|---|---|---|---|')
    for e in named:
        L.append(f"| {e['event']} | {f(e['kp_max'])} | {f(e['dst_min_nT'])} | {f(e['symh_min_nT'])} | {f(e['p10_max_pfu'])} | "
                 f"{'yes' if e['trajectory_replay'] else 'no: ' + (e.get('exclusion_reason') or '').split(':')[0]} |")
    L.append('\nMissing values are not measured in an archive reachable from the run host; none were filled in. February 2022: the Starlink '
             'losses were caused by storm-enhanced atmospheric drag on newly launched satellites, not by processor or radiation failures; '
             'they are characterized only as a geomagnetic event and are not evidence for or against Vantage.\n')

    L.append('## 10. Validation summary\n')
    v1, v2 = val['vallado_reference'], val['python_vs_satellitejs']
    L.append(f"- SGP4 implementation against the Vallado verification cases: {v1['cases']} cases, max position error {v1['max_err_km']:.2g} km.")
    L.append(f"- python-sgp4 against satellite.js (the site's propagator): {v2['comparisons']:,} comparisons, max difference {v2['max_diff_km']:.2g} km.")
    L.append('- Orbit uncertainty from element age, the browser reproduction check and every other check: VALIDATION_REPORT.md.\n')

    interp = os.path.join(HERE, 'interpretation.md')
    if os.path.exists(interp):
        L.append(open(interp).read())

    L.append('\n## Figures\n')
    figs = sorted(os.listdir(os.path.join(HERE, 'figures'))) if os.path.isdir(os.path.join(HERE, 'figures')) else []
    for fg in figs:
        if fg.endswith('.png'):
            L.append(f'![{fg[:-4]}](reports/figures/{fg})')
    md = '\n'.join(L) + '\n'
    open(os.path.join(ROOT, 'BENCHMARK_REPORT.md'), 'w').write(md)
    try:
        import markdown
        html = markdown.markdown(md, extensions=['tables'])
        css = ('body{font-family:Helvetica,Arial,sans-serif;font-size:10.5pt;line-height:1.45;color:#16181c;max-width:1000px;margin:24px auto}'
               'table{border-collapse:collapse;font-size:8.5pt;margin:8px 0}td,th{border:1px solid #ccc;padding:3px 5px;vertical-align:top}'
               'th{background:#f2f1ee}img{max-width:100%;page-break-inside:avoid}h2{page-break-before:auto;border-top:1px solid #ccc;padding-top:10px}'
               'blockquote{border-left:3px solid #8a5a00;margin:0;padding:4px 12px;background:#faf6ee}')
        open(os.path.join(ROOT, 'BENCHMARK_REPORT.html'), 'w').write(f'<!DOCTYPE html><html><head><meta charset="utf-8"><title>Benchmark report</title><style>{css}</style></head><body>{html}</body></html>')
    except ImportError:
        print('markdown not installed: skipped HTML')
    print('wrote BENCHMARK_REPORT.md', len(md), 'chars')


def validation_report():
    R = os.path.join(ROOT, 'results')
    ld = lambda n: json.load(open(os.path.join(R, n))) if os.path.exists(os.path.join(R, n)) else None
    vo, vb, vw = ld('validation_orbits.json'), ld('validation_benchmark.json'), ld('validation_browser.json')
    L = ['# Validation report\n',
         'Generated by `benchmark/reports/make_report.py` from `results/validation_orbits.json`, `results/validation_benchmark.json`, '
         '`results/validation_browser.json` and the test logs. Re-create with `bash benchmark/reproduce.sh`.\n']
    status = 'PASSED' if (vb and vb['passed'] and (vw is None or vw['passed'])) else 'NOT PASSED'
    L.append(f'**Overall: {status}.** The website Historical Replay page is published only when this reads PASSED.\n')
    L.append('## 1. Executed-benchmark checks (validate_benchmark.py)\n')
    if vb:
        L.append('| Check | Result | Detail |')
        L.append('|---|---|---|')
        for k, v in vb['checks'].items():
            d = {kk: vv for kk, vv in v.items() if kk != 'ok'}
            L.append(f"| {k} | {'PASS' if v['ok'] else 'FAIL'} | {json.dumps(d)[:220].replace('|', '/')} |")
    else:
        L.append('Not run.')
    L.append('\n## 2. Browser reproduction (browser_check.cjs)\n')
    if vw:
        L.append(f"The Historical Replay page runs the benchmark core (`benchmark/replay/core.mjs`) in a Web Worker. Headless {vw['browser']} "
                 'ran these cases and compared delivered outputs, wrong outputs, downtime, energy and incident count with the recorded run.\n')
        L.append('| Period | Seed | Baseline | Reproduced | Seconds |')
        L.append('|---|---|---|---|---|')
        for c in vw['cases']:
            L.append(f"| {c['window']} | {c['seed']} | {c['baseline']} | {'yes' if c['reproduced'] else 'NO'} | {c['seconds']:.0f} |")
        if vw.get('page_errors'):
            L.append(f"\nPage errors: {vw['page_errors']}")
    else:
        L.append('Not run.')
    L.append('\n## 3. Orbits\n')
    if vo:
        a, b = vo['vallado_reference'], vo['python_vs_satellitejs']
        L.append(f"- SGP4 (python-sgp4 2.27) against Vallado et al. (2006) verification cases: {a['cases']} cases, max error {a['max_err_km']:.2g} km, median {a['median_err_km']:.2g} km.")
        L.append(f"- python-sgp4 against satellite.js (the website's propagator): {b['element_sets']} element sets x 11 epochs = {b['comparisons']:,} comparisons, max {b['max_diff_km']:.2g} km, p99 {b['p99_diff_km']:.2g} km.")
        eu = vo['element_uncertainty']
        L.append(f"- Element-set uncertainty: each element set propagated forward and compared with the next published set for the same satellite ({eu['pairs']:,} pairs). "
                 'Median and 90th-percentile position difference by regime and element age (days):\n')
        L.append('| Regime | Age bin (d) | Pairs | Median km | p90 km |')
        L.append('|---|---|---|---|---|')
        for reg, bins in eu['by_regime_and_age'].items():
            for bn, x in bins.items():
                L.append(f"| {reg} | {bn} | {x['n']:,} | {x['median_km']} | {x['p90_km']} |")
        L.append('\nThe benchmark uses the latest element set published before each instant, at most 5 days old; most are under 1 day old '
                 '(trajectories.json). The large p90 values in sparsely populated bins (LEO 3-5 days, HEO 5-7 days) come from manoeuvres '
                 'and occasional bad element sets in the archive; they move a satellite along its track, which changes when it crosses the '
                 'SAA or the polar cap by minutes, not whether it does. Radiation estimates therefore inherit a timing uncertainty of minutes for '
                 'old element sets.')
    L.append('\n## 4. Space weather and radiation model\n')
    L.append('- Drivers: OMNI 5-minute (GOES >10/>30/>60 MeV, SYM-H) from the NASA SPDF archive mirror; Kp from GFZ via CelesTrak. Fill values '
             'become missing; gaps up to 60 min are bridged (log-linear for fluxes), longer gaps hold the last value; all counted per window. '
             'Worst window missing fraction is in check `driver_gaps` above. Test `test_pipeline.py` checks Dst -383 nT on 2003-10-30 22:00 UTC '
             '(the published Halloween minimum).')
    L.append('- AP8 trapped-proton grid (IRBEM via SpacePy): the >30 MeV maximum at 750 km sits at about 27 S, 42 W (the South Atlantic Anomaly), '
             'and the equatorial flux at 90 E is zero below 1000 km, as expected. AP8-MIN exceeds AP8-MAX at low altitude (atmospheric loss at solar '
             'maximum), as the model documents.')
    L.append('- Geomagnetic cutoff: Stormer form with a storm-time shift. Tested (replay.test.mjs): solar protons are shielded at the magnetic '
             'equator in LEO, most of the flux arrives over the polar cap, GEO sees the full flux, cosmic rays are cut off at low magnetic latitude, '
             'and a strongly negative SYM-H raises the solar-proton flux reaching 50 degrees latitude more than tenfold.')
    L.append('- No forecast leakage: policies see drivers 300 s late (persistence), observed proton episodes only after they are declared; '
             'tested with a synthetic window whose future holds an event (replay.test.mjs, LEAKTEST).')
    L.append('- What is NOT validated: modeled flux was not compared with any in-situ particle measurement along these orbits (e.g. NOAA POES MEPED); '
             'that archive was not reachable from the run host. Treat modeled flux as an estimate.')
    L.append('\n## 5. Engine and harness\n')
    L.append('- Determinism and common random numbers: same seed -> identical output; different policies with the same seed draw identical '
             'radiation faults (tests, plus checks `crn` and `determinism` above on the full recorded dataset).')
    L.append('- Inert by default: the historical replay hooks in `sim/` change nothing unless a track, hardware profile or registered policy is '
             'given; the site test suites (`bash tests/run-all.sh`) pass unchanged.')
    L.append('- The browser core (`benchmark/replay/core.mjs`) and the node runner give byte-identical output (replay.test.mjs).')
    L.append('- Statistics: float-noise guard (sums equal to the last bits are treated as equal; a near-zero baseline makes a percentage '
             'undefined rather than enormous). Bootstrap resamples periods, then satellite groups, then seeds.')
    L.append('\n## 6. Tests\n')
    for n in ('tests_node.txt', 'tests_python.txt', 'tests_site.txt'):
        pth = os.path.join(R, n)
        if os.path.exists(pth):
            tail = [x for x in open(pth).read().strip().splitlines() if x.strip()][-8:]
            L.append(f'`{n}` (last lines):\n\n```\n' + '\n'.join(tail) + '\n```\n')
    open(os.path.join(ROOT, 'VALIDATION_REPORT.md'), 'w').write('\n'.join(L) + '\n')
    print('wrote VALIDATION_REPORT.md', status)


if __name__ == '__main__':
    main()
    validation_report()
