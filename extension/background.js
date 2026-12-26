"use strict";

/* Speech runs here rather than in the page: chrome.tts needs no click inside
 * the page first, isn't affected by the site's own rules, and says up front
 * which voices report words. All reading state lives in the page's reader.js,
 * so it doesn't matter if the browser puts this worker to sleep in between. */

let owner = null;      // the port of the tab that is speaking

// The first call only asks the system for its voices, so ask early.
const listVoices = () => new Promise((done) => chrome.tts.getVoices((list) => done(
  (list || []).filter((v) => v.voiceName).map((v) => ({
    name: v.voiceName,
    lang: v.lang || "",
    remote: !!v.remote,
    words: (v.eventTypes || []).includes("word"),
  }))
)));
listVoices();

const post = (port, message) => { try { port.postMessage(message); } catch (_) { /* that tab has gone */ } };

const ports = new Set();
chrome.tts.onVoicesChanged?.addListener(async () => {
  const list = await listVoices();
  for (const port of ports) post(port, { t: "voices", list });
});

chrome.runtime.onConnect.addListener((port) => {
  ports.add(port);
  port.onDisconnect.addListener(() => {
    ports.delete(port);
    if (owner === port) { owner = null; chrome.tts.stop(); }
  });
  port.onMessage.addListener(async (m) => {
    if (m.t === "voices") post(port, { t: "voices", list: await listVoices() });
    else if (m.t === "stop") { if (owner === port) { owner = null; chrome.tts.stop(); } }
    else if (m.t === "speak") speak(port, m);
    // "ping" needs no answer: receiving it is what keeps this worker awake.
  });
});

async function speak(port, { id, text, voice, rate }) {
  // The page asks before it uses an online voice, so never fall into one here.
  voice ||= (await listVoices()).find((v) => !v.remote)?.name;
  if (owner && owner !== port) post(owner, { t: "taken" });
  owner = port;
  const options = {
    rate,
    onEvent: (e) => post(port, { t: "ev", id, type: e.type, at: e.charIndex, error: e.errorMessage }),
  };
  if (voice) options.voiceName = voice;
  chrome.tts.speak(text, options, () => {
    const error = chrome.runtime.lastError;
    if (error) post(port, { t: "ev", id, type: "error", error: error.message });
  });
}

/* ---- Opening the reader ---- */

async function run(tab, message) {
  if (!tab?.id) return;
  const target = { tabId: tab.id };
  try {
    const [{ result: ready }] = await chrome.scripting.executeScript({ target, func: () => !!globalThis.__wordbeat });
    if (!ready) {
      await chrome.scripting.insertCSS({ target, files: ["highlight.css"] });
      await chrome.scripting.executeScript({ target, files: ["core.js", "reader.js"] });
    }
    await chrome.tabs.sendMessage(tab.id, message);
  } catch (_) {
    // A page extensions may not touch. Say so instead of doing nothing.
    await chrome.action.setPopup({ tabId: tab.id, popup: "blocked.html" });
    try { await chrome.action.openPopup(); } catch (_) { /* shown on the next click */ }
  }
}

chrome.action.onClicked.addListener((tab) => run(tab, { cmd: "toggle" }));

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: "here", title: "Read from here", contexts: ["page", "link"] });
    chrome.contextMenus.create({ id: "selection", title: "Read selection", contexts: ["selection"] });
  });
});
chrome.contextMenus.onClicked.addListener((info, tab) => run(tab, { cmd: info.menuItemId }));
