import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

function readRepoFile(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

// ---------------------------------------------------------------------------
// 1. Static / Manifest / Security / Hygiene Checks
// ---------------------------------------------------------------------------
test("manifest.json is valid MV3 with expected permissions and no update_url", () => {
  const manifest = JSON.parse(readRepoFile("manifest.json"));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.update_url, undefined);
  assert.ok(manifest.permissions.includes("downloads"));
  assert.ok(manifest.permissions.includes("storage"));
  assert.ok(manifest.permissions.includes("offscreen"));
  assert.ok(manifest.host_permissions.includes("*://*.instagram.com/*"));
  assert.ok(manifest.host_permissions.includes("*://*.fbcdn.net/*"));
});

test("no external telemetry/promo URLs or dead 2019 query_hash remain in runtime JS", () => {
  const files = [
    "background.js",
    "offscreen.js",
    "content-scripts/parse.js",
    "content-scripts/dom.js",
    "chunks/popup-lcpojFKI.js",
  ];
  for (const f of files) {
    const src = readRepoFile(f);
    assert.equal(/imagetranslator\.com/i.test(src), false, `${f} must not reference imagetranslator.com`);
    assert.equal(/477b65a610463740ccdb83135b2014db/.test(src), false, `${f} must not contain dead 2019 query_hash`);
  }
});

test("all _locales/*/messages.json files are valid JSON", () => {
  const localesDir = path.join(ROOT, "_locales");
  const entries = fs.readdirSync(localesDir, { withFileTypes: true }).filter(d => d.isDirectory());
  assert.ok(entries.length > 0);
  for (const dir of entries) {
    const p = path.join(localesDir, dir.name, "messages.json");
    const data = JSON.parse(fs.readFileSync(p, "utf8"));
    assert.ok(typeof data === "object" && data !== null);
  }
});

