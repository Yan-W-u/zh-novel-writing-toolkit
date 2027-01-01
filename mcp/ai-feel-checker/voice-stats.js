'use strict';

// Only the new tools use this tokenizer. Keep the original five tools' results stable.
const closers = new Map([['“', '”'], ['「', '」'], ['『', '』'], ['"', '"']]);
const letters = /[\p{L}\p{N}]/gu;
const lengthOf = s => (s.match(letters) || []).length;
const round = x => Math.round(x * 100) / 100;

function quantile(sorted, q) {
  const pos = (sorted.length - 1) * q;
  const i = Math.floor(pos);
  const a = sorted[i];
  return round(a + ((sorted[i + 1] ?? a) - a) * (pos - i));
}

function spread(values) {
  const xs = [...values].sort((a, b) => a - b);
  return {
    median: quantile(xs, 0.5),
    iqr: round(quantile(xs, 0.75) - quantile(xs, 0.25)),
  };
}

// A broken quote may spoil one paragraph; never drop the rest of the book.
function splitLine(line) {
  const stack = [];
  const parts = [];
  let start = 0;
  let unbalanced = false;
  function flush(end, dialogue) {
    if (end > start) parts.push({ dialogue, value: line.slice(start, end) });
    start = end + 1;
  }
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === stack.at(-1)) {
      stack.pop();
      if (!stack.length) flush(i, true);
    } else if (closers.has(ch)) {
      if (!stack.length) flush(i, false);
      stack.push(closers.get(ch));
    } else if ('”」』'.includes(ch)) {
      unbalanced = true;
    }
  }
  flush(line.length, !!stack.length);
  return { parts, unbalanced: unbalanced || !!stack.length };
}

function readText(doc, layer) {
  const paragraphs = [];
  const warnings = [];
  let total = 0;
  let spoken = 0;
  let number = 0;
  for (const line of doc.text.split(/\r\n?|\n/u)) {
    if (!line.trim()) continue;
    number++;
    const { parts, unbalanced } = splitLine(line);
    if (unbalanced) warnings.push(number);
    const segments = [];
    for (const part of parts) {
      const size = lengthOf(part.value);
      total += size;
      if (part.dialogue) spoken += size;
      if (layer === 'all' || part.dialogue === (layer === 'dialogue')) {
        segments.push(part.value);
      }
    }
    // Excluded speech is a boundary, never join words across it.
    if (segments.some(s => lengthOf(s))) paragraphs.push({ number, segments });
  }
  return { id: doc.id, source: doc.source ?? doc.id, total, spoken, warnings, paragraphs };
}

function sentences(segment) {
  return (segment.match(/[^。！？!?…]+[。！？!?…]*/gu) || []).filter(s => lengthOf(s) > 0);
}

const counters = {
  commasPerK: /[，,]/gu,
  stopsPerK: /[。]/gu,
  dashesPerK: /—+/gu,
  ellipsesPerK: /…+|\.{3,}/gu,
  questionsPerK: /[?？]+/gu,
  contrastPerK: /可是|但是|不过|然而|却/gu,
  sequencePerK: /于是|然后|接着|随后/gu,
  hesitantPerK: /也许|似乎|大约|未必|或许/gu,
};

function startsAs(s) {
  if (/^(?:而|不过|然而|但|可[是他她我你这那]|却)/u.test(s)) return 'contrast';
  if (/^(?:后来|当时|第二天|接着|于是|然后|那时|过了)/u.test(s)) return 'time';
  if (/^(?:我|他|她|你|它|咱|您)/u.test(s)) return 'pronoun';
  return 'other';
}

function endsAs(s) {
  const trimmed = s.trimEnd();
  let end = trimmed.length;
  while (end && '”」』"’）'.includes(trimmed[end - 1])) end--;
  const last = trimmed.slice(0, end);
  if (/[?？]$/u.test(last)) return 'question';
  if (/[!！]$/u.test(last)) return 'exclamation';
  if (/(?:…|\.{3})$/u.test(last)) return 'ellipsis';
  if (/。$/u.test(last)) return 'period';
  return 'other';
}

