import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ingestSubmissions } from '../src/features/publish/submission-ingest';
import { isSubmissionMirror } from '../src/features/publish/submission-mirrors';
import { publishPageToTargets, unpublishPageFromTargets } from '../src/features/publish';
import { clearManifestCache, __injectPluginFetcher, __clearInjectedFetchers } from './plugin-fixtures';

// Submission ingest — any public Worker may write a page into the published
// DB; when its uuid has no draft counterpart, the host mirrors it as a
// submission (same uuid → idempotent) and fires submission hooks.
// The publish path must refuse the mirrored pages in both directions, and a
// CMS publish/unpublish of an ordinary page must never touch submission rows.

const PLUGIN_SECRET = 'test-plugin-secret-value';
const CURSOR_KEY = 'submissions.ingest.cursor';

const GUEST_ID = 77001;
const LIVE_GUEST_ID = 41;
const EVENT_ID = 77002;

interface LiveSubmissionSeed {
  id: number;
  uuid: string;
  created_at: string;
  page_type: string;
  page_id: number | null;
  lect?: Record<string, unknown>;
}

async function seedLiveSubmission(seed: LiveSubmissionSeed): Promise<void> {
  await env.PUBLISHED_DB.prepare(
    `INSERT INTO pages (id, uuid, created_at, name, slug, weight, page_type, lect, page_id)
     VALUES (?, ?, ?, ?, ?, 5, ?, ?, ?)`,
  )
    .bind(
      seed.id,
      seed.uuid,
      seed.created_at,
      `Submission ${seed.uuid.slice(0, 8)}`,
      `submission-${seed.uuid.slice(0, 8)}`,
      seed.page_type,
      JSON.stringify(seed.lect ?? { _type: seed.page_type, status: 'confirmed' }),
      seed.page_id,
    )
    .run();
}

async function seedDraftPage(id: number, pageType: string, uuid?: string): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO pages (id, ${uuid ? 'uuid, ' : ''}name, slug, weight, page_type, lect)
     VALUES (?, ${uuid ? '?, ' : ''}?, ?, 5, ?, ?)`,
  )
    .bind(...(uuid ? [id, uuid] : [id]), `Page ${id}`, `page-${id}`, pageType, JSON.stringify({ name: { en: `Page ${id}` } }))
    .run();
}

async function cursor(): Promise<{ created_at: string; uuid: string; passed_at?: string }> {
  const row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(CURSOR_KEY).first<{ value: string }>();
  return JSON.parse(row!.value);
}

/** Moves the completed pass back past the daily re-scan interval. */
async function agePass(): Promise<void> {
  const value = { ...await cursor(), passed_at: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString() };
  await env.DB.prepare('UPDATE settings SET value = ? WHERE key = ?').bind(JSON.stringify(value), CURSOR_KEY).run();
}

const hookCalls: { url: string; body: { event: string; page: { uuid?: string; page_type?: string } } }[] = [];
let savedSecret: unknown;
const testEnv = env as unknown as Record<string, unknown>;

async function registerHookPlugin(): Promise<void> {
  const url = `https://plugin-${crypto.randomUUID()}.local`;
  await env.DB.prepare('INSERT INTO plugins (label, url, enabled) VALUES (?, ?, 1)').bind('Events', url).run();
  __injectPluginFetcher(url, {
    fetch: async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const path = new URL(href).pathname;
      if (path === '/__plugin/manifest') {
        return Response.json({
          id: 'events',
          name: 'Events Suite',
          version: '1.0.0',
          hooks: ['submission'],
          contentTypes: { blueprint: { contact_request: ['status'] } },
        });
      }
      if (path.startsWith('/__plugin/hooks/')) {
        hookCalls.push({ url: href, body: JSON.parse(String(init?.body ?? '{}')) });
        return new Response('ok');
      }
      return new Response('nf', { status: 404 });
    },
  } as unknown as Fetcher);
}

