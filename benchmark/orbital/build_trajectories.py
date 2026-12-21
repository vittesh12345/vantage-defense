"""Historical trajectories for every benchmark window, from time-matched TLEs.

For each window in data/processed/events.json:
  - candidate satellites: payloads in the CelesTrak archive that had launched
    before the window start and had not decayed before its end (SATCAT);
  - element sets: at each instant the most recent element set whose epoch is
    at or before that instant is used (never a later one), so a trajectory
    uses only elements that existed at the time;
  - a satellite is kept only if an element set exists in the 3 days before
    the window start and the element age never exceeds MAX_AGE_DAYS inside
    the window;
  - positions are propagated with SGP4 (python-sgp4, Vallado's C++ port, WGS72
    as the TLE theory requires) every 60 s.
Derived per sample: TEME position/velocity, geodetic lat/lon/alt (WGS84,
GMST rotation, polar motion ignored), sunlit flag (conical umbra+penumbra
test, penumbra counted as sunlit), eccentric-dipole-free centred-dipole
geomagnetic latitude with the IGRF-13 dipole of the epoch, dipole L-shell,
and element age. Output: data/processed/traj/<window>.npz and a catalogue
data/processed/trajectories.json.
"""
import json
import math
import os
import sys

import numpy as np
import pandas as pd
from sgp4.api import Satrec, SatrecArray, WGS72, jday

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
P = os.path.join(ROOT, 'data', 'processed')
STEP = 60
MAX_AGE_DAYS = 5.0
RE = 6378.137
F = 1 / 298.257223563

# IGRF-13 dipole coefficients (nT) at 2000.0 and 2005.0 (Alken et al. 2021)
IGRF = {2000.0: (-29619.4, -1728.2, 5186.1), 2005.0: (-29554.63, -1669.05, 5077.99)}


def dipole_pole(year):
    a, b = 2000.0, 2005.0
    w = min(max((year - a) / (b - a), 0), 1)
    g10, g11, h11 = [IGRF[a][i] * (1 - w) + IGRF[b][i] * w for i in range(3)]
    b0 = math.sqrt(g10 ** 2 + g11 ** 2 + h11 ** 2)
    # north geomagnetic pole (where the dipole axis pierces the northern hemisphere)
    theta = math.acos(-g10 / b0)
    phi = math.atan2(-h11, -g11)
    return 90 - math.degrees(theta), math.degrees(phi)


def gmst(jd_ut1):
    t = (jd_ut1 - 2451545.0) / 36525.0
    g = 67310.54841 + (876600 * 3600 + 8640184.812866) * t + 0.093104 * t * t - 6.2e-6 * t ** 3
    return math.radians((g % 86400) / 240.0)


def sun_eci(jd):
    n = jd - 2451545.0
    L = math.radians((280.460 + 0.9856474 * n) % 360)
    g = math.radians((357.528 + 0.9856003 * n) % 360)
    lam = L + math.radians(1.915) * math.sin(g) + math.radians(0.020) * math.sin(2 * g)
    eps = math.radians(23.439 - 4e-7 * n)
    R = (1.00014 - 0.01671 * math.cos(g) - 0.00014 * math.cos(2 * g)) * 149597870.7
    return np.array([R * math.cos(lam), R * math.cos(eps) * math.sin(lam), R * math.sin(eps) * math.sin(lam)])


def geodetic(x, y, z):
    lon = np.arctan2(y, x)
    p = np.hypot(x, y)
    e2 = F * (2 - F)
    lat = np.arctan2(z, p * (1 - e2))
    for _ in range(5):
        N = RE / np.sqrt(1 - e2 * np.sin(lat) ** 2)
        h = p / np.cos(lat) - N
        lat = np.arctan2(z, p * (1 - e2 * N / (N + h)))
    N = RE / np.sqrt(1 - e2 * np.sin(lat) ** 2)
    h = p / np.cos(lat) - N
    return np.degrees(lat), np.degrees(lon), h


def sunlit(r, s):
    """Conical shadow: True unless inside the umbra."""
    Rs, Re_ = 696000.0, 6371.0
    out = np.ones(len(r), bool)
    for i in range(len(r)):
        sv = s[i]
        d = np.linalg.norm(sv)
        u = sv / d
        proj = r[i] @ u
        if proj > 0:
            continue
        perp = np.linalg.norm(r[i] - proj * u)
        # umbra cone half-angle
        a = math.asin((Rs - Re_) / d)
        x_um = Re_ / math.sin(a)
        rad = (x_um + proj) * math.tan(a)  # proj is negative behind Earth
        if perp < rad:
            out[i] = False
    return out


def regime(alt_mean, ecc):
    if ecc > 0.25:
        return 'HEO'
    if alt_mean < 2000:
        return 'LEO'
    if abs(alt_mean - 35786) < 1500:
        return 'GEO'
    return 'MEO'


