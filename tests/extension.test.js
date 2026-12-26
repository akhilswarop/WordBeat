// The browser extension's text handling (extension/core.js).
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const core = require("../extension/core.js");

const list = (text) => core.words(text).map(([a, b]) => text.slice(a, b));

describe("extension words", () => {
  it("keeps contractions, hyphens, money and percentages whole", () => {
    assert.deepEqual(list("It's well-known: $50, or 12% (3.5 more)"), ["It's", "well-known", "$50", "or", "12%", "3.5", "more"]);
  });

  it("finds the word for a position on it, inside it or on the mark before it", () => {
    const text = "one (two) 12% three";
    const w = core.words(text);
    const at = (i) => list(text)[core.wordAt(w, i)];
    assert.equal(at(0), "one");
    assert.equal(at(4), "two");
    assert.equal(at(6), "two");
    assert.equal(at(12), "12%");
    assert.equal(core.wordAt(w, text.length), -1);
  });
});

describe("extension speakable", () => {
  it("never changes the length", () => {
    for (const t of ["a * b_c", "party 🎉 time 👨‍👩‍👧 3️⃣", "$5 → 10% <b>", "plain"]) {
      assert.equal(core.speakable(t).length, t.length);
    }
  });

  it("drops noise and keeps meaning", () => {
    assert.equal(core.speakable("a_b*"), "a b ");
    assert.equal(core.speakable("$5 & 10%"), "$5 & 10%");
  });
});

describe("extension sentences", () => {
  const split = (t) => core.sentences(t).map(([a, b]) => t.slice(a, b).trim());

  it("splits prose without breaking decimals or titles", () => {
    assert.deepEqual(split("Dr. Smith paid 3.5 million. Then J. Doe left! Why?"),
      ["Dr. Smith paid 3.5 million.", "Then J. Doe left!", "Why?"]);
  });

  it("covers the whole text", () => {
    const t = "One. Two?  Three";
    const s = core.sentences(t);
    assert.equal(s[0][0], 0);
    assert.equal(s.at(-1)[1], t.length);
    for (let i = 1; i < s.length; i++) assert.equal(s[i][0], s[i - 1][1]);
  });

  it("falls back when the page's language tag is nonsense", () => {
    assert.equal(core.sentences("One. Two.", "not a language").length, 2);
  });
});

describe("extension pieces", () => {
  const pieces = (t, one) => {
    const s = core.sentences(t), out = [];
    for (let at = 0; at < t.length;) { const end = core.pieceEnd(t, s, at, one); assert.ok(end > at); out.push(t.slice(at, end)); at = end; }
    return out;
  };

  it("groups short sentences, or keeps them apart for voices without word events", () => {
    assert.equal(pieces("One here. Two here. Three here.").length, 1);
    assert.equal(pieces("One here. Two here. Three here.", true).length, 3);
  });

  it("breaks an endless sentence at commas and loses nothing", () => {
    for (const t of ["some words here, and ".repeat(60), "word ".repeat(300), "x".repeat(900)]) {
      const p = pieces(t);
      assert.equal(p.join(""), t);
      assert.ok(p.every((x) => x.length <= 350));
    }
  });
});

describe("extension blocks and voices", () => {
  it("drops runs of links but keeps single ones and headings", () => {
    const b = (text, linked, heading) => ({ text, linked, heading });
    const kept = core.dropLinkRuns([b("Prose", 0), b("link", 4), b("Prose", 0), b("a", 1), b("b", 1), b("c", 1), b("Head", 4, true)]);
    assert.deepEqual(kept.map((x) => x.text), ["Prose", "link", "Prose", "Head"]);
  });

  it("prefers the saved voice, then a local one that reports words", () => {
    const voices = [
      { name: "Net", lang: "en-US", remote: true, words: false },
      { name: "Plain", lang: "en-GB", remote: false, words: false },
      { name: "Good", lang: "en-US", remote: false, words: true },
      { name: "Hedda", lang: "de-DE", remote: false, words: true },
    ];
    assert.equal(core.pickVoice(voices, "en").name, "Good");
    assert.equal(core.pickVoice(voices, "de-AT").name, "Hedda");
    assert.equal(core.pickVoice(voices, "en", "Net").name, "Net");
    assert.equal(core.pickVoice(voices, "ta"), null);
  });

  it("offers an online voice but never picks one unasked", () => {
    const voices = [
      { name: "Plain net", lang: "fr-FR", remote: true, words: false },
      { name: "Word net", lang: "fr-CA", remote: true, words: true },
    ];
    assert.equal(core.pickVoice(voices, "fr"), null);
    assert.equal(core.onlineVoice(voices, "fr").name, "Word net");
    assert.equal(core.onlineVoice(voices, "de"), null);
  });

  it("only starts with an online voice the reader agreed to", () => {
    const local = { name: "George", lang: "en-GB", remote: false, words: true };
    const de = { name: "Deutsch", lang: "de-DE", remote: true, words: false };
    const en = { name: "US English", lang: "en-US", remote: true, words: false };
    const none = (v) => !v.remote, all = () => true;
    const pick = (...a) => { const r = core.startVoice(...a); return [r.voice?.name, r.offer?.name, r.standIn]; };
    assert.deepEqual(pick([local, de], "en", undefined, none), ["George", undefined, false]);
    assert.deepEqual(pick([local, de], "de", undefined, none), ["George", "Deutsch", true]);
    assert.deepEqual(pick([local, en], "fr", undefined, none), ["George", undefined, true]);
    assert.deepEqual(pick([de, en], "fr", undefined, none), [undefined, "US English", true]);
    assert.deepEqual(pick([de], "fr", undefined, none), [undefined, "Deutsch", true]);
    assert.deepEqual(pick([local, en], "en", "US English", none), ["George", "US English", false]);
    assert.deepEqual(pick([local, en], "en", "US English", all), ["US English", undefined, false]);
    for (const lang of ["en", "de", "fr"]) for (const voices of [[], [de], [en, de], [local, en]]) for (const w of [undefined, "Deutsch", "US English"]) {
      assert.ok(!core.startVoice(voices, lang, w, none).voice?.remote);
    }
  });

  it("recognises page furniture by class name, not by part of a word", () => {
    assert.ok(core.JUNK_RE.test("post related-posts"));
    assert.ok(core.COMMENTS_RE.test("comments"));
    assert.ok(!core.JUNK_RE.test("shadow leading adsorption"));
  });
});
