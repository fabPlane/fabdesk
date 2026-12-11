import {expect,test} from 'bun:test';
import {repairReply} from '../src/repair-reply';
test('five failed steps have five short timed outcomes and one router reason',()=>{
 const rows=repairReply(['finish','blockers','leg','rip','taps'].map(action=>({action,engines:['krt'],wall_s:1.2,from:3,open:3,applied:false,message:'pair:P: ROUTE FAILED - no rippable blockers found | Total time 1.2 | Iterations 999 | Writing output to /long/path'})));
 expect(rows).toHaveLength(6);
 expect(rows.join('\n').match(/ROUTE FAILED/g)).toHaveLength(1);
 expect(rows.slice(0,5).every(l=>l.length<80 && l.includes('1.2s'))).toBe(true);
});
test('apply and proof keep one retry and do not repeat full repair logs in JSON', async()=>{
 const {editPresentation}=await import('../src/tools/edit-output');
 const {describeEdit}=await import('../src/tools/board-edit');
 const attempts=['finish','blockers','leg','rip','taps'].map(action=>({action,engines:['krt'],wall_s:1.2,from:3,open:3,applied:false,message:'ROUTE FAILED - no rippable blockers found | Iterations 999 | Writing output to /long/path'}));
 const r:any={stage:'proof',planId:'p',stop:false,candidate:{dir:'/p/c',pcb:'/p/c/board.kicad_pcb'},opens:[{net:'N',endpoints:[]}],repair:{available:true,routeAgain:['N'],attempts},proof:{contract:{violations:[],widening:null},figures:{}}};
 const presentation=editPresentation(r,'/p','result',undefined,{scopeNets:['N']});
 const apply=describeEdit({...r,stage:'apply',verdict:'PASS apply',impact:{verdict:'PASS impact'},impactLines:[]},null);
 for(const text of [presentation.proofText,apply]) {
  expect(text.match(/ROUTE FAILED/g)).toHaveLength(1);
  expect(text.match(/Retry board_edit:/g)).toHaveLength(1);
  expect(text.match(/; 1.2s/g)).toHaveLength(5);
  expect(text).not.toContain('Iterations');
 }
 expect(JSON.stringify(presentation.json)).not.toContain('Writing output');
});
test('seq193 retains pair, obstacle and outcome lines with the steps that said them',async()=>{
 const attempts=(await import('./fixtures/repair-seq193.json')).default;
 const text=repairReply(attempts).join('\n');
 for(const fact of ['pair:USB_A2_DP: ROUTE FAILED','pair:USB_SP_DP: ROUTE FAILED','pair:USB_A_DP: Blocking obstacles: USB_A_DN(1 pad)','USB_KB_DN(1 track, 1 pad)','Single-ended:  2/3 routed (1 FAILED)','Multi-point:   56/56 pads connected','Ships broken: 1 net(s)','Recovered after a summary']) expect(text).toContain(fact);
 expect(text).toContain('finish, taps, leg, rip, blockers:1.0: pair:USB_A2_DP: ROUTE FAILED');
 expect(text).not.toMatch(/Total time|Iterations|Writing output|Successfully wrote|Wrote unchanged copy to|EXIT=|recorded in/);
});
test('proof retry routes a recorded pair member as a pair even without a changed-pair diff',async()=>{
 const {editPresentation}=await import('../src/tools/edit-output');
 const r:any={stage:'proof',planId:'p',stop:false,candidate:{dir:'/p/c'},opens:[{net:'P',endpoints:[]}],repair:{attempts:[{action:'finish',engines:['krt'],message:'pair:P: ROUTE FAILED'}]},proof:{contract:{violations:[],widening:null},figures:{}}};
 const text=editPresentation(r,'/p','result',undefined,{scopeNets:['P','N'],pairNets:['P','N']}).proofText;
 const call=JSON.parse(text.split('Retry board_edit: ')[1]!.split('\n')[0]!);
 expect(call.connect.paired).toBe(true);
});
