// Generate a standalone workerd config (config.capnp) for self-hosting the CMS.
// This only builds: Node and Miniflare run while generating, then exit;
// scripts/workerd.sh serves config.capnp on plain workerd.
//
//   node scripts/build-workerd.mjs               build and bundle, then write config.capnp
//   node scripts/build-workerd.mjs --no-bundle   write config.capnp from the last bundle
//
// Bindings and vars come from wrangler.toml, secrets from .dev.vars, and HOST /
// PORT (default 127.0.0.1:8787) / CRON_PORT (default 8788) / RESIZE_PORT /
// LOCAL_PLUGIN_ROUTES / PLUGIN_VIEWS_DIR from .env; variables already set in the
// shell win. State lives in .wrangler/state/v3, shared with `npm run dev`. The
// config embeds secrets and absolute paths: regenerate it after changing any.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { unstable_getMiniflareWorkerOptions, unstable_readConfig } from "wrangler";
import { localPluginViewsOptions } from '../tools/local-plugin-views.mjs';
import { localAuditBucketOptions } from '../tools/local-audit-bucket.mjs';

// Paths below are relative to the repo root, wherever this is run from.
process.chdir(fileURLToPath(new URL("..", import.meta.url)));
try { process.loadEnvFile(".env"); } catch (error) {
  if (error.code !== "ENOENT") throw error;
}
const args = new Set(process.argv.slice(2));
for (const arg of args) {
  if (arg !== "--no-bundle") throw new Error(`Unknown argument: ${arg}`);
}
const host = process.env.HOST ?? "127.0.0.1";
const port = Number(process.env.PORT ?? 8787);
const cronPort = Number(process.env.CRON_PORT ?? 8788);
if (![port, cronPort].every((n) => Number.isInteger(n) && n > 0 && n < 65536) || port === cronPort) {
  throw new Error("PORT and CRON_PORT must be different ports between 1 and 65535.");
}
const configPath = resolve("config.capnp");
const bundle = "dist/worker/index.js";
// `wrangler deploy --dry-run` runs the [build] command (npm run build) and then
// bundles src/index.ts the same way a deploy would, without uploading anything.
if (!args.has("--no-bundle")) {
  execFileSync("node_modules/.bin/wrangler", ["deploy", "--dry-run", "--outdir", "dist/worker", "--config", "wrangler.toml"], { stdio: "inherit" });
}
if (!existsSync(bundle)) throw new Error(`No ${bundle}. Run node scripts/build-workerd.mjs without --no-bundle first.`);
const config = unstable_readConfig({ config: "wrangler.toml" });
const { workerOptions } = unstable_getMiniflareWorkerOptions("wrangler.toml");
const localViews = localPluginViewsOptions();
workerOptions.serviceBindings = { ...workerOptions.serviceBindings, ...localViews.serviceBindings };
workerOptions.bindings = { ...workerOptions.bindings, ...localViews.bindings };
const { MAX_UPLOAD_MB, MAX_IMPORT_CHANGES, FLAT_KEY_SWEEP, SECURITY_TXT_CONTACT, SECURITY_TXT_EXPIRES } = process.env;
for (const [key, value] of Object.entries({ MAX_UPLOAD_MB, MAX_IMPORT_CHANGES, FLAT_KEY_SWEEP, SECURITY_TXT_CONTACT, SECURITY_TXT_EXPIRES })) {
  if (value !== undefined) workerOptions.bindings[key] = value;
}
workerOptions.r2Buckets = { ...workerOptions.r2Buckets, ...localAuditBucketOptions().r2Buckets };

const canonical = (workerOptions.bindings?.CANONICAL_ORIGIN ?? "").trim().replace(/\/$/, "");
const loopback = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const publicOrigin = canonical && !loopback.has(new URL(canonical).hostname) ? canonical : "";
if (publicOrigin && new URL(publicOrigin).protocol !== "https:") throw new Error("Public CANONICAL_ORIGIN must use https.");
if (publicOrigin && !loopback.has(host)) console.warn("Restrict this port to your reverse proxy; it must set CF-Connecting-IP.");

