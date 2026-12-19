import { test, expect } from 'bun:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BOARD, PRO, SHEET } from './edit-fixture';
import { ReviewCtx, reviewHash } from '../src/review/context';
import { openReviewProject, loadCurrent } from '../src/review/store';
import { runReview } from '../src/review/review';
import { checkManual } from '../src/review/checks';
import { fakeEnv } from './review-fixture';
import { measureEdit, recordEditScope } from '../src/edit/measurements';

test('review reads sourced intent inputs, hashes them, and does not read legacy requirements',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'review-inputs-'));
 try{
 await writeFile(join(dir,'board.kicad_pcb'),BOARD);await writeFile(join(dir,'board.kicad_pro'),PRO);await writeFile(join(dir,'board.kicad_sch'),SHEET);
 await mkdir(join(dir,'.fabdesk/board/review'),{recursive:true});await mkdir(join(dir,'.fabdesk/board/requirements'),{recursive:true});
 const owner=join(dir,'.fabdesk/board/review/intent.json');
 const put=(items:string[])=>writeFile(owner,JSON.stringify({review_inputs:{source:'owner design note',data:{manual_review:items}}}));
 await put([]); const p=await openReviewProject(dir);const h=await reviewHash(p);
 await runReview(p,fakeEnv(),{offline:true});
 await put(['new owner item']);expect((await reviewHash(p)).hash).not.toBe(h.hash);expect((await loadCurrent(p)).state).toStartWith('stale');
 const ctx=new ReviewCtx(p,dir,true,fakeEnv());await ctx.load();expect(ctx.ownerInputSource).toContain('owner design note');expect((await checkManual(ctx)).findings.some(f=>f.claim.includes('new owner item'))).toBe(true);
 await writeFile(join(dir,'.fabdesk/board/requirements/acceptance.json'),'not valid json');
 const result=await runReview(p,fakeEnv(),{offline:true,checks:['manual']});
 expect(result.review.checks.filter(c=>c.detail.includes('legacy requirement file present, not read'))).toHaveLength(1);
 await writeFile(owner,'{}');await writeFile(join(dir,'.fabdesk/board/requirements/acceptance.json'),JSON.stringify({manual_review:['legacy item must be ignored']}));
 const ctx2=new ReviewCtx(p,dir,true,fakeEnv());await ctx2.load();expect(ctx2.acceptance).toBeNull();expect((await checkManual(ctx2)).findings).toHaveLength(0);
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('allow_narrower records the accepted measured widths and reason',()=>{
 const before=BOARD.replaceAll('(width 0.2)','(width 0.5)'),after=BOARD;
 const ledger:any={plan:{id:'narrow',also_change:{nets:['SIG'],reason:'repair'},allow_narrower:{nets:['SIG'],reason:'owner chose this width'}},impact:{},applied:{swaps:[],adds:[],net_changes:[],symbols:0}};
 ledger.scope=recordEditScope(before,after,ledger,[]);
 expect(measureEdit(before,after,ledger).narrowing).toEqual({reason:'owner chose this width',nets:[{net:'SIG',old:.5,new:.2}]});
});
