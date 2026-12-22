"""Statistics for the benchmark. Reads results/runs/*.jsonl, writes
RESULTS.csv (one row per run), SUMMARY.json and results/tables/*.csv.

Unit of analysis: one run = one policy on one group of 24 historical
trajectories for one window and one seed. Runs of different policies with
the same (window, group, seed) share trajectories, recorded space weather
and random numbers, so comparisons are PAIRED.

Improvement of Vantage over baseline X for a lower-is-better metric m:
    improvement % = (sum m_X - sum m_V) / sum m_X * 100
over the runs in scope (a ratio of totals, which weights busy runs more
than idle ones). If sum m_X == 0 the improvement is undefined and reported
as null with the raw values. For higher-is-better metrics (availability,
completion, correct per Wh) the sign is flipped so positive always means
Vantage is better.

95% confidence intervals: hierarchical (cluster) bootstrap, 2000
resamples, resampling windows, then groups within each resampled window,
then seeds within each group; the paired structure is kept because a
resampled unit carries every policy's run. Correlated samples (the 24
satellites of a run, the seeds of a group, the groups of a window) are never
treated as independent.
"""
import glob
import json
import os
import sys

import numpy as np
import pandas as pd

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RES = os.path.join(ROOT, 'results')
B = 2000
CODES = ['A', 'B', 'C', 'D', 'E']
NAMES = {'A': 'No intervention', 'B': 'Conventional FDIR', 'C': 'Conservative suspend', 'D': 'Static TMR redundancy',
         'E': 'Tuned autonomous FDIR + scheduler', 'V': 'Vantage'}

# metric: (column, direction) where direction -1 = lower is better
METRICS = {
    'downtime_h': -1, 'availability': +1, 'completion': +1, 'lost_inputs': -1, 'sdc_rate': -1, 'undetected_errors': -1,
    'mttd_s': -1, 'mttr_s': -1, 'thermal_shutdowns': -1, 'energy_wh': -1, 'verif_overhead': -1, 'migration_success': +1,
    'comm_wh': -1, 'false_positive_rate': -1, 'correct_per_wh': +1, 'over_temp_h': -1,
}
# metrics that are ratios: aggregated as ratio of summed numerators/denominators
RATIO = {'availability': ('up_s', 'sat_s'), 'completion': ('correct', 'arrived'), 'sdc_rate': ('undetected_errors', 'delivered'),
         'correct_per_wh': ('correct', 'energy_wh'), 'mttd_s': ('ttd_sum', 'ttd_n'), 'mttr_s': ('ttr_sum', 'ttr_n'),
         'verif_overhead': ('verif_sum', 'n_sat'), 'migration_success': ('tr_done', 'tr_attempts'),
         'false_positive_rate': ('fp', 'inc_total')}