async function cleanup(): Promise<void> {
  __clearInjectedFetchers();
  hookCalls.length = 0;
  await env.DB.prepare('DELETE FROM plugins').run();
  await env.DB.prepare("DELETE FROM settings WHERE key IN (?, 'submissions.types')").bind(CURSOR_KEY).run();
  await env.DB.prepare("DELETE FROM pages WHERE uuid LIKE 'facade01-%'").run();
  await env.DB.prepare('DELETE FROM pages WHERE id IN (?, ?)').bind(GUEST_ID, EVENT_ID).run();
  await env.PUBLISHED_DB.prepare("DELETE FROM pages WHERE uuid LIKE 'facade01-%'").run();
}

beforeEach(async () => {
  clearManifestCache();
  await cleanup();
  savedSecret = testEnv.PLUGIN_SECRET;
  testEnv.PLUGIN_SECRET = PLUGIN_SECRET;
});

afterEach(async () => {
  if (savedSecret === undefined) delete testEnv.PLUGIN_SECRET;
  else testEnv.PLUGIN_SECRET = savedSecret;
  await cleanup();
});

describe('ingestSubmissions', () => {
  it('pulls a live-only page of any type into draft as a submission', async () => {
    await registerHookPlugin();
    // The guest has another id among the drafts. An older site writes only the published one.
    await seedDraftPage(GUEST_ID, 'guest', 'facade01-0001-4001-8001-0000000000aa');
    await env.PUBLISHED_DB.prepare("INSERT INTO pages (id, uuid, name, slug, page_type) VALUES (?, 'facade01-0001-4001-8001-0000000000aa', 'Guest', 'guest', 'guest')").bind(LIVE_GUEST_ID).run();
    await seedLiveSubmission({
      id: -100001,
      uuid: 'facade01-0001-4001-8001-000000000001',
      created_at: '2026-07-07 10:00:00',
      page_type: 'contact_request',
      page_id: LIVE_GUEST_ID,
      lect: { _type: 'contact_request', status: 'new', message: 'Hello' },
    });

    const result = await ingestSubmissions(env);
    expect(result.created).toBe(1);
    expect(result.scanned).toBe(1);

    const draft = await env.DB.prepare('SELECT * FROM pages WHERE uuid = ?')
      .bind('facade01-0001-4001-8001-000000000001')
      .first<{ id: number; page_type: string; page_id: number | null; lect: string; created_at: string }>();
    expect(draft).not.toBeNull();
    expect(draft!.id).toBeGreaterThan(0); // draft mints its own positive id
    expect(draft!.page_type).toBe('contact_request');
    expect(await isSubmissionMirror(env, draft!.id)).toBe(true);
    expect(draft!.page_id).toBe(GUEST_ID);
    expect(JSON.parse(draft!.lect).message).toBe('Hello');
    expect(draft!.created_at).toBe('2026-07-07 10:00:00'); // submission time preserved

    const version = await env.DB.prepare('SELECT action FROM page_versions WHERE page_id = ? ORDER BY id DESC')
      .bind(draft!.id)
      .first<{ action: string }>();
    expect(version?.action).toBe('ingest-submission');
    const batch = await env.DB.prepare("SELECT detail FROM audit_events WHERE action='submission.ingest.batch' ORDER BY seq DESC LIMIT 1")
      .first<{ detail: string }>();
    expect(JSON.parse(batch!.detail)).toMatchObject({
      cursor_before_fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
      cursor_after_fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
      created_uuids: ['facade01-0001-4001-8001-000000000001'],
    });

    // The dedicated submission hook reached the subscribed plugin.
    expect(hookCalls.length).toBe(1);
    expect(hookCalls[0].url).toContain('/hooks/submission');
    expect(hookCalls[0].body.page.uuid).toBe('facade01-0001-4001-8001-000000000001');
    expect(hookCalls[0].body.event).toBe('submission');
    expect(hookCalls[0].body.page.page_type).toBe('contact_request');
  });

  it('gives a submission a free slug when a draft or another submission has its own', async () => {
    await seedDraftPage(GUEST_ID, 'guest');
    for (const n of [12, 13]) {
      await seedLiveSubmission({ id: -100000 - n, uuid: `facade01-00${n}-4001-8001-000000000001`, created_at: `2026-07-07 10:00:${n}`, page_type: 'contact_request', page_id: null });
    }
    await env.PUBLISHED_DB.prepare("UPDATE pages SET slug = ? WHERE uuid LIKE 'facade01-%'").bind(`page-${GUEST_ID}`).run();
    expect((await ingestSubmissions(env)).created).toBe(2);
    const slugs = async (db: D1DatabaseClient) => (await db.prepare("SELECT slug FROM pages WHERE uuid LIKE 'facade01-%' ORDER BY uuid").all<{ slug: string }>())
      .results.map((row) => row.slug);
    expect(await slugs(env.DB)).toEqual([`page-${GUEST_ID}-2`, `page-${GUEST_ID}-3`]);
    // The visitor's row stays as it was written.
    expect(await slugs(env.PUBLISHED_DB)).toEqual([`page-${GUEST_ID}`, `page-${GUEST_ID}`]);
  });

  it('does not take a published copy without a draft for a submission', async () => {
    await seedLiveSubmission({ id: 100011, uuid: 'facade01-0011-4011-8011-000000000011', created_at: '2026-07-07 10:00:00', page_type: 'article', page_id: null });
    expect(await ingestSubmissions(env)).toMatchObject({ scanned: 0, created: 0 });
    expect(await env.DB.prepare("SELECT 1 FROM pages WHERE uuid LIKE 'facade01-0011-%'").first()).toBeNull();
  });

  it('is idempotent: a second run past the cursor creates nothing', async () => {
    await seedLiveSubmission({
      id: -100002,
      uuid: 'facade01-0002-4002-8002-000000000002',
      created_at: '2026-07-07 10:01:00',
      page_type: 'rsvp_registration',
      page_id: null,
    });

    expect((await ingestSubmissions(env)).created).toBe(1);
    const again = await ingestSubmissions(env);
    expect(again.created).toBe(0);
    expect(again.scanned).toBe(0); // cursor moved past the row

    const drafts = await env.DB.prepare("SELECT COUNT(*) AS n FROM pages WHERE page_type = 'rsvp_registration'")
      .first<{ n: number }>();
    expect(drafts?.n).toBe(1);
  });

  it('re-ingests nothing when the draft copy already exists but the cursor was reset', async () => {
    await seedLiveSubmission({
      id: -100003,
      uuid: 'facade01-0003-4003-8003-000000000003',
      created_at: '2026-07-07 10:02:00',
      page_type: 'rsvp_response',
      page_id: null,
    });
    expect((await ingestSubmissions(env)).created).toBe(1);

    await env.DB.prepare("DELETE FROM settings WHERE key IN (?, 'submissions.types')").bind(CURSOR_KEY).run();
    const rerun = await ingestSubmissions(env);
    expect(rerun.scanned).toBe(1); // scanned again from the reset cursor
    expect(rerun.created).toBe(0); // …but the uuid already exists in draft
  });

  it('finds a live-only page on a later cursor pass', async () => {
    const uuid = 'facade01-0004-4004-8004-000000000004';
    await seedLiveSubmission({
      id: -100004,
      uuid,
      created_at: '2026-07-07 10:03:00',
      page_type: 'survey_answer',
      page_id: null,
    });
    await seedDraftPage(77004, 'survey_answer', uuid);

    expect((await ingestSubmissions(env)).created).toBe(0);
    await env.DB.prepare('DELETE FROM pages WHERE uuid = ?').bind(uuid).run();

    // The completed pass stands for a day before the scan restarts.
    expect(await ingestSubmissions(env)).toEqual({ scanned: 0, created: 0, more: false });
    await agePass();
    expect((await ingestSubmissions(env)).more).toBe(true); // stale pass resets cursor
    expect((await ingestSubmissions(env)).created).toBe(1);
    const mirrored = await env.DB.prepare('SELECT id FROM pages WHERE uuid = ?')
      .bind(uuid).first<{ id: number }>();
    expect(await isSubmissionMirror(env, mirrored!.id)).toBe(true);
  });

  it('writes nothing on idle ticks after a completed pass', async () => {
    await seedLiveSubmission({
      id: -100005,
      uuid: 'facade01-0005-4005-8005-000000000005',
      created_at: '2026-07-07 10:04:00',
      page_type: 'rsvp_response',
      page_id: null,
    });
    expect((await ingestSubmissions(env)).created).toBe(1);

    // saveSetting stamps updated_at, so an old stamp that survives proves no write.
    await env.DB.prepare("UPDATE settings SET updated_at = '2000-01-01 00:00:00' WHERE key = ?").bind(CURSOR_KEY).run();
    for (let tick = 0; tick < 3; tick += 1) {
      expect(await ingestSubmissions(env)).toEqual({ scanned: 0, created: 0, more: false });
    }
    const row = await env.DB.prepare('SELECT updated_at FROM settings WHERE key = ?').bind(CURSOR_KEY).first<{ updated_at: string }>();
    expect(row?.updated_at).toBe('2000-01-01 00:00:00');
  });

  it('keeps the pass time when a new row arrives, so the daily re-scan still comes', async () => {
    await seedLiveSubmission({
      id: -100006,
      uuid: 'facade01-0006-4006-8006-000000000006',
      created_at: '2026-07-07 10:05:00',
      page_type: 'rsvp_response',
      page_id: null,
    });
    await ingestSubmissions(env);
    await agePass();
    const aged = await cursor();

    await seedLiveSubmission({
      id: -100007,
      uuid: 'facade01-0007-4007-8007-000000000007',
      created_at: '2026-07-07 10:06:00',
      page_type: 'rsvp_response',
      page_id: null,
    });
    expect((await ingestSubmissions(env)).created).toBe(1);
    expect((await cursor()).passed_at).toBe(aged.passed_at);
    expect((await ingestSubmissions(env)).more).toBe(true); // re-scan restarts on schedule
  });

  it('caps creates per run and resumes from the cursor', async () => {
    for (let index = 0; index < 10; index += 1) {
      await seedLiveSubmission({
        id: -(100100 + index),
        uuid: `facade01-1000-4000-8000-0000000001${String(index).padStart(2, '0')}`,
        created_at: '2026-07-07 11:00:00', // identical timestamps — cursor falls back to uuid order
        page_type: 'rsvp_response',
        page_id: null,
      });
    }

    const first = await ingestSubmissions(env);
    expect(first.created).toBe(8);
    expect(first.more).toBe(true);

    const second = await ingestSubmissions(env);
    expect(second.created).toBe(2);

    const drafts = await env.DB.prepare("SELECT COUNT(*) AS n FROM pages WHERE page_type = 'rsvp_response'")
      .first<{ n: number }>();
    expect(drafts?.n).toBe(10);
  });
});