// ---------------------------------------------------------------------------
// 2. content-scripts/parse.js — Capture, Ranking, Permalink Fallback, Lazy Stories
// ---------------------------------------------------------------------------
function loadParseSandbox({
  pathname = "/p/ABC123/",
  scripts = [],
  videos = [],
  metas = [],
  fetchImpl = async () => ({ ok: true, json: async () => ({}), clone() { return this; } }),
  sessionInit = {},
} = {}) {
  const listeners = new Map();
  const posted = [];
  const store = { ...sessionInit };

  const sandbox = {
    console,
    Map,
    Set,
    BigInt,
    Date,
    Math,
    JSON,
    Promise,
    setTimeout,
    clearTimeout,
    URL,
    location: { pathname },
    sessionStorage: {
      getItem: k => (k in store ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
    },
    window: null,
    document: {
      readyState: "complete",
      documentElement: { innerHTML: "" },
      addEventListener: () => {},
      querySelector: sel => (sel === "body" ? { querySelectorAll: () => [], querySelector: () => null } : null),
      querySelectorAll: sel => {
        if (sel.includes('script[type="application/json"]')) return scripts.map(textContent => ({ textContent }));
        if (sel === "video") return videos;
        if (sel.includes("og:image")) return metas.map(c => ({ getAttribute: () => c }));
        return [];
      },
    },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    fetch: fetchImpl,
    XMLHttpRequest: class {
      open() {}
      send() {}
      addEventListener() {}
      getResponseHeader() { return ""; }
    },
  };
  sandbox.window = sandbox;
  sandbox.addEventListener = (type, fn) => {
    if (!listeners.has(type)) listeners.set(type, []);
    listeners.get(type).push(fn);
  };
  sandbox.postMessage = (data) => {
    posted.push(data);
    const winRef = sandbox.__vmWin || sandbox;
    for (const fn of listeners.get("message") || []) {
      fn({ source: winRef, data });
    }
  };
  sandbox.require = (name) => {
    if (name === "PolarisConfig") return { getIGAppID: () => "936619743392459" };
    if (name === "PolarisWWWClaim") return { getWWWClaim: () => "hmac.testclaim" };
    return {};
  };

  vm.createContext(sandbox);
  sandbox.__vmWin = vm.runInContext("window", sandbox);
  vm.runInContext(readRepoFile("content-scripts/parse.js"), sandbox);
  return { sandbox, posted, store, listeners };
}

test("parse.js ranks uncapped original image above stp= capped renditions and skips manifests", async () => {
  const payload = {
    pk: "4047473905007716693",
    code: "TESTCODE1",
    user: { username: "sample_user" },
    image_versions2: {
      candidates: [
        { url: "https://scontent.fbcdn.net/v/t51/img_s750x750.jpg?stp=dst-jpg_e35_s750x750&_nc_ht=scontent.fbcdn.net" },
        { url: "https://scontent.fbcdn.net/v/t51/img_orig.jpg?_nc_ht=scontent.fbcdn.net" },
        { url: "https://scontent.fbcdn.net/v/t51/img_p1080x1080.jpg?stp=dst-jpg_p1080x1080&_nc_ht=scontent.fbcdn.net" },
      ],
    },
  };
  const { sandbox, posted } = loadParseSandbox({
    scripts: [JSON.stringify({ data: { xdt_api: payload } })],
  });

  sandbox.postMessage({
    type: "IGDL_MEDIA_REQ",
    payload: { id: "4047473905007716693", requestId: "r1", href: "/p/TESTCODE1/" },
  });
  const res = posted.find(m => m.type === "IGDL_MEDIA_RES" && m.payload.requestId === "r1");
  assert.ok(res?.payload?.info);
  assert.equal(res.payload.info.items[0].url, "https://scontent.fbcdn.net/v/t51/img_orig.jpg?_nc_ht=scontent.fbcdn.net");
  assert.equal(res.payload.info.username, "sample_user");
});

test("parse.js handles carousel_media and edge_sidecar_to_children", () => {
  const carousel = {
    pk: "123456789012345678",
    code: "CAR1",
    owner: { username: "alice" },
    edge_sidecar_to_children: {
      edges: [
        { node: { pk: "111", display_url: "https://cdn.fbcdn.net/1.jpg" } },
        { node: { pk: "222", video_url: "https://cdn.fbcdn.net/2.mp4" } },
      ],
    },
  };
  const { sandbox, posted } = loadParseSandbox({
    scripts: [JSON.stringify(carousel)],
  });
  sandbox.postMessage({
    type: "IGDL_MEDIA_REQ",
    payload: { id: "123456789012345678", requestId: "r2", href: "/p/CAR1/" },
  });
  const res = posted.find(m => m.type === "IGDL_MEDIA_RES" && m.payload.requestId === "r2");
  assert.equal(res.payload.info.items.length, 2);
  assert.equal(res.payload.info.items[0].isVideo, false);
  assert.equal(res.payload.info.items[1].isVideo, true);
});

test("parse.js does NOT call reels_tray on startup; fetches lazily on IGDL_STORIES_GET_REEL_ID", async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    return {
      ok: true,
      json: async () => ({ tray: [{ id: "998877", user: { username: "story_user" } }] }),
      clone() { return this; },
    };
  };

  const { sandbox, posted } = loadParseSandbox({
    fetchImpl,
    sessionInit: { __ig_app_id: "936619743392459", __ig_www_claim: "hmac.abc" },
  });

  await new Promise(r => setTimeout(r, 30));
  assert.equal(calls.filter(u => u.includes("reels_tray")).length, 0, "reels_tray must not be fetched eagerly at startup");

  sandbox.postMessage({
    type: "IGDL_STORIES_GET_REEL_ID",
    payload: { username: "story_user", requestId: "s1" },
  });
  await new Promise(r => setTimeout(r, 40));
  assert.equal(calls.filter(u => u.includes("reels_tray")).length, 1, "reels_tray should be fetched lazily on story request");
  const res = posted.find(m => m.type === "IGDL_STORIES_REEL_ID_RESPONSE" && m.payload.requestId === "s1");
  assert.equal(res.payload.reelId, "998877");
});