def row(r):
    ps = r['perSat']
    s = lambda k: float(sum(x[k] for x in ps))
    n = len(ps)
    T = r['durationSec']
    ttd = r['ttd']['latchup'] + r['ttd']['weights']
    ttr = r['ttr']['latchup'] + r['ttr']['weights'] + r['tripDown']
    und = r['undetected']['latchup'] + r['undetected']['weights']
    d = {
        'run_id': r['id'], 'arm': r['arm'], 'window': r['window'], 'kind': r['kind'], 'split': r['split'], 'hw': r['hw'],
        'group': r['group'], 'seed': r['seed'], 'code': r['id'].split('|')[-1], 'policy': r['policy'], 'doctrine': r['doctrine'],
        'n_sat': n, 'sat_s': n * T, 'duration_h': T / 3600, 'crosslinks': not r['noLinks'],
        'arrived': s('arrived'), 'delivered': s('delivered'), 'correct': s('delivered') - s('corrupt'),
        'undetected_errors': s('corrupt'), 'caught_errors': s('caught'), 'lost_inputs': s('lost'),
        'downtime_h': s('downSec') / 3600, 'up_s': n * T - s('downSec'), 'sefi': s('sefi'), 'thermal_shutdowns': s('trips'),
        'energy_wh': s('totalWh'), 'proc_wh': s('procWh'), 'comm_wh': s('islWh'), 'over_temp_h': s('overLimitSec') / 3600,
        'throttle_h': s('throttleSec') / 3600, 'verif_sum': s('verifFrac'),
        'rad_latchups': r['radiationFaults']['latchup'], 'rad_weight_faults': r['radiationFaults']['weights'],
        'ttd_sum': float(sum(ttd)), 'ttd_n': len(ttd), 'ttr_sum': float(sum(ttr)), 'ttr_n': len(ttr), 'undetected_faults': und,
        'tr_done': r['transfers']['done'], 'tr_attempts': r['transfers']['done'] + r['transfers']['aborted'], 'transfer_gb': r['transfers']['gb'],
        'inc_total': r['incidents']['total'], 'fp': r['incidents']['falsePositive'], 'decisions': r['incidents']['decisions'],
        'no_valid_action': r['incidents']['noValid'], 'actions_failed': r['incidents']['actionsFailed'],
        'crit3_arrived': s('crit3Arrived'), 'crit3_correct': s('crit3Correct'), 'runtime_ms': r['runtimeMs'],
        # supplementary (not among the 16 headline metrics; reported so no outcome is hidden)
        'undetected_latchups': r['undetected']['latchup'], 'undetected_weight_faults': r['undetected']['weights'],
        'transient_sdc_escaped': s('sdcEscaped'), 'transient_sdc_caught': s('sdcCaught'),
        'health_min': float(min(x['health'] for x in ps)), 'health_mean': float(np.mean([x['health'] for x in ps])),
        'sats_health_below_50pct': int(sum(1 for x in ps if x['health'] < 0.5)),
    }
    for m, (a, b) in RATIO.items():
        d[m] = d[a] / d[b] if d[b] else np.nan
    return d


def load():
    rows = []
    for f in sorted(glob.glob(os.path.join(RES, 'runs', '*.jsonl'))):
        for line in open(f):
            rows.append(row(json.loads(line)))
    return pd.DataFrame(rows)


def agg(df, m):
    """Aggregate a metric over a set of runs (ratio of totals)."""
    if m in RATIO:
        a, b = RATIO[m]
        den = df[b].sum()
        return df[a].sum() / den if den else np.nan
    return df[m].sum()


def improvement(base, van, m):
    if np.isnan(base) or np.isnan(van):
        return np.nan
    if abs(base) <= 1e-9:
        return np.nan
    if abs(van - base) <= 1e-9 * max(abs(base), abs(van)):
        return 0.0
    d = METRICS[m]
    if d < 0:
        return (base - van) / base * 100 if base != 0 else np.nan
    return (van - base) / base * 100 if base != 0 else np.nan


def boot_weights(units, rng, nboot):
    """Hierarchical bootstrap as a (nboot x n_units) matrix of counts:
    resample windows, then groups within each drawn window, then seeds
    within each drawn group."""
    u = units.reset_index(drop=True)
    wins = u.window.unique()
    by_w = {w: {g: u.index[(u.window == w) & (u.group == g)].values for g in u[u.window == w].group.unique()} for w in wins}
    W = np.zeros((nboot, len(u)), dtype=np.float64)
    for b in range(nboot):
        for w in rng.choice(wins, len(wins)):
            gs = list(by_w[w])
            for gi in rng.choice(len(gs), len(gs)):
                ix = by_w[w][gs[gi]]
                np.add.at(W[b], rng.choice(ix, len(ix)), 1)
    return W


def _numden(df, m):
    if m in RATIO:
        a, b = RATIO[m]
        return df[a].values.astype(float), df[b].values.astype(float)
    return df[m].values.astype(float), None


