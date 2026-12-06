import * as store from './store.js';
import * as sb from './supabase.js';
import * as speech from './speech.js';
import * as focusGuard from './focus-guard.js';

// ---------------------------------------------------------------------------
// tiny DOM helper
// ---------------------------------------------------------------------------
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else if (v !== false && v != null) el.setAttribute(k, v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return el;
}
const $app = () => document.getElementById('app');

// Append children to an element, skipping null/false/undefined (which native
// .append() would otherwise stringify into stray "false" text nodes).
function add(parent, ...children) {
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    parent.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return parent;
}

// ---------------------------------------------------------------------------
// state + lookups
// ---------------------------------------------------------------------------
let DATA = null;
let currentUser = null;
// When set (a Set of "path::word" keys), the revision drill is restricted to
// just those words — used by the "pick subjects/units" screen and by
// "drill this morpheme family". Cleared whenever /drill is opened without the
// ?scope=1 flag (e.g. the plain nav link), so the default drill stays global.
let DRILL_SCOPE = null;

// Which drill ladder rungs a student wants in rotation — set on the Pick
// page (drillModeSettings). Default is everything on; the common case for
// turning one off is a student who isn't confident enough in their home
// language yet for the "home gloss → English" mode (rung 1), but any rung
// can be toggled. A brand-new word's FIRST attempt still always forces build
// (see renderDrill) — that's the intro mechanic, not a review rung, so it
// isn't gated by this.
const RUNG_LABELS = {
  1: 'Home language → English word',
  2: 'Definition → English word',
  3: 'Fix the wrong part',
  4: 'Build from parts',
  5: 'Type the word',
};
function drillRungPrefs() {
  const saved = store.getPref('drillRungs', null);
  return { 1: true, 2: true, 3: true, 4: true, 5: true, ...(saved || {}) };
}
function setDrillRungPref(rung, on) {
  const cur = drillRungPrefs();
  cur[rung] = on;
  if (![1, 2, 3, 4, 5].some((r) => cur[r])) cur[rung] = true; // always leave one on
  store.setPref('drillRungs', cur);
  return cur;
}

// 'other' is a picker option meaning "my language isn't listed" — it should
// never itself become the stored/displayed language (see promptOtherLanguage).
// Guard here too in case a stale value ever ends up in storage.
function getLang() {
  const v = store.getPref('lang', 'zh-Hans');
  return v === 'other' ? 'zh-Hans' : v;
}
// 'en' = English only, for students who speak English at home and want the
// vocabulary without a translation beside it. It is a picker option, not a
// language in the data: every translation lookup returns nothing for it, so
// the app falls back to its English definitions everywhere (study cards, the
// "match the meaning" check, drill rung 2), and rung 1 (home language ->
// English) has nothing to prompt with and drops out by itself.
const EN_ONLY = 'en';
const EN_ONLY_OPTION = { code: EN_ONLY, label: 'English only (no translation)' };
function englishOnly() { return getLang() === EN_ONLY; }
function langLabel(code) {
  const l = (DATA.languages || []).find((x) => x.code === code);
  return l ? l.label : code;
}
// Short, native-script names for the tag that sits beside each line once more
// than one language is on screen. The full labels ("简体中文（中国） Chinese
// (China)") are built for a dropdown and are far too long to repeat down a
// column of words.
const LANG_SHORT = {
  'zh-Hans': '简体中文', 'zh-Hant': '繁體中文', ja: '日本語', ko: '한국어',
  vi: 'Tiếng Việt', ar: 'العربية', fa: 'فارسی', ur: 'اردو', am: 'አማርኛ',
  ml: 'മലയാളം', ta: 'தமிழ்', tl: 'Tagalog', ps: 'پښتو', ro: 'Română',
  ru: 'Русский', fr: 'Français', hi: 'हिन्दी', es: 'Español',
};
function langShort(code) { return LANG_SHORT[code] || langLabel(code); }

// --- showing several languages at once (teacher display) --------------------
// One screen at the front of a room serves a class that rarely shares a home
// language. These are languages shown ALONGSIDE the student's own, so a teacher
// can put the word up in Chinese, Vietnamese and Spanish together instead of
// switching the picker for each child.
//
// Deliberately additive and display-only: `lang` stays the student's single
// language and still decides every drill prompt, answer and grade. Nothing here
// touches what is marked right or wrong.
function knownLang(code) {
  return !!code && code !== 'other' && code !== EN_ONLY
    && (DATA.languages || []).some((l) => l.code === code);
}
function getExtraLangs() {
  const raw = store.getPref('extraLangs', '');
  if (!raw || englishOnly()) return [];
  const seen = new Set([getLang()]); // never repeat the student's own language
  return String(raw).split(',').map((s) => s.trim()).filter((c) => {
    if (!knownLang(c) || seen.has(c)) return false;
    seen.add(c);
    return true;
  });
}
function setExtraLangs(list) { store.setPref('extraLangs', list.join(',')); }
// Whole words: the student's language leads, extras follow.
function wordLangs() { return [getLang(), ...getExtraLangs()]; }
// Morphemes and banks lead with the language the UNIT can actually show
// (displayLangFor already folded in the student's choice), then the extras.
function bankLangs(dispLang) {
  return [dispLang, ...getExtraLangs().filter((c) => c !== dispLang)];
}
// Render one translation per requested language.
// With a single language this returns exactly what the app returned before — a
// bare node, no tag, no wrapper — so a student who never touches this option
// sees a byte-for-byte unchanged page.
function transNodes(translations, langs, exact = false) {
  const pick = exact ? pickExact : pickTranslation;
  const found = [];
  for (const code of langs) {
    const text = pick(translations, code);
    if (text) found.push([code, text]);
  }
  if (!found.length) return null;
  if (langs.length === 1) return nat(found[0][1], found[0][0]);
  return h('span', { class: 'tr-stack' }, ...found.map(([code, text]) =>
    h('span', { class: 'tr-one' },
      h('i', { class: 'tr-tag' }, langShort(code)),
      h('span', { class: 'tr-text', lang: code }, nat(text, code)))));
}
// Prefer the student's chosen language; fall back to whatever is available
// rather than showing a blank cell (not every morpheme has every language).
function pickTranslation(translations, lang) {
  if (!translations || lang === EN_ONLY) return '';
  if (translations[lang]) return translations[lang];
  // Simplified and Traditional Chinese are the same language in different
  // scripts. A legacy source list may carry only one; prefer that over
  // silently falling through to an unrelated language.
  if (lang === 'zh-Hans' && translations['zh-Hant']) return translations['zh-Hant'];
  if (lang === 'zh-Hant' && translations['zh-Hans']) return translations['zh-Hans'];
  const keys = Object.keys(translations).filter((k) => k !== 'other');
  return keys.length ? translations[keys[0]] : (translations.other || '');
}
// Strict pick: the chosen language ONLY (Simplified/Traditional Chinese count as
// the same language, different script). No fall-through to some other language —
// that per-morpheme fall-through is what made a bank read as a mix of whatever
// happened to be available (e.g. Vietnamese on one row, Farsi on the next).
function pickExact(translations, lang) {
  if (!translations || lang === EN_ONLY) return '';
  if (translations[lang]) return translations[lang];
  if (lang === 'zh-Hans' && translations['zh-Hant']) return translations['zh-Hant'];
  if (lang === 'zh-Hant' && translations['zh-Hans']) return translations['zh-Hans'];
  return '';
}
// One language for a whole set of morpheme meanings: the student's choice if it
// appears at all, otherwise the most common language present — so meanings read
// consistently in ONE language instead of a per-morpheme mix.
function displayLangFor(dicts, lang) {
  if (lang === EN_ONLY) return EN_ONLY;   // no most-common-language fallback: English only means none
  const counts = {};
  for (const t of dicts) for (const code of Object.keys(t || {})) {
    if (code === 'other') continue;
    if (code === lang) return lang; // student's language is present
    counts[code] = (counts[code] || 0) + 1;
  }
  if (lang === 'zh-Hans' && counts['zh-Hant']) return 'zh-Hant';
  if (lang === 'zh-Hant' && counts['zh-Hans']) return 'zh-Hans';
  const sorted = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  return sorted.length ? sorted[0][0] : lang;
}
function unitDisplayLang(unit, lang) {
  const dicts = [];
  for (const w of (unit.words || [])) for (const p of (w.parts || [])) dicts.push(p.translations);
  return displayLangFor(dicts, lang);
}
// translations dict -> entries with the chosen language first
function orderedTranslations(translations, lang) {
  const entries = Object.entries(translations || {});
  entries.sort((a, b) => (a[0] === lang ? -1 : b[0] === lang ? 1 : 0));
  return entries;
}
function levelById(id) { return DATA.levels.find((l) => l.id === id); }
function subjectById(level, id) { return level && level.subjects.find((s) => s.id === id); }
function unitById(subject, id) { return subject && subject.units.find((u) => u.id === id); }
function folderById(subject, id) {
  return subject && (subject.folders || []).find((folder) => folder.id === id);
}
function folderUnits(subject, folder) {
  if (!subject || !folder) return [];
  const byId = new Map(subject.units.map((unit) => [unit.id, unit]));
  const listed = (folder.unitIds || []).map((id) => byId.get(id)).filter(Boolean);
  return listed.length ? listed : subject.units.filter((unit) => unit.folderId === folder.id);
}
// A folder may hold other folders: Humanities -> Geography -> Water in the
// World -> the nine lessons. A child names its parent, so nesting is one
// field and any depth works without new routes.
function folderChildren(subject, folder) {
  return (subject.folders || []).filter((f) => f.parentId === folder.id);
}
function folderAncestry(subject, folder) {
  const chain = []; const seen = new Set(); let cur = folder;
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id); chain.unshift(cur);
    cur = cur.parentId ? folderById(subject, cur.parentId) : null;
  }
  return chain;                                   // [root, ..., folder]
}
// Everything beneath a folder, however deep — so a parent card can count the
// words a student would actually meet inside it.
function folderUnitsDeep(subject, folder) {
  return folderChildren(subject, folder)
    .reduce((all, kid) => all.concat(folderUnitsDeep(subject, kid)), folderUnits(subject, folder));
}
function folderForUnit(subject, unit) {
  if (!subject || !unit) return null;
  if (unit.folderId) {
    const direct = folderById(subject, unit.folderId);
    if (direct) return direct;
  }
  return (subject.folders || []).find((folder) => (folder.unitIds || []).includes(unit.id)) || null;
}
function folderHref(level, subject, folder) {
  return `#/l/${level.id}/${subject.id}/f/${folder.id}`;
}
function unitParentHref(level, subject, unit) {
  const folder = folderForUnit(subject, unit);
  return folder ? folderHref(level, subject, folder) : `#/l/${level.id}/${subject.id}`;
}
function unitCrumbItems(level, subject, unit) {
  const items = [['Home', '#/'], [level.name, `#/l/${level.id}`],
    [subject.name, `#/l/${level.id}/${subject.id}`]];
  const folder = folderForUnit(subject, unit);
  if (folder) for (const f of folderAncestry(subject, folder))
    items.push([f.name, folderHref(level, subject, f)]);
  items.push([unit.name, null]);
  return items;
}

function resolvePath(path) {
  // path = "level/subject/unit"
  const [lid, sid, uid] = (path || '').split('/');
  const level = levelById(lid);
  const subject = subjectById(level, sid);
  const unit = unitById(subject, uid);
  return { level, subject, unit };
}

function subjectWordCount(s) { return s.units.reduce((n, u) => n + u.words.length, 0); }

// Aggregate progress across a unit's words, for the level/subject browse
// cards. null = not started at all; otherwise the WEAKEST bin present is the
// unit's overall status — a topic with even one still-learning word isn't
// "Consolidating" yet — so a glance at the folder tells you what still needs
// foundational work vs what's basically locked in.
const PROGRESS_LABEL = { learning: 'Learning', consolidating: 'Consolidating', mastered: 'Mastered' };
function unitProgress(u) {
  const items = u.words.map((w) => store.getItem(store.wordKey(u.path, w.word))).filter(Boolean);
  if (!items.length) return null;
  const bins = items.map((it) => store.binOf(it));
  const status = bins.includes('learning') ? 'learning'
    : bins.includes('consolidating') ? 'consolidating'
    : 'mastered';
  return { started: items.length, total: u.words.length, status };
}
function folderProgress(units) {
  const totalWords = units.reduce((total, unit) => total + unit.words.length, 0);
  let startedWords = 0, startedUnits = 0, masteredUnits = 0;
  for (const unit of units) {
    const progress = unitProgress(unit);
    if (!progress) continue;
    startedWords += progress.started;
    startedUnits++;
    if (progress.status === 'mastered' && progress.started === progress.total) masteredUnits++;
  }
  return { totalWords, startedWords, startedUnits, masteredUnits };
}
// Per-subject roll-up for the level page: how many topics have any progress,
// and how many are fully mastered. null when the student hasn't touched
// anything in this subject yet (nothing to show).
function subjectProgress(sub) {
  let started = 0, masteredUnits = 0;
  for (const u of sub.units) {
    const p = unitProgress(u);
    if (!p) continue;
    started++;
    if (p.status === 'mastered' && p.started === p.total) masteredUnits++;
  }
  return started ? { started, masteredUnits } : null;
}

// ---------------------------------------------------------------------------
// morpheme families — every word (across all units) that shares a morpheme
// ---------------------------------------------------------------------------
// Mirror of tools/translation_memory.norm_meaning so the family key computed in
// the browser matches the one baked into data/vocab.json at build time.
function normMeaning(m) {
  return (m || '').trim().toLowerCase()
    .replace(/\s*[/;,]\s*/g, '/').replace(/\s+/g, ' ').replace(/^[/ ]+|[/ ]+$/g, '');
}
function famKeyFor(part) {
  const surf = (part.surface || '').trim().toLowerCase();
  const nm = normMeaning(part.meaning);
  return nm ? `${surf}|${nm}` : null;
}
// The raw key uses whatever wording the author of that unit happened to type,
// and the same morpheme gets glossed a dozen ways across the file: "-ion" is
// written as "act of", "process of", "act or result of", "the act of (makes a
// noun)" and thirty other ways. Keyed literally, that one suffix shatters into
// thirty-odd families, and a student who learned "reflection" is never shown
// "explanation" — the exact connection the app exists to make.
//
// morpheme_dictionary is the curated layer that already knows this: each sense
// carries the wordings it answers to in `aka`. Resolving through it collapses
// the noise while keeping senses the dictionary deliberately separates (the
// "in-" of "immune" stays apart from the "in-" of "immigration").
let SENSE_INDEX = null;
function senseIndex() {
  if (SENSE_INDEX) return SENSE_INDEX;
  const dict = (DATA && DATA.morpheme_dictionary) || {};
  const claims = new Map();      // raw key -> Set of senses that answer to it
  for (const [key, entry] of Object.entries(dict)) {
    // Every spelling the sense wears claims its wordings: the im- of
    // "immigration" and the ir- of "irrigation" are the in- entry in
    // assimilated dress, and must resolve to it just as "in" does.
    const surfs = (entry.variants && entry.variants.length ? entry.variants : [entry.surface])
      .map((v) => (v || '').trim().toLowerCase()).filter(Boolean);
    if (!surfs.includes((entry.surface || '').trim().toLowerCase())) {
      surfs.push((entry.surface || '').trim().toLowerCase());
    }
    for (const g of [entry.gloss, ...(entry.aka || [])]) {
      const nm = normMeaning(g);
      if (!nm) continue;
      for (const surf of surfs) {
        const raw = `${surf}|${nm}`;
        if (!claims.has(raw)) claims.set(raw, new Set());
        claims.get(raw).add(key);
      }
    }
  }
  const idx = new Map();
  for (const [raw, senses] of claims) {
    // A wording two senses both answer to cannot be resolved — "in|not/into"
    // is claimed by both the "not" and the "into" prefix, and guessing would
    // teach the wrong link. Left alone, it keeps its own literal key.
    if (senses.size === 1) idx.set(raw, [...senses][0]);
  }
  SENSE_INDEX = idx;
  return idx;
}
// The curated sense a part belongs to — this, not the raw gloss, is what
// "the same piece" means everywhere in the app.
function senseKeyFor(part) {
  const raw = famKeyFor(part);
  if (!raw) return null;
  return senseIndex().get(raw) || raw;
}
// morpheme_families is built with the raw keys too, so it is fragmented the
// same way. Union the fragments that belong to one sense, once, on first use.
let MERGED_FAMILIES = null;
function mergedFamilies() {
  if (MERGED_FAMILIES) return MERGED_FAMILIES;
  const dict = (DATA && DATA.morpheme_dictionary) || {};
  const out = new Map();
  const seen = new Map();
  for (const [raw, fam] of Object.entries((DATA && DATA.morpheme_families) || {})) {
    const key = senseIndex().get(raw) || raw;
    let cur = out.get(key);
    if (!cur) {
      const sense = dict[key];
      // Prefer the dictionary's wording for the header: it is the reviewed one.
      cur = { surface: fam.surface, type: fam.type,
        meaning: (sense && sense.gloss) || fam.meaning, words: [] };
      out.set(key, cur);
      seen.set(key, new Set());
    }
    for (const w of fam.words) {
      const id = `${w[1]}::${w[0]}`;
      if (seen.get(key).has(id)) continue;
      seen.get(key).add(id);
      cur.words.push(w);
    }
  }
  for (const fam of out.values()) fam.words.sort((a, b) => a[0].localeCompare(b[0]));
  MERGED_FAMILIES = out;
  return out;
}
// ---- homographs: one spelling, more than one word-piece --------------------
// A curated sense carries `origin` when its spelling is shared with another,
// genuinely different morpheme (the Latin suffix -ion of "reflection" vs the
// Greek root of "cation") or with a sibling meaning worth teaching side by
// side (re- "again" vs re- "back"). Everywhere a gloss is shown, the other
// meanings ride along faintly, so students learn that the spelling has more
// than one job — and which job it is doing here.
function homographNote(part) {
  const dict = (DATA && DATA.morpheme_dictionary) || {};
  const key = senseKeyFor(part);
  const sense = key && dict[key];
  if (!sense || !sense.origin) return null;
  const surf = (sense.surface || '').toLowerCase();
  const siblings = Object.entries(dict)
    .filter(([k, v]) => k !== key && v.origin && (v.surface || '').toLowerCase() === surf)
    .map(([, v]) => v);
  if (!siblings.length) return null;
  // The origin tag is only informative when it separates the senses (Latin
  // suffix vs Greek root); three Latin senses of re- would just say "Latin"
  // three times, so it stays hidden there.
  const origins = new Set([sense.origin, ...siblings.map((x) => x.origin)]);
  return { sense, siblings, tagOrigins: origins.size > 1 };
}
// The nodes appended after a part's gloss: the active meaning is the one
// already printed; the same spelling's OTHER meanings follow in faint italics
// — unless that meaning is genuinely at work in this word too, in which case
// it stands at full strength alongside.
function glossAlts(part, wordText) {
  const note = homographNote(part);
  if (!note) return [];
  const out = [];
  if (note.tagOrigins) out.push(h('sup', { class: 'mo-origin' }, note.sense.origin));
  for (const sib of note.siblings) {
    const here = !!wordText && (sib.words || [])
      .some((r) => r[0].toLowerCase() === wordText.toLowerCase());
    out.push(h('i', {
      class: `mo-alt${here ? ' here' : ''}`,
      title: here ? 'Both meanings are at work in this word'
        : note.tagOrigins ? 'A different word-piece spelt the same way'
        : 'Another meaning of this same word-piece',
    }, ' · ', sib.gloss,
      note.tagOrigins ? h('sup', { class: 'mo-origin' }, sib.origin) : null));
  }
  return out;
}
function morphemeFamily(part) {
  const key = senseKeyFor(part);
  return key ? mergedFamilies().get(key) || null : null;
}
// Bold the shared morpheme inside a whole word, e.g. photo → **photo**synthesis.
function highlightMorph(word, surface) {
  const i = surface ? word.toLowerCase().indexOf(surface.toLowerCase()) : -1;
  if (i < 0) return h('span', {}, word);
  return h('span', {},
    word.slice(0, i),
    h('b', { class: 'mo-hit' }, word.slice(i, i + surface.length)),
    word.slice(i + surface.length));
}
// Only roots and prefixes carry meaning that transfers between words, so only
// they open a family. Suffixes (-ation, -ic, -al…) are grammatical glue: they
// still render as coloured chips (the word's full breakdown stays visible) but
// aren't tappable — their families are huge and low-insight.
const FAMILY_TYPES = new Set(['root', 'prefix']);
// A morpheme's literal spelling here sometimes differs from its familiar
// dictionary form — a silent letter drops before a vowel suffix ("create" →
// "creat-or"), a prefix's final consonant assimilates to the next sound
// ("con-" → "col-laborate"), a doubled vowel reduces (haplology: "bio-" →
// "-bic" in "aerobic"). part.variant carries that familiar form when it
// differs; this renders the literal surface plus a small muted hint of the
// change, so the "wrong-looking" spelling reads as taught, not as a typo.
function spellingChip(part) {
  const surf = part.surface;
  const variant = part.variant;
  if (!variant || variant.toLowerCase() === surf.toLowerCase()) return [surf];
  const a = surf.toLowerCase(), b = variant.toLowerCase();
  let lcp = 0;
  while (lcp < a.length && lcp < b.length && a[lcp] === b[lcp]) lcp++;
  if (surf.length === lcp && variant.length > lcp) {
    // the surface is a strict prefix of the familiar form: letters were
    // dropped right here — show them struck through, right after the chip.
    return [surf, h('span', { class: 'mo-drop', title: `usually spelt "${variant}"` }, variant.slice(lcp))];
  }
  // any other change (assimilation, substitution): note the familiar form.
  return [surf, h('span', { class: 'mo-was', title: `usually spelt "${variant}"` }, `≈${variant}`)];
}
// Colour a word's own spelling letter-by-letter by morpheme role — prefix,
// root and suffix tinted right inside the headword, not just in the chips
// below it. Falls back to plain text if the surfaces don't tile the spelling
// cleanly (e.g. an assimilated/variant spelling that spellingChip would flag).
function colourWordNodes(w) {
  if (!w.parts || w.parts.length < 2) return [w.word];
  const nodes = [];
  let rest = w.word;
  for (const p of w.parts) {
    const surf = p.surface;
    const idx = rest.toLowerCase().indexOf((surf || '').toLowerCase());
    if (!surf || idx === -1) return [w.word];
    if (idx > 0) nodes.push(rest.slice(0, idx));
    nodes.push(h('span', { class: `wb-part ${p.type || ''}` }, rest.slice(idx, idx + surf.length)));
    rest = rest.slice(idx + surf.length);
  }
  if (rest) nodes.push(rest);
  return nodes;
}
// The purple-lab morph line: each morpheme as a coloured monospace <code>
// followed by its gloss in italics, the parts joined by " + ", sitting under a
// dashed rule BELOW the meaning — and, where the word's origin note is short
// enough to read at a glance, that note inline on the line beneath (purple-lab's
// teaching note). A word with only one part gets no line at all rather than an
// invented breakdown. `tap(part)` may return {title, on, fam, run} to make a
// morpheme clickable; nothing else about it changes.
function morphLine(w, opts = {}) {
  if (!w.parts || w.parts.length < 2) return null;
  const { dispLang = '', tap = null, note = '' } = opts;
  const line = h('div', { class: 'morph-line' });
  w.parts.forEach((p, i) => {
    if (i) add(line, h('span', { class: 'ml-plus' }, '+'));
    const code = h('code', { class: `ml-code ${p.type || ''}`.trim(), title: p.surface }, ...spellingChip(p));
    const t = tap ? tap(p) : null;
    if (t) {
      add(line, h('button', {
        type: 'button',
        class: `ml-tap${t.on ? ' on' : ''}${t.fam ? ' fam' : ''}`,
        title: t.title || '',
        onclick: (e) => { e.preventDefault(); e.stopPropagation(); t.run(); },
      }, code));
    } else {
      add(line, code);
    }
    const native = dispLang ? transNodes(p.translations, bankLangs(dispLang), true) : null;
    add(line, ' ', h('i', { class: 'ml-gloss' },
      p.meaning || '', ...glossAlts(p, w.word), native ? ' \u00b7 ' : '', native || ''));
  });
  if (note) add(line, h('span', { class: 'ml-note' }, h('b', {}, 'Word story '), note));
  return line;
}
// An origin note longer than this stays behind the "Word story" disclosure
// rather than crowding the card; shorter ones read as purple-lab's note line.
const NOTE_INLINE_MAX = 200;
// A morpheme chip. Coloured by type; roots/prefixes with a family are tappable.
function morphemeChip(part, extraCls = '') {
  const fam = FAMILY_TYPES.has(part.type) ? morphemeFamily(part) : null;
  if (!fam) {
    return h('span', { class: `mo-chip ${part.type || ''} ${extraCls}`.trim(), title: part.surface }, ...spellingChip(part));
  }
  return h('button', {
    type: 'button',
    class: `mo-chip ${part.type || ''} has-fam ${extraCls}`.trim(),
    title: `See ${fam.words.length} words with “${part.surface}”`,
    onclick: (e) => { e.preventDefault(); e.stopPropagation(); openMorphemePanel(part); },
  }, ...spellingChip(part));
}
function closeOverlay(o) { o.remove(); }
function openMorphemePanel(part) {
  const fam = morphemeFamily(part);
  const overlay = h('div', { class: 'modal-overlay' });
  overlay.onclick = (e) => { if (e.target === overlay) closeOverlay(overlay); };
  const meaning = part.meaning || (fam && fam.meaning) || '';
  const typeLabel = { prefix: 'prefix', root: 'root', suffix: 'suffix' }[part.type] || '';
  const head = h('div', { class: 'mo-panel-head' },
    h('span', { class: `mo-chip ${part.type || ''} lg` }, ...spellingChip(part)),
    h('div', {},
      h('div', { class: 'mo-panel-meaning' }, meaning || '—', ...glossAlts(part, null)),
      typeLabel && h('div', { class: 'muted small' }, typeLabel)));

  const body = h('div', { class: 'mo-panel-body' });
  if (!fam) {
    add(body, h('p', { class: 'muted' },
      `“${part.surface}” only appears in this word so far — no family to show yet.`));
  } else {
    const words = fam.words;
    const CAP = 40;
    add(body, h('p', { class: 'muted small' },
      `${words.length} word${words.length === 1 ? '' : 's'} share this ${typeLabel || 'piece'}:`));
    const list = h('div', { class: 'mo-fam-list' });
    for (const [wtext, path, surf] of words.slice(0, CAP)) {
      const { level, subject, unit } = resolvePath(path);
      const tag = subject ? `${subject.name}${unit ? ' · ' + unit.name : ''}` : path;
      add(list, h('a', {
        class: 'mo-fam-row',
        href: unit ? `#/browse/${path}` : '#/',
        onclick: () => closeOverlay(overlay),
      },
        h('span', { class: 'mo-fam-word' }, highlightMorph(wtext, surf), say(wtext)),
        h('span', { class: 'mo-fam-tag muted small' }, tag)));
    }
    add(body, list);
    if (words.length > CAP) add(body, h('p', { class: 'muted small' }, `…and ${words.length - CAP} more`));
    add(body, h('button', {
      class: 'btn primary full',
      onclick: () => { closeOverlay(overlay); startFamilyDrill(fam); },
    }, `Drill these ${Math.min(words.length, CAP)} words →`));
  }

  overlay.append(h('div', { class: 'card mo-panel' },
    head,
    body,
    h('div', { class: 'row gap end' },
      h('button', { class: 'btn ghost', onclick: () => closeOverlay(overlay) }, 'Close'))));
  document.body.append(overlay);
}

