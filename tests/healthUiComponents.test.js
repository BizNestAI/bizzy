import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { create, act } from 'react-test-renderer';
import { build } from 'esbuild';
import { FORECAST_COLORS } from '../src/utils/forecast/forecastPresentation.js';
const require = createRequire(import.meta.url);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.localStorage = { getItem: key => key === 'currentBusinessId' ? globalThis.__healthTest?.business.id : null };
globalThis.document = { addEventListener() {}, removeEventListener() {} };
const summary = { data_status: 'available', snapshot: { last_successful_refresh_at: '2026-11-07T12:00:00Z' }, metrics: { total_revenue: 975, total_expenses: 5221.32, net_profit: -4215.82, profit_margin: -432.39, top_spending_category: { name: 'Rent' } }, prior_month: { data_status: 'available', metrics: { total_revenue: 3892.45, total_expenses: 5106.99, net_profit: -1214.54, profit_margin: -31.2 } }, expense_breakdown: [{ category: 'Rent', amount: 1836.78 }, { category: 'Meals', amount: 1307.09 }, { category: 'Software', amount: 825.26 }, { category: 'Insurance', amount: 325.92 }, { category: 'Other', amount: 926.27 }] };
const rows = Array.from({length:12},(_,i)=>({year:i<3?2025:2026,month:(i+9)%12+1,revenue:i===11?975:1000,profit:i===11?-4215.82:1200,found:true}));
const result = await build({ stdin: { contents: `export {default as Page} from './src/pages/accounting/AccountingDashboard.jsx';export {default as Kpis} from './src/components/Accounting/FinancialKPICards.jsx';export {default as Revenue} from './src/components/Accounting/RevenueChart.jsx';export {default as Profit} from './src/components/Accounting/NetProfitChart.jsx';export {default as Expenses} from './src/components/Accounting/ExpenseBreakdownChart.jsx';export {default as ChartTooltip} from './src/components/Accounting/HealthChartTooltip.jsx';export {default as Strip} from './src/components/Accounting/HealthKpiStrip.jsx';`, resolveDir: fileURLToPath(new URL('..',import.meta.url)), loader:'jsx' }, bundle:true,write:false,platform:'node',format:'cjs',jsx:'automatic',external:['react','react/jsx-runtime'],loader:{'.css':'empty'},define:{'import.meta.env.MODE':'"production"'},plugins:[{name:'health-boundaries',setup(b){b.onResolve({filter:/safeFetch\.js$|apiBase\.js$|demoClient\.js$|BusinessContext(?:\.jsx)?$|AuthContext\.jsx$|AdminViewContext\.jsx$|RightExtrasContext$|useIntegrationManager\.js$|useModuleTheme$|useFinancialPeriod\.js$|AgendaWidget\.jsx$|ReconciliationStatusWidget\.jsx$|^react-router-dom$|^recharts$/},a=>({path:a.path,namespace:'health-test'}));b.onLoad({filter:/.*/,namespace:'health-test'},a=>{const p=a.path;let contents;
if(p==='recharts')contents=`import React from 'react';${['ResponsiveContainer','ComposedChart','Area','Line','XAxis','YAxis','Tooltip','CartesianGrid','ReferenceLine','ReferenceDot','BarChart','Bar','Cell','PieChart','Pie'].map(n=>`export const ${n}=({content,...props})=>React.createElement('${n.toLowerCase()}',props,props.children);`).join('\n')}`;
else if(p.includes('safeFetch'))contents='export const safeFetch=(...args)=>globalThis.__healthTest.fetch(...args);';
else if(p.includes('apiBase'))contents='export const apiFetch=async(...args)=>new Response(JSON.stringify(await globalThis.__healthTest.fetch(...args)),{headers:{"Content-Type":"application/json"}});';
else if(p.includes('demoClient'))contents='export const shouldUseDemoData=()=>false;export const shouldForceLiveData=()=>true;export const getDemoData=()=>({});';
else if(p.includes('BusinessContext'))contents='export const useBusiness=()=>({currentBusiness:globalThis.__healthTest.business,businessId:globalThis.__healthTest.business.id,loading:false});';
else if(p.includes('AdminView'))contents='export const useAdminView=()=>({active:false,loading:false});';
else if(p.includes('AuthContext'))contents='const user={id:"test"};export const useAuth=()=>({user,loading:false});';
else if(p.includes('RightExtras'))contents='const noop=()=>{};export const useRightExtras=()=>({setRightExtras:noop});';
else if(p.includes('useIntegration'))contents='export default ()=>({getStatus:()=>({status:"connected"})});';
else if(p.includes('useFinancialPeriod'))contents='const setYearMonth=()=>{};export default ()=>({...{year:2026,month:9},...globalThis.__healthTest?.period,setYearMonth});';
else if(p.includes('useModuleTheme'))contents='export default ()=>({});';
else if(p==='react-router-dom')contents='const noop=()=>{};export const useNavigate=()=>noop;';
else contents='export default ()=>null;';return {contents,loader:'js'};});}}] });
const module={exports:{}};new Function('require','module','exports',result.outputFiles[0].text)(require,module,module.exports);const C=module.exports;
let serial=0;
function setup(fetch) { globalThis.__healthTest={ business:{id:'health-test-'+(++serial)},fetch:fetch|| (async url=>url.includes('monthly-summary')?structuredClone(summary):url.includes('available-months')?{months:[{month:'2026-09-01',has_activity:true,last_refreshed_at:'2026-11-07T12:00:00Z'}]}:url.includes('window-coverage')?{complete:true,covered_count:12,months_total:12}:url.includes('backfill/status')?{status:'idle'}:url.includes('/series')?{revenue:rows,profit:rows}:url.includes('/pulse')?{ok:true,status:'not_generated',request_id:'test',brief:null}:{} )}; }
async function mount(Component,props={}){let r;await act(async()=>{r=create(React.createElement(Component,props));});return r;}
const text = r=>JSON.stringify(r.toJSON());
async function close(r){await act(async()=>r.unmount());}
test('three connected primary metrics preserve source values; margin is nested and category excluded',async()=>{setup();const r=await mount(C.Kpis);try{const primary=r.root.findAll(n=>n.type==='section');assert.equal(primary.length,3);assert.match(text(r),/\$975.00/);assert.match(text(r),/\$5,221.32/);assert.match(text(r),/-\$4,215.82/);assert.equal(primary[2].findAllByProps({className:'health-margin'}).length,1);assert.match(text(r),/-432.4%/);assert.doesNotMatch(text(r),/Rent|Top Spending Category/);assert.match(text(r),/other income or expenses/);}finally{await close(r);}});
test('delta arrows show actual direction while financial favorability distinguishes expenses and profits',async()=>{setup();const r=await mount(C.Kpis);try{const delta=r.root.findAll(n=>typeof n.props.className==='string'&&n.props.className.startsWith('health-delta'));assert.equal(delta[0].props.className.includes('health-unfavorable'),true);assert.equal(delta[1].props.className.includes('health-unfavorable'),true);assert.equal(delta[2].props.className.includes('health-unfavorable'),true);assert.equal(delta[1].findAllByType('span')[1].children[0], '↑');}finally{await close(r);}
setup(async()=>({...structuredClone(summary),metrics:{...summary.metrics,total_revenue:5000,total_expenses:4000,net_profit:-500,profit_margin:0.5}}));const improved=await mount(C.Kpis);try{assert.ok(improved.root.findAllByProps({className:'health-favorable'}).length===0);const deltas=improved.root.findAll(n=>typeof n.props.className==='string'&&n.props.className.startsWith('health-delta'));assert.ok(deltas.every(n=>n.props.className.includes('health-favorable')));assert.match(text(improved),/0.5%/);}finally{await close(improved);}});
test('charts preserve dates/values and use shared palette, selected wording, axes and expense totals',async()=>{setup();for(const [name,chart] of [['Revenue','composedchart'],['Profit','barchart'],['Expenses','piechart']]){const r=await mount(C[name],{year:2026,month:9});try{const t=text(r);assert.doesNotMatch(t,/QuickBooks|Current/);if(name!=='Expenses'){const data=r.root.findByType(chart).props.data;assert.equal(data.length,12);assert.equal(data[0].month,'Oct');assert.equal(data.at(-1).month,'Sep');assert.equal(data.at(-1)[name==='Revenue'?'revenue':'profit'],name==='Revenue'?975:-4215.82);assert.equal(r.root.findByType('yaxis').props.width,70);assert.match(t,/Selected/);if(name==='Profit'){const cells=r.root.findAllByType('cell');assert.equal(cells[0].props.fill,FORECAST_COLORS.positive);assert.equal(cells.at(-1).props.fill,FORECAST_COLORS.negative);}}else{assert.match(t,/Largest category: /);assert.match(t,/1,836.78/);assert.match(t,/5,221.32/);assert.equal(r.root.findAllByType('cell')[0].props.fill,FORECAST_COLORS.expenses);}}finally{await close(r);}}});
test('historical page heading, source badge, freshness, selected month and refresh controls share one workspace',async()=>{setup();const r=await mount(C.Page);try{assert.equal(r.root.findAllByType('h1').length,1);assert.equal(r.root.findByType('h1').children[0],'Financial Health');assert.match(text(r),/September 2026/);assert.match(text(r),/Cash-basis QuickBooks/);assert.match(text(r),/Last refreshed/);assert.equal(r.root.findAllByProps({className:'operating-forecast health-snapshot'}).length,1);const refresh=r.root.findAllByType('button').find(n=>n.props['aria-label']==='Refresh live data');assert.equal(refresh.props.className,'forecast-icon-button');assert.equal(refresh.props.title,undefined);assert.equal(r.root.findByProps({'aria-label':'Selected financial month'}).props['aria-haspopup'],'listbox');}finally{await close(r);}});
test('loading, empty and failed KPI states keep three columns without fabricated values',async()=>{setup(()=>new Promise(()=>{}));let r=await mount(C.Kpis);try{assert.equal(r.root.findByProps({'aria-label':'Monthly financial summary'}).props['aria-busy'],true);assert.equal(r.root.findAllByType('section').length,3);}finally{await close(r);}setup(async()=>({data_status:'missing',metrics:{}}));r=await mount(C.Kpis);try{assert.doesNotMatch(text(r),/\$0.00/);assert.match(text(r),/Selected month unavailable/);}finally{await close(r);}setup(async()=>{throw Error('failed');});r=await mount(C.Kpis);try{assert.match(text(r),/Financial data couldn’t load/);}finally{await close(r);}});
test('dark chart tooltip preserves signed cents and never formats negative currency as dollar-minus',async()=>{setup();const r=await mount(C.ChartTooltip,{active:true,kind:'profit',label:'Sep',payload:[{dataKey:'profit',value:-4215.82,payload:{fullMonth:'Sep 2026'}}]});try{assert.match(text(r),/-\$4,215.82/);assert.match(text(r),/Sep 2026/);assert.equal(r.root.findByProps({className:'forecast-series-dot'}).props.style.background,FORECAST_COLORS.negative);}finally{await close(r);}});
test('partial history keeps missing values null and empty fallback does not invent zero activity',async()=>{setup(async url=>url.includes('/series')?{revenue:rows.map((r,i)=>({...r,found:i>6})),profit:rows.map((r,i)=>({...r,found:i>6}))}:{});for(const [name,chart,key] of [['Revenue','composedchart','revenue'],['Profit','barchart','profit']]){const r=await mount(C[name]);try{const data=r.root.findByType(chart).props.data;assert.equal(data[0][key],null);assert.notEqual(data.at(-1)[key],null);}finally{await close(r);}}setup(async()=>({metrics:{}}));for(const name of ['Revenue','Profit']){const r=await mount(C[name]);try{assert.match(text(r),/No (revenue|profit) history available/);}finally{await close(r);}}});
test('expense donut retains gross amounts and discloses credits separately; negative revenue retains signed axis domain',async()=>{setup(async()=>({...structuredClone(summary),expense_adjustments:[{amount:-25}],expense_display_totals:{net_expenses:5196.32}}));let r=await mount(C.Expenses);try{const data=r.root.findByType('pie').props.data;assert.equal(Math.round(data.reduce((sum,n)=>sum+n.value,0)*100),522132);assert.match(text(r),/Less: refunds and credits/);assert.match(text(r),/-\$25.00/);assert.match(text(r),/5,196.32/);}finally{await close(r);}setup(async()=>({revenue:rows.map(n=>({...n,revenue:-100}))}));r=await mount(C.Revenue);try{assert.ok(r.root.findByType('yaxis').props.domain[0]<0);}finally{await close(r);}});
test('undefined profit margin at zero revenue is unavailable rather than zero percent',async()=>{setup(async()=>({...structuredClone(summary),metrics:{...summary.metrics,total_revenue:0,total_expenses:100,net_profit:-100,profit_margin:null}}));const r=await mount(C.Kpis);try{const margin=r.root.findByProps({className:'health-margin'});assert.match(JSON.stringify(margin.findByType('strong').children),/—/);assert.equal(margin.findAll(n=>typeof n.props.className==='string'&&n.props.className.startsWith('health-delta')).length,0);}finally{await close(r);}});
test('successful refresh emits a four-second toast instead of a persistent banner',async()=>{setup();const fetch=globalThis.__healthTest.fetch;globalThis.__healthTest.fetch=async(url,...args)=>url.includes('/health/refresh')?structuredClone(summary):fetch(url,...args);const previousWindow=globalThis.window,events=[];globalThis.window={dispatchEvent:event=>{events.push(event);return true;}};const r=await mount(C.Page);try{const button=r.root.findAllByType('button').find(n=>n.props['aria-label']==='Refresh live data');await act(async()=>button.props.onClick());assert.equal(events.length,1);assert.equal(events[0].type,'bizzy:toast');assert.equal(events[0].detail.severity,'success');assert.equal(events[0].detail.title,'QuickBooks data refreshed.');assert.equal(events[0].detail.timeout,4000);assert.doesNotMatch(text(r),/QuickBooks data refreshed/);}finally{await close(r);globalThis.window=previousWindow;}});
test('failed refresh retains the error state without emitting a success toast',async()=>{setup();const fetch=globalThis.__healthTest.fetch;globalThis.__healthTest.fetch=async(url,...args)=>{if(url.includes('/health/refresh'))throw Error('refresh failed');return fetch(url,...args);};const previousWindow=globalThis.window,events=[];globalThis.window={dispatchEvent:event=>{events.push(event);return true;}};const r=await mount(C.Page);try{await act(async()=>r.root.findAllByType('button').find(n=>n.props['aria-label']==='Refresh live data').props.onClick());assert.equal(events.length,0);assert.match(text(r),/Unable to load financial data/);}finally{await close(r);globalThis.window=previousWindow;}});

