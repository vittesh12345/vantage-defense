/* Every file in data/live/ against its schema. Runs in CI after every fetch,
   before the snapshot is committed, and with the other tests locally. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateGp, validateSpaceWeather, validateManifest, GP_SCHEMA, SW_SCHEMA, MANIFEST_SCHEMA, PART_KEYS } from '../sky/schema.js';

const LIVE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'live');
const read = (f) => JSON.parse(fs.readFileSync(path.join(LIVE, f), 'utf8'));

test('data/live: the manifest is valid and names every part', () => {
  const m = read('manifest.json');
  assert.deepEqual(validateManifest(m), []);
  for (const k of PART_KEYS) {
    const p = m.parts[k];
    if (p.status !== 'missing') assert.ok(fs.existsSync(path.join(LIVE, p.file)), `${p.file} exists`);
  }
});

test('data/live: every snapshot file passes its schema', () => {
  const files = fs.readdirSync(LIVE).filter((f) => f.endsWith('.json'));
  assert.ok(files.length >= 4, `files: ${files.join(', ')}`);
  for (const f of files) {
    const doc = read(f);
    const v = doc.schema === GP_SCHEMA ? validateGp(doc)
      : doc.schema === SW_SCHEMA ? validateSpaceWeather(doc)
        : doc.schema === MANIFEST_SCHEMA ? validateManifest(doc)
          : [`unknown schema ${doc.schema}`];
    assert.deepEqual(v, [], f);
  }
});

test('data/live: parts agree with the manifest', () => {
  const m = read('manifest.json');
  for (const k of ['core', 'leo']) {
    const p = m.parts[k];
    if (p.status === 'missing') continue;
    const doc = read(p.file);
    assert.equal(doc.count, p.count, `${k} count`);
    assert.equal(doc.fetchedAt, p.fetchedAt, `${k} fetchedAt`);
    assert.equal(doc.epochMax, p.epochMax, `${k} epochMax`);
  }
  const core = read(m.parts.core.file);
  const leo = read(m.parts.leo.file);
  const ids = new Set(core.rows.map((r) => r[0]));
  for (const r of leo.rows) assert.ok(!ids.has(r[0]), `NORAD ${r[0]} in both parts`);
  assert.ok(core.rows.some((r) => r[0] === 25544), 'the ISS is in the core part');
});