// ---------------------------------------------------------------------------
// 3. offscreen.js — CRC32, ZIP Builder, Deduplication, Chunked Multi-Part ZIP
// ---------------------------------------------------------------------------
function loadOffscreenSandbox({ fetchImpl } = {}) {
  const connectListeners = [];
  const msgListeners = [];
  const blobs = new Map();
  let blobCounter = 0;

  class FakeBlob {
    constructor(parts, opts = {}) {
      this._parts = parts;
      this.type = opts.type || "";
    }
    async arrayBuffer() {
      const bufs = [];
      for (const p of this._parts) {
        if (p instanceof Uint8Array) bufs.push(Buffer.from(p));
        else if (p instanceof ArrayBuffer) bufs.push(Buffer.from(p));
        else bufs.push(Buffer.from(String(p)));
      }
      const total = Buffer.concat(bufs);
      return total.buffer.slice(total.byteOffset, total.byteOffset + total.byteLength);
    }
  }

  const sandbox = {
    console,
    Uint8Array,
    Uint32Array,
    DataView,
    ArrayBuffer,
    TextEncoder,
    TextDecoder,
    Map,
    Set,
    Promise,
    AbortController,
    AbortSignal,
    Blob: FakeBlob,
    URL: {
      createObjectURL: (b) => {
        const u = `blob:offscreen/${++blobCounter}`;
        blobs.set(u, b);
        return u;
      },
      revokeObjectURL: (u) => { blobs.delete(u); },
    },
    fetch: fetchImpl || (async () => ({ ok: true, blob: async () => new FakeBlob([new Uint8Array([1, 2, 3])], { type: "image/jpeg" }) })),
    createImageBitmap: async () => ({ width: 2, height: 2, close() {} }),
    OffscreenCanvas: class {
      getContext() { return { drawImage() {} }; }
      async convertToBlob() { return new FakeBlob([new Uint8Array([0xff, 0xd8, 0xff])], { type: "image/jpeg" }); }
    },
    chrome: {
      runtime: {
        onConnect: { addListener: fn => connectListeners.push(fn) },
        onMessage: { addListener: fn => msgListeners.push(fn) },
      },
    },
  };

  vm.createContext(sandbox);
  vm.runInContext(readRepoFile("offscreen.js"), sandbox);
  return { sandbox, connectListeners, msgListeners, blobs };
}

test("offscreen.js crc32 matches standard IEEE 802.3 vector and buildZip creates valid STORE archive", async () => {
  const { sandbox } = loadOffscreenSandbox();
  const vec = new TextEncoder().encode("123456789");
  assert.equal(sandbox.crc32(vec), 0xcbf43926);

  const zipBlob = sandbox.buildZip([
    { name: "user_2026-12-08_4047473905007716693.jpg", data: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]) },
  ]);
  const ab = await zipBlob.arrayBuffer();
  const dv = new DataView(ab);
  assert.equal(dv.getUint32(0, true), 0x04034b50); // Local file header
  assert.equal(dv.getUint32(ab.byteLength - 22, true), 0x06054b50); // EOCD
});

test("offscreen.js runZipJob splits large batches into multi-part ZIPs when exceeding maxItems", async () => {
  const { connectListeners, blobs } = loadOffscreenSandbox({
    fetchImpl: async (url, opts) => {
      assert.equal(opts.credentials, "omit");
      return {
        ok: true,
        blob: async () => ({
          type: "image/jpeg",
          arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
        }),
      };
    },
  });

  const portMessages = [];
  const portListeners = [];
  const fakePort = {
    name: "igdl-offscreen-zip",
    onMessage: { addListener: fn => portListeners.push(fn) },
    postMessage: m => portMessages.push(m),
  };
  connectListeners[0](fakePort);

  const items = [
    { id: "1000000000000000001", url: "https://cdn.fbcdn.net/1.jpg", filename: "a_1.jpg" },
    { id: "1000000000000000002", url: "https://cdn.fbcdn.net/2.jpg", filename: "a_2.jpg" },
    { id: "1000000000000000003", url: "https://cdn.fbcdn.net/3.jpg", filename: "a_3.jpg" },
  ];
  portListeners[0]({ type: "start", jobId: "job1", items, maxItems: 2 });

  await new Promise(r => setTimeout(r, 80));
  const parts = portMessages.filter(m => m.type === "part");
  const done = portMessages.find(m => m.type === "done");
  assert.equal(parts.length, 1, "should emit 1 intermediate part when 3 items split by maxItems=2");
  assert.equal(parts[0].count, 2);
  assert.ok(done, "should emit final done message");
  assert.equal(done.count, 1);
  assert.equal(done.totalParts, 2);
  assert.equal(blobs.size, 2);
});