test('month changes never flash missing-snapshot notice before the selected response settles', async () => {
  setup();
  const normal = globalThis.__healthTest.fetch;
  const waiting = [];
  globalThis.__healthTest.fetch = async url => url.includes('monthly-summary')
    ? new Promise((resolve, reject) => waiting.push({ resolve, reject })) : normal(url);
  let r = await mount(C.Page);
  try {
    assert.doesNotMatch(text(r), /No QuickBooks snapshot has been imported/);
    await act(async () => { waiting.splice(0).forEach(request => request.resolve({ data_status: 'missing', metrics: {} })); });
    assert.match(text(r), /No QuickBooks snapshot has been imported/);
    globalThis.__healthTest.period = { year: 2026, month: 10 };
    await act(async () => r.update(React.createElement(C.Page)));
    assert.doesNotMatch(text(r), /No QuickBooks snapshot has been imported/);
    await act(async () => { waiting.splice(0).forEach(request => request.resolve(structuredClone(summary))); });
    assert.doesNotMatch(text(r), /No QuickBooks snapshot has been imported/);
    globalThis.__healthTest.period = { year: 2026, month: 11 };
    await act(async () => r.update(React.createElement(C.Page)));
    assert.doesNotMatch(text(r), /No QuickBooks snapshot has been imported/);
    await act(async () => { waiting.splice(0).forEach(request => request.resolve({ data_status: 'missing', metrics: {} })); });
    assert.match(text(r), /No QuickBooks snapshot has been imported/);
    globalThis.__healthTest.period = { year: 2026, month: 12 };
    await act(async () => r.update(React.createElement(C.Page)));
    assert.doesNotMatch(text(r), /No QuickBooks snapshot has been imported/);
    await act(async () => { waiting.splice(0).forEach(request => request.reject(Error('offline'))); });
    assert.doesNotMatch(text(r), /No QuickBooks snapshot has been imported/);
  } finally { await close(r); }
});

