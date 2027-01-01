'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const tools = require('../voice-tools');

function call(name, args) {
  const tool = tools.find(t => t.name === name);
  assert.ok(tool);
  return JSON.parse(tool.handler(args));
}
const profile = (samples, layer) => call('extract_style_profile', layer ? { samples, layer } : { samples });
const samples = [
  { id: 'A', text: '我守着窗边那盆快开花的兰草。'.repeat(32) },
  { id: 'B', text: '他沿着院里的小路慢慢走过去。'.repeat(33) },
];
const longChapter = name => ({ id: name, text: ('雨落在停车棚顶的旧铁皮上，拖了好久才慢慢地停下来。').repeat(20) + name + '。' });

test('stdio lists 5 legacy tools followed by 6 working voice tools and handles bad requests', () => {
  const legacy = ['check_punctuation','check_sentence_lengths','check_clause_lengths','scan_words','extract_dialogue'];
  const names = ['extract_style_profile','extract_phrases','analyze_openings','analyze_endings','compare_style','detect_style_drift'];
  const requests = [{method:'initialize'},{method:'tools/list'}];
  function add(name, args) {
    requests.push({method:'tools/call',params:{name,arguments:args}});
  }
  for (const name of legacy) add(name,{text:'“来了？”他望着门外。'});
  for (const name of names) add(name,{samples, ...(name === 'compare_style' ? {text:'春天了。'} :
    name === 'detect_style_drift' ? {chapters:[longChapter('C')]} : {})});
  add(names[0], {samples:[]});
  add(names[0], {samples});
  const input = requests.map((r,i) => JSON.stringify({jsonrpc:'2.0',id:i,...r})).join('\n') + '\n';
  const proc = spawnSync(process.execPath,[path.join(__dirname,'..','server.js')],{encoding:'utf8',input});
  assert.equal(proc.status,0,proc.stderr);
  assert.equal(proc.stderr,'');
  const responses = proc.stdout.trim().split('\n').map(line=>JSON.parse(line));
  assert.equal(responses.length,requests.length);
  assert.equal(responses[0].result.serverInfo.version,require('../package.json').version);
  assert.deepEqual(responses[1].result.tools.map(t=>t.name),[...legacy,...names]);
  for (const [i,r] of responses.entries()) {
    assert.equal(r.id,i);
    if (i<2) continue;
    if (i===responses.length-2) { assert.equal(r.result.isError,true); continue; }
    assert.ok(!r.result.isError,r.result.content[0].text);
    if (i>=7) assert.ok(JSON.parse(r.result.content[0].text));
  }
});

test('quotes stay separate, including ASCII, nested quotes and non-BMP Han', () => {
  const text = '甲说：“好「妙」啊！”乙说："天明。"丙说：『𠀀』。';
  const stats = layer => profile([{id:'S',text}],layer).baseline.sources[0];
  assert.equal(stats('narration').chars,6);
  assert.equal(stats('dialogue').chars,6);
  assert.equal(stats('all').chars,12);
  assert.equal(stats('narration').values.dialoguePct,50);
  assert.equal(stats('all').quoteWarning,false);
});

test('malformed quotes warn without consuming subsequent lines, empty layer is explicit', () => {
  const result = profile([{id:'bad',text:'“等一等。\n雨还没停。'}]);
  assert.deepEqual(result.warnings[0].at,[1]);
  assert.equal(result.baseline.sources[0].chars,4);
  assert.throws(()=>profile([{id:'q',text:'“无叙述。”'}]),/没有可计量/);
  assert.equal(call('compare_style',{samples,text:'“只有对白。”'}).target.status,'empty');
});

test('transparent units, percent, punctuation and quartiles',()=>{
  const row=profile([{id:'S',text:'他。她谁？\n也许吧。又是一天。'}]).baseline.sources[0];
  assert.deepEqual([row.chars,row.sentences,row.paragraphs],[10,4,2]);
  assert.equal(row.values.sentenceMedian,2.5);
  assert.equal(row.values.sentenceIqr,1.5);
  assert.equal(row.values.questionEndPct,25);
  assert.equal(row.values.pronounStartPct,50);
  assert.equal(row.values.hesitantPerK,100);
  assert.equal(row.values.stopsPerK,300);
});

