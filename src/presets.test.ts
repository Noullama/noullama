import test from 'node:test';
import assert from 'node:assert/strict';
import * as stateHelpers from './presets.ts';
import { modelStatus, verifyingText } from './model-state.ts';
import { visibleBanner, waitText } from './ui-state.ts';
import { runtimeStatus } from './runtime-state.ts';
import { authorImageSources } from './author-image.ts';
import { duplicateQuestionCard, parseQuestionsJson, serializeQuestionCards } from './questions.ts';
const { buildRequest, presets } = stateHelpers;

test('duplicating an Easy question preserves its JSON and leaves the original independent', () => {
  const cards = parseQuestionsJson(`{
    "decision": {"type":"choice","instructions":{"prompt":"Pick one"},"criteria":{"yes":null,"no":"Reject"},"metadata":{"levels":[1]}},
    "decision_copy": {"type":"noul","instructions":"Proceed?"}
  }`);
  const original = cards[0];
  const copy = duplicateQuestionCard(original, cards);
  const serialized = serializeQuestionCards([original, copy]);
  assert.deepEqual(serialized.decision, serialized.decision_copy_2);
  assert.notEqual(copy.id, original.id);
  assert.notEqual(copy.choiceOptions[0].id, original.choiceOptions[0].id);
  (copy.extraFields.metadata as { levels: number[] }).levels.push(2);
  copy.choiceOptions[0].description = 'Accept';
  assert.deepEqual(original.extraFields.metadata, { levels: [1] });
  assert.equal(original.choiceOptions[0].description, '');
});
test('author logos use the original upload with the existing avatar as fallback', () => {
  const avatar = 'https://cdn-avatars.huggingface.co/v1/production/uploads/owner/logo.png';
  assert.deepEqual(authorImageSources(avatar), { primary: 'https://cdn-uploads.huggingface.co/production/uploads/owner/logo.png', fallback: avatar });
  const other = 'https://example.com/logo.png';
  assert.deepEqual(authorImageSources(other), { primary: other, fallback: other });
});

test('runtime selection keeps the running custom build distinct from a pending download', () => {
  const selected = '/data/runtimes/b11968-cpu/package-0/build/llama-server';
  const active = '/custom/llama-b11954/llama-server';
  const running = runtimeStatus(selected, active, true, '/data');
  assert.equal(running.path, active);
  assert.equal(running.source, 'Custom');
  assert.equal(running.name, 'llama-b11954');
  assert.equal(running.pending, true);
  const stopped = runtimeStatus(selected, active, false, '/data');
  assert.equal(stopped.source, 'Downloaded');
  assert.equal(stopped.name, 'b11968-cpu');
  assert.equal(stopped.inUse, false);
  assert.equal(runtimeStatus('/custom/llama-b11954', active, true, '/data').pending, false);
  assert.equal(runtimeStatus('/data/runtimes-other/llama-server', null, false, '/data').source, 'Custom');
});

test('persistent API banners can be dismissed and new errors are still shown', () => {
  assert.equal(visibleBanner(null, 'port occupied', null, true, false)?.error, true);
  assert.equal(visibleBanner(null, 'port occupied', 'port occupied', true, false), null);
  assert.equal(visibleBanner(null, 'new failure', 'port occupied', true, false)?.text, 'Local API unavailable: new failure. Change its port in Runtime and restart the app.');
  assert.equal(visibleBanner(null, null, null, false, true), null);
});

test('the selected model reports only its own load state', () => {
  // Another model loaded beside it does not make the selection look loaded.
  assert.equal(modelStatus('/models/new.gguf', null).label, 'Selected · not loaded');
  const loaded = modelStatus('/models/new.gguf', { path:'/models/new.gguf', device:'CUDA0', ready:true });
  assert.equal(loaded.label, 'Loaded');
  assert.equal(loaded.device, 'CUDA0');
  const gone = modelStatus('/models/gone.gguf', null, true);
  assert.equal(gone.label, 'File not found');
  assert.equal(gone.missing, true);
  assert.equal(modelStatus('', null, true).missing, false);
  assert.equal(modelStatus('/models/new.gguf', { path:'/models/new.gguf', device:'CPU', ready:false }).label, 'Loading');
});

