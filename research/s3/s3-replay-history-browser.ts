import * as assert from 'node:assert/strict';
import { Script } from 'node:vm';

// Presentation only. Main owns local history and the backend still admits
// every replay command. Only an explicit Load opens the prompt.
export const REPLAY_HISTORY_BROWSER = String.raw`
    function choosePlaybackHistory(history,name){
        return new Promise(resolve=>{
            const panel=document.createElement("dialog");panel.id="s3-playback-history";
            panel.setAttribute("aria-labelledby","s3-playback-history-title");
            const style=document.createElement("style");
            style.textContent="#s3-playback-history{box-sizing:border-box;width:min(480px,calc(100vw - 32px));margin:auto;padding:26px;background:#1b2637;color:#edf3ff;border:1px solid #2f4058;border-radius:14px;box-shadow:0 16px 60px #0008;font-family:Segoe UI,system-ui,sans-serif;text-align:left}#s3-playback-history::backdrop{background:rgba(9,14,23,.74)}#s3-playback-history h2{margin:0 0 12px;font-size:22px;color:#edf3ff}#s3-playback-history p{margin:0 0 15px;color:#b6c5da;line-height:1.5;overflow-wrap:anywhere}#s3-playback-history progress{display:block;width:100%;height:9px;accent-color:#619fef;margin:8px 0}#s3-playback-history .history-time{display:flex;align-items:center;justify-content:space-between;gap:12px;color:#9ecbff;font-size:21px;font-variant-numeric:tabular-nums}#s3-playback-history .history-actions{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:20px}#s3-playback-history button{padding:10px;border:1px solid #526984;border-radius:7px;background:#25364d;color:#edf3ff;font:inherit;cursor:pointer}#s3-playback-history button:first-child{background:#284d7b}#s3-playback-history button:focus-visible{outline:2px solid #9ecbff;outline-offset:2px}";
            document.head.append(style);
            const title=document.createElement("h2");title.id="s3-playback-history-title";title.textContent="Playback history found";
            const question=document.createElement("p");question.textContent="Would you like to resume where you left off?";
            const recording=document.createElement("p");recording.textContent=name;recording.style.fontWeight="600";
            const time=document.createElement("div");time.className="history-time";
            const elapsed=document.createElement("strong"),total=document.createElement("span");
            elapsed.textContent=formatTime(history.seconds);total.textContent=formatTime(history.duration);time.append(elapsed,total);
            const progress=document.createElement("progress");progress.max=history.duration;progress.value=history.seconds;progress.setAttribute("aria-label","Previous playback position");
            const detail=document.createElement("p");detail.textContent=Math.floor(history.seconds/history.duration*100)+"% completed · "+history.speed+"× playback speed";
            const actions=document.createElement("div");actions.className="history-actions";
            const resume=document.createElement("button"),begin=document.createElement("button");resume.type=begin.type="button";
            resume.textContent="Resume";begin.textContent="Play from beginning";
            let settled=false;
            function finish(choice){if(settled)return;settled=true;if(panel.open)panel.close();panel.remove();style.remove();resolve(choice);}
            resume.addEventListener("click",()=>finish("resume"));begin.addEventListener("click",()=>finish("beginning"));
            panel.addEventListener("cancel",event=>{event.preventDefault();finish(null);});
            panel.addEventListener("close",()=>finish(null));
            actions.append(resume,begin);panel.append(title,question,recording,time,progress,detail,actions);document.body.append(panel);
            panel.showModal();resume.focus();
        });
    }
    function historySelector(payload){return payload.reconstructionId?"reconstruction:"+payload.reconstructionId:payload.filename;}
    function historyMatches(status,selector){
        return status?.loaded===true&&status.transportError==null&&Number.isSafeInteger(status.sessionToken)&&status.sessionToken>0&&
            historySelector(status.reconstruction?{reconstructionId:status.reconstruction.reconstructionId}:{filename:status.filename})===selector;
    }
    async function checkpointPlaybackHistory(){
        try{await window.replayManagement?.checkpointHistory?.();}catch{/* Optional local history cannot block ordinary replay. */}
    }
    let historyPeriodicPending=false;
    async function periodicPlaybackHistory(){
        if(historyPeriodicPending||busy||scrubbing||!currentStatus?.loaded)return;
        historyPeriodicPending=true;
        try{await checkpointPlaybackHistory();}finally{historyPeriodicPending=false;}
    }
    async function prepareHistoryChoice(result,selector,expectedAudio){
        if(!historyMatches(result,selector)||!["paused","ended"].includes(result.playbackState))throw new Error("Recording load could not be verified.");
        const token=result.sessionToken;
        // Render the paused new epoch first. Existing progress UI then tracks
        // audio preparation. Never run the playhead ahead of audio validation.
        render(result,true);
        while(result.versionedAudio?.phase==="preparing"){
            await new Promise(resolve=>setTimeout(resolve,250));
            result=await getJson("/api/replay/status");
            if(!historyMatches(result,selector)||result.sessionToken!==token||!["paused","ended"].includes(result.playbackState))throw new Error("Replay changed during audio preparation.");
            render(result,true);
        }
        if(result.versionedAudio?.phase!=="ready"||result.versionedAudio?.sessionToken!==token)throw new Error("Replay audio preparation could not be verified.");
        if(expectedAudio&&(result.versionedAudio?.audio?.status!=="delivery_ready"||result.versionedAudio.audio.filename!==expectedAudio))
            throw new Error("Saved audio could not be restored. Replay remains paused; review audio selection.");
        // Both history choices select a position, not a playback action.
        // Leave the verified transport paused (or ended); only Play starts it.
        return result;
    }
    async function loadWithPlaybackHistory(payload){
        const api=window.replayManagement,selector=historySelector(payload);
        let history=null;
        try{history=await api?.historyLookup?.(selector);}catch{/* Optional local history. */}
        if(!history)return withReplayLoading("Loading recording…",()=>command("/api/replay/load",payload));
        const choice=await choosePlaybackHistory(history,select.selectedOptions[0]?.textContent??selector);
        if(choice===null)return null;
        return withReplayLoading("Loading recording…",async()=>{
            let result;
            if(choice==="resume")result=await api.resumeHistory(selector,history.revision);
            else{
                await checkpointPlaybackHistory(); // latest old position before switch
                result=await command("/api/replay/load",payload);
                if(!historyMatches(result,selector))throw new Error("Recording load could not be verified.");
                // Explicit beginning replaces the previous position only after
                // ordinary load admission has actually succeeded.
                await checkpointPlaybackHistory();
            }
            return prepareHistoryChoice(result,selector,choice==="resume"?history.audioChoice:null);
        });
    }
`;