test('one work with two excerpts stays provisional, explicit sources are not votes per paragraph',()=>{
  const sourceSamples = samples.map(s=>({...s,source:'one'}));
  const result=profile(sourceSamples);
  assert.equal(result.baseline.sources.length,1);
  assert.equal(result.reference.status,'provisional');
  assert.equal(result.baseline.sources[0].sentences,65);
  assert.equal(profile(samples).reference.status,'descriptive');
  assert.equal(profile([{id:'a',text:'甲。'},{id:'b',text:'乙。'}]).reference.status,'provisional');
});

test('no sample echo by default, candidates count distinct origins and point to paragraphs',()=>{
  const docs = [
    {id:'a1',source:'a',text:'“其实没有。”\n原先有只猫。原先有只猫。'},
    {id:'a2',source:'a',text:'原先只有楼。'},
    {id:'b',text:'原先天总是晴的。'},
  ];
  for (const name of ['extract_phrases','analyze_openings','analyze_endings','extract_style_profile']) {
    assert.doesNotMatch(JSON.stringify(call(name,{samples:docs})),/原先|其实|天总是/);
  }
  const result=call('extract_phrases',{samples:docs,reveal:true,limit:1});
  assert.deepEqual(result.candidates[0],{candidate:1,phrase:'原先',count:4,sources:2,at:[['a1',2],['b',1]]});
  const speech=call('extract_phrases',{samples:[{id:'s',text:'“原先见过。”“原先认得。”他没说。'}],layer:'dialogue',reveal:true});
  assert.equal(speech.candidates[0].phrase,'原先');
});

test('whole short units stay hidden even on explicit reveal',()=>{
  for (const name of ['extract_phrases','analyze_openings','analyze_endings']) {
    const args={samples:[{id:'a',text:'走吧。走吧。'}],reveal:true};
    assert.deepEqual(call(name,args).candidates,[]);
  }
});

test('paragraph edges never expose a complete short sentence',()=>{
  for (const name of ['analyze_openings','analyze_endings']) {
    const args={samples:[{id:'S',text:'走吧。去看书。走吧。\n走吧。快关门。走吧。'}],unit:'paragraph',reveal:true,width:2};
    const out=call(name,args);
    assert.equal(out.units,2);
    assert.deepEqual(out.candidates,[]);
    args.samples[0].text='走吧朋友。快去走吧。\n走吧大家。现在走吧。';
    assert.equal(call(name,args).candidates[0].phrase,'走吧');
  }
});

test('long punctuation runs preserve both edges at the input limit',()=>{
  const text='原先'+ '，'.repeat(299989) + '见过。原先今见过。';
  const args={samples:[{id:'s',text}],reveal:true};
  assert.equal(args.samples[0].text.length,300000);
  assert.equal(call('analyze_openings',args).candidates[0].phrase,'原先');
  assert.equal(call('analyze_endings',args).candidates[0].phrase,'见过');
});

test('phrases never span punctuation, speech or sample boundaries',()=>{
  const rows=[{id:'a',text:'花“天”开。花，开。花'}, {id:'b',text:'开。花“地”开。'}];
  assert.deepEqual(call('extract_phrases',{samples:rows,reveal:true}).candidates,[]);
  const docs=[{id:'a',text:'落雨。落雨。'}];
  assert.deepEqual(call('extract_phrases',{samples:docs,reveal:true}).candidates,[]);
});

test('sentence and paragraph edges differ, openings and endings are directional',()=>{
  const docs=[{id:'a',text:'原先他见过。原先她见过。\n原先在门口？'}];
  const run=(name,unit)=>call(name,{samples:docs,unit,reveal:true});
  assert.equal(run('analyze_openings','sentence').units,3);
  assert.equal(run('analyze_openings','paragraph').units,2);
  assert.equal(run('analyze_openings','sentence').candidates[0].phrase,'原先');
  assert.equal(run('analyze_endings','sentence').candidates[0].phrase,'见过');
  assert.deepEqual(run('analyze_endings','sentence').types,{period:2,question:1});
});

