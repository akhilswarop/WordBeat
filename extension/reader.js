"use strict";

/* The reader that runs inside a page once WordBeat is opened on it.
 *
 * The page stays the site's own: nothing in it is moved, wrapped or restyled.
 * Words are marked with the browser's highlight registry, and the player lives
 * in its own shadow root next to <body>. */
(() => {
  if (globalThis.__wordbeat) return;
  globalThis.__wordbeat = true;
  const core = globalThis.__wordbeatCore;

  /* ---------------------------------------------------------------- *
   * 1. Finding the text
   * ---------------------------------------------------------------- */

  const NEVER = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG", "CANVAS", "VIDEO", "AUDIO", "IFRAME", "OBJECT",
    "EMBED", "BUTTON", "INPUT", "SELECT", "TEXTAREA", "NAV", "ANNOTATION", "PROGRESS", "METER", "DATALIST"]);
  const NEVER_ROLE = new Set(["navigation", "menu", "menubar", "toolbar", "tablist", "search", "button", "tooltip"]);
  const SIDE = new Set(["ASIDE", "FOOTER", "DIALOG"]);
  const SIDE_ROLE = new Set(["complementary", "contentinfo", "dialog", "alertdialog", "banner"]);
  const INVISIBLE_RE = /[^\s\u00AD\u200B\u2060]+|[\u00AD\u200B\u2060]+|\s+/g;

  /** Children as they are displayed, looking through web components. */
  function childrenOf(el) {
    // Asking for closed ones is slow, and only custom elements have them.
    const shadow = el.shadowRoot || (el.localName.includes("-") && chrome.dom?.openOrClosedShadowRoot?.(el));
    if (shadow) return { nodes: shadow.childNodes, shadow };
    if (el.tagName === "SLOT") {
      const given = el.assignedNodes();
      if (given.length) return { nodes: given };
    }
    return { nodes: el.childNodes };
  }

  function isAside(el, tag, role, insideMain, pageLength) {
    if (SIDE.has(tag) || SIDE_ROLE.has(role)) return true;
    if (tag === "HEADER") return !insideMain && !el.querySelector("h1");
    if (tag === "BODY" || tag === "MAIN" || tag === "ARTICLE") return false;
    if (tag === "SUP" && el.querySelector('a[href^="#"]')) return true;      // footnote numbers
    if (!el.id && !el.className) return false;
    const label = `${el.id} ${el.getAttribute("class") || ""}`;
    const comments = core.COMMENTS_RE.test(label);
    if (!comments && !core.JUNK_RE.test(label)) return false;
    if (el.querySelector("h1, main, [role=main]")) return false;
    return comments || el.textContent.length < pageLength() / 2;
  }

  /** Reads `root` into blocks: { text, el, path, segs, words, sentences }.
   *  `segs` map the block's tidied text back to the page's own text nodes. */
  function collect(root, everything) {
    const blocks = [], shadows = [];
    let block = null, length = 0;
    const pageLength = () => (length ||= document.body.textContent.length);
    const pathOf = (at) => { const path = []; for (; at; at = at.up) path.unshift(at.node); return path; };
    const space = () => { if (block && !/\s$/.test(block.text)) block.text += " "; };

    const close = () => {
      if (block) {
        block.text = block.text.trimEnd();
        block.words = core.words(block.text);
        if (block.words.length) blocks.push(block);
      }
      block = null;
    };

    const addText = (node, at) => {
      for (const m of node.data.matchAll(INVISIBLE_RE)) {
        const first = m[0].charCodeAt(0);
        if (first === 0xAD || first === 0x200B || first === 0x2060) continue;
        if (/^\s/.test(m[0])) {
          if (!block) continue;
          if (at.pre && m[0].includes("\n")) block.text = block.text.trimEnd() + "\n";
          else space();
          continue;
        }
        if (!block) block = { text: "", segs: [], linked: 0, el: at.el, path: pathOf(at), heading: at.heading };
        block.segs.push({ node, off: m.index, start: block.text.length, len: m[0].length });
        block.text += m[0];
        if (at.link) block.linked += m[0].length + 1;
      }
    };

    const walk = (el, at) => {
      const { nodes, shadow } = childrenOf(el);
      if (shadow) shadows.push(shadow);
      let breaks = 0;
      for (const node of nodes) {
        if (node.nodeType === 3) {
          if (node.data.trim()) { breaks = 0; if (at.visible) addText(node, at); }
          else if (at.visible) addText(node, at);
          continue;
        }
        if (node.nodeType !== 1) continue;
        const tag = node.tagName.toUpperCase();
        if (tag === "BR") {
          if (++breaks > 1) close();
          else if (block) block.text = block.text.trimEnd() + "\n";
          continue;
        }
        breaks = 0;
        const role = node.getAttribute("role");
        if (NEVER.has(tag) || NEVER_ROLE.has(role) || node.isContentEditable) continue;
        if (node.getAttribute("aria-hidden") === "true") continue;
        const style = getComputedStyle(node);
        if (style.display === "none") continue;
        // Text kept for screen readers only: there is nothing to highlight.
        if (style.position === "absolute" && node.offsetWidth <= 1 && node.offsetHeight <= 1) continue;
        if (!everything && isAside(node, tag, role, at.main, pageLength)) continue;

        const dropCap = style.float !== "none" && node.textContent.trim().length <= 2;
        const inline = dropCap || style.display === "contents" || style.display.startsWith("inline") || style.display.startsWith("ruby");
        // "Nato" and its headline may be set apart by a margin alone.
        const apart = inline && (parseFloat(style.marginRight) || parseFloat(style.paddingRight) || parseFloat(style.marginLeft) || parseFloat(style.paddingLeft));
        if (!inline) close(); else if (apart) space();
        walk(node, {
          el: inline ? at.el : node,
          node, up: at,
          heading: at.heading || /^H[1-6]$/.test(tag),
          link: at.link || tag === "A",
          pre: /^(?:pre|break-spaces)/.test(style.whiteSpace),
          main: at.main || tag === "MAIN" || tag === "ARTICLE" || role === "main",
          visible: style.visibility === "visible",
        });
        if (!inline) close(); else if (apart) space();
      }
    };

    const style = getComputedStyle(root);
    walk(root, { el: root, node: root, up: null, heading: false, link: false, main: false, visible: true, pre: style.whiteSpace.startsWith("pre") });
    close();
    return { blocks, shadows };
  }

  /** The smallest element that still holds most of the page's prose. */
  function articleRoot(blocks) {
    const score = new Map();
    let total = 0;
    for (const b of blocks) {
      const prose = Math.max(0, b.text.length - b.linked) * (b.text.length > 60 ? 1 : 0.2);
      total += prose;
      for (const el of b.path) {
        const s = score.get(el) || { prose: 0, blocks: 0 };
        s.prose += prose; s.blocks++;
        score.set(el, s);
      }
    }
    let best = document.body, size = Infinity;
    for (const [el, s] of score) {
      if (s.prose >= total * 0.6 && s.blocks > 1 && s.blocks <= size) { best = el; size = s.blocks; }
    }
    return best;
  }

  const proseIn = (blocks) => blocks.reduce((n, b) => n + (b.text.length > 60 ? b.text.length - b.linked : 0), 0);

  /** A readable document: the article, or everything visible on the page.
   *  `unfiltered` looks for the article without leaving out asides and
   *  comments, for discussion pages where those are the content. */
  function buildDoc(kind, keepRoot = null, unfiltered = false) {
    const { blocks: all, shadows } = collect(document.body, kind === "all" || unfiltered);
    let blocks = all, root = document.body;
    if (kind === "article") {
      root = keepRoot?.isConnected ? keepRoot : articleRoot(all);
      const first = all.findIndex((b) => b.path.includes(root));
      const title = all.slice(0, Math.max(0, first)).findLast((b) => b.path.some((el) => el.tagName === "H1"));
      blocks = core.dropLinkRuns(all.filter((b) => b === title || b.path.includes(root)));
    }
    const nodes = new Map();
    let before = 0;
    blocks.forEach((b, i) => {
      b.i = i;
      b.wordsBefore = before;
      before += b.words.length;
      for (const seg of b.segs) {
        if (!nodes.has(seg.node)) nodes.set(seg.node, []);
        nodes.get(seg.node).push({ b, seg });
      }
    });
    return { kind, root, blocks, nodes, shadows, unfiltered, total: before };
  }

  const sentencesOf = (b) => (b.sentences ||= core.sentences(b.text, S.lang));

  function rangeOf(b, from, to) {
    const segAt = (at) => {
      let lo = 0, hi = b.segs.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (b.segs[mid].start <= at) lo = mid; else hi = mid - 1;
      }
      return b.segs[lo];
    };
    const a = segAt(from), z = segAt(to - 1);
    try {
      const range = document.createRange();
      range.setStart(a.node, Math.min(a.off + from - a.start, a.node.length));
      range.setEnd(z.node, Math.min(z.off + Math.min(to - z.start, z.len), z.node.length));
      return range;
    } catch (_) { return null; }
  }
  const wordRange = (b, w) => rangeOf(b, b.words[w][0], b.words[w][1]);

  /* ---------------------------------------------------------------- *
   * 2. State and highlights
   * ---------------------------------------------------------------- */

  const S = {
    open: false,
    state: "idle",          // idle | playing | paused
    doc: null,              // the document being read
    article: null,          // the page's article, kept while something else is read
    b: null, w: 0,          // current block and word
    piece: null,            // what the voice is saying: { id, b, from, to, end }
    stopAt: null,           // { b, at } when only a selection is read
    lang: "en",
    rate: 1,
    voices: [], voice: null, saved: {},
    online: {},             // who the reader agreed to send text to
    offer: null,            // an online voice waiting for the reader's yes
    asking: false,          // that question is on screen
    declined: false,        // said no to it on this page
    dirty: false,
    follow: true, scrolledAt: 0,
    menuPoint: null,
    failures: 0,
    fresh: false,           // the first time WordBeat is used here
    left: null,             // where reading was when it was closed on this page
  };

  const marks = {};
  for (const [name, priority] of [["sentence-light", 0], ["sentence-dark", 0], ["hover", 1], ["word-light", 2], ["word-dark", 2]]) {
    marks[name] = new Highlight();
    marks[name].priority = priority;
  }
  const setMark = (name, range) => { marks[name].clear(); if (range) marks[name].add(range); };
  const clearMarks = () => Object.values(marks).forEach((m) => m.clear());

  /** Whether an element shows light text, which is how a dark page or a dark
   *  code block is told apart whatever colour notation the site uses. */
  const pixel = new OffscreenCanvas(1, 1).getContext("2d", { willReadFrequently: true });
  const lightText = new Map();
  function isDark(el) {
    const color = getComputedStyle(el).color;
    if (!lightText.has(color)) {
      pixel.fillStyle = "#000";
      pixel.fillStyle = color;
      pixel.fillRect(0, 0, 1, 1);
      const [r, g, b] = pixel.getImageData(0, 0, 1, 1).data;
      lightText.set(color, 0.299 * r + 0.587 * g + 0.114 * b > 140);
    }
    return lightText.get(color);
  }

  let bandKey = null;
  function showSentence(b, at) {
    const s = core.sentenceAt(sentencesOf(b), at);
    if (bandKey?.b === b && bandKey.s === s) return;
    bandKey = { b, s };
    const [from, to] = sentencesOf(b)[s];
    const dark = isDark(b.segs[0].node.parentElement || b.el);
    b.dark = dark;
    const end = from + b.text.slice(from, to).trimEnd().length;
    setMark("sentence-light", null);
    setMark("sentence-dark", null);
    setMark(dark ? "sentence-dark" : "sentence-light", rangeOf(b, from, end));
  }

  function showWord(b, w, exact = true) {
    S.b = b; S.w = w;
    showSentence(b, b.words[w][0]);
    const range = wordRange(b, w);
    setMark("word-light", !b.dark && exact ? range : null);
    setMark("word-dark", b.dark && exact ? range : null);
    if (range) follow(range, b);
    ui.progress();
  }

  function hideMarks() { clearMarks(); bandKey = null; }

  /* ---- Keeping the spoken word in view ---- */

  function scrollerOf(b) {
    if (b.scroller !== undefined) return b.scroller;
    b.scroller = null;
    for (const el of b.path.slice(1).reverse()) {
      if (el === document.documentElement || el.scrollHeight <= el.clientHeight + 4) continue;
      if (/auto|scroll|overlay/.test(getComputedStyle(el).overflowY)) { b.scroller = el; break; }
    }
    return b.scroller;
  }

  function follow(range, b) {
    const r = range.getBoundingClientRect();
    if (!r.width && !r.height) return;
    const floor = innerHeight - 24;
    if (!S.follow) {
      // The reader scrolled away. Pick up again once they are back at the voice.
      if (performance.now() - S.scrolledAt < 1500 || r.top < 0 || r.bottom > floor) return;
      S.follow = true;
    }
    const box = scrollerOf(b);
    const view = box ? box.getBoundingClientRect() : { top: 0, bottom: innerHeight };
    const viewTop = Math.max(0, view.top), viewBottom = Math.min(innerHeight, view.bottom);
    const height = viewBottom - viewTop;
    const small = height < 300;
    const top = viewTop + height * (small ? 0.05 : 0.2);
    const bottom = Math.max(top + 40, Math.min(viewTop + height * (small ? 0.95 : 0.7), floor));
    if (r.top >= top && r.bottom <= bottom) return;
    const by = r.top + r.height / 2 - Math.min(viewTop + height / 2, bottom - 20);
    const behavior = matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth";
    (box || window).scrollBy({ top: by, behavior });
  }

  const userScrolled = () => { S.follow = false; S.scrolledAt = performance.now(); };

  /* ---------------------------------------------------------------- *
   * 3. Speech
   * ---------------------------------------------------------------- */

  let port = null, pieceId = 0, startTimer = 0, pingTimer = 0, lastReconnect = -Infinity;
  const voiceWaiters = [];

  function connect() {
    if (port) return port;
    try { port = chrome.runtime.connect({ name: "reader" }); }
    catch (_) {
      ui.say("WordBeat was updated. Reload this page to keep reading.");
      return null;
    }
    port.onMessage.addListener(onMessage);
    port.onDisconnect.addListener(() => {
      port = null;
      if (S.state !== "playing") return;
      // The browser restarted the extension's worker: carry on, but not forever.
      const recent = performance.now() - lastReconnect < 5000;
      lastReconnect = performance.now();
      if (recent) pause(); else speakFrom(S.b, S.b.words[S.w][0]);
    });
    return port;
  }
  const send = (message) => { try { connect()?.postMessage(message); } catch (_) { port = null; } };

  function onMessage(m) {
    if (m.t === "voices") { gotVoices(m.list); return; }
    if (m.t === "taken") { if (S.state === "playing") pause(true); return; }
    const p = S.piece;
    if (m.t !== "ev" || !p || m.id !== p.id || S.state !== "playing") return;
    clearTimeout(startTimer);
    ui.waiting(false);
    if (m.type === "word") {
      S.failures = 0;
      const w = core.wordAt(p.b.words, p.from + m.at);
      if (w >= 0 && p.b.words[w][0] < p.to) showWord(p.b, w);
    } else if (m.type === "end") {
      S.failures = 0;
      const next = after(p);
      if (next) speakFrom(next.b, next.at); else finish();
    } else if (m.type === "error" || m.type === "interrupted" || m.type === "cancelled") {
      // Nothing here stopped it, so another program or extension did.
      if (m.type === "error") speechFailed(m.error); else pause(true);
    }
  }

  function speechFailed(error) {
    const failed = S.voice;
    if (failed?.remote) {
      const local = core.pickVoice(S.voices.filter((v) => !v.remote), failed.lang);
      if (local) {
        S.voice = local;
        ui.voices();
        ui.say(`${failed.name} couldn't play. Switched to ${local.name}.`);
        speakFrom(S.b, S.b.words[S.w][0]);
        return;
      }
    }
    if (++S.failures < 3) { speakFrom(S.b, S.b.words[S.w][0]); return; }
    pause();
    ui.say(`The voice stopped working${error ? ` (${error})` : ""}. Try another voice.`);
  }

  const allowed = (v) => !v.remote || S.online[v.key] === true;

  function gotVoices(list) {
    if (!list.length) return;
    const first = !S.voices.length, before = [S.offer?.name, S.voice?.name].join();
    S.voices = list;
    const wanted = S.standIn ? S.saved[S.lang] : S.voice?.name || S.saved[S.lang];
    Object.assign(S, core.startVoice(list, S.lang, wanted, allowed));
    if (S.declined && S.voice) S.offer = null;
    if (first && S.standIn && S.voice && !S.offer && !S.declined) {
      ui.say(`There's no ${languageName()} voice on this computer, so ${shortName(S.voice)} is reading.`, 10000);
    }
    ui.voices();
    voiceWaiters.splice(0).forEach((go) => go());
    if (S.state === "playing" && !S.piece) {      // was waiting for this
      speakFrom(S.b, S.b.words[S.w][0]);
      showTip();
    }
    else if (S.asking && before !== [S.offer?.name, S.voice?.name].join()) {
      // This computer's own voices turned up while the question was on screen.
      if (S.offer) askForOnline(S.offer);
      else { S.asking = false; ui.say(""); play(); }
    }
  }

  const shortName = (v) => v.name.replace(/^(?:Microsoft|Google) | - .*$/g, "").replace(/ Online \(Natural\)/, "");
  function languageName() {
    try { return new Intl.DisplayNames(["en"], { type: "language" }).of(S.lang); } catch (_) { return S.lang; }
  }

  /** Asks before the page's text goes anywhere but this computer: when WordBeat
   *  suggests an online voice, and when the reader `picked` one in the list. */
  function askForOnline(v, picked = false) {
    S.asking = !picked;
    const speaksIt = v.lang.toLowerCase().split(/[-_]/)[0] === S.lang;
    const text = picked || S.saved[S.lang] === v.name
      ? `${shortName(v)} is an online voice. It sends the page's text to ${v.provider} to be spoken.`
      : speaksIt
        ? `There's no ${languageName()} voice on this computer. An online voice can read this, but it sends the page's text to ${v.provider}.`
        : `This computer has no voice of its own, and there's none for ${languageName()} online. An online voice for another language can try, but it sends the page's text to ${v.provider}.`;
    const yes = () => {
      const held = !!S.offer;
      S.asking = false;
      S.online[v.key] = true;
      S.offer = null;
      S.standIn = false;
      S.voice = v;
      S.saved[S.lang] = v.name;
      save();
      ui.voices();
      ui.say("");
      if (held) play(); else restart();
    };
    const no = () => {
      S.asking = false;
      ui.say("");
      if (picked || !S.voice) return;
      S.offer = null;
      S.declined = true;
      if (!S.standIn) { S.saved[S.lang] = S.voice.name; save(); }
      play();
    };
    ui.ask(`${text} If you agree, WordBeat remembers it.`, [["Use online voice", yes],
      [!S.voice ? "Not now" : picked ? `Keep ${shortName(S.voice)}` : `Use ${shortName(S.voice)} instead`, no]]);
  }

  function speakFrom(b, at) {
    const w = core.wordAt(b.words, at);
    if (w < 0) return;
    if (S.offer) {
      showWord(b, w);
      setState("paused");
      askForOnline(S.offer);
      return;
    }
    if (!S.voice) {
      // The browser hasn't listed its voices yet. Never speak without knowing
      // which voice it will be; gotVoices carries on from here.
      S.piece = null;
      showWord(b, w);
      setState("playing");
      send({ t: "voices" });
      ui.waiting(true);
      clearTimeout(startTimer);
      startTimer = setTimeout(() => {
        pause();
        ui.say("Your browser isn't offering any voices yet. Press play to try again.", 10000);
      }, 15000);
      return;
    }
    const from = b.words[w][0];
    const exact = S.voice.words;
    let to = core.pieceEnd(b.text, sentencesOf(b), from, !exact);
    if (S.stopAt?.b === b) to = Math.min(to, Math.max(from + 1, S.stopAt.at));
    S.piece = { id: ++pieceId, b, from, to };
    setState("playing");
    showWord(b, w, exact);
    send({
      t: "speak", id: pieceId, rate: S.rate, voice: S.voice.name, online: S.voice.remote && allowed(S.voice),
      text: core.speakable(b.text.slice(from, to)),
    });
    ui.waiting(true);
    clearTimeout(startTimer);
    startTimer = setTimeout(() => speechFailed("no sound"), 10000);
  }

  /** Where reading goes on after a piece. */
  function after({ b, to }) {
    if (S.stopAt?.b === b && to >= S.stopAt.at) return null;
    if (core.wordAt(b.words, to) >= 0) return { b, at: to };
    let i = S.doc.blocks.indexOf(b);
    if (i < 0) return null;
    if (i === S.doc.blocks.length - 1 && S.dirty) {      // a chat reply may have grown meanwhile
      refresh();
      if (core.wordAt(S.b.words, to) >= 0) return { b: S.b, at: to };
      i = S.doc.blocks.indexOf(S.b);
    }
    const next = i >= 0 && S.doc.blocks[i + 1];
    return next ? { b: next, at: 0 } : null;
  }

  function setState(state) {
    S.state = state;
    clearInterval(pingTimer);
    if (state === "playing") pingTimer = setInterval(() => send({ t: "ping" }), 15000);
    ui.state();
  }

  function pause(alreadySilent = false) {
    clearTimeout(startTimer);
    S.piece = null;
    if (!alreadySilent && port) send({ t: "stop" });
    ui.waiting(false);
    if (S.state !== "idle") setState("paused");
  }

  function finish() {
    S.piece = null;
    S.stopAt = null;
    S.b = null;
    send({ t: "stop" });
    hideMarks();
    ui.waiting(false);
    setState("idle");
    ui.progress();
  }

  function play() {
    if (!S.open) return;
    S.follow = true;
    if (!S.doc || (S.dirty && !S.b?.segs[0].node.isConnected)) refresh();
    if (S.b) { speakFrom(S.b, S.b.words[S.w][0]); return; }
    const start = firstOnScreen();
    if (start) speakFrom(start.b, start.at);
    else ui.say(document.contentType === "application/pdf"
      ? "PDFs can't be read in place. Open the file in the WordBeat app."
      : "There's no readable text on this page.");
  }
  const toggle = () => (S.state === "playing" ? pause() : play());

  /** Moves to a word. Clicking always plays; skipping keeps a pause a pause. */
  function seek(b, at, start = true) {
    S.follow = true;
    S.stopAt = null;
    if (start || S.state === "playing") speakFrom(b, at);
    else { if (S.state === "idle") setState("paused"); showWord(b, core.wordAt(b.words, at)); }
  }

  function skip(direction) {
    if (!S.b) { if (direction > 0) play(); return; }
    let { b } = S;
    const list = sentencesOf(b), at = b.words[S.w][0];
    let s = core.sentenceAt(list, at);
    // Back first returns to the start of a sentence that is under way.
    const intoIt = S.w - core.wordAt(b.words, list[s][0]);
    s += direction > 0 ? 1 : intoIt > 2 ? 0 : -1;
    while (b && (s < 0 || s >= sentencesOf(b).length || core.wordAt(b.words, sentencesOf(b)[s][0]) < 0)) {
      b = S.doc.blocks[b.i + direction];
      if (b) s = direction > 0 ? 0 : sentencesOf(b).length - 1;
    }
    if (b) seek(b, sentencesOf(b)[s][0], false);
  }

  /* ---- Choosing where to start ---- */

  function firstOnScreen() {
    const { blocks } = S.doc;
    const top = (range) => range?.getBoundingClientRect();
    const LINE = 70;         // roughly below a sticky header
    if (blocks.length && top(rangeOf(blocks[0], 0, 1))?.top >= 0) return { b: blocks[0], at: 0 };
    for (const b of blocks) {
      const r = top(rangeOf(b, 0, b.text.length));
      if (!r || (!r.width && !r.height) || r.bottom < LINE + 10) continue;
      if (r.top >= LINE) return { b, at: 0 };
      for (const [from, to] of sentencesOf(b)) {
        if (core.wordAt(b.words, from) >= 0 && top(rangeOf(b, from, to))?.top >= LINE - 10) return { b, at: from };
      }
    }
    return blocks.length ? { b: blocks[0], at: 0 } : null;
  }

  /** The place in a document for a text node and offset in the page. */
  function placeOf(doc, node, offset) {
    const hits = doc.nodes.get(node);
    if (!hits) return null;
    const hit = hits.find(({ seg }) => offset <= seg.off + seg.len) || hits.at(-1);
    return { b: hit.b, at: hit.seg.start + Math.max(0, Math.min(offset - hit.seg.off, hit.seg.len)) };
  }

  function caretAt(x, y, doc) {
    if (document.caretPositionFromPoint) {
      const c = document.caretPositionFromPoint(x, y, { shadowRoots: doc?.shadows || [] });
      return c && { node: c.offsetNode, offset: c.offset };
    }
    const r = document.caretRangeFromPoint(x, y);
    return r && { node: r.startContainer, offset: r.startOffset };
  }

  /** The word drawn at a point, or null between words and in margins. */
  function wordAtPoint(doc, x, y) {
    const caret = doc && caretAt(x, y, doc);
    const place = caret && placeOf(doc, caret.node, caret.offset);
    if (!place) return null;
    const { b, at } = place;
    const near = core.wordAt(b.words, at);
    for (const w of near < 0 ? [b.words.length - 1] : [near, near - 1]) {
      if (w < 0) continue;
      for (const r of wordRange(b, w)?.getClientRects() || []) {
        if (x >= r.left - 3 && x <= r.right + 3 && y >= r.top - 4 && y <= r.bottom + 4) return { b, w };
      }
    }
    return null;
  }

  /** Looks in the article first, then anywhere else on the page, so a click on
   *  a comment or a sidebar reads from there. */
  function findWord(x, y) {
    const look = () => {
      for (const doc of [S.article, S.doc?.kind === "all" ? S.doc : null]) {
        const hit = doc && wordAtPoint(doc, x, y);
        if (hit) return { ...hit, doc };
      }
      return null;
    };
    const known = look();
    if (known) return known;
    if (S.dirty) {
      refresh();
      const fresh = look();
      if (fresh) return fresh;
    }
    if (S.doc.kind === "all") return null;
    const all = buildDoc("all");
    const hit = wordAtPoint(all, x, y);
    return hit && { ...hit, doc: all };
  }

  function readPoint(x, y) {
    const hit = findWord(x, y);
    if (!hit) return false;
    S.doc = hit.doc;
    seek(hit.b, hit.b.words[hit.w][0]);
    return true;
  }

  function readSelection() {
    const selection = getSelection();
    if (!selection.rangeCount || selection.isCollapsed) return false;
    const range = selection.getRangeAt(0);
    if (S.dirty || !S.doc) refresh();
    for (const doc of [S.article, buildDoc("all")]) {
      const inside = [...doc.nodes.keys()].filter((n) => range.intersectsNode(n));
      if (!inside.length) continue;
      const first = inside[0], last = inside.at(-1);
      const from = placeOf(doc, first, first === range.startContainer ? range.startOffset : 0);
      const to = placeOf(doc, last, last === range.endContainer ? range.endOffset : last.length);
      if (core.wordAt(from.b.words, from.at) < 0) continue;
      S.doc = doc;
      selection.removeAllRanges();        // its colour would hide the highlight
      S.follow = true;
      S.stopAt = { b: to.b, at: to.at };
      speakFrom(from.b, from.at);
      return true;
    }
    return false;
  }

  /* ---- Pages that change while they are read ---- */

  /** Reads the page again and finds the current place in the new copy. */
  function refresh() {
    S.dirty = false;
    const started = performance.now();
    const old = S.doc;
    S.article = buildDoc("article", S.article?.root, S.article?.unfiltered);
    const prose = proseIn(S.article.blocks);
    if (prose < 500 && !S.article.unfiltered) {
      const wide = buildDoc("article", null, true);
      if (proseIn(wide.blocks) > prose * 3 || !S.article.total) S.article = wide;
    }
    S.doc = old?.kind === "all" ? buildDoc("all") : S.article;
    const moved = (b) => {
      const same = S.doc.blocks.filter((n) => n.segs[0].node === b.segs[0].node || n.text === b.text);
      return same.sort((x, y) => Math.abs(x.i - b.i) - Math.abs(y.i - b.i))[0];
    };
    if (S.b) {
      const b = moved(S.b);
      if (b && b.words.length > S.w && b.text.startsWith(S.b.text.slice(0, S.b.words[S.w][1]))) {
        if (S.piece?.b === S.b && b.text.startsWith(S.b.text.slice(0, S.piece.to))) S.piece.b = b;
        S.b = b;
        bandKey = null;
      } else if (S.state !== "playing") { S.b = null; hideMarks(); }
    }
    if (S.stopAt) { const b = moved(S.stopAt.b); S.stopAt = b ? { b, at: S.stopAt.at } : null; }
    refreshCost = performance.now() - started;
  }

  let refreshCost = 0, refreshTimer = 0;
  const observer = new MutationObserver(() => {
    S.dirty = true;
    if (S.state !== "playing" || refreshTimer) return;
    refreshTimer = setTimeout(() => requestIdleCallback(() => {
      refreshTimer = 0;
      if (S.open && S.dirty && S.state === "playing") refresh();
    }, { timeout: 2000 }), Math.max(1000, refreshCost * 40));
  });

  /* ---------------------------------------------------------------- *
   * 4. Mouse and keyboard
   * ---------------------------------------------------------------- */

  // What uses the Space key itself. Links don't, and keep focus once clicked.
  const KEY_CONTROLS = 'button, input, textarea, select, option, label, summary, video, audio, [contenteditable=""], [contenteditable="true"], ' +
    '[role="button"], [role="tab"], [role="menuitem"], [role="checkbox"], [role="switch"], [role="option"], [role="textbox"]';
  const CONTROLS = `a[href], [role="link"], ${KEY_CONTROLS}`;

  /** Links and buttons keep doing what the site made them do. */
  function belongsToPage(e) {
    const el = e.composedPath()[0];
    if (!(el instanceof Element)) return true;
    return e.composedPath().includes(ui.host) || !!el.closest(CONTROLS) || !!el.getRootNode().host?.closest(CONTROLS)
      || getComputedStyle(el).cursor === "pointer";
  }

  let down = null, hoverFrame = 0, hoverEvent = null;
  const listeners = [
    ["pointerdown", (e) => {
      down = { x: e.clientX, y: e.clientY };
      if (!e.composedPath().includes(ui.host)) ui.hidePanel();
      if (e.clientX >= document.documentElement.clientWidth) userScrolled();    // the scroll bar
    }],
    ["click", (e) => {
      if (e.button || e.detail > 1 || e.ctrlKey || e.shiftKey || e.altKey || e.metaKey) return;
      if (down && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4) return;
      if (!getSelection().isCollapsed || belongsToPage(e)) return;
      readPoint(e.clientX, e.clientY);
    }],
    ["pointermove", (e) => {
      hoverEvent = e.buttons || belongsToPage(e) ? null : { x: e.clientX, y: e.clientY };
      hoverFrame ||= requestAnimationFrame(() => {
        hoverFrame = 0;
        const hit = hoverEvent && S.doc && wordAtPoint(S.doc, hoverEvent.x, hoverEvent.y);
        setMark("hover", hit ? wordRange(hit.b, hit.w) : null);
      });
    }],
    ["contextmenu", (e) => { S.menuPoint = { x: e.clientX, y: e.clientY }; }],
    ["wheel", userScrolled],
    ["touchmove", userScrolled],
    ["keydown", (e) => {
      if (/^(?:PageUp|PageDown|Home|End|ArrowUp|ArrowDown)$/.test(e.key)) { userScrolled(); return; }
      if (e.code !== "Space" || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
      const el = e.composedPath()[0];
      if (el === ui.host || e.composedPath().includes(ui.host)) return;
      if (el instanceof Element && (el.closest(KEY_CONTROLS) || el.isContentEditable)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!e.repeat) toggle();
    }],
    ["pagehide", () => { if (S.state === "playing") pause(); }],
  ];

  /* ---------------------------------------------------------------- *
   * 5. The player
   * ---------------------------------------------------------------- */

  const ICON = {
    back: "M19 5v14l-9-7zM5 5h3v14H5z",
    play: "M7 4.5v15l12.5-7.5z",
    pause: "M6.5 5h4v14h-4zM13.5 5h4v14h-4z",
    fwd: "M5 5v14l9-7zM16 5h3v14h-3z",
    close: "M6.4 5 12 10.6 17.6 5 19 6.4 13.4 12 19 17.6 17.6 19 12 13.4 6.4 19 5 17.6 10.6 12 5 6.4z",
  };

  const ui = (() => {
    const host = document.createElement("wordbeat-player");
    const root = host.attachShadow({ mode: "open" });
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(`
      /* The page's own rules reach this element too, and would win: Reddit, for one, hides every
         element it doesn't know. So each of these insists. */
      :host { all: initial !important; position: fixed !important; left: 0 !important; top: 50% !important; transform: translateY(-50%) !important; z-index: 2147483647 !important;
        display: flex !important; align-items: center !important; gap: 8px !important; pointer-events: none !important; color-scheme: light !important;
        --paper: #fff !important; --line: #d9deea !important; --text: #191b22 !important; --muted: #5d657a !important; --accent: #2f4bf0 !important; --ink: #fff !important; --chip: #eef0f7 !important;
        font: 14px/1.3 system-ui, -apple-system, "Segoe UI", sans-serif !important; }
      :host([dark]) { color-scheme: dark !important; --paper: #181b23 !important; --line: #343a49 !important; --text: #e9ebf2 !important; --muted: #9aa1b4 !important;
        --accent: #6b83ff !important; --ink: #0b0d14 !important; --chip: #262b38 !important; }
      .bar, .panel, .note { pointer-events: auto; box-sizing: border-box; background: var(--paper); color: var(--text);
        border: 1px solid var(--line); box-shadow: 0 4px 18px rgba(10, 14, 30, .25); }
      .bar { display: flex; flex-direction: column; align-items: center; gap: 2px; width: 44px; padding: 6px 0;
        border-left: 0; border-radius: 0 14px 14px 0; }
      .side { display: flex; flex-direction: column; align-items: flex-start; gap: 8px; }
      .panel { display: grid; gap: 12px; width: 230px; padding: 14px; border-radius: 14px; }
      .panel[hidden], .note:empty { display: none; }
      .note { max-width: min(300px, calc(100vw - 70px)); padding: 9px 14px; border-radius: 12px; }
      button { all: unset; box-sizing: border-box; flex: none; display: grid; place-items: center; width: 36px; height: 34px;
        border-radius: 9px; cursor: pointer; color: var(--text); }
      button:hover, button[aria-expanded="true"] { background: var(--chip); }
      button:focus-visible, input:focus-visible, select:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
      svg { width: 19px; height: 19px; fill: currentColor; }
      .answers { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
      .answers button { width: auto; height: 32px; padding: 0 12px; background: var(--chip); font-weight: 600; font-size: 13px; }
      .answers button:first-child, .answers button:first-child:hover { background: var(--accent); color: var(--ink); }
      .play { width: 36px; height: 36px; border-radius: 50%; background: var(--accent); color: var(--ink); position: relative; margin: 2px 0; }
      .play:hover { background: var(--accent); filter: brightness(1.08); }
      .play.waiting::after { content: ""; position: absolute; inset: -4px; border-radius: 50%; border: 2px solid transparent;
        border-top-color: var(--accent); opacity: 0; animation: turn .8s linear infinite, show 0s .4s forwards; }
      @keyframes turn { to { transform: rotate(1turn); } }
      @keyframes show { to { opacity: 1; } }
      .speed { font-size: 13px; font-weight: 600; font-variant-numeric: tabular-nums; }
      .close { color: var(--muted); }
      label { display: grid; gap: 6px; font-weight: 600; font-size: 13px; }
      input { width: 100%; margin: 0; accent-color: var(--accent); cursor: pointer; }
      select { font: inherit; font-weight: 400; color: var(--text); background: var(--chip); border: 1px solid var(--line);
        border-radius: 9px; height: 34px; padding: 0 6px; width: 100%; text-overflow: ellipsis; cursor: pointer; }
      .left { color: var(--muted); font-size: 13px; }
      .left:empty { display: none; }
      @media print { :host { display: none !important; } }
    `);
    root.adoptedStyleSheets = [sheet];

    const make = (tag, props = {}, ...children) => {
      const el = Object.assign(document.createElement(tag), props);
      el.append(...children);
      return el;
    };
    const icon = (name) => {
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("viewBox", "0 0 24 24");
      svg.setAttribute("aria-hidden", "true");
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      path.setAttribute("d", ICON[name]);
      svg.append(path);
      return svg;
    };
    const button = (name, label, act, className = "") => {
      const el = make("button", { type: "button", title: label, className }, icon(name));
      el.setAttribute("aria-label", label);
      // A mouse click shouldn't leave the button holding the Space key.
      el.addEventListener("click", (e) => { if (e.detail) el.blur(); act(); });
      return el;
    };

    const note = make("div", { className: "note" });
    note.setAttribute("role", "status");
    const playButton = button("play", "Play", () => toggle(), "play");
    const rate = make("input", { type: "range", min: 0.5, max: 5, step: 0.1, value: 1 });
    const voice = make("select");
    const left = make("span", { className: "left" });
    const panel = make("div", { className: "panel", hidden: true },
      make("label", {}, "Speed", rate), make("label", {}, "Voice", voice), left);
    const rateLabel = make("button", { type: "button", className: "speed", title: "Speed and voice" });
    rateLabel.setAttribute("aria-label", "Speed and voice");
    const showPanel = (on) => { panel.hidden = !on; rateLabel.setAttribute("aria-expanded", on); };
    showPanel(false);
    rateLabel.addEventListener("click", (e) => { if (e.detail) rateLabel.blur(); showPanel(panel.hidden); });
    root.addEventListener("keydown", (e) => { if (e.key === "Escape" && !panel.hidden) { showPanel(false); rateLabel.focus(); } });
    const bar = make("div", { className: "bar" },
      playButton, button("back", "Back one sentence", () => skip(-1)), button("fwd", "Forward one sentence", () => skip(1)),
      rateLabel, button("close", "Close WordBeat", () => closeReader(), "close"));
    bar.setAttribute("role", "region");
    bar.setAttribute("aria-label", "WordBeat player");
    root.append(bar, make("div", { className: "side" }, panel, note));

    let rateTimer = 0, noteTimer = 0;
    const showRate = () => { rateLabel.textContent = `${+S.rate.toFixed(1)}×`; };
    rate.addEventListener("input", () => {
      S.rate = +rate.value;
      showRate();
      ui.progress();
      // A voice can't change speed mid-sentence, so it restarts from the
      // current word once the slider settles.
      clearTimeout(rateTimer);
      rateTimer = setTimeout(() => { save(); restart(); }, 250);
    });
    voice.addEventListener("change", () => {
      const picked = S.voices.find((v) => v.name === voice.value);
      if (!picked) return;
      if (!allowed(picked)) {
        voice.value = S.voice?.name ?? "";       // nothing changes until the reader agrees
        askForOnline(picked, true);
        return;
      }
      S.voice = picked;
      S.offer = null;
      S.standIn = false;
      S.saved[S.lang] = picked.name;
      save();
      ui.say("");
      restart();
    });
    // The site shouldn't react to keys and clicks meant for the player.
    for (const type of ["click", "pointerdown", "mousedown", "keydown", "keyup"]) {
      host.addEventListener(type, (e) => e.stopPropagation());
    }

    let shownState = "", shownLeft = "";
    return {
      host,
      mount() { document.documentElement.append(host); rate.value = S.rate; showRate(); },
      hidePanel: () => showPanel(false),
      theme: (dark) => host.toggleAttribute("dark", dark),
      state() {
        const playing = S.state === "playing" ? "pause" : "play";
        if (playing === shownState) return;
        shownState = playing;
        playButton.replaceChildren(icon(playing));
        playButton.title = playing === "pause" ? "Pause" : "Play";
        playButton.setAttribute("aria-label", playButton.title);
      },
      waiting: (on) => playButton.classList.toggle("waiting", on),
      progress() {
        const done = S.b ? S.b.wordsBefore + S.w : 0;
        const minutes = S.doc ? (S.doc.total - done) / (174 * S.rate) : 0;
        const text = !S.doc?.total ? "" : minutes < 1 ? "< 1 min left" : `${Math.round(minutes)} min left`;
        if (text !== shownLeft) left.textContent = shownLeft = text;
      },
      voices() {
        const inLanguage = (v) => v.lang.toLowerCase().split(/[-_]/)[0] === S.lang;
        const group = (label, list) => {
          if (!list.length) return [];
          const g = make("optgroup", { label });
          g.append(...list.map((v) => make("option", {
            value: v.name, textContent: v.name.replace(/^Microsoft |^Google /, "") + (v.remote && !/online/i.test(v.name) ? " (online)" : ""),
            title: v.words ? v.name : `${v.name} (marks sentences, not words)`,
          })));
          return [g];
        };
        const here = S.voices.filter(inLanguage), other = S.voices.filter((v) => !inLanguage(v));
        voice.replaceChildren(
          ...group("On this device", here.filter((v) => !v.remote)),
          ...group("Online: sends the page's text away", here.filter((v) => v.remote)),
          ...group("Other languages", other));
        voice.value = S.voice?.name ?? "";
      },
      ask(text, answers) {
        clearTimeout(noteTimer);
        const row = make("div", { className: "answers" }, ...answers.map(([label, act]) => {
          const el = make("button", { type: "button", textContent: label });
          el.addEventListener("click", act);
          return el;
        }));
        note.replaceChildren(text, row);
      },
      talking: () => !!note.textContent,
      say(text, ms = 6000) {
        note.textContent = text;
        clearTimeout(noteTimer);
        if (text) noteTimer = setTimeout(() => { note.textContent = ""; }, ms);
      },
    };
  })();

  const restart = () => { if (S.state === "playing" && S.b) speakFrom(S.b, S.b.words[S.w][0]); };
  const save = () => { try { chrome.storage.local.set({ rate: S.rate, voices: S.saved, online: S.online }); } catch (_) { /* updated meanwhile */ } };

  /* ---------------------------------------------------------------- *
   * 6. Opening and closing
   * ---------------------------------------------------------------- */

  async function detectLanguage() {
    const sample = S.doc.blocks.slice(0, 40).map((b) => b.text).join(" ").slice(0, 2000);
    const stated = document.documentElement.lang.toLowerCase().split("-")[0];
    try {
      const { isReliable, languages } = await chrome.i18n.detectLanguage(sample);
      if (isReliable && languages[0]?.percentage > 60) return languages[0].language.split("-")[0];
    } catch (_) { /* fall through to what the page says */ }
    return stated || "en";
  }

  async function openReader() {
    if (S.open) return;
    S.open = true;
    for (const [name, mark] of Object.entries(marks)) CSS.highlights.set(`wordbeat-${name}`, mark);
    refresh();
    const [stored, lang] = await Promise.all([chrome.storage.local.get(["rate", "voices", "online"]), detectLanguage()]);
    S.fresh = stored.rate === undefined;
    S.rate = stored.rate || 1;
    S.saved = stored.voices || {};
    S.online = stored.online || {};
    S.asking = S.declined = false;
    S.lang = lang;
    ui.theme(isDark(S.doc.blocks[0]?.el || document.body));
    ui.mount();
    ui.state();
    ui.progress();
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    for (const [type, act] of listeners) window.addEventListener(type, act, { capture: true, passive: type !== "keydown" });
    if (S.voices.some((v) => !v.remote)) gotVoices(S.voices);
    else {
      // Usually immediate; speakFrom waits if the system needs longer.
      send({ t: "voices" });
      await new Promise((go) => { voiceWaiters.push(go); setTimeout(go, 300); });
    }
  }

  const pageAddress = () => location.href.split("#")[0];

  /** Carries on where reading was when WordBeat was closed on this page. The
   *  place is only kept in the page itself, so it's gone once the page is. */
  function resume() {
    const { left } = S;
    S.left = null;
    if (left?.page !== pageAddress()) return false;
    const same = S.doc.blocks.filter((b) => b.text === left.text && b.words.length > left.w);
    const b = same.sort((x, y) => Math.abs(x.i - left.i) - Math.abs(y.i - left.i))[0];
    if (b) seek(b, b.words[left.w][0]);
    return !!b;
  }

  /** One short tip at most, and never over a question or a warning. */
  function showTip(resumed) {
    if (!S.voice || S.offer || S.state !== "playing" || ui.talking()) return;
    if (S.fresh) {
      ui.say("Click any word to jump there, or press Space to pause. The 1× button changes speed and voice.", 12000);
      S.fresh = false;
      save();
    } else if (resumed) ui.say("Carrying on from where you stopped. Click any word to start there instead.", 6000);
  }

  function closeReader() {
    if (!S.open) return;
    S.left = S.b && !S.stopAt ? { page: pageAddress(), text: S.b.text, i: S.b.i, w: S.w } : null;
    pause();
    finish();
    S.open = false;
    S.doc = S.article = null;
    S.menuPoint = null;
    observer.disconnect();
    for (const [type, act] of listeners) window.removeEventListener(type, act, { capture: true });
    for (const name of Object.keys(marks)) CSS.highlights.delete(`wordbeat-${name}`);
    ui.say("");
    ui.hidePanel();
    ui.host.remove();
    port?.disconnect();
    port = null;
  }

  let queue = Promise.resolve();
  chrome.runtime.onMessage.addListener(({ cmd }) => {
    queue = queue.then(async () => {
      const wasOpen = S.open;
      const point = S.menuPoint;
      await openReader();
      if (cmd === "toggle") {
        if (wasOpen) toggle();
        else {
          const resumed = resume();
          if (!resumed) play();
          showTip(resumed);
        }
      } else if (cmd === "selection") {
        if (!readSelection()) ui.say("Select some text on the page first.");
      } else if (cmd === "here") {
        // Until WordBeat is open it can't see where the menu was opened.
        if (!wasOpen || !point) ui.say("Click the word to start from.");
        else if (!readPoint(point.x, point.y)) ui.say("There's no text to read there.");
      }
    }).catch((error) => console.error("WordBeat:", error));
  });
})();