test('every preset produces native decision questions', () => {
  for (const preset of presets) {
    const request = buildRequest(JSON.stringify(preset.questions), preset.state, 'text');
    assert.equal(request.state, preset.state);
    for (const question of Object.values(preset.questions)) {
      assert.ok(['choice', 'score', 'noul'].includes(question.type));
      assert.ok(question.instructions);
      if (question.type === 'choice') assert.ok(Object.keys(question.criteria!).length >= 2);
    }
  }
});

test('switching text to JSON preserves its exact inference state', () => {
  const convert = (stateHelpers as any).convertState;
  assert.equal(typeof convert, 'function');
  for (const text of ['create a diagram', 'line one\n"quoted" \\ path', '', '{"keep":"as text"}', 'null']) {
    const json = convert(text, 'text', 'json');
    assert.equal(buildRequest('{"a":{}}', json, 'json').state, text);
    assert.equal(convert(json, 'json', 'text'), text);
  }
});

test('structured JSON survives a round trip through text without changing its type', () => {
  const convert = (stateHelpers as any).convertState;
  assert.equal(typeof convert, 'function');
  const source = '{"items":[1,true,null],"nested":{"text":"hi"}}';
  const text = convert(source, 'json', 'text');
  const restored = convert(text, 'text', 'json', source, text);
  assert.deepEqual(JSON.parse(restored), JSON.parse(source));
  assert.throws(() => convert('{invalid', 'json', 'text'), /JSON/);
});
test('text is kept verbatim while JSON state is parsed explicitly', () => {
  assert.equal(buildRequest('{"a":{}}', '{"x":1}', 'text').state, '{"x":1}');
  assert.deepEqual(buildRequest('{"a":{}}', '{"x":1}', 'json').state, { x: 1 });
  assert.throws(() => buildRequest('{}', '', 'text'), /at least one named question/);
  assert.throws(() => buildRequest('[]', '', 'text'), /at least one named question/);
  assert.throws(() => buildRequest('{"a":{}}', 'broken', 'json'), SyntaxError);
});

test('pending actions isolate unrelated controls and reject duplicate submissions', async () => {
  const { PendingActions } = await import('./refresh-state.ts');
  const pending = new PendingActions();
  assert.equal(pending.begin('memory-pref'), true);
  assert.equal(pending.has('start'), false);
  assert.equal(pending.begin('memory-pref'), false);
  assert.equal(pending.begin('search'), true);
  pending.end('memory-pref');
  assert.equal(pending.has('search'), true);
  assert.equal(pending.has('memory-pref'), false);
});

test('unchanged polling retains displayed state and stale replies cannot overwrite newer state', async () => {
  const { retainEqual, LatestRequest } = await import('./refresh-state.ts');
  const old = { settings: { allow_force_fit: false }, instances: [] };
  assert.equal(retainEqual(old, structuredClone(old)), old);
  const next = { ...old, settings: { allow_force_fit: true } };
  assert.equal(retainEqual(old, next), next);
  const requests = new LatestRequest();
  const slow = requests.begin();
  const fresh = requests.begin();
  assert.equal(requests.isLatest(slow), false);
  assert.equal(requests.isLatest(fresh), true);
});

test('the any-available wait reads as seconds when whole, as the 503 message does', () => {
  assert.deepEqual([1, 999, 1000, 1500, 60000, 120000, 600000].map(waitText), ['1 ms', '999 ms', '1 second', '1500 ms', '60 seconds', '120 seconds', '600 seconds']);
});

