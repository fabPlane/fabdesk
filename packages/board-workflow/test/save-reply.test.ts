import { test, expect } from 'bun:test';
import { compareMeasurement } from '../src/native-report';
import { editMeasurementComparisons } from '../src/edit/reply-delta';
import { pairLengthLines } from '../src/lastmile/pair-facts';
const parity = {type:'footprint_symbol_mismatch',severity:'error',description:'symbol differs'};
test('missing parity measurement cannot mean gone',()=>{
 const before={violations:[],unconnected_items:[],schematic_parity:[parity]};
 const after={violations:[],unconnected_items:[]};
 expect(compareMeasurement(before,after).parity.gone).toEqual([]);
 const reply=editMeasurementComparisons(after,before,undefined,undefined,'result.json',1);
 expect(reply.uneditedLines.join('\n')).toContain('1 parity findings from the proof not re-measured');
 expect(reply.uneditedLines.join('\n')).not.toContain('Gone: footprint');
});
test('first proof caps errors and gone lists with counts by kind',()=>{
 const findings=Array.from({length:129},(_,i)=>({type:'clearance',severity:'error',description:`clearance ${i}`}));
 const reply=editMeasurementComparisons({violations:findings,unconnected_items:[],schematic_parity:[]},{violations:[],unconnected_items:[],schematic_parity:[]},undefined,undefined,'result.json');
 expect(reply.uneditedLines.filter(l=>l.startsWith('clearance:'))).toHaveLength(8);
 expect(reply.uneditedLines.join('\n')).toContain('clearance 129');
 expect(reply.uneditedLines.join('\n')).toContain('result.json');
});
test('pair with no copper does not claim a measured length difference',()=>{
 const lines=pairLengthLines([{pair:['P','N'],before:[108.48,108.48],after:[108.48,0],difference:[0,108.48]}]).join('\n');
 expect(lines).toContain('not connected');
 expect(lines).not.toContain('→ 108.48 mm');
});
test('gone findings are capped too, and missing categories have no delta',()=>{
 const findings=Array.from({length:20},(_,i)=>({type:'clearance',severity:'error',description:`old ${i}`}));
 const before={violations:findings,unconnected_items:[],schematic_parity:[]};
 const reply=editMeasurementComparisons({violations:[],unconnected_items:[],schematic_parity:[]},before,undefined,undefined,'all.json');
 expect(reply.uneditedLines.filter(l=>l.startsWith('Gone:'))).toHaveLength(8);
 expect(reply.uneditedLines.join('\n')).toContain('clearance 20');
 expect(reply.since_unedited.omitted).toBe(12);
 expect(compareMeasurement(before,{}).errors.gone).toEqual([]);
});

test('missing prior evidence keeps current findings without new/gone claims',()=>{
 const f={type:'clearance',severity:'error',description:'measured now'};
 const c=compareMeasurement({}, {violations:[f],unconnected_items:[]});
 expect(c.errors.present).toEqual([f]);expect(c.errors.added).toEqual([]);
 const reply=editMeasurementComparisons({violations:[f],unconnected_items:[]},{},undefined,undefined,'all.json');
 expect(reply.uneditedLines.join('\n')).toContain('measured now (prior not measured)');
});
test('candidate proof without parity reports incomplete evidence without claiming a save',()=>{
 const text=editMeasurementComparisons({violations:[],unconnected_items:[]},{violations:[],unconnected_items:[],schematic_parity:[parity]},undefined,undefined,'proof.json').uneditedLines.join('\n');
 expect(text).toContain('evidence incomplete');
 expect(text).not.toContain('after saving');
});
