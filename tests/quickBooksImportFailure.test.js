import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';

test('failure copy distinguishes saved history awaiting classification and does not blame the connection', async () => {
  const server = await createServer({configFile:false, server:{middlewareMode:true}, plugins:[react()]});
  try {
    const {default: Progress} = await server.ssrLoadModule('/src/components/common/QuickBooksImportProgress.jsx');
    const markup = renderToStaticMarkup(createElement(Progress, {progress:{active:false,status:'failed',stage:'classification_handoff',errorCode:'57014'},onRetry:()=>{},retryLabel:'Retry import'}));
    assert.match(markup, /history was saved/);
    assert.match(markup, /classification could not start/);
    assert.match(markup, /Retry import/);
    assert.doesNotMatch(markup, /Check the connection|animate-spin/);
    assert.match(markup, /aria-busy="false"/);
    assert.equal(renderToStaticMarkup(createElement(Progress, {progress:{active:false,status:'complete'}})), '');
  } finally { await server.close(); }
});