// ---------------------------------------------------------------------------
// 4. background.js — Filename Suggestion, Duplicate ZIP Scanning, Multi-Part zPort
// ---------------------------------------------------------------------------
function loadBackgroundSandbox({ zipBytesByPath = {}, isFileAllowed = true } = {}) {
  const storageData = {};
  const downloads = new Map();
  let dlSeq = 0;
  const dlChangedListeners = [];
  const detListeners = [];
  const msgListeners = [];
  const connectListeners = [];

  const sandbox = {
    console,
    Map,
    Set,
    Uint8Array,
    DataView,
    TextDecoder,
    Promise,
    Date,
    Math,
    String,
    RegExp,
    encodeURI,
    btoa: (s) => Buffer.from(s, "binary").toString("base64"),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    fetch: async (url) => {
      for (const [k, bytes] of Object.entries(zipBytesByPath)) {
        if (url.includes(k)) {
          return {
            ok: true,
            arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
          };
        }
      }
      return { ok: false, status: 404 };
    },
    chrome: {
      runtime: {
        id: "test-ext-id",
        lastError: null,
        onInstalled: { addListener() {} },
        onMessage: { addListener: fn => msgListeners.push(fn) },
        onConnect: { addListener: fn => connectListeners.push(fn) },
        getContexts: async () => [{ contextType: "OFFSCREEN_DOCUMENT" }],
        connect: () => ({ onMessage: { addListener() {} }, postMessage() {}, disconnect() {} }),
        sendMessage: async () => {},
      },
      extension: {
        isAllowedFileSchemeAccess: async () => isFileAllowed,
      },
      storage: {
        local: {
          get: async (k) => ({ [k]: storageData[k] }),
          set: async (obj) => { Object.assign(storageData, obj); },
          remove: async (k) => { delete storageData[k]; },
        },
      },
      downloads: {
        onDeterminingFilename: { addListener: fn => detListeners.push(fn) },
        onChanged: { addListener: fn => dlChangedListeners.push(fn), removeListener() {} },
        download: (opts, cb) => {
          const id = ++dlSeq;
          downloads.set(id, { id, filename: opts.filename, state: "complete", exists: true, byExtensionId: "test-ext-id" });
          cb(id);
        },
        search: async (q) => {
          if (q.id !== undefined) return downloads.has(q.id) ? [downloads.get(q.id)] : [];
          return [...downloads.values()].filter(d => (!q.state || d.state === q.state));
        },
      },
    },
  };

  vm.createContext(sandbox);
  const bgSrc = readRepoFile("background.js").replace(
    /d\.main\(\)\}\)\(\);background;/,
    "globalThis.__bgExports={scanZipIds,getExistingIds,partZipName,recordDl,toJpegIfNeeded};d.main()})();background;"
  );
  vm.runInContext(bgSrc, sandbox);
  return { sandbox, bg: sandbox.__bgExports, downloads, storageData, msgListeners, detListeners };
}

