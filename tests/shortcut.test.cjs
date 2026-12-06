'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { fetch, startServer, root } = require('./helpers.cjs');
const source = fs.readFileSync(path.join(root, 'tools/shortcuts/save-to-nas.json'));
const workflow = JSON.parse(source);
const hash = b => crypto.createHash('sha256').update(b).digest('hex');

test('downloadable shortcut is signed for anyone and matches the reviewed workflow source', () => {
  const dir = path.join(root, 'app/www/shortcuts');
  const file = fs.readFileSync(path.join(dir, 'save-to-nas.shortcut'));
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'save-to-nas.meta.json')));
  assert.equal(file.subarray(0, 4).toString(), 'AEA1', 'An unsigned plist is not importable');
  assert.equal(meta.source_sha256, hash(source)); assert.equal(meta.signed_sha256, hash(file));
  assert.equal(meta.mode, 'anyone'); assert.equal(meta.payload_verified, true); assert.equal(meta.size, file.length);
});

test('share sheet shortcut has one setup question, encoded input and clipboard fallback', () => {
  assert.deepEqual(workflow.WFWorkflowTypes, ['ActionExtension']);
  assert.equal(workflow.WFWorkflowNoInputBehavior.Name, 'GetClipboard');
  assert.equal(workflow.WFWorkflowImportQuestions.length, 1);
  const q = workflow.WFWorkflowImportQuestions[0];
  assert.equal(q.ParameterKey, 'WFTextActionText');
  assert.match(workflow.WFWorkflowActions[q.ActionIndex].WFWorkflowActionParameters[q.ParameterKey], /add\?text=$/);
  assert.equal(workflow.WFWorkflowActions[1].WFWorkflowActionParameters.WFInput.Value.Type, 'ExtensionInput');
  assert.equal(workflow.WFWorkflowActions.at(-1).WFWorkflowActionIdentifier, 'is.workflow.actions.openurl');
});

test('workflow variable wiring preserves Chinese, spaces, ampersands and links for direct and CGI NAS entrances', () => {
  const text = '分享标题：你好 & 世界\nhttps://v.douyin.com/example/?a=1&b=2#片段';
  for (const base of ['http://192.168.1.10:8866/', 'https://nas.example/cgi/ThirdParty/DouyinDL/index.cgi/']) {
    const outputs = new Map();
    let result;
    const value = v => {
      if (v?.WFSerializationType === 'WFTextTokenAttachment') return v.Value.Type === 'ExtensionInput' ? text : outputs.get(v.Value.OutputUUID);
      if (v?.WFSerializationType === 'WFTextTokenString') {
        return v.Value.string.replace(/\ufffc/g, (_, offset) => outputs.get(v.Value.attachmentsByRange[`{${offset}, 1}`].OutputUUID));
      }
      return v;
    };
    for (const action of workflow.WFWorkflowActions) {
      const p = action.WFWorkflowActionParameters;
      switch (action.WFWorkflowActionIdentifier) {
        case 'is.workflow.actions.gettext': result = base + 'add?text='; break;
        case 'is.workflow.actions.urlencode': result = encodeURIComponent(value(p.WFInput)); break;
        case 'is.workflow.actions.url': result = value(p.WFURLActionURL); break;
        case 'is.workflow.actions.openurl': result = value(p.WFInput); break;
        default: assert.fail('Unexpected action');
      }
      if (p.UUID) outputs.set(p.UUID, result);
    }
    assert.equal(new URL(result).searchParams.get('text'), text);
    assert.equal(new URL(result).pathname, new URL('add', base).pathname);
  }
});

test('import endpoint serves the checked-in signed bytes, filename and MIME type', async (t) => {
  const { base } = await startServer(t);
  const setup = await (await fetch(base + '/api/setup')).json(); assert.equal(setup.shortcutAvailable, true);
  const res = await fetch(base + '/api/shortcut'); assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/x-apple-shortcut');
  assert.match(res.headers.get('content-disposition'), /\.shortcut/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), fs.readFileSync(path.join(root, 'app/www/shortcuts/save-to-nas.shortcut')));
});
