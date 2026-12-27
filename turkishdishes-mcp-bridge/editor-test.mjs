import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
process.env.AUTH0_ALLOWED_SUB='mock-only';
process.env.WP_API_USERNAME='turkishdishes-codex';
process.env.WP_API_PASSWORD='test-only';
delete process.env.WP_WRITE_ENABLED;delete process.env.WP_LIVE_WRITE_ENABLED;
const source=readFileSync(new URL('./server.js',import.meta.url),'utf8');
const cutoff=source.indexOf('app.listen(PORT,');
assert.ok(cutoff>0);
const target=new URL('./server-test-target.mjs',import.meta.url);
writeFileSync(target,source.slice(0,cutoff)+'\nexport {makeServer,wpJson};\n',{flag:'wx'});
process.on('exit',()=>{try{unlinkSync(target);}catch{}});
const {makeServer,wpJson}=await import(target.href);
const post={id:278,type:'post',status:'draft',slug:'pide',link:'https://turkishdishes.net/pide/',date:'2022-01-01',date_gmt:'2022-01-01',modified:'a',modified_gmt:'a',title:{raw:'old'},content:{raw:'<p>old</p>'},excerpt:{raw:'old'},featured_media:9,author:2,categories:[1],tags:[2],meta:{}};
const recipe={id:281,version:'v1',status:'draft',parent_post:{id:278,status:'draft'},name:'old',permalink:null};
let writes=0,requests=[]; let lastRecipeInput;
globalThis.fetch=async (url,o)=>{
 const u=new URL(url);assert.equal(u.origin,'https://turkishdishes.net');assert.equal(o.redirect,'error');assert.ok(o.headers.Authorization.startsWith('Basic '));requests.push(u.pathname);
 let r; const p=u.pathname;
 if(p.includes('/users/me'))r={id:2,roles:['editor']};
 else if(p.endsWith('/posts'))r=[post];
 else if(p.endsWith('/posts/278')){
  if(o.method==='POST'){writes++;const b=JSON.parse(o.body);for(const [k,v] of Object.entries(b))post[k]={raw:v};post.modified='b';}
  r=post;
 } else if(p.endsWith('/get-recipe/run'))r=recipe;
 else if(p.endsWith('/list-recipes'))r={name:'wp-recipe-maker/list-recipes',meta:{annotations:{readonly:true}}};
 else if(p.endsWith('/list-recipes/run')){assert.equal(u.searchParams.get('input[per_page]'),'1');r={recipes:[recipe],total:1};}
 else if(p.endsWith('/get-post-schema/run'))r={post_id:278,schemas:[]};
 else if(p.endsWith('/update-recipe'))r={name:'wp-recipe-maker/update-recipe',meta:{annotations:{readonly:false}},input_schema:{properties:{id:{},expected_version:{},name:{}}}};
 else if(p.endsWith('/update-recipe/run')){writes++;lastRecipeInput=JSON.parse(o.body).input;recipe.name=lastRecipeInput.name;recipe.version='v2';r={...recipe,undo:{revision_id:22}};}
 else throw Error('Unexpected '+p);
 return new Response(JSON.stringify(r),{headers:{'Content-Type':'application/json','x-wp-total':'1','x-wp-totalpages':'1'}});
};
async function clientWith(scopes){
 const [c,s]=InMemoryTransport.createLinkedPair();const server=makeServer({scopes});const client=new Client({name:'mock',version:'1'});await server.connect(s);await client.connect(c);return {client,server};
}
const r=await clientWith(['read:seo']);
const w=await clientWith(['read:seo','write:wp']);
const call=async(c,name,args)=>{const res=await c.client.callTool({name,arguments:args});return res.isError?{error:res.content[0].text}:JSON.parse(res.content[0].text).data;};
const names=(await r.client.listTools()).tools;assert.equal(names.length,20);assert.equal(names.find(x=>x.name==='wp_update_post').annotations.readOnlyHint,false);
assert.equal((await call(r,'wp_list_posts',{})).total,1);
assert.equal((await call(r,'wp_get_post',{postId:278})).content.raw,'<p>old</p>');
assert.equal((await call(r,'wp_list_recipes',{per_page:1})).total,1);
const proposal={postId:278,changes:{content:'<p>new</p>'}};
const preview=await call(r,'wp_update_post',proposal);assert.equal(preview.mode,'preview');assert.equal(writes,0);
assert.match((await call(r,'wp_update_post',{...proposal,apply:true,backupSaved:true,confirmation:preview.confirmation})).error,/WRITE_DISABLED/);
process.env.WP_WRITE_ENABLED='true';
assert.match((await call(r,'wp_update_post',{...proposal,apply:true,backupSaved:true,confirmation:preview.confirmation})).error,/WRITE_DISABLED/);
assert.match((await call(w,'wp_update_post',{...proposal,apply:true,backupSaved:false,confirmation:preview.confirmation})).error,/backup/i);
assert.match((await call(w,'wp_update_post',{...proposal,apply:true,backupSaved:true,confirmation:'a'.repeat(64)})).error,/STALE_PREVIEW/);
assert.equal(writes,0);
const applied=await call(w,'wp_update_post',{...proposal,apply:true,backupSaved:true,confirmation:preview.confirmation});assert.equal(applied.verified,true);assert.equal(post.slug,'pide');assert.equal(post.featured_media,9);assert.equal(writes,1);
post.status='publish';
const pub=await call(w,'wp_update_post',proposal);
assert.match((await call(w,'wp_update_post',{...proposal,apply:true,backupSaved:true,confirmation:pub.confirmation})).error,/LIVE_WRITE_DISABLED/);
const rp={id:281,expected_version:'v1',name:'corrected',draftIsolationVerified:true};
const rpPreview=await call(w,'wp_update_recipe',rp);assert.equal(rpPreview.mode,'preview');assert.equal(writes,1);
assert.match((await call(w,'wp_update_recipe',{...rp,expected_version:'stale'})).error,/STALE_RECIPE/);
const rpResult=await call(w,'wp_update_recipe',{...rp,apply:true,backupSaved:true,confirmation:rpPreview.confirmation});assert.equal(rpResult.verified,true);assert.equal(rpResult.undo.revision_id,22);assert.deepEqual(lastRecipeInput,{id:281,expected_version:'v1',name:'corrected'});assert.equal(writes,2);
assert.equal((await call(r,'wp_update_post_schema',{postId:278})).mode,'blocked_preview');
assert.match((await call(w,'wp_update_post_schema',{postId:278,apply:true})).error,/SCHEMA_WRITE_UNAVAILABLE/);
await assert.rejects(()=>wpJson('https://example.com/wp-json/test'),/path rejected/);
await r.client.close();await w.client.close();await r.server.close();await w.server.close();
console.log('PASS: 20 real SDK registrations, read/list, previews, write scope, backup, stale confirmation, draft mutation/verification, live block, recipe version and undo, schema block, origin restriction. Mock writes only: '+writes);
