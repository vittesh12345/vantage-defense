"""Figures for the report and pitch (static PNG, light surface).

Colour follows the policy, never its rank, in the validated categorical
order: V blue, B orange, E aqua, C yellow, D magenta, A green.
Every figure says SIMULATED where it shows simulated outcomes.
"""
import json
import os

import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt  # noqa: E402
import numpy as np  # noqa: E402
import pandas as pd  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, 'reports', 'figures')
ORDER = ['V', 'B', 'E', 'C', 'D', 'A']
COL = {'V': '#257de0', 'B': '#f47230', 'E': '#00b894', 'C': '#f2a600', 'D': '#ee7fac', 'A': '#008a17'}
NAME = {'V': 'Vantage', 'B': 'Conventional FDIR', 'E': 'Tuned autonomous FDIR', 'C': 'Conservative suspend',
        'D': 'Static TMR', 'A': 'No intervention'}
TXT, TXT2, GRID = '#191919', '#666666', '#e6e6e6'
plt.rcParams.update({'font.size': 10, 'axes.edgecolor': GRID, 'axes.labelcolor': TXT2, 'xtick.color': TXT2,
                     'ytick.color': TXT2, 'axes.spines.top': False, 'axes.spines.right': False, 'font.family': 'DejaVu Sans'})


def stamp(fig, text='SIMULATED outcomes, conditioned on historical observations. Not flight data.'):
    fig.text(0.01, 0.005, text, fontsize=8, color=TXT2)


def fig_drivers(wid='S20031027'):
    hdr = json.load(open(os.path.join(ROOT, 'data', 'processed', 'replay', wid + '.json')))
    d = hdr['drivers']
    t = pd.Timestamp(hdr['start']) + pd.to_timedelta(np.arange(len(d['p10'])) * d['step'], unit='s')
    fig, ax = plt.subplots(2, 1, figsize=(9, 4.6), sharex=True)
    ax[0].semilogy(t, d['p10'], color=COL['V'], lw=2, label='>10 MeV')
    ax[0].semilogy(t, d['p30'], color=COL['B'], lw=2, label='>30 MeV')
    ax[0].semilogy(t, d['p60'], color=COL['E'], lw=2, label='>60 MeV')
    ax[0].axhline(10, color=TXT2, lw=1, ls=':')
    ax[0].text(t[3], 13, 'NOAA S1 threshold (10 pfu)', fontsize=8, color=TXT2)
    ax[0].set_ylabel('GOES integral protons\n(pfu)')
    ax[0].legend(frameon=False, fontsize=8, loc='upper right')
    ax[0].grid(axis='y', color=GRID, lw=0.6)
    ax[1].plot(t, d['symh'], color=COL['V'], lw=2)
    ax[1].set_ylabel('SYM-H (nT)')
    ax[1].grid(axis='y', color=GRID, lw=0.6)
    for e in hdr['spe_episodes']:
        if e['end'] > e['start']:
            ax[0].axvspan(pd.Timestamp(hdr['start']) + pd.Timedelta(seconds=e['start']),
                          min(t[-1], pd.Timestamp(hdr['start']) + pd.Timedelta(seconds=e['end'])), color='#cce3fd', alpha=0.4, lw=0)
    fig.suptitle(f'Recorded space weather, window {wid} (Halloween 2003). HISTORICAL OBSERVATION (NASA OMNI / NOAA GOES)', fontsize=10, color=TXT, x=0.01, ha='left')
    fig.tight_layout(rect=(0, 0.03, 1, 0.95))
    stamp(fig, 'Source: OMNI_HRO_5MIN via NASA SPDF. Shaded: observed S1 proton episode as defined by the benchmark.')
    fig.savefig(os.path.join(OUT, 'drivers_halloween2003.png'), dpi=160)
    plt.close(fig)


