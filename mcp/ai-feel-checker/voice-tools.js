'use strict';

const { readText, describe, phrases, round, quantile } = require('./voice-stats');

const VERSION = 'voice/1';
const MAX_CHARS = 300000;
const MAX_DOCS = 60;
const metrics = Object.keys(describe([readText({ id: 'a', text: '文。' }, 'all')]).values);
const id = { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,32}$', description: '样本短号，勿填真实姓名或路径' };
const text = { type: 'string', minLength: 1, maxLength: MAX_CHARS };
const layer = { type: 'string', enum: ['narration', 'dialogue', 'all'], description: '默认叙述，使用已有基线时沿用原层' };
const object = (properties, required = Object.keys(properties)) => ({
  type: 'object', properties, required, additionalProperties: false,
});
const records = (item, description) => ({
  type: 'array', minItems: 1, maxItems: MAX_DOCS, items: item, description,
});
const samples = records(object({ id, text, source: { ...id, description: '同一作品用相同的来源号，默认同 id' } }, ['id', 'text']),
  '仅纳入明确选定的样文。不要传留出稿、待改稿、作者姓名或文件路径。');
const chapters = records(object({ id, text }), '按阅读顺序提供可比章节，id 不重复。');
const markers = {
  type: 'array', minItems: 1, maxItems: 12,
  items: { type: 'string', maxLength: 12 },
  description: '可选，按次序对比 1 至 12 个作者惯用词，每个 1–6 个汉字。只与原始 samples 一起使用。',
};
const positive = { type: 'integer', minimum: 1, maximum: MAX_CHARS };
const values = object(Object.fromEntries(metrics.map(key => [key, { type: 'number', minimum: 0, maximum: 1e9 }])));
const baseline = object({
  version: { type: 'string', enum: [VERSION] }, layer,
  sources: records(object({ id, chars: positive, sentences: positive, paragraphs: positive,
    quoteWarning: { type: 'boolean' }, values }), 'extract_style_profile 输出的分来源统计'),
});
const candidates = {
  width: { type: 'integer', minimum: 2, maximum: 4, default: 2 },
  limit: { type: 'integer', minimum: 1, maximum: 30, default: 10 },
  reveal: { type: 'boolean', default: false, description: '仅获用户同意时显示重复短语，默认只返回次数和位置' },
};
const edges = { ...candidates, unit: { type: 'string', enum: ['sentence', 'paragraph'], default: 'sentence' } };

// Validate stdio clients too, including callers that skip JSON Schema validation.
function check(schema, x, field = 'arguments') {
  const fail = () => { throw new Error('文风参数不符合约定，请检查 ' + field); };
  if (schema.enum && !schema.enum.includes(x)) fail();
  if (schema.type === 'object') {
    if (!x || typeof x !== 'object' || Array.isArray(x)) fail();
    for (const key of schema.required) if (!Object.hasOwn(x, key)) fail();
    for (const [key, value] of Object.entries(x)) {
      if (!Object.hasOwn(schema.properties, key)) fail();
      check(schema.properties[key], value, field + '.' + key);
    }
  } else if (schema.type === 'array') {
    if (!Array.isArray(x) || x.length < schema.minItems || x.length > schema.maxItems) fail();
    x.forEach(v => check(schema.items, v, field + '[]'));
  } else if (schema.type === 'string') {
    if (typeof x !== 'string' || !x.trim() || x.length > schema.maxLength ||
        (schema.pattern && !new RegExp(schema.pattern).test(x))) fail();
  } else if (schema.type === 'boolean') {
    if (typeof x !== 'boolean') fail();
  } else if (!Number.isFinite(x) || x < schema.minimum || x > schema.maximum ||
             (schema.type === 'integer' && !Number.isInteger(x))) fail();
}

function uniqueIds(items) {
  if (new Set(items.map(item => item.id)).size !== items.length) throw new Error('同一组内编号必须唯一');
}

function prepare(args) {
  const source = args.baseline;
  const selected = args.layer ?? source?.layer ?? 'narration';
  if (source && selected !== source.layer) throw new Error('不能跨文本层比较，请沿用基线的 layer');
  const rows = args.samples ?? [];
  const targets = args.chapters ?? (args.text ? [{ id: 'target', text: args.text }] : []);
  uniqueIds(rows);
  uniqueIds(targets);
  if (source) uniqueIds(source.sources);
  const seen = new Set();
  let total = 0;
  for (const row of [...rows, ...targets]) {
    total += row.text.length;
    if (total > MAX_CHARS) throw new Error('单次正文总量超过 300000，请分批分析');
    const key = row.text.replace(/\s+/gu, '');
    if (seen.has(key)) throw new Error('发现重复文本，请检查样文与待测稿是否混用');
    seen.add(key);
  }
  const docs = rows.map(row => readText(row, selected));
  const tests = targets.map(row => readText(row, selected));
  const warnings = [];
  for (const [group, list] of [['samples', docs], ['targets', tests]]) {
    for (const doc of list) {
      if (!doc.paragraphs.length) warnings.push({ group, id: doc.id, reason: '本层无可计量文字' });
      if (doc.warnings.length) warnings.push({ group, id: doc.id, reason: '引号未配对，请核对分层', at: doc.warnings.slice(0, 8) });
    }
  }
  return { docs, tests, selected, warnings };
}

