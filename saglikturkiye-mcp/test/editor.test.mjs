// Mocked WordPress only: no request in this file reaches the real site.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerEditorTools, wpJson } from '../wordpress-editor.js';

let post, roles, writes, onWrite, seo, onSeo;
beforeEach(() => {
  post = { id: 5, type: 'post', status: 'draft', slug: 'deneme', link: 'https://saglikliturkiye.net/deneme/', date: 'd', date_gmt: 'd', modified: 'a', modified_gmt: 'a',
    title: { raw: 'Eski' }, content: { raw: '<p>Eski içerik ğüşıöç</p>' }, excerpt: { raw: '' }, featured_media: 9, author: 2, categories: [1], tags: [2], meta: {} };
  roles = ['editor']; writes = 0;
  seo = { post_id: 5, title: 'Eski SEO', description: 'Eski', focus_keyword: 'eski', robots: ['index'], seo_score: 61 };
  onSeo = b => { for (const [k, v] of Object.entries(b.meta)) seo[k.replace('rank_math_', '')] = v; };
  onWrite = b => { for (const [k, v] of Object.entries(b)) post[k] = k === 'categories' ? v : { raw: v }; post.modified = 'b'; };
  process.env.WP_API_USERNAME = 'mock'; process.env.WP_API_PASSWORD = 'mock';
  delete process.env.WP_WRITE_ENABLED; delete process.env.WP_LIVE_WRITE_ENABLED;
  globalThis.fetch = async (url, o) => {
    const u = new URL(url);
    assert.equal(u.origin, 'https://saglikliturkiye.net');
    assert.equal(o.redirect, 'error');
    let r;
    if (u.pathname.endsWith('/users/me')) r = { id: 7, roles };
    else if (u.pathname.endsWith('/posts')) r = [post];
    else if (u.pathname.endsWith('/categories')) r = [{ id: 1, name: 'A' }, { id: 3, name: 'B' }, { id: 4, name: 'C' }];
    else if (u.pathname.endsWith('/posts/5')) { if (o.method === 'POST') { writes++; onWrite(JSON.parse(o.body)); } r = post; }
    else if (u.pathname.endsWith('/rank-math/get-post-seo-meta/run')) { assert.equal(u.searchParams.get('input[post_id]'), '5'); r = seo; }
    else if (u.pathname === '/wp-json/rankmath/v1/updateMeta') { writes++; onSeo(JSON.parse(o.body)); r = { slug: true, schemas: [] }; }
    else return new Response('{"code":"rest_post_invalid_id"}', { status: 404 });
    return new Response(JSON.stringify(r), { headers: { 'x-wp-total': '240', 'x-wp-totalpages': '12' } });
  };
});
async function connect(scopes) {
  const [c, s] = InMemoryTransport.createLinkedPair();
  const server = new McpServer({ name: 'mock', version: '1' });
  registerEditorTools(server, { scopes });
  const client = new Client({ name: 'mock', version: '1' });
  await server.connect(s); await client.connect(c);
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    return r.isError ? { error: r.content[0].text } : JSON.parse(r.content[0].text).data;
  };
  return { client, call };
}
const RW = ['read:seo', 'write:wp'];
const proposal = { postId: 5, changes: { title: 'Yeni', content: '<p>Yeni içerik ğüşıöç</p>' } };
const applyWith = (p, extra = {}) => ({ ...proposal, apply: true, backupSaved: true, confirmation: p.confirmation, ...extra });