// ---------------------------------------------------------------------------
// morpheme echoes — the words the student ALREADY owns that share a piece
// ---------------------------------------------------------------------------
// Morphology only pays off when a piece learned in one word is recognised in
// the next. The family panel above answers "what other words exist?"; this
// answers the more motivating question, "which of these do I already know?" —
// so meeting "photosynthesis" quietly recalls the photograph and telephoto
// this student earned earlier, shared piece lit, the rest dimmed.
//
// Indexed by family key (surface AND meaning), never surface alone: the "re"
// of "return" is a different piece from the "re" of "repeat", and lighting one
// up for the other would teach a link that isn't there.
let ECHO_INDEX = null;
function personalEchoIndex() {
  if (ECHO_INDEX) return ECHO_INDEX;
  const idx = new Map();
  for (const it of store.getCollection()) {
    const { unit } = resolvePath(it.path);
    const w = unit && unit.words.find((x) => x.word === it.word);
    if (!w || !(w.parts || []).length) continue;
    for (const p of w.parts) {
      const key = senseKeyFor(p);
      if (!key) continue;
      if (!idx.has(key)) idx.set(key, []);
      idx.get(key).push({ word: w, item: it });
    }
  }
  ECHO_INDEX = idx;
  return idx;
}
// Words are added to the collection mid-build, so the echoes grow as the
// student works. Drop the cache whenever the collection changes.
store.subscribe(() => { ECHO_INDEX = null; });

const ECHO_CAP = 6;
// Strongest anchor first: a mastered word is the most convincing evidence of
// "you already know this piece", so it leads.
const ECHO_BIN_RANK = { mastered: 0, consolidating: 1, learning: 2 };
// `hide` is the set of words the student is being asked to produce right now —
// showing those here would hand over the answer, so they are held back until
// built.
function echoesFor(part, hide) {
  const key = senseKeyFor(part);
  if (!key) return { key: null, list: [], total: 0 };
  // A word met in two units is two collection entries but one word to the
  // student, so it earns one line — the stronger entry's.
  const seen = new Map();
  for (const e of personalEchoIndex().get(key) || []) {
    const k = e.word.word.toLowerCase();
    if (hide && hide.has(k)) continue;
    const prev = seen.get(k);
    if (!prev || ECHO_BIN_RANK[store.binOf(e.item)] < ECHO_BIN_RANK[store.binOf(prev.item)]) {
      seen.set(k, e);
    }
  }
  const found = [...seen.values()]
    .sort((a, b) =>
      (ECHO_BIN_RANK[store.binOf(a.item)] - ECHO_BIN_RANK[store.binOf(b.item)])
      || ((b.item.box || 1) - (a.item.box || 1))
      || a.word.word.localeCompare(b.word.word));
  return { key, list: found.slice(0, ECHO_CAP), total: found.length };
}
// One recalled word, with the shared piece lit in its type colour and the rest
// dimmed — so the student sees *where* the piece sits inside a word they
// already own, not merely that it is in there.
//
// Walks the real spelling rather than concatenating the part surfaces: the
// parts do not always tile the word (the space in "cultural genocide", the
// "ag" of "encour-ag-ing"), and gluing them together would show the student a
// word they have never seen. Whatever falls between or after the parts renders
// dim alongside the unshared morphemes.
function echoWordEl(w, key) {
  const word = w.word, lower = word.toLowerCase();
  const spans = [];
  let at = 0;
  for (const p of w.parts) {
    const surf = (p.surface || '').trim();
    if (!surf) continue;
    const i = lower.indexOf(surf.toLowerCase(), at);
    if (i < 0) continue;
    if (i > at) spans.push(h('span', { class: 'echo-part' }, word.slice(at, i)));
    spans.push(h('span', {
      class: `echo-part ${senseKeyFor(p) === key ? `hit ${p.type || ''}` : ''}`.trim(),
    }, word.slice(i, i + surf.length)));
    at = i + surf.length;
  }
  if (at < word.length) spans.push(h('span', { class: 'echo-part' }, word.slice(at)));
  return h('span', { class: 'echo-word' }, ...spans);
}
// The margin panel itself. Deliberately quiet: it is a glance, not a
// destination — nothing to dismiss, no links to follow away mid-build.
function echoRail(part, hide) {
  const { key, list, total } = echoesFor(part, hide);
  const rail = h('aside', { class: 'echo-rail', 'aria-live': 'polite' },
    h('div', { class: 'echo-head' },
      h('span', { class: `mo-chip ${part.type || ''} echo-key` }, ...spellingChip(part)),
      part.meaning && h('span', { class: 'echo-head-gloss' },
        part.meaning, ...glossAlts(part, null))));
  if (!list.length) {
    add(rail, h('p', { class: 'echo-empty' },
      'The first word you have met with this piece — the next one will come easier.'));
    return rail;
  }
  add(rail, h('p', { class: 'echo-lede' },
    total === 1 ? 'You already know:' : 'You already know these:'));
  const ul = h('ul', { class: 'echo-list' });
  for (const e of list) {
    add(ul, h('li', { class: `echo-item ${store.binOf(e.item)}` },
      echoWordEl(e.word, key),
      e.word.meaning && h('span', { class: 'echo-gloss' }, e.word.meaning)));
  }
  add(rail, ul);
  if (total > list.length) {
    add(rail, h('p', { class: 'echo-more' }, `+${total - list.length} more in your words`));
  }
  return rail;
}

// ---------------------------------------------------------------------------
// scoped drills — seed the chosen words, then open /drill restricted to them
// ---------------------------------------------------------------------------
function startScopedDrill(pairs) {
  // pairs: [[path, word], ...] — add each to the collection (idempotent) so it
  // becomes due, then restrict the drill to exactly this set.
  const keys = new Set();
  for (const [path, word] of pairs) {
    store.addToCollection(path, word);
    keys.add(store.wordKey(path, word));
  }
  DRILL_SCOPE = keys;
  window.location.hash = '#/drill?scope=1';
}
function startFamilyDrill(fam) {
  startScopedDrill(fam.words.slice(0, 40).map(([w, path]) => [path, w]));
}
// The drill's working pool.
//  - unscoped (plain "drill everything"): the words currently due for review
//    (added, not yet mastered), most-due first.
//  - scoped (came from the Pick page): EXACTLY the chosen words, mastered
//    included — the student asked for these, so a mastered word they ticked is
//    still drillable. Same box/reps ordering so the shakiest come up first.
function scopedDue() {
  if (!DRILL_SCOPE) return store.dueForReview();
  return store.getCollection()
    .filter((it) => DRILL_SCOPE.has(it.key))
    .sort((a, b) => (a.box - b.box) || (a.reps - b.reps));
}
function scopeLabel() {
  if (!DRILL_SCOPE) return '';
  return `Custom set · ${DRILL_SCOPE.size} word${DRILL_SCOPE.size === 1 ? '' : 's'}`;
}

// ---------------------------------------------------------------------------
// router
// ---------------------------------------------------------------------------
const routes = [];
function route(pattern, handler) {
  routes.push({ parts: pattern.split('/').filter(Boolean), handler });
}
function router() {
  const path = (window.location.hash || '#/').slice(1).split('?')[0];
  const segs = path.split('/').filter(Boolean);
  for (const r of routes) {
    if (r.parts.length !== segs.length) continue;
    const params = {};
    let ok = true;
    for (let i = 0; i < r.parts.length; i++) {
      if (r.parts[i].startsWith(':')) params[r.parts[i].slice(1)] = decodeURIComponent(segs[i]);
      else if (r.parts[i] !== segs[i]) { ok = false; break; }
    }
    if (ok) {
      if (r.handler !== renderBuildBoard) focusGuard.release();
      window.scrollTo(0, 0);
      return r.handler(params);
    }
  }
  focusGuard.release();
  renderHome();
}

// ---------------------------------------------------------------------------
// chrome
// ---------------------------------------------------------------------------
function render(view) {
  const app = $app();
  app.innerHTML = '';
  app.append(view);
  updateNavCounts();
}
function updateNavCounts() {
  const badge = document.getElementById('nav-count');
  if (badge) { const s = store.stats(); badge.textContent = s.learning ? String(s.learning) : ''; }
}
// Requests stay on the student's device in the public build. A private school
// deployment may set this without publishing a staff address in the repository.
const REQUEST_EMAIL = '';

// "Other / my language" means "my language isn't in this list" — it is a
// TRIGGER, never a real display language. Picking it used to just get stored
// as the pref, which then silently fell through displayLangFor's
// most-common-language fallback (e.g. landing on Amharic) with no indication
// anything was wrong. Instead this asks what language the student speaks,
// emails the teacher to request it, and reverts the picker to whatever
// language the student was already using — so 'other' never gets persisted
// or displayed as if it were an actual language.
function promptOtherLanguage(selectEl, previousLang) {
  const input = h('input', { class: 'field', placeholder: 'e.g. Somali, Punjabi, Karen…' });
  const overlay = h('div', { class: 'modal-overlay' });
  function revert() { selectEl.value = previousLang; overlay.remove(); }
  function send() {
    const name = input.value.trim();
    if (!name) { input.focus(); return; }
    const message = [
      `A student's language isn't in Word Builder's list yet: "${name}"`,
      `\n(Sent automatically from Word Builder — ${new Date().toLocaleString()})`,
    ].join('');
    store.logEvent({ action: 'requested', subject: 'language', word: name, detail: 'language request' });
    if (REQUEST_EMAIL) {
      const mailto = `mailto:${REQUEST_EMAIL}` +
        `?subject=${encodeURIComponent('Word Builder — language request: ' + name)}` +
        `&body=${encodeURIComponent(message)}`;
      const a = document.createElement('a');
      a.href = mailto;
      a.click();
    }
    selectEl.value = previousLang;
    overlay.innerHTML = '';
    overlay.append(h('div', { class: 'card modal-card' },
      h('div', { class: 'big-emoji' }, '✉️'),
      h('p', {}, `Thanks — ${name} is saved on this device.`),
      h('p', { class: 'muted small' }, 'Show this request to your teacher.'),
      h('p', { class: 'muted small' }, `Meanwhile you're still set to ${langLabel(previousLang)}.`),
      h('button', { class: 'btn primary', onclick: () => overlay.remove() }, 'OK')));
  }
  overlay.onclick = (e) => { if (e.target === overlay) revert(); };
  overlay.append(h('div', { class: 'card modal-card' },
    h('p', { class: 'kicker' }, "What's your language?"),
    h('p', { class: 'build-hint' },
      "We'll ask your teacher to add it. You'll keep using your current language until then."),
    input,
    h('div', { class: 'row gap end' },
      h('button', { class: 'btn ghost', onclick: revert }, 'Cancel'),
      h('button', { class: 'btn primary', onclick: send }, 'Send request'))));
  document.body.append(overlay);
  input.focus();
}

function langPicker(onLight = false) {
  const sel = h('select', { class: onLight ? 'lang-select sm' : 'lang-select', 'aria-label': 'My language',
    onchange: (e) => {
      if (e.target.value === 'other') { promptOtherLanguage(sel, getLang()); return; }
      store.setPref('lang', e.target.value); router();
    } });
  for (const l of DATA.languages) {
    const opt = h('option', { value: l.code }, l.label);
    if (l.code === getLang()) opt.selected = true;
    sel.append(opt);
  }
  return sel;
}
// ---------------------------------------------------------------------------
// PRONUNCIATION RUBY — off by default
//
// Chinese translations used to carry pinyin inline, in brackets, in both the
// Simplified and the Traditional cell: 各種各樣 (gè zhǒng gè yàng). That is a
// reading aid a student cannot turn off, and in the Traditional cell it is the
// wrong system entirely — a Taiwan reader learns 注音, not pinyin. The brackets
// are gone from the data. This puts the reading back as ruby above the
// characters, at the press of a button, in the system that matches the script:
// pinyin over Simplified, bopomofo over Traditional.
//
// Default off, because the point of the translation is the meaning. The choice
// is per-device and lives in localStorage like every other preference.
// ---------------------------------------------------------------------------
let READINGS = null;              // loaded on first use, never on a cold page
let READINGS_PENDING = false;
const HAN_RE = /[\u3400-\u9FFF\uF900-\uFAFF]/;

function rubyOn() { return store.getPref('ruby', '0') === '1'; }
function rubyLangOk(lang) { return lang === 'zh-Hans' || lang === 'zh-Hant'; }
// The button only makes sense while the student is reading Chinese; for every
// other language there is nothing to put above the letters.
function rubyAvailable() { return rubyLangOk(getLang()); }

function loadReadings(then) {
  if (READINGS || READINGS_PENDING) { if (READINGS && then) then(); return; }
  READINGS_PENDING = true;
  fetch('data/readings.json?v=' + BUILD)
    .then((r) => (r.ok ? r.json() : null))
    .then((j) => { READINGS = j; READINGS_PENDING = false; if (then) then(); })
    .catch(() => { READINGS = null; READINGS_PENDING = false; });
}

// The readings for one exact string: the phrase-aware list when the generator
// found this string worth overriding, otherwise character by character.
function readingsFor(text, lang) {
  if (!READINGS) return null;
  const bopo = lang === 'zh-Hant';
  const phrase = (bopo ? READINGS.bopomofoPhrase : READINGS.pinyinPhrase) || {};
  if (phrase[text]) return phrase[text];
  const chars = (bopo ? READINGS.bopomofoChar : READINGS.pinyinChar) || {};
  const out = [];
  for (const ch of text) if (HAN_RE.test(ch)) out.push(chars[ch] || '');
  return out.length ? out : null;
}

// A translation string as a DOM node. Off, or not Chinese, or not yet loaded:
// the plain string, exactly as before — so nothing about the normal page
// changes. On: each Han character wrapped in <ruby> with its reading, and
// everything else (punctuation, Latin, spaces) left alone.
function nat(text, lang) {
  if (!text || typeof text !== 'string') return text;
  if (!rubyOn() || !rubyLangOk(lang) || !HAN_RE.test(text)) return text;
  if (!READINGS) { loadReadings(() => router()); return text; }
  const reads = readingsFor(text, lang);
  if (!reads) return text;
  const frag = document.createDocumentFragment();
  let i = 0, run = '';
  const flush = () => { if (run) { frag.append(document.createTextNode(run)); run = ''; } };
  for (const ch of text) {
    if (HAN_RE.test(ch)) {
      flush();
      const r = reads[i++] || '';
      frag.append(r ? h('ruby', {}, ch, h('rt', {}, r)) : document.createTextNode(ch));
    } else {
      run += ch;
    }
  }
  flush();
  // The two systems need different room: pinyin is a wide Latin string that
  // sits happily over one character, zhuyin is a tall stack of marks that
  // needs the base characters spread apart. The class lets the CSS tell them
  // apart without re-deriving the language.
  return h('span', { class: `nat ${lang === 'zh-Hant' ? 'bopo' : 'pinyin'}` }, frag);
}

// The control for the option above: chips for the languages currently added
// (tap to remove) plus a dropdown to add another. Sits next to the normal
// language picker on the pages a teacher actually projects.
function langExtraPicker(rerender) {
  if (englishOnly()) return null;   // English only shows no translations, so nothing to add
  const redraw = typeof rerender === 'function' ? rerender : router;
  const extras = getExtraLangs();
  const wrap = h('span', { class: 'lang-extra' });
  for (const code of extras) {
    add(wrap, h('button', {
      type: 'button', class: 'lang-chip',
      title: `Stop showing ${langLabel(code)}`,
      onclick: (e) => {
        e.preventDefault();
        setExtraLangs(extras.filter((c) => c !== code));
        redraw();
      },
    }, langShort(code), h('span', { class: 'lang-x' }, '×')));
  }
  const taken = new Set([getLang(), ...extras]);
  const available = (DATA.languages || [])
    .filter((l) => l.code !== 'other' && l.code !== EN_ONLY && !taken.has(l.code));
  if (!available.length) return wrap;
  const sel = h('select', {
    class: 'lang-select sm lang-add',
    'aria-label': 'Also show another language',
    onchange: (e) => {
      const code = e.target.value;
      if (!code) return;
      setExtraLangs([...extras, code]);
      redraw();
    },
  });
  sel.append(h('option', { value: '' },
    extras.length ? '+ another language' : '+ show another language'));
  for (const l of available) sel.append(h('option', { value: l.code }, l.label));
  add(wrap, sel);
  return wrap;
}

function rubyToggle(rerender) {
  if (!rubyAvailable()) return null;
  const on = rubyOn();
  const redraw = typeof rerender === 'function' ? rerender : router;
  const label = getLang() === 'zh-Hant' ? 'ㄅㄆㄇ' : 'pīnyīn';
  return h('button', {
    class: `ruby-toggle${on ? ' on' : ''}`, type: 'button',
    'aria-pressed': on ? 'true' : 'false',
    title: on ? 'Hide the pronunciation above the characters'
              : 'Show the pronunciation above the characters',
    onclick: (e) => {
      e.preventDefault();
      store.setPref('ruby', on ? '0' : '1');
      if (!on && !READINGS) loadReadings(redraw); else redraw();
    },
  }, label);
}

