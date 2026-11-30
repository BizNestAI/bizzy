/* global process */
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';
import React from 'react';
import renderer,{act} from 'react-test-renderer';

export async function renderManualPostingPreview(props) {
 const directory=fs.mkdtempSync('/private/tmp/bizzi-preview-ui-');
 const outfile=path.join(directory,'component.mjs');
 await build({entryPoints:['src/components/Accounting/ManualQuickBooksPostingWorkflow.jsx'],outfile,bundle:true,platform:'node',format:'esm',packages:'external',plugins:[{name:'no-browser-or-network',setup(plugin){
  plugin.onResolve({filter:/^react-dom$/},()=>({path:'portal',namespace:'mock'}));
  plugin.onResolve({filter:/bookkeepingClient\.js$/},()=>({path:'client',namespace:'mock'}));
  plugin.onLoad({filter:/.*/,namespace:'mock'},args=>({contents:args.path==='portal'?'export const createPortal=node=>node;':'export const linkExistingQuickBooksTransaction=()=>{throw Error("Unexpected network")};export const postTransactionToQuickBooks=linkExistingQuickBooksTransaction;export const saveCreditCardInflowResolution=linkExistingQuickBooksTransaction;'}));
 }}]});
 fs.symlinkSync(path.join(process.cwd(),'node_modules'),path.join(directory,'node_modules'),'dir');
 const Component=(await import(pathToFileURL(outfile))).default;
 const previousDocument=globalThis.document,previousAct=globalThis.IS_REACT_ACT_ENVIRONMENT;
 globalThis.document={body:{}};globalThis.IS_REACT_ACT_ENVIRONMENT=true;
 let root;await act(async()=>{root=renderer.create(React.createElement(Component,props));});
 const text=node=>typeof node==='string'?node:(node?.children||[]).map(text).join('');
 return {
  text:()=>text(root.toJSON()),
  panel:()=>root.root.findAllByType('div').find(node=>node.props.className?.includes('max-h-[calc(100dvh-3rem)]')),
  async click(label){const button=root.root.findAllByType('button').find(b=>text(b)===label);if(!button)throw Error(`Missing ${label}: ${text(root.toJSON())}`);if(button.props.disabled)throw Error(`Disabled ${label}`);await act(async()=>{await button.props.onClick();});},
  async doubleClick(label){const button=root.root.findAllByType('button').find(b=>text(b)===label);if(!button||button.props.disabled)throw Error(`Unavailable ${label}`);await act(async()=>{await Promise.all([button.props.onClick(),button.props.onClick()]);});},
  async confirmSeparate(){const input=root.root.findAllByType('input').find(i=>i.props.type==='checkbox');if(!input)throw Error('No separate-charge checkbox');await act(async()=>input.props.onChange({target:{checked:true}}));},
  async close(){await act(async()=>root.unmount());globalThis.document=previousDocument;globalThis.IS_REACT_ACT_ENVIRONMENT=previousAct;fs.rmSync(directory,{recursive:true,force:true});},
 };
}