def fig_raw(summary, arm='main'):
    raw = summary['arms'][arm]['raw']
    mets = [('downtime_h', 'Downtime (satellite-hours)'), ('completion', 'Completion rate'),
            ('undetected_errors', 'Undetected corrupted results'), ('energy_wh', 'Energy (kWh)')]
    fig, axs = plt.subplots(1, 4, figsize=(12, 3.6))
    codes = [c for c in ORDER if c in raw]
    for ax, (m, lab) in zip(axs, mets):
        vals = [raw[c][m] for c in codes]
        if m == 'energy_wh':
            vals = [v / 1000 for v in vals]
        ax.barh(range(len(codes)), vals, color=[COL[c] for c in codes], height=0.62)
        ax.set_yticks(range(len(codes)))
        ax.set_yticklabels([NAME[c] for c in codes] if ax is axs[0] else [''] * len(codes), fontsize=8)
        ax.invert_yaxis()
        ax.set_title(lab, fontsize=9, color=TXT, loc='left')
        ax.grid(axis='x', color=GRID, lw=0.6)
        for i, v in enumerate(vals):
            ax.text(v, i, f' {v:.3g}' if m != 'completion' else f' {v:.4f}', va='center', fontsize=7.5, color=TXT)
        if m == 'completion':
            lo = min(vals)
            ax.set_xlim(max(0, lo - (1 - lo) * 0.6), 1.0)
    fig.suptitle(f'Totals over all {arm} runs per policy (Orin NX class, no crosslinks, evaluation windows)', fontsize=10, color=TXT, x=0.01, ha='left')
    fig.tight_layout(rect=(0, 0.04, 1, 0.93))
    stamp(fig)
    fig.savefig(os.path.join(OUT, f'raw_{arm}.png'), dpi=160)
    plt.close(fig)


def fig_forest(summary, arm='main'):
    vs = summary['arms'][arm]['vs']
    mets = [('downtime_h', 'Downtime'), ('completion', 'Completion rate'), ('undetected_errors', 'Undetected errors'), ('energy_wh', 'Energy'),
            ('lost_inputs', 'Lost inputs'), ('correct_per_wh', 'Correct results per Wh')]
    fig, axs = plt.subplots(1, len(mets), figsize=(14, 3.4), sharey=True)
    codes = [c for c in ['B', 'E', 'C', 'D', 'A'] if c in vs]
    for ax, (m, lab) in zip(axs, mets):
        for i, c in enumerate(codes):
            r = vs[c][m]
            if r['improvement_pct'] is None:
                ax.text(0, i, 'undefined\n(baseline 0)', fontsize=7, ha='center', va='center', color=TXT2)
                continue
            p = r['improvement_pct']
            ci = r['improvement_ci95'] or [p, p]
            p_c, lo, hi = [float(np.clip(x, -200, 100)) for x in (p, ci[0], ci[1])]
            ax.plot([lo, hi], [i, i], color=COL[c], lw=2)
            ax.plot(p_c, i, 'o', ms=8, color=COL[c], mec='white', mew=2)
            ax.text(p_c, i - 0.32, f'{p:+.1f}%', ha='center', fontsize=7.5, color=TXT)
        ax.axvline(0, color=TXT2, lw=1)
        ax.set_title(lab, fontsize=9, color=TXT, loc='left')
        ax.set_yticks(range(len(codes)))
        ax.set_yticklabels(['vs ' + NAME[c] for c in codes], fontsize=8)
        ax.invert_yaxis()
        ax.grid(axis='x', color=GRID, lw=0.6)
    fig.suptitle('Vantage improvement over each baseline, % (positive = Vantage better), 95% hierarchical bootstrap CI; axis clipped at -200%',
                 fontsize=10, color=TXT, x=0.01, ha='left')
    fig.tight_layout(rect=(0, 0.04, 1, 0.92))
    stamp(fig)
    fig.savefig(os.path.join(OUT, f'forest_{arm}.png'), dpi=160)
    plt.close(fig)


