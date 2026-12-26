"use strict";

/* Text handling with no DOM in it, so it can be tested on its own
 * (tests/extension.test.js). */
(() => {
  // A word: letters with inner apostrophes or hyphens, or a number together
  // with its currency or percent sign, because a voice reports "$50" as one word.
  const WORD_RE = /[\p{L}\p{M}]+(?:['’\-][\p{L}\p{M}]+)*|[$€£¥₹]?\p{N}+(?:[.,]\p{N}+)*%?/gu;

  // Everything else that is punctuation or a symbol becomes a space, so a voice
  // doesn't say "asterisk" or "underscore". Same length, so offsets hold.
  const SPOKEN = new Set([..."., !?;:'’‘\"“”()/…–—-$€£¥₹%&+=°@"]);
  const EMOJI_RE = /\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Regional_Indicator}|[\u{FE0E}\u{FE0F}\u{200D}\u{20E3}]/gu;

  function speakable(text) {
    return text
      .replace(EMOJI_RE, (c) => " ".repeat(c.length))
      .replace(/[\p{P}\p{S}]/gu, (c) => (SPOKEN.has(c) ? c : " ".repeat(c.length)));
  }

  function words(text) {
    const out = [];
    for (const m of text.matchAll(WORD_RE)) out.push([m.index, m.index + m[0].length]);
    return out;
  }

  /** The word a voice means by `at`: the first one that ends after it, so a
   *  bracket or quote mark before a word counts as that word. */
  function wordAt(list, at) {
    let lo = 0, hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid][1] > at) hi = mid; else lo = mid + 1;
    }
    return lo < list.length ? lo : -1;
  }

  const ABBREVIATION_RE = /(?:^|[\s(])(?:Mr|Mrs|Ms|Dr|Prof|St|Sr|Jr|vs|e\.g|i\.e|No|Fig|cf|approx|\p{Lu})\.\s*$/u;
  const segmenters = new Map();

  /** Sentence ranges that cover the whole text. */
  function sentences(text, lang = "en") {
    if (!segmenters.has(lang)) {
      let s;
      try { s = new Intl.Segmenter(lang, { granularity: "sentence" }); }
      catch (_) { s = new Intl.Segmenter("en", { granularity: "sentence" }); }
      segmenters.set(lang, s);
    }
    const out = [];
    let glue = false;
    for (const { segment, index } of segmenters.get(lang).segment(text)) {
      if (glue) out[out.length - 1][1] = index + segment.length;
      else out.push([index, index + segment.length]);
      glue = ABBREVIATION_RE.test(segment);
    }
    return out;
  }

  const sentenceAt = (list, at) => Math.max(0, list.findIndex(([, end]) => at < end));

  const PIECE = 220;       // Chrome cuts off very long utterances
  const LONGEST = 350;

  /** Where the piece of speech starting at `from` ends. Whole sentences up to
   *  PIECE characters; only one when the voice reports no words, because then
   *  the sentence is the smallest thing that can be marked truthfully. */
  function pieceEnd(text, list, from, oneSentence = false) {
    let s = list.findIndex(([, end]) => from < end);
    if (s < 0) return text.length;
    let end = list[s][1];
    if (end - from > LONGEST) {
      const limit = from + PIECE;
      const mark = Math.max(...[", ", "; ", ": ", "— "].map((m) => text.lastIndexOf(m, limit)));
      if (mark > from) return mark + 1;
      const space = text.lastIndexOf(" ", limit);
      return space > from ? space : limit;
    }
    while (!oneSentence && ++s < list.length && list[s][1] - from <= PIECE) end = list[s][1];
    return end;
  }

  /** Runs of three or more blocks that are nothing but links are menus or
   *  "related" lists, not prose. Headings that link somewhere are kept. */
  function dropLinkRuns(blocks) {
    const out = [];
    let run = [];
    const flush = () => { if (run.length < 3) out.push(...run); run = []; };
    for (const b of blocks) {
      if (!b.heading && b.linked > b.text.length * 0.8) run.push(b);
      else { flush(); out.push(b); }
    }
    flush();
    return out;
  }

  const JUNK_RE = /(?:^|[\s_-])(?:related|recommend(?:ed|ations?)?|newsletter|subscribe|promo|advert(?:isement)?|ads?|social|share|sharing|sidebar|breadcrumbs?|cookies?|consent|popup|infobox|navbox|reflist|references|editsection|toc|hatnote|noprint)(?:[\s_-]|$)/i;
  const COMMENTS_RE = /(?:^|[\s_-])(?:comments?|commentlist|disqus)(?:[\s_-]|$)/i;

  const speaks = (v, lang) => v.lang.toLowerCase().split(/[-_]/)[0] === (lang || "en").toLowerCase().split("-")[0];

  /** The voice to start with: the one chosen before, or one on this computer
   *  in the page's language, preferably one that reports words. Never an online
   *  one by itself, because that sends the page's text to its provider. */
  function pickVoice(voices, lang, savedName) {
    const local = voices.filter((v) => speaks(v, lang) && !v.remote);
    return voices.find((v) => v.name === savedName) || local.find((v) => v.words) || local[0] || null;
  }

  /** An online voice to offer when this computer has none for the language. */
  function onlineVoice(voices, lang) {
    const online = voices.filter((v) => speaks(v, lang) && v.remote);
    return online.find((v) => v.words) || online[0] || null;
  }

  /** Which voice to start with, and which online one to ask about first.
   *  `voice` is only ever one that `allowed` accepts; `offer` waits for a yes. */
  function startVoice(voices, lang, wantedName, allowed) {
    const wanted = voices.find((v) => v.name === wantedName);
    if (wanted && allowed(wanted)) return { voice: wanted, offer: null, standIn: false };
    const local = pickVoice(voices, lang);
    if (local) return { voice: local, offer: wanted || null, standIn: false };
    const voice = pickVoice(voices, "en") || voices.find((v) => !v.remote) || null;
    const offer = wanted || onlineVoice(voices, lang)
      || (voice ? null : onlineVoice(voices, "en") || voices.find((v) => v.remote) || null);
    return { voice, offer, standIn: true };
  }

  const api = { speakable, words, wordAt, sentences, sentenceAt, pieceEnd, dropLinkRuns, pickVoice, onlineVoice, startVoice, JUNK_RE, COMMENTS_RE };
  if (typeof module === "object" && module.exports) module.exports = api;
  else globalThis.__wordbeatCore = api;
})();