test("background.js scanZipIds reads media IDs back out of offscreen.js buildZip output", async () => {
  const { sandbox: off } = loadOffscreenSandbox();
  const zipBlob = off.buildZip([
    { name: "alice_2026-12-08_4047473905007716693.jpg", data: new Uint8Array([1, 2, 3]) },
    { name: "alice_2026-12-09_4047473905007716999.mp4", data: new Uint8Array([4, 5, 6]) },
  ]);
  const ab = await zipBlob.arrayBuffer();
  const zipBytes = new Uint8Array(ab);

  const { bg } = loadBackgroundSandbox({
    zipBytesByPath: { "Instagram/alice/alice.zip": zipBytes },
  });
  const ids = await bg.scanZipIds("C:/Users/Test/Downloads/Instagram/alice/alice.zip");
  assert.deepEqual([...ids], ["4047473905007716693", "4047473905007716999"]);
});

// ---------------------------------------------------------------------------
// 5. content-scripts/dom.js — Templates, Snowflake Dates, 429 Backoff, Caps
// ---------------------------------------------------------------------------
function makeFakeEl(tag = "div") {
  const el = {
    tagName: String(tag).toUpperCase(),
    style: {},
    children: [],
    childNodes: [],
    parentNode: null,
    nextSibling: null,
    previousSibling: null,
    content: null,
    nodeType: 1,
    innerHTML: "",
    textContent: "",
    get firstChild() { return el.childNodes[0] || null; },
    get lastChild() { return el.childNodes[el.childNodes.length - 1] || null; },
    classList: { add() {}, remove() {}, contains: () => false },
    addEventListener() {},
    removeEventListener() {},
    postMessage() {},
    setAttribute() {},
    removeAttribute() {},
    getAttribute: () => null,
    append(...nodes) { for (const n of nodes) el.appendChild(n); },
    prepend(...nodes) { for (const n of nodes) el.appendChild(n); },
    appendChild(n) { if (n && typeof n === "object") { n.parentNode = el; el.childNodes.push(n); el.children.push(n); } return n; },
    insertBefore(n) { return el.appendChild(n); },
    removeChild(n) { return n; },
    cloneNode() { return makeFakeEl(tag); },
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
    getBoundingClientRect: () => ({ left: 0, top: 0, bottom: 100, width: 100, height: 100 }),
  };
  return el;
}

function loadDomSandbox({
  pathname = "/sample_user/",
  settings = {},
  fetchImpl,
  docOverrides = {},
} = {}) {
  const store = { __ig_app_id: "936619743392459", __ig_www_claim: "hmac.test" };
  const sentMessages = [];
  const downloadsSent = [];
  const fakeBody = makeFakeEl("body");
  fakeBody.scrollHeight = 1000;

  const sandbox = {
    console,
    Map,
    Set,
    BigInt,
    Date,
    Math,
    JSON,
    Promise,
    AbortController,
    AbortSignal,
    Error,
    Number,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    addEventListener() {},
    removeEventListener() {},
    postMessage() {},
    scrollY: 0,
    innerHeight: 800,
    scrollTo() {},
    scrollBy() {},
    Event: class {},
    CustomEvent: class {},
    Node: class {},
    Element: class {},
    HTMLElement: class {},
    SVGElement: class {},
    HTMLVideoElement: class {},
    HTMLImageElement: class {},
    navigator: { language: "en-US", userAgent: "Mozilla/5.0" },
    getComputedStyle: () => ({}),
    requestAnimationFrame: cb => setTimeout(cb, 0),
    cancelAnimationFrame: id => clearTimeout(id),
    location: { pathname, href: `https://www.instagram.com${pathname}` },
    sessionStorage: {
      getItem: k => (k in store ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
    },
    window: null,
    document: {
      readyState: "complete",
      documentElement: { lang: "en", scrollHeight: 1000 },
      body: fakeBody,
      addEventListener() {},
      removeEventListener() {},
      createElement: tag => {
        const el = makeFakeEl(tag);
        if (tag === "template") el.content = makeFakeEl("fragment");
        return el;
      },
      createElementNS: (_ns, tag) => makeFakeEl(tag),
      createTextNode: text => ({ nodeValue: String(text), parentNode: null }),
      createComment: text => ({ nodeValue: String(text), parentNode: null }),
      getElementById: () => null,
      querySelector: sel => (docOverrides.querySelector ? docOverrides.querySelector(sel) : null),
      querySelectorAll: sel => (docOverrides.querySelectorAll ? docOverrides.querySelectorAll(sel) : []),
    },
    MutationObserver: class { observe() {} disconnect() {} },
    fetch: fetchImpl || (async () => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({}) })),
    chrome: {
      runtime: {
        id: "test-ext-id",
        lastError: null,
        onMessage: { addListener() {} },
        sendMessage: (msg, cb) => {
          sentMessages.push(msg);
          if (msg.type === "DOWNLOAD_FILE") downloadsSent.push(msg);
          if (cb) {
            if (msg.type === "GET_EXISTING_IDS") cb({ ids: [] });
            else cb({ success: true, downloadId: downloadsSent.length });
          }
        },
        connect: () => ({ onMessage: { addListener() {} }, onDisconnect: { addListener() {} }, postMessage() {}, disconnect() {} }),
      },
      storage: {
        sync: { get: async () => ({ downloadSettings: settings }) },
        local: { get: async () => ({}), set: async () => {} },
      },
    },
  };
  sandbox.window = sandbox;

  vm.createContext(sandbox);
  const patchedSrc = readRepoFile("content-scripts/dom.js").replace(
    /return Rd\}\)\(\);/,
    "globalThis.__igdlExports={je,de,Md,Cl,Be,igdlFetchWithBackoff,igdlJitter,igdlRateProfile};return Rd})();"
  );
  vm.runInContext(patchedSrc, sandbox);
  return { sandbox, exp: sandbox.__igdlExports, downloadsSent, sentMessages };
}