// Ask the installed Miniflare to assemble its binding implementations. Its
// debug export contains the Worker sources, extensions and disk service paths.
// Replace Node-backed assets/Images before assembly, and discard the dev entry.
delete workerOptions.assets;
delete workerOptions.images;
workerOptions.serviceBindings = {
  ...workerOptions.serviceBindings,
  VIEWS: { disk: { path: resolve("dist/views") } },
};
const temp = mkdtempSync(join(tmpdir(), "cms-workerd-"));
const debugPath = join(temp, "config.json");
const previousDebug = process.env.MINIFLARE_WORKERD_CONFIG_DEBUG;
process.env.MINIFLARE_WORKERD_CONFIG_DEBUG = debugPath;
let assembled;
const mf = new Miniflare(convertV4MiniflareOptions({
  workers: [{ ...workerOptions, name: config.name, modules: [{ type: "ESModule", path: bundle }] }],
  host: "127.0.0.1", port: 0, cf: false,
  resourcePersistencePath: resolve(".wrangler/state/v3"),
}));
try {
  await mf.ready;
  assembled = JSON.parse(readFileSync(debugPath, "utf8"));
} finally {
  await mf.dispose();
  if (previousDebug === undefined) delete process.env.MINIFLARE_WORKERD_CONFIG_DEBUG;
  else process.env.MINIFLARE_WORKERD_CONFIG_DEBUG = previousDebug;
  rmSync(temp, { recursive: true, force: true });
}
const cms = `core:user:${config.name}`;
const worker = (source, bindings) => ({
  compatibilityDate: config.compatibility_date,
  compatibilityFlags: ["service_binding_extra_handlers"],
  modules: [{ name: "main.js", esModule: source }], bindings,
});
const services = new Map(assembled.services.map((service) => [service.name, service]));
if (!services.has(cms)) throw new Error("Installed Miniflare changed its service naming; cannot export safely.");
const views = services.get(cms).worker.bindings.find((binding) => binding.name === "VIEWS");
if (!views?.service || !services.get(views.service.name)?.disk) throw new Error("Expected a disk-backed VIEWS binding.");
const diskName = views.service.name;
views.service = { name: "cms:views" };
services.set("cms:views", { name: "cms:views", worker: worker(`
export default { async fetch(request, env) {
  const response = await env.FILES.fetch(request);
  const headers = new Headers(response.headers);
  const path = new URL(request.url).pathname;
  const types = { css: "text/css", js: "text/javascript", json: "application/json", liquid: "text/plain", svg: "image/svg+xml" };
  const type = types[path.split(".").pop()];
  if (type) headers.set("Content-Type", type + "; charset=utf-8");
  return new Response(response.body, { status: response.status, headers });
} };`, [{ name: "FILES", service: { name: diskName } }]) });
// There is no Images binding here (Miniflare's runs on sharp in Node). With
// RESIZE_PORT set, bind IMAGE_RESIZER to docker/resize.mjs on that port so
// media previews are still resized; without it they fall back to originals.
const resizePort = Number(process.env.RESIZE_PORT ?? 0);
if (resizePort) {
  if (!Number.isInteger(resizePort) || resizePort < 1 || resizePort > 65535 || [port, cronPort].includes(resizePort)) {
    throw new Error("RESIZE_PORT must be a free port between 1 and 65535.");
  }
  services.set("cms:resizer", { name: "cms:resizer", external: { address: `127.0.0.1:${resizePort}`, http: {} } });
  services.get(cms).worker.bindings.push({ name: "IMAGE_RESIZER", service: { name: "cms:resizer" } });
}
services.set("cms:http", { name: "cms:http", worker: worker(`
export default { fetch(request, env) {
  const origin = ${JSON.stringify(publicOrigin)};
  if (origin) {
    const url = new URL(request.url), target = new URL(origin);
    // Replace the whole origin: assigning url.host keeps the request's own
    // port, so a client that sent "Host: 127.0.0.1:8787" got a non-canonical
    // origin and a 308 redirect.
    request = new Request(new URL(url.pathname + url.search, target.origin), request);
    request.headers.set("Host", target.host);
  }
  return env.CMS.fetch(request);
} };`, [{ name: "CMS", service: { name: cms } }]) });
services.set("cms:cron", { name: "cms:cron", worker: worker(`
export default { async fetch(request, env) {
  if (request.method !== "POST") return new Response("POST required", { status: 405 });
  for (const cron of ${JSON.stringify(workerOptions.cronTriggers ?? [])}) {
    await env.CMS.scheduled({ cron, scheduledTime: Date.now() });
  }
  return new Response("Scheduled jobs completed\\n");
} };`, [{ name: "CMS", service: { name: cms } }]) });