function stat(label, val) {
  return h('div', { class: 'stat' },
    h('div', { class: 'stat-val' }, String(val)),
    h('div', { class: 'stat-label' }, label));
}
// A small speaker button that pronounces `text` in language `code` (default
// English, Australian). Renders nothing when the browser has no speech engine.
// stopPropagation so tapping it inside a link/row doesn't also navigate.
function say(text, code = 'en', cls = '') {
  if (!speech.canSpeak() || !text) return null;
  return h('button', {
    class: `say-btn ${cls}`.trim(), type: 'button',
    'aria-label': `Listen to ${text}`, title: 'Listen',
    onclick: (e) => { e.preventDefault(); e.stopPropagation(); speech.speak(text, code); },
  }, '🔊');
}
// The whole suite (this app, Grammar Hub, Phonics) lives at separate origins,
// so browser Back does not reliably lead a student home — it can just close
// the tab or leave the site. Every crumb carries a real link out, on every
// screen this app has, not just the ones a student reached from a click.
const ELC_HUB = 'https://liaminhawai-cmd.github.io/ELC-Pages/index.html';
function hubLink() {
  return h('a', { class: 'hub-link', href: ELC_HUB }, '⌂ ELC Hub');
}
function crumb(items) {
  return h('nav', { class: 'crumb' }, hubLink(), h('span', { class: 'sep' }, '/'),
    ...items.flatMap(([label, href], i) => {
      const el = href ? h('a', { href }, label) : h('span', {}, label);
      return i ? [h('span', { class: 'sep' }, '/'), el] : [el];
    }));
}

// ---------------------------------------------------------------------------
// HOME — levels
// ---------------------------------------------------------------------------
function renderHome() {
  const s = store.stats();
  const st = store.streak();
  const cards = DATA.levels.map((lvl) => {
    const words = lvl.subjects.reduce((n, sub) => n + subjectWordCount(sub), 0);
    const ready = lvl.subjects.filter((sub) => subjectWordCount(sub) > 0).length;
    return h('a', { class: 'card level-card', href: `#/l/${lvl.id}` },
      h('h3', {}, lvl.name),
      h('p', { class: 'muted' }, lvl.subtitle),
      h('p', { class: 'card-meta' },
        `${lvl.subjects.length} subjects · ${ready ? `${words} words ready` : 'coming soon'}`));
  });
  render(h('div', { class: 'stack' },
    hubLink(),
    h('section', { class: 'hero' },
      h('h1', {}, 'Word Builder'),
      h('p', { class: 'lead' },
        'Pick your level and subject, build each word from its morphemes, guess the meaning, ' +
        'then master it with flashcards.'),
      h('div', { class: 'hero-row' }, h('span', { class: 'muted' }, 'My language:'), langPicker(),
        rubyToggle())),
    s.total > 0 && h('section', { class: 'statbar' },
      st.current > 0 && stat('🔥 Day streak', st.current),
      stat('In progress', s.learning), stat('Mastered', s.mastered), stat('Reviews done', s.reviews),
      h('a', { class: 'btn', href: '#/pick' }, 'Revision drill →'),
      h('a', { class: 'btn ghost', href: '#/progress' }, 'My progress')),
    h('h2', { class: 'section-title' }, 'Choose your level'),
    h('div', { class: 'grid' }, ...cards)));
}

// ---------------------------------------------------------------------------
// LEVEL — subjects
// ---------------------------------------------------------------------------
function renderLevel({ levelId }) {
  const level = levelById(levelId);
  if (!level) return renderHome();
  const grid = h('div', { class: 'grid subjects' });
  level.subjects.forEach((sub) => {
    const words = subjectWordCount(sub);
    const ready = sub.units.length > 0;
    const href = ready ? `#/l/${level.id}/${sub.id}` : `#/request/${level.id}/${sub.id}`;
    const prog = ready ? subjectProgress(sub) : null;
    // A featured subject (Command Terms — the language every exam is written
    // in, useful whatever else the student picked) spans the grid as a banner
    // instead of hiding alphabetically among 30 look-alike cards.
    grid.append(h('a', { class: `card subject-card ${sub.featured ? 'featured' : ''} ${ready ? '' : 'soon'}`.trim(), href },
      h('div', { class: 'card-tag' }, ready ? `${words} words` : 'Request this list'),
      h('h3', {}, sub.name),
      sub.subtitle && h('p', { class: 'muted subj-sub' }, sub.subtitle),
      prog && prog.started > 0 && h('p', { class: 'card-progress muted small' },
        `${prog.started} topic${prog.started === 1 ? '' : 's'} started`,
        prog.masteredUnits > 0 ? ` · ${prog.masteredUnits} mastered` : '')));
  });
  render(h('div', { class: 'stack' },
    crumb([['Home', '#/'], [level.name, null]]),
    h('h1', {}, level.name),
    h('p', { class: 'muted' }, level.subtitle),
    grid,
    h('p', { class: 'muted small' },
      "Can't find your subject? ",
      h('a', { href: `#/request/${level.id}` }, 'Request a new topic'))));
}

// ---------------------------------------------------------------------------
// SUBJECT — folders + units
// ---------------------------------------------------------------------------
function unitCard(unit) {
  const empty = unit.words.length === 0;
  const progress = unitProgress(unit);
  const done = progress ? progress.started : 0;
  const pct = unit.words.length ? Math.round((done / unit.words.length) * 100) : 0;
  const href = empty ? `#/request/${unit.path}`
    : unit.interactive ? `#/learn/${unit.path}` : `#/browse/${unit.path}`;
  return h('a', { class: `card unit-card ${empty ? 'soon' : ''}`, href },
    h('div', { class: 'card-tag' }, empty ? 'Request this list' : unit.interactive ? 'Build' : 'Browse'),
    h('h3', {}, unit.name),
    h('p', { class: 'card-meta' }, empty ? 'Not added yet' : `${unit.words.length} words`),
    unit.interactive && !empty && h('div', { class: 'progress' },
      h('div', { class: 'progress-fill', style: `width:${pct}%` })),
    unit.interactive && !empty && h('p', { class: `muted small ${progress ? 'unit-status-' + progress.status : ''}` },
      progress ? `${done}/${unit.words.length} · ${PROGRESS_LABEL[progress.status]}` : `${done}/${unit.words.length} started`));
}

// "3 topics", "1 topic" — a folder holding a single topic should not say "1 topics".
function topicCount(n) { return `${n} ${n === 1 ? 'topic' : 'topics'}`; }

function folderCard(level, subject, folder) {
  const kids  = folderChildren(subject, folder);
  const own   = folderUnits(subject, folder);         // topics sitting directly inside
  const units = folderUnitsDeep(subject, folder);     // plus everything nested below
  const progress = folderProgress(units);
  const pct = progress.totalWords
    ? Math.round((progress.startedWords / progress.totalWords) * 100) : 0;
  // A folder of folders counts its folders; a folder of topics counts topics;
  // a folder holding both must say so, or "1 part" hides four topic cards. The
  // topic count is what opens directly inside — the ones nested a level down
  // are already spoken for by their own part.
  const inside = kids.length
    ? `${kids.length} ${kids.length === 1 ? 'part' : 'parts'}` +
      (own.length ? ` and ${topicCount(own.length)}` : '')
    : topicCount(own.length);
  // "Subject" is for a folder that is nothing but folders (Humanities ->
  // Geography). One that also holds its own topics is a folder like any other.
  return h('a', { class: 'card folder-card', href: folderHref(level, subject, folder) },
    h('div', { class: 'card-tag' }, kids.length && !own.length ? 'Subject' : 'Topic folder'),
    h('h3', {}, h('span', { class: 'folder-icon', 'aria-hidden': 'true' }, '▰'), folder.name),
    h('p', { class: 'muted' }, folder.subtitle || ''),
    h('p', { class: 'card-meta' }, `${inside} · ${progress.totalWords} words`),
    h('div', { class: 'progress' }, h('div', { class: 'progress-fill', style: `width:${pct}%` })),
    h('p', { class: 'muted small' }, progress.startedUnits
      ? `${progress.startedUnits}/${units.length} started${progress.masteredUnits ? ` · ${progress.masteredUnits} mastered` : ''}`
      : kids.length ? 'Open to choose a topic' : 'Open the folder to choose a topic'));
}

function renderSubject({ levelId, subjectId }) {
  const level = levelById(levelId);
  const subject = subjectById(level, subjectId);
  if (!subject) return renderHome();
  // Only the top of the tree here; a nested folder shows inside its parent.
  const folders = (subject.folders || [])
    .filter((folder) => !folder.parentId && folderUnitsDeep(subject, folder).length);
  const grouped = (subject.folders || [])
    .flatMap((folder) => folderUnits(subject, folder).map((unit) => unit.id));
  const groupedUnitIds = new Set(grouped);
  const cards = [
    ...folders.map((folder) => folderCard(level, subject, folder)),
    ...subject.units.filter((unit) => !groupedUnitIds.has(unit.id)).map(unitCard),
  ];
  // A real boolean: a bare `0 || 0` here rendered as a stray "0" on the page.
  const hasBank = !!(subject.morphemes &&
    (subject.morphemes.prefixes.length || subject.morphemes.roots.length));
  render(h('div', { class: 'stack' },
    crumb([['Home', '#/'], [level.name, `#/l/${level.id}`], [subject.name, null]]),
    h('h1', {}, subject.name),
    h('p', { class: 'muted' }, subject.subtitle || ''),
    h('div', { class: 'toolbar' },
      hasBank && h('a', { class: 'btn ghost', href: `#/morphemes/${level.id}/${subject.id}` }, 'Morpheme bank'),
      h('a', { class: 'btn ghost', href: '#/pick' }, 'Revision drill')),
    cards.length
      ? h('div', { class: 'grid' }, ...cards)
      : h('div', { class: 'card done-card' },
          h('p', { class: 'muted' }, 'No units added yet.'),
          h('a', { class: 'btn primary', href: `#/request/${level.id}/${subject.id}` }, 'Request this list'))));
}

function renderFolder({ levelId, subjectId, folderId }) {
  const level = levelById(levelId);
  const subject = subjectById(level, subjectId);
  const folder = folderById(subject, folderId);
  if (!folder) return renderSubject({ levelId, subjectId });
  const kids  = folderChildren(subject, folder);
  const units = folderUnits(subject, folder);          // this folder's own topics
  const all   = folderUnitsDeep(subject, folder);      // plus everything nested
  const progress = folderProgress(all);
  // Trail back up through every ancestor, so a student three levels deep can
  // still see where they are and step back one at a time.
  const trail = [['Home', '#/'], [level.name, `#/l/${level.id}`],
    [subject.name, `#/l/${level.id}/${subject.id}`]];
  const chain = folderAncestry(subject, folder);
  chain.forEach((f, i) => trail.push([f.name,
    i === chain.length - 1 ? null : folderHref(level, subject, f)]));
  const inside = kids.length
    ? `${kids.length} ${kids.length === 1 ? 'part' : 'parts'}${units.length ? ` and ${topicCount(units.length)}` : ''}`
    : topicCount(units.length);
  render(h('div', { class: 'stack' },
    crumb(trail),
    h('div', { class: 'folder-heading' },
      h('div', { class: 'folder-heading-icon', 'aria-hidden': 'true' }, '▰'),
      h('div', {},
        h('p', { class: 'kicker' }, kids.length ? 'Subject' : 'Vocabulary folder'),
        h('h1', {}, folder.name),
        h('p', { class: 'muted' }, folder.subtitle || ''))),
    h('p', { class: 'folder-summary muted small' },
      `${inside} · ${progress.totalWords} words · choose one to study and build`),
    h('div', { class: 'toolbar' },
      folder.sourceUrl && h('a', { class: 'btn ghost', href: folder.sourceUrl,
        target: '_blank', rel: 'noopener' }, `${folder.sourceLabel || 'Read the source'} ↗`),
      h('a', { class: 'btn ghost', href: '#/pick' }, 'Revision drill')),
    (kids.length || units.length)
      ? h('div', { class: 'grid' },
          ...kids.map((kid) => folderCard(level, subject, kid)),
          ...units.map(unitCard))
      : h('div', { class: 'card done-card' }, h('p', { class: 'muted' }, 'Nothing added here yet.'))));
}

// ---------------------------------------------------------------------------
// REQUEST — "this list hasn't been made yet" -> send the teacher a request
// ---------------------------------------------------------------------------
// Requests are saved in the student's browser. The public build contains no
// staff email address and sends nothing to a backend.

function renderRequest({ levelId, subjectId, unitId }) {
  const level = levelById(levelId);
  if (!level) return renderHome();
  const subject = subjectId ? subjectById(level, subjectId) : null;
  const unit = subject && unitId ? unitById(subject, unitId) : null;

  const crumbItems = [['Home', '#/'], [level.name, `#/l/${level.id}`]];
  if (subject) crumbItems.push([subject.name, subject.units.length ? `#/l/${level.id}/${subject.id}` : null]);
  if (unit) crumbItems.push([unit.name, null]);

  const needsSubjectInput = !subject;
  const needsUnitInput = subject && !unit;
  const subjectInput = needsSubjectInput
    ? h('input', { class: 'field', placeholder: 'e.g. Legal Studies, or a topic within a subject' }) : null;
  const unitInput = needsUnitInput
    ? h('input', { class: 'field', placeholder: `e.g. a topic within ${subject.name}` }) : null;
  const noteInput = h('textarea', { class: 'guess', rows: '3',
    placeholder: 'Anything specific you want included? (optional)' });

  const card = h('div', { class: 'card build-card' });

  function draw() {
    card.innerHTML = '';
    add(card,
      h('p', { class: 'kicker' }, 'Request this word list'),
      h('p', { class: 'build-hint' },
        unit
          ? `"${unit.name}" hasn't been added yet. Send a request to your teacher and they'll add it.`
          : subject
            ? `Tell your teacher what topic you'd like added to ${subject.name}.`
            : `Tell your teacher what subject or topic you'd like added to ${level.name}.`),
      subjectInput, unitInput, noteInput,
      h('div', { class: 'row gap' },
        h('button', { class: 'btn primary', onclick: onSend }, 'Send request to your teacher')),
      h('div', { class: 'feedback', id: 'fb' }));
  }

  function onSend() {
    if (needsSubjectInput && !subjectInput.value.trim()) {
      const fb = card.querySelector('#fb');
      fb.className = 'feedback warn'; fb.textContent = 'Please say what subject or topic you want.';
      return;
    }
    if (needsUnitInput && !unitInput.value.trim()) {
      const fb = card.querySelector('#fb');
      fb.className = 'feedback warn'; fb.textContent = 'Please say what topic you want.';
      return;
    }
    const target = unit ? unit.name : needsUnitInput ? unitInput.value.trim() : null;
    const subjectName = subject ? subject.name : needsSubjectInput ? subjectInput.value.trim() : null;
    const note = noteInput.value.trim();
    const pathLabel = [level.name, subjectName, target].filter(Boolean).join(' · ');
    const message = [
      `A student requested a new word list: ${pathLabel}`,
      note ? `\nNote from student: ${note}` : '',
      `\n(Sent automatically from Word Builder — ${new Date().toLocaleString()})`,
    ].join('');

    store.logEvent({
      action: 'requested',
      subject: unit ? unit.path : `${level.id}/${subject ? subject.id : ''}`,
      word: target || '',
      detail: note,
    });

    if (REQUEST_EMAIL) {
      const mailto = `mailto:${REQUEST_EMAIL}` +
        `?subject=${encodeURIComponent('Word Builder — list request: ' + pathLabel)}` +
        `&body=${encodeURIComponent(message)}`;
      const a = document.createElement('a');
      a.href = mailto;
      a.click();
    }

    card.innerHTML = '';
    card.append(
      h('p', { class: 'kicker' }, 'Request saved'),
      h('div', { class: 'big-emoji' }, '📝'),
      h('p', {}, `Your request for "${pathLabel}" is saved on this device.`),
      h('p', { class: 'muted small' }, 'Show this to your teacher:'),
      h('div', { class: 'meaning-box' }, h('p', { class: 'meaning' }, message)),
      h('a', { class: 'btn primary', href: '#/' }, 'Back to home'));
  }

  draw();
  render(h('div', { class: 'stack' }, crumb(crumbItems), h('h1', {}, 'Request a word list'), card));
}

// ---------------------------------------------------------------------------
// LEARN (core interactive)
// ---------------------------------------------------------------------------
// An unobtrusive running list of the unit's words: the ones already made show
// solid with a ✓, the current one is highlighted, and the words still to make
// are faded — so a student can always see how far along the list they are.
function wordProgressStrip(unit, currentIdx) {
  let done = 0;
  const chips = unit.words.map((w, i) => {
    const built = !!store.getItem(store.wordKey(unit.path, w.word));
    if (built) done += 1;
    const cls = i === currentIdx ? 'wm-current' : built ? 'wm-done' : 'wm-todo';
    return h('span', { class: `wm-chip ${cls}` }, (built ? '✓ ' : '') + w.word);
  });
  return h('div', { class: 'wordmap' },
    h('div', { class: 'wm-title muted small' }, `Your word list — ${done}/${unit.words.length} made`),
    h('div', { class: 'wm-list' }, ...chips));
}

// Split a unit into small sets grouped by SHARED MORPHEMES, so each set's
// morpheme bank stays small and coherent (words that share pieces learn
// together). Greedy: seed a set, then keep adding whichever remaining word
// shares the most morphemes with it, up to `target` words.
function buildSets(unit, target = 6) {
  const key = (w) => (w.parts || []).map((p) => p.surface.toLowerCase());
  const remaining = unit.words.slice();
  const sets = [];
  while (remaining.length) {
    const set = [remaining.shift()];
    const morphs = new Set(key(set[0]));
    while (set.length < target && remaining.length) {
      let bestI = 0, bestShare = -1;
      for (let i = 0; i < remaining.length; i++) {
        const share = key(remaining[i]).filter((m) => morphs.has(m)).length;
        if (share > bestShare) { bestShare = share; bestI = i; }
      }
      const w = remaining.splice(bestI, 1)[0];
      set.push(w);
      key(w).forEach((m) => morphs.add(m));
    }
    sets.push(set);
  }
  return sets;
}

// Normalise a typed answer for lenient comparison (case, spaces, punctuation).
function normAnswer(s) {
  return (s || '').toLowerCase().replace(/[\s‌]+/g, '').replace(/[.,;،؛。、]/g, '').trim();
}

