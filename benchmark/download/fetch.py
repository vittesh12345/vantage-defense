"""Download every public dataset the benchmark uses, with provenance.

Run:  benchmark/.venv/bin/python -I benchmark/download/fetch.py

Each file is written under benchmark/data/raw/<source>/ and recorded in
benchmark/data/raw/MANIFEST.json with its URL, size, SHA-256, retrieval time
and licence note. Nothing is generated here: a file that cannot be fetched is
recorded as missing, never filled in.

Sources (all public, no credentials):
  - CelesTrak historical TLE archive 1980-2004 (legacy/*.zip). CelesTrak
    cannot redistribute historical elements after 2004-12-31 (US Public Law
    108-136 Sec. 913); later data needs Space-Track (login) or CelesTrak's
    e-mail request form (CAPTCHA, personal e-mail). Neither is automated here.
  - CelesTrak SATCAT (launch and decay dates, to reject satellites that had
    not launched or had already decayed).
  - CelesTrak SpaceData SW-All.csv (3-hourly Kp, daily Ap and F10.7,
    compiled by CelesTrak from GFZ Potsdam and NOAA).
  - NASA GSFC SPDF OMNI2_H0_MRG1HR (hourly OMNI: Kp, Dst, solar wind,
    IMF, GOES integral proton flux >1..>60 MeV) and OMNI_HRO_5MIN (5-min
    OMNI: SYM-H, AE, solar wind, IMF, GOES integral protons >10/>30/>60
    MeV), read from the public SPDF mirror in the NASA Heliophysics Digital
    Resource Library on AWS (s3://gov-nasa-hdrl-data1/spdf/cdaweb/data/),
    because spdf.gsfc.nasa.gov itself is not reachable from the run host.
    The files are the same CDAWeb CDF files.
"""
import hashlib
import json
import os
import sys
import time
import urllib.request
from datetime import datetime, timezone

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RAW = os.path.join(ROOT, 'data', 'raw')
MANIFEST = os.path.join(RAW, 'MANIFEST.json')
HDRL = 'https://gov-nasa-hdrl-data1.s3.amazonaws.com/spdf/cdaweb/data'
CT = 'https://celestrak.org'

LIC_CT = ('CelesTrak public data; derived from US Space Force / 18 SDS GP data. '
          'Free use with attribution per CelesTrak usage policy.')
LIC_NASA = 'NASA SPDF / CDAWeb public data (US Government work, no copyright). Cite OMNI (King & Papitashvili 2005).'

# Years with satellite trajectories (archive coverage) and the later storm
# years characterised for space weather only.
TRAJ_YEARS = [2000, 2001, 2002, 2003, 2004]
SW_ONLY = {2015: [3], 2017: [9], 2022: [2]}


def get(url, dest, tries=4):
    for k in range(tries):
        try:
            req = urllib.request.Request(url, headers={'User-Agent': 'vantage-benchmark/1.0 (research; public data)'})
            with urllib.request.urlopen(req, timeout=120) as r:
                data = r.read()
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            with open(dest, 'wb') as f:
                f.write(data)
            return data
        except Exception as e:  # network errors are retried, then recorded
            err = e
            time.sleep(2 * (k + 1))
    raise err


def s3_list(prefix):
    out, token = [], None
    while True:
        q = f'?list-type=2&prefix={prefix}' + (f'&continuation-token={urllib.parse.quote(token)}' if token else '')
        with urllib.request.urlopen('https://gov-nasa-hdrl-data1.s3.amazonaws.com/' + q, timeout=60) as r:
            x = r.read().decode()
        import re
        out += re.findall(r'<Key>([^<]+)</Key>', x)
        m = re.search(r'<NextContinuationToken>([^<]+)</NextContinuationToken>', x)
        if not m:
            return out
        token = m.group(1)


def plan():
    items = []
    # CelesTrak TLE archive
    import re
    idx = urllib.request.urlopen(CT + '/NORAD/archives/', timeout=60).read().decode()
    for z in sorted(set(re.findall(r'href="(legacy/[^"]+\.zip)"', idx))):
        items.append(('celestrak_tle', CT + '/NORAD/archives/' + z, os.path.basename(z), LIC_CT,
                      'Historical two-line element sets (archive 1980-2004)'))
    items.append(('celestrak', CT + '/pub/satcat.csv', 'satcat.csv', LIC_CT, 'Satellite catalog (launch/decay dates)'))
    items.append(('celestrak', CT + '/SpaceData/SW-All.csv', 'SW-All.csv', LIC_CT,
                  'Space weather indices: 3-hourly Kp, Ap, F10.7 (CelesTrak compilation of GFZ/NOAA)'))
    # OMNI hourly
    for y in TRAJ_YEARS + sorted(SW_ONLY):
        for key in s3_list(f'spdf/cdaweb/data/omni/hourly/{y}/'):
            items.append(('omni_hourly', 'https://gov-nasa-hdrl-data1.s3.amazonaws.com/' + key, os.path.basename(key), LIC_NASA,
                          'OMNI2_H0_MRG1HR hourly merged solar wind, indices, GOES protons'))
    # OMNI 5-minute
    for y in TRAJ_YEARS + sorted(SW_ONLY):
        months = SW_ONLY.get(y)
        for key in s3_list(f'spdf/cdaweb/data/omni/hro_5min/{y}/'):
            m = int(os.path.basename(key).split('_')[3][4:6])
            if months and m not in months:
                continue
            items.append(('omni_5min', 'https://gov-nasa-hdrl-data1.s3.amazonaws.com/' + key, os.path.basename(key), LIC_NASA,
                          'OMNI_HRO_5MIN 5-minute SYM-H, AE, solar wind, IMF, GOES >10/>30/>60 MeV protons'))
    return items


def main():
    import urllib.parse  # noqa: F401  (used in s3_list)
    globals()['urllib'].parse = urllib.parse
    man = {'generated': datetime.now(timezone.utc).isoformat(timespec='seconds'), 'files': [], 'missing': []}
    items = plan()
    print(f'{len(items)} files to fetch', flush=True)
    for i, (src, url, name, lic, desc) in enumerate(items):
        dest = os.path.join(RAW, src, name)
        try:
            if os.path.exists(dest) and os.path.getsize(dest) > 0 and '--force' not in sys.argv:
                data = open(dest, 'rb').read()
            else:
                data = get(url, dest)
            man['files'].append({'source': src, 'url': url, 'path': os.path.relpath(dest, ROOT), 'bytes': len(data),
                                 'sha256': hashlib.sha256(data).hexdigest(), 'description': desc, 'license': lic,
                                 'retrieved': datetime.now(timezone.utc).isoformat(timespec='seconds')})
        except Exception as e:
            man['missing'].append({'source': src, 'url': url, 'error': repr(e)})
            print('MISSING', url, e, flush=True)
        if i % 25 == 0:
            print(f'  {i + 1}/{len(items)}', flush=True)
    with open(MANIFEST, 'w') as f:
        json.dump(man, f, indent=1)
    tot = sum(x['bytes'] for x in man['files'])
    print(f'done: {len(man["files"])} files, {tot / 1e6:.1f} MB, {len(man["missing"])} missing')


if __name__ == '__main__':
    main()