describe('submission types and parents', () => {
  const setTypes = (...types: string[]) => env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('submissions.types', ?)")
    .bind(JSON.stringify(types)).run();
  const draftOf = (uuid: string) => env.DB.prepare('SELECT id, page_id, parent_uuid FROM pages WHERE uuid = ?')
    .bind(uuid).first<{ id: number; page_id: number | null; parent_uuid: string | null }>();
  const PARENT = 'facade01-2000-4000-8000-000000000001';
  const CHILD = 'facade01-2000-4000-8000-000000000002';

  it('imports a positive row only when its type is a submission type', async () => {
    await seedLiveSubmission({ id: 880001, uuid: PARENT, created_at: '2026-07-08 10:00:00', page_type: 'survey_answer', page_id: null });
    expect(await ingestSubmissions(env)).toEqual({ scanned: 0, created: 0, more: false });

    await setTypes('survey_answer');
    expect((await ingestSubmissions(env)).created).toBe(1);
  });

  it('scans older rows again when a type is added', async () => {
    await setTypes('rsvp_response');
    await seedLiveSubmission({ id: 880001, uuid: PARENT, created_at: '2026-07-08 10:00:00', page_type: 'survey_answer', page_id: null });
    await seedLiveSubmission({ id: 880002, uuid: CHILD, created_at: '2026-07-08 11:00:00', page_type: 'rsvp_response', page_id: null });
    expect((await ingestSubmissions(env)).created).toBe(1);
    expect(await draftOf(PARENT)).toBeNull();

    await setTypes('rsvp_response', 'survey_answer');
    expect((await ingestSubmissions(env)).created).toBe(1);
    expect(await draftOf(PARENT)).not.toBeNull();
  });

  it('finds the parent by uuid when its id means another page here', async () => {
    // The published parent has the id of an unrelated draft.
    await seedDraftPage(GUEST_ID, 'guest');
    await seedDraftPage(EVENT_ID, 'event', PARENT);
    await seedLiveSubmission({ id: GUEST_ID, uuid: PARENT, created_at: '2026-07-08 09:00:00', page_type: 'event', page_id: null });
    await seedLiveSubmission({ id: -100200, uuid: CHILD, created_at: '2026-07-08 10:00:00', page_type: 'survey_answer', page_id: GUEST_ID });
    expect((await ingestSubmissions(env)).created).toBe(1);
    expect(await draftOf(CHILD)).toMatchObject({ page_id: EVENT_ID, parent_uuid: PARENT });
  });

  it('links a child that is imported before its parent', async () => {
    await seedLiveSubmission({ id: -100202, uuid: CHILD, created_at: '2026-07-08 10:00:00', page_type: 'survey_answer', page_id: -100201 });
    await seedLiveSubmission({ id: -100201, uuid: PARENT, created_at: '2026-07-08 11:00:00', page_type: 'survey_answer', page_id: null });
    expect((await ingestSubmissions(env)).created).toBe(2);
    expect(await draftOf(CHILD)).toMatchObject({ page_id: (await draftOf(PARENT))!.id, parent_uuid: PARENT });
  });

  it('remembers the uuid of a parent that is not here yet', async () => {
    await seedLiveSubmission({ id: GUEST_ID, uuid: PARENT, created_at: '2026-07-08 09:00:00', page_type: 'event', page_id: null });
    await seedLiveSubmission({ id: -100202, uuid: CHILD, created_at: '2026-07-08 10:00:00', page_type: 'survey_answer', page_id: GUEST_ID });
    expect((await ingestSubmissions(env)).created).toBe(1);
    expect(await draftOf(CHILD)).toMatchObject({ page_id: null, parent_uuid: PARENT });

    await seedDraftPage(EVENT_ID, 'event', PARENT);
    expect(await draftOf(CHILD)).toMatchObject({ page_id: EVENT_ID, parent_uuid: PARENT });
  });

  it('never publishes a page of a submission type, whoever made it', async () => {
    await setTypes('survey_answer');
    await seedDraftPage(GUEST_ID, 'survey_answer', CHILD);
    expect(await publishPageToTargets(env, GUEST_ID)).toMatchObject({ refused: true, refusedReason: 'submission' });
    expect(await env.PUBLISHED_DB.prepare('SELECT 1 FROM pages WHERE uuid = ?').bind(CHILD).first()).toBeNull();
  });
});