// The build board: study a small set, build every word from its morphemes in
// any order (the WORD is hidden — you build from the definition), done words
// drop to the bottom, then a meaning check you choose the mode of.
function renderBuildBoard({ levelId, subjectId, unitId }) {
  const path = `${levelId}/${subjectId}/${unitId}`;
  const { level, subject, unit } = resolvePath(path);
  if (!unit) return renderHome();
  if (!unit.interactive) return renderBrowse({ levelId, subjectId, unitId });
  const parentHref = unitParentHref(level, subject, unit);
  // Fullscreen guard: leaving fullscreen twice restarts the unit (new state).
  focusGuard.enter(() => renderBuildBoard({ levelId, subjectId, unitId }));

  const sets = buildSets(unit);
  let si = 0;              // current set index
  let phase = 'study';     // study | build | check
  let st = null;           // per-set state
  let echoPart = null;     // morpheme whose personal echoes are in the margin

  function initSet() {
    const words = sets[si];
    st = { held: null, checkMode: null, check: {} };
    st.build = words.map((w) => {
      const buildable = (w.parts || []).length >= 2;
      // "remember this" words have no morphemes to build, but they still get a
      // task — recognise the word from its meaning (see revealRow) — rather
      // than starting pre-done with nothing for the student to actually do.
      const rec = { w, buildable, slots: (w.parts || []).map(() => null), done: false };
      // Degenerate guard: a non-buildable word with NEITHER an English meaning
      // NOR any translation has no prompt to recognise it by, so it can only
      // start done — there is genuinely nothing to test. (Not reachable with
      // current data; every word carries at least a translation.)
      const hasPrompt = !!(w.meaning || (w.translations && Object.keys(w.translations).some((k) => k !== 'other')));
      if (!buildable && !hasPrompt) { rec.done = true; store.addToCollection(unit.path, w.word); }
      return rec;
    });
  }
  function bankMorphemes() {
    const seen = new Map();
    for (const b of st.build) {
      if (!b.buildable) continue;
      for (const p of b.w.parts) {
        const k = p.surface.toLowerCase();
        if (!seen.has(k)) seen.set(k, p);
      }
    }
    // stable but non-obvious order
    return [...seen.values()].sort((a, b) => a.surface.localeCompare(b.surface));
  }
  function head(labelRight) {
    const totalDone = sets.slice(0, si).reduce((n, s) => n + s.length, 0)
      + (st ? st.build.filter((b) => b.done).length : 0);
    const totalWords = unit.words.length;
    // The sets are a grouping, not a sequence: any of them is a fine place to
    // start, so each is a tappable chip rather than a locked "Set 2 of 6"
    // counter — a student can jump to the set their class is up to.
    const setPicker = sets.length > 1
      ? h('div', { class: 'set-picker' }, ...sets.map((_, i) =>
          h('button', {
            class: `bin-chip set-chip ${i === si ? 'active' : ''}`.trim(), type: 'button',
            onclick: () => { if (i !== si) { si = i; phase = 'study'; st = null; echoPart = null; render_(); } },
          }, `Set ${i + 1}`)))
      : null;
    return h('div', { class: 'learn-head' },
      h('div', {},
        setPicker,
        h('span', { class: 'muted small' }, `${sets[si].length} words in this set`),
        h('div', { class: 'progress thin' },
          h('div', { class: 'progress-fill', style: `width:${(totalDone / totalWords) * 100}%` }))),
      h('div', { class: 'row gap' }, buildLangPicker(), rubyToggle(render_),
        langExtraPicker(render_),
        labelRight,
        h('a', { class: 'btn ghost small', href: parentHref }, 'Exit')));
  }
  function buildLangPicker() {
    const sel = h('select', { class: 'lang-select sm', 'aria-label': 'My language',
      onchange: (e) => {
        if (e.target.value === 'other') { promptOtherLanguage(sel, getLang()); return; }
        store.setPref('lang', e.target.value); render_();
      } });
    for (const l of DATA.languages) {
      const opt = h('option', { value: l.code }, l.label);
      if (l.code === getLang()) opt.selected = true;
      sel.append(opt);
    }
    return sel;
  }
  const crumbBar = () => crumb(unitCrumbItems(level, subject, unit));

  // ---- STUDY: see the whole set (word + parts + meaning + translation) ----
  function studyView() {
    const lang = getLang();
    const dispLang = unitDisplayLang(unit, lang);
    const cards = sets[si].map((w) => {
      const inlineNote = w.origin && w.origin.length <= NOTE_INLINE_MAX ? w.origin : '';
      return h('div', { class: 'study-card' },
        h('div', { class: 'study-word' }, h('strong', {}, ...colourWordNodes(w)), say(w.word)),
        h('p', { class: 'study-def' }, w.meaning || ''),
        morphLine(w, {
          dispLang,
          note: inlineNote,
          tap: (p) => {
            const on = !!(echoPart && senseKeyFor(echoPart) === senseKeyFor(p));
            return { title: 'See your own words that share this piece', on,
              run: () => { echoPart = on ? null : p; render_(); } };
          },
        }),
        transNodes(w.translations, wordLangs()) &&
          h('p', { class: 'study-trans wtr' }, transNodes(w.translations, wordLangs())),
        w.example && h('p', { class: 'study-example' }, '“' + w.example + '”'),
        w.context && h('p', { class: 'study-context' }, h('b', {}, 'In the text: '), w.context),
        w.origin && !inlineNote && h('details', { class: 'word-story' },
          h('summary', {}, 'Word story'), h('p', {}, w.origin)));
    });
    return h('div', { class: 'stack learn' }, crumbBar(),
      head(null),
      h('div', { class: 'board-intro' },
        h('h2', {}, 'Study the words'),
        h('p', { class: 'muted small' }, 'Read each word, its parts and meaning. Tap any part to see your own words that already use it. When you build, the words are hidden — so learn them now.')),
      sets[si].some((w) => w.parts && w.parts.length >= 2) && h('div', { class: 'bank-legend ink' },
        h('span', { class: 'prefix' }, h('i', { class: 'prefix' }), 'Prefix'),
        h('span', { class: 'root' }, h('i', { class: 'root' }), 'Root'),
        h('span', { class: 'suffix' }, h('i', { class: 'suffix' }), 'Suffix'),
        h('span', { class: 'muted' }, '— the same colours mark each word’s parts below')),
      echoPart && echoRail(echoPart),
      h('div', { class: 'study-list' }, ...cards),
      h('div', { class: 'row gap end' },
        h('button', { class: 'btn primary', onclick: () => { phase = 'build'; initSet(); render_(); } },
          'Start building →')));
  }

  // ---- BUILD: ALL words buildable at once, any order. Two ways to place a
  //      part: DRAG it onto a box, or TAP it (it lifts) then TAP a box. No
  //      single "active" word. Finished words minimise and sink to the bottom.
  function gradeRow(b) {
    if (!b.slots.every((x) => x != null)) return;
    const correct = b.w.parts.map((x) => x.surface.toLowerCase());
    const got = b.slots.map((x) => x.toLowerCase());
    if (correct.every((c, k) => c === got[k])) {
      b.done = true;
      store.addToCollection(unit.path, b.w.word); // flows into the drill
    } else {
      b.wrong = true;
      setTimeout(() => { b.slots = b.w.parts.map(() => null); b.wrong = false; render_(); }, 700);
    }
  }
  function placeAt(ri, k, surface) {
    const b = st.build[ri];
    if (!b || !b.buildable || b.done || !surface || b.slots[k] != null) return;
    b.slots[k] = surface;
    st.held = null;
    gradeRow(b);
    render_();
  }
  function dropOnRow(ri, surface) {
    const b = st.build[ri];
    if (!b || !b.buildable || b.done) return;
    const k = b.slots.indexOf(null);
    if (k >= 0) placeAt(ri, k, surface);
  }
  function doneRow(b) {
    const tr = transNodes(b.w.translations, wordLangs());
    return h('div', { class: 'board-row done mini' },
      h('span', { class: 'board-built' }, '✓ ', b.w.word, say(b.w.word)),
      tr && h('span', { class: 'board-trans wtr' }, tr),
      h('span', { class: 'board-def mini muted small' }, b.w.meaning || ''));
  }
  // Distractor WORDS (not defs/translations) from elsewhere in the unit, for
  // the "remember this" recognise task below.
  // Blank the shown word out of a definition. Several definitions legitimately
  // contain their own headword, which hands the answer over. Callers apply this
  // to EVERY option, not just the right one.
  function maskWordIn(text, word) {
    if (!text || !word) return text;
    let out = String(text);
    for (const t of [String(word), ...String(word).split(/\s+/)]) {
      const stem = t.replace(/(ing|ed|es|s)$/i, '');
      if (stem.length < 4) continue;
      const esc = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = out.replace(new RegExp('\\b' + esc + '\\w*', 'gi'), '____');
    }
    return out;
  }
  // These took the first n words in the unit every time: same decoys, same
  // order, and no regard for how long the answer was. Now sampled, and picked
  // so the right answer does not stand out by length.
  function nearLength(pool, answer, n) {
    const target = String(answer).length;
    const shuffled = pool.slice();
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    return shuffled
      .map((x) => ({ x, d: Math.abs(String(x).length - target) }))
      .sort((a, b) => a.d - b.d)
      .slice(0, Math.max(n, n * 2))
      .sort(() => Math.random() - 0.5)
      .slice(0, n)
      .map((r) => r.x);
  }
  function otherWordsFor(word, n) {
    const pool = [...new Set(unit.words.filter((x) => x.word !== word.word).map((x) => x.word))];
    return nearLength(pool, word.word, n);
  }
  // Words with no morphemes to build ("remember this" cards) still get a real
  // task instead of arriving pre-ticked: pick the word that matches the hidden
  // meaning. A correct tap reveals it and marks it done; a wrong tap just
  // shakes — low-stakes, since the real test is the end-of-set meaning check.
  function revealRow(b) {
    // shuffle() is a function declaration further down this scope — hoisted,
    // so it's callable here. Options are cached on first render so ticking a
    // DIFFERENT row doesn't jumble this one's order underneath the student.
    const shown = b.opts || (b.opts = shuffle([b.w.word, ...otherWordsFor(b.w, 3)]));
    // The prompt is the meaning — English definition and/or the home-language
    // translation (many "remember this" words, e.g. Year 7 Particles, carry a
    // translation but no English definition, so the translation IS the prompt).
    const tr = transNodes(b.w.translations, wordLangs());
    return h('div', { class: `board-row board-row-reveal ${b.wrong ? 'wrong' : ''}` },
      h('div', { class: 'board-def' }, maskWordIn(b.w.meaning || '', b.w.word),
        tr && h('div', { class: 'board-trans wtr' }, tr),
        h('div', { class: 'muted small' }, 'Which word is this?')),
      h('div', { class: 'check-opts' }, ...shown.map((o) => h('button', {
        class: 'check-opt', type: 'button',
        onclick: () => {
          if (o === b.w.word) { b.done = true; store.addToCollection(unit.path, b.w.word); }
          else { b.wrong = true; setTimeout(() => { b.wrong = false; render_(); }, 500); }
          render_();
        },
      }, o))));
  }
  // The words this set is still asking the student to produce. Their own past
  // words may legitimately echo, but a word they are mid-way through building
  // must not appear in the margin spelling itself out.
  function unbuiltHere() {
    const s = new Set();
    for (const b of (st ? st.build : [])) if (!b.done) s.add(b.w.word.toLowerCase());
    return s;
  }
  function buildView() {
    const bank = bankMorphemes();
    const dispLang = unitDisplayLang(unit, getLang());
    // Lifting a part is already the gesture for "I am thinking about this
    // piece", so it doubles as the echo trigger — no extra tap to earn the
    // recall, and it costs nothing if the student ignores it.
    const heldPart = st.held ? bank.find((p) => p.surface === st.held) : null;
    // done words minimise + sink to the bottom
    const rows = st.build.map((b, i) => ({ b, i }))
      .sort((a, x) => (a.b.done === x.b.done) ? 0 : a.b.done ? 1 : -1);
    const remaining = st.build.filter((b) => !b.done).length;

    const bankEl = h('div', { class: 'board-bank' },
      h('div', { class: 'board-bank-label muted small' },
        st.held ? 'Now tap a box to drop it in ↓' : 'Tap a part (then tap a box), or drag it. Build any word, in any order.'),
      h('div', { class: 'board-bank-chips' }, ...bank.map((p) => {
        const native = pickExact(p.translations, dispLang);
        return h('button', {
          class: `mo-chip ${p.type || ''} board-chip ${st.held === p.surface ? 'held' : ''}`,
          type: 'button', draggable: 'true',
          onclick: () => { st.held = (st.held === p.surface) ? null : p.surface; render_(); },
          ondragstart: (e) => e.dataTransfer.setData('text/plain', p.surface),
        }, ...spellingChip(p), h('i', { class: 'mo-gloss' },
          p.meaning || '', native ? ` · ${native}` : ''));
      })));

    const list = h('div', { class: 'board-list' }, ...rows.map(({ b, i }) => {
      if (b.done) return doneRow(b);
      if (!b.buildable) return revealRow(b);
      const tr = transNodes(b.w.translations, wordLangs());
      return h('div', { class: `board-row ${b.wrong ? 'wrong' : ''} ${st.held ? 'targetable' : ''}`,
        ondragover: (e) => e.preventDefault(),
        ondrop: (e) => { e.preventDefault(); dropOnRow(i, e.dataTransfer.getData('text/plain')); } },
        // The meaning is the clue to build from, so blank the word out of it.
        h('div', { class: 'board-def' }, maskWordIn(b.w.meaning || '', b.w.word),
          tr && h('div', { class: 'board-trans wtr' }, tr)),
        h('div', { class: 'board-slots' }, ...b.slots.map((s, k) => {
          const p = b.w.parts[k];
          return h('button', {
            class: `board-slot ${s ? 'filled ' + (p.type || '') : ''} ${(!s && st.held) ? 'open' : ''}`, type: 'button',
            ondragover: (e) => e.preventDefault(),
            ondrop: (e) => { e.stopPropagation(); e.preventDefault(); placeAt(i, k, e.dataTransfer.getData('text/plain')); },
            onclick: (e) => { e.stopPropagation(); if (s) { b.slots[k] = null; render_(); } else if (st.held) { placeAt(i, k, st.held); } },
          }, s || '');
        })));
    }));

    return h('div', { class: 'stack learn' }, crumbBar(),
      head(h('button', { class: 'btn ghost small', onclick: () => {
        // bail back to study — reset the words not yet finished (peek costs you)
        phase = 'study'; render_();
      } }, '← Study')),
      h('div', { class: 'board-intro' },
        h('h2', {}, 'Build the words'),
        h('p', { class: 'muted small' }, 'Build any word, in any order — drag a part onto a box, or tap a part then tap a box. The words are hidden; build each from its meaning. Finished words drop to the bottom.')),
      bankEl,
      heldPart && echoRail(heldPart, unbuiltHere()),
      list,
      remaining === 0 && h('div', { class: 'row gap end' },
        h('button', { class: 'btn primary', onclick: () => { phase = 'check'; render_(); } },
          'Check meanings →')));
  }

  // ---- CHECK: choose how to prove you know each word's meaning ----
  function otherTranslations(word, lang, n) {
    const pool = [...new Set(unit.words.filter((x) => x.word !== word.word)
      .map((x) => pickTranslation(x.translations, lang)).filter(Boolean))];
    return nearLength(pool, pickTranslation(word.translations, lang) || '', n);
  }
  function otherDefs(word, n) {
    const pool = [...new Set(unit.words.filter((x) => x.word !== word.word && x.meaning)
      .map((x) => x.meaning))];
    return nearLength(pool, word.meaning || '', n);
  }
  // Was a rotate-by-length, which is not a shuffle: with the usual four options
  // it moved the answer to the LAST slot every single time, and students found
  // that before we did. Real Fisher-Yates now. Callers that re-render mid-card
  // memoise the result themselves so the options do not jump around.
  function shuffle(a) {
    const r = a.slice();
    for (let i = r.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [r[i], r[j]] = [r[j], r[i]];
    }
    return r;
  }
  function checkView() {
    const lang = getLang();
    if (!st.checkMode) {
      // Tap/type only make sense when this set actually has home-language
      // translations to tap or type; without them those modes would be
      // ungradeable (empty options), so offer only the English-definition
      // "match" mode. "match" always works — every word has a definition.
      const hasLangAnswers = sets[si].some((w) => pickTranslation(w.translations, lang));
      return h('div', { class: 'stack learn' }, crumbBar(), head(null),
        h('div', { class: 'board-intro' }, h('h2', {}, 'Check your meanings'),
          h('p', { class: 'muted small' }, 'Choose how you want to show you know what each word means.')),
        h('div', { class: 'mode-cards' },
          hasLangAnswers && modeCard('tap', '👆 Tap the meaning', 'Pick the right translation in your language.'),
          hasLangAnswers && modeCard('type', '⌨️ Type the meaning', 'Type the word in your language.'),
          modeCard('match', '🔗 Match the meaning', 'Pick the right English definition — no home language needed.')));
    }
    const rows = sets[si].map((w) => checkRow(w, lang));
    const allDone = sets[si].every((w) => st.check[w.word] && st.check[w.word].graded);
    return h('div', { class: 'stack learn' }, crumbBar(), head(
      h('button', { class: 'btn ghost small', onclick: () => { st.checkMode = null; render_(); } }, 'Change mode')),
      h('div', { class: 'board-intro' }, h('h2', {}, 'Check your meanings')),
      h('div', { class: 'check-list' }, ...rows),
      allDone && h('div', { class: 'row gap end' },
        si + 1 < sets.length
          ? h('button', { class: 'btn primary', onclick: () => { si++; phase = 'study'; render_(); } }, 'Next set →')
          : h('a', { class: 'btn primary', href: parentHref }, 'Finish unit ✓')));
  }
  function modeCard(mode, title, desc) {
    return h('button', { class: 'mode-card', type: 'button',
      onclick: () => { st.checkMode = mode; render_(); } },
      h('div', { class: 'mode-title' }, title), h('div', { class: 'muted small' }, desc));
  }
  function checkRow(w, lang) {
    const state = st.check[w.word] || (st.check[w.word] = { graded: false, ok: false });
    const answer = pickTranslation(w.translations, lang);
    const reveal = state.graded && h('div', { class: `check-reveal ${state.ok ? 'ok' : 'bad'}` },
      state.ok ? '✓ ' : '✗ ', h('strong', {}, w.word), ' — ', answer || w.meaning);
    if (state.graded) {
      return h('div', { class: 'check-row graded' },
        h('div', { class: 'board-built' }, w.word, say(w.word)), reveal);
    }
    let control;
    if (st.checkMode === 'type') {
      const inp = h('input', { class: 'gap-input check-input', placeholder: 'meaning in your language' });
      control = h('div', { class: 'row gap' }, inp,
        h('button', { class: 'btn small primary', onclick: () => {
          state.graded = true;
          state.ok = !!answer && normAnswer(inp.value) === normAnswer(answer);
          render_();
        } }, 'Check'));
    } else if (st.checkMode === 'tap') {
      const opts = state.optsT || (state.optsT =
        shuffle([answer, ...otherTranslations(w, lang, 3)].filter(Boolean)));
      control = h('div', { class: 'check-opts' }, ...opts.map((o) => h('button', {
        class: 'check-opt', type: 'button', onclick: () => { state.graded = true; state.ok = o === answer; render_(); },
      }, o)));
    } else { // match — pick the English definition
      const opts = state.optsD || (state.optsD =
        shuffle([w.meaning, ...otherDefs(w, 3)].filter(Boolean)));
      // The word is on screen beside these, and several definitions contain
      // their own headword. Mask it out of ALL of them — masking only the
      // correct one would replace one giveaway with a louder one.
      control = h('div', { class: 'check-opts' }, ...opts.map((o) => h('button', {
        class: 'check-opt', type: 'button', onclick: () => { state.graded = true; state.ok = o === w.meaning; render_(); },
      }, maskWordIn(o, w.word))));
    }
    return h('div', { class: 'check-row' },
      h('div', { class: 'board-built' }, w.word, say(w.word)), control);
  }

  function render_() {
    if (phase === 'study') return render(studyView());
    if (phase === 'build') return render(buildView());
    return render(checkView());
  }
  render_();
}

function renderLearn({ levelId, subjectId, unitId }) {
  const path = `${levelId}/${subjectId}/${unitId}`;
  const { level, subject, unit } = resolvePath(path);
  if (!unit) return renderHome();
  if (!unit.interactive) return renderBrowse({ levelId, subjectId, unitId });
  const parentHref = unitParentHref(level, subject, unit);
  let idx = 0;

  // A language picker right on the build page, so a student can fix their
  // language without going back home. Re-renders the current word in place
  // (keeps their position) rather than restarting the unit.
  function learnLangPicker() {
    const sel = h('select', { class: 'lang-select sm', 'aria-label': 'My language',
      onchange: (e) => {
        if (e.target.value === 'other') { promptOtherLanguage(sel, getLang()); return; }
        store.setPref('lang', e.target.value); show();
      } });
    for (const l of DATA.languages) {
      const opt = h('option', { value: l.code }, l.label);
      if (l.code === getLang()) opt.selected = true;
      sel.append(opt);
    }
    return sel;
  }

  function show() {
    const word = unit.words[idx];
    const total = unit.words.length;
    const lang = getLang();
    // A word only gets the morpheme-building task if it actually splits into 2+
    // morphemes. Single-morpheme words (e.g. "element", "speed") skip straight
    // to a "remember this word" card — no fake build task.
    const hasMorphology = (word.parts || []).length >= 2;
    render(h('div', { class: 'stack learn' },
      crumb(unitCrumbItems(level, subject, unit)),
      h('div', { class: 'learn-head' },
        h('div', {},
          h('span', { class: 'muted small' }, `Word ${idx + 1} of ${total}`),
          h('div', { class: 'progress thin' },
            h('div', { class: 'progress-fill', style: `width:${(idx / total) * 100}%` }))),
        h('div', { class: 'row gap' }, learnLangPicker(), rubyToggle(show),
          h('a', { class: 'btn ghost small', href: parentHref }, 'Exit'))),
      hasMorphology
        ? buildWordCard(subject, unit, word, lang, goNext)
        : learnWordCard(subject, unit, word, lang, goNext),
      wordProgressStrip(unit, idx)));
  }
  function goNext() {
    if (idx < unit.words.length - 1) { idx++; show(); }
    else renderUnitDone(level, subject, unit);
  }
  show();
}

// The morpheme table for a unit — every prefix/root/suffix used across the
// unit's words, grouped like the bank at the top of the teacher's book pages.
// This is the SOURCE students drag from: they have to find the right pieces
// among all of them, not pick from a pool that only holds the answer.
function unitMorphemeBank(unit) {
  const byType = { prefix: new Map(), root: new Map(), suffix: new Map() };
  for (const w of unit.words) {
    // Only words that actually break into 2+ morphemes contribute to the bank.
    // A single-morpheme word is the whole word itself (or, in bilingual lists,
    // its translation) — not a reusable piece to drag.
    if ((w.parts || []).length < 2) continue;
    for (const p of w.parts) {
      const m = byType[p.type];
      if (m && !m.has(p.surface.toLowerCase())) m.set(p.surface.toLowerCase(), p);
    }
  }
  const sortBySurface = (a, b) => a.surface.localeCompare(b.surface);
  return {
    prefix: [...byType.prefix.values()].sort(sortBySurface),
    root: [...byType.root.values()].sort(sortBySurface),
    suffix: [...byType.suffix.values()].sort(sortBySurface),
  };
}

// A word that doesn't break into morphemes: no build task — just learn and
// remember it. It's emphasised (a "remember this" card) and added straight to
// the collection so the spaced-repetition drill keeps it from being forgotten.
function learnWordCard(subject, unit, word, lang, onDone) {
  store.addToCollection(unit.path, word.word);
  const dispLang = unitDisplayLang(unit, lang);
  const wholeWord = pickExact(word.translations, lang) || pickExact(word.translations, dispLang);
  const related = relatedByRoot(subject, word);
  return h('div', { class: 'card learn-word-card' },
    h('div', { class: 'lw-badge' }, '★ Remember this word'),
    h('p', { class: 'build-hint' },
      'This word doesn’t split into parts — there’s nothing to build. Just learn what it means and keep it in your revision.'),
    h('div', { class: 'lw-word' }, h('strong', {}, word.word), say(word.word, 'en', 'lg')),
    wholeWord && h('p', { class: 'flash-translation' }, nat(wholeWord, lang), say(wholeWord, lang, 'sm')),
    h('div', { class: 'meaning-box' },
      h('p', { class: 'meaning' }, word.meaning || '(no dictionary definition yet — learn it from the translation)'),
      word.example && h('p', { class: 'example' }, '“' + word.example + '”')),
    related.length > 0 && h('div', { class: 'related' },
      h('p', { class: 'muted small' }, `Related words with the root “${word.root}”:`),
      h('div', { class: 'chips' }, ...related.map((r) => h('span', { class: 'chip ghost' }, r)))),
    h('div', { class: 'row gap end' },
      h('span', { class: 'saved-note' }, '✓ Added to My Words'),
      h('button', { class: 'btn primary', onclick: onDone }, 'Next word →')));
}

