const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

// Same offline TypeScript loader as monitor.test.cjs. No device, app entry or provider.
require.extensions['.ts'] = (mod, file) => mod._compile(ts.transpileModule(
  fs.readFileSync(file, 'utf8'),
  {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022}}
).outputText, file);
const {resolveLocale, runtimeLocale, createTranslator} = require('../../src/monitor/i18n.ts');
const {Monitor, present, tabs, scenarios} = require('../../src/monitor/viewModel.ts');
const {fixtures} = require('../../src/monitor/fixtures.ts');
const en = require('../../src/monitor/locales/en.json');
const es = require('../../src/monitor/locales/es.json');

test('regional and mixed-case tags resolve by language, malformed and unsupported tags use English', () => {
  for (const input of ['es', 'Es-mX', '  ES_419 ', 'es-ES', 'es-419']) {
    assert.equal(resolveLocale(input), 'es', input);
    assert.equal(createTranslator(input)('tab.fees'), es['tab.fees']);
  }
  for (const input of [undefined, null, '', '   ', 'en_GB', 'fr-ES', 'esx', 'es-', 'es--MX', 'es-!!']) {
    assert.equal(resolveLocale(input), 'en', String(input));
    assert.equal(createTranslator(input)('tab.fees'), 'Fees');
  }
  assert.notEqual(es['tab.fees'], 'Fees');
});

test('runtime locale uses the device language and survives an unavailable formatter', t => {
  const formatter = t.mock.method(Intl, 'DateTimeFormat', function () {
    return {resolvedOptions: () => ({locale: 'es-MX'})};
  });
  assert.equal(resolveLocale(runtimeLocale()), 'es');
  formatter.mock.mockImplementation(function () { throw new Error('No Intl data'); });
  assert.equal(resolveLocale(runtimeLocale()), 'en');
});

test('partial dictionaries fall back per key, including blank or inherited entries', () => {
  const catalog = Object.create({'tab.bands': 'inherited', hidden: 'inherited'});
  catalog['tab.learn'] = '   ';
  catalog['tab.fees'] = 'test value';
  const t = createTranslator('es', catalog);
  assert.equal(t('tab.fees'), 'test value');
  assert.equal(t('tab.bands'), 'Bands');
  assert.equal(t('tab.learn'), 'Learn');
  assert.equal(t('guide.progress', {step: 2, total: 3}), 'GUIDE   /   2 OF 3');
  for (const key of ['missing.key', 'hidden', 'constructor', 'toString', '__proto__']) {
    assert.equal(t(key), key);
    assert.equal(createTranslator('es')(key), key);
  }
});

test('named parameters can move or repeat, preserve zero and keep replacement text literal', () => {
  const t = createTranslator('es', {'guide.progress': '{total}|{step}|{total}'});
  const value = '$& $$ $1 {step}';
  assert.equal(t('guide.progress', {step: 0, total: value}), value + '|0|' + value);
  assert.equal(t('guide.progress', {total: 3}), '3|{step}|3');
  assert.equal(createTranslator()('portfolio.refreshed', {time: '12:34'}), 'Sample refreshed 12:34');
});

test('catalogs have the same keys and placeholder multiplicities, with no blank or malformed entries', () => {
  function tokens(text, key) {
    assert.equal(typeof text, 'string', key);
    assert.ok(text.trim(), key);
    const token = /\{[a-zA-Z_]\w*\}/g;
    assert.doesNotMatch(text.replace(token, ''), /[{}]/, key);
    return (text.match(token) || []).sort();
  }
  assert.deepEqual(Object.keys(es).sort(), Object.keys(en).sort());
  for (const key of Object.keys(en)) {
    assert.deepEqual(tokens(es[key], key), tokens(en[key], key), key);
  }
  assert.equal(en['portfolio.summary'], '{count} bands  ·  {inRange} in range');
  assert.equal(en['guide.progress'], 'GUIDE   /   {step} OF {total}');
  assert.equal(en['wallet.unavailable'], 'MWA unavailable');
  // Each label sits immediately before its nested amount.
  for (const key of ['band.price', 'band.value']) {
    assert.match(en[key], /\S {2}$/, 'en ' + key);
    assert.match(es[key], /\S {2}$/, 'es ' + key);
  }
  for (const text of ['ORCA   /   READ ONLY', 'SAMPLE DATA   ·   OFFLINE', '↻  Refresh',
    'Tutorial only. No position will be created.', 'Data & safety',
    'Automation off   ·   Alerts off   ·   No live reads', 'Test wallet authorized · samples only',
    'History unavailable. Estimates use sample USD values.', 'Open Orca portfolio ↗']) {
    const key = Object.keys(en).find(k => en[k] === text);
    assert.ok(key, text);
    assert.notEqual(es[key], text, key);
  }
});

