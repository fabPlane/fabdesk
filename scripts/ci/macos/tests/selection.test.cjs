const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '../../../..');
function extract(name, start) {
  const lines = fs.readFileSync(path.join(root, '.github/workflows', name), 'utf8').split('\n');
  const index = lines.findIndex(line => line.trim().startsWith(start));
  assert(index >= 0);
  return lines.slice(index).map(line => line.replace(/^            /, '')).join('\n');
}
const AsyncFunction = Object.getPrototypeOf(async function() {}).constructor;
const select = new AsyncFunction('inputs', 'core', 'context', 'github', extract('select-macos-runner.yml', 'const fallback'));
const release = new AsyncFunction('core', 'context', 'github', extract('release-macos-runner.yml', 'const ref'));
const context = {repo: {owner:'fabPlane', repo:'fabdesk'}, sha:'source', runId:42, eventName:'schedule', ref:'refs/heads/main', payload:{}};
function mock(state = null) {
  const commits = {source:{tree:{sha:'tree'}, message:'code'}};
  let ref = null, serial = 0;
  if (state) { ref='initial'; commits.initial={tree:{sha:'tree'}, message:JSON.stringify(state)}; }
  const error = status => Object.assign(new Error('API error'), {status});
  const api = {rest:{git:{
    getRef: async () => {if (!ref) throw error(404); return {data:{object:{sha:ref}}};},
    getCommit: async ({commit_sha}) => ({data:{...commits[commit_sha],tree:{sha:commits[commit_sha].tree.sha||commits[commit_sha].tree}}}),
    createCommit: async data => {const sha='c'+(++serial); commits[sha]=data; return {data:{sha}};},
    createRef: async ({sha}) => {if(ref) throw error(422); ref=sha;},
    updateRef: async ({sha,force}) => {assert.equal(force,false); if(commits[sha].parents[0]!==ref) throw error(422); ref=sha;},
  }}, request:async () => ({data:{status:api.ownerStatus||'in_progress'}})};
  api.state=()=>ref?JSON.parse(commits[ref].message):null;
  return api;
}
function core() {return {outputs:{},setOutput(k,v){this.outputs[k]=v;},info(){},warning(){}};}
const inputs={mode:'auto',fallback:'blacksmith-6vcpu-macos-15',memory:0,ios:false};
function healthy() {process.env.MAC_RUNNER_HEARTBEAT=String(Math.floor(Date.now()/1000)); process.env.MAC_RUNNER_MEMORY_MIB='10240';process.env.MAC_RUNNER_IOS_READY='1';process.env.GITHUB_RUN_ATTEMPT='1';process.env.GITHUB_WORKFLOW_REF='fabPlane/fabdesk/.github/workflows/release.yml@refs/heads/main';}
(async()=>{
  // The nightly's pre-version snapshot was fresh at dispatch but stale after
  // the metadata job. Check the real selector with both recorded clocks.
  const releaseWorkflow = fs.readFileSync(path.join(root, '.github/workflows/release.yml'), 'utf8');
  const job = id => {
    const found = releaseWorkflow.match(new RegExp(`^  ${id}:\\n([\\s\\S]*?)(?=^  [\\w-]+:|$(?![\\s\\S]))`, 'm'));
    assert(found, `missing release job ${id}`);
    return found[1];
  };
  const earlySelector = job('select-build-macos-runner');
  const gate = /    if: inputs\.channel == 'internal' \|\| vars\.RELEASE_PUBLISHING_ENABLED == 'true'/;
  assert.match(job('version'), gate);
  assert.match(earlySelector, gate);
  assert.doesNotMatch(earlySelector, /^    needs:/m);
  assert.match(job('build'), /^    needs: \[version, select-build-linux-runner, select-build-macos-runner\]/m);
  const cleanup = job('release-build-macos-runner');
  assert.match(cleanup, /^    needs: \[select-build-macos-runner, build\]/m);
  assert.match(cleanup, /if: always\(\) && needs\.select-build-macos-runner\.outputs\.lease != ''/);
  const originalNow = Date.now;
  try {
    healthy();
    process.env.MAC_RUNNER_HEARTBEAT='1798413754';
    const early = mock(), earlyOut = core();
    Date.now = () => 1798413770 * 1000;
    await select(inputs, earlyOut, context, early);
    assert.equal(early.state().state,'reserved');
    const late = mock(), lateOut = core();
    Date.now = () => 1798413898 * 1000;
    await select(inputs, lateOut, context, late);
    assert.equal(JSON.parse(lateOut.outputs.runner),inputs.fallback);
    assert.equal(late.state(),null);
  } finally {
    Date.now = originalNow;
  }
  for(const value of ['0','bad',String(Math.floor(Date.now()/1000)-46),String(Math.floor(Date.now()/1000)+60)]) {
    healthy();process.env.MAC_RUNNER_HEARTBEAT=value;const api=mock(),out=core();await select(inputs,out,context,api);assert.equal(JSON.parse(out.outputs.runner),inputs.fallback);assert.equal(api.state(),null);
  }
  for(const changes of [{mode:'blacksmith'},{memory:20000}]) {
    healthy();const api=mock(),out=core();await select({...inputs,...changes},out,context,api);assert.equal(api.state(),null);
  }
  healthy();process.env.MAC_RUNNER_IOS_READY='0';{const api=mock();await select({...inputs,ios:true},core(),context,api);assert.equal(api.state(),null);}
  healthy();{const api=mock();await select(inputs,core(),{...context,eventName:'pull_request',payload:{pull_request:{head:{repo:{full_name:'fork/project'}}}}},api);assert.equal(api.state(),null);}
  for (const [workflowRef,eventName,ref] of [
    ['fabPlane/fabdesk/.github/workflows/mobile.yml@refs/heads/main','workflow_dispatch','refs/heads/main'],
    ['fabPlane/fabdesk/.github/workflows/mcp-native.yml@refs/heads/main','workflow_dispatch','refs/heads/main'],
    ['fabPlane/fabdesk/.github/workflows/tracemaker-binaries.yml@refs/heads/main','workflow_dispatch','refs/heads/main'],
    ['fabPlane/fabdesk/.github/workflows/release.yml@refs/heads/feature','workflow_dispatch','refs/heads/feature'],
    ['fabPlane/fabdesk/.github/workflows/release.yml@refs/heads/main','pull_request','refs/pull/1/merge'],
    ['fabPlane/fabdesk/.github/workflows/release.yml@refs/heads/main','push','refs/heads/main'],
    ['untrusted/fabdesk/.github/workflows/release.yml@refs/heads/main','workflow_dispatch','refs/heads/main'],
    ['', 'schedule', 'refs/heads/main'],
  ]) {
    healthy();process.env.GITHUB_WORKFLOW_REF=workflowRef;const api=mock(),out=core();await select(inputs,out,{...context,eventName,ref},api);assert.equal(JSON.parse(out.outputs.runner),inputs.fallback);assert.equal(api.state(),null);
  }
  healthy();process.env.GITHUB_WORKFLOW_REF='fabPlane/fabdesk/.github/workflows/macos-runner-smoke.yml@refs/heads/main';{const api=mock(),out=core();await select(inputs,out,{...context,eventName:'workflow_dispatch'},api);assert.equal(api.state().state,'reserved');}
  healthy();const api=mock(),out=core();await select(inputs,out,context,api);assert.equal(api.state().state,'reserved');assert.deepEqual(JSON.parse(out.outputs.runner),['self-hosted','macOS','ARM64','mac-mini','fabdesk-protected']);
  process.env.LEASE=out.outputs.lease;await release(core(),context,api);assert.equal(api.state().state,'free');
  healthy();{const api=mock({kind:'mac-capacity-v1',state:'reserved',run:1,attempt:1});const out=core();await select(inputs,out,context,api);assert.equal(JSON.parse(out.outputs.runner),inputs.fallback);api.ownerStatus='completed';await select(inputs,out,context,api);assert.equal(api.state().run,42);}
  healthy();{const api=mock({kind:'mac-capacity-v1',state:'free'}),a=core(),b=core();await Promise.all([select(inputs,a,context,api),select(inputs,b,context,api)]);assert.equal([a,b].filter(x=>x.outputs.lease).length,1);}
  healthy();{const api=mock({kind:'mac-capacity-v1',state:'reserved',run:999,attempt:1});process.env.LEASE='initial';await assert.rejects(release(core(),context,api),/another workflow/);assert.equal(api.state().run,999);}
  console.log('Mac selector: protected workflow allowlist, busy/stale/fork/capability fallback, atomic contention, abandoned reservation and owner-only release passed');
})().catch(e=>{console.error(e);process.exitCode=1;});