def fig_by_window(summary, metric='completion', label='Completion rate improvement'):
    bw = summary['arms']['main']['by_window']
    wins = sorted(bw)
    fig, ax = plt.subplots(figsize=(10, 3.8))
    codes = ['B', 'E']
    w = 0.38
    for k, c in enumerate(codes):
        ys, lo, hi = [], [], []
        for wid in wins:
            r = bw[wid].get(c, {}).get(metric, {})
            p = r.get('improvement_pct')
            ys.append(np.nan if p is None else p)
            ci = r.get('improvement_ci95') or [np.nan, np.nan]
            lo.append(ci[0]); hi.append(ci[1])
        x = np.arange(len(wins)) + (k - 0.5) * w
        ys = np.array(ys, float)
        ax.bar(x, np.nan_to_num(ys), width=w - 0.04, color=COL[c], label='vs ' + NAME[c])
        err = np.array([np.nan_to_num(ys) - np.nan_to_num(lo, nan=0), np.nan_to_num(hi, nan=0) - np.nan_to_num(ys)])
        ax.errorbar(x, np.nan_to_num(ys), yerr=np.clip(err, 0, None), fmt='none', ecolor=TXT2, lw=1, capsize=2)
        for xi, y in zip(x, ys):
            if np.isnan(y):
                ax.text(xi, 0, 'n/a', ha='center', va='bottom', fontsize=7, color=TXT2)
    ax.axhline(0, color=TXT2, lw=1)
    ax.set_xticks(range(len(wins)))
    ax.set_xticklabels(wins, rotation=35, ha='right', fontsize=8)
    ax.set_ylabel('%  (positive = Vantage better)')
    ax.grid(axis='y', color=GRID, lw=0.6)
    ax.legend(frameon=False, fontsize=8)
    ax.set_title(f'{label} by window (S = storm, Q = quiet), 95% CI', fontsize=10, color=TXT, loc='left')
    fig.tight_layout(rect=(0, 0.04, 1, 1))
    stamp(fig)
    fig.savefig(os.path.join(OUT, f'by_window_{metric}.png'), dpi=160)
    plt.close(fig)


def fig_sensitivity(summary, code='E', metric='completion'):
    arms = sorted(a for a in summary['arms'] if a.startswith('sens-') or a == 'xlink')
    rows = []
    for a in arms:
        r = summary['arms'][a]['vs'].get(code, {}).get(metric)
        if r:
            rows.append((a, r['improvement_pct'], r['improvement_ci95']))
    if not rows:
        return
    fig, ax = plt.subplots(figsize=(8, 0.34 * len(rows) + 1.2))
    for i, (a, p, ci) in enumerate(rows):
        if p is None:
            ax.text(0, i, 'undefined', fontsize=7, va='center', color=TXT2)
            continue
        ci = ci or [p, p]
        ax.plot(ci, [i, i], color=COL['V'], lw=2)
        ax.plot(p, i, 'o', ms=7, color=COL['V'], mec='white', mew=2)
        ax.text(max(ci[1], p), i, f'  {p:+.2f}%', va='center', fontsize=7.5, color=TXT)
    ax.set_yticks(range(len(rows)))
    ax.set_yticklabels([r[0] for r in rows], fontsize=8)
    ax.invert_yaxis()
    ax.axvline(0, color=TXT2, lw=1)
    ax.grid(axis='x', color=GRID, lw=0.6)
    ax.set_title(f'Sensitivity: Vantage vs {NAME[code]}, {metric} improvement %', fontsize=10, color=TXT, loc='left')
    fig.tight_layout(rect=(0, 0.05, 1, 1))
    stamp(fig)
    fig.savefig(os.path.join(OUT, f'sensitivity_{code}_{metric}.png'), dpi=160)
    plt.close(fig)


