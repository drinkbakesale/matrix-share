// The listener's "hey type" rules (server/lib/eink/wake.js).
const test = require('node:test');
const assert = require('node:assert');
const wake = require('../server/lib/eink/wake');

test('the wake phrase opens the transcript, in any case or punctuation', () => {
  for (const t of ['hey type hello', 'Hey, type: hello', 'HEY TYPE... hello', '  "Hey type!" hello', 'Hey-type hello', 'hey  type,hello']) {
    assert.deepEqual(wake.parse(t), { wake: true, text: 'hello' }, t);
  }
});

test('only whole words at the start count', () => {
  for (const t of ['Hey typewriter is broken', 'They type fast', 'So hey type hello', 'hey', 'type hello', 'Thank you.', 'hello hey type world']) {
    assert.deepEqual(wake.parse(t), { wake: false, text: '' }, t);
  }
});

test('the words keep their own punctuation; internal mentions stay', () => {
  assert.equal(wake.parse('Hey type. Fix the build, then say "hey type" twice.').text, 'Fix the build, then say "hey type" twice.');
  assert.equal(wake.parse('hey type — 3 tests fail').text, '3 tests fail');
  assert.equal(wake.parse('Hey type, don’t stop').text, 'don’t stop');
});

test('the wake phrase alone means the words come next', () => {
  for (const t of ['Hey type.', 'hey type', 'Hey, type?!', 'Hey type [BLANK_AUDIO]']) {
    assert.deepEqual(wake.parse(t), { wake: true, text: '' }, t);
  }
});

test('armed: the next clip is taken without the phrase, a repeated phrase is stripped', () => {
  assert.deepEqual(wake.parse('fix the tests', { armed: true }), { wake: true, text: 'fix the tests' });
  assert.deepEqual(wake.parse('Hey type, fix the tests', { armed: true }), { wake: true, text: 'fix the tests' });
  assert.deepEqual(wake.parse('[BLANK_AUDIO]', { armed: true }), { wake: false, text: '' });
  assert.deepEqual(wake.parse('', { armed: true }), { wake: false, text: '' });
});

test('recogniser noise notes are removed', () => {
  assert.equal(wake.clean(' (music) [BLANK_AUDIO] *laughs* ♪ la ♪ '), '');
  assert.equal(wake.clean('hey   type [noise] go'), 'hey type go');
  assert.deepEqual(wake.parse('(coughs) hey type go'), { wake: true, text: 'go' });
  assert.deepEqual(wake.parse(null), { wake: false, text: '' });
});

test('listen mode: every clip with words is kept, silence filler is dropped, a spoken "hey type" is stripped', () => {
  assert.equal(wake.listen('Fix the login test.'), 'Fix the login test.');
  assert.equal(wake.listen('Hey type, fix it'), 'fix it');
  assert.equal(wake.listen('okay'), 'okay');
  assert.equal(wake.listen('Thank you for the fix'), 'Thank you for the fix');
  for (const t of ['Thank you.', 'Thanks for watching!', 'you', 'Bye.', 'Subtitles by the Amara.org community', '[BLANK_AUDIO]', '', null, 'Hey type.']) {
    assert.equal(wake.listen(t), '', String(t));
  }
});
