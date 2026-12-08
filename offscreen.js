// Holds the baby LLM for as long as the browser session needs it and answers
// ranking requests relayed by the service worker, one at a time. Decisions are
// cached; context-free ones (a word's ß spelling) by word, so a page full of
// "Strasse" costs one call.
import { load, score, eszett, MODEL } from './llm.js';

const state = { status: 'idle', progress: 0, decided: 0, error: null, model: MODEL };
const cache = globalThis.HD_CACHE ? new globalThis.HD_CACHE.S3FIFOCache(24000) : new Map();
const log = [];   // what the model recently did, for the popup

const tabEpoch = new Map();
const bumpTab = id => { if (id != null) tabEpoch.set(id, (tabEpoch.get(id) || 0) + 1); };
const isStaleTask = t => t.tabId != null && (tabEpoch.get(t.tabId) || 0) !== t.epoch;

function note(entry) {
  log.unshift(entry);
  log.length = Math.min(log.length, 20);
}
let started = null;
const rankQueue = [];
let rankRunning = false;
let rankSeq = 0;
const yieldTick = () => new Promise(r => setTimeout(r, 0));

function ensure() {
  started ??= (async () => {
    state.status = 'loading';
    state.progress = 0;
    try {
      await load(p => {
        if (p.status === 'progress' && /\.onnx/.test(p.file || '')) state.progress = Math.round(p.progress || 0);
      });
      state.status = 'ready';
      state.progress = 100;
    } catch (e) {
      state.status = 'error';
      state.error = String(e?.message || e);
      started = null;
      throw e;
    }
  })();
  return started;
}

function nextRankTask() {
  for (let i = rankQueue.length - 1; i >= 0; i--) {
    if (isStaleTask(rankQueue[i])) rankQueue.splice(i, 1)[0].resolve(null);
  }
  if (!rankQueue.length) return null;
  let best = 0;
  for (let i = 1; i < rankQueue.length; i++) {
    const a = rankQueue[i], b = rankQueue[best];
    if (a.priority !== b.priority) { if (a.priority > b.priority) best = i; }
    else if (a.priority > 0 ? a.seq > b.seq : a.seq < b.seq) best = i;
  }
  return rankQueue.splice(best, 1)[0];
}

function promoteRank(tabId, page) {
  if (tabId == null || page == null) return;
  for (const t of rankQueue) {
    if (t.tabId === tabId && t.page === page && t.priority < 1) {
      t.priority = 1;
      t.seq = ++rankSeq;
    }
  }
}

async function runRankJob(j, general) {
  if (j.type === 'eszett') {                        // ss/ß for a whole text, one pass
    const r = await eszett(j.text, j.offsets, j.spans);
    state.decided += j.offsets.length;
    return r;
  }
  if (!general) return null;
  const key = j.cf && j.key ? j.key : JSON.stringify([j.texts, j.def, j.conf]);
  if (cache.has(key)) return cache.get(key);
  const scores = await score(j.texts);
  let best = scores.indexOf(Math.max(...scores));
  // Only overrule the rules when clearly better; a near-tie keeps their
  // default, which is what stops confident-sounding nonsense.
  const def = j.def ?? 0;
  const margin = scores[best] - scores[def];
  const shy = best !== def && margin < (j.conf ?? 0);
  if (shy) best = def;
  if (j.opts && (best !== def || shy)) note({
    from: j.opts[def], to: j.opts[shy ? scores.indexOf(Math.max(...scores)) : best],
    margin: +margin.toFixed(1), kept: shy,
  });
  cache.set(key, best);
  if (!globalThis.HD_CACHE && cache.size > 20000) cache.delete(cache.keys().next().value);
  state.decided++;
  return best;
}

async function pumpRankQueue() {
  if (rankRunning) return;
  rankRunning = true;
  try {
    let task;
    while ((task = nextRankTask())) {
      try {
        let preempted = false;
        while (task.at < task.jobs.length) {
          if (isStaleTask(task)) { task.resolve(null); preempted = true; break; }
          if (task.priority === 0 && rankQueue.some(t => t.priority > 0 && !isStaleTask(t))) {
            rankQueue.push(task);
            preempted = true;
            break;
          }
          task.picks.push(await runRankJob(task.jobs[task.at++], task.general));
          await yieldTick();
        }
        if (!preempted) task.resolve(task.picks);
      } catch (e) {
        console.error('[Hochdeutsch-Fixer]', e);
        task.resolve(null);
      }
    }
  } finally {
    rankRunning = false;
    if (rankQueue.length) pumpRankQueue();
  }
}

async function rank(jobs, { priority = 1, page = null, tabId = null } = {}) {
  const epoch = tabId != null ? (tabEpoch.get(tabId) || 0) : null;
  // The general model downloads; if it cannot (offline, blocked), the bundled
  // eszett model still decides ss/ß and names, and the rules' defaults stand.
  let general = true;
  if (jobs.some(j => j.type !== 'eszett')) await ensure().catch(() => { general = false; });
  return new Promise(resolve => {
    rankQueue.push({ jobs, priority, page, tabId, epoch, seq: ++rankSeq, general, at: 0, picks: [], resolve });
    pumpRankQueue();
  });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.target !== 'offscreen') return false;
  if (msg.type === 'llm-status') { sendResponse({ ...state, cache: cache.stats?.() || null, log: log.slice(0, 5) }); return false; }
  if (msg.type === 'llm-load') { ensure().catch(() => {}); sendResponse(true); return false; }
  if (msg.type === 'tab-bump') { bumpTab(msg.tabId); sendResponse(true); return false; }
  if (msg.type === 'rank-promote') { promoteRank(msg.tabId, msg.page); sendResponse(true); return false; }
  if (msg.type === 'rank') { rank(msg.jobs, { priority: msg.priority ?? 1, page: msg.page ?? null, tabId: msg.tabId ?? null }).then(sendResponse, () => sendResponse(null)); return true; }
  return false;
});

// A PDF on this computer, for pdfview.js: an extension page may read file://
// addresses once "Allow access to file URLs" is on, a content script may not.
// Sent in pieces of base64, as messages between them carry text.
chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'hdfx-file') return;
  port.onMessage.addListener(({ url }) => {
    if (typeof url !== 'string' || !url.startsWith('file:') || port.sender?.url?.split('#')[0] !== url) {
      port.postMessage({ error: 'not this document' });
      return;
    }
    const xhr = new XMLHttpRequest();
    xhr.open('GET', url);
    xhr.responseType = 'arraybuffer';
    xhr.onload = () => {
      const data = new Uint8Array(xhr.response || new ArrayBuffer(0));
      if (!xhr.response) { port.postMessage({ error: 'unreadable' }); return; }
      const PIECE = 1 << 20;
      for (let at = 0; at < data.byteLength; at += PIECE) {
        const part = data.subarray(at, at + PIECE);
        let bin = '';
        for (let i = 0; i < part.length; i += 0x8000) bin += String.fromCharCode.apply(null, part.subarray(i, i + 0x8000));
        port.postMessage({ chunk: btoa(bin), total: data.byteLength });
      }
      port.postMessage({ done: true });
    };
    xhr.onerror = () => port.postMessage({ error: 'unreadable' });
    xhr.send();
  });
});
