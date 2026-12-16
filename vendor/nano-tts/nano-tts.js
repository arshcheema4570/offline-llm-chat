/* nano-tts.js — nano-edge-tts-standalone v2.3 (drmhse, Apache-2.0) in the browser:
   full text front end (spaCy tokenizer/tagger rules + misaki G2P + espeak table + g2p_en
   guesser, ported from nano_frontend.py) and ONNX/WASM synthesis (voice af_heart).
   Arbitrary text synthesizes live — no precomputed front end.
   Assets load from Hugging Face and are cached (Cache API) after first load. */
(function (global) {
'use strict';

/* ------------------------------------------------ Python-semantics helpers */
const cp = (s) => Array.from(s);
const cplen = (s) => Array.from(s).length;
const RE_L = /^\p{L}$/u, RE_ND = /^\p{Nd}$/u, RE_LU = /^\p{Lu}$/u, RE_LL = /^\p{Ll}$/u, RE_LT = /^\p{Lt}$/u;
const RE_WS = /^[\s\u001c-\u001f\u0085]$/u;
const isSpaceCh = (c) => RE_WS.test(c);
const isAlphaCh = (c) => RE_L.test(c);
const isDigitCh = (c) => RE_ND.test(c);
const isCasedCh = (c) => RE_LU.test(c) || RE_LL.test(c) || RE_LT.test(c);
const isUpperCh = (c) => RE_LU.test(c) || RE_LT.test(c);
function pyIsUpper(s) { let any = false; for (const c of s) { if (isCasedCh(c)) { any = true; if (!isUpperCh(c)) return false; } } return any; }
function pyIsLower(s) { let any = false; for (const c of s) { if (isCasedCh(c)) { any = true; if (!RE_LL.test(c)) return false; } } return any; }
function pyIsAlpha(s) { if (!s) return false; for (const c of s) if (!isAlphaCh(c)) return false; return true; }
function pyCapitalize(s) { const a = cp(s); if (!a.length) return s; return a[0].toUpperCase() + a.slice(1).join('').toLowerCase(); }
const isDigitStr = (s) => /^[0-9]+$/.test(s);
function pyStrip(s) { return s.replace(/^[\s\u001c-\u001f\u0085]+|[\s\u001c-\u001f\u0085]+$/g, ''); }
function foldAccents(s) { return s.normalize('NFKD').replace(/[\p{Mn}\p{Me}]/gu, ''); }

/* ------------------------------------------------ spaCy string hashes (BigInt) */
const MASK64 = (1n << 64n) - 1n, MASK32 = (1n << 32n) - 1n;
function murmur64a(bytes, seed = 1n) {
  const m = 0xc6a4a7935bd1e995n, r = 47n;
  let h = (seed ^ ((BigInt(bytes.length) * m) & MASK64)) & MASK64;
  const n = bytes.length - (bytes.length % 8);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < n; i += 8) {
    let k = (dv.getBigUint64(i, true) * m) & MASK64;
    k ^= k >> r; h ^= (k * m) & MASK64; h = (h * m) & MASK64;
  }
  if (n < bytes.length) {
    let tail = 0n;
    for (let i = bytes.length - 1; i >= n; i--) tail = (tail << 8n) | BigInt(bytes[i]);
    h ^= tail; h = (h * m) & MASK64;
  }
  h ^= h >> r; h = (h * m) & MASK64; h ^= h >> r;
  return h;
}
function thincHash(key, seed) {
  const c1 = 0x87c37b91114253d5n, c2 = 0x4cf5ad432745937fn;
  const fmix64 = (h) => { h ^= h >> 33n; h = (h * 0xff51afd7ed558ccdn) & MASK64; h ^= h >> 33n; h = (h * 0xc4ceb9fe1a85ec53n) & MASK64; return h ^ (h >> 33n); };
  let h1 = (key * c1) & MASK64;
  h1 = ((h1 << 31n) | (h1 >> 33n)) & MASK64;
  h1 = ((h1 * c2) & MASK64) ^ BigInt(seed) ^ 8n;
  let h2 = (BigInt(seed) ^ 8n) & MASK64;
  h1 = (h1 + h2) & MASK64; h2 = (h2 + h1) & MASK64;
  h1 = fmix64(h1); h2 = fmix64(h2);
  h1 = (h1 + h2) & MASK64; h2 = (h2 + h1) & MASK64;
  return [Number(h1 & MASK32), Number(h1 >> 32n), Number(h2 & MASK32), Number(h2 >> 32n)];
}
const utf8 = (s) => new TextEncoder().encode(s);

/* ------------------------------------------------ tokenizer (spaCy rules) */
function pyRegex(pat, flags) {
  let p = pat.replace(/^\(\?u\)/, '');
  p = p.replace(/\\U([0-9A-Fa-f]{8})/g, (m, h) => '\\u{' + parseInt(h, 16).toString(16) + '}');
  p = p.replace(/\\x([0-9A-Fa-f]{2})/g, (m, h) => '\\u00' + h);
  const SYNTAX = '^$\\.*+?()[]{}|/';
  let inClass = false;
  p = p.replace(/\\(.)|\[|\]/g, (m, c) => {
    if (m === '[') { inClass = true; return m; }
    if (m === ']') { inClass = false; return m; }
    if (c === 'w') return inClass ? '\\p{L}\\p{N}_' : '[\\p{L}\\p{N}_]';
    if (c === 'W') return inClass ? '\\W' : '[^\\p{L}\\p{N}_]';
    if (c === 'd') return '\\p{Nd}';
    if (c === 'D') return '\\P{Nd}';
    if (c === 's') return inClass ? '\\s\\u001c-\\u001f\\u0085' : '[\\s\\u001c-\\u001f\\u0085]';
    if (c === 'S') return inClass ? '\\S' : '[^\\s\\u001c-\\u001f\\u0085]';
    if (c === '-') return inClass ? '\\-' : '-';
    if ('bBuUx'.includes(c) || SYNTAX.includes(c)) return m;
    return c;
  });
  return new RegExp(p, (flags || '') + 'u');
}
class Tok {
  constructor(text, whitespace = '', norm = null) { this.text = text; this.whitespace = whitespace; this.norm = norm; }
}
class Tokenizer {
  constructor(r) {
    this.prefix = pyRegex(r.prefix_search);
    this.suffix = pyRegex(r.suffix_search);
    this.infix = pyRegex(r.infix_finditer, 'g');
    this.url = r.url_match ? pyRegex(r.url_match) : null;
    this.specials = r.exceptions;
    this.symbols = r.symbols; this.baseNorms = r.base_norms;
    this.lexemeNorm = new Map(Object.entries(r.lexeme_norm).map(([k, v]) => [BigInt(k), v]));
    this.rematch = new Map();
    for (const key of Object.keys(this.specials)) {
      if (!(this.findPrefix(key) || this.findSuffix(key) || this.infixTest(key) || key.includes(' '))) continue;
      const orths = this.span(key, false).map((t) => t.text);
      if (orths.length >= 2) {
        if (!this.rematch.has(orths[0])) this.rematch.set(orths[0], []);
        this.rematch.get(orths[0]).push([orths, key]);
      }
    }
  }
  infixTest(s) { this.infix.lastIndex = 0; return this.infix.test(s); }
  findPrefix(s) { const m = this.prefix.exec(s); return m ? cp(m[0]).length : 0; }
  findSuffix(s) { const m = this.suffix.exec(s); return m ? cplen(s) - cp(s.slice(0, m.index)).length : 0; }
  special(key) { return this.specials[key].map((e) => new Tok(e.orth, '', e.norm !== undefined ? e.norm : null)); }
  span(s0, withSpecials = true) {
    let a = cp(s0);
    const prefixes = [], suffixes = [];
    let last = -1;
    const str = () => a.join('');
    while (a.length && a.length !== last) {
      if (withSpecials && str() in this.specials) break;
      last = a.length;
      const pre = this.findPrefix(str());
      const minusPre = pre ? a.slice(pre) : [];
      if (pre && withSpecials && minusPre.length && minusPre.join('') in this.specials) { prefixes.push(a.slice(0, pre).join('')); a = minusPre; break; }
      const suf = this.findSuffix(a.slice(pre).join(''));
      const minusSuf = suf ? a.slice(0, a.length - suf) : [];
      if (suf && withSpecials && minusSuf.length && minusSuf.join('') in this.specials) { suffixes.push(a.slice(a.length - suf).join('')); a = minusSuf; break; }
      if (pre && suf && pre + suf <= a.length) { prefixes.push(a.slice(0, pre).join('')); suffixes.push(a.slice(a.length - suf).join('')); a = a.slice(pre, a.length - suf); }
      else if (pre) { prefixes.push(a.slice(0, pre).join('')); a = minusPre; }
      else if (suf) { suffixes.push(a.slice(a.length - suf).join('')); a = minusSuf; }
    }
    const out = prefixes.map((p) => new Tok(p));
    const s = str();
    if (s) {
      if (withSpecials && s in this.specials) out.push(...this.special(s));
      else if (this.url && this.url.test(s)) out.push(new Tok(s));
      else {
        let start = 0;
        this.infix.lastIndex = 0;
        let m;
        const idxOf = (u16) => cp(s.slice(0, u16)).length;
        while ((m = this.infix.exec(s)) !== null) {
          const aa = idxOf(m.index), bb = aa + cp(m[0]).length;
          if (aa === 0) { if (m[0].length === 0) this.infix.lastIndex++; continue; }
          if (aa !== start) out.push(new Tok(a.slice(start, aa).join('')));
          if (aa !== bb) out.push(new Tok(a.slice(aa, bb).join('')));
          start = bb;
          if (m[0].length === 0) this.infix.lastIndex++;
        }
        if (start < a.length) out.push(new Tok(a.slice(start).join('')));
      }
    }
    return out.concat(suffixes.slice().reverse().map((x) => new Tok(x)));
  }
  emit(out, span) { if (span in this.specials) out.push(...this.special(span)); else out.push(...this.span(span)); }
  rejoin(tokens) {
    const spans = [];
    tokens.forEach((t, i) => {
      for (const [seq, key] of this.rematch.get(t.text) || []) {
        const end = i + seq.length;
        if (end <= tokens.length && seq.every((x, j) => x === tokens[i + j].text) &&
            tokens.slice(i, end - 1).map((x) => x.text + x.whitespace).join('') + tokens[end - 1].text === key) {
          spans.push([i, end, key]);
        }
      }
    });
    if (!spans.length) return tokens;
    spans.sort((x, y) => (-(x[1] - x[0]) + (y[1] - y[0])) || (x[0] - y[0]));
    const seen = new Array(tokens.length).fill(false), kept = [];
    for (const [a, b, key] of spans) {
      if (!seen[a] && !seen[b - 1]) kept.push([a, b, key]);
      for (let j = a; j < b; j++) seen[j] = true;
    }
    kept.sort((x, y) => x[0] - y[0]);
    const out = []; let i = 0, k = 0;
    while (i < tokens.length) {
      if (k < kept.length && kept[k][0] === i) {
        const [a, b, key] = kept[k++];
        const tail = tokens[b - 1].whitespace;
        out.push(...this.special(key));
        out[out.length - 1].whitespace = tail;
        i = b;
      } else { out.push(tokens[i]); i++; }
    }
    return out;
  }
  tokenize(text) {
    const out = [];
    if (!text) return out;
    const a = cp(text);
    let inWs = isSpaceCh(a[0]), start = 0;
    for (let i = 0; i < a.length; i++) {
      const c = a[i];
      if (isSpaceCh(c) !== inWs) {
        if (start < i) this.emit(out, a.slice(start, i).join(''));
        if (c === ' ') { if (out.length) out[out.length - 1].whitespace = ' '; start = i + 1; }
        else start = i;
        inWs = !inWs;
      }
    }
    if (start < a.length) {
      this.emit(out, a.slice(start).join(''));
      if (out.length) out[out.length - 1].whitespace = (text.endsWith(' ') && !inWs) ? ' ' : '';
    }
    return this.rejoin(out);
  }
  stringId(s) { const sym = this.symbols[s]; return sym !== undefined ? BigInt(sym) : murmur64a(utf8(s)); }
  norm(t) {
    if (t.norm !== null && t.norm !== undefined) return t.norm;
    if (t.text in this.baseNorms) return this.baseNorms[t.text];
    const v = this.lexemeNorm.get(murmur64a(utf8(t.text)));
    return v !== undefined ? v : t.text.toLowerCase();
  }
}
function shape(text) {
  const a = cp(text);
  if (a.length >= 100) return 'LONG';
  const out = []; let run = 0, prev = '';
  for (const c of a) {
    const s = isAlphaCh(c) ? (isUpperCh(c) ? 'X' : 'x') : isDigitCh(c) ? 'd' : c;
    run = s === prev ? run + 1 : 1; prev = s;
    if (run <= 4) out.push(s);
  }
  return out.join('');
}
function taggerRows(tok, meta, tokens) {
  const s = (x) => tok.stringId(x);
  return tokens.map((t) => {
    const a = cp(t.text);
    const keys = [s(tok.norm(t)), s(a[0] || ''), s(a.slice(-3).join('')), s(shape(t.text)), t.whitespace ? 1n : 0n, pyIsSpaceStr(t.text) ? 1n : 0n];
    return keys.map((k, j) => thincHash(k, meta.seeds[j]).map((h) => h % meta.rows[j]));
  });
}
function pyIsSpaceStr(s) { if (!s) return false; for (const c of s) if (!isSpaceCh(c)) return false; return true; }

/* ------------------------------------------------ number words (num2words English) */
const ONES = ['zero','one','two','three','four','five','six','seven','eight','nine','ten','eleven','twelve','thirteen','fourteen','fifteen','sixteen','seventeen','eighteen','nineteen'];
const TENS = ['','','twenty','thirty','forty','fifty','sixty','seventy','eighty','ninety'];
const SCALES = ['','thousand','million','billion','trillion','quadrillion','quintillion'];
function under100(v) { return v < 20 ? ONES[v] : TENS[Math.floor(v / 10)] + (v % 10 ? '-' + ONES[v % 10] : ''); }
function under1000(v) { const h = Math.floor(v / 100), r = v % 100; if (!h) return under100(r); return ONES[h] + ' hundred' + (r ? ' and ' + under100(r) : ''); }
function cardinal(n) {
  if (n < 0) return 'minus ' + cardinal(-n);
  if (n === 0) return 'zero';
  const groups = []; let scale = 0;
  while (n) { const g = n % 1000; n = Math.floor(n / 1000); if (g) groups.push([g, scale]); scale++; }
  groups.reverse();
  const parts = groups.map(([g, s]) => under1000(g) + (s ? ' ' + SCALES[s] : ''));
  if (parts.length === 1) return parts[0];
  const [g, s] = groups[groups.length - 1];
  return parts.slice(0, -1).join(', ') + (s === 0 && g < 100 ? ' and ' : ', ') + parts[parts.length - 1];
}
function ordinal(n) {
  const c = cardinal(n);
  const sp = c.lastIndexOf(' ');
  const head = sp >= 0 ? c.slice(0, sp + 1) : '';
  const tail = sp >= 0 ? c.slice(sp + 1) : c;
  const hy = tail.lastIndexOf('-');
  const hyP = hy >= 0 ? tail.slice(0, hy + 1) : '';
  const word = hy >= 0 ? tail.slice(hy + 1) : tail;
  const map = { one: 'first', two: 'second', three: 'third', five: 'fifth', eight: 'eighth', nine: 'ninth', twelve: 'twelfth' };
  const last = map[word] || (word.endsWith('y') ? word.slice(0, -1) + 'ieth' : word + 'th');
  return head + hyP + last;
}
function yearWords(n) {
  const high = Math.floor(Math.abs(n) / 100), low = Math.abs(n) % 100;
  if (high === 0 || (high % 10 === 0 && low < 10) || high >= 100) return cardinal(n);
  const tail = low === 0 ? 'hundred' : low < 10 ? 'oh-' + cardinal(low) : cardinal(low);
  return cardinal(high) + ' ' + tail;
}
function decimalWords(s) {
  const dot = s.indexOf('.');
  const whole = dot >= 0 ? s.slice(0, dot) : s;
  let frac = dot >= 0 ? s.slice(dot + 1) : '';
  frac = frac.replace(/0+$/, '');
  const neg = whole.startsWith('-');
  const head = cardinal(neg ? -parseInt(whole.slice(1) || '0', 10) : parseInt(whole || '0', 10));
  return head + (frac ? ' point ' + cp(frac).map((c) => ONES[parseInt(c, 10)]).join(' ') : '');
}
function num2words(x, to = 'cardinal') {
  if (typeof x === 'number' && !Number.isInteger(x)) return decimalWords(String(x));
  return { cardinal, ordinal, year: yearWords }[to](x);
}

/* ------------------------------------------------ guesser output conversion (g2p_en) */
const ARPABET = ['<pad>','<unk>','<s>','</s>','AA0','AA1','AA2','AE0','AE1','AE2','AH0','AH1','AH2','AO0','AO1','AO2','AW0','AW1','AW2','AY0','AY1','AY2','B','CH','D','DH','EH0','EH1','EH2','ER0','ER1','ER2','EY0','EY1','EY2','F','G','HH','IH0','IH1','IH2','IY0','IY1','IY2','JH','K','L','M','N','NG','OW0','OW1','OW2','OY0','OY1','OY2','P','R','S','SH','T','TH','UH0','UH1','UH2','UW','UW0','UW1','UW2','V','W','Y','Z','ZH'];
const VOWEL_IPA = { AA: 'ɑ', AE: 'æ', AO: 'ɔ', AW: 'W', AY: 'I', EH: 'ɛ', EY: 'A', IH: 'ɪ', IY: 'i', OW: 'O', OY: 'Y', UH: 'ʊ' };
const CONS_IPA = { B: 'b', CH: 'ʧ', D: 'd', DH: 'ð', F: 'f', G: 'ɡ', HH: 'h', JH: 'ʤ', K: 'k', L: 'l', M: 'm', N: 'n', NG: 'ŋ', P: 'p', R: 'ɹ', S: 's', SH: 'ʃ', T: 't', TH: 'θ', V: 'v', W: 'w', Y: 'j', Z: 'z', ZH: 'ʒ' };
const stressOf = (p) => (p && /[0-9]$/.test(p)) ? p[p.length - 1] : null;
const isVowelP = (p) => p !== null && p !== undefined && (stressOf(p) !== null || p === 'UW');
function arpabetToMisaki(ps, word) {
  const at = (i) => (i >= 0 && i < ps.length) ? ps[i] : null;
  const out = []; let i = 0;
  while (i < ps.length) {
    const p = ps[i], prev = at(i - 1), nxt = at(i + 1), after = at(i + 2);
    if (p === 'T' && isVowelP(prev) && nxt === 'AH0' && after === 'N' && !isVowelP(at(i + 3))) { out.push('ʔn'); i += 3; continue; }
    if (isVowelP(p)) {
      const s = stressOf(p);
      out.push({ '1': 'ˈ', '2': 'ˌ' }[s] || '');
      const base = p.replace(/[012]+$/, ''), un = (s === '0' || s === null);
      if (base === 'AH') {
        const syl = prev !== null && (((nxt === 'L' && after === null && !isVowelP(prev) && !['L','R','Y','W','SH','ZH','CH','JH'].includes(prev))) ||
          (nxt === 'N' && ['T','D','S','Z'].includes(prev) && !isVowelP(after)));
        out.push(un ? (syl ? 'ᵊ' : 'ə') : 'ʌ');
      } else if (base === 'ER') out.push(un ? 'əɹ' : 'ɜɹ');
      else if (base === 'IH' && un && (((nxt === 'D' && after === null) && ['T','D'].includes(prev)) ||
          ((nxt === 'S' && after === 'T') && i + 3 === ps.length && word.endsWith('est')) ||
          ((nxt === 'Z' && after === null) && ['S','Z','SH','ZH','CH','JH'].includes(prev)))) out.push('ᵻ');
      else out.push(VOWEL_IPA[base] || 'u');
    } else if (p === 'T' && (isVowelP(prev) || prev === 'R') && nxt !== null && stressOf(nxt) === '0') out.push('ɾ');
    else out.push(CONS_IPA[p] || 'ʒ');
    i++;
  }
  return out.join('');
}
async function guessWord(deps, word) {
  const w = foldAccents(word.toLowerCase());
  if (!w || !/^[a-z]+$/.test(w)) return null;
  const letters = cp(w).map((c) => c.codePointAt(0) - 94).concat([2]);
  let h = await deps.g2pEnc(letters);
  const out = []; let last = 2;
  for (let k = 0; k < 20; k++) {
    const r = await deps.g2pDec(last, h); h = r.h;
    let best = 0;
    for (let j = 1; j < r.logits.length; j++) if (r.logits[j] > r.logits[best]) best = j;
    if (best === 3) break;
    if (best > 3) out.push(ARPABET[best]);
    last = best;
  }
  return out.length ? arpabetToMisaki(out, w) : null;
}

/* ------------------------------------------------ misaki G2P */
function newUnderscore(init) {
  return Object.assign({ is_head: null, alias: null, stress: null, currency: null, num_flags: '', prespace: false, rating: null }, init || {});
}
function newMToken(text, tag, whitespace, under) {
  return { text, tag, whitespace, phonemes: null, start_ts: null, end_ts: null, _: newUnderscore(under) };
}
function mergeTokens(tokens, unk = null) {
  const stress = new Set(tokens.map((t) => t._.stress).filter((x) => x !== null && x !== undefined));
  const currency = new Set(tokens.map((t) => t._.currency).filter((x) => x !== null && x !== undefined));
  const rating = new Set(tokens.map((t) => t._.rating));
  let phonemes;
  if (unk === null) phonemes = null;
  else {
    phonemes = '';
    for (const tk of tokens) {
      if (tk._.prespace && phonemes && !isSpaceCh(cp(phonemes).pop()) && tk.phonemes) phonemes += ' ';
      phonemes += (tk.phonemes === null || tk.phonemes === undefined) ? unk : tk.phonemes;
    }
  }
  let bestTag = tokens[0].tag, bestScore = -1;
  for (const tk of tokens) {
    let sc = 0; for (const c of tk.text) sc += (c === c.toLowerCase() ? 1 : 2);
    if (sc > bestScore) { bestScore = sc; bestTag = tk.tag; }
  }
  const numFlags = new Set();
  tokens.forEach((tk) => cp(tk._.num_flags || '').forEach((c) => numFlags.add(c)));
  return {
    text: tokens.slice(0, -1).map((tk) => tk.text + tk.whitespace).join('') + tokens[tokens.length - 1].text,
    tag: bestTag,
    whitespace: tokens[tokens.length - 1].whitespace,
    phonemes,
    start_ts: tokens[0].start_ts, end_ts: tokens[tokens.length - 1].end_ts,
    _: newUnderscore({
      is_head: tokens[0]._.is_head, alias: null,
      stress: stress.size === 1 ? [...stress][0] : null,
      currency: currency.size ? [...currency].sort().pop() : null,
      num_flags: [...numFlags].sort().join(''),
      prespace: tokens[0]._.prespace,
      rating: rating.has(null) || rating.has(undefined) ? null : Math.min(...rating),
    }),
  };
}
const DIPHTHONGS = new Set(cp('AIOQWYʤʧ'));
function stressWeight(ps) { return ps ? cp(ps).reduce((a, c) => a + (DIPHTHONGS.has(c) ? 2 : 1), 0) : 0; }
const SUBTOKEN_REGEX = /^['‘’]+|[\p{Lu}](?=[\p{Lu}][\p{Ll}])|(?:^-)?(?:\p{Nd}?[,.]?\p{Nd})+|[-_]+|['‘’]{2,}|[\p{L}]*?(?:['‘’][\p{L}])*?[\p{Ll}](?=[\p{Lu}])|[\p{L}]+(?:['‘’][\p{L}])*|[^-_\p{L}'‘’\p{Nd}]|['‘’]+$/gu;
function subtokenize(word) { SUBTOKEN_REGEX.lastIndex = 0; return word.match(SUBTOKEN_REGEX) || []; }
const LINK_REGEX = /\[([^\]]+)\]\(([^)]*)\)/g;
const SUBTOKEN_JUNKS = new Set(cp("',-._‘’/"));
const PUNCTS = new Set(cp(';:,.!?—…"“”'));
const NON_QUOTE_PUNCTS = new Set([...PUNCTS].filter((p) => !'"“”'.includes(p)));
const PUNCT_TAGS = new Set(['.', ',', '-LRB-', '-RRB-', '``', '""', "''", ':', '$', '#', 'NFP']);
const PUNCT_TAG_PHONEMES = { '-LRB-': '(', '-RRB-': ')', '``': '“', '""': '”', "''": '”' };
const LEXICON_ORDS = new Set([39, 45, ...Array.from({ length: 26 }, (_, i) => 65 + i), ...Array.from({ length: 26 }, (_, i) => 97 + i)]);
const CONSONANTS = new Set(cp('bdfhjklmnpstvwzðŋɡɹɾʃʒʤʧθ'));
const US_TAUS = new Set(cp('AIOWYiuæɑəɛɪɹʊʌ'));
const CURRENCIES = { '$': ['dollar', 'cent'], '£': ['pound', 'pence'], '€': ['euro', 'cent'] };
const ORDINALS = new Set(['st', 'nd', 'rd', 'th']);
const ADD_SYMBOLS = { '.': 'dot', '/': 'slash' };
const SYMBOLS = { '%': 'percent', '&': 'and', '+': 'plus', '@': 'at' };
const STRESSES = 'ˌˈ', PRIMARY_STRESS = 'ˈ', SECONDARY_STRESS = 'ˌ';
const VOWELS = new Set(cp('AIOQWYaiuæɑɒɔəɛɜɪʊʌᵻ'));
function applyStress(ps, stress) {
  if (ps === null || ps === undefined) return ps;
  const restress = (p0) => {
    const ips = cp(p0).map((c, i) => [i, c]);
    const stresses = {};
    ips.forEach(([i, p], idx) => {
      if (STRESSES.includes(p)) {
        const hit = ips.slice(idx).find(([, v]) => VOWELS.has(v));
        stresses[i] = hit[0];
      }
    });
    for (const i of Object.keys(stresses)) { const j = stresses[i]; const s = ips[Number(i)][1]; ips[Number(i)] = [j - 0.5, s]; }
    ips.sort((x, y) => x[0] - y[0]);
    return ips.map(([, p]) => p).join('');
  };
  if (stress === null || stress === undefined) return ps;
  if (stress < -1) return ps.split(PRIMARY_STRESS).join('').split(SECONDARY_STRESS).join('');
  if (stress === -1 || ((stress === 0 || stress === -0.5) && ps.includes(PRIMARY_STRESS)))
    return ps.split(SECONDARY_STRESS).join('').split(PRIMARY_STRESS).join(SECONDARY_STRESS);
  if ([0, 0.5, 1].includes(stress) && !cp(STRESSES).some((s) => ps.includes(s))) {
    if (!cp(ps).some((v) => VOWELS.has(v))) return ps;
    return restress(SECONDARY_STRESS + ps);
  }
  if (stress >= 1 && !ps.includes(PRIMARY_STRESS) && ps.includes(SECONDARY_STRESS))
    return ps.split(SECONDARY_STRESS).join(PRIMARY_STRESS);
  if (stress > 1 && !cp(STRESSES).some((s) => ps.includes(s))) {
    if (!cp(ps).some((v) => VOWELS.has(v))) return ps;
    return restress(PRIMARY_STRESS + ps);
  }
  return ps;
}