test("dom.js de.metaOf / fillTags / generateFilename / generateSubfolder work accurately", () => {
  const { exp } = loadDomSandbox();
  const item = {
    pk: "4047473905007716693",
    username: "sample_user",
    url: "https://scontent.fbcdn.net/v/photo.webp",
    ext: "jpg",
    isVideo: false,
  };
  const meta = exp.de.metaOf(item, 1);
  assert.equal(meta.username, "sample_user");
  assert.equal(meta.id, "4047473905007716693");
  assert.equal(meta.date, "2026-12-08");
  assert.equal(meta.ext, "jpg");

  // Index omitted when absent
  assert.equal(
    exp.de.generateFilename(item, undefined, "{username}_{date}_{id}_{index}"),
    "sample_user_2026-12-08_4047473905007716693.jpg"
  );
  assert.equal(
    exp.de.generateFilename(item, 3, "{username}_{date}_{id}_{index}"),
    "sample_user_2026-12-08_4047473905007716693_3.jpg"
  );
  assert.equal(
    exp.de.cleanPath("../evil/<bad>:path/a\\b"),
    "evil/badpath/a/b"
  );
  assert.equal(
    exp.de.generateSubfolder("username", item, "Instagram", "owner_user"),
    "Instagram/owner_user"
  );
});

test("dom.js je.getBestMediaUrl and getBestMediaDataItem pick uncapped original over stp= capped", () => {
  const { exp } = loadDomSandbox();
  const post = {
    image_versions2: {
      candidates: [
        { url: "https://cdn.fbcdn.net/a.jpg?stp=dst-jpg_p1080x1080" },
        { url: "https://cdn.fbcdn.net/orig.jpg" },
      ],
    },
  };
  assert.equal(exp.je.getBestMediaUrl(post), "https://cdn.fbcdn.net/orig.jpg");
  assert.equal(exp.je.getBestMediaDataItem({ media_type: 1, ...post }).url, "https://cdn.fbcdn.net/orig.jpg");
});

