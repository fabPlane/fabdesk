import {test,expect} from 'bun:test';
import {readFileSync} from 'node:fs';
import {routeSummaries} from '../../board-workflow/src/layout/engines';
import {Connect,krtConnectFacts,krtConnectOutcome,boundConnectReply} from '../src/candidate-copper';
test('recorded KRT facts reach reply and retry without inferring minimal blockers',()=>{
 const log=readFileSync(new URL('../../board-workflow/test/fixtures/route-blockers/krt.txt',import.meta.url),'utf8');
 const facts=krtConnectFacts(Connect.parse({net:'USB_A_DP'}),[routeSummaries(log)], [{net:'USB_A_DP', endpoints:[{x:98.45,y:61.3625,layers:['F.Cu']},{x:80.5475,y:58.9,layers:['F.Cu']}]}], {candidate:'.fabdesk/board/edits/usb-copy',plan:{id:'usb-copy'}});
 expect(facts.length).toBeLessThanOrEqual(2500);
 expect(facts).toContain('98.45, 61.36 on F.Cu');
 expect(facts).not.toContain('JSON_SUMMARY: {');
 expect(facts).not.toContain('CMD:');
 expect(facts).not.toContain('Loading ');
 expect(facts).not.toContain('Wrote unchanged copy');
 expect(facts).not.toContain('--rip-existing-nets');
 expect(facts).not.toContain('KICAD_RIP_PREEXISTING');
 expect(facts).toContain('Full router result: route-result.json');
 expect(facts.match(/U1.9 USB_A_DP: no room/g)).toHaveLength(1);
 expect(facts.match(/Rescue pass:/g)).toHaveLength(1);
 expect(facts).toContain('Reconciliation rip-escalation DISABLED');
 expect(facts).toContain('9414 iterations');
 expect(facts).toContain('grid 0.1, clearance 0.2, track 0.2');
 expect(facts).toContain('U1.9 USB_A_DP: no room');
 expect(facts).toContain('not a proven minimal set');
 expect(facts).toContain('"movable_nets":["USB_A2_DP"');
 expect(facts).toContain('other nets fixed in this call');
});
import {fillConnectFacts} from '../src/candidate-copper';
test('absent fill evidence stays not recorded, counts retain their provenance',()=>{
 expect(fillConnectFacts({})).toContain('Passes used: not recorded');
 const reply=fillConnectFacts({report:{wallMs:150,unrouted:[{}],diagnostics:{passes:3,solverOpens:{after:2},stoppedBy:'stagnant'}}});
 expect(reply).toContain('Solver remaining: 2; native remaining: 1');
 expect(reply).toContain('per-item search cause: not recorded');
});

test('recorded movable connect has bounded semantic diagnostics',()=>{
 const log=readFileSync(new URL('../../board-workflow/test/fixtures/route-blockers/movable-connect.txt',import.meta.url),'utf8');
 const stages=[routeSummaries(log)];
 const facts=krtConnectFacts(Connect.parse({net:'USB_A_DP',movable_nets:['USB_KB_DN']}),stages);
 const reply=boundConnectReply([krtConnectOutcome('USB_A_DP',log.split('\n'),undefined,stages),facts].join('\n'));
 expect(reply.length).toBeLessThanOrEqual(3200);
 expect(reply.split('\n')[0]).toStartWith('KRT USB_A_DP:');
 expect(facts.length).toBeLessThanOrEqual(2400);
 expect(facts).not.toContain('Never scrape');
 expect(facts.match(/No route found/g)).toHaveLength(1);
 expect(facts.match(/Blocking obstacles:/g)).toHaveLength(1);
});


test('diagnostic floods cannot displace actionable retry calls',()=>{
 for(const paired of [false,true]) {
  const facts=krtConnectFacts(Connect.parse({net:'TARGET',paired}),[{
   JSON_SUMMARY:{failed:1,blockers:[{blocked_by:[{net:'OTHER',preexisting:true}]}]},
   router_observations:Array.from({length:200},(_,i)=>`U${i}.1 TARGET: no room for escape`),
  }],[],{candidate:'candidate',plan:{id:'p'}});
  expect(facts.length).toBeLessThanOrEqual(2400);
  const action=paired?'No paired retry call:':'Retry board_edit:';
  expect(facts).toContain(action);
  expect(facts.indexOf(action)).toBeLessThan(facts.indexOf('U0.1 TARGET:'));
  if(!paired) expect(JSON.parse(facts.split('\n').find(l=>l.startsWith(action))!.slice(action.length))).toMatchObject({connect:{net:'TARGET',movable_nets:['OTHER']}});
 }
});