class Lexicon {
  static growDictionary(d) {
    const e = new Map();
    for (const [k, v] of d) {
      if (cplen(k) < 2) continue;
      if (k === k.toLowerCase()) { if (k !== pyCapitalize(k)) e.set(pyCapitalize(k), v); }
      else if (k === pyCapitalize(k.toLowerCase())) e.set(k.toLowerCase(), v);
    }
    for (const [k, v] of d) e.set(k, v);
    return e;
  }
  constructor(lexText) {
    this.british = false;
    this.capStresses = [0.5, 2];
    const lex = { g: new Map(), s: new Map() };
    for (const line of lexText.split('\n')) {
      if (!line) continue;
      const parts = line.split('\t');
      const t = parts[0], w = parts[1], v = parts.slice(2).join('\t');
      lex[t].set(w, v.startsWith('{') ? JSON.parse(v) : v);
    }
    this.golds = Lexicon.growDictionary(lex.g);
    this.silvers = Lexicon.growDictionary(lex.s);
  }
  getNNP(word) {
    const ps = [];
    for (const c of word) if (isAlphaCh(c)) ps.push(this.golds.get(c.toUpperCase()));
    if (ps.some((x) => x === undefined || x === null)) return [null, null];
    let joined = applyStress(ps.join(''), 0);
    const idx = joined.lastIndexOf(SECONDARY_STRESS);
    const parts = idx >= 0 ? [joined.slice(0, idx), joined.slice(idx + SECONDARY_STRESS.length)] : [joined];
    return [parts.join(PRIMARY_STRESS), 3];
  }
  getSpecialCase(word, tag, stress, ctx) {
    if (tag === 'ADD' && word in ADD_SYMBOLS) return this.lookup(ADD_SYMBOLS[word], null, -0.5, ctx);
    if (word in SYMBOLS) return this.lookup(SYMBOLS[word], null, null, ctx);
    if (word.replace(/^\.+|\.+$/g, '').includes('.') && pyIsAlpha(word.split('.').join('')) && Math.max(...word.split('.').map(cplen)) < 3) return this.getNNP(word);
    if (word === 'a' || word === 'A') return [tag === 'DT' ? 'ɐ' : 'ˈA', 4];
    if (['am', 'Am', 'AM'].includes(word)) {
      if (tag && tag.startsWith('NN')) return this.getNNP(word);
      if (ctx.future_vowel === null || word !== 'am' || (stress && stress > 0)) return [this.golds.get('am'), 4];
      return ['ɐm', 4];
    }
    if (['an', 'An', 'AN'].includes(word)) {
      if (word === 'AN' && tag && tag.startsWith('NN')) return this.getNNP(word);
      return ['ɐn', 4];
    }
    if (word === 'I' && tag === 'PRP') return [SECONDARY_STRESS + 'I', 4];
    if (['by', 'By', 'BY'].includes(word) && Lexicon.getParentTag(tag) === 'ADV') return ['bˈI', 4];
    if (['to', 'To'].includes(word) || (word === 'TO' && ['TO', 'IN'].includes(tag)))
      return [ctx.future_vowel === null ? this.golds.get('to') : ctx.future_vowel ? 'tʊ' : 'tə', 4];
    if (['in', 'In'].includes(word) || (word === 'IN' && tag !== 'NNP')) {
      const st = (ctx.future_vowel === null || tag !== 'IN') ? PRIMARY_STRESS : '';
      return [st + 'ɪn', 4];
    }
    if (['the', 'The'].includes(word) || (word === 'THE' && tag === 'DT')) return [ctx.future_vowel === true ? 'ði' : 'ðə', 4];
    if (tag === 'IN' && /^vs\.?$/i.test(word)) return this.lookup('versus', null, null, ctx);
    if (['used', 'Used', 'USED'].includes(word)) {
      if (['VBD', 'JJ'].includes(tag) && ctx.future_to) return [this.golds.get('used')['VBD'], 4];
      return [this.golds.get('used')['DEFAULT'], 4];
    }
    return [null, null];
  }
  static getParentTag(tag) {
    if (tag === null || tag === undefined) return tag;
    if (tag.startsWith('VB')) return 'VERB';
    if (tag.startsWith('NN')) return 'NOUN';
    if (tag.startsWith('ADV') || tag.startsWith('RB')) return 'ADV';
    if (tag.startsWith('ADJ') || tag.startsWith('JJ')) return 'ADJ';
    return tag;
  }
  isKnown(word, tag) {
    if (this.golds.has(word) || word in SYMBOLS || this.silvers.has(word)) return true;
    if (!pyIsAlpha(word) || !cp(word).every((c) => LEXICON_ORDS.has(c.codePointAt(0)))) return false;
    if (cplen(word) === 1) return true;
    if (word === word.toUpperCase() && this.golds.has(word.toLowerCase())) return true;
    const rest = cp(word).slice(1).join('');
    return rest === rest.toUpperCase();
  }
  lookup(word, tag, stress, ctx) {
    let isNNP = null;
    if (word === word.toUpperCase() && !this.golds.has(word)) { word = word.toLowerCase(); isNNP = tag === 'NNP'; }
    let ps = this.golds.get(word), rating = 4;
    if ((ps === undefined || ps === null) && !isNNP) { ps = this.silvers.get(word); rating = 3; }
    if (ps !== null && typeof ps === 'object') {
      if (ctx && ctx.future_vowel === null && 'None' in ps) tag = 'None';
      else if (!(tag in ps)) tag = Lexicon.getParentTag(tag);
      ps = (tag in ps) ? ps[tag] : ps['DEFAULT'];
    }
    if (ps === undefined || ps === null || (isNNP && !(typeof ps === 'string' && ps.includes(PRIMARY_STRESS)))) {
      const [p2, r2] = this.getNNP(word);
      if (p2 !== null) return [p2, r2];
      if (ps === undefined) ps = null;
    }
    return [applyStress(ps, stress), rating];
  }
  _s(stem) {
    if (!stem) return null;
    const last = cp(stem).pop();
    if ('ptkfθ'.includes(last)) return stem + 's';
    if ('szʃʒʧʤ'.includes(last)) return stem + (this.british ? 'ɪ' : 'ᵻ') + 'z';
    return stem + 'z';
  }
  stemS(word, tag, stress, ctx) {
    if (cplen(word) < 3 || !word.endsWith('s')) return [null, null];
    let stem;
    if (!word.endsWith('ss') && this.isKnown(word.slice(0, -1), tag)) stem = word.slice(0, -1);
    else if ((word.endsWith("'s") || (cplen(word) > 4 && word.endsWith('es') && !word.endsWith('ies'))) && this.isKnown(word.slice(0, -2), tag)) stem = word.slice(0, -2);
    else if (cplen(word) > 4 && word.endsWith('ies') && this.isKnown(word.slice(0, -3) + 'y', tag)) stem = word.slice(0, -3) + 'y';
    else return [null, null];
    const [ps, rating] = this.lookup(stem, tag, stress, ctx);
    return [this._s(ps), rating];
  }
  _ed(stem) {
    if (!stem) return null;
    const a = cp(stem), last = a[a.length - 1];
    if ('pkfθʃsʧ'.includes(last)) return stem + 't';
    if (last === 'd') return stem + (this.british ? 'ɪ' : 'ᵻ') + 'd';
    if (last !== 't') return stem + 'd';
    if (this.british || a.length < 2) return stem + 'ɪd';
    if (US_TAUS.has(a[a.length - 2])) return a.slice(0, -1).join('') + 'ɾᵻd';
    return stem + 'ᵻd';
  }
  stemEd(word, tag, stress, ctx) {
    if (cplen(word) < 4 || !word.endsWith('d')) return [null, null];
    let stem;
    if (!word.endsWith('dd') && this.isKnown(word.slice(0, -1), tag)) stem = word.slice(0, -1);
    else if (cplen(word) > 4 && word.endsWith('ed') && !word.endsWith('eed') && this.isKnown(word.slice(0, -2), tag)) stem = word.slice(0, -2);
    else return [null, null];
    const [ps, rating] = this.lookup(stem, tag, stress, ctx);
    return [this._ed(ps), rating];
  }
  _ing(stem) {
    if (!stem) return null;
    const a = cp(stem);
    if (this.british) { if ('əː'.includes(a[a.length - 1])) return null; }
    else if (a.length > 1 && a[a.length - 1] === 't' && US_TAUS.has(a[a.length - 2])) return a.slice(0, -1).join('') + 'ɾɪŋ';
    return stem + 'ɪŋ';
  }
  stemIng(word, tag, stress, ctx) {
    if (cplen(word) < 5 || !word.endsWith('ing')) return [null, null];
    let stem;
    if (cplen(word) > 5 && this.isKnown(word.slice(0, -3), tag)) stem = word.slice(0, -3);
    else if (this.isKnown(word.slice(0, -3) + 'e', tag)) stem = word.slice(0, -3) + 'e';
    else if (cplen(word) > 5 && /([bcdgklmnprstvxz])\1ing$|cking$/.test(word) && this.isKnown(word.slice(0, -4), tag)) stem = word.slice(0, -4);
    else return [null, null];
    const [ps, rating] = this.lookup(stem, tag, stress, ctx);
    return [this._ing(ps), rating];
  }
  getWord(word, tag, stress, ctx) {
    let [ps, rating] = this.getSpecialCase(word, tag, stress, ctx);
    if (ps !== null && ps !== undefined) return [ps, rating];
    const wl = word.toLowerCase();
    const rest = cp(word).slice(1).join('');
    if (cplen(word) > 1 && pyIsAlpha(word.split("'").join('')) && word !== word.toLowerCase() &&
        (tag !== 'NNP' || cplen(word) > 7) && !this.golds.has(word) && !this.silvers.has(word) &&
        (word === word.toUpperCase() || rest === rest.toLowerCase()) &&
        (this.golds.has(wl) || this.silvers.has(wl) ||
          [this.stemS, this.stemEd, this.stemIng].some((fn) => fn.call(this, wl, tag, stress, ctx)[0]))) {
      word = wl;
    }
    if (this.isKnown(word, tag)) return this.lookup(word, tag, stress, ctx);
    if (word.endsWith("s'") && this.isKnown(word.slice(0, -2) + "'s", tag)) return this.lookup(word.slice(0, -2) + "'s", tag, stress, ctx);
    if (word.endsWith("'") && this.isKnown(word.slice(0, -1), tag)) return this.lookup(word.slice(0, -1), tag, stress, ctx);
    [ps, rating] = this.stemS(word, tag, stress, ctx);
    if (ps !== null) return [ps, rating];
    [ps, rating] = this.stemEd(word, tag, stress, ctx);
    if (ps !== null) return [ps, rating];
    [ps, rating] = this.stemIng(word, tag, stress === null ? 0.5 : stress, ctx);
    if (ps !== null) return [ps, rating];
    return [null, null];
  }
  static isCurrency(word) {
    if (!word.includes('.')) return true;
    if (word.split('.').length - 1 > 1) return false;
    const cents = word.split('.')[1];
    return cplen(cents) < 3; // Python original: len(cents) < 3 or set(cents) == {0} (always False)
  }
  getNumber(word, currency, isHead, numFlags) {
    const m = /[a-z']+$/.exec(word);
    const suffix = m ? m[0] : null;
    if (suffix) word = word.slice(0, word.length - suffix.length);
    const result = [];
    if (word.startsWith('-')) { result.push(this.lookup('minus', null, null, null)); word = word.slice(1); }
    const extendNum = (num, first = true, escape = false) => {
      const splits = (escape ? String(num) : num2words(parseInt(num, 10))).split(/[^a-z]+/).filter((x) => x !== '' || true);
      const parts = (escape ? String(num) : num2words(parseInt(num, 10))).split(/[^a-z]+/);
      parts.forEach((w, i) => {
        if (w !== 'and' || numFlags.includes('&')) {
          if (first && i === 0 && parts.length > 1 && w === 'one' && numFlags.includes('a')) result.push(['ə', 4]);
          else result.push(this.lookup(w, null, w === 'point' ? -2 : null, null));
        } else if (w === 'and' && numFlags.includes('n') && result.length) {
          result[result.length - 1] = [result[result.length - 1][0] + 'ən', result[result.length - 1][1]];
        }
      });
    };
    if (isDigitStr(word) && ORDINALS.has(suffix)) extendNum(num2words(parseInt(word, 10), 'ordinal'), true, true);
    else if (!result.length && cplen(word) === 4 && !(currency in CURRENCIES) && isDigitStr(word)) extendNum(num2words(parseInt(word, 10), 'year'), true, true);
    else if (!isHead && !word.includes('.')) {
      const num = word.split(',').join('');
      if (num[0] === '0' || cplen(num) > 3) cp(num).forEach((n) => extendNum(n, false));
      else if (cplen(num) === 3 && !num.endsWith('00')) {
        extendNum(num[0]);
        if (num[1] === '0') { result.push(this.lookup('O', null, -2, null)); extendNum(num[2], false); }
        else extendNum(num.slice(1), false);
      } else extendNum(num);
    } else if (word.split('.').length - 1 > 1 || !isHead) {
      let first = true;
      for (const num of word.split(',').join('').split('.')) {
        if (!num) { /* pass */ }
        else if (num[0] === '0' || (cplen(num) !== 2 && cp(num).slice(1).some((n) => n !== '0'))) cp(num).forEach((n) => extendNum(n, false));
        else extendNum(num, first);
        first = false;
      }
    } else if (currency in CURRENCIES && Lexicon.isCurrency(word)) {
      let pairs = word.split(',').join('').split('.').map((num, i) => [num ? parseInt(num, 10) : 0, CURRENCIES[currency][i]]);
      if (pairs.length > 1) {
        if (pairs[1][0] === 0) pairs = pairs.slice(0, 1);
        else if (pairs[0][0] === 0) pairs = pairs.slice(1);
      }
      pairs.forEach(([num, unit], i) => {
        if (i > 0) result.push(this.lookup('and', null, null, null));
        extendNum(num, i === 0);
        result.push(Math.abs(num) !== 1 && unit !== 'pence' ? this.stemS(unit + 's', null, null, null) : this.lookup(unit, null, null, null));
      });
    } else {
      let w2;
      if (isDigitStr(word)) w2 = num2words(parseInt(word, 10), 'cardinal');
      else if (!word.includes('.')) w2 = num2words(parseInt(word.split(',').join(''), 10), ORDINALS.has(suffix) ? 'ordinal' : 'cardinal');
      else {
        w2 = word.split(',').join('');
        if (w2[0] === '.') w2 = 'point ' + cp(w2.slice(1)).map((n) => num2words(parseInt(n, 10))).join(' ');
        else w2 = num2words(parseFloat(w2));
      }
      extendNum(w2, true, true);
    }
    if (!result.length) return [null, null];
    let ps = result.map(([p]) => p).join(' ');
    const rating = Math.min(...result.map(([, r]) => r));
    if (suffix === 's' || suffix === "'s") return [this._s(ps), rating];
    if (suffix === 'ed' || suffix === "'d") return [this._ed(ps), rating];
    if (suffix === 'ing') return [this._ing(ps), rating];
    return [ps, rating];
  }
  appendCurrency(ps, currency) {
    if (!currency) return ps;
    const cur = CURRENCIES[currency];
    const word = cur ? this.stemS(cur[0] + 's', null, null, null)[0] : null;
    return word ? ps + ' ' + word : ps;
  }
  static numericIfNeeded(c) {
    if (!isDigitCh(c)) return c;
    if (/^[0-9]$/.test(c)) return c;
    const zeros = [0x660, 0x6F0, 0x7C0, 0x966, 0x9E6, 0xA66, 0xAE6, 0xB66, 0xBE6, 0xC66, 0xCE6, 0xD66, 0xDE6, 0xE50, 0xED0, 0xF20, 0x1040, 0x1090, 0x17E0, 0x1810, 0x1946, 0x19D0, 0x1A80, 0x1A90, 0x1B50, 0x1BB0, 0x1C40, 0x1C50, 0xA620, 0xA8D0, 0xA900, 0xA9D0, 0xA9F0, 0xAA50, 0xABF0, 0xFF10];
    const cpv = c.codePointAt(0);
    for (const z of zeros) if (cpv >= z && cpv <= z + 9) return String(cpv - z);
    return c;
  }
  static isNumber(word, isHead) {
    if (cp(word).every((c) => !isDigitStr(c))) return false;
    let w = word;
    for (const s of ['ing', "'d", 'ed', "'s", ...ORDINALS, 's']) {
      if (w.endsWith(s)) { w = w.slice(0, w.length - s.length); break; }
    }
    return cp(w).every((c, i) => isDigitStr(c) || c === ',' || c === '.' || (isHead && i === 0 && c === '-'));
  }
  call(tk, ctx) {
    let word = (tk._.alias === null ? tk.text : tk._.alias).split('‘').join("'").split('’').join("'");
    word = word.normalize('NFKC');
    word = cp(word).map((c) => Lexicon.numericIfNeeded(c)).join('');
    const stress = word === word.toLowerCase() ? null : this.capStresses[word === word.toUpperCase() ? 1 : 0];
    let [ps, rating] = this.getWord(word, tk.tag, stress, ctx);
    if (ps !== null && ps !== undefined) return [applyStress(this.appendCurrency(ps, tk._.currency), tk._.stress), rating];
    if (Lexicon.isNumber(word, tk._.is_head)) {
      [ps, rating] = this.getNumber(word, tk._.currency, tk._.is_head, tk._.num_flags);
      return [applyStress(ps, tk._.stress), rating];
    }
    if (!cp(word).every((c) => LEXICON_ORDS.has(c.codePointAt(0)))) return [null, null];
    return [null, null];
  }
}

function alignIdx(x, y) {
  const owner = [];
  x.forEach((t, k) => { for (let i = 0; i < cplen(t); i++) owner.push(k); });
  const out = []; let pos = 0;
  for (const t of y) { out.push(pos < owner.length ? owner[pos] : -1); pos += cplen(t); }
  return out;
}
class G2P {
  constructor(deps, lexicon, fallback) {
    this.deps = deps; this.lexicon = lexicon; this.fallback = fallback; this.unk = '';
    this.tokenizer = deps.tokenizer;
  }
  static preprocess(text) {
    let result = '';
    const tokens = [], features = {};
    let lastEnd = 0;
    text = text.replace(/^[\s\u001c-\u001f\u0085]+/, '');
    LINK_REGEX.lastIndex = 0;
    let m;
    const u16 = (s, cpIdx) => cp(s).slice(0, cpIdx).join('').length;
    while ((m = LINK_REGEX.exec(text)) !== null) {
      result += text.slice(lastEnd, m.index);
      tokens.push(...text.slice(lastEnd, m.index).split(/\s+/).filter((x) => x !== ''));
      let f = m[2];
      const ftest = (f[0] === '-' || f[0] === '+') ? f.slice(1) : f;
      if (isDigitStr(ftest) && ftest !== '') f = parseInt(f, 10);
      else if (f === '0.5' || f === '+0.5') f = 0.5;
      else if (f === '-0.5') f = -0.5;
      else if (cplen(f) > 1 && f[0] === '/' && f.endsWith('/')) f = '/' + f.slice(1).replace(/\/+$/, '');
      else if (cplen(f) > 1 && f[0] === '#' && f.endsWith('#')) f = '#' + f.slice(1).replace(/#+$/, '');
      else f = null;
      if (f !== null) features[tokens.length] = f;
      result += m[1];
      tokens.push(m[1]);
      lastEnd = m.index + m[0].length;
    }
    if (lastEnd < text.length) {
      result += text.slice(lastEnd);
      tokens.push(...text.slice(lastEnd).split(/\s+/).filter((x) => x !== ''));
    }
    return [result, tokens, features];
  }
  async tokenize(text, tokens, features) {
    const doc = this.tokenizer.tokenize(text);
    const tags = doc.length ? await this.deps.tagger(doc) : [];
    const mutable = doc.map((tk, i) => newMToken(tk.text, tags[i], tk.whitespace, { is_head: true, num_flags: '', prespace: false }));
    if (!Object.keys(features).length) return mutable;
    const y2x = alignIdx(tokens, mutable.map((tk) => tk.text));
    for (const [k, v] of Object.entries(features)) {
      const js = [];
      y2x.forEach((val, j) => { if (val === Number(k)) js.push(j); });
      js.forEach((j, i) => {
        if (j >= mutable.length) return;
        if (typeof v !== 'string') mutable[j]._.stress = v;
        else if (v.startsWith('/')) {
          mutable[j]._.is_head = i === 0;
          mutable[j].phonemes = i === 0 ? v.replace(/^\/+/, '') : '';
          mutable[j]._.rating = 5;
        } else if (v.startsWith('#')) mutable[j]._.num_flags = v.replace(/^#+/, '');
      });
    }
    return mutable;
  }
  foldLeft(tokens) {
    const result = [];
    for (let tk of tokens) {
      if (result.length && !tk._.is_head) tk = mergeTokens([result.pop(), tk], this.unk);
      result.push(tk);
    }
    return result;
  }
  static retokenize(tokens) {
    const words = [];
    let currency = null;
    tokens.forEach((token, i) => {
      let tks;
      if (token._.alias === null && token.phonemes === null) {
        tks = subtokenize(token.text).map((t) => newMToken(t, token.tag, '', { is_head: true, num_flags: token._.num_flags, stress: token._.stress, prespace: false }));
        if (!tks.length) tks = [token];
      } else tks = [token];
      tks[tks.length - 1].whitespace = token.whitespace;
      tks.forEach((tk, j) => {
        if (tk._.alias !== null || tk.phonemes !== null) { /* pass */ }
        else if (tk.tag === '$' && tk.text in CURRENCIES) { currency = tk.text; tk.phonemes = ''; tk._.rating = 4; }
        else if (tk.tag === ':' && (tk.text === '-' || tk.text === '–')) { tk.phonemes = '—'; tk._.rating = 3; }
        else if (PUNCT_TAGS.has(tk.tag) && !cp(tk.text).every((c) => { const l = c.toLowerCase(); return l >= 'a' && l <= 'z' && cplen(l) === 1; })) {
          tk.phonemes = PUNCT_TAG_PHONEMES[tk.tag] !== undefined ? PUNCT_TAG_PHONEMES[tk.tag] : cp(tk.text).filter((c) => PUNCTS.has(c)).join('');
          tk._.rating = 4;
        }
        else if (currency !== null) {
          if (tk.tag !== 'CD') currency = null;
          else if (j + 1 === tks.length && (i + 1 === tokens.length || tokens[i + 1].tag !== 'CD')) tk._.currency = currency;
        }
        else if (j > 0 && j < tks.length - 1 && tk.text === '2' && pyIsAlpha(cp(tks[j - 1].text).pop() + cp(tks[j + 1].text)[0])) tk._.alias = 'to';
        if (tk._.alias !== null || tk.phonemes !== null) words.push(tk);
        else if (words.length && Array.isArray(words[words.length - 1]) && !words[words.length - 1][words[words.length - 1].length - 1].whitespace) {
          tk._.is_head = false;
          words[words.length - 1].push(tk);
        } else words.push(tk.whitespace ? tk : [tk]);
      });
    });
    return words.map((w) => (Array.isArray(w) && w.length === 1) ? w[0] : w);
  }
  static tokenContext(ctx, ps, token) {
    let vowel = ctx.future_vowel;
    if (ps) {
      for (const c of ps) {
        if (VOWELS.has(c) || CONSONANTS.has(c) || NON_QUOTE_PUNCTS.has(c)) {
          vowel = NON_QUOTE_PUNCTS.has(c) ? null : VOWELS.has(c);
          break;
        }
      }
    }
    const futureTo = token.text === 'to' || token.text === 'To' || (token.text === 'TO' && (token.tag === 'TO' || token.tag === 'IN'));
    return { future_vowel: vowel, future_to: futureTo };
  }
  static resolveTokens(tokens) {
    const text = tokens.slice(0, -1).map((tk) => tk.text + tk.whitespace).join('') + tokens[tokens.length - 1].text;
    const kinds = new Set();
    for (const c of text) if (!SUBTOKEN_JUNKS.has(c)) kinds.add(isAlphaCh(c) ? 0 : isDigitStr(c) ? 1 : 2);
    const prespace = text.includes(' ') || text.includes('/') || kinds.size > 1;
    tokens.forEach((tk, i) => {
      if (tk.phonemes === null) {
        if (i === tokens.length - 1 && NON_QUOTE_PUNCTS.has(tk.text)) { tk.phonemes = tk.text; tk._.rating = 3; }
        else if (cp(tk.text).every((c) => SUBTOKEN_JUNKS.has(c))) { tk.phonemes = ''; tk._.rating = 3; }
      } else if (i > 0) tk._.prespace = prespace;
    });
    if (prespace) return;
    const indices = [];
    tokens.forEach((tk, i) => { if (tk.phonemes) indices.push([tk.phonemes.includes(PRIMARY_STRESS), stressWeight(tk.phonemes), i]); });
    if (indices.length === 2 && cplen(tokens[indices[0][2]].text) === 1) {
      const i = indices[1][2];
      tokens[i].phonemes = applyStress(tokens[i].phonemes, -0.5);
      return;
    }
    if (indices.length < 2 || indices.reduce((a, [b]) => a + (b ? 1 : 0), 0) <= Math.floor((indices.length + 1) / 2)) return;
    const sorted = indices.slice().sort((x, y) => (x[0] === y[0] ? (x[1] - y[1] || x[2] - y[2]) : x[0] ? 1 : -1));
    sorted.slice(0, Math.floor(indices.length / 2)).forEach(([, , i]) => { tokens[i].phonemes = applyStress(tokens[i].phonemes, -0.5); });
  }
  async call(text, preprocess = true) {
    let tokens, features;
    if (preprocess === true) [text, tokens, features] = G2P.preprocess(text);
    else if (preprocess) [text, tokens, features] = preprocess(text);
    else { tokens = []; features = {}; }
    tokens = await this.tokenize(text, tokens, features);
    tokens = this.foldLeft(tokens);
    tokens = G2P.retokenize(tokens);
    let ctx = { future_vowel: null, future_to: false };
    for (let idx = tokens.length - 1; idx >= 0; idx--) {
      const w = tokens[idx];
      if (!Array.isArray(w)) {
        if (w.phonemes === null) { const [p, r] = this.lexicon.call(w, ctx); w.phonemes = p; w._.rating = r; }
        if (w.phonemes === null && this.fallback) { const [p, r] = await this.fallback(w); w.phonemes = p; w._.rating = r; }
        ctx = G2P.tokenContext(ctx, w.phonemes, w);
        continue;
      }
      let left = 0, right = w.length, shouldFallback = false;
      while (left < right) {
        let tk;
        if (w.slice(left, right).some((t) => t._.alias !== null || t.phonemes !== null)) tk = null;
        else tk = mergeTokens(w.slice(left, right));
        const [ps, rating] = tk === null ? [null, null] : this.lexicon.call(tk, ctx);
        if (ps !== null && ps !== undefined) {
          w[left].phonemes = ps; w[left]._.rating = rating;
          for (let x = left + 1; x < right; x++) { w[x].phonemes = ''; w[x].rating = rating; }
          ctx = G2P.tokenContext(ctx, ps, tk);
          right = left; left = 0;
        } else if (left + 1 < right) left++;
        else {
          right--;
          tk = w[right];
          if (tk.phonemes === null) {
            if (cp(tk.text).every((c) => SUBTOKEN_JUNKS.has(c))) { tk.phonemes = ''; tk._.rating = 3; }
            else if (this.fallback) { shouldFallback = true; break; }
          }
          left = 0;
        }
      }
      if (shouldFallback) {
        const tk = mergeTokens(w);
        const [p, r] = await this.fallback(tk);
        w[0].phonemes = p; w[0]._.rating = r;
        for (let j = 1; j < w.length; j++) { w[j].phonemes = ''; w[j]._.rating = w[0]._.rating; }
      } else G2P.resolveTokens(w);
    }
    tokens = tokens.map((tk) => Array.isArray(tk) ? mergeTokens(tk, this.unk) : tk);
    for (const tk of tokens) if (tk.phonemes) tk.phonemes = tk.phonemes.split('ɾ').join('T').split('ʔ').join('t');
    const result = tokens.map((tk) => (tk.phonemes === null ? this.unk : tk.phonemes) + tk.whitespace).join('');
    return [result, tokens];
  }
}

/* ------------------------------------------------ chunking + model input */
function tokensToPs(tokens) { return tokens.map((t) => t.phonemes + (t.whitespace ? ' ' : '')).join('').trim(); }
function waterfallLast(tokens, nextCount) {
  const waterfall = ['!.?…', ':;', ',—'], bumps = new Set([')', '”']);
  for (const w of waterfall) {
    let z = -1;
    for (let i = tokens.length - 1; i >= 0; i--) if (cp(w).includes(tokens[i].phonemes)) { z = i; break; }
    if (z < 0) continue;
    z += 1;
    if (z < tokens.length && bumps.has(tokens[z].phonemes)) z += 1;
    if (nextCount - cplen(tokensToPs(tokens.slice(0, z))) <= 510) return z;
  }
  return tokens.length;
}
function enTokenize(tokens) {
  const out = [];
  let tks = [], pcount = 0;
  for (const t of tokens) {
    t.phonemes = t.phonemes === null ? '' : t.phonemes;
    let nextPs = t.phonemes + (t.whitespace ? ' ' : '');
    const nextPcount = pcount + cplen(nextPs.replace(/\s+$/, ''));
    if (nextPcount > 510) {
      const z = waterfallLast(tks, nextPcount);
      out.push({ graphemes: tks.slice(0, z).map((x) => x.text + x.whitespace).join('').trim(), phonemes: tokensToPs(tks.slice(0, z)), tokens: tks.slice(0, z) });
      tks = tks.slice(z);
      pcount = cplen(tokensToPs(tks));
      if (!tks.length) nextPs = nextPs.replace(/^\s+/, '');
    }
    tks.push(t);
    pcount += cplen(nextPs);
  }
  if (tks.length) out.push({ graphemes: tks.map((x) => x.text + x.whitespace).join('').trim(), phonemes: tokensToPs(tks), tokens: tks });
  return out;
}
const CONTRACTION_ENDS = { s: '', ll: 'l', d: 'd', ve: 'v', re: 'ɹ', t: 't', m: 'm' };
const SYMBOL_WORDS = { '+': 'plus', '°': 'degrees', '%': 'percent', '&': 'and', '=': 'equals', '@': 'at', '/': 'slash' };
const RUNS_RE = /[\p{L}\p{M}]+(?:['’][\p{L}\p{M}]+)*|\p{Nd}+|[\s\u001c-\u001f\u0085]+|./gsu;
const CAMEL_RE = /(?<=[a-z])(?=[A-Z])/;
const APOSTROPHE_PREFIX = { o: 'O', d: 'd', l: 'l' };
function possessive(ps, spelling) {
  if (!ps) return ps;
  return ps + (/(s|x|z|sh|ch)$/i.test(spelling) ? 'ᵻz' : 'z');
}
function modelInput(chunk, vocab, tagset) {
  if (!chunk.phonemes) return null;
  const ids = [0];
  for (const ch of chunk.phonemes) { const i = vocab[ch]; if (i !== undefined) ids.push(i); }
  ids.push(0);
  const tags = [0];
  for (const t of chunk.tokens || []) {
    const n = cp(t.phonemes || '').filter((ch) => ch in vocab).length;
    const tv = tagset[t.tag || '<none>'] !== undefined ? tagset[t.tag || '<none>'] : 0;
    for (let i = 0; i < n; i++) tags.push(tv);
    if (t.whitespace) tags.push(tagset['<sp>']);
  }
  while (tags.length > 1 && tags[tags.length - 1] === tagset['<sp>']) tags.pop();
  tags.push(0);
  return [ids, tags.length === ids.length ? tags : new Array(ids.length).fill(0)];
}
class Frontend {
  constructor(deps, lexicon, table) {
    this.deps = deps;
    const word = async (w0) => {
      let w = w0.split('’').join("'").replace(/^'+|'+$/g, '');
      const parts = w.split(CAMEL_RE).filter((x) => x);
      if (parts.length > 1) {
        const got = [];
        for (const x of parts) got.push(await word(x));
        if (parts[0] === 'Mc') got[0] = [(['k', 'ɡ'].includes(cp(got[1][0] || '')[0]) ? 'mə' : 'mək'), true];
        return [got.map(([p]) => p).filter(Boolean).join(' '), got.every(([, ok]) => ok)];
      }
      for (const k of [w.toLowerCase(), foldAccents(w.toLowerCase())]) {
        if (table.has(k)) return [table.get(k), true];
      }
      const ap = w.lastIndexOf("'");
      if (ap > 0) {
        const head = w.slice(0, ap), tail = w.slice(ap + 1);
        if (tail.toLowerCase() in CONTRACTION_ENDS) {
          const [ps, ok] = await word(head);
          return [tail.toLowerCase() === 's' ? possessive(ps, head) : ps + CONTRACTION_ENDS[tail.toLowerCase()], ok];
        }
      }
      if (w.includes("'")) {
        const fi = w.indexOf("'");
        const first = w.slice(0, fi), rest = w.slice(fi + 1);
        const got = await word(rest);
        const lead = APOSTROPHE_PREFIX[first.toLowerCase()];
        if (lead === undefined) { const got0 = await word(first); return [got0[0] + got[0], got0[1] && got[1]]; }
        return [lead + got[0], got[1]];
      }
      return [await guessWord(deps, w.split('æ').join('ae').split('œ').join('oe').split('Æ').join('Ae').split('Œ').join('Oe')), false];
    };
    const number = async (d) => {
      if (table.has(d)) return [table.get(d), true];
      const [ps] = await this.g2p.call(cardinal(parseInt(d, 10)));
      return [ps, false];
    };
    const fallback = async (tk) => {
      if (table.has(tk.text.toLowerCase()) && !CAMEL_RE.test(tk.text)) return [table.get(tk.text.toLowerCase()), 2];
      RUNS_RE.lastIndex = 0;
      const runs = tk.text.match(RUNS_RE) || [];
      const kind = (r) => isAlphaCh(cp(r)[0]) ? 'L' : isDigitCh(cp(r)[0]) ? 'D' : isSpaceCh(cp(r)[0]) ? ' ' : r;
      let out = '', exact = true;
      for (let i = 0; i < runs.length; i++) {
        const r = runs[i], k = kind(r), prev = i ? kind(runs[i - 1]) : '', nxt = i + 1 < runs.length ? kind(runs[i + 1]) : '';
        if (k === 'L' || k === 'D') {
          const [ps, ok] = k === 'L' ? await word(r) : await number(r);
          exact = exact && ok;
          if (ps) out += (out && (prev === 'L' || prev === 'D') && prev !== k ? ' ' : '') + ps;
        } else if (k === '-') {
          out += (prev === 'D' && nxt === 'D') ? ' ' + (await word('dash'))[0] + ' ' : (prev === 'L' && nxt === 'L' ? '' : ' ');
        } else if (k === '–') out += ' ';
        else if (PUNCTS.has(k)) out += k;
        else if (k in SYMBOL_WORDS) out += ' ' + (await word(SYMBOL_WORDS[k]))[0] + ' ';
        else if (k === ' ') out += ' ';
      }
      out = out.replace(/ +/g, ' ').trim();
      return [out || null, exact ? 2 : 1];
    };
    this.g2p = new G2P(deps, lexicon, fallback);
  }
  async chunks(text) {
    const out = [];
    for (const graphemes of pyStrip(text).split(/\n+/)) {
      if (!pyStrip(graphemes)) continue;
      const [, tokens] = await this.g2p.call(graphemes);
      for (const ch of enTokenize(tokens)) {
        if (!ch.phonemes) continue;
        ch.phonemes = cp(ch.phonemes).slice(0, 510).join('');
        out.push(ch);
      }
    }
    return out;
  }
}

/* ------------------------------------------------ pure-JS tagger + guesser (safetensors weights) */
function parseSafetensors(input) {
  const buf = input instanceof Uint8Array ? input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength) : input;
  const dv = new DataView(buf);
  const hlen = Number(dv.getBigUint64(0, true));
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 8, hlen)));
  const base = 8 + hlen;
  const out = {};
  for (const [k, v] of Object.entries(header)) {
    if (k === '__metadata__') continue;
    const [a, b] = v.data_offsets;
    out[k] = { shape: v.shape, data: new Float32Array(buf.slice(base + a, base + b)) };
  }
  return out;
}
function maxout(X, n, W, b) {
  const [nO, nP, nI] = W.shape;
  const out = new Float32Array(n * nO);
  for (let i = 0; i < n; i++) {
    for (let o = 0; o < nO; o++) {
      let best = -Infinity;
      for (let p = 0; p < nP; p++) {
        let acc = b.data[o * nP + p];
        const wOff = (o * nP + p) * nI, xOff = i * nI;
        for (let j = 0; j < nI; j++) acc += X[xOff + j] * W.data[wOff + j];
        if (acc > best) best = acc;
      }
      out[i * nO + o] = best;
    }
  }
  return out;
}
function layernorm(X, n, width, G, b) {
  const out = new Float32Array(X.length);
  for (let i = 0; i < n; i++) {
    let mu = 0;
    for (let j = 0; j < width; j++) mu += X[i * width + j];
    mu /= width;
    let va = 0;
    for (let j = 0; j < width; j++) { const d = X[i * width + j] - mu; va += d * d; }
    va = va / width + 1e-8;
    const inv = Math.pow(va, -0.5);
    for (let j = 0; j < width; j++) out[i * width + j] = (X[i * width + j] - mu) * inv * G.data[j] + b.data[j];
  }
  return out;
}
function taggerRun(tok, meta, T, tokens) {
  if (!tokens.length) return [];
  const rows = taggerRows(tok, meta, tokens);
  const n = tokens.length, width = meta.width, embWidth = width * meta.attrs.length;
  let X = new Float32Array(n * embWidth);
  meta.attrs.forEach((a, j) => {
    const E = T['embed.' + a + '.E'].data;
    for (let i = 0; i < n; i++) {
      for (const r of rows[i][j]) {
        const off = r * width;
        for (let k = 0; k < width; k++) X[i * embWidth + j * width + k] += E[off + k];
      }
    }
  });
  X = layernorm(maxout(X, n, T['proj.W'], T['proj.b']), n, width, T['proj.ln.G'], T['proj.ln.b']);
  const pad = meta.pad, N = n + 2 * pad;
  let P = new Float32Array(N * width);
  P.set(X, pad * width);
  for (let layer = 0; layer < meta.depth; layer++) {
    const win = new Float32Array(N * width * 3);
    for (let i = 0; i < N; i++) {
      const prev = i > 0 ? (i - 1) * width : -1, cur = i * width, nxt = i < N - 1 ? (i + 1) * width : -1;
      if (prev >= 0) win.set(P.subarray(prev, prev + width), i * width * 3);
      win.set(P.subarray(cur, cur + width), i * width * 3 + width);
      if (nxt >= 0) win.set(P.subarray(nxt, nxt + width), i * width * 3 + width * 2);
    }
    const enc = layernorm(maxout(win, N, T['enc.' + layer + '.W'], T['enc.' + layer + '.b']), N, width, T['enc.' + layer + '.ln.G'], T['enc.' + layer + '.ln.b']);
    for (let i = 0; i < P.length; i++) P[i] += enc[i];
  }
  const W = T['tagger.W'], b = T['tagger.b'];
  const nL = meta.labels.length;
  const out = [];
  for (let i = 0; i < n; i++) {
    let best = 0, bestV = -Infinity;
    for (let o = 0; o < nL; o++) {
      let acc = b.data[o];
      const wOff = o * width, xOff = (i + pad) * width;
      for (let j = 0; j < width; j++) acc += P[xOff + j] * W.data[wOff + j];
      if (acc > bestV) { bestV = acc; best = o; }
    }
    out.push(meta.labels[best]);
  }
  return out;
}
const sigmoid = (x) => 1 / (1 + Math.exp(-x));
function gruStep(T, p, x, h) {
  const H = 256;
  const wih = T[p + '_w_ih'].data, whh = T[p + '_w_hh'].data, bih = T[p + '_b_ih'].data, bhh = T[p + '_b_hh'].data;
  const gi = new Float32Array(3 * H), gh = new Float32Array(3 * H);
  for (let o = 0; o < 3 * H; o++) {
    let a = bih[o], b2 = bhh[o];
    const wo = o * H;
    for (let j = 0; j < H; j++) { a += wih[wo + j] * x[j]; b2 += whh[wo + j] * h[j]; }
    gi[o] = a; gh[o] = b2;
  }
  const out = new Float32Array(H);
  for (let j = 0; j < H; j++) {
    const r = sigmoid(gi[j] + gh[j]);
    const z = sigmoid(gi[H + j] + gh[H + j]);
    const nn = Math.tanh(gi[2 * H + j] + r * gh[2 * H + j]);
    out[j] = (1 - z) * nn + z * h[j];
  }
  return out;
}
function g2pEncRun(T, letters) {
  let h = new Float32Array(256);
  const emb = T['enc_emb'].data;
  for (const i of letters) h = gruStep(T, 'enc', emb.subarray(i * 256, i * 256 + 256), h);
  return h;
}
function g2pDecRun(T, last, h) {
  const emb = T['dec_emb'].data;
  const h2 = gruStep(T, 'dec', emb.subarray(last * 256, last * 256 + 256), h);
  const fcw = T['fc_w'].data, fcb = T['fc_b'].data;
  const logits = new Float32Array(74);
  for (let o = 0; o < 74; o++) {
    let acc = fcb[o];
    const wo = o * 256;
    for (let j = 0; j < 256; j++) acc += fcw[wo + j] * h2[j];
    logits[o] = acc;
  }
  return { logits, h: h2 };
}

/* ------------------------------------------------ synthesis (ONNX/WASM) */
const SR = 24000;
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function gaussianNoise(L, seed) {
  const rnd = mulberry32(seed);
  const out = new Float32Array(L);
  let i = 0;
  while (i < L) {
    const u1 = Math.max(rnd(), 1e-12), u2 = rnd();
    const r = Math.sqrt(-2 * Math.log(u1)), th = 2 * Math.PI * u2;
    out[i++] = r * Math.cos(th);
    if (i < L) out[i++] = r * Math.sin(th);
  }
  return out;
}
function creakJitter(L, seed) {
  const rnd = mulberry32(seed);
  const w = new Float32Array(L);
  for (let i = 0; i < L; i++) w[i] = rnd() * 2 - 1;
  const alpha = 1 - Math.exp(-2 * Math.PI * 25 / SR);
  const out = new Float32Array(L);
  for (let p = 0; p < 2; p++) {
    let y = 0;
    for (let i = 0; i < L; i++) { y += alpha * (w[i] - y); out[i] = y; }
    w.set(out);
  }
  let mean = 0; for (let i = 0; i < L; i++) mean += out[i];
  mean /= L;
  let v = 0; for (let i = 0; i < L; i++) v += (out[i] - mean) * (out[i] - mean);
  const std = Math.sqrt(v / L) || 1;
  const scale = 0.045 / std;
  for (let i = 0; i < L; i++) out[i] = (out[i] - mean) * scale;
  return out;
}
async function synthChunk(ort, sessions, ids, tags, style, speed) {
  const n = ids.length;
  const styleT = new ort.Tensor('float32', style, [1, 256]);
  const enc = await sessions.text_encoder.run({
    ids: new ort.Tensor('int64', BigInt64Array.from(ids.map((x) => BigInt(x))), [1, n]),
    tags: new ort.Tensor('int64', BigInt64Array.from(tags.map((x) => BigInt(x))), [1, n]),
    style: styleT,
    speed: new ort.Tensor('float32', new Float32Array([speed]), [1]),
  });
  let T = 0;
  for (const d of enc.dur.data) T += Number(d);
  const fr = await sessions.text_frames.run({
    hidden: enc.hidden, feat: enc.feat, dur: enc.dur, style: styleT,
    frames: new ort.Tensor('float32', new Float32Array(T), [T]),
  });
  const L = fr.f0.dims[1] * 300;
  const dec = await sessions.decoder.run({
    asr: fr.asr, f0: fr.f0, energy: fr.energy, style: styleT,
    noise: new ort.Tensor('float32', gaussianNoise(L, 0), [1, L]),
    jitter: new ort.Tensor('float32', creakJitter(L, 1), [1, L]),
  });
  return dec.audio.data;
}

/* ------------------------------------------------ asset loading + public API */
const HF = 'https://huggingface.co/drmhse/nano-edge-tts-standalone/resolve/main/';
const CACHE_NAME = 'nano-tts-v1';
async function cachedFetch(url) {
  if (typeof caches !== 'undefined') {
    const cache = await caches.open(CACHE_NAME);
    const hit = await cache.match(url);
    if (hit) return hit;
    const res = await fetch(url);
    if (!res.ok) throw new Error('download failed: ' + url + ' (HTTP ' + res.status + ')');
    cache.put(url, res.clone());
    return res;
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error('download failed: ' + url + ' (HTTP ' + res.status + ')');
  return res;
}
async function fetchBytes(url, onProgress) {
  const res = await cachedFetch(url);
  const total = parseInt(res.headers.get('Content-Length') || '0', 10);
  if (!res.body || !total || !onProgress) return new Uint8Array(await res.arrayBuffer());
  const reader = res.body.getReader();
  const chunks = []; let off = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value); off += value.byteLength;
    onProgress(off, total);
  }
  const out = new Uint8Array(off); let p = 0;
  for (const c of chunks) { out.set(c, p); p += c.byteLength; }
  return out;
}
async function fetchText(url) { return (await cachedFetch(url)).text(); }
async function fetchGzText(url) {
  const res = await cachedFetch(url);
  const stream = res.body.pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).text();
}
async function makeSession(ort, name, onProgress) {
  const data = await fetchBytes(HF + 'onnx/' + name + '.onnx.data', onProgress);
  return ort.InferenceSession.create(HF + 'onnx/' + name + '.onnx', {
    executionProviders: ['wasm'],
    externalData: [{ path: name + '.onnx.data', data }],
  });
}
const NanoTTS = {
  engine: 'nano-edge-tts',
  voice: 'af_heart',
  ready: false,
  _fe: null, _sessions: null, _style: null, _vocab: null, _tagset: null,
  _audioCtx: null, _sources: [], _speakSeq: 0,
  async load(opts = {}) {
    if (this.ready) return this;
    const ort = global.ort;
    if (!ort) throw new Error('onnxruntime-web (ort) is not loaded');
    ort.env.wasm.numThreads = 1;
    const onProgress = opts.onProgress || (() => {});
    const totalFiles = 6;
    let done = 0;
    const step = (label) => { done++; onProgress(done / (totalFiles + 2), label); };
    const [tokJson, tagJson, cfg, lexText, espText] = await Promise.all([
      fetchText(HF + 'frontend/tokenizer.json').then(JSON.parse),
      fetchText(HF + 'frontend/tagger.json').then(JSON.parse),
      fetchText(HF + 'config.json').then(JSON.parse),
      fetchGzText(HF + 'frontend/lexicon-us.tsv.gz'),
      fetchGzText(HF + 'frontend/espeak-us.tsv.gz'),
    ]);
    step('text front end');
    const styleUrl = opts.styleUrl || 'vendor/nano-tts/af_heart.bin';
    const styleBytes = await fetchBytes(styleUrl);
    this._style = new Float32Array(styleBytes.buffer, styleBytes.byteOffset, styleBytes.byteLength / 4);
    step('voice');
    const sessions = {};
    for (const name of ['text_encoder', 'text_frames', 'decoder']) {
      sessions[name] = await makeSession(ort, name);
      step(name);
    }
    const [tagW, g2pW] = await Promise.all([
      fetchBytes(HF + 'frontend/tagger.safetensors').then((b) => parseSafetensors(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength))),
      fetchBytes(HF + 'frontend/g2p.safetensors').then((b) => parseSafetensors(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength))),
    ]);
    step('tagger + guesser');
    this._sessions = sessions;
    this._vocab = cfg.vocab; this._tagset = cfg.tags;
    const tokenizer = new Tokenizer(tokJson);
    const deps = {
      tokenizer,
      tagger: async (tokens) => taggerRun(tokenizer, tagJson, tagW, tokens),
      g2pEnc: async (letters) => g2pEncRun(g2pW, letters),
      g2pDec: async (last, h) => g2pDecRun(g2pW, last, h),
    };
    const table = new Map();
    for (const line of espText.split('\n')) {
      if (!line) continue;
      const tab = line.indexOf('\t');
      if (tab > 0) table.set(line.slice(0, tab), line.slice(tab + 1));
    }
    this._fe = new Frontend(deps, new Lexicon(lexText), table);
    this.ready = true;
    return this;
  },
  async frontend(text) {
    if (!this.ready) throw new Error('NanoTTS.load() first');
    const chunks = await this._fe.chunks(text);
    return chunks.map((ch) => {
      const mi = modelInput(ch, this._vocab, this._tagset);
      return { graphemes: ch.graphemes, phonemes: ch.phonemes, ids: mi ? mi[0] : null, tags: mi ? mi[1] : null };
    }).filter((c) => c.ids);
  },
  styleFor(ids) {
    const row = Math.min(ids.length - 3, 509);
    return this._style.slice(row * 256, row * 256 + 256);
  },
  async synthesize(text, speed = 1.0) {
    const parts = [];
    for (const c of await this.frontend(text)) {
      parts.push(await synthChunk(global.ort, this._sessions, c.ids, c.tags, this.styleFor(c.ids), speed));
    }
    const total = parts.reduce((a, p) => a + p.length, 0);
    const out = new Float32Array(total);
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  },
  _ctx() {
    if (!this._audioCtx) this._audioCtx = new (global.AudioContext || global.webkitAudioContext)();
    if (this._audioCtx.state === 'suspended') this._audioCtx.resume();
    return this._audioCtx;
  },
  async speak(text, opts = {}) {
    const speed = opts.speed || 1.0;
    const seq = ++this._speakSeq;
    this.stop();
    this._speakSeq = seq;
    const ctx = this._ctx();
    let cursor = ctx.currentTime;
    let first = true;
    for (const c of await this.frontend(text)) {
      if (seq !== this._speakSeq) return false;
      const audio = await synthChunk(global.ort, this._sessions, c.ids, c.tags, this.styleFor(c.ids), speed);
      if (seq !== this._speakSeq) return false;
      const buf = ctx.createBuffer(1, audio.length, SR);
      buf.copyToChannel(audio, 0);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(ctx.destination);
      cursor = Math.max(cursor, ctx.currentTime);
      src.start(cursor);
      this._sources.push(src);
      cursor += buf.duration;
      if (first && opts.onFirstAudio) opts.onFirstAudio();
      first = false;
    }
    const waitMs = Math.max(0, (cursor - ctx.currentTime) * 1000);
    await new Promise((r) => setTimeout(r, waitMs));
    return seq === this._speakSeq;
  },
  stop() {
    this._speakSeq++;
    for (const s of this._sources) { try { s.stop(); } catch (e) { /* already stopped */ } }
    this._sources = [];
  },
  /* test hook: build the front end from injected assets (node parity tests) */
  _createFrontend(deps, lexText, espText) {
    const table = new Map();
    for (const line of espText.split('\n')) {
      if (!line) continue;
      const tab = line.indexOf('\t');
      if (tab > 0) table.set(line.slice(0, tab), line.slice(tab + 1));
    }
    return new Frontend(deps, new Lexicon(lexText), table);
  },
  _internals: { Tokenizer, taggerRows, modelInput, Lexicon, Frontend, G2P, num2words, parseSafetensors, taggerRun, g2pEncRun, g2pDecRun, guessWord },
};
global.NanoTTS = NanoTTS;
if (typeof module !== 'undefined' && module.exports) module.exports = NanoTTS;
})(typeof window !== 'undefined' ? window : globalThis);