function buildWordCard(subject, unit, word, lang, onDone) {
  const correct = word.parts.map((p) => p.surface.toLowerCase());
  const slots = correct.map(() => null);
  const bank = unitMorphemeBank(unit);
  // One consistent language for every meaning on this card.
  const dispLang = unitDisplayLang(unit, lang);
  const card = h('div', { class: 'card build-card' });
  // morph: student's home-language meaning per morpheme surface; guess: their
  // predicted whole-word meaning. Both persist across back/forward.
  const stage = { name: 'build', guess: '' };
  let dragging = null; // morpheme surface currently being dragged (desktop)

  function draw() {
    card.innerHTML = '';
    if (stage.name === 'build') drawBuild();
    else if (stage.name === 'write') drawWrite();
    else drawReveal();
  }

  // ---- Step 1: build the word by dragging from the morpheme table ----------
  function drawBuild() {
    add(card,
      h('p', { class: 'kicker' }, 'Step 1 — Build the word from the morpheme table'),
      h('div', { class: 'build-target' },
        h('span', { class: 'muted small' }, 'Word to build:'), h('strong', {}, word.word), say(word.word)),
      h('p', { class: 'build-hint' }, 'Drag (or tap) the right morphemes from the table into the slots.'),
      dispLang !== lang && dispLang !== 'other' && h('p', { class: 'muted small lang-note' },
        `This list doesn’t have your language — showing meanings in ${langLabel(dispLang)}.`),
      slotRow(),
      h('div', { class: 'row gap' },
        h('button', { class: 'btn ghost small', onclick: () => { slots.fill(null); draw(); } }, 'Clear'),
        h('button', { class: 'btn ghost small', onclick: () => { correct.forEach((c, i) => (slots[i] = c)); draw(); } }, 'Show me'),
        h('button', { class: 'btn primary', onclick: checkBuild }, 'Check')),
      h('div', { class: 'feedback', id: 'fb' }),
      buildBankTable());
  }

  function slotRow() {
    const row = h('div', { class: 'slots' });
    word.parts.forEach((p, i) => {
      const slot = h('button', {
        class: `slot ${p.type} ${slots[i] ? 'filled' : 'empty'}`,
        onclick: () => { if (slots[i]) { slots[i] = null; draw(); } },
        ondragover: (e) => { e.preventDefault(); slot.classList.add('dragover'); },
        ondragleave: () => slot.classList.remove('dragover'),
        ondrop: (e) => { e.preventDefault(); if (dragging) { slots[i] = dragging; draw(); } },
      }, slots[i] || p.type);
      row.append(slot);
    });
    return row;
  }

  // tap-to-place: drop into the first empty slot of the morpheme's own type,
  // else the first empty slot — so tapping a suffix never lands in a prefix box.
  function placeByType(type, surface) {
    let i = word.parts.findIndex((p, idx) => p.type === type && slots[idx] === null);
    if (i < 0) i = slots.findIndex((s) => s === null);
    if (i >= 0) { slots[i] = surface; draw(); }
  }

  function bankChip(m) {
    const surface = m.surface.toLowerCase();
    return h('div', {
      class: `chip ${m.type} bank-chip`, draggable: 'true',
      ondragstart: () => { dragging = surface; },
      ondragend: () => { dragging = null; },
      onclick: () => placeByType(m.type, surface),
    }, m.surface);
  }

  // A morpheme is "still needed" if a word you haven't built yet uses it. Once
  // it's placed in a slot here, or every word that uses it is done, it fades —
  // less clutter, and the bank visibly shrinks toward the pieces still in play.
  function stillNeeded(surface) {
    const key = surface.toLowerCase();
    return unit.words.some((w) =>
      !store.getItem(store.wordKey(unit.path, w.word)) &&
      (w.parts || []).some((p) => p.surface.toLowerCase() === key));
  }
  function buildBankTable() {
    // Bilingual reference, like the morpheme table at the top of the book page:
    // each morpheme with its English meaning AND the home-language meaning, so an
    // EAL student can actually tell what they're dragging (not English-only).
    const colFor = (title, list, cls) => h('div', { class: 'mbank-col' },
      h('div', { class: `mbank-head ${cls}` }, title),
      h('div', { class: 'mbank-scroll' }, ...list.map((m) => {
        const native = pickExact(m.translations, dispLang);
        const dim = slots.includes(m.surface.toLowerCase()) || !stillNeeded(m.surface);
        return h('div', { class: `mbank-item ${dim ? 'dim' : ''}` },
          bankChip(m),
          h('span', { class: 'mbank-mean' },
            h('span', { class: 'mbank-en' }, m.meaning || ''),
            native && h('span', { class: 'mbank-native' }, nat(native, dispLang))));
      })));
    return h('div', { class: 'mbank' },
      colFor('Prefixes', bank.prefix, 'prefix'),
      colFor('Roots', bank.root, 'root'),
      colFor('Suffixes', bank.suffix, 'suffix'));
  }

  function checkBuild() {
    const fb = card.querySelector('#fb');
    if (slots.some((s) => s === null)) {
      fb.className = 'feedback warn'; fb.textContent = 'Drag a morpheme into every slot first.'; return;
    }
    if (slots.every((s, i) => s === correct[i])) {
      fb.className = 'feedback ok'; fb.textContent = `✓ Nice — that spells "${word.word}".`;
      setTimeout(() => { stage.name = 'write'; draw(); }, 500);
    } else {
      fb.className = 'feedback bad';
      fb.textContent = 'Not quite — check which morphemes make this word, and the order.';
    }
  }

  // ---- Step 2: read each morpheme's meaning, then predict the whole word -----
  // Each part's meaning is shown in English AND the student's language — an EAL
  // kid can't translate an English gloss they don't know yet, so we give it to
  // them. Their own task is the prediction of the whole word, in their language.
  function drawWrite() {
    const rows = word.parts.map((p) => {
      const native = pickExact(p.translations, dispLang);
      return h('div', { class: 'write-row reveal-row' },
        h('span', { class: `chip ${p.type}` }, p.surface),
        h('span', { class: 'write-en' }, p.meaning || '—'),
        native && h('span', { class: 'answer' }, nat(native, dispLang)));
    });
    const guess = h('textarea', { class: 'guess', rows: '2', lang: speech.bcp47(lang) || null,
      placeholder: `What do you think “${word.word}” means?` });
    guess.value = stage.guess || '';
    guess.oninput = (e) => { stage.guess = e.target.value; };
    add(card,
      h('p', { class: 'kicker' }, 'Step 2 — Predict the meaning'),
      h('div', { class: 'built-word' }, h('strong', {}, word.word), say(word.word)),
      h('p', { class: 'build-hint' },
        'Here is what each part means — in English and in your language. Put them together.'),
      h('div', { class: 'write-list' }, ...rows),
      h('p', { class: 'write-predict-label' },
        `Now put them together — what do you think “${word.word}” means? Write it in your own language.`),
      guess,
      h('div', { class: 'row gap' },
        h('button', { class: 'btn ghost small', onclick: () => { stage.name = 'build'; draw(); } }, '← Back'),
        h('button', { class: 'btn primary', onclick: () => { stage.name = 'reveal'; draw(); } }, 'Reveal meaning →')));
  }

  // ---- Step 3: reveal + self-check against the real answers -----------------
  function drawReveal() {
    store.addToCollection(unit.path, word.word, { lastTranslation: stage.guess || '' });
    const wholeWord = pickExact(word.translations, lang) || pickExact(word.translations, dispLang);
    const related = relatedByRoot(subject, word);
    const morphRows = word.parts.map((p) => {
      const answer = pickExact(p.translations, dispLang);
      return h('div', { class: 'write-row reveal-row' },
        h('span', { class: `chip ${p.type}` }, p.surface),
        h('span', { class: 'write-en' }, p.meaning || '—'),
        answer && h('span', { class: 'answer' }, nat(answer, dispLang)));
    });
    add(card,
      h('p', { class: 'kicker' }, 'Step 3 — The meaning'),
      h('div', { class: 'built-word' }, h('strong', {}, word.word), say(word.word)),
      h('div', { class: 'write-list' }, ...morphRows),
      wholeWord && h('p', { class: 'flash-translation' }, nat(wholeWord, lang), say(wholeWord, lang, 'sm')),
      h('div', { class: 'meaning-box' },
        h('p', { class: 'meaning' }, word.meaning || '(no dictionary definition yet — use your morphemes above)'),
        word.example && h('p', { class: 'example' }, '“' + word.example + '”')),
      stage.guess && h('div', { class: 'your-guess' },
        h('span', { class: 'muted small' }, 'You predicted: '), h('span', {}, stage.guess)),
      related.length > 0 && h('div', { class: 'related' },
        h('p', { class: 'muted small' }, `Related words with the root “${word.root}”:`),
        h('div', { class: 'chips' }, ...related.map((r) => h('span', { class: 'chip ghost' }, r)))),
      h('div', { class: 'row gap end' },
        h('span', { class: 'saved-note' }, '✓ Added to My Words'),
        h('button', { class: 'btn primary', onclick: onDone }, 'Next word →')));
  }

  draw();
  return card;
}

function relatedByRoot(subject, word) {
  if (!word.root) return [];
  const out = [];
  for (const u of subject.units) for (const w of u.words) {
    if (w.word !== word.word && w.root && w.root === word.root) out.push(w.word);
  }
  return [...new Set(out)].slice(0, 8);
}

function renderUnitDone(level, subject, unit) {
  focusGuard.release();
  render(h('div', { class: 'stack center-card' },
    h('div', { class: 'card done-card' },
      h('div', { class: 'big-emoji' }, '🎉'),
      h('h2', {}, 'Unit complete!'),
      h('p', { class: 'muted' }, `You built all ${unit.words.length} words in ${unit.name}. They are now in your revision drill.`),
      h('div', { class: 'row gap center' },
        h('a', { class: 'btn primary', href: '#/pick' }, 'Start revision drill'),
        h('a', { class: 'btn ghost', href: unitParentHref(level, subject, unit) }, 'Back to units')))));
}

// ---------------------------------------------------------------------------
// DRILL PICKER — choose subjects / units to drill together
// ---------------------------------------------------------------------------
// The Pick page is the ONLY way into a drill. It offers exactly the words the
// student has already built (their collection) — grouped by subject then topic
// — so you can only revise what you've actually met. A mastery-bin filter
// (learning / consolidating / mastered) narrows it further, e.g. "just drill
// the biology words I'm still consolidating".
function renderDrillPicker() {
  DRILL_SCOPE = null;                       // arriving here always resets scope
  const coll = store.getCollection();
  if (!coll.length) {
    return render(h('div', { class: 'stack center-card' },
      h('div', { class: 'card done-card' },
        h('div', { class: 'big-emoji' }, '📭'),
        h('h2', {}, 'No words to drill yet'),
        h('p', { class: 'muted' },
          "The drill practises words you've already built. Open a subject, build a few words, and they'll show up here to revise."),
        h('a', { class: 'btn primary', href: '#/' }, 'Find words to build'))));
  }

  const activeBins = new Set(store.BINS);   // learning / consolidating / mastered — all on
  const boxes = [];                         // {cb, items, countEl, row}
  const subjToggles = [];                   // {cb, unitCbs}
  const footer = h('div', { class: 'pick-footer' });
  const binMeta = {
    learning:      { label: 'Learning',      emoji: '🌱' },
    consolidating: { label: 'Consolidating', emoji: '🔁' },
    mastered:      { label: 'Mastered',      emoji: '⭐' },
  };
  const totalBin = { learning: 0, consolidating: 0, mastered: 0 };
  for (const it of coll) totalBin[store.binOf(it)]++;

  const eligible = (items) => items.filter((it) => activeBins.has(store.binOf(it)));

  function refresh() {
    let words = 0, topics = 0;
    for (const b of boxes) {
      const n = eligible(b.items).length;
      b.countEl.textContent = String(n);
      if (n === 0) { b.cb.checked = false; b.cb.disabled = true; b.row.classList.add('pick-empty'); }
      else { b.cb.disabled = false; b.row.classList.remove('pick-empty'); }
      if (b.cb.checked) { words += n; topics++; }
    }
    for (const s of subjToggles) {              // subject checkbox tri-state
      const live = s.unitCbs.filter((c) => !c.disabled);
      const on = live.filter((c) => c.checked);
      s.cb.disabled = live.length === 0;
      s.cb.checked = live.length > 0 && on.length === live.length;
      s.cb.indeterminate = on.length > 0 && on.length < live.length;
    }
    footer.innerHTML = '';
    add(footer,
      h('span', { class: 'pick-total' },
        topics ? `${topics} topic${topics === 1 ? '' : 's'} · ${words} word${words === 1 ? '' : 's'}`
               : 'Nothing selected yet'),
      h('div', { class: 'row gap' },
        h('button', { class: 'btn ghost', onclick: () => { boxes.forEach((b) => { b.cb.checked = false; }); refresh(); } }, 'Clear'),
        h('button', { class: 'btn primary', disabled: words === 0, onclick: start },
          `Drill ${words || ''} →`)));
  }

  function start() {
    const pairs = [];
    for (const b of boxes) {
      if (!b.cb.checked) continue;
      for (const it of eligible(b.items)) pairs.push([it.path, it.word]);
    }
    if (pairs.length) startScopedDrill(pairs);
  }

  // mastery-bin filter chips
  const chips = h('div', { class: 'bin-filter' });
  for (const bin of store.BINS) {
    const m = binMeta[bin];
    const chip = h('button', {
      class: `bin-chip active bin-${bin}`, type: 'button',
      onclick: () => {
        if (activeBins.has(bin)) activeBins.delete(bin); else activeBins.add(bin);
        chip.classList.toggle('active', activeBins.has(bin));
        refresh();
      },
    }, `${m.emoji} ${m.label} `, h('span', { class: 'bin-n' }, String(totalBin[bin])));
    chips.append(chip);
  }

  // group the collection: subject (level/subject) -> topic (full path) -> items
  const groups = new Map();
  for (const it of coll) {
    const { level, subject, unit } = resolvePath(it.path);
    const [lid, sid, uid] = (it.path || '').split('/');
    const subjKey = `${lid}/${sid}`;
    if (!groups.has(subjKey)) groups.set(subjKey, {
      levelName: level ? level.name : lid,
      subjectName: subject ? subject.name : sid,
      units: new Map(),
    });
    const g = groups.get(subjKey);
    if (!g.units.has(it.path)) g.units.set(it.path, { name: unit ? unit.name : (uid || it.path), items: [] });
    g.units.get(it.path).items.push(it);
  }

  const body = h('div', { class: 'pick-body' });
  for (const [, g] of groups) {
    const unitCbs = [];
    const rows = [];
    for (const [, u] of g.units) {
      const cb = h('input', { type: 'checkbox', class: 'pick-cb', onchange: refresh });
      const countEl = h('span', { class: 'muted small pick-count' }, String(u.items.length));
      const row = h('label', { class: 'pick-unit' },
        cb, h('span', { class: 'pick-unit-name' }, u.name), countEl);
      boxes.push({ cb, items: u.items, countEl, row });
      unitCbs.push(cb);
      rows.push(row);
    }
    const subjCb = h('input', { type: 'checkbox', class: 'pick-cb',
      onchange: (e) => { unitCbs.forEach((c) => { if (!c.disabled) c.checked = e.target.checked; }); refresh(); } });
    subjToggles.push({ cb: subjCb, unitCbs });
    add(body, h('details', { class: 'pick-subj', open: true },
      h('summary', {}, h('label', { class: 'pick-subj-head' },
        subjCb,
        h('span', { class: 'pick-subj-name' },
          h('strong', {}, g.subjectName), ' ',
          h('span', { class: 'muted small' }, g.levelName)),
        h('span', { class: 'muted small' }, `${g.units.size} topic${g.units.size === 1 ? '' : 's'}`))),
      h('div', { class: 'pick-units' }, ...rows)));
  }

  refresh();
  render(h('div', { class: 'stack' },
    crumb([['Home', '#/'], ['Drill', null]]),
    h('h1', {}, 'What do you want to drill?'),
    h('p', { class: 'muted' },
      "These are the words you've already built. Tick any subjects or topics, filter by how well you know them, then drill."),
    h('div', { class: 'row gap' },
      h('a', { class: 'btn ghost small', href: '#/drill?scope=all' }, 'Or drill everything I’ve built →')),
    drillModeSettings(),
    chips,
    body,
    footer));
}

// Which question TYPES show up during the drill, e.g. a student who isn't
// confident in their home language yet can turn off "home language → English"
// and keep everything else. All on by default; at least one always stays on.
function drillModeSettings() {
  const prefs = drillRungPrefs();
  const rows = [1, 2, 3, 4, 5].map((r) => {
    const cb = h('input', { type: 'checkbox', class: 'pick-cb' });
    cb.checked = !!prefs[r];
    cb.onchange = () => {
      const cur = setDrillRungPref(r, cb.checked);
      cb.checked = !!cur[r]; // reflect the "always leave one on" guard
    };
    return h('label', { class: 'pick-unit' }, cb, h('span', { class: 'pick-unit-name' }, RUNG_LABELS[r]));
  });
  return h('details', { class: 'pick-subj' },
    h('summary', {}, h('span', { class: 'pick-subj-head' },
      h('strong', {}, 'Drill settings'), ' ', h('span', { class: 'muted small' }, 'question types'))),
    h('div', { class: 'pick-units' }, ...rows));
}