async function test():Promise<void>{
    new Script(REPLAY_HISTORY_BROWSER);
    const harness=String.raw`
        let history=null,choice="resume",calls=[],failLookup=false,failResume=false;
        const state={loaded:true,filename:"Example.jsonl",sessionToken:9,playbackState:"paused",versionedAudio:{sessionToken:9,phase:"ready",audio:{status:"delivery_ready",filename:"Mix.wav"}}};
        const select={selectedOptions:[{textContent:"DJ Set"}]};
        const window={replayManagement:{historyLookup:async s=>{calls.push(["lookup",s]);if(failLookup)throw Error("unavailable");return history;},
            resumeHistory:async(s,r)=>{calls.push(["resume",s,r]);if(failResume)throw Error("refused");return state;},checkpointHistory:async()=>{calls.push(["checkpoint"]);}}};
        const render=()=>{},withReplayLoading=(_label,op)=>op();
        let statusReply=state;const getJson=async()=>{calls.push(["status"]);return statusReply;};
        const setTimeout=fn=>{fn();};
        const command=async(url,body)=>{calls.push([url,body]);return state;};
    `;
    const checks=String.raw`
        choosePlaybackHistory=async()=>choice;
        const payload={filename:"Example.jsonl",audioMode:"versioned"};
        await loadWithPlaybackHistory(payload);assert.deepEqual(calls.map(c=>c[0]),["lookup","/api/replay/load"]);
        calls=[];history={revision:"r",audioChoice:"Mix.wav"};const resumed=await loadWithPlaybackHistory(payload);
        assert.deepEqual(calls.map(c=>c[0]),["lookup","resume"]);
        assert.equal(resumed.sessionToken,9);assert.equal(resumed.playbackState,"paused");
        calls=[];choice="beginning";const beginning=await loadWithPlaybackHistory(payload);assert.deepEqual(calls.map(c=>c[0]),["lookup","checkpoint","/api/replay/load","checkpoint"]);
        assert.equal(beginning.playbackState,"paused");
        calls=[];choice=null;assert.equal(await loadWithPlaybackHistory(payload),null);assert.deepEqual(calls.map(c=>c[0]),["lookup"]);
        calls=[];choice="resume";failResume=true;await assert.rejects(loadWithPlaybackHistory(payload),/refused/);assert.deepEqual(calls.map(c=>c[0]),["lookup","resume"]);
        calls=[];failLookup=true;await loadWithPlaybackHistory(payload);assert.deepEqual(calls.map(c=>c[0]),["lookup","/api/replay/load"]);
        const preparing={...state,versionedAudio:{sessionToken:9,phase:"preparing"}};
        calls=[];const prepared=await prepareHistoryChoice(preparing,"Example.jsonl","Mix.wav");assert.deepEqual(calls.map(c=>c[0]),["status"]);
        assert.equal(prepared.playbackState,"paused");
        calls=[];statusReply={...state,sessionToken:10};await assert.rejects(prepareHistoryChoice(preparing,"Example.jsonl","Mix.wav"),/changed/);assert.deepEqual(calls.map(c=>c[0]),["status"]);
        calls=[];await assert.rejects(prepareHistoryChoice(state,"Example.jsonl","Other.wav"),/Saved audio/);assert.deepEqual(calls,[]);
    `;
    // Run in the same realm as assert so arrays retain their ordinary prototype.
    await new Script('(async(assert)=>{'+harness+REPLAY_HISTORY_BROWSER+checks+'})').runInThisContext()(assert);
}
// This self-test is executed by the compiled Node entry, without DOM or hardware.
if(require.main===module){
    // Supply assert to the VM as an explicit argument, not a browser global.
    void test().then(()=>console.log('R9B playback history browser flow: PASS')).catch(error=>{console.error(error);process.exitCode=1;});
}