test("dom.js je.appendToItems retries HTTP 429 with backoff and succeeds", async () => {
  let attempt = 0;
  const { exp } = loadDomSandbox({
    fetchImpl: async () => {
      attempt++;
      if (attempt === 1) {
        return { ok: false, status: 429, headers: { get: k => (k.toLowerCase() === "retry-after" ? "0" : null) } };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({
          more_available: false,
          items: [{ id: "111_222", pk: "111", user: { username: "u" }, image_versions2: { candidates: [{ url: "https://cdn.fbcdn.net/x.jpg" }] } }],
        }),
      };
    },
  });

  const out = [];
  const [nextId, count] = await exp.je.appendToItems("u", undefined, out);
  assert.equal(attempt, 2);
  assert.equal(nextId, undefined);
  assert.equal(count, 1);
  assert.equal(out.length, 1);
});

test("dom.js Md.handleDownloadAll enforces maxBatchItems cap and mediaFilter", async () => {
  const { exp, downloadsSent } = loadDomSandbox({
    settings: { maxBatchItems: 2, mediaFilter: "image", downloadAsZip: false, enableSubfolders: false },
    fetchImpl: async (url) => {
      if (url.includes("web_profile_info")) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => ({
            data: { user: { username: "sample_user", profile_pic_url: "", edge_owner_to_timeline_media: { count: 10 }, id: "1" } },
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({
          more_available: true,
          next_max_id: "cursor_2",
          items: [
            { id: "1001", pk: "1001", user: { username: "sample_user" }, image_versions2: { candidates: [{ url: "https://cdn.fbcdn.net/1.jpg" }] } },
            { id: "1002", pk: "1002", user: { username: "sample_user" }, video_versions: [{ url: "https://cdn.fbcdn.net/2.mp4" }] },
            { id: "1003", pk: "1003", user: { username: "sample_user" }, image_versions2: { candidates: [{ url: "https://cdn.fbcdn.net/3.jpg" }] } },
            { id: "1004", pk: "1004", user: { username: "sample_user" }, image_versions2: { candidates: [{ url: "https://cdn.fbcdn.net/4.jpg" }] } },
          ],
        }),
      };
    },
  });

  const md = new exp.Md();
  const fakeBtn = {
    nodeType: 1,
    innerHTML: "",
    textContent: "",
    get firstChild() { return el.childNodes[0] || null; },
    get lastChild() { return el.childNodes[el.childNodes.length - 1] || null; },
    classList: { add() {}, remove() {}, contains: () => false },
    querySelector: () => ({ textContent: "Download All" }),
  };
  await md.handleDownloadAll(fakeBtn);
  // Video item 1002 filtered out; maxBatchItems=2 caps images to 1001 and 1003 (stops before cursor_2)
  assert.equal(downloadsSent.length, 2);
  assert.deepEqual(downloadsSent.map(d => d.mediaId), ["1001", "1003"]);
});

// ---------------------------------------------------------------------------
// 6. chunks/popup-lcpojFKI.js — maxBatchItems default & UI option present
// ---------------------------------------------------------------------------
test("popup-lcpojFKI.js includes maxBatchItems, rateLimitMode defaults and UI selectors", () => {
  const popup = readRepoFile("chunks/popup-lcpojFKI.js");
  assert.ok(popup.includes("maxBatchItems:0"), "popup defaults should include maxBatchItems:0");
  assert.ok(popup.includes("Max Posts (Download All)"), "popup UI should include Max Posts (Download All) selector");
  assert.ok(popup.includes('rateLimitMode:"balanced"'), "popup defaults should include rateLimitMode:\"balanced\"");
  assert.ok(popup.includes("Rate Limit / Speed"), "popup UI should include Rate Limit / Speed selector");
});

test("dom.js igdlRateProfile returns distinct fast, balanced, and safe pacing profiles", () => {
  const { exp } = loadDomSandbox();
  const fast = exp.igdlRateProfile("fast");
  const balanced = exp.igdlRateProfile("balanced");
  const safe = exp.igdlRateProfile("safe");
  const fallback = exp.igdlRateProfile("unknown");

  assert.ok(fast.pageMin < balanced.pageMin && balanced.pageMin < safe.pageMin);
  assert.ok(fast.itemImg < balanced.itemImg && balanced.itemImg < safe.itemImg);
  assert.ok(fast.backoffBase < balanced.backoffBase && balanced.backoffBase < safe.backoffBase);
  assert.deepEqual({ ...fallback }, { ...balanced });
});

// ---------------------------------------------------------------------------
// 7. Additional Feature & Edge-Case Tests
// ---------------------------------------------------------------------------
test("background.js partZipName & getExistingIds handle single/multi-part ZIPs and deduplication", async () => {
  const { sandbox: off } = loadOffscreenSandbox();
  const zipBlob = off.buildZip([
    { name: "bob_2026-12-08_5555555555555555555.jpg", data: new Uint8Array([1, 2]) },
  ]);
  const ab = await zipBlob.arrayBuffer();
  const zipBytes = new Uint8Array(ab);

  const { bg, downloads } = loadBackgroundSandbox({
    zipBytesByPath: { "Instagram/bob/bob.zip": zipBytes },
  });
  assert.equal(bg.partZipName("Instagram/bob/bob.zip", 1, 1), "Instagram/bob/bob.zip");
  assert.equal(bg.partZipName("Instagram/bob/bob.zip", 2, 3), "Instagram/bob/bob_part2.zip");

  downloads.set(99, {
    id: 99,
    filename: "C:/Users/Test/Downloads/Instagram/bob/bob.zip",
    state: "complete",
    exists: true,
    byExtensionId: "test-ext-id",
  });
  const found = await new Promise(res => bg.getExistingIds("Instagram/bob", res));
  assert.ok(found.ids.includes("5555555555555555555"));
});

test("offscreen.js uniqueName deduplicates collisions and fetchMediaBytes transcodes non-JPEG to JPEG", async () => {
  const { sandbox } = loadOffscreenSandbox({
    fetchImpl: async () => ({
      ok: true,
      blob: async () => ({
        type: "image/webp",
        arrayBuffer: async () => new Uint8Array([9, 9]).buffer,
      }),
    }),
  });
  const used = new Set();
  assert.equal(sandbox.uniqueName(used, "photo.jpg"), "photo.jpg");
  assert.equal(sandbox.uniqueName(used, "photo.jpg"), "photo_2.jpg");
  assert.equal(sandbox.uniqueName(used, "photo.jpg"), "photo_3.jpg");

  const bytes = await sandbox.fetchMediaBytes("https://cdn.fbcdn.net/img.webp", true);
  assert.deepEqual([...bytes], [0xff, 0xd8, 0xff]);
});

test("dom.js je.getDownloadInfo falls back to DOM article image when API/cache miss", async () => {
  const fakeImg = {
    closest: () => null,
    getAttribute: k => (k === "srcset" ? "https://cdn.fbcdn.net/small.jpg 480w, https://cdn.fbcdn.net/big.jpg 1080w" : null),
    currentSrc: "https://cdn.fbcdn.net/small.jpg",
    naturalWidth: 480,
  };
  const fakeArticle = {
    querySelector: () => null,
    querySelectorAll: sel => (sel === "img" ? [fakeImg] : []),
  };
  const { exp } = loadDomSandbox({
    pathname: "/p/XYZ123/",
    docOverrides: {
      querySelector: sel => (sel === "article" ? fakeArticle : null),
    },
  });
  const info = await exp.je.getDownloadInfo("non_numeric_code");
  assert.equal(info.items[0].url, "https://cdn.fbcdn.net/big.jpg");
});

test("dom.js Cl.parseStoriesUrl & isStoriesPage validate story URLs", () => {
  const { exp } = loadDomSandbox({ pathname: "/stories/sample_user/123456/" });
  const cl = new exp.Cl();
  assert.equal(exp.Cl.isStoriesPage(), true);
  const parsed = cl.parseStoriesUrl("/stories/sample_user/123456/");
  assert.deepEqual({ ...parsed }, { username: "sample_user", initial_media_id: "123456" });
  assert.equal(cl.isValidStoriesPage({ username: "highlights" }), false);
  assert.equal(cl.isValidStoriesPage({ username: "sample_user" }), true);
});
