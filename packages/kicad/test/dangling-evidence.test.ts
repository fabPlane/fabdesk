import {expect,test}from'bun:test';import{mkdtemp,writeFile,readFile,rm}from'node:fs/promises';import{tmpdir}from'node:os';import{join,dirname}from'node:path';import{withDanglingEvidence}from'../src/drc';
test('ignored dangling evidence promotes only two rules in a disposable project',async()=>{
 const d=await mkdtemp(join(tmpdir(),'dangling-evidence-test-'));let temporary='';
 const pro=JSON.stringify({board:{design_settings:{rule_severities:{track_dangling:'ignore',via_dangling:'ignore',clearance:'ignore'},drc_exclusions:['keep']}}});
 try{const b=join(d,'x.kicad_pcb');await writeFile(b,'(kicad_pcb)');await writeFile(join(d,'x.kicad_pro'),pro);await writeFile(join(d,'x.kicad_dru'),'rules');
 await withDanglingEvidence(b,async copy=>{temporary=dirname(copy);expect(copy).not.toBe(b);const p=JSON.parse(await readFile(join(temporary,'x.kicad_pro'),'utf8'));expect(p.board.design_settings.rule_severities).toEqual({track_dangling:'warning',via_dangling:'warning',clearance:'ignore'});expect(p.board.design_settings.drc_exclusions).toEqual(['keep']);expect(await readFile(join(temporary,'x.kicad_dru'),'utf8')).toBe('rules');});
 expect(await readFile(join(d,'x.kicad_pro'),'utf8')).toBe(pro);expect(await Bun.file(join(temporary,'x.kicad_pro')).exists()).toBe(false);
 }finally{await rm(d,{recursive:true,force:true});}
});
