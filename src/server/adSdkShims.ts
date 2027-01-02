// Lightweight built-in display-ad SDK shims served in `adblock: { mode: 'replace' }`
// (opt-out via `sdkShims: false`). Keeps publisher scripts from stalling when uBlock
// blocks gpt.js, adsbygoogle.js, apstag.js, or prebid.js, and marks declared GPT /
// AdSense containers with `data-stomp-ad-slot` so adReplace discovers them cleanly.

const encoder = new TextEncoder();

const GPT_SHIM = encoder.encode(`(function(){
var w=window,g=w.googletag=w.googletag||{};
w.canRunAds=true;w.isAdBlockActive=false;w.adblock=false;
var oldCmd=Array.isArray(g.cmd)?g.cmd.slice():[];
var listeners=Object.create(null),slots=Object.create(null),allSlots=[];
function parseSize(s){
if(!s)return[300,250];
if(Array.isArray(s)&&s.length>=2&&typeof s[0]==="number"&&typeof s[1]==="number")return[s[0],s[1]];
if(Array.isArray(s)&&Array.isArray(s[0]))return parseSize(s[0]);
return[300,250];
}
function markSlot(id,sz){
try{
var el=typeof id==="string"?document.getElementById(id):id;
if(!el||!el.setAttribute)return;
el.setAttribute("data-stomp-ad-slot","1");
if(sz&&sz.length===2&&sz[0]>0&&sz[1]>0)el.setAttribute("data-stomp-ad-size",sz[0]+"x"+sz[1]);
}catch(e){}
}
function fire(ev,detail){
var list=listeners[ev];
if(!list)return;
for(var i=0;i<list.length;i++){try{list[i](detail);}catch(e){}}
}
function fireSlotEvents(s){
var sz=(s&&s.__stompSize)||[300,250];
fire("slotRenderEnded",{slot:s,isEmpty:false,size:sz,serviceName:"publisher_ads",advertiserId:1,campaignId:1,creativeId:1,lineItemId:1});
fire("slotOnload",{slot:s,serviceName:"publisher_ads"});
fire("impressionViewable",{slot:s,serviceName:"publisher_ads"});
}
function makeSlot(path,size,id){
var t=Object.create(null),sz=parseSize(size);
var slot={
__stompSize:sz,
addService:function(){return slot;},
defineSizeMapping:function(){return slot;},
setTargeting:function(k,v){t[k]=Array.isArray(v)?v:[v];return slot;},
getTargeting:function(k){return t[k]||[];},
getTargetingKeys:function(){return Object.keys(t);},
clearTargeting:function(){t=Object.create(null);return slot;},
set:function(){return slot;},
get:function(){return null;},
setCategoryExclusion:function(){return slot;},
setCollapseEmptyDiv:function(){return slot;},
setClickUrl:function(){return slot;},
setForceSafeFrame:function(){return slot;},
setSafeFrameConfig:function(){return slot;},
getAdUnitPath:function(){return String(path||"");},
getSlotElementId:function(){return String(id||"");},
getSizes:function(){return Array.isArray(size)?size:[sz];},
getResponseInformation:function(){return{advertiserId:1,campaignId:1,creativeId:1,lineItemId:1,sourceAgnosticCreativeId:1,sourceAgnosticLineItemId:1};}
};
if(id){slots[id]=slot;markSlot(id,sz);}
allSlots.push(slot);
return slot;
}
var pubadsService={
addEventListener:function(ev,fn){(listeners[ev]=listeners[ev]||[]).push(fn);return pubadsService;},
removeEventListener:function(ev,fn){var l=listeners[ev];if(l){var i=l.indexOf(fn);if(i>=0)l.splice(i,1);}return pubadsService;},
enableSingleRequest:function(){},
collapseEmptyDivs:function(){},
disableInitialLoad:function(){},
enableAsyncRendering:function(){},
enableSyncRendering:function(){},
setTargeting:function(){return pubadsService;},
clearTargeting:function(){return pubadsService;},
setRequestNonPersonalizedAds:function(){return pubadsService;},
setPrivacySettings:function(){return pubadsService;},
setPublisherProvidedId:function(){return pubadsService;},
setCentering:function(){},
setCookieOptions:function(){return pubadsService;},
setForceSafeFrame:function(){return pubadsService;},
setSafeFrameConfig:function(){return pubadsService;},
setLocation:function(){return pubadsService;},
setTagForChildDirectedTreatment:function(){return pubadsService;},
setTagForUnderAgeOfConsent:function(){return pubadsService;},
getSlots:function(){return allSlots.slice();},
getSlotIdMap:function(){return slots;},
refresh:function(list){
var arr=Array.isArray(list)?list:allSlots;
for(var i=0;i<arr.length;i++){
var s=arr[i];
if(s&&s.getSlotElementId)markSlot(s.getSlotElementId(),s.__stompSize);
fireSlotEvents(s);
}
},
clear:function(){return true;},
isInitialLoadDisabled:function(){return false;},
updateCorrelator:function(){}
};
var companionService={setRefreshUnfilledSlots:function(){}};
var contentService={setContent:function(){}};
g.apiReady=true;
g.pubadsReady=true;
g.enums={OutOfPageFormat:{INTERSTITIAL:5,TOP_ANCHOR:2,BOTTOM_ANCHOR:3,REWARDED:4}};
g.setAdIframeTitle=function(){};
g.pubads=function(){return pubadsService;};
g.companionAds=function(){return companionService;};
g.content=function(){return contentService;};
g.sizeMapping=function(){var m=[];return{addSize:function(v,s){m.push([v,s]);return this;},build:function(){return m;}};};
g.defineSlot=function(path,size,id){return makeSlot(path,size,id);};
g.defineOutOfPageSlot=function(path,id){return makeSlot(path,null,id);};
g.destroySlots=function(){return true;};
g.enableServices=function(){};
g.display=function(id){
var key=typeof id==="string"?id:(id&&id.getSlotElementId?id.getSlotElementId():"");
var s=slots[key]||makeSlot("",null,key);
if(key)markSlot(key,s.__stompSize);
setTimeout(function(){fireSlotEvents(s);},0);
};
g.cmd={push:function(fn){if(typeof fn==="function"){try{fn();}catch(e){}}return 0;}};
for(var i=0;i<oldCmd.length;i++)g.cmd.push(oldCmd[i]);
})();`);

