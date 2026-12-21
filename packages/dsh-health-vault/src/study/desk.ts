/** A request is inert until a local user approves the precise plan.
 * There is deliberately no remote status, error, summary or execution endpoint.
 */
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {ensureStudy as check,parseStudy,StudyStop} from '@lifemesh/dsh-health-core/contracts';
import type {StudyDesk,StudyPlan,StudyProposal,StudyTask,LocalReport,LocalTableSelection,MeasurementService} from '@lifemesh/dsh-health-core/contracts';
import type {VaultDatabase} from '../database.ts';
import {computeStudy} from './compute.ts';
import {inspect,snapshot} from './snapshot.ts';
import {boundTables,tableOptions,tableSources} from './table.ts';

interface Ports {
  scope:(profile:string)=>VaultDatabase;
  authenticate:(passphrase:string)=>Promise<boolean>;
  catalog:MeasurementService;
  audit:(event:string,profile:string,record:Record<string,unknown>)=>void;
  now?:()=>number;
}
type Entry=StudyProposal&{method?:string;owner:string};
const digest=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const exists=(db:VaultDatabase)=>db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='lm_study_methods_v1'").get();
const expiration=15*60_000;

export class LocalStudies implements StudyDesk {
  readonly #ports:Ports;
  readonly #now:()=>number;
  #inbox:Entry[]=[];
  #verified?:{profile:string;id:string;task:StudyPlan;expires:number};
  #running=false;
  constructor(ports:Ports){
    this.#ports=ports;
    this.#now=ports.now??Date.now;
  }
  /** Lock and profile change invalidate even an authorization already in progress. */
  clear(){
    this.#inbox=[];
    this.#verified=undefined;
  }
  #add(owner:string,input:StudyTask,method?:string){
    const task=parseStudy(input);
    const proof=randomBytes(4).toString('hex').toUpperCase();
    const proposal={id:randomUUID(),task,proof,expires:this.#now()+expiration,owner,method};
    this.#inbox=[proposal,...this.#inbox.filter(e=>e.owner!==owner&&e.expires>this.#now())].slice(0,8);
    return proof;
  }
  propose(session:string,input:StudyTask){
    check(typeof session==='string'&&session&&session.length<=512,'permission');
    return this.#add('model/'+session,input);
  }
  pending(profile:string){
    this.#ports.scope(profile);
    this.#inbox=this.#inbox.filter(p=>p.expires>this.#now());
    const head=this.#inbox[0];
    if(!head)return;
    const {id,task,expires,proof}=head;
    return {id,task:structuredClone(task),expires,proof};
  }
  dismiss(profile:string,id:string){
    this.#ports.scope(profile);
    this.#inbox=this.#inbox.filter(e=>e.id!==id);
    if(this.#verified?.id===id)this.#verified=undefined;
  }
  #review(profile:string,id:string){
    const db=this.#ports.scope(profile);
    const entry=this.#inbox[0];
    check(entry&&entry.id===id&&entry.expires>this.#now(),'expired');
    return {entry,scope:{db,profile,catalog:this.#ports.catalog}};
  }
  sources(profile:string,id:string){
    const {entry,scope}=this.#review(profile,id);
    return tableSources(scope,entry);
  }
  columns(profile:string,id:string,slot:string,sourceId:string){
    const {entry,scope}=this.#review(profile,id);
    return scope.db.transaction(()=>tableOptions(scope,entry,slot,sourceId))();
  }
  async run(profile:string,id:string,passphrase:string,bindings?:LocalTableSelection[]):Promise<LocalReport>{
    const {scope,entry:request}=this.#review(profile,id);
    const {db}=scope;
    check(bindings===undefined||(Array.isArray(bindings)&&bindings.length<=4&&JSON.stringify(bindings).length<=1200),'permission');
    const inputs=bindings&&structuredClone(bindings);
    check(!this.#running&&passphrase&&passphrase.length<=1024,'permission');
    this.#running=true;
    try{
      check(await this.#ports.authenticate(passphrase),'permission');
      const current=()=>check(this.#ports.scope(profile)===db&&this.#inbox[0]===request&&request.expires>this.#now(),'expired');
      current();
      const task=request.task;
      const result=db.transaction(():LocalReport=>{
        if(request.method)check(this.methods(profile).some(m=>m.id===request.method&&digest(m.task)===digest(task)),'expired');
        const slots=boundTables(scope,request,inputs);
        const out:LocalReport='steps'in task
          ?{kind:'calculation',data:computeStudy(task,snapshot(scope,task,slots))}
          :{kind:'inspection',data:inspect(scope)};
        current();
        this.#ports.audit('LOCAL_STUDY',profile,{kind:out.kind,requested:digest(task),purpose:'personal_review',
          destination:'local',proof:digest(out),version:1});
        return out;
      })();
      this.#inbox.shift();
      this.#verified='steps'in task?{id,profile,task,expires:request.expires}:undefined;
      return result;
    }catch(e){
      if(e instanceof StudyStop)throw e;
      throw new StudyStop('unavailable');
    }finally{this.#running=false}
  }
  methods(profile:string){
    const db=this.#ports.scope(profile);
    if(!exists(db))return [];
    const rows=db.prepare('SELECT id,body FROM lm_study_methods_v1 WHERE profile_id=? ORDER BY rowid DESC LIMIT 24').all(profile) as {id:string;body:string}[];
    return rows.map(r=>{
      const task=parseStudy(r.body);
      check('steps'in task&&digest(task)===r.id,'unverified');
      return {id:r.id,task};
    });
  }
  retain(profile:string,id:string){
    const db=this.#ports.scope(profile),receipt=this.#verified;
    check(receipt&&receipt.profile===profile&&receipt.id===id&&receipt.expires>this.#now(),'expired');
    const method=digest(receipt.task);
    db.transaction(()=>{
      db.exec(`CREATE TABLE IF NOT EXISTS lm_study_methods_v1(
        profile_id TEXT NOT NULL REFERENCES profiles(profile_id) ON DELETE CASCADE, id TEXT NOT NULL,
        body TEXT NOT NULL, PRIMARY KEY(profile_id,id))`);
      const list=this.methods(profile);
      if(list.some(m=>m.id===method))return;
      check(list.length<24,'limit');
      db.prepare('INSERT INTO lm_study_methods_v1(profile_id,id,body) VALUES (?,?,?)').run(profile,method,JSON.stringify(receipt.task));
      this.#ports.audit('LOCAL_STUDY_SAVE',profile,{method});
    })();
    this.#verified=undefined;
  }
  forget(profile:string,method:string){
    const db=this.#ports.scope(profile);
    check(exists(db),'expired');
    db.transaction(()=>{
      check(db.prepare('DELETE FROM lm_study_methods_v1 WHERE profile_id=? AND id=?').run(profile,method).changes===1,'expired');
      this.#ports.audit('LOCAL_STUDY_REMOVE',profile,{method});
    })();
    this.#inbox=this.#inbox.filter(e=>e.method!==method);
    if(this.#verified&&digest(this.#verified.task)===method)this.#verified=undefined;
  }
  reuse(profile:string,method:string){
    const saved=this.methods(profile).find(m=>m.id===method);
    check(saved,'expired');
    this.#add('local',saved.task,method);
  }
}