test('a load that is checking sha256 says so, with progress', () => {
  assert.equal(verifyingText(null), null);
  assert.equal(verifyingText({ file:'/models/m.gguf', slot:'model', done_bytes:42, total_bytes:100 }), 'Checking sha256… 42%');
  assert.equal(verifyingText({ file:'/models/h.gguf', slot:'mtp', done_bytes:0, total_bytes:100 }), 'Checking sha256 of head… 0%');
  assert.equal(verifyingText({ file:'/models/p.gguf', slot:'mmproj', done_bytes:100, total_bytes:100 }), 'Checking sha256 of projector… 100%');
  assert.equal(verifyingText({ file:'/models/e.gguf', slot:'model', done_bytes:0, total_bytes:0 }), 'Checking sha256…');
  const loading = { path:'/models/m.gguf', device:'CPU', ready:false, verifying:{ file:'/models/m.gguf', slot:'model' as const, done_bytes:1, total_bytes:4 } };
  assert.equal(modelStatus('/models/m.gguf', loading).label, 'Checking sha256… 25%');
  assert.equal(modelStatus('/models/m.gguf', { ...loading, verifying:null }).label, 'Loading');
});

test('easy questions builder round-trips every built-in preset and validates duplicates', async () => {
  const { parseQuestionsJson, serializeQuestionCards, validateQuestionCards, createQuestionCard } = await import('./questions.ts');
  for (const preset of presets) {
    const json = JSON.stringify(preset.questions, null, 2);
    const cards = parseQuestionsJson(json);
    assert.deepEqual(validateQuestionCards(cards), []);
    // JSON round trip: serialize returns null-prototype containers.
    assert.deepEqual(JSON.parse(JSON.stringify(serializeQuestionCards(cards))), preset.questions);
  }
  const q1 = createQuestionCard([]);
  const q2 = { ...createQuestionCard([q1.name]), name: q1.name };
  const dupIssues = validateQuestionCards([q1, q2]);
  assert.equal(dupIssues.length, 1);
  assert.match(dupIssues[0].message, /Duplicate question name/);
  assert.equal(dupIssues[0].blockingSerialize, true);
  assert.throws(() => parseQuestionsJson('{broken'), /Questions JSON is invalid/);
});