def compare(df, code, metrics, rng, nboot=B):
    """Paired comparison of V vs `code` over df (one arm)."""
    piv = {c: df[df.code == c].set_index(['window', 'group', 'seed']).sort_index() for c in (code, 'V')}
    keys = piv['V'].index.intersection(piv[code].index)
    X, V = piv[code].loc[keys].reset_index(), piv['V'].loc[keys].reset_index()
    units = X[['window', 'group', 'seed']]
    W = boot_weights(units, rng, nboot)
    out = {}
    for m in metrics:
        b, v = agg(X, m), agg(V, m)
        imp = improvement(b, v, m)
        xn, xd = _numden(X, m)
        vn, vd = _numden(V, m)
        with np.errstate(invalid='ignore', divide='ignore'):
            bb = W @ np.nan_to_num(xn) / (W @ xd if xd is not None else 1)
            vv = W @ np.nan_to_num(vn) / (W @ vd if vd is not None else 1)
            d = METRICS[m]
            # floating-point noise (sums that differ only in the last bits) is
            # not a difference; a near-zero baseline makes a percentage undefined
            dd = (bb - vv) if d < 0 else (vv - bb)
            dd = np.where(np.abs(dd) <= 1e-9 * np.maximum(np.abs(bb), np.abs(vv)), 0.0, dd)
            bs_imp = np.where(np.abs(bb) > 1e-9, dd / np.where(bb == 0, 1, bb) * 100, np.nan)
        bs_diff = np.where(np.abs(vv - bb) <= 1e-9 * np.maximum(np.abs(bb), np.abs(vv)), 0.0, vv - bb)
        ok = bs_imp[np.isfinite(bs_imp)]
        fin = bs_diff[np.isfinite(bs_diff)]
        out[m] = {
            'baseline': None if np.isnan(b) else float(b), 'vantage': None if np.isnan(v) else float(v),
            'diff': None if np.isnan(v - b) else (0.0 if abs(v - b) <= 1e-9 * max(abs(b), abs(v)) else float(v - b)),
            'diff_ci95': [float(np.percentile(fin, 2.5)), float(np.percentile(fin, 97.5))] if len(fin) > 0.9 * nboot else None,
            'improvement_pct': None if not np.isfinite(imp) else float(imp),
            'improvement_ci95': [float(np.percentile(ok, 2.5)), float(np.percentile(ok, 97.5))] if len(ok) > 0.9 * nboot else None,
            'note': ('baseline total is zero: improvement undefined' if (abs(b) <= 1e-9) else None),
        }
    out['_units'] = int(len(units))
    return out


def per_run_improvements(df, code, m):
    """Improvement per (window, group, seed) unit, for medians and worst cases."""
    X = df[df.code == code].set_index(['window', 'group', 'seed'])
    V = df[df.code == 'V'].set_index(['window', 'group', 'seed'])
    keys = V.index.intersection(X.index)
    vals = []
    for k in keys:
        vals.append(improvement(agg(X.loc[[k]], m), agg(V.loc[[k]], m), m))
    return np.array(vals, float)