test('monitor JSX does not reintroduce bare screen copy or literal control labels', () => {
  const file = path.join(__dirname, '../../src/components/MonitorView.tsx');
  const tree = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest);
  const literals = [];
  function visit(node) {
    if (ts.isJsxText(node) && node.text.trim() && node.text.trim() !== 'CLMMBands') {
      literals.push(node.text);
    }
    if (ts.isJsxAttribute(node) && node.name.getText(tree) === 'label' &&
        node.initializer && ts.isStringLiteral(node.initializer)) literals.push(node.initializer.text);
    ts.forEachChild(node, visit);
  }
  visit(tree);
  assert.deepEqual(literals, []);
});

test('sample totals, pair data, and range IDs are independent of the language', async () => {
  const sample = await fixtures.read('Bands');
  const english = present(sample);
  const t = createTranslator('es-419');
  const draft = present(sample, t);
  assert.equal(english.title, '3 bands  ·  1 in range');
  assert.equal(english.note, 'Sample refreshed ' + new Date(sample.observed).toLocaleTimeString());
  assert.equal(draft.title, t('portfolio.summary', {count: 3, inRange: 1}));
  assert.notEqual(draft.title, english.title);
  assert.notEqual(draft.note, english.note);
  assert.deepEqual(draft.rows.map(r => r.state), ['In range', 'Out of range', 'Unknown']);
  assert.equal(draft.rows[0].label, '#1  SOL / USDC');
  assert.equal(draft.capital, '$4,000.00');
  assert.equal(draft.rows[0].net, '$60.74');
  assert.equal(draft.rows[0].price, '56.32');
  assert.equal(draft.rows[2].percent, null);
  assert.equal(english.active, 'Unknown');
  for (const unknown of [draft.active, draft.rows[2].net, draft.rows[2].price]) {
    assert.ok(Object.values(es).includes(unknown));
    assert.notEqual(unknown, 'Unknown');
  }
  const single = {...sample, rows: [sample.rows[0]]};
  assert.equal(present(single).title, '1 bands  ·  1 in range');
  const one = present(single, t);
  assert.equal(one.active, '$1,800.00');
  assert.match(one.title, /1/);
  assert.notEqual(one.title.replace(/\d+/g, '#'), draft.title.replace(/\d+/g, '#'));
});

test('empty, failed, and disconnected reads retain distinct messages and state IDs', async () => {
  const titles = new Set();
  for (const [scenario, title, note] of [
    ['Empty', 'No positions found', 'This completed sample read confirmed an empty Orca portfolio.'],
    ['Unavailable', 'Positions unavailable', 'The read failed. Your band count is unknown.'],
    ['Disconnected', 'Wallet disconnected', 'No portfolio requested.'],
  ]) {
    const data = await fixtures.read(scenario);
    const english = present(data);
    assert.deepEqual([english.title, english.note], [title, note]);
    const draft = present(data, createTranslator('es'));
    assert.equal(draft.kind, scenario.toLowerCase());
    assert.notEqual(draft.title, title);
    assert.notEqual(draft.note, note);
    assert.ok(Object.values(es).includes(draft.title));
    assert.ok(Object.values(es).includes(draft.note));
    titles.add(draft.title);
  }
  assert.equal(titles.size, 3);
});

test('monitor keeps localized messages across refresh and guide steps without changing navigation', async t => {
  assert.deepEqual(tabs, ['Bands', 'Capital', 'Fees', 'Learn', 'Wallet']);
  assert.deepEqual(scenarios, ['Bands', 'Empty', 'Unavailable', 'Disconnected']);
  const english = new Monitor(fixtures, assert.fail);
  const draft = new Monitor(fixtures, assert.fail, undefined, 'es-MX');
  t.after(() => draft.stop());
  assert.equal(english.get().walletStatus, 'MWA unavailable');
  assert.equal(draft.get().walletStatus, es['wallet.unavailable']);
  assert.notEqual(draft.get().walletStatus, 'MWA unavailable');
  assert.equal(draft.t('tab.learn'), es['tab.learn']);
  await draft.refresh();
  assert.equal(draft.get().portfolio.title, draft.t('portfolio.summary', {count: 3, inRange: 1}));
  english.select('Learn');
  draft.select('Learn');
  for (const heading of ['What is a band?', 'What changes outside?', 'How to monitor']) {
    assert.equal(english.lesson[0], heading);
    assert.equal(draft.get().tab, 'Learn');
    for (const [index, text] of draft.lesson.entries()) {
      assert.ok(Object.values(es).includes(text));
      assert.notEqual(text, english.lesson[index]);
    }
    assert.notEqual(draft.nextLabel, english.nextLabel);
    english.next();
    draft.next();
  }
  assert.equal(draft.get().tab, 'Bands');
});

test('offline Android toast has matching default and Spanish string resources', () => {
  function toast(folder) {
    const xml = fs.readFileSync(path.join(__dirname, 'res', folder, 'strings.xml'), 'utf8');
    const text = xml.match(/<string\b[^>]*\bname="no_browser"[^>]*>([^<]*)<\/string>/)?.[1];
    assert.ok(text?.trim(), folder);
    return text;
  }
  assert.equal(toast('values'), 'No browser available');
  assert.notEqual(toast('values-es'), 'No browser available');
  assert.match(fs.readFileSync(path.join(__dirname, 'MonitorActivity.java'), 'utf8'), /\bR\.string\.no_browser\b/);
});
