import * as assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { isS3ProcessingProgress } from './s3-processing-progress';
import type { S3ProcessingProgress } from './s3-processing-progress';

// Management observations are never permission to mutate, a cancellation
// request, or a completion receipt. Keep them separate from playback state.
const stages=['drain_replay','inspect_root','verify_root','verify_recording','load_artwork_libraries',
    'verify_artwork_candidates','prepare_artwork','stage_artwork','verify_staged_artwork','publish_artwork',
    'archive_history','prepare_identity','create_identity','prepare_rename','move_recording','verify_recording_move',
    'recover_operation','verify_catalog','prepare_reconstruction','publish_reconstruction','archive_originals','settle_reconstruction','restore_archived_recording'] as const;
type Stage=typeof stages[number];
type CountPhase='match_artwork'|'write_artwork';
export type S3ManagementProgress=S3ProcessingProgress|
    Readonly<{phase:Stage;unit:null;completed:0;total:null;sampleRate:null}>|
    Readonly<{phase:CountPhase;unit:'tracks'|'files';completed:number;total:number;sampleRate:null}>;
export type S3ManagementProgressSink=(value:S3ManagementProgress)=>void;
export function isS3ManagementProgress(value:unknown):value is S3ManagementProgress{
    if(isS3ProcessingProgress(value))return true;
    if(!value||typeof value!=='object')return false;
    const v=value as S3ManagementProgress;
    if((stages as readonly string[]).includes(v.phase))return v.unit===null&&v.completed===0&&v.total===null&&v.sampleRate===null;
    if(v.phase!=='match_artwork'&&v.phase!=='write_artwork')return false;
    return v.unit===(v.phase==='match_artwork'?'tracks':'files')&&v.sampleRate===null&&Number.isSafeInteger(v.total)&&v.total>0&&
        Number.isSafeInteger(v.completed)&&v.completed>=0&&v.completed<=v.total;
}
export function reportManagementProgress(sink:S3ManagementProgressSink|undefined,value:unknown):void{
    // Isolate observers from the repair result, including a disconnected IPC.
    if(sink&&isS3ManagementProgress(value))try{
        const {phase,unit,completed,total,sampleRate}=value;
        sink(Object.freeze({phase,unit,completed,total,sampleRate}) as S3ManagementProgress);
    }catch{/* observation only */}
}
export function managementStage(sink:S3ManagementProgressSink|undefined,phase:Stage):void{
    reportManagementProgress(sink,{phase,unit:null,completed:0,total:null,sampleRate:null});
}
// The caller advances only after actual work returns successfully. Bounded
// updates avoid queuing one message per item; final count is not settlement.
export class S3ManagementCounter{
    private completed=0;
    private last=0;
    constructor(private readonly sink:S3ManagementProgressSink|undefined,private readonly phase:CountPhase,
        private readonly total:number,private readonly now:()=>number=()=>performance.now()){
        if(this.valid()){this.last=this.now();this.emit();}
    }
    private valid():boolean{return !!this.sink&&Number.isSafeInteger(this.total)&&this.total>0;}
    private emit():void{
        reportManagementProgress(this.sink,{phase:this.phase,unit:this.phase==='match_artwork'?'tracks':'files',
            completed:this.completed,total:this.total,sampleRate:null});
    }
    advance():void{
        if(!this.valid()||this.completed>=this.total)return;
        this.completed++;const at=this.now();
        if(this.completed===this.total||at-this.last>=250){this.last=at;this.emit();}
    }
}
function test():void{
    const rows:S3ManagementProgress[]=[];let now=0;
    const sink:S3ManagementProgressSink=p=>rows.push(p);
    managementStage(sink,'prepare_artwork');
    const count=new S3ManagementCounter(sink,'write_artwork',4,()=>now);
    count.advance();now=250;count.advance();count.advance();count.advance();count.advance();
    assert.deepEqual(rows.filter(r=>r.phase==='write_artwork').map(r=>r.completed),[0,2,4]);
    assert.equal(rows[0].total,null);
    assert.ok(rows.every(r=>isS3ManagementProgress(r)&&Object.isFrozen(r)));
    const length=rows.length;
    const invalid:unknown[]=[null,{phase:'fake'},{phase:'write_artwork',unit:'tracks',completed:1,total:4,sampleRate:null},
        {phase:'match_artwork',unit:'tracks',completed:5,total:4,sampleRate:null}];
    for(const v of invalid)reportManagementProgress(sink,v);
    new S3ManagementCounter(sink,'match_artwork',0).advance();assert.equal(rows.length,length);
    const processing:S3ProcessingProgress={phase:'hash_audio',unit:'bytes',completed:10,total:20,sampleRate:null};
    reportManagementProgress(sink,processing);assert.deepEqual(rows.at(-1),processing);
    assert.doesNotThrow(()=>managementStage(()=>{throw Error('observer');},'archive_history'));
    assert.doesNotThrow(()=>new S3ManagementCounter(()=>{throw Error('observer');},'write_artwork',1).advance());
    console.log('Management progress: real counters, throttling, phase validation and observer isolation PASS');
}
if(require.main===module){try{test();}catch(error){console.error(error);process.exitCode=1;}}