// ---------------------------------------------------------------------------
// DRILL
// ---------------------------------------------------------------------------
function renderDrill() {
  // The drill always begins on the Pick page. Only an explicitly scoped entry
  // runs a session:
  //   scope=1   — a live custom set chosen on the Pick page (held in memory).
  //   scope=all — rebuild the scope from the WHOLE collection ("drill everything
  //               I've built"); reload-safe since it re-derives from storage.
  // Anything else — a plain #/drill, or a scope=1 whose in-memory set was lost
  // on reload — is not a real request, so bounce to the Pick page.
  const flag = (/[?&]scope=([a-z0-9]+)/i.exec(location.hash) || [])[1];
  if (flag === 'all') DRILL_SCOPE = new Set(store.getCollection().map((it) => it.key));
  else if (flag !== '1') DRILL_SCOPE = null;
  if (!DRILL_SCOPE || !DRILL_SCOPE.size) {
    DRILL_SCOPE = null;
    location.hash = '#/pick';
    return;
  }
  if (scopedDue().length === 0) {
    return render(h('div', { class: 'stack center-card' },
      h('div', { class: 'card done-card' },
        h('div', { class: 'big-emoji' }, '🎉'),
        h('h2', {}, 'This set is all done'),
        h('p', { class: 'muted' },
          'Every word you picked is already mastered. Pick another set to keep revising.'),
        h('div', { class: 'row gap center' },
          h('a', { class: 'btn primary', href: '#/pick' }, 'Pick words')))));
  }
  const startCount = scopedDue().length;
  let done = 0;
  // Words missed THIS session go into a relearn set. A wrong answer shows the
  // answer, then puts the card back in the live deck: the session will not end
  // while any relearn card is still unresolved (answered wrong and not yet
  // re-answered correctly). SOFT is the normal session length; past it we keep
  // serving ONLY unresolved relearn cards, up to a HARD safety ceiling.
  const relearn = new Set();
  const SOFT = startCount + 40, HARD = startCount + 80;

  function wordData(item) {
    const { unit } = resolvePath(item.path);
    const w = unit && unit.words.find((x) => x.word === item.word);
    return w || { word: item.word, meaning: '', example: '', parts: [], translations: {} };
  }
  function head(remaining) {
    return h('div', { class: 'learn-head' },
      h('div', {},
        h('span', { class: 'muted small' },
          `${remaining} in rotation`, DRILL_SCOPE ? ` · ${scopeLabel()}` : ''),
        h('div', { class: 'progress thin' },
          h('div', { class: 'progress-fill', style: `width:${Math.min(100, (done / startCount) * 100)}%` }))),
      h('a', { class: 'btn ghost small', href: '#/' }, 'Exit'));
  }

  // ---- honesty + rigour --------------------------------------------------
  // Every card makes the student PRODUCE or SELECT the answer, then grades that
  // real input — no "Show answer → I promise I knew it". The prompt is always
  // the MEANING (definition and/or home gloss), never the English word or its
  // morpheme chips, so the question can't answer itself.
  //
  // Cards climb a five-rung difficulty ladder:
  //   1  home gloss  → pick the English word   (easiest, L1 crutch)
  //   2  definition  → pick the English word   (no crutch)
  //   3  fix the word: one morpheme is wrong — tap the bad piece
  //   4  build the word from a distractored morpheme bank
  //   5  type the English word                 (hardest)
  // The rung is chosen PROBABILISTICALLY. A bell of weight sits over the ladder,
  // centred on the student's current level (Leitner box + streak); as they
  // improve, the centre slides toward the harder rungs — but every available
  // rung keeps a non-zero floor, so any rung is always possible. This
  // generalises the old two-way coin (floor/ceiling) to five outcomes.
  //
  // TWO overrides sit above the probabilistic pick:
  //   * FIRST GO — a word's very first attempt (never reviewed before) is always
  //     rung 4 (build from morphemes), never an easier rung. You cannot skip
  //     assembling a new word from its parts. (Only if it has 2+ morphemes.)
  //   * Every card is an active attempt before the answer is shown — there is no
  //     passive "did you know it?" self-report.
  const RUNG_DIFFICULTY = { 1: 1, 2: 2, 3: 3, 4: 4, 5: 5 };
  function pickRung(box, streak, avail) {
    const rungs = [1, 2, 3, 4, 5].filter((r) => avail[r]);
    if (rungs.length <= 1) return rungs[0] || 5;
    const target = Math.max(1, Math.min(5, 1 + (box - 1) + streak * 0.5));
    const sigma = 1.2, floor = 0.06;
    const weights = rungs.map((r) => floor + Math.exp(-((RUNG_DIFFICULTY[r] - target) ** 2) / (2 * sigma * sigma)));
    const sum = weights.reduce((a, b) => a + b, 0);
    let x = Math.random() * sum;
    for (let i = 0; i < rungs.length; i++) { x -= weights[i]; if (x <= 0) return rungs[i]; }
    return rungs[rungs.length - 1];
  }
  // Same-type morphemes NOT in this word — used to corrupt one piece (rung 3)
  // and to salt the build bank (rung 4).
  function sameTypeDistractors(unit, part, correctSurfaces) {
    const bank = unit ? unitMorphemeBank(unit) : { prefix: [], root: [], suffix: [] };
    const correct = new Set(correctSurfaces.map((s) => s.toLowerCase()));
    return (bank[part.type] || []).filter((m) => !correct.has(m.surface.toLowerCase()));
  }
  function shuffle(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }
  function normalize(s) {
    return (s || '').toLowerCase().trim().replace(/\s+/g, ' ').replace(/[.。]+$/, '');
  }

  // Pick n options whose length is close to the answer's. Students work out
  // "choose the longest" long before they work out the words, and a four-word
  // term sitting beside three single words gives itself away. Nearest-by-length
  // first, then a shuffle inside that window so the same decoys do not recur.
  function balancedPick(pool, answer, n) {
    const target = String(answer).length;
    const ranked = shuffle(pool)
      .map((x) => ({ x, d: Math.abs(String(x).length - target) }))
      .sort((a, b) => a.d - b.d);
    return shuffle(ranked.slice(0, Math.max(n, n * 2)).map((r) => r.x)).slice(0, n);
  }

  // Blank the target word out of a definition. Several definitions legitimately
  // contain their own headword — "A source made at the time by someone who was
  // there" for `primary source` — which hands the answer over.
  //
  // Whatever calls this must apply it to EVERY option on screen, not just the
  // right one: a lone ____ among untouched distractors is a bigger giveaway
  // than the word was.
  function maskWord(text, word) {
    if (!text || !word) return text;
    const tokens = [String(word), ...String(word).split(/\s+/)];
    let out = String(text);
    for (const t of tokens) {
      const stem = t.replace(/(ing|ed|es|s)$/i, '');
      if (stem.length < 4) continue;
      const esc = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = out.replace(new RegExp('\\b' + esc + '\\w*', 'gi'), '____');
    }
    return out;
  }
  // Wrong multiple-choice options: real sibling words, nearest first (same unit,
  // then same subject, then anywhere) so the decoys are same-field, not random.
  function distractorWords(item, w, n) {
    const { subject, unit } = resolvePath(item.path);
    const seen = new Set([w.word.toLowerCase()]);
    const tier = (words, out) => {
      for (const word of words) {
        const k = word.toLowerCase();
        if (!seen.has(k)) { seen.add(k); out.push(word); }
      }
    };
    const tU = [], tS = [], tA = [];
    if (unit) tier(unit.words.map((x) => x.word), tU);
    if (subject) for (const u of subject.units) tier(u.words.map((x) => x.word), tS);
    for (const lvl of DATA.levels) for (const s of lvl.subjects) for (const u of s.units) tier(u.words.map((x) => x.word), tA);
    // Nearest-field first, but chosen so the answer does not stand out by length.
    const pool = [...shuffle(tU), ...shuffle(tS), ...shuffle(tA)];
    return balancedPick(pool.slice(0, Math.max(n * 4, 12)), w.word, n);
  }
  // Extra morphemes to salt the build bank with, so the right pieces aren't the
  // only pieces on offer (that would hand over the answer).
  function distractorMorphemes(unit, correctSurfaces, n) {
    const bank = unit ? unitMorphemeBank(unit) : { prefix: [], root: [], suffix: [] };
    const all = [...bank.prefix, ...bank.root, ...bank.suffix];
    const correct = new Set(correctSurfaces.map((s) => s.toLowerCase()));
    return shuffle(all.filter((m) => !correct.has(m.surface.toLowerCase()))).slice(0, n);
  }

  function ctx(item) {
    const w = wordData(item);
    const collItem = store.getItem(item.key);
    const streak = collItem ? (collItem.streak || 0) : 0;
    const box = collItem ? (collItem.box || 1) : 1;
    const lang = getLang();
    const { unit: wUnit } = resolvePath(item.path);
    const dispLang = wUnit ? unitDisplayLang(wUnit, lang) : lang;
    const wholeWord = pickExact(w.translations, lang) || pickExact(w.translations, dispLang);
    return { w, streak, box, lang, wUnit, dispLang, wholeWord };
  }
  const streakFlame = (streak) => (streak >= 2 ? h('p', { class: 'flash-streak' }, `🔥 ${streak} in a row`) : null);
  // The question: the meaning only. Never the English word, never its morphemes.
  // mode 'home' shows only the home gloss (rung 1), 'def' only the definition
  // (rung 2), 'both' shows whatever exists (build/type).
  function meaningPrompt(c, mode = 'both') {
    // Only one definition is on screen here, so masking cannot itself be a tell.
    const showDef = mode !== 'home' && c.w.meaning && maskWord(c.w.meaning, c.w.word);
    const showHome = mode !== 'def' && c.wholeWord;
    return h('div', { class: 'mc-prompt' },
      showDef && h('p', { class: 'meaning big' }, showDef),
      showHome && h('p', { class: 'flash-translation' }, nat(c.wholeWord, c.lang), say(c.wholeWord, c.lang, 'sm')),
      !showDef && !showHome && h('p', { class: 'muted' }, 'Recall this word.'));
  }

  // The next card to serve, or null when the session should end. Normal run:
  // the most-due word. Past the SOFT cap we keep going ONLY to clear unresolved
  // relearn cards (words missed this session), so a wrong answer always comes
  // back before the session ends — up to the HARD safety ceiling.
  function nextItem() {
    const active = scopedDue();
    if (!active.length || done >= HARD) return null;
    if (done < SOFT) return active[0];
    return active.find((it) => relearn.has(it.key)) || null;
  }

  function show() {
    const item = nextItem();
    if (!item) return finish();
    const c = ctx(item);
    const parts = c.w.parts || [];
    const correctSurfaces = parts.map((p) => p.surface.toLowerCase());
    const canBuild = parts.length >= 2;
    const canCorrupt = canBuild && parts.some((p) => sameTypeDistractors(c.wUnit, p, correctSurfaces).length > 0);
    const stored = store.getItem(item.key);
    const firstGo = !stored || (stored.reps || 0) === 0;
    // FIRST GO: a brand-new word must be built from its morphemes — no skipping
    // to an easier rung. (Falls through if the word doesn't decompose.)
    if (firstGo && canBuild) return produceBuild(item, c);
    const hasPrompt = !!(c.w.meaning || c.wholeWord);
    // Nothing to prompt with (no definition, no translation): still make them
    // produce — build if we can, otherwise type. Never a passive self-report.
    if (!hasPrompt) return canBuild ? produceBuild(item, c) : produceType(item, c);
    // Which rungs this word can support (see the ladder above), narrowed by
    // the student's own rung preferences (Pick page — off by default is
    // "everything on").
    const rungPrefs = drillRungPrefs();
    const avail = {
      1: !!c.wholeWord && rungPrefs[1],      // home gloss → pick EN
      2: !!c.w.meaning && rungPrefs[2],      // definition → pick EN
      3: canCorrupt && rungPrefs[3],         // fix the wrong morpheme
      4: canBuild && rungPrefs[4],           // build from morphemes
      5: rungPrefs[5],                       // type the word
    };
    // Every rung this word could otherwise support got filtered out by
    // preference (e.g. only rung 1 was available and the student turned it
    // off) — fall back to typing rather than showing a blank card.
    if (![1, 2, 3, 4, 5].some((r) => avail[r])) avail[5] = true;
    switch (pickRung(c.box, c.streak, avail)) {
      case 1: return recognise(item, c, 'home');
      case 2: return recognise(item, c, 'def');
      case 3: return fixMorpheme(item, c);
      case 4: return produceBuild(item, c);
      default: return produceType(item, c);
    }
  }

  // ---- rungs 1 & 2 — recognise: meaning → pick the English word ----------
  function recognise(item, c, mode) {
    const options = shuffle([c.w.word, ...distractorWords(item, c.w, 3)]);
    let committed = false;
    const grid = h('div', { class: 'mc-grid' });
    options.forEach((optWord) => {
      const btn = h('button', { class: 'btn mc-option', type: 'button', onclick: () => {
        if (committed) return;
        committed = true;
        const ok = optWord === c.w.word;
        btn.classList.add(ok ? 'good' : 'bad');
        if (!ok) [...grid.children].forEach((el) => { if (el.textContent === c.w.word) el.classList.add('good'); });
        setTimeout(() => grade(item, c, ok), 600);
      } }, optWord);
      grid.append(btn);
    });
    render(h('div', { class: 'stack drill' }, head(scopedDue().length),
      h('div', { class: 'card flash' },
        h('div', { class: 'flash-face' },
          streakFlame(c.streak),
          h('p', { class: 'kicker' }, 'Which word means this?'),
          meaningPrompt(c, mode),
          grid))));
  }

  // ---- rung 3 — fix the word: one morpheme is wrong, tap the bad piece ----
  function fixMorpheme(item, c) {
    const parts = c.w.parts;
    const correctSurfaces = parts.map((p) => p.surface.toLowerCase());
    // Corrupt one position that has a same-type replacement available.
    const spoilable = parts
      .map((p, i) => ({ i, pool: sameTypeDistractors(c.wUnit, p, correctSurfaces) }))
      .filter((x) => x.pool.length > 0);
    const pick = spoilable[Math.floor(Math.random() * spoilable.length)];
    const wrongIdx = pick.i;
    const wrongPiece = shuffle(pick.pool)[0];
    // The displayed (broken) sequence: the real pieces, with one swapped out.
    const seq = parts.map((p, i) => (i === wrongIdx ? { surface: wrongPiece.surface, type: wrongPiece.type } : p));
    let committed = false;
    const row = h('div', { class: 'chips center fix-row' });
    seq.forEach((p, i) => {
      const chip = h('button', { class: `chip ${p.type} fix-chip`, type: 'button', onclick: () => {
        if (committed) return;
        committed = true;
        const ok = i === wrongIdx;
        chip.classList.add(ok ? 'good' : 'bad');
        if (!ok) [...row.children][wrongIdx].classList.add('good');
        setTimeout(() => grade(item, c, ok), 650);
      } }, p.surface);
      row.append(chip);
    });
    render(h('div', { class: 'stack drill' }, head(scopedDue().length),
      h('div', { class: 'card flash' },
        h('div', { class: 'flash-face' },
          streakFlame(c.streak),
          h('p', { class: 'kicker' }, 'One piece is wrong for this meaning — tap it'),
          meaningPrompt(c),
          row))));
  }

  // ---- produce (build): meaning → assemble the word from morphemes --------
  function produceBuild(item, c) {
    const correct = c.w.parts.map((p) => p.surface.toLowerCase());
    const slots = correct.map(() => null);
    const bankItems = shuffle([...c.w.parts, ...distractorMorphemes(c.wUnit, correct, 4)]);
    let dragging = null;
    let committed = false;
    const card = h('div', { class: 'card flash' });

    function place(type, surface) {
      let i = c.w.parts.findIndex((p, idx) => p.type === type && slots[idx] === null);
      if (i < 0) i = slots.findIndex((s) => s === null);
      if (i >= 0) { slots[i] = surface; draw(); }
    }
    function slotRow() {
      const row = h('div', { class: 'slots' });
      c.w.parts.forEach((p, i) => {
        const slot = h('button', {
          class: `slot ${p.type} ${slots[i] ? 'filled' : 'empty'}`, type: 'button',
          onclick: () => { if (!committed && slots[i]) { slots[i] = null; draw(); } },
          ondragover: (e) => { e.preventDefault(); slot.classList.add('dragover'); },
          ondragleave: () => slot.classList.remove('dragover'),
          ondrop: (e) => { e.preventDefault(); if (!committed && dragging) { slots[i] = dragging; draw(); } },
        }, slots[i] || p.type);
        row.append(slot);
      });
      return row;
    }
    function bankRow() {
      const row = h('div', { class: 'chips center drill-bank' });
      bankItems.forEach((m) => {
        const surface = m.surface.toLowerCase();
        const dim = slots.includes(surface);
        row.append(h('div', {
          class: `chip ${m.type} bank-chip ${dim ? 'dim' : ''}`, draggable: 'true',
          ondragstart: () => { dragging = surface; },
          ondragend: () => { dragging = null; },
          onclick: () => { if (!committed) place(m.type, surface); },
        }, m.surface));
      });
      return row;
    }
    function draw() {
      card.innerHTML = '';
      const face = h('div', { class: 'flash-face' });
      add(face,
        streakFlame(c.streak),
        h('p', { class: 'kicker' }, 'Build the word that means this'),
        meaningPrompt(c),
        slotRow(),
        h('div', { class: 'row gap center' },
          h('button', { class: 'btn ghost small', type: 'button', onclick: () => { if (!committed) { slots.fill(null); draw(); } } }, 'Clear'),
          h('button', { class: 'btn primary', type: 'button', onclick: check }, 'Check')),
        h('div', { class: 'feedback', id: 'dfb' }),
        bankRow());
      card.append(face);
    }
    function check() {
      if (committed) return;
      const fb = card.querySelector('#dfb');
      if (slots.some((s) => s === null)) { fb.className = 'feedback warn'; fb.textContent = 'Put a morpheme in every slot first.'; return; }
      committed = true;
      grade(item, c, slots.every((s, i) => s === correct[i]));
    }
    render(h('div', { class: 'stack drill' }, head(scopedDue().length), card));
    draw();
  }

  // ---- produce (type): meaning → type the English word -------------------
  function produceType(item, c) {
    let committed = false;
    const input = h('input', {
      class: 'guess-input', type: 'text', autocomplete: 'off', autocapitalize: 'off',
      autocorrect: 'off', spellcheck: 'false', placeholder: 'Type the English word…',
    });
    function submit() {
      if (committed || !input.value.trim()) return;
      committed = true;
      grade(item, c, normalize(input.value) === normalize(c.w.word), input.value);
    }
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
    render(h('div', { class: 'stack drill' }, head(scopedDue().length),
      h('div', { class: 'card flash' },
        h('div', { class: 'flash-face' },
          streakFlame(c.streak),
          h('p', { class: 'kicker' }, 'Type the word that means this'),
          meaningPrompt(c),
          input,
          h('button', { class: 'btn primary', type: 'button', onclick: submit }, 'Check')))));
    input.focus();
  }

  // ---- grade the real attempt, then reveal the full word to learn from ----
  function grade(item, c, ok, typed) {
    store.reviewItem(item.key, ok);
    // Missed words re-enter the live deck for this session; getting one right
    // (this time or a later re-test) clears it.
    if (ok) relearn.delete(item.key); else relearn.add(item.key);
    done++;
    reveal(item, c, ok, typed);
  }
  function reveal(item, c, ok, typed) {
    const remaining = scopedDue().length;
    const more = nextItem() != null;
    const stored = store.getItem(item.key);
    const streak = stored ? (stored.streak || 0) : 0;
    const suggestMaster = stored && !stored.mastered && streak >= store.MASTERY_STREAK;
    const morphRows = (c.w.parts || []).map((p) => {
      const native = pickExact(p.translations, c.dispLang);
      return h('div', { class: 'write-row reveal-row' },
        h('span', { class: `chip ${p.type}` }, p.surface),
        h('span', { class: 'write-en' }, p.meaning || '—'),
        native && h('span', { class: 'answer' }, nat(native, c.dispLang)));
    });
    render(h('div', { class: 'stack drill' }, head(remaining),
      h('div', { class: `card flash reveal ${ok ? 'ok' : 'no'}` },
        h('div', { class: 'flash-face' },
          h('p', { class: `kicker ${ok ? 'good-text' : 'bad-text'}` }, ok ? '✓ Correct' : '✗ Not quite'),
          h('div', { class: 'flash-word' }, c.w.word, say(c.w.word, 'en', 'lg')),
          c.wholeWord && h('p', { class: 'flash-translation' }, nat(c.wholeWord, c.lang), say(c.wholeWord, c.lang, 'sm')),
          morphRows.length ? h('div', { class: 'write-list' }, ...morphRows) : null,
          c.w.meaning && h('p', { class: 'meaning' }, c.w.meaning),
          c.w.example && h('p', { class: 'example' }, '“' + c.w.example + '”'),
          (typed && !ok) ? h('p', { class: 'muted small' }, 'You wrote: ' + typed) : null,
          h('div', { class: 'row gap center' },
            h('button', { class: 'btn primary', type: 'button', onclick: show }, more ? 'Next →' : 'Finish'),
            suggestMaster && h('button', {
              class: 'btn ghost small master-suggest', type: 'button',
              onclick: () => { store.moveToBin(item.key, 'mastered'); show(); },
            }, `⭐ ${streak}× in a row — mark mastered`))))));
    speech.speak(c.w.word, 'en');
  }
  function finish() {
    const s = store.stats();
    render(h('div', { class: 'stack center-card' },
      h('div', { class: 'card done-card' },
        h('div', { class: 'big-emoji' }, '✅'),
        h('h2', {}, 'Drill finished'),
        h('p', { class: 'muted' }, `${s.mastered} mastered · ${s.learning} still in rotation`),
        h('div', { class: 'row gap center' },
          scopedDue().length > 0 && h('button', { class: 'btn primary', onclick: () => { done = 0; show(); } }, 'Go again'),
          h('a', { class: 'btn ghost', href: '#/pick' }, 'Pick more'),
          h('a', { class: 'btn ghost', href: '#/words' }, 'My words')))));
  }
  show();
}

// ---------------------------------------------------------------------------
// MY WORDS + LOG
// ---------------------------------------------------------------------------
function labelForPath(path) {
  const { level, subject, unit } = resolvePath(path);
  if (!unit) return path;
  return `${level.name} · ${subject.name} · ${unit.name}`;
}
function labelForSubject(subjPath) {
  const [lid, sid] = (subjPath || '').split('/');
  const level = levelById(lid);
  const subject = subjectById(level, sid);
  return subject ? `${level.name} · ${subject.name}` : subjPath;
}

// ---------------------------------------------------------------------------
// PROGRESS — streak, milestones, per-subject mastery
// ---------------------------------------------------------------------------
const MILESTONES = [
  { n: 1, icon: '🌱', label: 'First word', metric: 'total' },
  { n: 10, icon: '📗', label: '10 mastered', metric: 'mastered' },
  { n: 25, icon: '📘', label: '25 mastered', metric: 'mastered' },
  { n: 50, icon: '🏅', label: '50 mastered', metric: 'mastered' },
  { n: 100, icon: '🏆', label: '100 mastered', metric: 'mastered' },
  { n: 200, icon: '👑', label: '200 mastered', metric: 'mastered' },
];
const plural = (n, unit) => `${n} ${unit}${n === 1 ? '' : 's'}`;
function renderProgress() {
  const s = store.stats();
  const st = store.streak();
  const subjects = store.masteryBySubject();
  const dueCount = store.dueForReview().length;
  render(h('div', { class: 'stack' },
    crumb([['Home', '#/'], ['My progress', null]]),
    h('h1', {}, 'My progress'),
    // Streak hero
    h('div', { class: 'card streak-card' },
      h('div', { class: 'streak-flame' }, st.current > 0 ? '🔥' : '💤'),
      h('div', { class: 'streak-body' },
        h('div', { class: 'streak-num' }, `${st.current}`,
          h('span', { class: 'streak-unit' }, st.current === 1 ? ' day streak' : ' day streak')),
        h('p', { class: 'muted small' }, st.current === 0
          ? 'Do one word today to start a streak.'
          : st.today ? 'You showed up today — nice.' : 'Come back today to keep it going!'),
        st.best > 0 && h('p', { class: 'muted small' }, `Best streak: ${plural(st.best, 'day')}`))),
    // Headline stats
    h('div', { class: 'statbar' },
      stat('Words started', s.total), stat('Mastered', s.mastered),
      stat('In rotation', s.learning), stat('Reviews', s.reviews),
      dueCount > 0 && h('a', { class: 'btn primary', href: '#/pick' }, 'Revise now')),
    // Milestones
    h('h2', { class: 'section-title' }, 'Milestones'),
    h('div', { class: 'badges' }, ...MILESTONES.map((m) => {
      const have = s[m.metric] || 0;
      const earned = have >= m.n;
      return h('div', { class: `badge-tile ${earned ? 'earned' : 'locked'}`,
        title: earned ? `Earned — ${m.label}` : `${m.n - have} more to go` },
        h('div', { class: 'badge-icon' }, earned ? m.icon : '🔒'),
        h('div', { class: 'badge-label' }, m.label));
    })),
    // Per-subject mastery
    h('h2', { class: 'section-title' }, 'By subject'),
    subjects.length === 0
      ? h('p', { class: 'muted' }, 'No words yet — build some from a unit and they’ll show up here.')
      : h('div', { class: 'subj-progress' }, ...subjects.map((b) => {
          const pct = b.total ? Math.round((b.mastered / b.total) * 100) : 0;
          return h('div', { class: 'subj-row' },
            h('div', { class: 'subj-line' },
              h('span', {}, labelForSubject(b.subject)),
              h('span', { class: 'muted small' }, `${b.mastered}/${b.total} mastered`)),
            h('div', { class: 'progress' }, h('div', { class: 'progress-fill', style: `width:${pct}%` })));
        })),
    // The ELC hub keeps one dated record across every app — phonics, grammar,
    // STEM and this one. They are all GitHub Pages sites on a single origin,
    // so it reads the same browser storage this page does. A link, not a sync:
    // nothing leaves the device.
    h('p', { class: 'muted small' },
      h('a', { href: 'https://liaminhawai-cmd.github.io/ELC-Pages/report.html' },
        'See my progress across all ELC apps →'))));
}
const BIN_META = {
  learning: { icon: '🌱', name: 'Learning', note: 'new or tricky — keep practising' },
  consolidating: { icon: '🔁', name: 'Consolidating', note: 'sticking now — a few more in a row and it’s mastered' },
  mastered: { icon: '⭐', name: 'Mastered', note: 'out of the revision pile' },
};

// A collection item stores only path + word; the full record (parts, meaning,
// translations) lives in the unit it came from.
function collectionWord(it) {
  const { unit } = resolvePath(it.path);
  return (unit && unit.words.find((x) => x.word === it.word)) || null;
}
// A morpheme chip for the word list: tappable into the family panel like the
// browse view, but carrying its gloss and L1 translation like the study view.
// This list is what a student revises from, so the meaning belongs ON the chip
// rather than one tap away.
// `compact` trims the chip for the tiled My-words cards: the word's own L1
// translation already sits at the top of the card, and the homograph note is a
// study-view nicety — on a 290px tile both wrap the chip onto a third line and
// cost more room than the meaning underneath.
function myWordMorphChip(part, word, lang, compact) {
  const native = compact ? null : pickExact(part.translations, lang);
  const fam = FAMILY_TYPES.has(part.type) ? morphemeFamily(part) : null;
  const inner = [
    ...spellingChip(part),
    h('i', { class: 'mo-gloss' }, part.meaning || '', native ? ' \u00b7 ' : '', native ? nat(native, lang) : ''),
    ...(compact ? [] : glossAlts(part, word)),
  ];
  if (!fam) return h('span', { class: ('mo-chip ' + (part.type || '')).trim() }, ...inner);
  return h('button', {
    type: 'button',
    class: ('mo-chip ' + (part.type || '') + ' has-fam').trim(),
    title: 'See ' + fam.words.length + ' words with \u201c' + part.surface + '\u201d',
    onclick: (e) => { e.preventDefault(); e.stopPropagation(); openMorphemePanel(part); },
  }, ...inner);
}