test('tools and read operations', async () => {
  const { client, call } = await connect(['read:seo']);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(t => t.name), ['wp_access_check', 'wp_list_posts', 'wp_list_categories', 'wp_get_post', 'wp_get_post_seo_meta', 'wp_update_post_seo_meta', 'wp_update_post']);
  assert.deepEqual(tools.map(t => t.annotations.readOnlyHint), [true, true, true, true, true, false, false]);
  assert.equal((await call('wp_list_posts')).total, 240);
  assert.equal((await call('wp_get_post', { postId: 5 })).content.raw, '<p>Eski içerik ğüşıöç</p>');
  assert.match((await call('wp_get_post', { postId: 6 })).error, /404 \(rest_post_invalid_id\)/);
  assert.equal((await call('wp_access_check')).writeEnabled, false);
});
test('scope and server switch are both required', async () => {
  const ro = await connect(['read:seo']), rw = await connect(RW);
  const p = await ro.call('wp_update_post', proposal);
  assert.equal(p.mode, 'preview');
  assert.match((await rw.call('wp_update_post', applyWith(p))).error, /WRITE_DISABLED/);
  process.env.WP_WRITE_ENABLED = 'true';
  assert.match((await ro.call('wp_update_post', applyWith(p))).error, /WRITE_DISABLED/);
  assert.equal(writes, 0);
});
test('backup, confirmation and staleness', async () => {
  process.env.WP_WRITE_ENABLED = 'true';
  const { call } = await connect(RW);
  const p = await call('wp_update_post', proposal);
  assert.match((await call('wp_update_post', applyWith(p, { backupSaved: false }))).error, /BACKUP_REQUIRED/);
  assert.match((await call('wp_update_post', applyWith(p, { confirmation: undefined }))).error, /STALE_PREVIEW/);
  assert.match((await call('wp_update_post', applyWith(p, { changes: { title: 'Başka' } }))).error, /STALE_PREVIEW/);
  post.content = { raw: 'panelden değişti' };
  assert.match((await call('wp_update_post', applyWith(p))).error, /STALE_PREVIEW/);
  assert.equal(writes, 0);
});
test('draft write is verified and changes only requested fields', async () => {
  process.env.WP_WRITE_ENABLED = 'true';
  const { call } = await connect(RW);
  let sent; const base = onWrite; onWrite = b => { sent = b; base(b); };
  const r = await call('wp_update_post', applyWith(await call('wp_update_post', proposal)));
  assert.equal(r.verified, true);
  assert.deepEqual(sent, proposal.changes);
  assert.equal(r.before.title.raw, 'Eski');
  assert.equal(writes, 1);
});
test('published posts need the live switch', async () => {
  process.env.WP_WRITE_ENABLED = 'true';
  for (const status of ['publish', 'future', 'private']) {
    post.status = status;
    const { call } = await connect(RW);
    assert.match((await call('wp_update_post', applyWith(await call('wp_update_post', proposal)))).error, /LIVE_WRITE_DISABLED/);
  }
  assert.equal(writes, 0);
  process.env.WP_LIVE_WRITE_ENABLED = 'true'; post.status = 'publish';
  const { call } = await connect(RW);
  assert.equal((await call('wp_update_post', applyWith(await call('wp_update_post', proposal)))).verified, true);
});
test('altered or protected fields after save are reported', async () => {
  process.env.WP_WRITE_ENABLED = 'true';
  const { call } = await connect(RW);
  onWrite = b => { post.title = { raw: b.title }; post.content = { raw: 'süzüldü' }; post.slug = 'baska'; };
  assert.match((await call('wp_update_post', applyWith(await call('wp_update_post', proposal)))).error, /UNVERIFIED.*slug, content/);
});
test('refuses admins, status changes, empty content and foreign paths', async () => {
  const { call } = await connect(RW);
  assert.match((await call('wp_update_post', { postId: 5, changes: { content: '  ' } })).error, /Empty content/);
  assert.match((await call('wp_update_post', { postId: 5, changes: { status: 'publish' } })).error, /status|unrecognized/i);
  for (const bad of [['administrator'], ['editor', 'administrator'], ['author']]) {
    roles = bad;
    assert.match((await call('wp_list_posts')).error, /IDENTITY_REJECTED/);
  }
  delete process.env.WP_API_PASSWORD;
  assert.match((await call('wp_list_posts')).error, /NOT_CONFIGURED/);
  await assert.rejects(wpJson('https://example.com/wp-json/x'), /path rejected/);
  assert.equal(writes, 0);
});
test('a failed write is never reported as clean failure', async () => {
  process.env.WP_WRITE_ENABLED = 'true';
  const { call } = await connect(RW);
  const p = await call('wp_update_post', proposal);
  onWrite = () => { throw new Error('socket'); };
  assert.match((await call('wp_update_post', applyWith(p))).error, /outcome UNKNOWN/);
});

