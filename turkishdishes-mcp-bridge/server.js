import express from 'express';
import { readFileSync } from 'node:fs';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

const PORT = Number(process.env.PORT ?? 3000);
const API_BASE = 'https://saglik-seo-api-1.onrender.com';
const AUTH0_ISSUER = 'https://dev-r38bhp2ua51avnhr.us.auth0.com/';
const RESOURCE = 'https://turkishdishes-seo-mcp-bridge.onrender.com';
const RESOURCE_METADATA = RESOURCE + '/.well-known/oauth-protected-resource/mcp';
const ALLOWED_SUB = process.env.AUTH0_ALLOWED_SUB;
if (!ALLOWED_SUB || !ALLOWED_SUB.trim()) throw new Error('Set AUTH0_ALLOWED_SUB before OAuth deployment');
const JWKS = createRemoteJWKSet(new URL(AUTH0_ISSUER + '.well-known/jwks.json'));
const AUTHORIZATION_SERVER = AUTH0_ISSUER.slice(0, -1);
const SITE = 'https://turkishdishes.net/';
const SITEMAP = 'https://turkishdishes.net/sitemap_index.xml';

function sitePage(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || !['turkishdishes.net', 'www.turkishdishes.net'].includes(url.hostname) || url.username || url.password) {
    throw new Error('Only TurkishDishes HTTPS URLs are permitted');
  }
  return url.toString();
}

const app = express();
app.disable('x-powered-by');
// Safe MCP diagnostics: never log Authorization headers, tokens, or request bodies.
app.use('/mcp', (req, res, next) => {
  const started = Date.now();
  res.on('finish', () => console.info('mcp_request', JSON.stringify({ method: req.method, status: res.statusCode, elapsedMs: Date.now() - started })));
  next();
});
app.use(express.json({ limit: '32kb' }));

app.get('/.well-known/oauth-protected-resource/mcp', (_req, res) => {
  res.json({
    resource: RESOURCE,
    authorization_servers: [AUTHORIZATION_SERVER],
    scopes_supported: ['read:seo'],
    bearer_methods_supported: ['header']
  });
});
app.get('/.well-known/oauth-protected-resource', (_req, res) => {
  res.json({
    resource: RESOURCE,
    authorization_servers: [AUTHORIZATION_SERVER],
    scopes_supported: ['read:seo'],
    bearer_methods_supported: ['header']
  });
});

function rejectOAuth(res, status, error, description) {
  const challenge = [
    'Bearer realm="TurkishDishes SEO"',
    'resource_metadata="' + RESOURCE_METADATA + '"',
    'error="' + error + '"',
    'error_description="' + description + '"'
  ].join(', ');
  return res.status(status).set('WWW-Authenticate', challenge).json({ error, error_description: description });
}
async function requireAuth(req, res, next) {
  const auth = req.get('authorization') || '';
  if (!auth.startsWith('Bearer ')) { console.warn('mcp_auth', 'missing_bearer'); return rejectOAuth(res, 401, 'invalid_token', 'Access token required'); }
  try {
    const { payload } = await jwtVerify(auth.slice(7), JWKS, {
      issuer: AUTH0_ISSUER, audience: RESOURCE, algorithms: ['RS256'],
      clockTolerance: 30
    });
    if (typeof payload.sub !== 'string' || payload.sub !== ALLOWED_SUB) {
      console.warn('mcp_auth', 'subject_not_allowed');
      return rejectOAuth(res, 403, 'insufficient_scope', 'Account not authorized');
    }
    const scopes = String(payload.scope || '').split(/\s+/);
    if (!scopes.includes('read:seo')) {
      console.warn('mcp_auth', 'scope_missing');
      return rejectOAuth(res, 403, 'insufficient_scope', 'read:seo permission required');
    }
    console.info('mcp_auth', 'ok');
    req.auth = { subject: payload.sub, scopes };
    return next();
  } catch (err) {
    console.warn('mcp_auth', 'jwt_invalid', err?.code || 'unknown');
    return rejectOAuth(res, 401, 'invalid_token', 'Invalid or expired access token');
  }
}

