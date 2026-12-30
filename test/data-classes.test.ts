// The class table in classification/model.ts and the SQL that repeats it.
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hotDaysFor } from '../src/core/compliance/audit/audit-retention';
import { prepareReadAudits } from '../src/core/compliance/audit/read-classification';
import {
  classAtLevel, classFor, classLevel, DATA_CLASSES, failsClosed, publishable, retentionClassFor, strongestClass,
} from '../src/core/compliance/classification/model';
import { resolveDataClasses } from '../src/core/compliance/classification/resolve';

const actor = { userId: '1', roles: 'admin', sessionSid: null, via: null };
const reset = async () => {
  for (const table of ['data_classes', 'data_class_floors', 'page_sensitivity_floors']) await env.DB.prepare(`DELETE FROM ${table}`).run();
};
beforeEach(reset);
afterEach(reset);

describe('class rules', () => {
  it('are listed strictest last, and none is looser than the one before', () => {
    expect(DATA_CLASSES).toEqual(['pii', 'confidential', 'spi', 'phi']);
    DATA_CLASSES.slice(1).forEach((dataClass, index) => {
      const before = DATA_CLASSES[index];
      expect(classLevel(dataClass)).toBeGreaterThan(classLevel(before));
      if (!publishable(before)) expect(publishable(dataClass)).toBe(false);
      if (failsClosed(before)) expect(failsClosed(dataClass)).toBe(true);
    });
  });

  it('pick the strictest class, and never read an unknown level as none', () => {
    expect(strongestClass(['pii', 'spi', null, 'confidential'])).toBe('spi');
    expect(strongestClass(['none', undefined])).toBe('none');
    expect(classAtLevel(0)).toBeUndefined();
    for (const level of [1, 2, 25]) expect(() => classAtLevel(level)).toThrow();
  });

  it('give every class its own read retention', () => {
    // An unlisted retention class would fall back to 365 days.
    for (const dataClass of DATA_CLASSES) expect(hotDaysFor(retentionClassFor(dataClass)), dataClass).toBe(90);
  });
});

describe.each(DATA_CLASSES)('%s in the database', (dataClass) => {
  const classify = () => env.DB.prepare("INSERT INTO data_classes (container_kind, container_key, class) VALUES ('page_type', 'levels', ?)").bind(dataClass).run();

  it('is stored at its level and survives removal of the policy row', async () => {
    await classify();
    expect(await env.DB.prepare("SELECT level FROM data_class_floors WHERE container_key = 'levels'").first('level')).toBe(classLevel(dataClass));
    await env.DB.prepare('DELETE FROM data_classes').run();
    const policy = await resolveDataClasses(env, true);
    expect(policy.ok).toBe(true);
    expect(classFor(policy, 'page_type', 'levels')).toBe(dataClass);
  });

  it('is recorded on a read, which must be logged first only when it fails closed', async () => {
    await classify();
    const [group] = await prepareReadAudits(env, [{ action: 'page.count', kind: 'page_type', key: 'levels', targetType: 'query', ids: [], count: 3 }], actor, true);
    expect(group.rows).toMatchObject([{ dataClass, retentionClass: `${dataClass}_access` }]);
    expect(group.strict).toBe(dataClass === 'spi' || dataClass === 'phi');
  });
});

it('refuses to classify with the old level tables once a class is set', async () => {
  const sql = (await env.DB.prepare("SELECT sql FROM sqlite_master WHERE name = 'data_class_floors'").first<{ sql: string }>())!.sql;
  const triggers = (await env.DB.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'data_class_floors'").all<{ sql: string }>()).results;
  const rebuild = (table: string) => env.DB.batch(['DROP TABLE data_class_floors', table, ...triggers.map((row) => row.sql)].map((statement) => env.DB.prepare(statement)));
  await rebuild(sql.replace('10, 20, 30, 40', '1, 2'));
  try {
    expect((await resolveDataClasses(env, true, false)).ok).toBe(true);
    await env.DB.prepare("INSERT INTO data_classes (container_kind, container_key, class) VALUES ('page_type', ' ', 'spi')").run();
    await env.DB.prepare("UPDATE data_classes SET container_key = 'levels', class = 'unlisted'").run();
    expect((await resolveDataClasses(env, true, false)).ok).toBe(false);
  } finally {
    await reset();
    await rebuild(sql);
  }
});
