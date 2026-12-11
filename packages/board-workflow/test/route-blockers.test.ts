import {test, expect} from 'bun:test';
import {readFileSync} from 'node:fs';
import {routeSummaries} from '../src/layout/engines';
import {adaptRoutingKeep, type RoutingKeep} from '../src/edit/routing-keep';
const log = readFileSync(new URL('./fixtures/route-blockers/krt.txt', import.meta.url),'utf8');
test('recorded KRT blocker summary and escape words survive',()=>{
 const r=routeSummaries(log);
 expect(r['JSON_SUMMARY']).toMatchObject({boxed_in:[{iterations:9414,geometry:{grid_step:.1,clearance:.2}}]});
 expect(JSON.stringify(r['router_observations'])).toContain('U1.9 USB_A_DP: no room');
});
test('connect permits only explicitly movable foreign nets, with guards retained',()=>{
 const keep={ledger:{scope:{nets:['A'],repair_widths:{A:{width:.2,minimum:.2}}},plan:{}},rules:{}} as unknown as RoutingKeep;
 const req={acceptance:{net_classes:{classes:{}}}} as never;
 const stage={name:'connect',tool:'route',args:['--nets','A']};
 const a=adaptRoutingKeep(keep,'krt',req,stage,{net:'A',movable_nets:['G[*]']}).stages[0]!;
 expect(a.args).toContain('--rip-existing-nets');
 expect(a.args).toContain('G[[][*]]');
 expect(a.args).toContain('--max-ripup');
 expect(a.env).toMatchObject({KICAD_RIP_PREEXISTING:'0',KICAD_FINALIZE_RIP:'0'});
 expect(adaptRoutingKeep(keep,'krt',req,stage,{net:'A'}).stages[0]!.args).not.toContain('--rip-existing-nets');
});

import {krtKeepoutInput} from '../src/layout/krt-keepouts';
import {parseSexpr,kids,kid} from '../src/sexpr';
test('KRT receives rotated local footprint keepout in board space; original stays intact',()=>{
 const area='(zone (layer "F.Cu") (keepout (tracks not_allowed) (vias not_allowed)) (polygon (pts (xy 1 2) (xy 2 2) (xy 2 3))))';
 const board=`(kicad_pcb (version 20261025) (footprint "X" (layer "B.Cu") (at 10 20 90) ${area}))`;
 const root=parseSexpr(krtKeepoutInput(board)), zone=kids(root,'zone')[0]!;
 expect(kids(kids(root,'footprint')[0]!,'zone')).toHaveLength(0);
 expect(kids(kid(kid(zone,'polygon')!,'pts')!,'xy').map(n=>n.slice(1).map(Number))).toEqual([[12,19],[12,18],[13,18]]);
 expect(board).toContain(area);
 expect(krtKeepoutInput(board.replace('20261025','20260206'))).toBe(board.replace('20261025','20260206'));
});

test('stage victims and movable nets become one rip-existing-nets flag',()=>{
 const keep={ledger:{scope:{nets:['A'],repair_widths:{A:{width:.2,minimum:.2}}},plan:{}},rules:{}} as unknown as RoutingKeep;
 const req={acceptance:{net_classes:{classes:{}}}} as never;
 const stage={name:'connect',tool:'route',args:['--nets','A','--rip-existing-nets','A','--rip-existing-nets=A','--max-ripup','2']};
 const args=adaptRoutingKeep(keep,'krt',req,stage,{net:'A',movable_nets:['G[*]','G[*]']}).stages[0]!.args!;
 expect(args.filter(a=>a.startsWith('--rip-existing-nets'))).toHaveLength(1);
 const start=args.indexOf('--rip-existing-nets')+1;
 const end=args.findIndex((a,i)=>i>=start && a.startsWith('--'));
 expect(args.slice(start,end)).toEqual(['A','G[[][*]]']);
 expect(args.filter(a=>a==='--max-ripup')).toHaveLength(1);
 expect(args[args.indexOf('--max-ripup')+1]).toBe('20');
});
