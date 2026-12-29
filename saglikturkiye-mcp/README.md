# Sağlıklı Türkiye — isolated MCP bridge

Only for https://saglikliturkiye.net/ . Uses the existing multi-site SEO API read-only sitemap endpoint, falling back to direct public XML. No TurkishDishes service. WordPress editing exists but is off by default (see below).

## Deployment
Git branch: saglikturkiye-mcp-isolated
Render build: cd saglikturkiye-mcp && npm install
Render start: cd saglikturkiye-mcp && npm start
Runtime: Node 20+
Env: AUTH0_ALLOWED_SUB (required for MCP access); MCP_RESOURCE_URL must be the exact deployed HTTPS service URL.

Auth0 must issue RS256 access tokens with audience equal to MCP_RESOURCE_URL and scope read:seo. The owner must configure a separate Auth0 API resource for the new service. MCP denies all access without an allowed subject.

Tools: get_sitemap_urls, verify_page, suggest_internal_links.
These SEO operations are read-only. Sitemap membership is not indexability certification; links need semantic editorial review.
No production branch merges or modifications to TurkishDishes bridge.

## November 2026 health-site additions

- `read_article(url, maxChars?)` retrieves public article body text, canonical URL, title and approximate word count (read-only). This is public HTML, not private WordPress content or a WordPress revision history.
- Sitemap retrieval prefers live Rank Math XML and falls back to the upstream SEO API only if necessary. Cache: 10 minutes.
- `data/revision-registry.json` is the durable editorial ledger with an empty initial `records` array. This ledger does **not** update automatically: after a verified review or revision, authorized editors must commit the validated record to this dedicated branch using GitHub, preserving record history.
- Never invent earlier revisions, edit TurkishDishes data, or treat sitemap membership as proof of Google indexing.
- Google Search Console remains unconnected for saglikliturkiye.net until ownership and authorization are verified; do not claim real GSC measurements without a successful query.

## WordPress editing (wordpress-editor.js)

Tools: wp_access_check, wp_list_posts, wp_get_post, wp_list_categories, wp_update_post (title, raw content, excerpt and existing categories only), wp_get_post_seo_meta, wp_update_post_seo_meta (Rank Math title, description, focus keyword only).
Flow: preview -> save the before-state -> apply with the returned confirmation -> automatic read-back.

- `WP_API_USERNAME`, `WP_API_PASSWORD`: application password of a dedicated user with only the Editor role. Administrators are refused.
- `WP_WRITE_ENABLED=true`: allows writes to draft/pending posts, together with the `write:wp` OAuth scope.
- `WP_LIVE_WRITE_ENABLED=true`: also allows writes to published posts. Enable only after a draft test.

Rank Math is read through its `rank-math/get-post-seo-meta` ability and written through its own `rankmath/v1/updateMeta` route, so no extra plugin is needed. Its score is recalculated only in the WordPress editor.
Run `npm test` (mocked WordPress only).