const ADSBYGOOGLE_SHIM = encoder.encode(`(function(){
var w=window,q=Array.isArray(w.adsbygoogle)?w.adsbygoogle.slice():[];
w.canRunAds=true;w.isAdBlockActive=false;w.adblock=false;
function markAll(){
try{
var els=document.querySelectorAll("ins.adsbygoogle");
for(var i=0;i<els.length;i++){
els[i].setAttribute("data-stomp-ad-slot","1");
els[i].setAttribute("data-adsbygoogle-status","done");
}
}catch(e){}
}
var api={loaded:true,push:function(){markAll();return 0;}};
w.adsbygoogle=api;
markAll();
for(var i=0;i<q.length;i++)api.push(q[i]);
})();`);

const APSTAG_SHIM = encoder.encode(`(function(){
var w=window,a=w.apstag=w.apstag||{};
var oldQ=a._Q&&Array.isArray(a._Q)?a._Q.slice():[];
a.init=function(){};
a.fetchBids=function(cfg,cb){
if(typeof cb==="function"){setTimeout(function(){try{cb([]);}catch(e){}},0);}
};
a.setDisplayBids=function(){};
a.targetingKeys=function(){return[];};
a.rpa=function(){};
a.upa=function(){};
a.dpa=function(){};
a._Q=[];
for(var i=0;i<oldQ.length;i++){
var item=oldQ[i];
if(item&&item[0]==="f"&&item[1]&&typeof item[1][1]==="function"){
try{item[1][1]([]);}catch(e){}
}
}
})();`);

const PREBID_SHIM = encoder.encode(`(function(){
var w=window,p=w.pbjs=w.pbjs||{};
var oldQ=Array.isArray(p.que)?p.que.slice():[];
var oldCmd=Array.isArray(p.cmd)?p.cmd.slice():[];
p.libLoaded=true;
p.installedModules=Array.isArray(p.installedModules)?p.installedModules:["gptPreAuction"];
p.adUnits=p.adUnits||[];
p.addAdUnits=function(u){if(Array.isArray(u)){for(var i=0;i<u.length;i++)p.adUnits.push(u[i]);}else if(u)p.adUnits.push(u);};
p.removeAdUnit=function(){};
p.setConfig=function(){};
p.mergeConfig=function(){};
p.getConfig=function(){return{};};
p.onEvent=function(){};
p.offEvent=function(){};
p.requestBids=function(cfg){
var cb=cfg&&cfg.bidsBackHandler;
if(typeof cb==="function"){
setTimeout(function(){try{cb({});}catch(e){}},0);
}
};
p.setTargetingForGPTAsync=function(){};
p.getBidResponses=function(){return{};};
p.getBidResponsesForAdUnitCode=function(){return{bids:[]};};
p.getHighestCpmBids=function(){return[];};
p.getNoBids=function(){return{};};
p.renderAd=function(){};
p.que={push:function(fn){if(typeof fn==="function"){try{fn();}catch(e){}}return 0;}};
p.cmd=p.que;
for(var i=0;i<oldQ.length;i++)p.que.push(oldQ[i]);
for(var j=0;j<oldCmd.length;j++)p.que.push(oldCmd[j]);
})();`);

/**
 * Return a built-in display-ad SDK shim for `url` when running in `mode: 'replace'`,
 * or `null` if `url` is not one of the known display-ad SDK scripts.
 */
export function matchAdSdkShim(url: URL): Uint8Array<ArrayBuffer> | null {
	switch (url.hostname) {
		case 'securepubads.g.doubleclick.net': {
			const path = url.pathname;
			return path === '/tag/js/gpt.js' ||
				path.startsWith('/pagead/managed/js/gpt/')
				? GPT_SHIM
				: null;
		}
		case 'www.googletagservices.com':
		case 'googletagservices.com':
			return url.pathname === '/tag/js/gpt.js' ? GPT_SHIM : null;
		case 'pagead2.googlesyndication.com':
			return url.pathname === '/pagead/js/adsbygoogle.js'
				? ADSBYGOOGLE_SHIM
				: null;
		case 'c.amazon-adsystem.com':
		case 'amazon-adsystem.com':
			return url.pathname === '/aax2/apstag.js' ? APSTAG_SHIM : null;
		case 'cdn.prebid.org':
			return PREBID_SHIM;
		default:
			return null;
	}
}