test('categories: only existing ones, verified, and protected when not requested', async () => {
  process.env.WP_WRITE_ENABLED = 'true';
  const { call } = await connect(RW);
  const cat = ids => ({ postId: 5, changes: { categories: ids } });
  assert.equal((await call('wp_list_categories')).length, 3);
  assert.match((await call('wp_update_post', cat([99]))).error, /Unknown category/);
  assert.match((await call('wp_update_post', cat([3, 3]))).error, /Duplicate category/);
  assert.match((await call('wp_update_post', cat([]))).error, /categories|small/i);
  assert.equal(writes, 0);
  const go = async c => call('wp_update_post', { ...c, apply: true, backupSaved: true, confirmation: (await call('wp_update_post', c)).confirmation });
  onWrite = b => { post.categories = [...b.categories].reverse(); };
  const r = await go(cat([3, 4]));
  assert.equal(r.verified, true); assert.deepEqual(r.before.categories, [1]);
  onWrite = () => {};
  assert.match((await go(cat([1]))).error, /UNVERIFIED.*categories/);
  onWrite = b => { post.title = { raw: b.title }; post.content = { raw: b.content }; post.categories = [1]; };
  assert.match((await go(proposal)).error, /UNVERIFIED.*categories/);
});

const seoChange = { postId: 5, fields: { title: 'Safra Kesesi Taşı & Belirtileri', focus_keyword: 'safra kesesi taşı, safra taşı' } };
test('Rank Math update sends only the allowed fields and is verified', async () => {
  process.env.WP_WRITE_ENABLED = 'true'; process.env.WP_LIVE_WRITE_ENABLED = 'true'; post.status = 'publish';
  const { call } = await connect(RW);
  let sent; onSeo = b => { sent = b; seo.title = 'Safra Kesesi Taşı &amp; Belirtileri'; seo.focus_keyword = 'safra kesesi taşı,safra taşı'; };
  const p = await call('wp_update_post_seo_meta', seoChange);
  assert.equal(p.mode, 'preview'); assert.equal(p.before.title, 'Eski SEO'); assert.equal(writes, 0);
  const r = await call('wp_update_post_seo_meta', { ...seoChange, apply: true, backupSaved: true, confirmation: p.confirmation });
  assert.equal(r.verified, true);
  assert.deepEqual(sent, { objectType: 'post', objectID: 5, meta: { rank_math_title: seoChange.fields.title, rank_math_focus_keyword: seoChange.fields.focus_keyword } });
});
test('Rank Math update has the same guards', async () => {
  const { call } = await connect(RW);
  const p = await call('wp_update_post_seo_meta', seoChange);
  const go = extra => call('wp_update_post_seo_meta', { ...seoChange, apply: true, backupSaved: true, confirmation: p.confirmation, ...extra });
  assert.match((await go()).error, /WRITE_DISABLED/);
  process.env.WP_WRITE_ENABLED = 'true';
  assert.match((await go({ backupSaved: false })).error, /BACKUP_REQUIRED/);
  assert.match((await go({ confirmation: 'a'.repeat(64) })).error, /STALE_PREVIEW/);
  assert.match((await call('wp_update_post_seo_meta', { postId: 5, fields: { title: '%title% x' } })).error, /Plain text only/);
  assert.match((await call('wp_update_post_seo_meta', { postId: 5, fields: { robots: 'noindex' } })).error, /robots|unrecognized/i);
  assert.equal(writes, 0);
  onSeo = () => {}; // Rank Math silently skips fields the user may not edit.
  assert.match((await go()).error, /SEO_WRITE_UNVERIFIED.*title, focus_keyword/);
});