def fig_pitch(summary):
    """Pitch charts (16:9). One panel per baseline that matters: B, the
    conventional practice, and E, the strongest baseline. Every metric is
    shown whatever its sign; red where Vantage is worse."""
    A = summary['arms']['main']
    mets = [('undetected_errors', 'Fewer undetected\nwrong outputs'), ('completion', 'More correct\noutputs delivered'),
            ('energy_wh', 'Less energy used'), ('correct_per_wh', 'More correct\noutputs per Wh'), ('downtime_h', 'Less payload\ndowntime')]
    for code in ('B', 'E'):
        fig, ax = plt.subplots(figsize=(12.8, 7.2))
        ys = np.arange(len(mets))[::-1]
        for y, (m, lab) in zip(ys, mets):
            c = A['vs'][code][m]
            v, ci = c['improvement_pct'], c['improvement_ci95']
            if v is None:
                ax.text(0, y, f'{lab}: undefined (baseline total zero)', va='center', fontsize=12, color=TXT2)
                continue
            worse = ci is not None and ci[1] < 0
            col = '#dc3c3d' if worse else COL['V']
            ax.barh(y, v, height=0.5, color=col)
            if ci:
                ax.plot(ci, [y, y], color=TXT, lw=1.5)
                ax.plot([ci[0]] * 2, [y - 0.12, y + 0.12], color=TXT, lw=1.5)
                ax.plot([ci[1]] * 2, [y - 0.12, y + 0.12], color=TXT, lw=1.5)
            txt = f'{v:+.1f}%' if abs(v) >= 0.1 or v == 0 else f'{v:+.2g}%'
            edge = max(v, ci[1] if ci else v) if v >= 0 else min(v, ci[0] if ci else v)
            note = ('  (Vantage worse' + (', under 0.1%)' if abs(v) < 0.1 else ')')) if worse else ''
            ax.text(edge + (2 if v >= 0 else -2), y, txt + note, va='center',
                    ha='left' if v >= 0 else 'right', fontsize=13, color=TXT, fontweight='bold')
        ax.axvline(0, color=TXT2, lw=1)
        ax.set_yticks(ys, [l for _, l in mets], fontsize=13)
        lo = min(-10, min((A['vs'][code][m]['improvement_ci95'] or [0, 0])[0] for m, _ in mets) - 70)
        ax.set_xlim(max(lo, -220), 135)
        ax.set_xlabel('Improvement over baseline, % (bar) with 95% confidence interval (line). Positive = Vantage better.', fontsize=11)
        ax.grid(axis='x', color=GRID, lw=0.6)
        C = summary['counts']
        fig.suptitle(f'Vantage vs {NAME[code]} on recorded storms and quiet periods, 2001 to 2004', fontsize=17, color=TXT, x=0.01, ha='left', y=0.97)
        fig.text(0.01, 0.905, f"{len(C['storms_main'])} storms, {len(C['quiet_main'])} quiet periods, historical orbits, "
                 f"{C['satellite_hours_main_per_policy']:,.0f} simulated satellite-hours per policy, Orin NX class payload.", fontsize=11, color=TXT2)
        fig.tight_layout(rect=(0, 0.04, 1, 0.89))
        stamp(fig)
        fig.savefig(os.path.join(OUT, f'pitch_vs_{code}.png'), dpi=150)
        plt.close(fig)


def main():
    os.makedirs(OUT, exist_ok=True)
    s = json.load(open(os.path.join(ROOT, 'SUMMARY.json')))
    fig_drivers()
    for arm in ['main', 'hw-agx', 'hw-fpga']:
        if arm in s['arms']:
            fig_raw(s, arm)
            fig_forest(s, arm)
    fig_by_window(s, 'completion', 'Completion rate improvement')
    fig_by_window(s, 'undetected_errors', 'Undetected-error reduction')
    fig_by_window(s, 'energy_wh', 'Energy saving')
    for code in ['B', 'E']:
        for m in ['completion', 'undetected_errors', 'energy_wh', 'downtime_h']:
            fig_sensitivity(s, code, m)
    fig_pitch(s)
    print('figures in', OUT)


if __name__ == '__main__':
    main()
