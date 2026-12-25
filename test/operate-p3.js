'use strict';
/* test/operate-p3.js — 受托执行 L2 断言（夹具假数据）。 */
const assert=require('node:assert');const fs=require('node:fs');const os=require('node:os');const path=require('node:path');
const {execFileSync}=require('node:child_process');
const {DevTools,CallLog}=require('../lib/devTools');const {AiChanges}=require('../lib/aiChanges');
const {DataChain}=require('../lib/dataChain');const {AiOps,CATALOG,HARD_GATE_OPS,sha256}=require('../lib/aiOps');
let passed=0;async function check(n,f){await f();passed++;console.log('ok -',n);}
async function main(){
 const base=fs.mkdtempSync(path.join(os.tmpdir(),'ai-ops-p3-'));const root=path.join(base,'ws');
 fs.mkdirSync(path.join(root,'src'),{recursive:true});fs.mkdirSync(path.join(root,'test'),{recursive:true});
 fs.writeFileSync(path.join(root,'src','a.js'),'const x=1;\n');fs.writeFileSync(path.join(root,'package.json'),'{"name":"fixture","scripts":{"test":"node -e \\"console.log(1)\\""}}');
 const git=a=>execFileSync('git',a,{cwd:root,encoding:'utf8'});git(['init','-q']);git(['config','user.email','f@example.invalid']);git(['config','user.name','Fixture']);git(['add','.']);git(['commit','-qm','init']);
 let nowMs=Date.now();const now=()=>new Date(nowMs);
 const dev=new DevTools({getRoot:()=>root,log:new CallLog(path.join(base,'log.jsonl')),backupDir:path.join(base,'bak'),confirm:async()=>true});
 const chain=new DataChain({dir:path.join(base,'chain')});
 const identity={humanName:'coldhao',ownAiNames:['xilan','回澜']};const getIdentity=async()=>identity;
 const changes=new AiChanges({dev,chain,storeDir:path.join(base,'changes'),getIdentity});
 const ops=new AiOps({dev,changes,chain,now,storeDir:path.join(base,'ops'),getIdentity});ops.ensureDirs();
 let seq=0;const pkg=(op,params,wo,fp)=>({v:1,op,idempotencyKey:'k'+(++seq),workOrderId:wo||null,actor:{ai:'xilan',tokenFingerprint:fp},reason:'fixture',params,baseHash:null});
 const edit=(rel,content,wo,fp)=>{const abs=path.join(root,rel);const baseSha256=fs.existsSync(abs)?sha256(fs.readFileSync(abs)):null;return pkg('edit.apply',{files:[{rel,baseSha256,newContent:content}]},wo,fp);};

 await check('硬门无op',async()=>{for(const op of HARD_GATE_OPS)assert.ok(!CATALOG[op]);});
 await check('execute单独批准才发；回澜不持execute',async()=>{
   await assert.rejects(()=>ops.issueToken('xilan',{scopes:['read','propose','execute']},'coldhao'),e=>e.code==='AI_OP_HARD_GATE');
   await assert.rejects(()=>ops.issueToken('回澜',{scopes:['execute'],executeApproved:true},'coldhao'),e=>e.code==='AI_OP_HARD_GATE');
 });
 const token=await ops.issueToken('xilan',{scopes:['read','propose','execute'],executeApproved:true},'coldhao');
 const plain=await ops.issueToken('xilan',{},'coldhao');
 await check('L2批准须单独批准+execute令牌，50步2小时封顶',async()=>{
   const wo=await ops.proposeWorkOrder({ai:'xilan',goal:'改测闭环',level:'L2',stepBudget:999,ttlMs:99*3600e3,scope:{paths:['src/**','test/**'],commands:['node -e *','npm test']}},{kind:'human'});
   assert.strictEqual(wo.stepBudget,50);
   await assert.rejects(()=>ops.transitionWorkOrder(wo.id,'approve','coldhao'),e=>e.code==='AI_OP_HARD_GATE');
   const active=await ops.transitionWorkOrder(wo.id,'approve','coldhao',{executeApproved:true});
   assert.strictEqual(active.status,'active');assert.ok(active.snapshot);
   assert.ok(Date.parse(active.expiresAt)-nowMs<=2*3600e3+1000);
   globalThis.__wo=active;
 });
 const wo=globalThis.__wo;
 await check('白名单内改→测连续执行收据confirm=workOrder',async()=>{
   const r=await ops.submit(edit('src/a.js','const x=2;\n',wo.id,token.fingerprint));
   assert.strictEqual(r.status,'ok');assert.strictEqual(fs.readFileSync(path.join(root,'src/a.js'),'utf8'),'const x=2;\n');
   assert.strictEqual(r.receipt.confirm.by,'workOrder:'+wo.id);
   const c=await ops.submit(pkg('command.propose',{command:'node -e "console.log(42)"'},wo.id,token.fingerprint));
   assert.strictEqual(c.status,'ok');
 });
 await check('超白名单降L1整单暂停，降级包人类可确认',async()=>{
   const r=await ops.submit(edit('README.md','# hi\n',wo.id,token.fingerprint));
   assert.strictEqual(r.status,'pending');assert.strictEqual(r.downgraded,true);
   assert.strictEqual(ops.listWorkOrders().find(w=>w.id===wo.id).status,'paused');
   assert.ok(!fs.existsSync(path.join(root,'README.md')));
   const c=await ops.confirmOp(r.id,'coldhao',{expanded:true});assert.strictEqual(c.status,'ok');
   await ops.transitionWorkOrder(wo.id,'resume','coldhao');
 });
 await check('敏感文件未勾选降级；命令白名单外降级',async()=>{
   const r=await ops.submit(edit('package.json','{"name":"x"}',wo.id,token.fingerprint));
   assert.strictEqual(r.downgraded,true);await ops.cancelOp(r.id,'coldhao');
   await ops.transitionWorkOrder(wo.id,'resume','coldhao');
   const c=await ops.submit(pkg('command.propose',{command:'node --version'},wo.id,token.fingerprint));
   assert.strictEqual(c.downgraded,true);await ops.cancelOp(c.id,'coldhao');
   await ops.transitionWorkOrder(wo.id,'resume','coldhao');
 });
 await check('无execute令牌不自动执行降级',async()=>{
   const r=await ops.submit(edit('src/a.js','const x=3;\n',wo.id,plain.fingerprint));
   assert.strictEqual(r.downgraded,true);await ops.cancelOp(r.id,'coldhao');
   await ops.transitionWorkOrder(wo.id,'resume','coldhao');
 });
 await check('命令连续失败2次失败即停',async()=>{
   const a=await ops.submit(pkg('command.propose',{command:'node -e "process.exit(1)"'},wo.id,token.fingerprint));
   assert.strictEqual(a.status,'error');
   const b=await ops.submit(pkg('command.propose',{command:'node -e "process.exit(2)"'},wo.id,token.fingerprint));
   assert.strictEqual(b.status,'error');
   assert.strictEqual(ops.listWorkOrders().find(w=>w.id===wo.id).status,'paused');
   await ops.transitionWorkOrder(wo.id,'resume','coldhao');
 });
 await check('防拆包：同文件多次小改累计暂停',async()=>{
   for(let i=0;i<4;i++){const r=await ops.submit(edit('src/a.js','const x='+(10+i)+';\n',wo.id,token.fingerprint));assert.strictEqual(r.status,'ok',JSON.stringify(r));}
   const r=await ops.submit(edit('src/a.js','const x=99;\n',wo.id,token.fingerprint));
   assert.strictEqual(r.downgraded,true);assert.match(r.downgradeReason,/拆包/);
   await ops.cancelOp(r.id,'coldhao');await ops.transitionWorkOrder(wo.id,'resume','coldhao');
 });
 await check('审计摘要确认才done',async()=>{
   const review=await ops.transitionWorkOrder(wo.id,'done','coldhao');
   assert.strictEqual(review.status,'review');assert.ok(review.auditSummary.files.includes('src/a.js'));
   assert.ok(review.auditSummary.commands.length>=3);
   const done=await ops.transitionWorkOrder(wo.id,'confirmAudit','coldhao');
   assert.strictEqual(done.status,'done');
 });
 await check('整单回滚快照恢复',async()=>{
   const wo2=await ops.proposeWorkOrder({ai:'xilan',goal:'回滚',level:'L2',scope:{paths:['src/**'],commands:[]}},{kind:'human'});
   await ops.transitionWorkOrder(wo2.id,'approve','coldhao',{executeApproved:true});
   const before=fs.readFileSync(path.join(root,'src/a.js'),'utf8');
   await ops.submit(edit('src/a.js','const x=777;\n',wo2.id,token.fingerprint));
   await ops.submit(edit('src/new.js','new\n',wo2.id,token.fingerprint));
   const rb=await ops.rollbackWorkOrder(wo2.id,'coldhao');
   assert.strictEqual(rb.rolledBack,true);
   assert.strictEqual(fs.readFileSync(path.join(root,'src/a.js'),'utf8'),before);
   assert.ok(!fs.existsSync(path.join(root,'src/new.js')));
 });
 await check('熔断总开关L1/L2全停L0可留，KILL文件触发',async()=>{
   await ops.setKillSwitch(true,'coldhao');
   await assert.rejects(()=>ops.submit(pkg('command.propose',{command:'npm test'},null,token.fingerprint)),e=>e.code==='AI_OP_KILLED');
   const r=await ops.submit(pkg('read.file',{rel:'src/a.js'},null,token.fingerprint));assert.strictEqual(r.status,'ok');
   await ops.setKillSwitch(false,'coldhao');
   fs.writeFileSync(path.join(base,'ops','KILL'),'');
   assert.strictEqual(ops.getKillSwitch().stopped,true);
   fs.unlinkSync(path.join(base,'ops','KILL'));
 });
 await check('成员AI无L2路径',async()=>{
   await assert.rejects(()=>ops.proposeWorkOrder({ai:'muse-main',goal:'x',level:'L2'},{kind:'human'}),e=>e.code==='AI_MEMBER_REJECTED');
 });
 console.log('operate-p3 passed',passed);
}
main().catch(e=>{console.error(e);process.exit(1);});
