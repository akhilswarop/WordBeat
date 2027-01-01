"use strict";

/* Speech runs here rather than in the page: chrome.tts needs no click inside
 * the page first, isn't affected by the site's own rules, and says up front
 * which voices report words. All reading state lives in the page's reader.js,
 * so it doesn't matter if the browser puts this worker to sleep in between. */

let owner = null;      // the port of the tab that is speaking
let turn = 0;          // goes up with every start and stop, so a late start can be dropped
let known = [];

// Chrome's own natural voices, which come as extensions but run on the computer.
const ON_DEVICE_ENGINES = new Set(["kfgdcmdikpmgdjhgfpbfgkomboamacbb", "gjjabgpgjpampikjhjpfhneeoapjbjaf"]);

const GOOGLE_ONLINE_ENGINES = new Set(["fignfifoniblkonapihmkfakmlgkbkcf", "neajdppkdcdipfabeoofebfddakdcjhd"]);

/** The company behind a browser's own online voice. Not judged by name alone:
 *  any extension can call its voice "Google". */
function companyOf(v) {
  if (v.remote && GOOGLE_ONLINE_ENGINES.has(v.extensionId)) return "Google";
  if (v.remote && /\bEdg\//.test(navigator.userAgent) && /^Microsoft .*Online/.test(v.voiceName)) return "Microsoft";
  return "";
}

/** The browser's voices. `remote` means the text leaves this computer, or may:
 *  another extension's voice doesn't have to say whether it is online. */
const listVoices = () => new Promise((done) => chrome.tts.getVoices((list) => {
  const named = (list || []).filter((v) => v.voiceName);
  const online = (v) => !!v.remote || (!!v.extensionId && !ON_DEVICE_ENGINES.has(v.extensionId));
  const onlineNames = new Set(named.filter(online).map((v) => v.voiceName));
  known = named.map((v) => {
    const company = companyOf(v);
    return {
      name: v.voiceName,
      lang: v.lang || "",
      remote: onlineNames.has(v.voiceName),
      words: (v.eventTypes || []).includes("word"),
      engine: v.extensionId || "",
      // Who gets the text, and what a yes to it is remembered under.
      provider: company || (v.remote ? "its provider" : "the extension that provides it"),
      key: company || v.voiceName,
    };
  });
  done(known);
}));
listVoices();          // the first call only asks the system for them, so ask early

const post = (port, message) => { try { port.postMessage(message); } catch (_) { /* that tab has gone */ } };

const ports = new Set();

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === "try") { run(port.sender.tab, { cmd: "toggle" }); port.disconnect(); return; }
  ports.add(port);
  port.onDisconnect.addListener(() => {
    ports.delete(port);
    stop(port);
  });
  port.onMessage.addListener(async (m) => {
    if (m.t === "voices") sendVoices(port);
    else if (m.t === "stop") stop(port);
    else if (m.t === "speak") speak(port, m);
    // "ping" needs no answer: receiving it is what keeps this worker awake.
  });
});

/** The system can take a while to list its voices, and the browser's online
 *  ones come first. So give this computer's own a moment before sending a list
 *  without any, and send it again if they turn up later. */
const asking = new Set();
async function sendVoices(port) {
  if (asking.has(port)) return;
  asking.add(port);
  const started = Date.now();
  let sent = false;
  while (ports.has(port) && Date.now() - started < 30000) {
    const list = await listVoices();
    const own = list.some((v) => !v.remote);
    if (own || (!sent && list.length && Date.now() - started > 1500)) {
      post(port, { t: "voices", list });
      sent = true;
    }
    if (own) break;
    await new Promise((go) => setTimeout(go, 200));
  }
  asking.delete(port);
}
chrome.tts.onVoicesChanged?.addListener(async () => {
  const list = await listVoices();
  if (list.length) for (const port of ports) if (!asking.has(port)) post(port, { t: "voices", list });
});

function stop(port) {
  if (owner !== port) return;
  owner = null;
  turn++;
  chrome.tts.stop();
}

/** Every word WordBeat speaks goes through here. It always names the voice:
 *  left to choose, the browser may take an online one. And it turns down an
 *  online voice unless the page says the reader agreed to it. */
async function speak(port, { id, text, voice, rate, online }) {
  const mine = ++turn;
  if (owner && owner !== port) post(owner, { t: "taken" });
  owner = port;
  const refuse = (error) => post(port, { t: "ev", id, type: "error", error });
  const find = () => known.find((v) => v.name === voice);
  if (!find()) await listVoices();
  if (mine !== turn) return;
  const chosen = find();
  if (!chosen) return refuse("that voice isn't available");
  if (chosen.remote && online !== true) return refuse("online voice not agreed to");

  const options = {
    rate,
    voiceName: chosen.name,
    onEvent: (e) => post(port, { t: "ev", id, type: e.type, at: e.charIndex, error: e.errorMessage }),
  };
  if (chosen.engine) options.extensionId = chosen.engine;
  chrome.tts.speak(text, options, () => {
    const error = chrome.runtime.lastError;
    if (error) refuse(error.message);
  });
}

/* ---- Opening the reader ---- */

const WELCOME = chrome.runtime.getURL("welcome.html");

async function run(tab, message) {
  if (!tab?.id) return;
  const target = { tabId: tab.id };
  try {
    // The welcome page brings its own reader; extensions can't inject into it.
    if (tab.url?.startsWith(WELCOME)) { await chrome.tabs.sendMessage(tab.id, message); return; }
    const [{ result: ready }] = await chrome.scripting.executeScript({ target, func: () => !!globalThis.__wordbeat });
    if (!ready) {
      await chrome.scripting.insertCSS({ target, files: ["highlight.css"] });
      await chrome.scripting.executeScript({ target, files: ["core.js", "reader.js"] });
    }
    await chrome.tabs.sendMessage(tab.id, message);
  } catch (_) {
    await explain(tab.id, tab.status);
  }
}

/** Says why the page can't be read, instead of doing nothing. */
async function explain(tabId, status) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return;
  // While a page loads, the browser can withhold access for that one press, and
  // then it hides the address too. The next press gets access.
  const early = !tab.url && status === "loading";
  await chrome.action.setPopup({ tabId, popup: early ? "blocked.html#loading" : "blocked.html" });
  const shown = await chrome.action.openPopup().then(() => true, () => false);
  // A popup left on the button would swallow every later press.
  if (shown || early) await chrome.action.setPopup({ tabId, popup: "" });
}

chrome.action.onClicked.addListener((tab) => run(tab, { cmd: "toggle" }));

chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === "install") chrome.tabs.create({ url: WELCOME });
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: "here", title: "Read from here", contexts: ["page", "link"] });
    chrome.contextMenus.create({ id: "selection", title: "Read selection", contexts: ["selection"] });
  });
});
chrome.contextMenus.onClicked.addListener((info, tab) => run(tab, { cmd: info.menuItemId }));
