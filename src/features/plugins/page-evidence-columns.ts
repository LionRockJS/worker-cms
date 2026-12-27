// Snapshot and guard columns in fingerprint order. New links have no id yet,
// so page-create-evidence keeps its own projection.
export const PAGE = ['id','uuid','created_at','updated_at','name','slug','weight','start','end','timezone','page_type','lect','page_id','creator','editors'];
export const TAG = ['id','uuid','taxonomy_slug'];
export const APPROVAL = ['id','created_at','updated_at','plugin_id','page_type','access','approved_by'];
export const FLOOR = ['uuid','level'];
export const LINK = ['id','uuid','created_at','updated_at','page_id','tag_id','weight'];