function groupStats(docs, selected, tracked) {
  const groups = new Map();
  for (const doc of docs) {
    if (!groups.has(doc.source)) groups.set(doc.source, []);
    groups.get(doc.source).push(doc);
  }
  const sources = [];
  for (const [key, list] of groups) {
    const stats = describe(list, tracked);
    if (stats) sources.push({ id: key, ...stats, quoteWarning: list.some(d => d.warnings.length > 0) });
  }
  if (!sources.length) throw new Error('样文在选定文本层没有可计量文字，请检查 layer');
  return { version: VERSION, layer: selected, sources };
}

// Guardrails for suggesting a re-read, never a measure of authorship.
const usable = s => s && !s.quoteWarning && s.chars >= 300 && s.sentences >= 6;

function reference(base) {
  const reliable = base.sources.filter(usable);
  const ready = reliable.length >= 2;
  const pool = ready ? reliable : base.sources;
  const ranges = {};
  for (const key of Object.keys(pool[0].values)) {
    const xs = pool.map(s => s.values[key]).sort((a, b) => a - b);
    ranges[key] = { low: xs[0], median: quantile(xs, 0.5), high: xs.at(-1) };
  }
  return {
    status: ready ? 'descriptive' : 'provisional',
    comparedSources: pool.map(s => s.id),
    eligibleSources: reliable.length,
    ranges,
  };
}

function compare(doc, ref, tracked) {
  const stats = describe([doc], tracked);
  if (!stats) return { id: doc.id, status: 'empty', outside: {} };
  const enough = ref.status === 'descriptive' && usable({ ...stats, quoteWarning: doc.warnings.length > 0 });
  const delta = {}, outside = {};
  for (const key of Object.keys(ref.ranges)) {
    const value = stats.values[key];
    const band = ref.ranges[key];
    delta[key] = round(value - band.median);
    if (!enough) continue;
    if (value > band.high) outside[key] = 'higher';
    if (value < band.low) outside[key] = 'lower';
  }
  return { id: doc.id, status: enough ? 'descriptive' : 'provisional', ...stats, delta, outside };
}

function drift(tests, ref, tracked) {
  const rows = tests.map(t => compare(t, ref, tracked));
  const review = [];
  for (const key of Object.keys(ref.ranges)) {
    let start = 0;
    while (start < rows.length) {
      const direction = rows[start].outside[key];
      if (!direction) { start++; continue; }
      let end = start + 1;
      while (end < rows.length && rows[end].outside[key] === direction) end++;
      if (end - start >= 2) {
        review.push({ metric: key, direction, first: rows[start].id, last: rows[end - 1].id, count: end - start });
      }
      start = end;
    }
  }
  return {
    chapters: rows.map(({ id, status, chars, sentences, outside }) => ({ id, status, chars, sentences, outside })),
    review, note: '仅列连续两章以上同向超出样本范围的复读线索。空列表不等于文风一致，需核对视角、场面和证据。',
  };
}

function run(name, args) {
  const { selected, docs, tests, warnings } = prepare(args);
  const meta = { layer: selected, warnings };
  if (['extract_phrases', 'analyze_openings', 'analyze_endings'].includes(name)) {
    const edge = { analyze_openings: 'start', analyze_endings: 'end' }[name];
    return { ...meta, ...phrases(docs, { ...args, edge }) };
  }
  const tracked = args.markers ?? [];
  if (tracked.length && args.baseline) throw new Error('按惯用词比较需要 samples，旧基线不含原文');
  if (new Set(tracked).size !== tracked.length || tracked.some(s => !/^\p{Script=Han}{1,6}$/u.test(s))) {
    throw new Error('markers 需为互不重复的 1–6 字中文词语');
  }
  const base = args.baseline ?? groupStats(docs, selected, tracked);
  const ref = reference(base);
  if (name === 'extract_style_profile') return { ...meta, baseline: base, reference: ref };
  if (name === 'compare_style') return { ...meta, reference: ref, target: compare(tests[0], ref, tracked) };
  return { ...meta, reference: ref, ...drift(tests, ref, tracked) };
}

function tool(name, description, extra = {}, target = null) {
  const inputSchema = object({ samples, layer, ...extra, ...(target ? { baseline, markers } : {}) }, [target || 'samples']);
  return { name, description, inputSchema, handler(args) {
    check(inputSchema, args);
    if (target && !!args.samples === !!args.baseline) throw new Error('samples 和 baseline 只能且必须选一项');
    return JSON.stringify(run(name, args));
  } };
}

module.exports = [
  tool('extract_style_profile', '从选定样文按来源提取可复用的无正文基线，单篇暂定。'),
  tool('extract_phrases', '找重复的 2 至 4 字中文搭配，优先跨来源复现，默认隐藏原词。', candidates),
  tool('analyze_openings', '按句或段统计开头类型和重复起笔，默认隐藏原词。', edges),
  tool('analyze_endings', '按句或段统计末尾标点类型和重复收束，默认隐藏原词。', edges),
  tool('compare_style', '用 samples 或 baseline 比较待测 text 的各项偏差，不做署名鉴定。', { text }, 'text'),
  tool('detect_style_drift', '按序比较章节与 samples 或 baseline，列出连续同方向变化的复读线索。', { chapters }, 'chapters'),
];