def main():
    ev = json.load(open(os.path.join(P, 'events.json')))['windows']
    tl = pd.read_parquet(os.path.join(P, 'tles.parquet'))
    tl = tl[tl.checksum_ok]
    os.makedirs(os.path.join(P, 'traj'), exist_ok=True)
    catalog = []
    for w in ev:
        t0, t1 = pd.Timestamp(w['start']), pd.Timestamp(w['end'])
        n = int((t1 - t0).total_seconds() // STEP) + 1
        times = t0 + pd.to_timedelta(np.arange(n) * STEP, unit='s')
        jd = np.array([sum(jday(t.year, t.month, t.day, t.hour, t.minute, t.second + t.microsecond / 1e6)) for t in times])
        th = np.array([gmst(j) for j in jd])
        sun = np.array([sun_eci(j) for j in jd])
        mlat_pole = dipole_pole(t0.year + t0.dayofyear / 365.25)
        plat, plon = map(math.radians, mlat_pole)
        pole = np.array([math.cos(plat) * math.cos(plon), math.cos(plat) * math.sin(plon), math.sin(plat)])
        cand = tl[(tl.launch_date < t0) & ((tl.decay_date.isna()) | (tl.decay_date > t1))]
        sats = []
        for norad, g in cand.groupby('norad'):
            g = g[(g.epoch <= t1)].sort_values('epoch')
            prior = g[g.epoch <= t0]
            if prior.empty or (t0 - prior.epoch.iloc[-1]).total_seconds() > 3 * 86400:
                continue
            use = pd.concat([prior.iloc[-1:], g[g.epoch > t0]])
            ep = use.epoch.values
            # index of the element set in force at each sample (latest epoch <= t)
            k = np.searchsorted(ep, times.values, side='right') - 1
            age = (times.values - ep[k]) / np.timedelta64(1, 'D')
            if age.max() > MAX_AGE_DAYS:
                continue
            r = np.zeros((n, 3))
            v = np.zeros((n, 3))
            errs = 0
            for j in np.unique(k):
                row = use.iloc[j]
                s = Satrec.twoline2rv(row.line1, row.line2, WGS72)
                m = k == j
                e, rr, vv = s.sgp4_array(np.floor(jd[m]), jd[m] - np.floor(jd[m]))
                errs += int((e != 0).sum())
                r[m], v[m] = rr, vv
            if errs:
                continue  # SGP4 error codes (decayed / invalid): drop, never patch
            c, s_ = np.cos(th), np.sin(th)
            x = c * r[:, 0] + s_ * r[:, 1]
            y = -s_ * r[:, 0] + c * r[:, 1]
            z = r[:, 2]
            lat, lon, alt = geodetic(x, y, z)
            ecef = np.stack([x, y, z], 1)
            rn = np.linalg.norm(ecef, axis=1)
            sinm = (ecef @ pole) / rn
            mlat = np.degrees(np.arcsin(np.clip(sinm, -1, 1)))
            Lsh = (rn / 6371.2) / np.maximum(np.cos(np.radians(mlat)) ** 2, 1e-6)
            sl = sunlit(r, sun)
            s0 = Satrec.twoline2rv(use.iloc[0].line1, use.iloc[0].line2, WGS72)
            sats.append(dict(norad=int(norad), name=str(use.iloc[0]['name']), owner=str(use.iloc[0]['owner']),
                             archive=str(use.iloc[0]['archive']),
                             r=r.astype('float32'), v=v.astype('float32'), lat=lat.astype('float32'), lon=lon.astype('float32'),
                             alt=alt.astype('float32'), mlat=mlat.astype('float32'), L=np.minimum(Lsh, 99).astype('float32'),
                             sunlit=sl, age=age.astype('float32'), n_elsets=int(len(use)),
                             inc=math.degrees(s0.inclo), ecc=float(s0.ecco), regime=regime(float(alt.mean()), float(s0.ecco))))
        sats.sort(key=lambda d: d['norad'])
        np.savez_compressed(os.path.join(P, 'traj', w['id'] + '.npz'),
                            t0=str(t0), step=STEP, times_jd=jd, gmst=th, sun=sun,
                            norad=np.array([s['norad'] for s in sats]),
                            **{f'{key}': np.stack([s[key] for s in sats]) for key in ['r', 'v', 'lat', 'lon', 'alt', 'mlat', 'L', 'sunlit', 'age']})
        meta = [{k: s[k] for k in ['norad', 'name', 'owner', 'archive', 'n_elsets', 'inc', 'ecc', 'regime']} |
                {'age_max_days': float(s['age'].max()), 'age_mean_days': float(s['age'].mean()),
                 'alt_mean_km': float(s['alt'].mean()), 'eclipse_frac': float(1 - s['sunlit'].mean())} for s in sats]
        catalog.append({'window': w['id'], 'start': w['start'], 'end': w['end'], 'samples': n, 'dipole_pole_deg': mlat_pole,
                        'satellites': meta})
        reg = pd.Series([s['regime'] for s in sats]).value_counts().to_dict()
        print(w['id'], len(sats), 'satellites', reg, flush=True)
    json.dump(catalog, open(os.path.join(P, 'trajectories.json'), 'w'), indent=1)


if __name__ == '__main__':
    sys.exit(main())
