"""Pipeline tests: ingestion, timestamp alignment, propagation, element age,
event rules, statistics. Run:
    benchmark/.venv/bin/python -I -m unittest discover -s benchmark/tests -p 'test_*.py'
"""
import json
import os
import sys
import unittest

import numpy as np
import pandas as pd

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
P = os.path.join(ROOT, 'data', 'processed')
sys.path.insert(0, os.path.join(ROOT, 'experiments'))
sys.path.insert(0, os.path.join(ROOT, 'datasets'))
sys.path.insert(0, os.path.join(ROOT, 'orbital'))
HAVE = os.path.exists(os.path.join(P, 'sw_5min.parquet'))


@unittest.skipUnless(HAVE, 'processed data not built')
class Ingestion(unittest.TestCase):
    def test_fill_values_are_missing_not_numbers(self):
        f = pd.read_parquet(os.path.join(P, 'sw_5min.parquet'))
        for c in ['p10_pfu', 'p30_pfu', 'p60_pfu']:
            self.assertLess(f[c].max(), 90000)
            self.assertGreaterEqual(f[c].min(), 0)
        self.assertGreater(f.symh_nT.min(), -1000)
        h = pd.read_parquet(os.path.join(P, 'sw_hourly.parquet'))
        self.assertLessEqual(h.kp.max(), 9.0)

    def test_known_values_halloween_2003(self):
        # OMNI hourly Dst minimum of the Halloween storms (-383 nT, 2003-10-30 22 UT)
        h = pd.read_parquet(os.path.join(P, 'sw_hourly.parquet'))
        seg = h[(h.time >= '2003-10-29') & (h.time < '2003-11-01')]
        self.assertEqual(seg.dst_nT.min(), -383)
        self.assertEqual(seg.loc[seg.dst_nT.idxmin(), 'time'], pd.Timestamp('2003-10-30 22:00', tz='UTC'))

    def test_manifest_records_every_file(self):
        man = json.load(open(os.path.join(ROOT, 'data', 'raw', 'MANIFEST.json')))
        self.assertEqual(man['missing'], [])
        for f in man['files']:
            self.assertEqual(len(f['sha256']), 64)
            self.assertTrue(f['url'].startswith('https://'))

    def test_tle_checksums(self):
        from build_tles import checksum_ok
        self.assertTrue(checksum_ok('1 25544U 98067A   08264.51782528 -.00002182  00000-0 -11606-4 0  2927'))
        self.assertFalse(checksum_ok('1 25544U 98067A   08264.51782528 -.00002182  00000-0 -11606-4 0  2928'))


@unittest.skipUnless(HAVE, 'processed data not built')
class Alignment(unittest.TestCase):
    def test_drivers_on_window_grid_and_equal_to_observations(self):
        hdr = json.load(open(os.path.join(P, 'replay', 'S20031027.json')))
        f = pd.read_parquet(os.path.join(P, 'sw_5min.parquet')).set_index('time')
        t0 = pd.Timestamp(hdr['start'])
        self.assertEqual(hdr['drivers']['step'], 300)
        for k in [0, 100, 500, 1000]:
            t = t0 + pd.Timedelta(seconds=300 * k)
            obs = f.loc[t, 'symh_nT']
            if np.isfinite(obs):
                self.assertAlmostEqual(hdr['drivers']['symh'][k], obs, places=3)
            o10 = f.loc[t, 'p10_pfu']
            if np.isfinite(o10):
                self.assertAlmostEqual(hdr['drivers']['p10'][k], o10, delta=1e-3 * max(1, o10))

    def test_trajectory_time_base(self):
        z = np.load(os.path.join(P, 'traj', 'S20031027.npz'))
        hdr = json.load(open(os.path.join(P, 'replay', 'S20031027.json')))
        self.assertEqual(str(z['t0']), str(pd.Timestamp(hdr['start'])))
        self.assertEqual(int(z['step']), 60)
        jd = z['times_jd']
        self.assertTrue(np.allclose(np.diff(jd) * 86400, 60, atol=1e-3))