describe('publish path refuses submission mirrors', () => {
  it('does not publish a submission mirror of an arbitrary page type', async () => {
    await seedLiveSubmission({
      id: -100201,
      uuid: 'facade01-0201-4201-8201-000000000201',
      created_at: '2026-07-07 12:00:00',
      page_type: 'contact_request',
      page_id: null,
      lect: { _type: 'contact_request', status: 'new' },
    });
    await ingestSubmissions(env);
    const draft = await env.DB.prepare('SELECT id FROM pages WHERE uuid = ?')
      .bind('facade01-0201-4201-8201-000000000201')
      .first<{ id: number }>();

    const outcome = await publishPageToTargets(env, draft!.id);
    expect(outcome?.refused).toBe(true);
    expect(outcome?.targets).toEqual([]);

    // The original live row is untouched.
    const live = await env.PUBLISHED_DB.prepare('SELECT id, lect FROM pages WHERE uuid = ?')
      .bind('facade01-0201-4201-8201-000000000201')
      .first<{ id: number; lect: string }>();
    expect(live?.id).toBe(-100201);
    expect(JSON.parse(live!.lect).status).toBe('new');
  });

  it('does not unpublish the live source when the submission marker is passed', async () => {
    await seedLiveSubmission({
      id: -100202,
      uuid: 'facade01-0202-4202-8202-000000000202',
      created_at: '2026-07-07 12:01:00',
      page_type: 'rsvp_registration',
      page_id: null,
    });

    const outcome = await unpublishPageFromTargets(env, 'facade01-0202-4202-8202-000000000202', true);
    expect(outcome.refused).toBe(true);

    const live = await env.PUBLISHED_DB.prepare('SELECT id FROM pages WHERE uuid = ?')
      .bind('facade01-0202-4202-8202-000000000202')
      .first<{ id: number }>();
    expect(live?.id).toBe(-100202);
  });

  it('publishing and unpublishing an ordinary page leaves submission rows alone', async () => {
    await seedLiveSubmission({
      id: -100203,
      uuid: 'facade01-0203-4203-8203-000000000203',
      created_at: '2026-07-07 12:02:00',
      page_type: 'rsvp_response',
      page_id: null,
    });
    await seedDraftPage(EVENT_ID, 'event', 'facade01-aaaa-4aaa-8aaa-00000000aaaa');

    const published = await publishPageToTargets(env, EVENT_ID);
    expect(published?.refused).toBeUndefined();
    await unpublishPageFromTargets(env, 'facade01-aaaa-4aaa-8aaa-00000000aaaa', false);

    const live = await env.PUBLISHED_DB.prepare('SELECT id FROM pages WHERE uuid = ?')
      .bind('facade01-0203-4203-8203-000000000203')
      .first<{ id: number }>();
    expect(live?.id).toBe(-100203);
  });
});