function renderWords() {
  const s = store.stats();
  const by = store.bins();
  const lang = getLang();

  // One collected word as a compact card. Everything a student revises from
  // is here — translation, morphemes with their glosses, meaning — but the
  // bookkeeping shrinks to icons so the cards tile instead of stacking. The
  // old full-width rows fitted about four words on a screen; these fit ~15.
  function card(it) {
    const streak = it.streak || 0;
    const w = collectionWord(it);
    const tr = w && transNodes(w.translations, wordLangs());
    const bin = store.binOf(it);
    return h('div', { class: 'word-card' },
      h('div', { class: 'wc-head' },
        h('span', { class: 'wr-word' }, it.word, say(it.word)),
        tr && h('span', { class: 'wc-trans' }, tr)),
      w && (w.parts || []).length >= 2 && h('div', { class: 'wc-morphs' },
        ...w.parts.map((pt) => myWordMorphChip(pt, w.word, lang, true))),
      w && w.meaning && h('p', { class: 'wc-def' }, w.meaning),
      h('div', { class: 'wc-foot' },
        h('span', { class: 'wc-unit', title: labelForPath(it.path) },
          (resolvePath(it.path).subject || {}).name || labelForPath(it.path)),
        streak >= 2 && h('span', { class: 'pill streak wc-pill' }, String(streak) + '\u{1f525}'),
        it.mastered
          ? h('span', { class: 'pill good wc-pill' }, 'Mastered')
          : h('span', { class: 'pill wc-pill' }, it.box + '/5'),
        // Icon-only: the label is in the tooltip, because on a tiled card the
        // words "Move to: Consolidating" cost more room than the whole meaning.
        ...store.BINS.filter((b) => b !== bin).map((b) =>
          h('button', {
            class: 'wc-move', type: 'button',
            title: 'Move \u201c' + it.word + '\u201d to ' + BIN_META[b].name,
            'aria-label': 'Move ' + it.word + ' to ' + BIN_META[b].name,
            onclick: () => { store.moveToBin(it.key, b); renderWords(); },
          }, BIN_META[b].icon))));
  }

  function binSection(binId) {
    const list = by[binId].sort((a, b) => (b.streak || 0) - (a.streak || 0)
      || a.path.localeCompare(b.path) || a.word.localeCompare(b.word));
    const m = BIN_META[binId];
    return h('div', { class: `bin bin-${binId}` },
      h('div', { class: 'bin-head' },
        h('h2', {}, `${m.icon} ${m.name}`),
        h('span', { class: 'pill' }, String(list.length)),
        h('span', { class: 'muted small' }, m.note)),
      list.length
        ? h('div', { class: 'word-grid' }, ...list.map(card))
        : h('p', { class: 'muted small' }, 'Nothing here yet.'));
  }
  render(h('div', { class: 'stack' },
    crumb([['Home', '#/'], ['My words', null]]),
    h('h1', {}, 'My words'),
    h('div', { class: 'statbar' },
      stat('Total', s.total), stat('Mastered', s.mastered), stat('Learning', s.learning),
      store.dueForReview().length > 0 && h('a', { class: 'btn primary', href: '#/pick' }, 'Revise now')),
    s.total > 0 && h('div', { class: 'row gap wr-langbar' },
      h('span', { class: 'muted small' }, 'Translations in:'), langPicker(true), rubyToggle(),
      h('span', { class: 'muted small' }, '\u00b7 tap a word-part to see every word that shares it')),
    s.total === 0
      ? h('p', { class: 'muted' }, 'No words yet — build some from a unit to start your collection.')
      : h('div', { class: 'bins' }, ...store.BINS.map(binSection)),
    logSection()));
}
function logSection() {
  const log = store.getLog().slice(0, 40);
  if (!log.length) return h('div');
  const labelFor = { learned: 'built', review_correct: 'got it', review_wrong: 'missed',
    mastered: 'mastered ⭐', requested: 'requested ✉️' };
  return h('details', { class: 'ref' },
    h('summary', {}, `Progress log (${store.getLog().length} events)`),
    h('div', { class: 'log' }, ...log.map((e) => h('div', { class: 'log-row' },
      h('span', { class: 'muted small' }, new Date(e.at).toLocaleString()),
      h('span', {}, labelFor[e.action] || e.action),
      h('span', { class: 'wr-word sm' }, e.word || '')))));
}

// ---------------------------------------------------------------------------
// BROWSE + MORPHEME BANK
// ---------------------------------------------------------------------------
function renderBrowse({ levelId, subjectId, unitId }) {
  const path = `${levelId}/${subjectId}/${unitId}`;
  const { level, subject, unit } = resolvePath(path);
  if (!unit) return renderHome();
  const lang = getLang();
  const dispLang = unitDisplayLang(unit, lang);
  const anyTrans = unit.words.some((w) => w.translations && Object.keys(w.translations).length);
  render(h('div', { class: 'stack' },
    crumb(unitCrumbItems(level, subject, unit)),
    h('h1', {}, unit.name),
    h('p', { class: 'muted' }, `${unit.words.length} words`),
    anyTrans && h('div', { class: 'row gap' },
      h('span', { class: 'muted small' }, 'Showing translations in:'), langPicker(true), rubyToggle(),
      langExtraPicker()),
    h('p', { class: 'muted small' },
      'Tap any coloured word-part to see every other word that shares it.'),
    unit.words.some((w) => w.parts && w.parts.length >= 2) && h('div', { class: 'bank-legend ink' },
      h('span', { class: 'prefix' }, h('i', { class: 'prefix' }), 'Prefix'),
      h('span', { class: 'root' }, h('i', { class: 'root' }), 'Root'),
      h('span', { class: 'suffix' }, h('i', { class: 'suffix' }), 'Suffix'),
      h('span', { class: 'muted' }, '— the same colours mark each word’s parts below')),
    anyTrans
      ? h('div', { class: 'word-list' }, ...unit.words.map((w) => {
          const inlineNote = w.origin && w.origin.length <= NOTE_INLINE_MAX ? w.origin : '';
          return h('div', { class: 'word-row' },
            h('div', { class: 'wr-main' },
              h('span', { class: 'wr-word' }, ...colourWordNodes(w), say(w.word)),
              h('span', { class: 'wr-trans' },
                transNodes(w.translations, wordLangs()) || h('span', { class: 'muted small' }, '—'))),
            w.meaning && h('p', { class: 'wr-def' }, w.meaning),
            morphLine(w, {
              dispLang,
              note: inlineNote,
              tap: (p) => {
                const fam = FAMILY_TYPES.has(p.type) ? morphemeFamily(p) : null;
                if (!fam) return null;
                return { title: `See ${fam.words.length} words with “${p.surface}”`, fam: true,
                  run: () => openMorphemePanel(p) };
              },
            }),
            w.example && h('p', { class: 'wr-example' }, '“' + w.example + '”'),
            w.context && h('p', { class: 'wr-context' }, h('b', {}, 'In the text: '), w.context),
            w.origin && !inlineNote && h('details', { class: 'word-story compact' },
              h('summary', {}, 'Word story'), h('p', {}, w.origin)));
        }))
      : h('div', { class: 'chips' }, ...unit.words.map((w) => h('span', { class: 'chip ghost lg' }, w.word, say(w.word))))));
}

function renderMorphemes({ levelId, subjectId }) {
  const level = levelById(levelId);
  const subject = subjectById(level, subjectId);
  if (!subject) return renderHome();
  const lang = getLang();
  const bank = subject.morphemes;
  // Each bank came from a spreadsheet with only one or two languages in it,
  // while the same pieces inside the unit words carry all 18. Fill a bank
  // entry's gaps from a word part with the same spelling AND the same meaning
  // (spelling alone is not enough: "not" = negation vs "not" = mark/note).
  // The bank's own translation wins where it has one.
  const sameMeaning = (a, b) => {
    const toks = (s) => (s || '').toLowerCase().split(/[\/,;]/).map((t) => t.trim()).filter(Boolean).sort().join('|');
    return toks(a) !== '' && toks(a) === toks(b);
  };
  const partsBySurface = {};
  for (const u of (subject.units || [])) for (const w of (u.words || [])) for (const p of (w.parts || [])) {
    if (p.surface && p.translations) (partsBySurface[p.surface.toLowerCase()] ||= []).push(p);
  }
  const fill = (m) => {
    const borrowed = {};
    for (const p of (partsBySurface[(m.morpheme || '').toLowerCase()] || [])) {
      if (!sameMeaning(p.meaning, m.meaning)) continue;
      for (const [code, t] of Object.entries(p.translations)) if (!(code in borrowed)) borrowed[code] = t;
    }
    return Object.assign({}, m, { translations: Object.assign(borrowed, m.translations || {}) });
  };
  const prefixes = bank.prefixes.map(fill);
  const roots = bank.roots.map(fill);
  const suffixes = bank.suffixes.map(fill);
  const rows = Math.max(prefixes.length, roots.length, suffixes.length);
  // Show the student's own language, never a different one in its place: a
  // Chinese reader shown Farsi under a "Chinese" label is worse than a gap.
  const dispLang = lang;
  const allParts = [...prefixes, ...roots, ...suffixes];
  const missing = lang === EN_ONLY ? 0
    : allParts.filter((m) => !m.translations[lang]).length;

  // Recreates the teacher's own "student view" spreadsheet layout exactly:
  // Prefixes|meaning|translated | Roots|meaning|translated | Suffixes|meaning|translated
  const cell = (list, i, cls, field) => {
    const m = list[i];
    if (!m) return h('td', { class: cls });
    if (field === 'morph') return h('td', { class: `${cls} morph-cell` }, m.morpheme);
    if (field === 'meaning') return h('td', { class: cls }, m.meaning || '');
    return h('td', { class: `${cls} native-cell` },
      transNodes(m.translations, bankLangs(dispLang), true) || '');
  };
  const bodyRows = [];
  for (let i = 0; i < rows; i++) {
    bodyRows.push(h('tr', {},
      cell(prefixes, i, 'prefix', 'morph'), cell(prefixes, i, 'prefix', 'meaning'), cell(prefixes, i, 'prefix', 'native'),
      cell(roots, i, 'root', 'morph'), cell(roots, i, 'root', 'meaning'), cell(roots, i, 'root', 'native'),
      cell(suffixes, i, 'suffix', 'morph'), cell(suffixes, i, 'suffix', 'meaning'), cell(suffixes, i, 'suffix', 'native')));
  }

  render(h('div', { class: 'stack' },
    crumb([['Home', '#/'], [level.name, `#/l/${level.id}`],
      [subject.name, `#/l/${level.id}/${subject.id}`], ['Morphemes', null]]),
    h('h1', {}, 'Morpheme bank'),
    h('p', { class: 'muted' }, `${subject.name} — prefixes, roots and suffixes`),
    h('div', { class: 'row gap' },
      h('span', { class: 'muted small' }, 'Showing translations in:'), langPicker(true), rubyToggle(),
      langExtraPicker()),
    missing > 0 && h('p', { class: 'muted small' },
      `${missing} of ${allParts.length} parts have no ${langLabel(lang)} translation yet, so that cell is empty.`),
    h('div', { class: 'bank-legend' },
      h('span', {}, h('i', { class: 'prefix' }), 'Prefixes'),
      h('span', {}, h('i', { class: 'root' }), 'Roots'),
      h('span', {}, h('i', { class: 'suffix' }), 'Suffixes')),
    h('div', { class: 'bank-table-wrap' },
      h('table', { class: 'bank-table' },
        h('thead', {},
          h('tr', {},
            h('th', { class: 'prefix group-head', colspan: '3' }, 'Prefixes'),
            h('th', { class: 'root group-head', colspan: '3' }, 'Roots'),
            h('th', { class: 'suffix group-head', colspan: '3' }, 'Suffixes')),
          h('tr', {},
            h('th', { class: 'prefix' }, 'Morpheme'), h('th', { class: 'prefix' }, 'Meaning'), h('th', { class: 'prefix' }, 'Translated'),
            h('th', { class: 'root' }, 'Morpheme'), h('th', { class: 'root' }, 'Meaning'), h('th', { class: 'root' }, 'Translated'),
            h('th', { class: 'suffix' }, 'Morpheme'), h('th', { class: 'suffix' }, 'Meaning'), h('th', { class: 'suffix' }, 'Translated'))),
        h('tbody', {}, ...bodyRows))),
  ));
}

// ---------------------------------------------------------------------------
// MORPHEME DICTIONARY — search any word-part across the whole site
// ---------------------------------------------------------------------------
// The Morpheme Bank above is per-subject: it answers "what pieces are in THIS
// topic". The dictionary is the other direction — one searchable index of every
// piece the site knows, so a student who meets "hydro" in Geography can find it
// again in Chemistry, and see it reaches past the syllabus into "hydrant" and
// "dehydrated" too.
//
// Each result shows two tiers, in this order and never merged:
//   1. words from OUR word lists  — real, tappable, drillable, in full colour
//   2. other everyday English words — lighter, not links, context only
// Tier 2 is curated (data/morpheme_extras.json); a piece with none simply shows
// none, rather than a guess.
const DICT_CAP = 24;        // senses rendered per search
const DICT_WORD_CAP = 30;   // curriculum words listed inside one sense

function dictEntries() {
  const d = (DATA && DATA.morpheme_dictionary) || {};
  return Object.keys(d).map((id) => Object.assign({ id }, d[id]));
}
// Rank a sense against the query. Higher is better; 0 means "no match".
// Deliberately ordered so the piece a student typed lands first, then pieces
// whose MEANING they typed, then pieces found inside a word they typed —
// searching "photosynthesis" should surface photo/syn/thesis.
function dictScore(e, q) {
  // Any spelling of the morpheme should find it: a student who met "col" in
  // "collaborate" types col, not the citation form con-.
  const spellings = e.variants && e.variants.length ? e.variants : [e.surface];
  const surf = spellings.includes(q) ? q : e.surface;
  if (spellings.includes(q)) return 1000 + e.words.length;
  if (spellings.some((s) => s.startsWith(q))) return 800 + e.words.length;
  if (q.length >= 3 && spellings.some((s) => s.includes(q))) return 600 + e.words.length;
  const gloss = (e.gloss + ' ' + e.aka.join(' ')).toLowerCase();
  if (new RegExp(`(^|[^a-z])${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(gloss)) {
    return 400 + e.words.length;
  }
  // The query is a whole word — does this piece build it? ("photosynthesis"
  // should surface photo/syn/thesis.) Kept tight, because a loose version of
  // this rule is pure noise: it made a search for the MEANING "water" return
  // "at" and "ate" (both substrings of w-at-er). So: the query must be long
  // enough to really be a word, the piece must be a substantial chunk, and it
  // must be a piece the site actually builds words from — a 1-word entry here
  // is nearly always a bad parse, not a morpheme worth teaching.
  const taught = e.words.length >= 2 || (e.extras && e.extras.length > 0);
  if (q.length >= 6 && taught) {
    const hit = spellings.filter((s) => s.length >= 3 && q.includes(s))
      .sort((a, b) => b.length - a.length)[0];
    if (hit) return 100 + hit.length * 10 + Math.min(e.words.length, 9);
  }
  return 0;
}
function dictSearch(q, typeFilter) {
  const all = dictEntries().filter((e) => !typeFilter || e.type === typeFilter);
  if (!q) {
    // No query: the most generative pieces, as a browsable starting point.
    return all.slice().sort((a, b) => b.words.length - a.words.length).slice(0, DICT_CAP);
  }
  return all
    .map((e) => ({ e, s: dictScore(e, q) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || a.e.surface.localeCompare(b.e.surface))
    .slice(0, DICT_CAP)
    .map((x) => x.e);
}
function dictSenseCard(e, q) {
  const typeLabel = { prefix: 'prefix', root: 'root', suffix: 'suffix' }[e.type] || '';
  const spellings = e.variants && e.variants.length ? e.variants : [e.surface];
  // Latin prefixes assimilate (ad+tract -> attract) and Latin stems alternate
  // (mit/miss), so one morpheme wears several spellings. They're one entry,
  // written the way a grammar reference writes them: con- / com- / col- / cor-.
  // The spelling the student searched is marked, so they can see they landed in
  // the right place even though the headword is the citation form.
  const spellingRow = spellings.length > 1
    ? h('span', { class: 'dict-variants' },
        ...spellings.flatMap((s, i) => [
          i ? h('span', { class: 'dict-slash' }, '/') : null,
          h('span', { class: `dict-variant${q && s === q ? ' hit' : ''}` }, s),
        ].filter(Boolean)))
    : null;

  const card = h('div', { class: 'dict-card' },
    h('div', { class: 'dict-head' },
      h('span', { class: `mo-chip ${e.type} lg` }, e.surface),
      h('div', { class: 'dict-head-text' },
        h('div', { class: 'dict-gloss' }, e.gloss || '—',
          e.origin ? h('sup', { class: 'mo-origin' }, e.origin) : null),
        h('div', { class: 'muted small dict-sub' },
          spellingRow,
          spellingRow ? ' · ' : '',
          typeLabel,
          e.aka.length ? ` · also glossed “${e.aka.slice(0, 2).join('”, “')}”` : ''))));

  // A curated homograph: the same spelling is a different word-piece elsewhere
  // in the dictionary. Said out loud here so a student searching "ion" meets
  // both jobs at once instead of assuming the first card is the whole story.
  if (e.origin) {
    const twins = dictEntries().filter((x) =>
      x.id !== e.id && x.origin && x.surface.toLowerCase() === e.surface.toLowerCase());
    if (twins.length) {
      // Two different claims, worded honestly: -ion the Greek root really IS a
      // different piece from -ion the Latin suffix, but re- "back" is the same
      // prefix as re- "again" wearing another of its meanings.
      const differentPiece = twins.some((t) => t.origin !== e.origin || t.type !== e.type);
      add(card, h('p', { class: 'dict-homograph muted small' },
        differentPiece ? 'Same spelling, different piece: ' : 'The same piece also means: ',
        ...twins.flatMap((t, i) => [i ? ' · ' : '',
          h('b', {}, t.gloss), ` (${t.type}${t.origin !== e.origin ? ', ' + t.origin : ''})`])));
    }
  }

  // Tier 1 — the site's own curriculum words. Each keeps the spelling IT uses,
  // so a merged family reads as collaborate / combustion / coagulate / correct
  // rather than pretending they all say "con".
  add(card, h('p', { class: 'dict-tier-label' },
    `In your word lists (${e.words.length})`));
  if (!e.words.length) {
    add(card, h('p', { class: 'muted small' }, 'No words in the site use this piece yet.'));
  } else {
    const list = h('div', { class: 'dict-mine' });
    const more = h('p', { class: 'muted small' });
    const fill = (limit) => {
      list.innerHTML = '';
      for (const [wtext, path, surf] of e.words.slice(0, limit)) {
        const { subject, unit } = resolvePath(path);
        add(list, h('a', {
          class: 'dict-word',
          href: unit ? `#/browse/${path}` : '#/',
          title: subject ? `${subject.name}${unit ? ' · ' + unit.name : ''}` : path,
        }, highlightMorph(wtext, surf)));
      }
      more.innerHTML = '';
      if (e.words.length > limit) {
        // Folding spellings together makes families much bigger, so "…and 99
        // more" would be a dead end rather than an invitation.
        add(more, h('button', {
          class: 'linkish', onclick: () => fill(e.words.length),
        }, `Show all ${e.words.length} →`));
      }
    };
    fill(DICT_WORD_CAP);
    add(card, list);
    add(card, more);
  }

  // Tier 2 — everyday English, deliberately quieter: these are for recognition,
  // not study, so they are not links and carry no unit tag. Bold whichever
  // spelling that word actually uses (compel wears "pel", compulsive "puls").
  if (e.extras && e.extras.length) {
    const boldest = (w) => spellings
      .filter((s) => w.toLowerCase().includes(s))
      .sort((a, b) => b.length - a.length)[0] || e.surface;
    add(card, h('p', { class: 'dict-tier-label faint' }, 'Also in everyday English'));
    add(card, h('div', { class: 'dict-extras' },
      ...e.extras.map((w) => h('span', { class: 'dict-word extra' }, highlightMorph(w, boldest(w))))));
  }

  if (e.words.length >= 2) {
    add(card, h('button', {
      class: 'btn ghost small dict-drill',
      onclick: () => startScopedDrill(e.words.slice(0, DICT_WORD_CAP).map(([w, p]) => [p, w])),
    }, `Drill these ${Math.min(e.words.length, DICT_WORD_CAP)} words →`));
  }
  return card;
}
// ---------------------------------------------------------------------------
// WORD DICTIONARY — every word on the site, deduplicated across units
// ---------------------------------------------------------------------------
// The morpheme dictionary answers "what does this piece mean?". This answers
// "what does this WORD mean, how does it break up, and where will I meet it?".
// A word taught in five units is ONE dictionary entry with five locations —
// that is what makes it a dictionary rather than a second copy of the lists.
let WORD_INDEX = null;
function wordIndex() {
  if (WORD_INDEX) return WORD_INDEX;
  const by = new Map();
  for (const lvl of (DATA && DATA.levels) || []) {
    for (const sub of lvl.subjects || []) {
      for (const u of sub.units || []) {
        for (const w of u.words || []) {
          const k = w.word.trim().toLowerCase();
          if (!by.has(k)) by.set(k, { word: w.word, best: w, places: [] });
          const e = by.get(k);
          e.places.push({ path: u.path, level: lvl, subject: sub, unit: u });
          // The richest copy wins as the entry's face: parts first, then a
          // meaning, then translations. Copies differ and the fullest is the
          // one worth showing.
          const score = (x) => ((x.parts || []).length ? 4 : 0) + (x.meaning ? 2 : 0)
            + (Object.keys(x.translations || {}).length ? 1 : 0);
          if (score(w) > score(e.best)) e.best = w;
        }
      }
    }
  }
  WORD_INDEX = [...by.values()].sort((a, b) => a.word.localeCompare(b.word));
  return WORD_INDEX;
}
// Scored so the word a student typed lands first, then words starting with it,
// then meaning matches — and finally translation matches, so a student can
// search in their OWN language and find the English word.
function wordSearch(q, lang) {
  if (!q) return [];
  const out = [];
  for (const e of wordIndex()) {
    const w = e.word.toLowerCase();
    let sc = 0;
    if (w === q) sc = 1000;
    else if (w.startsWith(q)) sc = 800;
    else if (w.includes(q)) sc = 600;
    if (!sc && (e.best.meaning || '').toLowerCase().includes(q)) sc = 400;
    if (!sc) {
      const trs = Object.values(e.best.translations || {});
      if (trs.some((t) => String(t).toLowerCase().includes(q))) sc = 300;
    }
    if (!sc && (e.best.parts || []).some((pt) => (pt.surface || '').toLowerCase() === q)) sc = 250;
    if (sc) out.push({ e, sc });
  }
  return out.sort((a, b) => b.sc - a.sc || a.e.word.localeCompare(b.e.word)).map((x) => x.e);
}
const WORD_CAP = 40;
function dictWordCard(e, lang) {
  const w = e.best;
  const tr = transNodes(w.translations, wordLangs());
  const card = h('div', { class: 'dict-card' },
    h('div', { class: 'dict-head' },
      h('div', { class: 'dict-head-text' },
        h('div', { class: 'dw-word' }, w.word, say(w.word)),
        tr && h('div', { class: 'dw-trans' }, tr))));
  if ((w.parts || []).length >= 2) {
    add(card, h('div', { class: 'wc-morphs' },
      ...w.parts.map((pt) => myWordMorphChip(pt, w.word, lang))));
  }
  if (w.meaning) add(card, h('p', { class: 'dw-def' }, w.meaning));
  if (w.example) add(card, h('p', { class: 'dw-eg' }, '\u201c' + w.example + '\u201d'));
  if (w.origin) {
    add(card, h('details', { class: 'word-story compact' },
      h('summary', {}, 'Word story'), h('p', {}, w.origin)));
  }
  // Where you will meet it — every unit that teaches it, each a live link.
  add(card, h('p', { class: 'dw-places' },
    h('span', { class: 'dict-tier-label' },
      e.places.length === 1 ? 'Taught in' : 'Taught in ' + e.places.length + ' units'),
    ...e.places.slice(0, 8).map((pl) => h('a', {
      class: 'dw-place', href: '#/browse/' + pl.path,
      title: labelForPath(pl.path),
      // Level included: several levels teach a unit of the same name, so
      // "Science - Photosynthesis" twice over reads as a duplicate rather than
      // as the two different classes it actually is.
    }, (pl.level.name || '') + ' \u00b7 ' + (pl.subject.name || '')
       + ' \u00b7 ' + (pl.unit.name || pl.unit.id))),
    e.places.length > 8 && h('span', { class: 'muted small' },
      ' +' + (e.places.length - 8) + ' more')));
  return card;
}

