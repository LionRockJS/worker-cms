// Used by scripts/build-workerd.mjs, the standalone workerd config generator.
// AUDIT_BUCKET_NAME binds AUDIT_BUCKET to a local R2 bucket of that name, so a
// self-hosted CMS can turn on the audit archive from cms.env instead of editing
// the image's wrangler.toml. The bucket is kept under .wrangler/state/v3/r2
// like MEDIA_BUCKET, and takes precedence over a binding in wrangler.toml.
export function localAuditBucketOptions(environment = process.env) {
  const name = environment.AUDIT_BUCKET_NAME?.trim();
  if (!name) return {};
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(name)) {
    throw new Error('AUDIT_BUCKET_NAME must be an R2 bucket name: 3-63 lowercase letters, digits and hyphens.');
  }
  return { r2Buckets: { AUDIT_BUCKET: { id: name } } };
}