def main():
    rng = np.random.default_rng(20261221)
    df = load()
    df.drop(columns=[]).to_csv(os.path.join(ROOT, 'RESULTS.csv'), index=False)
    os.makedirs(os.path.join(RES, 'tables'), exist_ok=True)
    summary = {'generated_from': sorted(os.path.basename(f) for f in glob.glob(os.path.join(RES, 'runs', '*.jsonl'))),
               'method': __doc__, 'counts': {}, 'arms': {}}
    ev = df[df.split == 'evaluation']
    for arm, d in df.groupby('arm'):
        if arm == 'tuning':
            continue
        A = {'runs': int(len(d)), 'windows': sorted(d.window.unique().tolist()),
             'satellite_hours_per_policy': float(d[d.code == 'V'].sat_s.sum() / 3600),
             'vs': {}, 'by_kind': {}, 'by_window': {}, 'per_unit': {}}
        for code in CODES:
            if code not in set(d.code):
                continue
            A['vs'][code] = compare(d, code, list(METRICS), rng, nboot=B if arm == 'main' else 1000)
            for kind, dk in d.groupby('kind'):
                A['by_kind'].setdefault(kind, {})[code] = compare(dk, code, ['downtime_h', 'completion', 'undetected_errors', 'energy_wh', 'lost_inputs', 'availability'], rng, nboot=500)
            for w, dw in d.groupby('window'):
                A['by_window'].setdefault(w, {})[code] = compare(dw, code, ['downtime_h', 'completion', 'undetected_errors', 'energy_wh'], rng, nboot=200)
            pu = {}
            for m in ['downtime_h', 'completion', 'undetected_errors', 'energy_wh']:
                v = per_run_improvements(d, code, m)
                f = v[np.isfinite(v)]
                pu[m] = {'n_units': int(len(v)), 'n_defined': int(len(f)), 'median_pct': float(np.median(f)) if len(f) else None,
                         'worst_pct': float(np.min(f)) if len(f) else None, 'best_pct': float(np.max(f)) if len(f) else None,
                         'share_vantage_worse': float(np.mean(f < 0)) if len(f) else None}
            A['per_unit'][code] = pu
        # raw per-policy totals for the arm
        A['raw'] = {c: {m: (None if np.isnan(agg(g, m)) else float(agg(g, m))) for m in METRICS} for c, g in d.groupby('code')}
        A['supplementary'] = {c: {
            'radiation_latchups': int(g.rad_latchups.sum()), 'undetected_latchups': int(g.undetected_latchups.sum()),
            'radiation_weight_faults': int(g.rad_weight_faults.sum()), 'undetected_weight_faults': int(g.undetected_weight_faults.sum()),
            'transient_sdc_escaped': float(g.transient_sdc_escaped.sum()), 'transient_sdc_caught': float(g.transient_sdc_caught.sum()),
            'satellite_runs': int(g.n_sat.sum()), 'satellite_runs_health_below_50pct': int(g.sats_health_below_50pct.sum()),
            'runs_with_latchup': int((g.rad_latchups > 0).sum()),
            'mean_min_health_in_runs_with_latchup': (float(g[g.rad_latchups > 0].health_min.mean()) if (g.rad_latchups > 0).any() else None),
            'mean_health': float((g.health_mean * g.n_sat).sum() / g.n_sat.sum()),
        } for c, g in d.groupby('code')}
        summary['arms'][arm] = A
        print(arm, len(d), 'runs', flush=True)
    m = df[df.arm == 'main']
    summary['counts'] = {
        'runs_total': int(len(df[df.arm != 'tuning'])), 'runs_tuning': int((df.arm == 'tuning').sum()),
        'evaluation_windows': sorted(ev.window.unique().tolist()),
        'storms_main': sorted(m[m.kind == 'storm'].window.unique().tolist()), 'quiet_main': sorted(m[m.kind == 'quiet'].window.unique().tolist()),
        'seeds_main': int(m.seed.nunique() // max(1, m.groupby(['window', 'group']).ngroups) if False else m.groupby(['window', 'group']).seed.nunique().min()) if len(m) else 0,
        'satellite_hours_main_per_policy': float(m[m.code == 'V'].sat_s.sum() / 3600) if len(m) else 0,
        'satellite_hours_all_runs': float(df[df.arm != 'tuning'].sat_s.sum() / 3600),
        'radiation_faults_main': int(m[m.code == 'V'][['rad_latchups', 'rad_weight_faults']].sum().sum()) if len(m) else 0,
        'sefi_main_all_policies': int(m.sefi.sum()) if len(m) else 0,
        'vantage_decisions_main': int(m[m.code == 'V'].decisions.sum()) if len(m) else 0,
        'vantage_no_valid_action_main': int(m[m.code == 'V'].no_valid_action.sum()) if len(m) else 0,
        'vantage_actions_failed_main': int(m[m.code == 'V'].actions_failed.sum()) if len(m) else 0,
    }
    json.dump(summary, open(os.path.join(ROOT, 'SUMMARY.json'), 'w'), indent=1, default=float)
    print(json.dumps(summary['counts'], indent=1))


if __name__ == '__main__':
    sys.exit(main())
