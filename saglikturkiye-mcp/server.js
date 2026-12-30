import express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { z } from 'zod';
import * as cheerio from 'cheerio';
import { registerEditorTools, writeEnabled } from './wordpress-editor.js';

// This is an independent service for saglikliturkiye.net. SEO tools are read-only;
// guarded WordPress post editing lives in wordpress-editor.js and is off by default.
// Never import TurkishDishes bridge files or write to upstream APIs.
const PORT = Number(process.env.PORT || 3000);
const SITE = 'https://saglikliturkiye.net/';
const API = 'https://saglik-seo-api-1.onrender.com';
const ISSUER = 'https://dev-r38bhp2ua51avnhr.us.auth0.com/';
const RESOURCE = process.env.MCP_RESOURCE_URL || 'https://saglikturkiye-seo-mcp.onrender.com';
const ALLOWED_SUB = process.env.AUTH0_ALLOWED_SUB || '';
const JWKS = createRemoteJWKSet(new URL(ISSUER + '.well-known/jwks.json'));
const MAX_URLS = 5000;
const MAX_XML_DOCS = 40;
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '512kb' }));
const hostAllowed = h => h === 'saglikliturkiye.net' || h === 'www.saglikliturkiye.net';
function permitted(value) {
  const u = new URL(value);
  if (u.protocol !== 'https:' || !hostAllowed(u.hostname) || u.username || u.password || u.port) throw Error('Only HTTPS saglikliturkiye.net URLs allowed');
  return u.href;
}
const metadata = () => ({ resource: RESOURCE, authorization_servers: [ISSUER.replace(/\/$/,'')], scopes_supported: writeEnabled() ? ['read:seo','write:wp','offline_access'] : ['read:seo','offline_access'], bearer_methods_supported: ['header'] });
app.get('/.well-known/oauth-protected-resource', (_q,r)=>r.json(metadata()));
app.get('/.well-known/oauth-protected-resource/mcp', (_q,r)=>r.json(metadata()));
app.get('/health', (_q,r)=>r.json({ok:true,service:'saglikturkiye-mcp',site:SITE,authConfigured:!!ALLOWED_SUB}));
async function auth(req,res,next) {
  if (!ALLOWED_SUB) return res.status(503).json({error:'AUTH0_ALLOWED_SUB not configured; fail closed'});
  const header = req.get('authorization') || '';
  if (!header.startsWith('Bearer ')) return res.status(401).set('WWW-Authenticate','Bearer resource_metadata="'+RESOURCE+'/.well-known/oauth-protected-resource/mcp"').json({error:'Bearer token required'});
  try {
    const {payload} = await jwtVerify(header.slice(7),JWKS,{issuer:ISSUER,audience:RESOURCE,algorithms:['RS256'],clockTolerance:30});
    const scopes = String(payload.scope||'').split(/\s+/);
    if (payload.sub !== ALLOWED_SUB || !scopes.includes('read:seo')) return res.status(403).json({error:'Forbidden'});
    req.auth = { subject: payload.sub, scopes };
    next();
  } catch { return res.status(401).set('WWW-Authenticate','Bearer error="invalid_token", resource_metadata="'+RESOURCE+'/.well-known/oauth-protected-resource/mcp"').json({error:'Invalid OAuth token'}); }
}
async function fetchText(url, accept='text/html') {
  permitted(url);
  const response=await fetch(url,{redirect:'manual',headers:{accept},signal:AbortSignal.timeout(15000)});
  if(!response.ok) throw Error('Website HTTP '+response.status);
  const size=Number(response.headers.get('content-length')||0);
  if(size>6000000) throw Error('Response exceeds safe size');
  const text=await response.text();
  if(text.length>6000000) throw Error('Response too large');
  return text;
}
const sitemapCache={value:null,at:0};
function xmlLocs(xml) { return [...xml.matchAll(/<loc(?:\s[^>]*)?>([^<]+)<\/loc>/gi)].map(m=>m[1].trim().replaceAll('&amp;','&')); }
async function siteMap(limit=MAX_URLS) {
  if (sitemapCache.value && Date.now()-sitemapCache.at < 600000)
    return {...sitemapCache.value,urls:sitemapCache.value.urls.slice(0,limit),count:Math.min(limit,sitemapCache.value.urls.length),cacheStatus:'fresh_cache'};
  // Rank Math is the primary source. Do not call the rate-limited upstream first.
  const queue=[SITE+'sitemap_index.xml',SITE+'post-sitemap1.xml',SITE+'post-sitemap2.xml'];
  const visited=new Set(),found=new Set();
  while(queue.length && visited.size<MAX_XML_DOCS && found.size<MAX_URLS) {
    const url=queue.shift();
    if(visited.has(url))continue;
    visited.add(url);
    let xml;
    try{xml=await fetchText(url,'application/xml,text/xml')}catch{continue}
    const isIndex=/<(?:\w+:)?sitemapindex\b/i.test(xml);
    if(!isIndex && !/<(?:\w+:)?urlset\b/i.test(xml))continue;
    for(const loc of xmlLocs(xml)){
      let valid;try{valid=permitted(loc)}catch{continue}
      if(isIndex){
        if(valid.toLowerCase().endsWith('.xml')&&!visited.has(valid))queue.push(valid);
      }else{
        found.add(valid);
        if(found.size>=MAX_URLS)break;
      }
    }
  }
  let urls=[...found],source='direct_site_xml',warning=null;
  if(!urls.length){
    try {
      const r=await fetch(API+'/sitemap-urls',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({sitemapUrl:SITE+'sitemap_index.xml',maxUrls:MAX_URLS}),signal:AbortSignal.timeout(12000)});
      if(!r.ok)throw Error('Main SEO API HTTP '+r.status);
      const data=await r.json();
      if(!Array.isArray(data.urls))throw Error('Unexpected API response');
      urls=[...new Set(data.urls.map(x=>x.url).filter(x=>{try{return !!permitted(x)}catch{return false}}))];
      source='main_seo_api';
    }catch(e){warning=String(e.message).slice(0,160)}
  }
  if(!urls.length)throw Error('Live health-site sitemap could not be verified. '+(warning||'XML unavailable'));
  sitemapCache.value={sitemapUrl:SITE+'sitemap_index.xml',domain:'saglikliturkiye.net',count:urls.length,urls:urls.map(url=>({url})),verificationSource:source,verifiedAt:new Date().toISOString(),warning};
  sitemapCache.at=Date.now();
  return {...sitemapCache.value,urls:sitemapCache.value.urls.slice(0,limit),count:Math.min(limit,urls.length),cacheStatus:'live'};
}
function clean(s){return String(s).normalize('NFD').toLowerCase().replace(/[\u0300-\u036f]/g,'').replace(/ı/g,'i').replace(/[^a-z0-9]+/g,' ').trim();}
function titleFromUrl(url){return decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).pop()||'').replace(/-/g,' ')}
async function inspect(url) {
  url=permitted(url); const html=await fetchText(url);
  const title=html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.replace(/<[^>]*>/g,'').trim()||'';
  const canonical=html.match(/<link\b[^>]*rel=["']canonical["'][^>]*>/i)?.[0]?.match(/href=["']([^"']+)/i)?.[1]||null;
  const h1=html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1]?.replace(/<[^>]*>/g,' ').replace(/\s+/g,' ').trim()||null;
  return {url,title,h1,canonical,verifiedAt:new Date().toISOString()};
}
// Read public page body only. No wp-admin credentials or WordPress write access.
async function readArticle(url,maxChars=80000){
  url=permitted(url);
  const html=await fetchText(url);
  const $=cheerio.load(html);
  const node=$('.entry-content').first().length ? $('.entry-content').first()
    : $('.wp-block-post-content').first().length ? $('.wp-block-post-content').first()
    : $('article').first();
  if(!node.length)throw Error('Article content container not found; no inferred content returned');
  node.find('script,style,noscript,form,nav,iframe,svg,.sharedaddy,.yarpp-related,.related-posts,.rank-math-breadcrumb').remove();
  const textContent=node.text().replace(/\s+/g,' ').trim();
  if(!textContent || textContent.length<80)throw Error('No meaningful public article text found');
  const title=$('h1').first().text().replace(/\s+/g,' ').trim() || $('title').first().text().trim();
  const canonical=$('link[rel="canonical"]').first().attr('href')||null;
  const words=textContent.match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu)||[];
  return {url,title,canonical,wordCount:words.length,returnedCharacters:Math.min(maxChars,textContent.length),totalCharacters:textContent.length,truncated:textContent.length>maxChars,contentText:textContent.slice(0,maxChars),verifiedAt:new Date().toISOString(),source:'public_html'};
}
// Read-only Google reporting via existing SEO API. No tokens or service-account keys exposed.
// The upstream sorts by clicks, so low-click sites would get an alphabetical slice; rank by impressions here.
export function topQueries(rows,limit=150){
  const map=new Map();
  for(const x of rows){
    const q=map.get(x.query)||{query:x.query,clicks:0,impressions:0,weighted:0,pages:[]};
    q.clicks+=x.clicks;q.impressions+=x.impressions;q.weighted+=x.position*x.impressions;
    q.pages.push({page:x.page,impressions:x.impressions});map.set(x.query,q);
  }
  return [...map.values()].sort((a,b)=>b.impressions-a.impressions||b.clicks-a.clicks).slice(0,limit)
    .map(({weighted,...q})=>({...q,position:Math.round(weighted/q.impressions*10)/10,
      pages:q.pages.sort((a,b)=>b.impressions-a.impressions).slice(0,3)}));
}
async function googleReport(endpoint,body,shape=null) {
  const allowed=new Set(['/gsc-data','/gsc-pages','/gsc-page-queries','/ga4-pages','/ga4-traffic']);
  if(!allowed.has(endpoint))throw Error('Reporting endpoint not allowed');
  let r;
  try {
    r=await fetch(API+endpoint,{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify(body),signal:AbortSignal.timeout(20000)});
  } catch(e){throw Error('Upstream SEO API unreachable: '+String(e.message).slice(0,120))}
  if(!r.ok){
    // Never expose upstream credentials or raw server error bodies.
    throw Error('Upstream SEO API HTTP '+r.status+' ('+endpoint+')');
  }
  const d=await r.json();
  if(!Array.isArray(d.rows))throw Error('Expected rows missing in reporting response');
  return {source:'existing_seo_api',site:'saglikliturkiye.net',endpoint,
    count:d.count ?? d.rows.length,...(rows=>({rows,returnedRows:rows.length}))(shape?shape(d.rows):d.rows.slice(0,50)),
    period:{startDate:body.startDate,endDate:body.endDate},
    note:'Search Console metrics can lag; GA4 metrics require a separately authorized GA4 property.'};
}
function serverFactory(auth){
 const m=new McpServer({name:'saglikturkiye-seo',version:'1.0.0'});
 const add=(name,desc,schema,fn)=>m.tool(name,desc,schema,async a=>{try{return {content:[{type:'text',text:JSON.stringify(await fn(a))}]}}catch(e){return {isError:true,content:[{type:'text',text:String(e.message||e)}]}}});
 add('get_sitemap_urls','Retrieve VERIFIED saglikliturkiye.net sitemap URLs. Read-only.',{maxUrls:z.number().int().min(1).max(MAX_URLS).optional()},a=>siteMap(a.maxUrls||MAX_URLS));
 add('verify_page','Fetch the real health-site HTML and verify its title, H1 and canonical. Read-only.',{url:z.string().url()},a=>inspect(a.url));
 add('read_article','Read published health article body text from live public HTML. Read-only; no WordPress credentials.',{url:z.string().url(),maxChars:z.number().int().min(2000).max(100000).optional()},a=>readArticle(a.url,a.maxChars||80000));
 add('gsc_report','Read real Search Console queries or pages for saglikliturkiye.net via authorized existing SEO API. view=top_queries returns up to 150 queries ranked by impressions with the pages Google showed for each. Pass pageUrl to get only the queries of that one page. No write access.',{
  startDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  endDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  view:z.enum(['queries','pages','top_queries']).optional(),
  property:z.enum(['url_prefix','domain']).optional(),
  pageUrl:z.string().url().optional()
 },async a=>{
  if(a.startDate>a.endDate)throw Error('startDate must not exceed endDate');
  const siteUrl=a.property==='domain'?'sc-domain:saglikliturkiye.net':SITE;
  if(a.pageUrl){
    if(a.view&&a.view!=='queries')throw Error('pageUrl works with view=queries only');
    return googleReport('/gsc-page-queries',{siteUrl,pageUrl:permitted(a.pageUrl),startDate:a.startDate,endDate:a.endDate,rowLimit:5000});
  }
  if(a.view==='top_queries')return googleReport('/gsc-data',{siteUrl,startDate:a.startDate,endDate:a.endDate,rowLimit:5000,dimensions:['query','page']},topQueries);
  return googleReport(a.view==='pages'?'/gsc-pages':'/gsc-data',{
    siteUrl,startDate:a.startDate,endDate:a.endDate,rowLimit:50,
    ...(a.view==='pages'?{}:{dimensions:['query']})
  });
 });
 add('ga4_report','Read GA4 page-level or traffic reports from the existing SEO API. GA4 numeric property ID is required. Read-only.',{
  propertyId:z.string().regex(/^\d{5,20}$/),startDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  endDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  view:z.enum(['pages','traffic']).optional()
 },async a=>{
  if(a.startDate>a.endDate)throw Error('startDate must not exceed endDate');
  return googleReport(a.view==='traffic'?'/ga4-traffic':'/ga4-pages',{
    propertyId:a.propertyId,startDate:a.startDate,endDate:a.endDate,rowLimit:50
  });
 });
 add('suggest_internal_links','Suggest candidate links from live sitemap, verify actual HTML title for each. Editorial relevance must still be checked.',{topic:z.string().min(2).max(200),currentUrl:z.string().url().optional(),limit:z.number().int().min(1).max(10).optional()},async a=>{
  const sm=await siteMap(); const q=clean(a.topic).split(/\s+/).filter(x=>x.length>2);
  const candidates=sm.urls.filter(x=>!a.currentUrl||x.url.replace(/\/$/,'')!==permitted(a.currentUrl).replace(/\/$/,''))
    .map(x=>({url:x.url,score:q.filter(t=>clean(titleFromUrl(x.url)).includes(t)).length}))
    .filter(x=>x.score>0).sort((x,y)=>y.score-x.score).slice(0,a.limit||6);
  const links=[];for(const c of candidates){try{links.push({...await inspect(c.url),score:c.score})}catch(e){links.push({url:c.url,verified:false,error:String(e.message)})}}
  return {topic:a.topic,sitemapStatus:sm.cacheStatus,verificationSource:sm.verificationSource,links,note:'Suggestions are not an editorial approval; check semantic fit before linking.'};
 });
 registerEditorTools(m,auth);
 return m;
}
app.get('/mcp',auth,(_q,r)=>r.status(405).set('Allow','POST').end());
app.post('/mcp',auth,async(req,res)=>{
 const server=serverFactory(req.auth),transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined});
 res.on('close',()=>{transport.close().catch(()=>{});server.close().catch(()=>{})});
 try{await server.connect(transport);await transport.handleRequest(req,res,req.body)}
 catch(e){console.error('mcp_error',e.message);if(!res.headersSent)res.status(500).json({error:'MCP transport failure'})}
});
app.listen(PORT,'0.0.0.0',()=>console.info('Health-site MCP started; auth fail-closed if not configured'));