test('Health brief follows the selected month and never displays a late response from the previous month', async () => {
  setup();
  const normal = globalThis.__healthTest.fetch;
  const waiting = [];
  globalThis.__healthTest.fetch = url => url.includes('/pulse?')
    ? new Promise(resolve => waiting.push({ url, resolve })) : normal(url);
  const r = await mount(C.Page);
  const brief = (month, summary) => ({ ok: true, status: 'available', request_id: 'brief-test', brief: {
    id: summary, reporting_month: `2026-${month}-01`, cadence: 'final', generated_at: '2026-11-30T00:00:00Z',
    content: { revenue_summary: summary, variance_from_forecast: "no forecast data", business_insights: [] }
  }});
  try {
    assert.match(waiting[0].url, /year=2026&month=9/);
    const september = waiting.shift();
    globalThis.__healthTest.period = { year: 2026, month: 10 };
    await act(async () => r.update(React.createElement(C.Page)));
    await act(async () => september.resolve(brief('09', 'September-only brief')));
    assert.doesNotMatch(text(r), /September-only brief/);
    await act(async () => waiting.shift().resolve(brief('10', 'October-only brief')));
    assert.match(text(r), /October-only brief/);
    assert.doesNotMatch(text(r), /no forecast data|Final monthly brief|Cash basis/i);
    globalThis.__healthTest.period = { year: 2026, month: 11 };
    await act(async () => r.update(React.createElement(C.Page)));
    assert.doesNotMatch(text(r), /October-only brief/);
    await act(async () => waiting.shift().resolve({ ok: true, status: 'not_generated', request_id: 'brief-missing', brief: null }));
    assert.match(text(r), /month-end performance summary for Nov 2026 is being prepared/);
  } finally { await close(r); }
});

