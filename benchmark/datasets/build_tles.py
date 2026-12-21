"""Parse the CelesTrak historical TLE archive into one table.

Output: benchmark/data/processed/tles.parquet with one row per element set:
  norad, archive (zip name), name (SATCAT), epoch (UTC), line1, line2,
  checksum_ok, launch_date, decay_date, owner.
Element sets with a bad TLE checksum or a line-number mismatch are kept but
flagged, and are never used for propagation. Nothing is synthesised.
"""
import glob
import io
import os
import zipfile
from datetime import datetime, timedelta, timezone

import pandas as pd

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RAW = os.path.join(ROOT, 'data', 'raw')
OUT = os.path.join(ROOT, 'data', 'processed')


def checksum_ok(line):
    if len(line) < 69 or not line[68].isdigit():
        return False
    s = 0
    for ch in line[:68]:
        if ch.isdigit():
            s += int(ch)
        elif ch == '-':
            s += 1
    return s % 10 == int(line[68])


def tle_epoch(line1):
    yy = int(line1[18:20])
    year = 2000 + yy if yy < 57 else 1900 + yy
    doy = float(line1[20:32])
    return datetime(year, 1, 1, tzinfo=timezone.utc) + timedelta(days=doy - 1)


def main():
    sat = pd.read_csv(os.path.join(RAW, 'celestrak', 'satcat.csv'), dtype=str)
    sat['NORAD_CAT_ID'] = sat['NORAD_CAT_ID'].astype(int)
    sat = sat.set_index('NORAD_CAT_ID')
    rows = []
    for z in sorted(glob.glob(os.path.join(RAW, 'celestrak_tle', '*.zip'))):
        with zipfile.ZipFile(z) as zf:
            for nm in zf.namelist():
                lines = [l.rstrip('\r\n') for l in io.TextIOWrapper(zf.open(nm), encoding='ascii', errors='replace')]
                lines = [l for l in lines if l.strip()]
                i = 0
                while i < len(lines) - 1:
                    a, b = lines[i], lines[i + 1]
                    if a.startswith('1 ') and b.startswith('2 '):
                        ok = checksum_ok(a) and checksum_ok(b) and a[2:7] == b[2:7]
                        try:
                            ep = tle_epoch(a)
                        except ValueError:
                            ep, ok = None, False
                        rows.append((int(a[2:7]), os.path.basename(z), ep, a, b, ok))
                        i += 2
                    else:
                        i += 1
    df = pd.DataFrame(rows, columns=['norad', 'archive', 'epoch', 'line1', 'line2', 'checksum_ok'])
    df['epoch'] = pd.to_datetime(df['epoch'], utc=True)
    meta = sat.reindex(df['norad'])
    df['name'] = meta['OBJECT_NAME'].values
    df['launch_date'] = pd.to_datetime(meta['LAUNCH_DATE'].values, utc=True, errors='coerce')
    df['decay_date'] = pd.to_datetime(meta['DECAY_DATE'].values, utc=True, errors='coerce')
    df['owner'] = meta['OWNER'].values
    df = df.drop_duplicates(['norad', 'line1', 'line2']).sort_values(['norad', 'epoch']).reset_index(drop=True)
    os.makedirs(OUT, exist_ok=True)
    df.to_parquet(os.path.join(OUT, 'tles.parquet'), index=False)
    print(len(df), 'element sets,', df.norad.nunique(), 'satellites,', int((~df.checksum_ok).sum()), 'failed checksum;',
          df.epoch.min(), '->', df.epoch.max())


if __name__ == '__main__':
    main()
