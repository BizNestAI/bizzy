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
    const active = renderToStaticMarkup(createElement(Progress, {progress:{active:true,stage:'tax_classification',unit:'transactions',total:1395,completed:664,startedAt:new Date(Date.now()-12*60000).toISOString(),attempt:3}}));
    assert.match(active,/664 of 1,395 transactions processed/);
    assert.match(active,/12 minutes elapsed/);
    assert.match(active,/reliable time estimate is not available/);
    assert.match(active,/leave this page or close the tab/);
    assert.doesNotMatch(active,/Estimated classification time remaining:/);

  } finally { await server.close(); }
});
