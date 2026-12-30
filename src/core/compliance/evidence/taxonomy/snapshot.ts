import type { Tag, Taxonomy } from '../../../../types';
import { guard, json, type Row } from '../../../db/bounded-mutation';
import { abortIf } from '../../../db/transaction-guard';
import { recordTagReads, recordTaxonomyReads } from '../../audit/access-log';
import { classAtLevel, classFor, isClassLevel, strongestClass } from '../../classification/model';
import type { Binding, LoadedSource, SnapshotSource } from '../audited-mutation/contracts';

export const TAG_FIELDS=['id','uuid','created_at','updated_at','name','slug','weight','taxonomy_slug','parent_tag'] as const;
export const TAX_FIELDS=['id','uuid','created_at','updated_at','name','slug'] as const;
export const LINK_FIELDS=['id','uuid','page_id','tag_id','weight'] as const;
export type TagMetadata = Omit<Tag, 'lect'>;
interface TaxonomyScope {
  ids?: number[];
  uuid?: string;
  taxonomySlugs?: string[];
  childrenOf?: number;
}

async function loadTaxonomyScope({ c, policy, policyGuard }: Parameters<SnapshotSource<unknown>['load']>[0], scope: TaxonomyScope) {
  const where=`id IN (SELECT value FROM json_each(?)) OR uuid=? OR taxonomy_slug IN (SELECT value FROM json_each(?)) OR parent_tag=?`;
  const bindings:Binding[]=[json(scope.ids??[]),scope.uuid??'',json(scope.taxonomySlugs??[]),scope.childrenOf??null];
  const [,tags,presence]=await c.env.DB.batch([
    policyGuard(),
    c.env.DB.prepare(`SELECT ${TAG_FIELDS.join(',')} FROM tags WHERE ${where} ORDER BY id LIMIT 5001`).bind(...bindings),
    c.env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('trash_pages','trash_page_tags') ORDER BY name"),
  ]);
  const tagRows=tags.results as TagMetadata[];
  if(tagRows.length>5000)throw new Error('Taxonomy manifest requires review');
  const trash=presence.results.length===2;if(presence.results.length!==0&&!trash)throw new Error('Trash schema unavailable');
  const ids=tagRows.map(t=>t.id);
  const slugKeys=[...new Set([...(scope.taxonomySlugs??[]),...tagRows.map(t=>t.taxonomy_slug??'default')])];
  const pageIds = (table: string) => `SELECT page_id FROM ${table} WHERE tag_id IN (SELECT value FROM json_each(?))`;
  const relatedUuids = `SELECT uuid FROM pages WHERE id IN (${pageIds('page_tags')})` +
    (trash ? ` UNION SELECT uuid FROM trash_pages WHERE id IN (${pageIds('trash_page_tags')})` : '');
  const [,taxonomies,links,trashLinks,pages,trashPages,floors,retainedResult]=await c.env.DB.batch([
    policyGuard(),
    c.env.DB.prepare('SELECT * FROM taxonomies WHERE slug IN (SELECT value FROM json_each(?)) ORDER BY id LIMIT 5001').bind(json(slugKeys)),
    c.env.DB.prepare('SELECT id,uuid,page_id,tag_id,weight FROM page_tags WHERE tag_id IN (SELECT value FROM json_each(?)) ORDER BY id LIMIT 5001').bind(json(ids)),
    c.env.DB.prepare(trash?'SELECT id,uuid,page_id,tag_id,weight FROM trash_page_tags WHERE tag_id IN (SELECT value FROM json_each(?)) ORDER BY id LIMIT 5001':'SELECT id,uuid,page_id,tag_id,weight FROM page_tags WHERE 0').bind(...(trash?[json(ids)]:[])),
    c.env.DB.prepare(`SELECT id,uuid,page_type FROM pages WHERE id IN (${pageIds('page_tags')}) ORDER BY id LIMIT 5001`).bind(json(ids)),
    c.env.DB.prepare(trash?`SELECT id,uuid,page_type FROM trash_pages WHERE id IN (${pageIds('trash_page_tags')}) ORDER BY id LIMIT 5001`:'SELECT id,uuid,page_type FROM pages WHERE 0').bind(...(trash?[json(ids)]:[])),
    c.env.DB.prepare("SELECT container_key,level FROM data_class_floors WHERE container_kind='taxonomy' AND container_key IN (SELECT value FROM json_each(?)) ORDER BY container_key").bind(json(slugKeys)),
    c.env.DB.prepare(`SELECT uuid,level FROM page_sensitivity_floors WHERE uuid IN (${relatedUuids}) ORDER BY uuid`).bind(...(trash?[json(ids),json(ids)]:[json(ids)])),
  ]);
  if([taxonomies,links,trashLinks,pages,trashPages].some(r=>r.results.length>5000))throw new Error('Taxonomy manifest requires review');
  const taxRows=taxonomies.results as Taxonomy[];
  const pageRows=pages.results as Array<{id:number;uuid:string;page_type:string|null}>;
  const trashRows=trashPages.results as typeof pageRows;
  const uuids=[...new Set([...pageRows,...trashRows].map(p=>p.uuid))];
  const retained=retainedResult.results as Array<{uuid:string;level:number}>;
  if(retained.some(r=>!isClassLevel(r.level)))throw new Error('Taxonomy floor invalid');
  const classes=['tags','taxonomies','page_tags','pages',...(trash?['trash_page_tags','trash_pages']:[])].map(t=>classFor(policy,'table',t));
  for(const key of slugKeys)classes.push(classFor(policy,'taxonomy',key));
  for(const page of [...pageRows,...trashRows])classes.push(classFor(policy,'page_type',page.page_type??'default'));
  for(const floor of retained)classes.push(classAtLevel(floor.level)!);
  const dataClass=strongestClass(classes);
  // The runner flushes these buffered reads when it settles the request source.
  recordTagReads('tag.mutation-read', tagRows);
  recordTaxonomyReads('taxonomy.mutation-read', taxRows);
  const linkWhere='tag_id IN (SELECT value FROM json_each(?))';const linkBind=[json(ids)];
  const guards=[
    guard(c,'tags',TAG_FIELDS,tagRows,where,bindings),
    guard(c,'taxonomies',TAX_FIELDS,taxRows,'slug IN (SELECT value FROM json_each(?))',[json(slugKeys)]),
    guard(c,'page_tags',LINK_FIELDS,links.results,linkWhere,linkBind),
    guard(c,'pages',['id','uuid','page_type'],pageRows,'id IN (SELECT value FROM json_each(?))',[json(pageRows.map(p=>p.id))]),
    guard(c,'page_sensitivity_floors',['uuid','level'],retained,'uuid IN (SELECT value FROM json_each(?))',[json(uuids)]),
    abortIf(c.env,"(SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('trash_pages','trash_page_tags')) <> ?",[trash?2:0])];
  if(trash)guards.push(guard(c,'trash_page_tags',LINK_FIELDS,trashLinks.results,linkWhere,linkBind),
    guard(c,'trash_pages',['id','uuid','page_type'],trashRows,'id IN (SELECT value FROM json_each(?))',[json(trashRows.map(p=>p.id))]));
  const value={where,bindings,tagRows,taxRows,links:links.results as Row[],trashLinks:trashLinks.results as Row[],trash,
    dataClass,retained,uuids,pageRows,trashRows,slugKeys,floors:floors.results as Array<{container_key:string;level:number}>,linkWhere,linkBind};
  return { value, classify:dataClass==='none'?[]:[dataClass], readMode:'request', reads:[], guards:()=>guards } satisfies LoadedSource<typeof value>;
}

export type TaxonomySnapshot = Awaited<ReturnType<typeof loadTaxonomyScope>>['value'];

export function taxonomySource(scope: TaxonomyScope): SnapshotSource<TaxonomySnapshot> {
  return { load: context => loadTaxonomyScope(context, scope) };
}