function describe(docs, markers = []) {
  let chars = 0, total = 0, spoken = 0, question = 0, pronoun = 0;
  const sizes = [], paras = [];
  const counts = Object.fromEntries(Object.keys(counters).map(k => [k, 0]));
  const custom = markers.map(() => 0);
  for (const doc of docs) {
    total += doc.total;
    spoken += doc.spoken;
    for (const { segments } of doc.paragraphs) {
      let n = 0;
      for (const segment of segments) {
        n += lengthOf(segment);
        for (const [key, re] of Object.entries(counters)) counts[key] += (segment.match(re) || []).length;
        markers.forEach((word, i) => {
          let at = segment.indexOf(word);
          while (at !== -1) {
            custom[i]++;
            at = segment.indexOf(word, at + word.length);
          }
        });
        for (const sentence of sentences(segment)) {
          sizes.push(lengthOf(sentence));
          if (startsAs(sentence.trimStart()) === 'pronoun') pronoun++;
          if (endsAs(sentence) === 'question') question++;
        }
      }
      chars += n;
      paras.push(n);
    }
  }
  if (!chars || !sizes.length) return null;
  const sentence = spread(sizes);
  const paragraph = spread(paras);
  const values = {
    sentenceMedian: sentence.median, sentenceIqr: sentence.iqr,
    paragraphMedian: paragraph.median, paragraphIqr: paragraph.iqr,
    dialoguePct: round(spoken * 100 / total),
    pronounStartPct: round(pronoun * 100 / sizes.length),
    questionEndPct: round(question * 100 / sizes.length),
  };
  for (const [key, n] of Object.entries(counts)) values[key] = round(n * 1000 / chars);
  custom.forEach((n, i) => { values['marker' + (i + 1) + 'PerK'] = round(n * 1000 / chars); });
  return { chars, sentences: sizes.length, paragraphs: paras.length, values };
}

function* ranges(doc, unit) {
  for (const { segments, number } of doc.paragraphs) {
    if (unit === 'paragraph') {
      yield { segments, number };
    } else {
      for (const segment of segments) {
        const pieces = unit === 'sentence' ? sentences(segment) : [segment];
        for (const piece of pieces) yield { segments: [piece], number };
      }
    }
  }
}

// Keep only bounded Chinese substrings, never entire sentences. One document
// contributes at most one source to support, even across many occurrences.
function phrases(docs, { edge, unit = 'sentence', width = 2, limit = 10, reveal = false }) {
  const counts = new Map();
  const types = {};
  let units = 0;
  function add(token, doc, paragraph) {
    let entry = counts.get(token);
    if (!entry) {
      entry = { count: 0, sources: new Set(), at: [] };
      counts.set(token, entry);
    }
    entry.count++;
    if (!entry.sources.has(doc.source) && entry.at.length < 3) entry.at.push([doc.id, paragraph]);
    entry.sources.add(doc.source);
  }
  for (const doc of docs) {
    for (const { number, segments } of ranges(doc, edge ? unit : 'fragment')) {
      if (edge) {
        const first = edge === 'start';
        const part = first ? segments.find(s => lengthOf(s)) : segments.findLast(s => lengthOf(s));
        if (!part) continue;
        const type = first ? startsAs(part.trimStart()) : endsAs(part);
        types[type] = (types[type] || 0) + 1;
        units++;
        // Count the paragraph once, but protect its outermost complete sentence.
        const boundary = unit === 'paragraph' ? sentences(part).at(first ? 0 : -1) : part;
        if (!boundary || lengthOf(boundary) <= width) continue;
        const chars = Array.from(boundary);
        let lo = 0, hi = chars.length;
        const padding = /[\s\p{P}]/u;
        while (lo < hi && padding.test(chars[lo])) lo++;
        while (hi > lo && padding.test(chars[hi - 1])) hi--;
        const token = (first ? chars.slice(lo, lo + width) : chars.slice(hi - width, hi)).join('');
        if (hi - lo > width && /^\p{Script=Han}+$/u.test(token)) add(token, doc, number);
      } else {
        for (const sentence of sentences(segments[0])) {
          if (lengthOf(sentence) <= width) continue;
          for (const match of sentence.matchAll(/\p{Script=Han}+/gu)) {
            const run = Array.from(match[0]);
            for (let i = 0; i <= run.length - width; i++) {
              add(run.slice(i, i + width).join(''), doc, number);
            }
          }
        }
      }
    }
  }
  const candidates = [...counts.entries()].filter(([, x]) => x.count >= 2)
    .sort((a, b) => b[1].sources.size - a[1].sources.size || b[1].count - a[1].count)
    .slice(0, limit)
    .map(([token, x], i) => ({
      candidate: i + 1, ...(reveal ? { phrase: token } : {}),
      count: x.count, sources: x.sources.size, at: x.at,
    }));
  return { ...(edge ? { edge, unit, units, types } : {}), width, candidates };
}

module.exports = { readText, describe, phrases, round, quantile };