test('unsupported questions are refused instead of being fabricated', async () => {
  const { parseQuestionsJson, serializeQuestionCards } = await import('./questions.ts');
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ rank: { type: 'rank', instructions: 'Rank these', criteria: { a: 'x' } } }, /Question "rank" can't be shown in Easy view: unknown type "rank"/],
    [{ route: { instructions: 'Pick a route', criteria: { a: 'A', b: 'B' } } }, /Question "route" can't be shown in Easy view: question type is missing/],
    [{ text: 'hello' }, /Question "text" can't be shown in Easy view: not a question object/],
    [{ nothing: null }, /Question "nothing" can't be shown in Easy view: not a question object/],
    [{ badChoiceList: { type: 'choice', instructions: 'Pick', criteria: ['a', 'b'] } }, /choice criteria must be an options object/],
    [{ badChoiceValue: { type: 'choice', instructions: 'Pick', criteria: { a: 1, b: null } } }, /choice criteria values must be text/],
    [{ badScore: { type: 'score', instructions: 'Rate', criteria: ['low', 2] } }, /score levels must be text/],
    [{ badNoulTrue: { type: 'noul', instructions: '?', criteria: { true: 42, false: 'no' } } }, /yes\/no criteria must be text/],
    [{ badNoulExtra: { type: 'noul', instructions: '?', criteria: { true: 'yes', maybe: 'gradually' } } }, /yes\/no criteria has extra keys/],
    [{ noInstructions: { type: 'noul' } }, /Question "noInstructions" can't be shown in Easy view: instructions are missing/],
    [{ nullInstructions: { type: 'noul', instructions: null } }, /Question "nullInstructions" can't be shown in Easy view: instructions must be text or structured JSON/],
    [{ numericInstructions: { type: 'noul', instructions: 42 } }, /instructions must be text or structured JSON/],
    [{ boolInstructions: { type: 'choice', instructions: true, criteria: { a: 'A', b: 'B' } } }, /instructions must be text or structured JSON/],
  ];
  for (const [questions, pattern] of cases) {
    assert.throws(() => parseQuestionsJson(JSON.stringify(questions)), pattern);
  }
  // One unsupported entry blocks the whole parse, even beside supported ones.
  const good = { type: 'choice', instructions: 'Pick', criteria: { a: 'A', b: null } };
  assert.throws(() => parseQuestionsJson(JSON.stringify({ good, rank: { type: 'rank', criteria: {} } })), /Question "rank"/);
  // Supported entries still parse and serialize as before.
  assert.deepEqual(JSON.parse(JSON.stringify(serializeQuestionCards(parseQuestionsJson(JSON.stringify({ good }))))), { good });
});

test('__proto__ keys survive an Easy round trip', async () => {
  const { parseQuestionsJson, serializeQuestionCards } = await import('./questions.ts');
  // Compare through a JSON round trip: deepStrictEqual distinguishes
  // null-prototype objects from the plain objects JSON.parse produces.
  const roundTrip = (json: string) => JSON.parse(JSON.stringify(serializeQuestionCards(parseQuestionsJson(json))));
  const byName = '{"__proto__":{"type":"noul","instructions":"x"}}';
  assert.deepEqual(roundTrip(byName), JSON.parse(byName));
  // Spread into `q` defines properties, so an extra "__proto__" field survives too.
  const byExtra = '{"q":{"type":"noul","instructions":"x","__proto__":{"note":1}}}';
  assert.deepEqual(roundTrip(byExtra), JSON.parse(byExtra));
  const byOption = '{"q":{"type":"choice","instructions":"x","criteria":{"__proto__":"A","b":"B"}}}';
  assert.deepEqual(roundTrip(byOption), JSON.parse(byOption));
  assert.ok(JSON.stringify(serializeQuestionCards(parseQuestionsJson(byName))).includes('"__proto__"'));
});

test('structured and empty-string instructions still parse and round-trip', async () => {
  const { parseQuestionsJson, serializeQuestionCards } = await import('./questions.ts');
  const roundTrip = (value: unknown) => JSON.parse(JSON.stringify(serializeQuestionCards(parseQuestionsJson(JSON.stringify(value)))));
  for (const instructions of [{ a: 1 }, [1, 2], '']) {
    const value = { q: { type: 'noul', instructions } };
    assert.deepEqual(roundTrip(value), value);
  }
});

test('Easy round trip preserves names, keys, descriptions and noul presence exactly', async () => {
  const { parseQuestionsJson, serializeQuestionCards } = await import('./questions.ts');
  const roundTrip = (json: string) => JSON.parse(JSON.stringify(serializeQuestionCards(parseQuestionsJson(json))));
  const cases = [
    '{"  q  ":{"type":"choice","instructions":"x","criteria":{"  a  ":"A","b":"B"}}}',
    '{"q":{"type":"choice","instructions":"x","criteria":{"a":"","b":"B"}}}',
    '{"q":{"type":"choice","instructions":"x","criteria":{"a":"  ","b":"B"}}}',
    '{"q":{"type":"choice","instructions":"x","criteria":{"a":null,"b":"B"}}}',
    '{"q":{"type":"noul","instructions":"x","criteria":{}}}',
    '{"q":{"type":"noul","instructions":"x","criteria":{"true":""}}}',
    '{"q":{"type":"noul","instructions":"x","criteria":{"true":"  "}}}',
    '{"q":{"type":"noul","instructions":"x","criteria":{"false":"No"}}}',
  ];
  for (const json of cases) assert.deepEqual(roundTrip(json), JSON.parse(json), json);
  // A null description the user then edits (flag cleared) serializes as typed text.
  const cards = parseQuestionsJson('{"q":{"type":"choice","instructions":"x","criteria":{"a":null,"b":"B"}}}');
  cards[0].choiceOptions[0] = { ...cards[0].choiceOptions[0], description: '', nullDescription: false };
  assert.deepEqual(JSON.parse(JSON.stringify(serializeQuestionCards(cards))),
    JSON.parse('{"q":{"type":"choice","instructions":"x","criteria":{"a":"","b":"B"}}}'));
});

test('semantic validation mirrors the backend predicates', async () => {
  const { validateQuestionsObject, parseQuestionsJson } = await import('./questions.ts');
  const validChoice = { type: 'choice', instructions: 'Pick', criteria: { a: 'A', b: null } };
  const validScore = { type: 'score', instructions: 'Rate', criteria: ['low', 'high'] };
  const validNoul = { type: 'noul', instructions: '?' };
  assert.equal(validateQuestionsObject({ c: validChoice, s: validScore, n: validNoul }), '');
  // Top level and entry shape.
  for (const bad of [null, [], {}, 'x', 42]) assert.ok(validateQuestionsObject(bad), String(bad));
  assert.match(validateQuestionsObject({ x: 'hello' }), /Question "x"/);
  assert.match(validateQuestionsObject(JSON.parse('{"":{"type":"noul","instructions":"?"}}')), /name cannot be empty/);
  // Instructions: present, string trimmed non-empty, object/array allowed.
  for (const instructions of [undefined, null, 42, true, '', '   ']) {
    assert.match(validateQuestionsObject({ q: { type: 'noul', instructions } }), /instructions must contain/, String(instructions));
  }
  for (const instructions of [{}, [], { a: 1 }]) assert.equal(validateQuestionsObject({ q: { type: 'noul', instructions } }), '');
  // Type and the multiple flag.
  assert.match(validateQuestionsObject({ q: { type: 'rank', instructions: 'x' } }), /supported question types/);
  assert.match(validateQuestionsObject({ q: { ...validChoice, multiple: true } }), /multiple-choice/);
  assert.equal(validateQuestionsObject({ q: { ...validChoice, multiple: false } }), '');
  // Choice: object of 2–64 non-empty keys with string|null values.
  const many = Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`k${i}`, 'v']));
  for (const criteria of [undefined, ['a', 'b'], { a: 'A' }, many, { '': 'A', b: 'B' }, { a: 1, b: 'B' }, { a: { note: 'x' }, b: 'B' }]) {
    assert.match(validateQuestionsObject({ q: { type: 'choice', instructions: 'x', criteria } }), /choice needs 2–64/, JSON.stringify(criteria)?.slice(0, 40));
  }
  assert.equal(validateQuestionsObject({ q: { type: 'choice', instructions: 'x', criteria: Object.fromEntries(Object.entries(many).slice(0, 64)) } }), '');
  // Score: array of 2–10 strings.
  for (const criteria of [undefined, { a: 'A' }, ['only'], Array(11).fill('L'), ['low', 2], ['low', null]]) {
    assert.match(validateQuestionsObject({ q: { type: 'score', instructions: 'x', criteria } }), /score needs 2–10/);
  }
  // Noul criteria are not flagged here (backend ignores them; B2 untouched)…
  for (const criteria of [null, 'junk', [1], { maybe: 'x' }, { true: 42 }]) {
    assert.equal(validateQuestionsObject({ q: { type: 'noul', instructions: 'x', criteria } }), '', JSON.stringify(criteria));
  }
  // …but Easy still refuses that shape.
  assert.throws(() => parseQuestionsJson('{"q":{"type":"noul","instructions":"x","criteria":null}}'), /yes\/no criteria must be an object/);
});

test('Easy validation flags a preserved multiple flag as blocking', async () => {
  const { parseQuestionsJson, validateQuestionCards } = await import('./questions.ts');
  const cards = parseQuestionsJson(JSON.stringify({ q: { type: 'choice', instructions: 'x', criteria: { a: 'A', b: 'B' }, multiple: true } }));
  const issues = validateQuestionCards(cards);
  assert.equal(issues.length, 1);
  assert.match(issues[0].message, /^q: multiple-choice/);
  assert.equal(issues[0].blockingSerialize, true);
  assert.equal(issues[0].hard, true);
});