@unittest.skipUnless(HAVE, 'processed data not built')
class Orbits(unittest.TestCase):
    def test_validation_thresholds(self):
        v = json.load(open(os.path.join(ROOT, 'results', 'validation_orbits.json')))
        self.assertLess(v['vallado_reference']['max_err_km'], 1e-5)
        self.assertLess(v['python_vs_satellitejs']['max_diff_km'], 1e-3)

    def test_element_age_and_no_future_elements(self):
        cat = json.load(open(os.path.join(P, 'trajectories.json')))
        for w in cat:
            for s in w['satellites']:
                self.assertLessEqual(s['age_max_days'], 5.0)
                self.assertGreaterEqual(s['age_mean_days'], 0.0)  # negative age would mean a future element set
        z = np.load(os.path.join(P, 'traj', 'Q20031010.npz'))
        self.assertGreaterEqual(float(z['age'].min()), 0.0)

    def test_regimes_and_counts(self):
        cat = json.load(open(os.path.join(P, 'trajectories.json')))
        for w in cat:
            self.assertGreaterEqual(len(w['satellites']), 100)
        regs = {s['regime'] for w in cat for s in w['satellites']}
        self.assertTrue({'LEO', 'MEO', 'GEO'} <= regs)

    def test_launch_and_decay_respected(self):
        tl = pd.read_parquet(os.path.join(P, 'tles.parquet'), columns=['norad', 'launch_date', 'decay_date'])
        meta = tl.drop_duplicates('norad').set_index('norad')
        for w in json.load(open(os.path.join(P, 'trajectories.json'))):
            s, e = pd.Timestamp(w['start']), pd.Timestamp(w['end'])
            for sat in w['satellites']:
                m = meta.loc[sat['norad']]
                self.assertLess(m.launch_date, s)
                self.assertTrue(pd.isna(m.decay_date) or m.decay_date > e)


@unittest.skipUnless(HAVE, 'processed data not built')
class Events(unittest.TestCase):
    def test_rules_and_split(self):
        ev = json.load(open(os.path.join(P, 'events.json')))
        ws = ev['windows']
        storms = [w for w in ws if w['kind'] == 'storm']
        quiet = [w for w in ws if w['kind'] == 'quiet']
        self.assertGreaterEqual(len(storms), 3)
        self.assertGreaterEqual(len(quiet), 5)
        for w in storms:
            self.assertTrue(w['p10_max_pfu'] >= 1000 or w['symh_min_nT'] <= -250)
        for w in quiet:
            self.assertLessEqual(w['kp_max'], 2.0)
            self.assertLess(w['p10_max_pfu'], 1.0)
        for w in ws:
            self.assertEqual(w['split'], 'calibration' if w['start'][:4] == '2000' else 'evaluation')
        self.assertIn('S20031027', [w['id'] for w in storms])


class Statistics(unittest.TestCase):
    def test_improvement_zero_denominator(self):
        from analyze import improvement
        self.assertTrue(np.isnan(improvement(0.0, 0.0, 'downtime_h')))
        self.assertAlmostEqual(improvement(10.0, 7.0, 'downtime_h'), 30.0)
        self.assertAlmostEqual(improvement(0.9, 0.99, 'completion'), 10.0)

    def test_bootstrap_paired_and_clustered(self):
        from analyze import compare
        rng = np.random.default_rng(1)
        rows = []
        for w in range(4):
            for g in range(2):
                for s in range(10):
                    base = 10 + w
                    for code, val in (('B', base), ('V', base * 0.5)):
                        rows.append({'window': f'W{w}', 'group': g, 'seed': s, 'code': code, 'downtime_h': val + rng.normal(0, 0.1)})
        df = pd.DataFrame(rows)
        r = compare(df, 'B', ['downtime_h'], np.random.default_rng(2), nboot=300)
        self.assertAlmostEqual(r['downtime_h']['improvement_pct'], 50, delta=1)
        lo, hi = r['downtime_h']['improvement_ci95']
        self.assertLessEqual(lo, r['downtime_h']['improvement_pct'])
        self.assertGreaterEqual(hi, r['downtime_h']['improvement_pct'])
        self.assertEqual(r['_units'], 80)


if __name__ == '__main__':
    unittest.main()
