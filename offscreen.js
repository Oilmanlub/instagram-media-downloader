"use strict";
const CRC_TAB = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(u8) {
  let c = 0xffffffff;
  for (let i = 0; i < u8.length; i++) c = CRC_TAB[(c ^ u8[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function buildZip(entries) {
  // ponytail: STORE (method 0) skips pointless Deflate on already-compressed JPG/MP4
  const enc = new TextEncoder(), parts = [], cds = [];
  const d = new Date();
  const dosTime = ((d.getHours() & 31) << 11) | ((d.getMinutes() & 63) << 5) | ((d.getSeconds() >> 1) & 31);
  const dosDate = (((Math.max(1980, d.getFullYear()) - 1980) & 127) << 9) | (((d.getMonth() + 1) & 15) << 5) | (d.getDate() & 31);
  let off = 0;
  for (const { name, data } of entries) {
    const nm = enc.encode(name), crc = crc32(data), sz = data.length;
    const lh = new Uint8Array(30 + nm.length), lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, sz, true);
    lv.setUint32(22, sz, true);
    lv.setUint16(26, nm.length, true);
    lh.set(nm, 30);
    parts.push(lh, data);

    const cd = new Uint8Array(46 + nm.length), cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, sz, true);
    cv.setUint32(24, sz, true);
    cv.setUint16(28, nm.length, true);
    cv.setUint32(42, off, true);
    cd.set(nm, 46);
    cds.push(cd);
    off += lh.length + sz;
  }
  const cdOff = off;
  let cdSz = 0;
  for (const cd of cds) { parts.push(cd); cdSz += cd.length; }
  const eocd = new Uint8Array(22), ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSz, true);
  ev.setUint32(16, cdOff, true);
  parts.push(eocd);
  return new Blob(parts, { type: "application/zip" });
}

async function fetchMediaBytes(url, asJpeg, signal) {
  const sig = signal && typeof AbortSignal?.any === "function"
    ? AbortSignal.any([signal, AbortSignal.timeout(25000)])
    : AbortSignal.timeout(25000);
  const r = await fetch(url, { credentials: "omit", signal: sig });
  if (!r.ok) throw new Error("HTTP " + r.status);
  const blob = await r.blob();
  if (asJpeg && /^image\//i.test(blob.type || "") && blob.type !== "image/jpeg") {
    try {
      const bmp = await createImageBitmap(blob);
      const cv = new OffscreenCanvas(bmp.width, bmp.height);
      cv.getContext("2d").drawImage(bmp, 0, 0);
      if (bmp.close) bmp.close();
      const jpg = await cv.convertToBlob({ type: "image/jpeg", quality: 0.95 });
      return new Uint8Array(await jpg.arrayBuffer());
    } catch {}
  }
  return new Uint8Array(await blob.arrayBuffer());
}

function uniqueName(used, raw) {
  if (!used.has(raw)) { used.add(raw); return raw; }
  const i = raw.lastIndexOf(".");
  const base = i > 0 ? raw.slice(0, i) : raw, ext = i > 0 ? raw.slice(i) : "";
  for (let n = 2; ; n++) {
    const cand = `${base}_${n}${ext}`;
    if (!used.has(cand)) { used.add(cand); return cand; }
  }
}

const MAX_ZIP_BYTES = 200 * 1024 * 1024;
const MAX_ZIP_ITEMS = 100;
const activeJobs = new Map();

async function runZipJob(jobId, items, port, opts = {}) {
  const ac = new AbortController();
  activeJobs.set(jobId, ac);
  const maxBytes = opts.maxBytes > 0 ? opts.maxBytes : MAX_ZIP_BYTES;
  const maxItems = opts.maxItems > 0 ? opts.maxItems : MAX_ZIP_ITEMS;
  const entries = new Array(items.length);
  const okIds = new Array(items.length);
  let next = 0, firstErr = null;

  async function worker() {
    while (!ac.signal.aborted) {
      const idx = next++;
      if (idx >= items.length) return;
      const it = items[idx];
      try {
        const asJpg = /\.jpe?g$/i.test(it.filename || "");
        const data = await fetchMediaBytes(it.url, asJpg, ac.signal);
        entries[idx] = { name: it.filename, data };
        if (it.id) okIds[idx] = String(it.id);
      } catch (e) {
        if (!firstErr) firstErr = e;
      }
      try { port.postMessage({ type: "tick", jobId }); } catch {}
    }
  }

  try {
    await Promise.all(Array.from({ length: Math.min(4, items.length) }, worker));
    if (ac.signal.aborted) {
      port.postMessage({ type: "cancelled", jobId });
      return;
    }

    // Partition fetched entries into memory-safe chunks (single part when small)
    const chunks = [];
    let curEntries = [], curIds = [], curBytes = 0, used = new Set();
    for (let i = 0; i < entries.length; i++) {
      const ent = entries[i];
      entries[i] = null; // release reference early
      if (!ent) continue;
      if (curEntries.length > 0 && (curEntries.length >= maxItems || curBytes + ent.data.length > maxBytes)) {
        chunks.push({ entries: curEntries, okIds: curIds });
        curEntries = [];
        curIds = [];
        curBytes = 0;
        used = new Set();
      }
      curEntries.push({ name: uniqueName(used, ent.name), data: ent.data });
      if (okIds[i]) curIds.push(okIds[i]);
      curBytes += ent.data.length;
    }
    if (curEntries.length > 0) chunks.push({ entries: curEntries, okIds: curIds });
    if (!chunks.length) throw firstErr || new Error("No files could be downloaded");

    const totalParts = chunks.length;
    for (let p = 0; p < totalParts; p++) {
      if (ac.signal.aborted) {
        port.postMessage({ type: "cancelled", jobId });
        return;
      }
      const chunk = chunks[p];
      const blobUrl = URL.createObjectURL(buildZip(chunk.entries));
      chunk.entries.length = 0;
      const isLast = p === totalParts - 1;
      port.postMessage({
        type: isLast ? "done" : "part",
        jobId,
        partIndex: p + 1,
        totalParts,
        blobUrl,
        count: chunk.okIds.length || chunk.entries.length,
        okIds: chunk.okIds
      });
    }
  } catch (e) {
    port.postMessage({ type: "error", jobId, error: e?.message || String(e) });
  } finally {
    activeJobs.delete(jobId);
  }
}

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== "igdl-offscreen-zip") return;
  port.onMessage.addListener(msg => {
    if (msg?.type === "start") runZipJob(msg.jobId, msg.items || [], port, { maxBytes: msg.maxBytes, maxItems: msg.maxItems });
    else if (msg?.type === "cancel") activeJobs.get(msg.jobId)?.abort();
    else if (msg?.type === "revoke" && msg.blobUrl) {
      try { URL.revokeObjectURL(msg.blobUrl); } catch {}
    }
  });
});

// Keep backwards compatibility with direct one-shot message if needed
chrome.runtime.onMessage.addListener(msg => {
  if (msg?.type === "REVOKE_BLOB" && msg.blobUrl) {
    try { URL.revokeObjectURL(msg.blobUrl); } catch {}
  }
  return false;
});