describe('submission ingestion evidence', () => {
  it.each([
    ['an ignored source read', "BEFORE INSERT ON audit_events WHEN NEW.action='submission.ingest-read' BEGIN SELECT RAISE(IGNORE); END"],
    ['an ignored initial version', 'BEFORE INSERT ON page_versions BEGIN SELECT RAISE(IGNORE); END'],
    ['an ignored cursor write', "BEFORE INSERT ON settings WHEN NEW.key='submissions.ingest.cursor' BEGIN SELECT RAISE(IGNORE); END"],
    ['a rewritten earlier receipt', "AFTER INSERT ON audit_events WHEN NEW.action='submission.ingest.batch' BEGIN UPDATE audit_events SET outcome='denied' WHERE action='submission.ingest'; END"],
    ['a missing inherited floor', 'BEFORE INSERT ON page_sensitivity_floors BEGIN SELECT RAISE(IGNORE); END'],
    ['a concurrent erasure recorded by a write trigger', "AFTER INSERT ON audit_events WHEN NEW.action='submission.ingest' BEGIN INSERT INTO submission_erasures(uuid) VALUES (NEW.target_id); END"],
  ])('rolls back the local ingest when it observes %s', async (_failure, trigger) => {
    const uuid = 'facade01-ingest-evidence-fault';
    await seedLiveSubmission({ id: -77101, uuid, created_at: '2026-07-07 12:00:00', page_type: 'incoming', page_id: null });
    await env.PUBLISHED_DB.prepare("INSERT INTO tags(id,name,slug,taxonomy_slug) VALUES (77103,'Private diagnosis','ingest-diagnosis','ingest-clinical')").run();
    await env.PUBLISHED_DB.prepare('INSERT INTO page_tags(page_id,tag_id) VALUES (-77101,77103)').run();
    await env.DB.prepare("INSERT INTO data_classes(container_kind,container_key,class) VALUES ('taxonomy','ingest-clinical','phi')").run();
    await env.DB.prepare(`CREATE TRIGGER ingest_evidence_fault ${trigger}`).run();
    try {
      await expect(ingestSubmissions(env)).rejects.toThrow();
      expect(await env.DB.prepare('SELECT id FROM pages WHERE uuid=?').bind(uuid).first()).toBeNull();
      expect(await env.DB.prepare('SELECT level FROM page_sensitivity_floors WHERE uuid=?').bind(uuid).first()).toBeNull();
      expect(await env.DB.prepare('SELECT value FROM settings WHERE key=?').bind(CURSOR_KEY).first()).toBeNull();
      expect(await env.DB.prepare(`SELECT event_id FROM audit_events
        WHERE (action='submission.ingest' AND target_id=?1)
          OR (action='submission.ingest.batch' AND ?1 IN (SELECT value FROM json_each(detail,'$.created_uuids')))`).bind(uuid).first()).toBeNull();
      expect(await env.PUBLISHED_DB.prepare('SELECT uuid FROM pages WHERE uuid=?').bind(uuid).first()).toEqual({ uuid });
    } finally {
      await env.DB.prepare('DROP TRIGGER ingest_evidence_fault').run();
      await env.PUBLISHED_DB.prepare('DELETE FROM page_tags WHERE page_id=-77101').run();
      await env.PUBLISHED_DB.prepare('DELETE FROM tags WHERE id=77103').run();
      await env.DB.prepare("DELETE FROM data_classes WHERE container_kind='taxonomy' AND container_key='ingest-clinical'").run();
    }
  });
});