function renderDictionary() {
  const params = new URLSearchParams(window.location.hash.split('?')[1] || '');
  let q = params.get('q') || '';
  let tab = params.get('tab') === 'words' ? 'words' : 'parts';
  let typeFilter = '';
  const lang = getLang();

  const input = h('input', {
    class: 'field dict-search', type: 'search', value: q,
    'aria-label': 'Search the dictionary',
  });
  const results = h('div', { class: 'dict-results' });
  const summary = h('p', { class: 'muted small' });
  const filterBar = h('div', { class: 'bin-filter' });
  const tabBar = h('div', { class: 'dict-tabs', role: 'tablist' });

  function syncHash() {
    // Keep the tab and query in the URL so a search is linkable and the back
    // button steps between tabs the way a student expects.
    const qs = new URLSearchParams();
    if (tab === 'words') qs.set('tab', 'words');
    if (q.trim()) qs.set('q', q.trim());
    const str = qs.toString();
    const next = '#/dictionary' + (str ? '?' + str : '');
    if (window.location.hash !== next) {
      history.replaceState(null, '', next);
    }
  }

  function drawTabs() {
    tabBar.innerHTML = '';
    for (const [id, label] of [['parts', 'Word parts'], ['words', 'Words']]) {
      add(tabBar, h('button', {
        class: 'dict-tab' + (tab === id ? ' active' : ''),
        type: 'button', role: 'tab', 'aria-selected': String(tab === id),
        onclick: () => { if (tab === id) return; tab = id; typeFilter = ''; draw(); input.focus(); },
      }, label));
    }
  }

  function draw() {
    drawTabs();
    const term = q.trim().toLowerCase();
    results.innerHTML = '';
    filterBar.innerHTML = '';
    input.placeholder = tab === 'parts'
      ? 'Search a word-part, a meaning, or a whole word\u2026'
      : 'Search a word, a meaning, or your own language\u2026';

    if (tab === 'parts') {
      for (const [label, val] of [['Prefixes', 'prefix'], ['Roots', 'root'], ['Suffixes', 'suffix']]) {
        add(filterBar, h('button', {
          class: 'bin-chip dict-type' + (typeFilter === val ? ' active' : ''),
          type: 'button',
          onclick: () => { typeFilter = typeFilter === val ? '' : val; draw(); },
        }, label));
      }
      const hits = dictSearch(term, typeFilter);
      summary.textContent = term
        ? (hits.length ? hits.length + ' matching word-part' + (hits.length === 1 ? '' : 's')
                       : 'Nothing matched \u2014 try a shorter piece, or a meaning like \u201cwater\u201d.')
        : 'The pieces that build the most words. Start typing to search all '
          + Object.keys((DATA && DATA.morpheme_dictionary) || {}).length + '.';
      for (const e of hits) add(results, dictSenseCard(e, term));
    } else {
      const all = wordIndex();
      if (!term) {
        summary.textContent = 'Every word on the site. Start typing to search all '
          + all.length + ' \u2014 in English, by meaning, or in your own language.';
      } else {
        const hits = wordSearch(term, lang);
        summary.textContent = hits.length
          ? hits.length + ' matching word' + (hits.length === 1 ? '' : 's')
            + (hits.length > WORD_CAP ? ' \u2014 showing the closest ' + WORD_CAP : '')
          : 'Nothing matched \u2014 try part of the word, or its meaning.';
        for (const e of hits.slice(0, WORD_CAP)) add(results, dictWordCard(e, lang));
      }
    }
    syncHash();
  }
  input.oninput = () => { q = input.value; draw(); };

  render(h('div', { class: 'stack' },
    crumb([['Home', '#/'], ['Dictionary', null]]),
    h('h1', {}, 'Dictionary'),
    h('p', { class: 'muted' },
      'Two ways in: the word-parts that build the language, and every word the site teaches.'),
    // Word cards here carry the student's translation, so the pronunciation
    // toggle belongs on this page too — the dictionary is where a student
    // looks a word up, which is exactly when they want to know how to say it.
    rubyAvailable() && h('div', { class: 'toolbar' }, rubyToggle()),
    tabBar,
    input,
    filterBar,
    summary,
    results));
  draw();
  if (!q) input.focus();
}

// ---------------------------------------------------------------------------
// ACCOUNT
// ---------------------------------------------------------------------------
function renderAccount() {
  const box = h('div', { class: 'card account-card' });
  if (!sb.isConfigured()) {
    box.append(
      h('h2', {}, 'Local mode'),
      h('p', { class: 'muted' },
        'Your progress is saved in this browser (and works offline). No login is set up. ' +
        'To sync across devices and let a teacher see progress, add Supabase keys in config.js.'),
      h('p', { class: 'muted small' }, 'See README.md → “Turning on accounts”.'));
  } else if (currentUser) {
    box.append(h('h2', {}, 'Signed in'), h('p', {}, currentUser.email || currentUser.id),
      h('button', { class: 'btn ghost', onclick: async () => { await sb.signOut(); } }, 'Sign out'));
  } else {
    const email = h('input', { class: 'field', type: 'email', placeholder: 'you@school.edu' });
    const pw = h('input', { class: 'field', type: 'password', placeholder: 'password' });
    const msg = h('div', { class: 'feedback' });
    box.append(
      h('h2', {}, 'Sign in'),
      h('p', { class: 'muted small' }, 'Use the email + password your teacher gave you.'),
      email, pw,
      h('div', { class: 'row gap' },
        h('button', { class: 'btn primary', onclick: async () => {
          try { await sb.signInWithPassword(email.value.trim(), pw.value); }
          catch (e) { msg.className = 'feedback bad'; msg.textContent = e.message || 'Sign in failed'; } } }, 'Sign in'),
        h('button', { class: 'btn ghost', onclick: async () => {
          try { const { error } = await sb.signUpWithPassword(email.value.trim(), pw.value); if (error) throw error;
            msg.className = 'feedback ok'; msg.textContent = 'Account made — sign in now (confirm email first if required).'; }
          catch (e) { msg.className = 'feedback bad'; msg.textContent = e.message || 'Sign up failed'; } } }, 'Create account')),
      msg);
  }
  render(h('div', { class: 'stack' }, crumb([['Home', '#/'], ['Account', null]]), h('h1', {}, 'Account'), box));
}

// ---------------------------------------------------------------------------
// HOW TO — an animated step-through tutorial, modeled on the teacher's own
// "EAL Morphology book introduction" slide deck (same words, same worked
// example, same "unpredictable" translations).
// ---------------------------------------------------------------------------
function stagger(children, base = 0.08) {
  children.forEach((el, i) => { if (el && el.style) el.style.animationDelay = `${base * i}s`; });
  return children;
}
function wordChip(word, cls) {
  return h('span', { class: `chip lg howto-pop ${cls || ''}` }, word);
}
// A word split into morphemes, each a chip; `share` names a morpheme surface
// to highlight (the shared "dict" root, or "foot") across every example.
function splitWord(parts, share) {
  const chips = parts.map((p) => h('span', {
    class: `chip lg howto-pop ${share && p.toLowerCase() === share ? 'howto-shared' : ''}`,
  }, p));
  return h('div', { class: 'howto-split' }, ...stagger(chips));
}

// A real, playable build task inside the tutorial — the student drags/taps the
// morphemes of "unpredictable" (the same word the tutorial just walked through),
// sees each part's meaning, and watches used pieces fade. Fresh state each visit.
function howtoBuildDemo() {
  const SLOTS = [
    { type: 'prefix', surface: 'un' }, { type: 'prefix', surface: 'pre' },
    { type: 'root', surface: 'dict' }, { type: 'suffix', surface: 'able' },
  ];
  const BANK = {
    prefix: [['un', 'not'], ['pre', 'before'], ['re', 'again']],
    root: [['dict', 'say'], ['port', 'carry']],
    suffix: [['able', 'can / possible'], ['ing', 'action'], ['ful', 'full of']],
  };
  const correct = SLOTS.map((s) => s.surface);
  const placed = correct.map(() => null);
  let dragging = null;
  const wrap = h('div', { class: 'howto-build howto-pop' });

  function place(type, surface) {
    let i = SLOTS.findIndex((s, idx) => s.type === type && placed[idx] === null);
    if (i < 0) i = placed.findIndex((p) => p === null);
    if (i >= 0) { placed[i] = surface; draw(); }
  }
  function draw() {
    wrap.innerHTML = '';
    const done = placed.every((p, i) => p === correct[i]);
    const slotRow = h('div', { class: 'slots center' });
    SLOTS.forEach((s, i) => {
      const slot = h('button', {
        class: `slot ${s.type} ${placed[i] ? 'filled' : 'empty'}`,
        onclick: () => { if (placed[i]) { placed[i] = null; draw(); } },
        ondragover: (e) => { e.preventDefault(); slot.classList.add('dragover'); },
        ondragleave: () => slot.classList.remove('dragover'),
        ondrop: (e) => { e.preventDefault(); if (dragging) { placed[i] = dragging; draw(); } },
      }, placed[i] || s.type);
      slotRow.append(slot);
    });
    const colFor = (title, list, cls) => h('div', { class: 'mbank-col' },
      h('div', { class: `mbank-head ${cls}` }, title),
      h('div', { class: 'mbank-scroll' }, ...list.map(([surface, mean]) => {
        const used = placed.includes(surface);
        return h('div', { class: `mbank-item ${used ? 'dim' : ''}` },
          h('div', { class: `chip ${cls} bank-chip`, draggable: 'true',
            ondragstart: () => { dragging = surface; }, ondragend: () => { dragging = null; },
            onclick: () => place(cls, surface) }, surface),
          h('span', { class: 'mbank-mean' }, h('span', { class: 'mbank-en' }, mean)));
      })));
    add(wrap,
      h('p', { class: 'kicker' }, 'Your turn — build “unpredictable”'),
      h('p', { class: 'build-hint' }, 'Tap a prefix, root and suffix to drop them into the slots.'),
      slotRow,
      done
        ? h('div', { class: 'feedback ok' }, '✓ unpredictable = not able to be said before it happens')
        : h('div', { class: 'howto-demo-hint muted small' }, 'Each morpheme also shows what it means.'),
      h('div', { class: 'mbank' },
        colFor('Prefixes', BANK.prefix, 'prefix'),
        colFor('Roots', BANK.root, 'root'),
        colFor('Suffixes', BANK.suffix, 'suffix')),
      done && h('p', { class: 'howto-demo-hint muted small' },
        'In your own subjects each part also shows its meaning in your language.'));
  }
  draw();
  return wrap;
}

const HOWTO_STEPS = [
  // 0 — title
  () => [
    h('div', { class: 'howto-emoji howto-pop' }, '🧩'),
    h('h2', { class: 'howto-pop' }, 'Morphology and vocab'),
    h('p', { class: 'lead howto-pop' }, 'We are learning to use morphemes to predict the meanings of words.'),
  ],
  // 1 — recognise these words?
  () => [
    h('p', { class: 'kicker' }, 'Which of these words do you recognise?'),
    h('div', { class: 'chips center' },
      ...stagger(['Predicted', 'unpredictable', 'Dictionary', 'Dictator', 'contradictory']
        .map((w) => wordChip(w)))),
  ],
  // 2 — split them: shared "dict" root
  () => [
    h('p', { class: 'kicker' }, 'What do you notice when we break the words up?'),
    splitWord(['pre', 'dict', 'ed'], 'dict'),
    splitWord(['un', 'pre', 'dict', 'able'], 'dict'),
    splitWord(['dict', 'ion', 'ary'], 'dict'),
    splitWord(['dict', 'at', 'or'], 'dict'),
    splitWord(['contra', 'dict', 'ory'], 'dict'),
    h('p', { class: 'muted small howto-pop' }, 'Every one of them shares the same root — "dict" means "say/speak".'),
  ],
  // 3 — what is a morpheme + footpath example
  () => [
    h('p', { class: 'howto-pop' },
      'English words are made of parts that have meaning. These are called ',
      h('b', {}, 'morphemes'), '.'),
    h('p', { class: 'muted howto-pop' },
      'Some morphemes can be words by themselves, like "foot" — and combine with other morphemes to make new words:'),
    splitWord(['foot', 'path'], 'foot'),
    splitWord(['foot', 'baller'], 'foot'),
    splitWord(['foot', 'y'], 'foot'),
    splitWord(['foot', 'ing'], 'foot'),
  ],
  // 4 — labelled breakdown of "unpredictable"
  () => {
    const parts = [
      { m: 'un', label: 'not' }, { m: 'pre', label: 'before' },
      { m: 'dict', label: 'say' }, { m: 'able', label: 'can / possible' },
    ];
    const cols = parts.map((p) => h('div', { class: 'howto-labelcol howto-pop' },
      h('span', { class: 'chip lg' }, p.m), h('span', { class: 'ref-mean' }, p.label)));
    return [
      h('p', { class: 'kicker' }, 'This word has four morphemes. Which do you recognise?'),
      h('div', { class: 'howto-split' }, ...stagger(cols)),
      h('p', { class: 'howto-sentence howto-pop', style: 'animation-delay:.6s' },
        '"Not something you can say before it happens"'),
    ];
  },
  // 5 — translations + example sentence
  () => {
    const translations = {
      'zh-Hans': '不可预测的', 'zh-Hant': '不可預測的', ar: 'غير متوقع', vi: 'khó đoán',
      ml: 'പ്രതീക്ഷിക്കാനാവാത്ത', fa: 'غیرقابل پیش‌بینی', ja: '予測できない',
      am: 'ሊገመት የማይችል', ro: 'imprevizibil', ps: 'نه وړاندوینه کېدونکی', ur: 'ناقابلِ پیش گوئی',
    };
    const lang = getLang();
    const entries = lang === EN_ONLY ? [] : orderedTranslations(translations, lang);
    return [
      splitWord(['un', 'pre', 'dict', 'able']),
      h('div', { class: 'chips center' }, ...stagger(entries.map(([code, t]) =>
        h('span', { class: 'trans-chip howto-pop' }, h('b', {}, t), ' ',
          h('span', { class: 'muted small' }, langLabel(code).split(' ')[0]))), 0.05)),
      h('p', { class: 'howto-sentence howto-pop', style: 'animation-delay:.5s' },
        '“Weather in Melbourne is unpredictable”'),
    ];
  },
  // 6 — interactive: build the word yourself
  () => [
    h('p', { class: 'kicker howto-pop' }, 'This is the real task you’ll do'),
    howtoBuildDemo(),
  ],
  // 7 — the payoff: your own words come back when a piece repeats
  () => {
    // A hand-made preview of the margin panel, so the card shows the thing
    // rather than describing it. Real ones are built from the student's own
    // collected words by echoRail().
    const echo = (segs) => h('li', { class: 'echo-item mastered' },
      h('span', { class: 'echo-word' }, ...segs.map(([t, hit]) =>
        h('span', { class: `echo-part ${hit ? 'hit root' : ''}`.trim() }, t))));
    return [
      h('p', { class: 'kicker howto-pop' }, 'And the words you already know come back'),
      h('p', { class: 'muted howto-pop' },
        'Tap any part while you study or build, and the words you have already ' +
        'collected that use the same piece appear beside your work — the shared ' +
        'part lit up, the rest faded.'),
      h('aside', { class: 'echo-rail howto-pop' },
        h('div', { class: 'echo-head' },
          h('span', { class: 'mo-chip root echo-key' }, 'dict'),
          h('span', { class: 'echo-head-gloss' }, 'say/speak')),
        h('p', { class: 'echo-lede' }, 'You already know these:'),
        h('ul', { class: 'echo-list' },
          echo([['pre', 0], ['dict', 1], ['ed', 0]]),
          echo([['dict', 1], ['ion', 0], ['ary', 0]]),
          echo([['contra', 0], ['dict', 1], ['ory', 0]]))),
    ];
  },
  // 8 — CTA
  () => [
    h('div', { class: 'big-emoji howto-pop' }, '🚀'),
    h('h2', { class: 'howto-pop' }, 'Now try it yourself!'),
    h('p', { class: 'muted howto-pop' }, 'Pick a level and start building real words from your own subjects.'),
    h('a', { class: 'btn primary howto-pop', href: '#/' }, 'Choose a unit'),
  ],
];

function renderHowTo() {
  let i = 0;
  const card = h('div', { class: 'card howto-card' });
  const dots = h('div', { class: 'howto-dots' });
  const prevBtn = h('button', { class: 'btn ghost', onclick: () => { if (i > 0) { i--; draw(); } } }, '← Back');
  const nextBtn = h('button', { class: 'btn primary' }, 'Next →');

  function draw() {
    card.innerHTML = '';
    card.className = 'card howto-card';
    add(card, ...HOWTO_STEPS[i]());
    dots.innerHTML = '';
    HOWTO_STEPS.forEach((_, idx) => dots.append(h('span', { class: `howto-dot ${idx === i ? 'active' : ''}` })));
    prevBtn.disabled = i === 0;
    nextBtn.textContent = i === HOWTO_STEPS.length - 1 ? 'Done ✓' : 'Next →';
    nextBtn.onclick = () => {
      if (i < HOWTO_STEPS.length - 1) { i++; draw(); } else { window.location.hash = '/'; }
    };
  }
  draw();

  render(h('div', { class: 'stack' },
    crumb([['Home', '#/'], ['How it works', null]]),
    h('h1', {}, 'How it works'),
    card,
    h('div', { class: 'row gap howto-nav' }, prevBtn, dots, nextBtn)));
}

// ---------------------------------------------------------------------------
// boot
// ---------------------------------------------------------------------------
function buildNav() {
  const nav = document.getElementById('topnav');
  if (!nav) return;
  nav.innerHTML = '';
  nav.append(
    h('a', { class: 'brand', href: '#/' }, '📚 Word Builder'),
    h('div', { class: 'nav-links' },
      h('a', { href: '#/' }, 'Home'),
      h('a', { href: '#/how-to' }, 'How it works'),
      h('a', { href: '#/dictionary' }, 'Dictionary'),
      h('a', { href: '#/words' }, 'My words ', h('span', { class: 'badge', id: 'nav-count' })),
      h('a', { href: '#/pick' }, 'Drill'),
      h('a', { href: '#/progress' }, 'Progress'),
      h('a', { href: '#/account' }, 'Account')));
}

// The release this page belongs to, set by build.js. Everything version-stamped
// below hangs off it, so one bumped number retires every stale copy at once.
const BUILD = String(self.__BUILD__ || 'dev');
const VOCAB_URL = 'data/vocab.json?v=' + BUILD;

function registerWorker() {
  if (!('serviceWorker' in navigator)) return;
  // Register with the build number as a query param, so each release is a NEW
  // worker URL the browser must fetch — this is what makes stubborn caches
  // actually update. update() nudges an immediate check for a newer worker.
  navigator.serviceWorker.register('sw.js?v=' + BUILD)
    .then((reg) => { reg.update(); })
    .catch(() => {});
  // Only auto-reload when an EXISTING page's controller is replaced by a new
  // worker (a real update) — never on the very first install (no controller
  // yet), which would double-load the first visit.
  if (!navigator.serviceWorker.controller) return;
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloaded) return;
    reloaded = true;
    location.reload();
  });
}

async function boot() {
  // First, before anything can block. This used to run at the end of boot(),
  // behind the vocabulary fetch and the sign-in check, so a slow or hanging
  // network call held up the very update that fixes a stale device.
  registerWorker();
  const loadingDetail = document.getElementById('loading-detail');
  const slowMessage = setTimeout(() => {
    if (loadingDetail) loadingDetail.textContent = 'Still opening the vocabulary bank — a first visit can take a few seconds.';
  }, 1200);
  try {
    // Ask for the copy that belongs to THIS build. A cached copy from an older
    // release sits under an older URL, so it can never be served in place of
    // new words — the reason a device could sit on last week's vocabulary.
    const response = await fetch(VOCAB_URL);
    if (!response.ok) throw new Error(`Vocabulary request failed (${response.status})`);
    DATA = await response.json();
    // Units that absorbed other word lists name the old paths in `aliases`;
    // saved words on those paths move to the surviving unit (see store.js).
    const aliasMap = {};
    for (const lv of DATA.levels) for (const sj of lv.subjects) for (const u of sj.units) {
      for (const a of (u.aliases || [])) aliasMap[a] = u.path;
    }
    store.setPathAliases(aliasMap);
    // English only sits at the top of every language picker (see EN_ONLY).
    if (Array.isArray(DATA.languages) && !DATA.languages.some((l) => l.code === EN_ONLY)) DATA.languages.unshift(EN_ONLY_OPTION);
  } catch (error) {
    console.error('Could not load vocabulary:', error);
    render(h('section', { class: 'loading-card', role: 'alert' },
      h('div', {},
        h('strong', {}, 'Word Builder could not open the vocabulary bank.'),
        h('p', { class: 'muted small' }, 'Check the connection, then try again. If this device has opened Word Builder before, its offline copy will be used automatically.'),
        h('button', { class: 'btn primary', onclick: () => location.reload() }, 'Try again'))));
    return;
  } finally {
    clearTimeout(slowMessage);
  }
  buildNav();

  route('/', renderHome);
  route('/l/:levelId', renderLevel);
  route('/l/:levelId/:subjectId', renderSubject);
  route('/l/:levelId/:subjectId/f/:folderId', renderFolder);
  route('/learn/:levelId/:subjectId/:unitId', renderBuildBoard);
  route('/browse/:levelId/:subjectId/:unitId', renderBrowse);
  route('/morphemes/:levelId/:subjectId', renderMorphemes);
  route('/dictionary', renderDictionary);
  route('/request/:levelId/:subjectId/:unitId', renderRequest);
  route('/request/:levelId/:subjectId', renderRequest);
  route('/request/:levelId', renderRequest);
  route('/drill', renderDrill);
  route('/pick', renderDrillPicker);
  route('/words', renderWords);
  route('/progress', renderProgress);
  route('/account', renderAccount);
  route('/how-to', renderHowTo);

  window.addEventListener('hashchange', router);
  store.subscribe(updateNavCounts);

  try {
    await sb.initSupabase();
    if (sb.isConfigured()) {
      currentUser = await sb.getUser();
      await store.setUser(currentUser);
      sb.onAuthChange(async (user) => { currentUser = user; await store.setUser(user); router(); });
    }
  } catch (e) { console.warn('Supabase init skipped:', e); }

  router();
}

boot();
