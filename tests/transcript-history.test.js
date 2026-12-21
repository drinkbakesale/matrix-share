'use strict';
// A long session must keep its start. The server streams new pane lines every 100ms, so one
// reply arrives as many small `output` chunks; when each chunk became its own block, the
// 1000-block cap deleted the beginning of the conversation and it could not be scrolled to.
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('vm');
const { createDocument } = require('./app-harness');
const { readFile } = require('./client-sources');

function load() {
  const document = createDocument(['terminal']);
  const viewer = document.getElementById('terminal');
  const context = vm.createContext({ document, JSON });
  context.window = context;
  vm.runInContext(readFile('matrix-transcript.js'), context);
  const transcript = context.MatrixTranscript.createTranscript({ viewer, document });
  return { viewer, transcript };
}

test('many streamed chunks do not push the start of the conversation out', () => {
  const { viewer, transcript } = load();
  transcript.output('> first question\nFIRST REPLY LINE\n', true);
  for (let i = 0; i < 1500; i += 1) transcript.output(`reply line ${i}\n`, false);
  assert.ok(viewer.textContent.includes('first question'));
  assert.ok(viewer.textContent.includes('FIRST REPLY LINE'));
  assert.ok(viewer.textContent.includes('reply line 1499'));
});

test('streamed chunks keep their order and turns stay separate blocks', () => {
  const { viewer, transcript } = load();
  transcript.output('> hello\n', true);
  transcript.output('part one\n', false);
  transcript.screen('spinner');
  transcript.output('part two\n', false);
  transcript.output('> next\nanswer\n', false);
  transcript.screen('spinner 2');
  const blocks = viewer.children.map(c => [c.className, c.textContent]);
  assert.deepEqual(blocks, [
    ['msg msg-human', 'hello'],
    ['msg msg-assistant', 'part one\npart two\n'],
    ['msg msg-human', 'next'],
    ['msg msg-assistant', '\nanswer\n'],
    ['msg msg-screen msg-assistant', 'spinner 2'],
  ]);
});