// Volatile read-only cache: never persist OAuth tokens, GSC payloads, or site data to disk.
// Cached data is explicitly marked. On a transient upstream failure, stale results are
// returned only within the bounded stale window and NEVER described as live/current.
const RESPONSE_CACHE = new Map();
const IN_FLIGHT = new Map();
const BACKOFF_UNTIL = new Map();
const TTL_MS = {
  '/sitemap-urls': 30 * 60_000,
  '/project-context': 10 * 60_000,
  '/internal-link-suggestions-v2': 15 * 60_000,
  '/article-engine': 5 * 60_000,
  '/revision-analysis': 5 * 60_000,
  '/site-summary': 5 * 60_000
};
const STALE_WINDOW_MS = 6 * 60 * 60_000;
const RATE_LIMIT_COOLDOWN_MS = 2 * 60_000;
const MAX_CACHE_ENTRIES = 80;

function cacheKey(path, payload) {
  return JSON.stringify([path, payload]);
}
function withCacheMetadata(data, cachedAt, status, cause) {
  return {
    ...data,
    _bridgeCache: {
      status,
      fetchedAt: new Date(cachedAt).toISOString(),
      ageSeconds: Math.max(0, Math.floor((Date.now() - cachedAt) / 1000)),
      ...(cause ? { warning: cause } : {})
    }
  };
}
function trimCache() {
  while (RESPONSE_CACHE.size > MAX_CACHE_ENTRIES) {
    RESPONSE_CACHE.delete(RESPONSE_CACHE.keys().next().value);
  }
}
function fromCache(entry, status, warning) {
  return withCacheMetadata(entry.data, entry.cachedAt, status, warning);
}
async function upstream(path, payload) {
  const key = cacheKey(path, payload);
  const now = Date.now();
  const entry = RESPONSE_CACHE.get(key);
  const ttl = TTL_MS[path] ?? 5 * 60_000;
  if (entry && now - entry.cachedAt < ttl) return fromCache(entry, 'fresh_cache');
  if (IN_FLIGHT.has(key)) return IN_FLIGHT.get(key);

  const task = (async () => {
    const cached = RESPONSE_CACHE.get(key);
    const blockedUntil = BACKOFF_UNTIL.get(path) ?? 0;
    if (Date.now() < blockedUntil) {
      if (cached && Date.now() - cached.cachedAt < STALE_WINDOW_MS) {
        return fromCache(cached, 'stale', 'Upstream HTTP 429 cooldown: not current; revalidation required before publication');
      }
      throw new Error('Upstream HTTP 429 cooldown active; no verified current data available');
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 45_000);
    try {
      const result = await fetch(API_BASE + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal
      });
      if (!result.ok) {
        const retryAfter = result.headers.get('retry-after');
        console.warn('upstream_http_error', JSON.stringify({
          endpoint: path,
          status: result.status,
          retryAfter: retryAfter ? retryAfter.slice(0, 50) : null,
          contentType: (result.headers.get('content-type') || '').slice(0, 80),
          server: (result.headers.get('server') || '').slice(0, 60)
        }));
        if (result.status === 429) BACKOFF_UNTIL.set(path, Date.now() + RATE_LIMIT_COOLDOWN_MS);
        throw new Error('Upstream returned HTTP ' + result.status + (retryAfter ? ' (Retry-After: ' + retryAfter.slice(0, 50) + ')' : ''));
      }
      const data = await result.json();
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Unexpected upstream JSON shape');
      const fetchedAt = Date.now();
      RESPONSE_CACHE.set(key, { data, cachedAt: fetchedAt });
      trimCache();
      BACKOFF_UNTIL.delete(path);
      return withCacheMetadata(data, fetchedAt, 'live');
    } catch (error) {
      const fallback = RESPONSE_CACHE.get(key);
      if (fallback && Date.now() - fallback.cachedAt < STALE_WINDOW_MS) {
        console.warn('upstream_stale_fallback', JSON.stringify({ endpoint: path, ageSeconds: Math.floor((Date.now() - fallback.cachedAt) / 1000) }));
        return fromCache(fallback, 'stale', 'Upstream unavailable (' + String(error.message || error).slice(0, 90) + '); not current; revalidation required before publication');
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  })();
  IN_FLIGHT.set(key, task);
  try { return await task; } finally { IN_FLIGHT.delete(key); }
}

/*
 * Independent sitemap verification fallback:
 * The primary SEO API is ALWAYS attempted first. If it fails, a bounded,
 * recursive read of the public Rank Math XML sitemap is tried. This does
 * not replace GSC checks or imply that the main API has recovered.
 */
const SITEMAP_FETCH_TIMEOUT_MS = 12_000;
const MAX_SITEMAP_DOCUMENTS = 30;
const MAX_SITEMAP_URLS = 10_000;
function extractLocs(xml) {
  return [...xml.matchAll(/<loc(?:\s[^>]*)?>([^<]+)<\/loc>/gi)]
    .map(m => m[1].trim().replaceAll('&amp;', '&'));
}
async function directSitemapVerification(maxUrls = MAX_SITEMAP_URLS) {
  const queue = [SITEMAP];
  const visited = new Set();
  const pages = new Set();
  while (queue.length && visited.size < MAX_SITEMAP_DOCUMENTS && pages.size < Math.min(maxUrls, MAX_SITEMAP_URLS)) {
    const next = queue.shift();
    if (visited.has(next)) continue;
    visited.add(next);
    const u = new URL(next);
    if (u.protocol !== 'https:' || !['turkishdishes.net', 'www.turkishdishes.net'].includes(u.hostname)) throw new Error('Sitemap redirect URL outside permitted domain');
    const response = await fetch(next, { headers: { Accept: 'application/xml, text/xml' }, signal: AbortSignal.timeout(SITEMAP_FETCH_TIMEOUT_MS), redirect: 'manual' });
    if (!response.ok) throw new Error('Direct website sitemap HTTP ' + response.status);
    const xml = await response.text();
    if (xml.length > 6_000_000) throw new Error('Sitemap XML exceeds safe size limit');
    if (!/<(?:\w+:)?(?:sitemapindex|urlset)\b/i.test(xml)) throw new Error('Sitemap XML root invalid');
    const isIndex = /<(?:\w+:)?sitemapindex\b/i.test(xml);
    for (const loc of extractLocs(xml)) {
      const parsed = new URL(loc);
      if (parsed.protocol !== 'https:' || !['turkishdishes.net', 'www.turkishdishes.net'].includes(parsed.hostname) || parsed.username || parsed.password) continue;
      if (isIndex) {
        if (parsed.pathname.endsWith('.xml') && !visited.has(parsed.href)) queue.push(parsed.href);
      } else {
        pages.add(parsed.href);
        if (pages.size >= Math.min(maxUrls, MAX_SITEMAP_URLS)) break;
      }
    }
  }
  if (!pages.size) throw new Error('No independently verifiable sitemap URLs found');
  return {
    sitemapUrl: SITEMAP,
    domain: 'turkishdishes.net',
    count: pages.size,
    urls: [...pages].map(url => ({ url })),
    _bridgeCache: { status: 'live_direct_sitemap', fetchedAt: new Date().toISOString(), ageSeconds: 0, verificationSource: 'website_xml', warning: 'Main SEO API unavailable. Only sitemap URL membership verified directly; GSC and article-engine unavailable.' }
  };
}

function snapshotSitemapVerification(maxUrls = MAX_SITEMAP_URLS) {
  const snapshot = JSON.parse(readFileSync(new URL('./data/sitemap-snapshot.json', import.meta.url), 'utf8'));
  const capturedAt = new Date(snapshot.capturedAt);
  if (!Number.isFinite(capturedAt.getTime()) || snapshot.verificationSource !== 'website_xml' || !Array.isArray(snapshot.urls)) {
    throw new Error('Bundled sitemap snapshot is invalid');
  }
  const urls = [...new Set(snapshot.urls.filter(value => {
    try { return sitePage(value) === value; } catch { return false; }
  }))].slice(0, Math.min(maxUrls, MAX_SITEMAP_URLS));
  if (!urls.length) throw new Error('Bundled sitemap snapshot contains no valid URLs');
  return {
    sitemapUrl: SITEMAP, domain: 'turkishdishes.net', count: urls.length,
    urls: urls.map(url => ({ url })),
    _bridgeCache: {
      status: 'stale_snapshot',
      fetchedAt: capturedAt.toISOString(),
      ageSeconds: Math.max(0, Math.floor((Date.now() - capturedAt.getTime()) / 1000)),
      verificationSource: 'bundled_snapshot',
      warning: 'Both main SEO API and live website XML unavailable. Archived membership is NOT current; must revalidate before publication.'
    }
  };
}


// Authenticated, strictly read-only WordPress access. No arbitrary paths, mutation
// methods, redirects or caller-supplied credentials. Never log response bodies.
const WP_ORIGIN = 'https://turkishdishes.net';
const WP_READ_ROUTES = Object.freeze({
  identity: '/wp-json/wp/v2/users/me?context=edit&_fields=id,roles',
  recipe: '/wp-json/wp-abilities/v1/abilities/wp-recipe-maker/get-recipe/run',
  seo: '/wp-json/wp-abilities/v1/abilities/rank-math/get-post-seo-meta/run',
  schema: '/wp-json/wp-abilities/v1/abilities/rank-math/get-post-schema/run'
});
const WP_SCHEMA_NAMES = new Set(['create-recipe','update-recipe','update-recipe-rows','restore-recipe-revision','list-recipes']);
function wpCredentials() {
  const username = process.env.WP_API_USERNAME?.trim();
  const password = process.env.WP_API_PASSWORD;
  if (username !== 'turkishdishes-codex' || !password?.trim()) throw new Error('WordPress read credentials are not configured for the dedicated editor');
  return 'Basic ' + Buffer.from(username + ':' + password.trim(), 'utf8').toString('base64');
}
function wpError(message, status) {
  return Object.assign(new Error(message), { httpStatus: status });
}
async function wpRead(route, id, schemaName) {
  let path = WP_READ_ROUTES[route];
  if (route === 'editingSchema' && WP_SCHEMA_NAMES.has(schemaName)) {
    path = '/wp-json/wp-abilities/v1/abilities/wp-recipe-maker/' + schemaName;
  }
  if (!path) throw new Error('WordPress route is not allowed');
  if (['recipe', 'seo', 'schema'].includes(route)) {
    if (!Number.isSafeInteger(id) || id < 1) throw new Error('A positive integer ID is required');
    const field = route === 'recipe' ? 'id' : 'post_id';
    path += '?' + new URLSearchParams({ ['input[' + field + ']']: String(id) });
  }
  const authorization = wpCredentials();
  let response;
  try {
    response = await fetch(WP_ORIGIN + path, {
      method: 'GET', redirect: 'error', signal: AbortSignal.timeout(25000),
      headers: { Authorization: authorization, Accept: 'application/json', 'User-Agent': 'TurkishDishes-ReadBridge/1.0' }
    });
  } catch {
    throw new Error('WordPress request failed, timed out or redirected; no data verified');
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw wpError('WordPress returned HTTP ' + response.status, response.status);
  }
  if (!(response.headers.get('content-type') || '').includes('json')) {
    await response.body?.cancel().catch(() => {});
    throw new Error('WordPress returned non-JSON; possible hosting challenge');
  }
  let data;
  try {
    const raw = await response.text();
    if (raw.length > 2_000_000) throw new Error('limit');
    data = JSON.parse(raw);
  } catch { throw new Error('WordPress JSON invalid or exceeds safe size'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Unexpected WordPress JSON structure');
  if (route === 'identity' && (data.id !== 2 || !Array.isArray(data.roles) || !data.roles.includes('editor'))) throw new Error('WordPress identity does not match authorized editor ID 2');
  if (route === 'recipe' && data.id !== id) throw new Error('WordPress recipe ID mismatch');
  if ((route === 'seo' || route === 'schema') && data.post_id !== id) throw new Error('WordPress post ID mismatch');
  return data;
}
async function wpVerifiedRead(route, id, schemaName) {
  await wpRead('identity');
  return wpRead(route, id, schemaName);
}
// Once per process, run bounded read-only pilot. Log only success flags/IDs,
// never content, auth headers or secret values. SEO service stays available on failure.
async function wpStartupProbe() {
  const checks = {};
  const probe = async (name, fn) => {
    try { const data = await fn(); checks[name] = { ok: true, ...data }; }
    catch (err) { checks[name] = { ok: false, status: err.httpStatus || null, reason: String(err.message).slice(0, 140) }; }
  };
  await probe('identity', async () => { const x = await wpRead('identity'); return { id: x.id, role: 'editor' }; });
  if (checks.identity.ok) {
    await Promise.all([
      probe('recipe281', async () => { const x = await wpRead('recipe',281); return { id: x.id, parentId: x.parent_post?.id, versionPresent: Boolean(x.version) }; }),
      probe('seo278', async () => { const x = await wpRead('seo',278); return { postId: x.post_id, fieldCount: Object.keys(x).length }; }),
      probe('schema278', async () => { const x = await wpRead('schema',278); return { postId: x.post_id, fieldCount: Object.keys(x).length }; })
    ]);
  }
  console.info('wp_read_pilot', JSON.stringify(checks));
}

function makeServer() {
  const server = new McpServer({ name: 'turkishdishes-seo', version: '0.1.0' });
  function add(name, description, shape, path, normalize) {
    server.tool(name, description, shape, async (args) => {
      try {
        let data;
        try {
          data = await upstream(path, normalize(args));
        } catch (upstreamError) {
          if (name !== 'get_sitemap_urls') throw upstreamError;
          console.warn('sitemap_direct_fallback', String(upstreamError.message || upstreamError).slice(0,100));
          try {
            data = await directSitemapVerification(args.maxUrls);
          } catch (directError) {
            console.warn('sitemap_snapshot_fallback', String(directError.message || directError).slice(0,100));
            data = snapshotSitemapVerification(args.maxUrls);
          }
        }
        return { content: [{ type: 'text', text: JSON.stringify(data) }] };
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: String(error.message ?? error) }] };
      }
    });
  }
  add('get_sitemap_urls', 'Fetch current TurkishDishes sitemap URLs before internal linking.',
    { maxUrls: z.number().int().positive().max(10000).optional() }, '/sitemap-urls',
    a => ({ sitemapUrl: SITEMAP, ...(a.maxUrls ? { maxUrls: a.maxUrls } : {}) }));
  add('suggest_internal_links', 'Suggest relevant sitemap-confirmed TurkishDishes internal links.',
    { topic: z.string().min(2).max(200), currentUrl: z.string().url().optional(), limit: z.number().int().min(1).max(20).optional() },
    '/internal-link-suggestions-v2',
    a => ({ topic: a.topic, sitemapUrl: SITEMAP, ...(a.currentUrl ? { currentUrl: sitePage(a.currentUrl) } : {}), ...(a.limit ? { limit: a.limit } : {}) }));
  add('article_engine', 'Plan a TurkishDishes article using current GSC and internal-link data.',
    { topic: z.string().min(2).max(200) }, '/article-engine',
    a => ({ topic: a.topic }));
  add('revision_analysis', 'Analyze an existing TurkishDishes page without modifying it.',
    { pageUrl: z.string().url() }, '/revision-analysis',
    a => ({ siteUrl: SITE, sitemapUrl: SITEMAP, pageUrl: sitePage(a.pageUrl) }));
  add('site_summary', 'Read TurkishDishes site SEO overview.',
    {}, '/site-summary', () => ({ siteUrl: SITE, sitemapUrl: SITEMAP }));
  add('project_context', 'Read TurkishDishes editorial context.',
    {}, '/project-context', () => ({}));

  // WP fields are exposed only to the existing OAuth-authorized owner, read-only.
  function addWp(name, description, shape, handler) {
    server.tool(name, description, shape, async (args) => {
      try {
        const data = await handler(args);
        return { content: [{ type: 'text', text: JSON.stringify({ data, fetchedAt: new Date().toISOString(), mode: 'live_read_only' }) }] };
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: String(error.message ?? error) }] };
      }
    });
  }
  addWp('wp_access_check', 'Verify the dedicated WordPress editor identity without exposing credentials.', {}, () => wpRead('identity'));
  addWp('wp_get_recipe', 'Read an existing WP Recipe Maker card, including version and all returned fields. No edit.', { id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }, a => wpVerifiedRead('recipe', a.id));
  addWp('wp_get_post_seo_meta', 'Read all Rank Math SEO metadata returned for one WordPress post. No edit.', { postId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }, a => wpVerifiedRead('seo', a.postId));
  addWp('wp_get_post_schema', 'Read Rank Math schema for one WordPress post. No edit.', { postId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }, a => wpVerifiedRead('schema', a.postId));
  addWp('wp_get_recipe_edit_schema', 'Read the schema of one allowlisted WPRM editing or listing ability; never execute it.', { name: z.enum(['create-recipe','update-recipe','update-recipe-rows','restore-recipe-revision','list-recipes']) }, a => wpVerifiedRead('editingSchema', null, a.name));
  // /project-log intentionally not exposed: it writes project state.
  return server;
}

app.get('/health', (_req, res) => res.json({ ok: true, service: 'turkishdishes-mcp-bridge' }));
// An HTTP GET without an SSE stream is optional for stateless MCP; advertise unsupported polling as 405.
app.get('/mcp', requireAuth, (_req, res) => res.status(405).set('Allow', 'POST').end());
app.post('/mcp', requireAuth, async (req, res) => {
  const server = makeServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => {
    transport.close().catch(() => {});
    server.close().catch(() => {});
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error('mcp_transport_error', err?.name || 'unknown', err?.message || 'unknown');
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'MCP error' }, id: null });
    }
  }
});
app.listen(PORT, '0.0.0.0', () => {
  console.log('TurkishDishes MCP bridge listening');
  void wpStartupProbe().catch(() => console.warn('wp_read_pilot', 'unexpected failure'));
});
