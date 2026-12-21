"""Incident dataset (Phase 9).

One row per Vantage decision in the main arm runs that recorded incidents
(seeds 1-3 of every evaluation window and group). PROVENANCE: every row is
SIMULATION-GENERATED, conditioned on historical observations (recorded GOES
protons and SYM-H from NASA OMNI; satellite trajectories from historical
CelesTrak element sets). It is not flight telemetry: no processor named here
flew on the satellite whose orbit is used, and every fault was simulated.

Columns
  historical context : window, kind, utc, satellite norad/name/regime,
                       lat/lon/mlat/sunlit at the decision
  measured (A)       : goes_p10_pfu, goes_p30_pfu, symh_nT at the decision
                       time minus the 5-min data latency (OMNI observations)
  modeled (C)        : flux index (equivalent >30 MeV p/cm2/s) and its
                       components, as the on-board reading Vantage saw
  hardware (B/D)     : profile id
  simulated (E)      : workload, fault kind and ground-truth faults, the
                       detection signal, the options, the selected action,
                       the rejected alternatives with the constraint each
                       violated, predicted outcome (Vantage's look-ahead),
                       actual outcome (measured in the simulation), and the
                       same satellite's results under baselines B and E in
                       the same window, group and seed.
Outputs: INCIDENTS.parquet, INCIDENTS.csv, results/incidents_full.jsonl
"""
import glob
import json
import os

import numpy as np
import pandas as pd

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RES = os.path.join(ROOT, 'results')
P = os.path.join(ROOT, 'data', 'processed', 'replay')
PROV = 'simulation-generated, conditioned on historical observations; not flight telemetry'


def drivers_at(hdr, t):
    d = hdr['drivers']
    k = int(max(0, min(len(d['p10']) - 1, (t - 300) // d['step'])))
    return d['p10'][k], d['p30'][k], d['symh'][k]


def main():
    path = os.path.join(RES, 'runs', 'main.jsonl')
    runs = [json.loads(l) for l in open(path)]
    by_unit = {}
    for r in runs:
        by_unit.setdefault((r['window'], r['group'], r['seed']), {})[r['id'].split('|')[-1]] = r
    hdrs = {}
    rows, full = [], []
    for (wid, g, seed), pol in sorted(by_unit.items()):
        v = pol.get('V')
        if not v or 'incidentRecords' not in v:
            continue
        hdr = hdrs.setdefault(wid, json.load(open(os.path.join(P, wid + '.json'))))
        t0 = pd.Timestamp(hdr['start'])
        for inc in v['incidentRecords']:
            sat = inc['sat']
            ps = v['perSat'][sat]
            meta = next(s for s in hdr['satellites'] if s['norad'] == inc['norad'])
            others = {c: pol[c]['perSat'][sat] for c in ('B', 'E') if c in pol}
            truth = inc.get('truth') or {}
            tf = [f['type'] for f in truth.get('faults', []) if f['type'] not in ('spe', 'ground')]
            for k, d in enumerate(inc['decisions'] or [None]):
                at = d['at'] if d else inc['openedAt']
                p10, p30, symh = drivers_at(hdr, at)
                c = inc.get('conditions') or {}
                fp = c.get('fluxParts') or {}
                sel = (d or {}).get('selected') or {}
                pred = sel.get('pred') or {}
                out = inc.get('outcome') or {}
                rej = (d or {}).get('rejected') or []
                row = {
                    'provenance': PROV, 'window': wid, 'kind_window': hdr['kind'], 'group': g, 'seed': seed, 'hw': v['hw'],
                    'incident_id': inc['id'], 'decision_n': k + 1, 'utc': str(t0 + pd.Timedelta(seconds=at)),
                    'norad': inc['norad'], 'satellite': inc['name'], 'regime': meta['regime'], 'alt_mean_km': meta['alt_mean_km'],
                    'inclination_deg': meta['inc'], 'lat': c.get('lat'), 'lon': c.get('lon'), 'mlat': c.get('mlat'), 'sunlit': c.get('sunlit'),
                    'goes_p10_pfu_measured': p10, 'goes_p30_pfu_measured': p30, 'symh_nT_measured': symh,
                    'flux_index_modeled': c.get('flux'), 'flux_sep_modeled': fp.get('spe'), 'flux_trapped_modeled': fp.get('saa'),
                    'flux_gcr_modeled': fp.get('gcr'), 'radiation_source_modeled': c.get('radiationSource'),
                    'Tj_C': c.get('Tj'), 'soc': c.get('soc'), 'util': c.get('util'),
                    'workloads': ';'.join(f"{w['name']}(crit {w['crit']}, {w['verif']})" for w in c.get('workloads', [])),
                    'incident_kind': inc['kind'], 'fault_truth': ';'.join(tf) or 'none', 'truth_matched': truth.get('matched'),
                    'detection_signal': json.dumps(inc.get('trigger')),
                    'options_available': ';'.join([sel.get('action', '')] + [o['action'] for o in rej]),
                    'selected_action': sel.get('action'), 'selected_utility': sel.get('utility'), 'no_valid_action': (d or {}).get('noValid'),
                    'rejected_alternatives': json.dumps([{'action': o['action'], 'valid': o['valid'], 'violations': o['violations'],
                                                          'utility': o['utility'], 'unavailable': o.get('unavailable')} for o in rej]),
                    'predicted_reliability': pred.get('reliability'), 'predicted_energy_wh': pred.get('energyWh'),
                    'predicted_recovery_s': pred.get('recoverySec'), 'predicted_crit3_lost_frac': pred.get('lost3Frac'),
                    'predicted_undetected_crit3': pred.get('undet3'),
                    'actual_state': inc['state'], 'actual_success': out.get('success'), 'actual_outcome': json.dumps(out),
                    'time_to_decide_s': (inc['decidedAt'] - inc['openedAt']) if inc.get('decidedAt') is not None else None,
                    'time_to_close_s': (inc['closedAt'] - inc['openedAt']) if inc.get('closedAt') is not None else None,
                    'sat_energy_wh_V': ps['totalWh'], 'sat_downtime_h_V': ps['downSec'] / 3600, 'sat_undetected_V': ps['corrupt'],
                    'sat_completion_V': (ps['delivered'] - ps['corrupt']) / ps['arrived'] if ps['arrived'] else None,
                }
                for code, o in others.items():
                    row[f'sat_energy_wh_{code}'] = o['totalWh']
                    row[f'sat_downtime_h_{code}'] = o['downSec'] / 3600
                    row[f'sat_undetected_{code}'] = o['corrupt']
                    row[f'sat_completion_{code}'] = (o['delivered'] - o['corrupt']) / o['arrived'] if o['arrived'] else None
                rows.append(row)
            full.append({'provenance': PROV, 'window': wid, 'group': g, 'seed': seed, **inc})
    df = pd.DataFrame(rows)
    df.to_parquet(os.path.join(ROOT, 'INCIDENTS.parquet'), index=False)
    df.to_csv(os.path.join(ROOT, 'INCIDENTS.csv'), index=False)
    with open(os.path.join(RES, 'incidents_full.jsonl'), 'w') as f:
        for x in full:
            f.write(json.dumps(x) + '\n')
    print(len(df), 'decision rows from', len(full), 'incidents')
    if len(df):
        print(df.groupby(['incident_kind', 'selected_action']).size().to_string())


if __name__ == '__main__':
    main()
