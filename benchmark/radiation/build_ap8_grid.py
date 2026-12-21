"""Trapped-proton grid from NASA AP8 (via IRBEM in SpacePy).

Omnidirectional integral flux of protons above 30 MeV (cm^-2 s^-1) on a
geographic lat x lon x altitude grid, AP8MAX (the window years 2000-2004 are
solar maximum and early decline) and AP8MIN for the sensitivity analysis.
AP8 is a static climatology: it carries no storm-time variation and is known
to underestimate low-altitude flux in the SAA in recent decades (secular
drift of the field). This is MODELED exposure, never a measurement.
Output: data/processed/ap8_p30_grid.json
"""
import json
import os
import sys
import warnings
from multiprocessing import Pool

import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, 'data', 'processed', 'ap8_p30_grid.json')
LATS = np.arange(-72, 72.1, 3.0)
LONS = np.arange(-180, 180.1, 6.0)
ALTS = np.array([250, 350, 450, 550, 650, 750, 850, 950, 1100, 1300, 1500, 1750, 2000, 2500, 3000, 4000, 5000,
                 6000, 8000, 10000, 13000])
E_MEV = 30.0
DATE = '2002-07-01T00:00:00'


def column(args):
    warnings.simplefilter('ignore')
    import spacepy.coordinates as spc
    import spacepy.irbempy as ib
    import spacepy.time as spt
    model, ia = args
    alt = ALTS[ia]
    t = spt.Ticktock([DATE], 'ISO')
    out = np.zeros((len(LATS), len(LONS)))
    for i, la in enumerate(LATS):
        for j, lo in enumerate(LONS):
            y = spc.Coords([[1 + alt / 6371.2, la, lo]], 'GEO', 'sph', ticks=t)
            try:
                f = ib.get_AEP8(E_MEV, y, model=model, fluxtype='INT', particles='p')
            except Exception:
                f = np.nan
            out[i, j] = 0.0 if not np.isfinite(f) or f < 0 else float(f)
    return model, ia, out


def main():
    jobs = [(m, ia) for m in ('MAX', 'MIN') for ia in range(len(ALTS))]
    grids = {'MAX': np.zeros((len(ALTS), len(LATS), len(LONS))), 'MIN': np.zeros((len(ALTS), len(LATS), len(LONS)))}
    with Pool(4) as p:
        for model, ia, g in p.imap_unordered(column, jobs):
            grids[model][ia] = g
            print(model, ALTS[ia], f'max {g.max():.3g}', flush=True)
    json.dump({'description': 'AP8 omnidirectional integral proton flux >30 MeV, cm^-2 s^-1 (IRBEM via SpacePy). MODELED.',
               'energy_MeV': E_MEV, 'field_date': DATE, 'lats': LATS.tolist(), 'lons': LONS.tolist(), 'alts_km': ALTS.tolist(),
               'max': np.round(grids['MAX'], 4).tolist(), 'min': np.round(grids['MIN'], 4).tolist()}, open(OUT, 'w'))


if __name__ == '__main__':
    sys.exit(main())
