import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import React from 'react';
import renderer, { act } from 'react-test-renderer';
import { transform } from 'esbuild';

test('actual confirmation modal shows month counts, section links and explicit second confirmation', async () => {
  const source = fs.readFileSync('src/pages/Admin/MonthlyReviewConsole.jsx', 'utf8');
  const start = source.indexOf('function FinalizeConfirmModal('), end = source.indexOf('\nfunction SectionCard(', start);
  const compiled = await transform(source.slice(start, end), { loader: 'jsx', jsxFactory: 'React.createElement' });
  const icon = () => null;
  const Modal = new Function('React', 'ClipboardCheck', 'Loader2', 'CheckCircle2', 'formatMonth', `${compiled.code}; return FinalizeConfirmModal;`)(React, icon, icon, icon, () => 'October 2026');
  const previousAct = globalThis.IS_REACT_ACT_ENVIRONMENT; globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  let root, reviewed = 0, confirmed = 0, section;
  const props = { open: true, month: '2026-10', businessName: "Pat's Test Account", finalizing: false,
    openItems: { items: ['a'], counts: { pending: 5, needs_review: 0, handled: 0 } },
    onReviewOpenItems: () => reviewed++, onNavigate: status => { section = status; }, onConfirm: () => confirmed++ };
  const text = node => typeof node === 'string' ? node : (node?.children || []).map(text).join('');
  const button = label => root.root.findAllByType('button').find(node => text(node) === label);
  try {
    await act(async () => { root = renderer.create(React.createElement(Modal, props)); });
    assert.match(text(root.toJSON()), /Pat's Test Account.*October 2026/);
    assert.equal(button('Approve Books').props.disabled, true);
    await act(async () => button('Pending: 5').props.onClick()); assert.equal(section, 'pending');
    await act(async () => button('Approve with open items').props.onClick()); assert.equal(reviewed, 1); assert.equal(confirmed, 0);
    await act(async () => root.update(React.createElement(Modal, { ...props, confirmOpenItems: true })));
    assert.match(text(root.toJSON()), /Confirm approval with these open items for Pat's Test Account, October 2026/);
    await act(async () => button('Confirm approval with open items').props.onClick()); assert.equal(confirmed, 1);
  } finally { if (root) await act(async () => root.unmount()); globalThis.IS_REACT_ACT_ENVIRONMENT = previousAct; }
});