it('keeps the mirror, version and cursor after a lost batch acknowledgment', async () => {
  const uuid = 'facade01-ingest-lost-ack';
  await registerHookPlugin();
  await seedLiveSubmission({ id: -77102, uuid, created_at: '2026-07-07 12:00:00', page_type: 'incoming', page_id: null });
  const DB = new Proxy(env.DB, {
    get(target, key) {
      if (key === 'batch') return async (statements: D1PreparedStatement[]) => {
        const results = await target.batch(statements);
        if (await target.prepare("SELECT event_id FROM audit_events WHERE action='submission.ingest' AND target_id=?").bind(uuid).first()) {
          throw new Error('Lost batch acknowledgment');
        }
        return results;
      };
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  await expect(ingestSubmissions({ ...env, DB })).rejects.toThrow('Lost batch acknowledgment');
  const draft = await env.DB.prepare('SELECT id FROM pages WHERE uuid=?').bind(uuid).first<{ id: number }>();
  expect(await isSubmissionMirror(env, draft!.id)).toBe(true);
  expect((await cursor()).uuid).toBe(uuid);
  expect(await ingestSubmissions(env)).toEqual({ scanned: 0, created: 0, more: false });
  expect(hookCalls).toEqual([]);
});

it('verifies large submissions without serializing their bodies into a batch manifest', async () => {
  const uuid = 'facade01-ingest-large';
  const lect = { message: 'x'.repeat(1_010_000) };
  await seedLiveSubmission({ id: -77104, uuid, created_at: '2026-07-07 12:00:00', page_type: 'incoming', page_id: null, lect });
  expect((await ingestSubmissions(env)).created).toBe(1);
  expect(await env.DB.prepare('SELECT length(lect) AS bytes FROM pages WHERE uuid=?').bind(uuid).first())
    .toEqual({ bytes: JSON.stringify(lect).length });
});