// LOCAL_PLUGIN_ROUTES="localhost:8790=host.docker.internal:8790,...": a plugin
// registered as http://localhost:<port> is served by a process on this host.
// Only those exact http origins go to the given address; everything else still
// takes the public-only "internet" network below.
const localRoutes = {};
for (const entry of (process.env.LOCAL_PLUGIN_ROUTES ?? "").split(",").map((item) => item.trim()).filter(Boolean)) {
  const [from, to, extra] = entry.split("=");
  if (extra !== undefined || !/^localhost:\d{1,5}$/.test(from) || !/^[A-Za-z0-9.-]+:\d{1,5}$/.test(to ?? "")) {
    throw new Error(`LOCAL_PLUGIN_ROUTES entry "${entry}" must be localhost:<port>=<host>:<port>.`);
  }
  const name = `cms:local-plugin:${Object.keys(localRoutes).length}`;
  services.set(name, { name, external: { address: to, http: {} } });
  localRoutes[from] = name;
}
const outbound = Object.keys(localRoutes).length ? "cms:outbound" : "internet";
if (outbound === "cms:outbound") {
  services.set(outbound, { name: outbound, worker: worker(`
export default { fetch(request, env) {
  const url = new URL(request.url);
  const route = url.protocol === "http:" ? ${JSON.stringify(localRoutes)}[url.host] : undefined;
  return (route ? env[route] : env.INTERNET).fetch(request);
} };`, [{ name: "INTERNET", service: { name: "internet" } },
    ...Object.values(localRoutes).map((name) => ({ name, service: { name } }))]) });
}

// Keep only the services reachable from the standalone sockets. Optional
// loopback bindings are for Miniflare logging/pretty errors, not storage I/O.
for (const service of services.values()) {
  if (!service.worker) continue;
  service.worker.bindings = (service.worker.bindings ?? []).filter((binding) => binding.service?.name !== "loopback");
  if (service.worker.globalOutbound?.name === "outbound:0") service.worker.globalOutbound = { name: outbound };
  // The debug JSON omits the inMemory Void union member; spell it out below.
  if (service.worker.durableObjectStorage && !Object.keys(service.worker.durableObjectStorage).length) {
    service.worker.durableObjectStorage = { inMemory: null };
  }
}
const selected = new Map();
function visit(name) {
  if (selected.has(name)) return;
  const service = services.get(name);
  if (!service) throw new Error(`Missing standalone service: ${name}`);
  selected.set(name, service);
  function references(value, key) {
    if (typeof value === "string" && ["serviceName", "localDisk"].includes(key)) visit(value);
    else if (Array.isArray(value)) value.forEach((item) => references(item));
    else if (value && typeof value === "object") {
      if (value.name && services.has(value.name)) visit(value.name);
      for (const [childKey, child] of Object.entries(value)) if (childKey !== "name") references(child, childKey);
    }
  }
  references(service.worker);
}
visit("cms:http"); visit("cms:cron");
// A.8.20: outbound traffic reaches public addresses only. This is workerd's
// built-in default, spelled out so it is reviewed and cannot drift: LAN,
// loopback and cloud-metadata addresses stay unreachable from the CMS whatever
// a plugin or provider hostname resolves to (DNS rebinding included). Local
// services (resizer, plugin views) are bound explicitly, not through it.
selected.set("internet", { name: "internet", network: { allow: ["public"], tlsOptions: { trustBrowserCas: true } } });
function capnp(value) {
  if (value === null) return "void";
  if (Array.isArray(value)) return `[${value.map(capnp).join(",\n")}]`;
  if (typeof value === "object") return `(${Object.entries(value).map(([key, item]) => `${key} = ${capnp(item)}`).join(",\n")})`;
  // Cap'n Proto text strings take \xXX escapes but not \uXXXX, which
  // JSON.stringify emits for control characters (the bundle has a few in
  // regexes). Rewrite only escapes that are not themselves escaped backslashes.
  return JSON.stringify(value).replace(/(?<!\\)((?:\\\\)*)\\u00([0-9a-fA-F]{2})/g, "$1\\x$2");
}
const output = {
  services: [...selected.values()], extensions: assembled.extensions,
  sockets: [
    { name: "http", address: `${host}:${port}`, http: {}, service: { name: "cms:http" } },
    { name: "cron", address: `127.0.0.1:${cronPort}`, http: {}, service: { name: "cms:cron" } },
  ],
};
// Write secrets to a private file on the same filesystem, then replace the
// destination atomically. An existing symlink is replaced without following it.
const configTemp = mkdtempSync(join(dirname(configPath), ".cms-workerd-"));
try {
  const stagedConfig = join(configTemp, "config.capnp");
  writeFileSync(stagedConfig, `# Generated by scripts/build-workerd.mjs; contains local secrets.\nusing Workerd = import "/workerd/workerd.capnp";\nconst config :Workerd.Config = ${capnp(output)};\n`, { flag: "wx", mode: 0o600 });
  renameSync(stagedConfig, configPath);
} finally {
  rmSync(configTemp, { recursive: true, force: true });
}
console.log(`Generated ${configPath}. Run: scripts/workerd.sh (or node_modules/.bin/workerd serve --experimental config.capnp)`);
console.log(`It serves on ${host}:${port}${publicOrigin ? ` as ${publicOrigin}` : ""}; cron socket POST http://127.0.0.1:${cronPort}/. ${resizePort
  ? `Media previews are resized by the IMAGE_RESIZER service on 127.0.0.1:${resizePort}.`
  : "Images transforms are disabled."}`);
