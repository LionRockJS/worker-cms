// A page type that declares sensitive fields is classified at least as
// strictly as its strictest field, by an audited system write (cron).
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cmsConfig } from '../src/cms-config';
import { raiseSensitiveFieldClasses } from '../src/core/compliance/evidence/classification/sensitive-field-classes';
import type { Env } from '../src/types';

const e = () => ({ ...env, REGULATED_MODE: undefined, REGULATED_INVENTORY: undefined } as unknown as Env);
const uuid = '99620000-0000-4000-8000-000000000001';

let saved: typeof cmsConfig.sensitiveFields;
function declare(fields: Record<string, { class: 'pii' | 'spi' | 'phi'; search?: 'exact' }>) {
  cmsConfig.sensitiveFields = { guest: { fields } };
}
const version = async () => (await env.DB.prepare('SELECT version FROM classification_policy_version WHERE id = 1').first<{ version: number }>())!.version;
const classOf = async () => (await env.DB.prepare("SELECT class, note FROM data_classes WHERE container_kind = 'page_type' AND container_key = 'guest'")
  .first<{ class: string; note: string | null }>());
const floor = async () => (await env.DB.prepare("SELECT level FROM data_class_floors WHERE container_kind = 'page_type' AND container_key = 'guest'")
  .first<{ level: number }>())?.level ?? null;
const events = async () => (await env.DB.prepare("SELECT acting_via, actor_user_id, data_class, detail FROM audit_events WHERE action = 'data_class.set' ORDER BY seq")
  .all<{ acting_via: string; actor_user_id: number | null; data_class: string; detail: string }>()).results;

beforeEach(async () => {
  saved = cmsConfig.sensitiveFields;
  for (const table of ['audit_mutation_outbox', 'audit_events', 'pages', 'page_sensitivity_floors', 'data_classes', 'data_class_floors']) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
});
afterEach(() => { cmsConfig.sensitiveFields = saved; });

describe('sensitive-field classes', () => {
  it('does nothing while no field is declared', async () => {
    cmsConfig.sensitiveFields = undefined;
    const before = await version();
    expect(await raiseSensitiveFieldClasses(e())).toEqual([]);
    expect(await version()).toBe(before);
    expect(await events()).toEqual([]);
  });

  it('classifies an unclassified type as PII, with a floor, page floors and a system audit event', async () => {
    await env.DB.prepare("INSERT INTO pages (id, uuid, name, slug, page_type, lect) VALUES (9962, ?, 'G', 'g', 'guest', '{}')").bind(uuid).run();
    declare({ email: { class: 'pii' } });
    const before = await version();

    expect(await raiseSensitiveFieldClasses(e())).toEqual(['guest']);

    expect((await classOf())?.class).toBe('pii');
    expect(await floor()).toBe(10);
    expect((await env.DB.prepare('SELECT level FROM page_sensitivity_floors WHERE uuid = ?').bind(uuid).first<{ level: number }>())?.level).toBe(10);
    expect(await version()).toBe(before + 2);
    const [event] = await events();
    expect(event).toMatchObject({ acting_via: 'system:sensitive-field-classes', actor_user_id: null, data_class: 'pii' });
    expect(JSON.parse(event.detail)).toMatchObject({ class: 'pii', previous_class: 'none', source: 'sensitive_fields', classification_policy_version_before: before });
  });

  it('is idempotent once the type is classified', async () => {
    declare({ email: { class: 'pii' } });
    await raiseSensitiveFieldClasses(e());
    const before = await version();
    expect(await raiseSensitiveFieldClasses(e())).toEqual([]);
    expect(await version()).toBe(before);
    expect(await events()).toHaveLength(1);
  });

  it('raises a confidential type to SPI for an SPI field, and leaves a PHI type alone', async () => {
    await env.DB.prepare("INSERT INTO data_classes (container_kind, container_key, class) VALUES ('page_type', 'guest', 'confidential')").run();
    declare({ email: { class: 'pii' }, id_no: { class: 'spi', search: 'exact' } });
    expect(await raiseSensitiveFieldClasses(e())).toEqual(['guest']);
    expect((await classOf())?.class).toBe('spi');
    await env.DB.prepare("UPDATE data_classes SET class = 'phi' WHERE container_key = 'guest'").run();
    expect(await raiseSensitiveFieldClasses(e())).toEqual([]);
  });

  it('raises a PII type to PHI for a PHI field and keeps the admin note', async () => {
    await env.DB.prepare("INSERT INTO data_classes (container_kind, container_key, class, note) VALUES ('page_type', 'guest', 'pii', 'admin note')").run();
    declare({ email: { class: 'pii' }, id_no: { class: 'phi', search: 'exact' } });

    expect(await raiseSensitiveFieldClasses(e())).toEqual(['guest']);
    expect(await classOf()).toEqual({ class: 'phi', note: 'admin note' });
    expect(await floor()).toBe(40);
    expect(JSON.parse((await events())[0].detail)).toMatchObject({ class: 'phi', previous_class: 'pii' });
  });

  it('leaves a type already at or above its fields alone', async () => {
    await env.DB.prepare("INSERT INTO data_classes (container_kind, container_key, class) VALUES ('page_type', 'guest', 'phi')").run();
    declare({ email: { class: 'pii' } });
    const before = await version();
    expect(await raiseSensitiveFieldClasses(e())).toEqual([]);
    expect(await version()).toBe(before);
    expect((await classOf())?.class).toBe('phi');
  });

  it('does not lower the class when the declaration is removed', async () => {
    declare({ email: { class: 'pii' } });
    await raiseSensitiveFieldClasses(e());
    cmsConfig.sensitiveFields = undefined;
    expect(await raiseSensitiveFieldClasses(e())).toEqual([]);
    expect((await classOf())?.class).toBe('pii');
    expect(await floor()).toBe(10);
  });
});
