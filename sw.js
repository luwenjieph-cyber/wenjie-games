'use strict';
// One scope, one public-file allowlist. No room state, signals, downloads or other games.
const base=new URL(self.registration.scope);
const storeName='wenjie-arcade:'+base.pathname+':1';
const absolute=file=>new URL(file,base).href;
const manifestURL=absolute('arcade-version.json');
const documents=['index.html','meet-play/index.html','meet-play/hero.html'];
const asset=/^(?:(?:previews|posters)\/[a-z0-9-]+\.(?:avif|webp)|meet-play\/media\/[a-z0-9-]+\.webp|meet-play\/lang\/other\.js)$/;
function relative(address){
  const u=new URL(address);
  if(u.origin!==base.origin||!u.pathname.startsWith(base.pathname))return '';
  let name=u.pathname.slice(base.pathname.length);
  if(name===''||name==='meet-play/')name+='index.html';
  if(documents.includes(name)){
    for(const key of u.searchParams.keys())if(!['lang','game','v','r'].includes(key))return '';
    return name;
  }
  return !u.search&&asset.test(name)?name:'';
}
self.addEventListener('install',event=>event.waitUntil(self.skipWaiting()));
self.addEventListener('activate',event=>event.waitUntil(self.clients.claim()));

const fetchOnce=new Map();
async function get(url,options){
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),25000);
  try{
    const response=await fetch(url,{redirect:'error',credentials:'same-origin',referrerPolicy:'no-referrer',...options,signal:controller.signal});
    if(response.status!==200||response.type!=='basic')throw Error('Unavailable');
    return {body:await response.arrayBuffer(),headers:response.headers};
  }finally{clearTimeout(timer)}
}
async function latest(){
  const {body}=await get(manifestURL+'?check='+Date.now(),{cache:'no-store'});
  const next=JSON.parse(new TextDecoder().decode(body));
  if(next.format!==1||!/^[a-f0-9]{20}$/.test(next.revision)||
    !documents.every(path=>/^[a-f0-9]{20}$/.test(next.pages[path])&&next.files[path])||
    !Object.entries(next.files).every(([path,digest])=>
      (documents.includes(path)||asset.test(path))&&/^[a-f0-9]{64}$/.test(digest)))throw Error('Invalid version file');
  return next;
}
async function verified(url,mode,path,expected){
  const {body,headers}=await get(url,{cache:mode});
  const type=headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
  const ok=path.endsWith('.html')?type==='text/html':path.endsWith('.js')?
    ['text/javascript','application/javascript'].includes(type):type==='image/'+path.split('.').pop();
  if(!ok)throw Error('Wrong resource type');
  const bytes=await crypto.subtle.digest('SHA-256',body);
  const digest=Array.from(new Uint8Array(bytes),v=>v.toString(16).padStart(2,'0')).join('');
  if(digest!==expected)throw Error('Release not yet available');
  // The bytes are decoded. Do not copy transport encodings or Content-Length.
  const saved=new Headers(headers);
  for(const key of ['Content-Encoding','Content-Length','Vary','Transfer-Encoding'])saved.delete(key);
  saved.set('X-Arcade-Hash',digest);
  return new Response(body,{headers:saved});
}
const keyOf=(file,hash)=>absolute(file)+'?wj='+hash;
function prepare(cache,release,file,existingURL){
  const hash=release.files[file],key=keyOf(file,hash);
  if(!fetchOnce.has(key)){
    const task=(async()=>{
      const hit=await cache.match(key);
      if(hit)return;
      let response;
      // Reuse an already downloaded first navigation or preview when the HTTP cache permits.
      if(existingURL)response=await verified(existingURL,'force-cache',file,hash).catch(()=>null);
      if(!response)response=await verified(key,'no-store',file,hash);
      await cache.put(key,response);
    })().finally(()=>fetchOnce.delete(key));
    fetchOnce.set(key,task);
  }
  return fetchOnce.get(key);
}
async function metadata(cache){
  const stored=await cache.match(manifestURL);
  return stored?stored.json():null;
}
function publish(cache,release){
  return cache.put(manifestURL,new Response(JSON.stringify(release),{headers:{'Content-Type':'application/json'}}));
}
async function sweep(cache,release){
  const keep=new Set([manifestURL,...Object.entries(release.files).map(([file,hash])=>keyOf(file,hash))]);
  for(const key of await cache.keys())if(!keep.has(key.url))await cache.delete(key);
}
let syncing;
async function sync(client,path,version){
  const cache=await caches.open(storeName);
  const [previous,next]=await Promise.all([metadata(cache),latest()]);
  const fresh=!previous;
  const firstURL=new URL(client.url);
  firstURL.hash='';
  const warm=file=>prepare(cache,next,file,file===path&&next.pages[file]===version?firstURL.href:null);
  await warm(path);
  // On a first visit the current page can be used again immediately. Replacements
  // become visible atomically only after every required new file has been verified.
  if(fresh)await publish(cache,{...next,partial:true});
  if(previous?.revision===next.revision&&!previous.partial)return next;
  const queue=[...documents,...Object.keys(next.files).filter(file=>asset.test(file)&&!file.startsWith('posters/'))].filter(file=>file!==path);
  let complete=true;
  async function fill(){
    while(queue.length){
      const file=queue.shift();
      try{await warm(file)}catch{complete=false}
    }
  }
  await Promise.all([fill(),fill(),fill()]);
  if(!complete)return fresh?next:null;
  await publish(cache,next);
  await sweep(cache,next);
  return next;
}
self.addEventListener('message',event=>{
  const client=event.source,version=event.data?.version;
  if(event.data?.type!=='wj:open'||client?.type!=='window'||!/^[a-f0-9]{20}$/.test(version))return;
  const file=relative(client.url);
  if(!documents.includes(file))return;
  // Several tabs may be opened together. Share downloads and only switch the manifest once.
  if(!syncing)syncing=sync(client,file,version).finally(()=>{syncing=null});
  event.waitUntil(syncing.then(async release=>{
    if(!release||release.pages[file]===version)return;
    const cache=await caches.open(storeName);
    if(await cache.match(keyOf(file,release.files[file])))client.postMessage({type:'wj:updated',from:version});
  }).catch(()=>{}));
});
async function serve(request,file){
  try{
    const cache=await caches.open(storeName),release=await metadata(cache);
    const hash=release?.files[file];
    if(hash){
      const key=keyOf(file,hash);
      const cached=await cache.match(key);
      if(cached)return cached;
      await prepare(cache,release,file);
      const saved=await cache.match(key);
      if(saved)return saved;
    }
  }catch{/* No storage, missing resource, or changing deployment. Allow regular navigation. */}
  return fetch(request);
}
self.addEventListener('fetch',event=>{
  const request=event.request;
  if(request.method!=='GET'||request.headers.has('range'))return;
  const file=relative(request.url);
  if(file)event.respondWith(serve(request,file));
});