test('a reusable baseline contains no prose and compares identically to samples',()=>{
  const {baseline}=profile(samples);
  assert.doesNotMatch(JSON.stringify(baseline),/兰草|小路/);
  const text=longChapter('C').text;
  const direct=call('compare_style',{samples,text});
  assert.deepEqual(call('compare_style',{baseline,text}),direct);
  assert.equal(direct.target.outside.sentenceMedian,'higher');
  assert.ok(direct.target.delta.sentenceMedian>0);
  assert.equal(direct.target.outside.pronounStartPct,'lower');
  assert.deepEqual(call('compare_style',{baseline,text:'雨停了。'}).target.outside,{});
  const extra=profile([...samples,{id:'short',text:'晴。'}]);
  assert.deepEqual(extra.reference.comparedSources,['A','B']);
  assert.throws(()=>call('compare_style',{baseline,text,layer:'dialogue'}),/跨文本层/);
  assert.throws(()=>call('compare_style',{samples,baseline,text}),/选一项/);
  assert.throws(()=>call('compare_style',{text}),/选一项/);
});

test('one outlier, short inserts and unbalanced chapters cannot establish a trend',()=>{
  const {baseline}=profile(samples);
  const review=chapters=>call('detect_style_drift',{baseline,chapters}).review;
  const c=longChapter('C'),d=longChapter('D');
  assert.deepEqual(review([c]),[]);
  assert.deepEqual(review([c,{id:'s',text:'雪停了。'},d]),[]);
  assert.deepEqual(review([c,{id:'q',text:c.text+'“'},d]),[]);
  assert.ok(review([c,d]).some(r=>r.metric==='sentenceMedian'&&r.first==='C'&&r.last==='D'&&r.count===2));
  assert.deepEqual(call('detect_style_drift',{samples:samples.slice(0,1),chapters:[c,d]}).review,[]);
});

test('personal markers stay local to their layer and can drift over multiple chapters',()=>{
  const input = [
    { id: 'p', text: '他倒也常来，只坐片刻就走。'.repeat(32) },
    { id: 'q', text: '她倒也常来，天一亮就得走。'.repeat(33) },
  ];
  const markers = ['倒也', '说起来'];
  const text = '“倒也巧。”说起来还有两三件旧事要办。'.repeat(34);
  const result = call('compare_style',{samples:input,markers,text});
  assert.equal(result.target.values.marker1PerK,0);
  assert.ok(result.target.values.marker2PerK>0);
  assert.equal(result.target.outside.marker1PerK,'lower');
  assert.equal(result.target.outside.marker2PerK,'higher');
  assert.doesNotMatch(JSON.stringify(result),/倒也|说起来/);
  const chapters = [{id:'r',text},{id:'s',text:text+'好。'}];
  const check = call('detect_style_drift',{samples:input,markers,chapters});
  assert.ok(check.review.some(r=>r.metric==='marker1PerK' && r.direction==='lower'));
  assert.throws(()=>call('compare_style',{baseline:profile(input).baseline,markers,text}),/需要 samples/);
  assert.throws(()=>call('compare_style',{samples:input,text,markers:['再','再']}),/markers/);
});

test('reject accidental corpus leaks and unsafe options without echoing the input',()=>{
  assert.throws(()=>profile([{id:'a',text:'风。'},{id:'b',text:'风。  '}]),/重复文本/);
  assert.throws(()=>profile([samples[0],{id:'A',text:'风。'}]),/编号/);
  assert.throws(()=>profile([{id:'x',text:'不能泄露',role:'holdout'}]),e=>!e.message.includes('不能泄露'));
  assert.throws(()=>profile([{id:'../real-name',text:'风。'}]),/参数/);
  assert.throws(()=>call('extract_phrases',{samples,reveal:'true'}),/参数/);
  assert.throws(()=>call('extract_phrases',{samples,width:9}),/参数/);
  assert.throws(()=>call('compare_style',{samples,text:samples[0].text}),/重复文本/);
  assert.throws(()=>profile([{id:'x',text:'风'.repeat(160000)},{id:'y',text:'雨'.repeat(160000)}]),/总量/);
});
