/* IGDL media capture — reads the page's own network + server-rendered JSON.
   content scripts live in an isolated world, so this runs in MAIN and answers
   IGDL_MEDIA_REQ over window.postMessage. */
(function () {
  if (window.__igdlMedia) return;
  var cap = { byPk: new Map(), byCode: new Map(), last: null };
  window.__igdlMedia = cap;

  function extOf(u) {
    var m = String(u || "").match(/\.([0-9a-z]{2,5})(?:[?#]|$)/i);
    if (!m) return "jpg";
    var e = m[1].toLowerCase();
    return e === "php" || e === "html" ? "jpg" : e;
  }
  // Largest rendition Instagram actually offers. width/height are often stripped
  // from the payload, so the URL's own stp= cap is the fallback signal:
  //   stp=dst-jpg_p1080x1080  -> caps to 1080
  //   stp=dst-jpg_e35_s750x750 -> 750
  //   no stp at all, or e15_tt6 with no _pN/_sN -> the uncapped original upload
  function urlCap(u) {
    var m = String(u || "").match(/[?&]stp=([^&]+)/);
    if (!m) return Infinity;
    var s;
    try { s = decodeURIComponent(m[1]); } catch (e) { s = m[1]; }
    var d = s.match(/[ps](\d+)x(\d+)/);
    if (d) return Math.max(+d[1], +d[2]);
    return Infinity; // crop-only stp, or a bare transform: treat as original
  }
  function score(x) {
    if (!x) return -1;
    var u = String(x.url || "");
    if (/\.(m3u8|mpd)(\?|$)/i.test(u)) return -1; // manifests are not media
    var area = (x.width || 0) * (x.height || 0);
    if (area > 0) return area;
    var bw = x.bandwidth || x.bitrate || 0;
    if (bw > 0) return bw;
    var cap = urlCap(u);
    return cap === Infinity ? Number.MAX_SAFE_INTEGER : cap * cap;
  }
  function rank(x) { return x.bandwidth || x.bitrate || 0; }
  function pickBig(arr) {
    var best = null, bs = -1;
    for (var i = 0; i < arr.length; i++) {
      var x = arr[i], s = score(x);
      if (s < 0) continue;
      if (s > bs) { best = x; bs = s; continue; }
      if (s === bs && rank(x) > rank(best)) best = x;
    }
    return best || arr[0];
  }
  function version(m) {
    var vids = m.video_versions || [];
    var imgs = (m.image_versions2 && m.image_versions2.candidates) || m.image_versions || [];
    if (vids.length) { var v = pickBig(vids); return { url: v.url, ext: "mp4", isVideo: true }; }
    if (imgs.length) { var q = pickBig(imgs); return { url: q.url, ext: extOf(q.url), isVideo: false }; }
    if (m.video_url) return { url: m.video_url, ext: "mp4", isVideo: true };
    if (m.display_url) return { url: m.display_url, ext: extOf(m.display_url), isVideo: false };
    return null;
  }
  function userOf(m) {
    try { return (m.user && m.user.username) || (m.owner && m.owner.username) || "instagram"; }
    catch (e) { return "instagram"; }
  }
  function record(m) {
    if (!m || typeof m !== "object") return null;
    var sc = m.edge_sidecar_to_children && m.edge_sidecar_to_children.edges;
    var list = (Array.isArray(m.carousel_media) && m.carousel_media.length)
      ? m.carousel_media
      : (Array.isArray(sc) && sc.length ? sc.map(function (e) { return e && e.node; }) : [m]);
    var items = [];
    for (var i = 0; i < list.length; i++) {
      var x = list[i];
      if (!x || typeof x !== "object") continue;
      var v = version(x);
      if (!v) continue;
      var pk = String(x.pk || x.id || x.media_id || "");
      items.push({
        id: pk, pk: pk, taken_at: x.taken_at || x.taken_at_timestamp || Math.floor(Date.now() / 1000),
        username: userOf(x), url: v.url, ext: v.ext, isVideo: v.isVideo
      });
    }
    if (!items.length) return null;
    var rec = { items: items, username: items[0].username };
    var pk2 = String(m.pk || m.id || m.media_id || "");
    var pkBase = pk2.split("_")[0];
    var code = m.code || m.shortcode;
    if (pk2) cap.byPk.set(pk2, rec);
    if (pkBase && pkBase !== pk2) cap.byPk.set(pkBase, rec);
    if (code) cap.byCode.set(code, rec);
    cap.last = rec;
    return rec;
  }
  function absorb(o, d) {
    d = d || 0;
    if (!o || typeof o !== "object" || d > 40) return;
    if (Array.isArray(o)) {
      for (var i = 0; i < o.length; i++) {
        var it = o[i];
        if (it && typeof it === "object" && (it.video_versions || it.image_versions2 || it.image_versions || it.carousel_media || it.edge_sidecar_to_children || it.display_url || it.video_url)) record(it);
        absorb(it, d + 1);
      }
      return;
    }
    if ((o.video_versions || o.image_versions2 || o.image_versions || o.carousel_media || o.edge_sidecar_to_children || o.display_url || o.video_url) &&
        (o.pk || o.id || o.media_id || o.code || o.shortcode)) record(o);
    for (var k in o) {
      var v = o[k];
      if (v && typeof v === "object") absorb(v, d + 1);
    }
  }
  function interesting(u) {
    return /\/api\/v1\/|\/graphql|\/api\/graphql|\/ajax\/|\/pedia/i.test(String(u || ""));
  }

  var of = window.fetch;
  if (of) {
    window.fetch = function () {
      var a = arguments;
      var pr = of.apply(this, a);
      try {
        var u = typeof a[0] === "string" ? a[0] : (a[0] && a[0].url) || "";
        if (interesting(u)) {
          pr.then(function (r) {
            try { r.clone().json().then(function (j) { absorb(j); }).catch(function () {}); } catch (e) {}
          }).catch(function () {});
        }
      } catch (e) {}
      return pr;
    };
  }
  var xo = XMLHttpRequest.prototype.open, xs = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (m, u) { this.__igdlUrl = u; return xo.apply(this, arguments); };
  XMLHttpRequest.prototype.send = function () {
    try {
      var self = this;
      if (interesting(this.__igdlUrl)) {
        this.addEventListener("load", function () {
          try {
            var ct = self.getResponseHeader("content-type") || "";
            if (ct.indexOf("json") >= 0) absorb(JSON.parse(self.responseText));
          } catch (e) {}
        });
      }
    } catch (e) {}
    return xs.apply(this, arguments);
  };

  function scanScripts() {
    var n = 0;
    try {
      var s = document.querySelectorAll('script[type="application/json"]');
      for (var i = 0; i < s.length; i++) {
        try { absorb(JSON.parse(s[i].textContent)); n++; } catch (e) {}
      }
    } catch (e) {}
    return n;
  }
  scanScripts();
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", scanScripts);

  function inlineVideo() {
    try {
      var html = document.documentElement.innerHTML || "";
      var m = html.match(/https?:\\?\/\\?\/[^"'\\\s]{20,}?\.mp4[^"'\\\s]*/g);
      if (!m || !m.length) return null;
      var url = m[0].replace(/\\\//g, "/");
      if (url.indexOf("http") !== 0) return null;
      return { url: url, ext: "mp4", isVideo: true };
    } catch (e) { return null; }
  }
  function metaImage() {
    try {
      var els = document.querySelectorAll('meta[property="og:image"], meta[name="twitter:image"]');
      for (var i = 0; i < els.length; i++) {
        var c = els[i].getAttribute("content") || "";
        if (c.indexOf("http") === 0) return { url: c, ext: extOf(c), isVideo: false };
      }
    } catch (e) {}
    return null;
  }

  function answer(id, finish, href) {
    var hm = String(href || "").match(/\/(?:p|reel|tv)\/([^/?#]+)/);
    var code = hm ? hm[1] : "";
    var sid = String(id || ""), sbase = sid.split("_")[0];
    var rec = cap.byPk.get(sid) || (sbase && cap.byPk.get(sbase)) || cap.byCode.get(sid) || (code && cap.byCode.get(code));
    if (rec) return finish(rec);

    var scanned = scanScripts();
    rec = cap.byPk.get(sid) || (sbase && cap.byPk.get(sbase)) || cap.byCode.get(sid) || (code && cap.byCode.get(code));
    if (rec) return finish(rec);

    // permalink pages carry exactly one media; accept the page's own
    var permalink = /^\/(p|reel|tv|reels)\//.test(location.pathname) || /\/p\/|\/reel\/|\/tv\//.test(location.pathname);
    if (permalink && cap.last) return finish(cap.last);

    var inv = inlineVideo();
    if (permalink && inv) {
      return finish({
        items: [{ id: String(id), pk: String(id), taken_at: Math.floor(Date.now() / 1000), username: "instagram", url: inv.url, ext: "mp4", isVideo: true }],
        username: "instagram"
      });
    }

    // a currently mounted <video> with a real (non-blob) src
    try {
      var vs = document.querySelectorAll("video");
      for (var i = 0; i < vs.length; i++) {
        var src = vs[i].currentSrc || vs[i].src || "";
        if (src.indexOf("http") === 0) {
          return finish({ items: [{ id: String(id), pk: String(id), taken_at: Math.floor(Date.now() / 1000), username: "instagram", url: src, ext: extOf(src), isVideo: true }], username: "instagram" });
        }
      }
    } catch (e) {}

    if (permalink) {
      var mi = metaImage();
      if (mi) return finish({ items: [{ id: String(id), pk: String(id), taken_at: Math.floor(Date.now() / 1000), username: "instagram", url: mi.url, ext: mi.ext, isVideo: false }], username: "instagram" });
    }
    finish(permalink && scanned ? cap.last : null);
  }

  window.addEventListener("message", function (ev) {
    if (ev.source !== window) return;
    var d = ev.data;
    if (!d || d.type !== "IGDL_MEDIA_REQ" || !d.payload) return;
    var id = String(d.payload.id || "");
    var requestId = d.payload.requestId;
    var replied = false;
    function finish(info) {
      if (replied) return;
      replied = true;
      try { window.postMessage({ type: "IGDL_MEDIA_RES", payload: { requestId: requestId, info: info || null } }, "*"); } catch (e) {}
    }
    answer(id, finish, d.payload.href);
  });
})();
var parse=(function(){"use strict";function p(r){return r}class l{static STORAGE_KEYS={APP_ID:"__ig_app_id",WWW_CLAIM:"__ig_www_claim",HAS_REQUIRE:"__ig_has_require"};static RETRY_DELAYS={APP_ID:100,WWW_CLAIM:100,REQUIRE_CHECK:1e3};static _a=0;static _w=0;static _r=0;static init(){this.extractAppId(),this.extractWwwClaim(),this.checkRequire(),this.setupStorageListener()}static extractAppId=()=>{try{if(typeof window.require=="function"){const t=window.require("PolarisConfig").getIGAppID();sessionStorage.setItem(this.STORAGE_KEYS.APP_ID,t)}else if(++this._a<15)setTimeout(this.extractAppId,this.RETRY_DELAYS.APP_ID)}catch{if(++this._a<15)setTimeout(this.extractAppId,this.RETRY_DELAYS.APP_ID)}};static extractWwwClaim=()=>{try{if(typeof window.require=="function"){const t=window.require("PolarisWWWClaim").getWWWClaim();sessionStorage.setItem(this.STORAGE_KEYS.WWW_CLAIM,t)}else if(++this._w<15)setTimeout(this.extractWwwClaim,this.RETRY_DELAYS.WWW_CLAIM)}catch{if(++this._w<15)setTimeout(this.extractWwwClaim,this.RETRY_DELAYS.WWW_CLAIM)}};static checkRequire=()=>{const t=typeof window.require=="function"?"1":"",i=sessionStorage.getItem(this.STORAGE_KEYS.HAS_REQUIRE);t!==i&&sessionStorage.setItem(this.STORAGE_KEYS.HAS_REQUIRE,t),t||++this._r>=15||setTimeout(this.checkRequire,this.RETRY_DELAYS.REQUIRE_CHECK)};static setupStorageListener=()=>{window.addEventListener("storage",t=>{t.key&&!t.key.startsWith("__ig_")&&t.oldValue&&t.newValue&&(t.oldValue==="0"||t.newValue.startsWith("hmac.")||t.key.includes("www"))&&this.extractWwwClaim()})}}class a{static MAX_RECURSION_DEPTH=20;static isValidId(t){return typeof t=="string"&&/^\d+$/.test(t)}static extractId(t){if(!t)return null;const i=Object.keys(t).find(d=>d.startsWith("__reactFiber$"));if(!i)return null;const s=t[i];let e;try{if(e=s.return?.memoizedProps?.id,e&&this.isValidId(e)||(e=s.child?.memoizedProps?.id,e&&this.isValidId(e))||(e=s.return?.memoizedProps?.post?.id,e)||(e=s.return?.memoizedProps?.postId,e)||(e=s.return?.return?.memoizedProps?.videoFBID,e)||(e=s.return?.return?.memoizedProps?.id,e&&this.isValidId(e))||(e=this.recursiveFindId(s,this.MAX_RECURSION_DEPTH),e&&this.isValidId(e)))return e;if(e=this.recursiveFindKey(s,this.MAX_RECURSION_DEPTH),e)return this.extractIdFromKey(e)}catch{}return null}static recursiveFindId(t,i,s=0){return s>=i?t.memoizedProps?.id:t.memoizedProps?.id?t.memoizedProps.id:t.memoizedProps?.post?.id?t.memoizedProps.post.id:t.memoizedProps?.media?.pk?t.memoizedProps.media.pk:t.memoizedProps?.postId?t.memoizedProps.postId:t.id?t.id:t.return?this.recursiveFindId(t.return,i,s+1):null}static recursiveFindKey(t,i,s=0){return t.key||s>=i?t.key:t.return?this.recursiveFindKey(t.return,i,s+1):null}static extractIdFromKey(t){return/^\d+_\d+$/.test(t)?t.split("_")[0]:/^\d+$/.test(t)?t:null}}class o{static ATTRIBUTE_NAME="__igdl_id";static OBSERVER_RETRY_DELAY=50;observer=null;start(){this.observer=new MutationObserver(t=>{t.forEach(i=>{i.addedNodes[0]&&i.addedNodes[0].querySelector&&this.markElement(i.addedNodes[0]),i.target&&i.target.querySelector&&this.markElement(i.target)})}),this.startObserving()}stop(){this.observer&&(this.observer.disconnect(),this.observer=null)}startObserving=()=>{try{const t=document.querySelector("body");t?(this.observer.observe(t,{attributes:!0,childList:!0,subtree:!0}),this.markElement(t)):setTimeout(this.startObserving,o.OBSERVER_RETRY_DELAY)}catch{setTimeout(this.startObserving,o.OBSERVER_RETRY_DELAY)}};markElement(t){t.querySelector&&(this.markVideos(t),this.markArticles(t),this.markImages(t),this.markProfilePostLinks(t))}markVideos(t){t.querySelectorAll("video").forEach(s=>{const e=a.extractId(s);e&&a.isValidId(e)&&s.setAttribute(o.ATTRIBUTE_NAME,e)})}markArticles(t){t.querySelectorAll("article").forEach(s=>{const e=a.extractId(s);e&&a.isValidId(e)&&s.setAttribute(o.ATTRIBUTE_NAME,e)})}markImages(t){t.querySelectorAll("img").forEach(s=>{if(s.parentNode?.parentNode){const e=a.extractId(s.parentNode.parentNode);if(e&&a.isValidId(e)){s.setAttribute(o.ATTRIBUTE_NAME,e);return}}if(s.parentNode?.parentNode?.parentNode){const e=a.extractId(s.parentNode.parentNode.parentNode);e&&a.isValidId(e)&&s.setAttribute(o.ATTRIBUTE_NAME,e)}})}markProfilePostLinks(t){t.querySelectorAll('a._a6hd, main a[href*="/p/"], main a[href*="/reel/"], main a[href*="/tv/"]').forEach(s=>{const e=a.extractId(s);e&&a.isValidId(e)&&s.setAttribute(o.ATTRIBUTE_NAME,e)})}}class n{static instance=null;reelsMap=new Map;isInitialized=!1;constructor(){this.setupMessageListener()}static getInstance(){return n.instance||(n.instance=new n),n.instance}async init(){if(!this.isInitialized)try{await this.waitForAuth(),await this.fetchReelsTray(),this.isInitialized=!0}catch{}}async waitForAuth(){return new Promise(t=>{const i=()=>{const s=sessionStorage.getItem("__ig_app_id"),e=sessionStorage.getItem("__ig_www_claim");s&&e&&e!=="0"?t():setTimeout(i,100)};i()})}async fetchReelsTray(){const t=sessionStorage.getItem("__ig_app_id")||"936619743392459",i=sessionStorage.getItem("__ig_www_claim");if(!i||i==="0")throw new Error("Missing Instagram auth headers");try{const s=await fetch("https://www.instagram.com/api/v1/feed/reels_tray/",{headers:{"x-ig-app-id":t,"x-ig-www-claim":i}});if(!s.ok)throw new Error(`API request failed: ${s.status}`);const d=(await s.json()).tray||[];this.reelsMap.clear();for(const u of d)this.reelsMap.set(u.user.username,u.id)}catch(s){throw s}}getReelId(t){return this.reelsMap.get(t)||null}async refresh(){this.isInitialized=!1,await this.init()}setupMessageListener(){window.addEventListener("message",async t=>{if(t.source!==window)return;const i=t.data;if(!(!i||!i.type||!i.type.startsWith("IGDL_STORIES_")))switch(i.type){case"IGDL_STORIES_GET_REEL_ID":await this.handleGetReelId(i.payload);break;case"IGDL_STORIES_REFRESH":await this.handleRefresh();break}})}async handleGetReelId(t){const{username:i,requestId:s}=t;this.isInitialized||await this.init();const e=this.getReelId(i);window.postMessage({type:"IGDL_STORIES_REEL_ID_RESPONSE",payload:{requestId:s,username:i,reelId:e}},"*")}async handleRefresh(){await this.refresh(),window.postMessage({type:"IGDL_STORIES_REFRESH_COMPLETE",payload:{success:!0,mapSize:this.reelsMap.size}},"*")}}const h={matches:["*://*.instagram.com/*"],runAt:"document_start",world:"MAIN",main(){l.init(),new o().start(),n.getInstance()}};function E(){}function c(r,...t){}const I={debug:(...r)=>c(console.debug,...r),log:(...r)=>c(console.log,...r),warn:(...r)=>c(console.warn,...r),error:(...r)=>c(console.error,...r)};return(async()=>{try{return await h.main()}catch(r){throw I.error('The content script "parse" crashed on startup!',r),r}})()})();
parse;