test('unfinalized Health month shows the month-end summary placeholder', async () => {
  setup(); const normal = globalThis.__healthTest.fetch;
  globalThis.__healthTest.fetch = url => url.includes('/pulse?') ? { ok: true, status: 'awaiting_finalization', request_id: 'unfinalized', brief: null } : normal(url);
  const r = await mount(C.Page);
  try { assert.match(text(r), /Month-End performance summary will appear here once the books are finalized/); }
  finally { await close(r); }
});

test('initial period resolution shows the Health layout skeleton instead of a text-only loader', async () => {
  setup();
  globalThis.__healthTest.period = { initializing: true };
  const r = await mount(C.Page);
  try {
    assert.match(text(r), /Financial Health/);
    assert.doesNotMatch(text(r), /Loading financial period/);
    assert.equal(r.root.findByProps({ 'aria-label': 'Loading financial health' }).props['aria-busy'], 'true');
    assert.equal(r.root.findAllByProps({ className: 'health-skeleton health-kpi-skeleton' }).length, 3);
  } finally { await close(r); }
});

test('history coverage and import stay anchored to today while browsing older months', async () => {
  setup();
  const normal = globalThis.__healthTest.fetch;
  const calls = [];
  let complete = true;
  globalThis.__healthTest.period = { year: 2025, month: 12 };
  globalThis.__healthTest.fetch = async (url, options) => {
    calls.push({ url, options });
    if (url.includes('window-coverage')) return { complete, covered_count: complete ? 12 : 11, months_total: 12, missing_months: complete ? [] : ['2026-01'] };
    if (url.includes('/backfill/start')) return { status: 'completed' };
    return normal(url, options);
  };
  const previousWindow = globalThis.window, events = [];
  globalThis.window = { dispatchEvent: event => { events.push(event); return true; } };
  const r = await mount(C.Page);
  try {
    const now = new Date();
    const coverage = new URL(calls.find(call => call.url.includes('window-coverage')).url, 'http://localhost');
    assert.equal(coverage.searchParams.get('year'), String(now.getFullYear()));
    assert.equal(coverage.searchParams.get('month'), String(now.getMonth() + 1));
    assert.doesNotMatch(text(r), /Import missing QuickBooks history through/);
    complete = false;
    // A refresh reloads coverage, without changing the older selected month.
    await act(async () => r.root.findAllByType('button').find(n => n.props['aria-label'] === 'Refresh live data').props.onClick());
    await act(async () => r.root.findAllByType('button').find(n => n.children.includes('Import missing history')).props.onClick());
    const request = calls.find(call => call.url.includes('/backfill/start')).options.body;
    assert.equal(request.anchor_year, now.getFullYear());
    assert.equal(request.anchor_month, now.getMonth() + 1);
    const toast = events.find(event => event.detail.title.startsWith('Importing missing'));
    assert.equal(toast.detail.timeout, 4000);
    assert.doesNotMatch(text(r), /Importing missing QuickBooks history/);
  } finally { await close(r); globalThis.window = previousWindow; }
});
