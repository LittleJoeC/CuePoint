import * as assert from 'node:assert/strict';
import { Script } from 'node:vm';
import { REPLAY_HISTORY_BROWSER } from './s3-replay-history-browser';

// R6F6D: migrate the served offline browser, not the shared live assets.
// Preserve the existing media controller, telemetry transport and visual
// alignment gestures. Keep legacy WAV as an explicit transition fallback.
// No client-supplied runtime, file path, binding, hash or sample count.
const STATE = String.raw`
    // Remember only explicit audio choices, scoped to the recording name in
    // this desktop/browser profile. A preference never authorizes a binding.
    const versionedAudioPreferences = new Map();
    function versionedAudioPreferenceKey(recording) {
        return typeof recording==="string"&&/^StageS3-[A-Za-z0-9._-]+\.jsonl$/.test(recording)?
            "s3.replay.audio-preference.v1:"+recording:null;
    }
    function validVersionedAudioPreference(value) {
        return typeof value==="string"&&value.length<=255&&!/[\\/\x00-\x1f\x7f:]/.test(value)&&/^.+\.(wav|flac)$/i.test(value);
    }
    function rememberVersionedAudio(recording,choice) {
        const key=versionedAudioPreferenceKey(recording);
        if(!key||!validVersionedAudioPreference(choice))return;
        versionedAudioPreferences.set(key,choice);
        try{localStorage.setItem(key,choice);}catch{/* Session-memory fallback if storage is unavailable. */}
    }
    function versionedAudioLoadPayload(recording) {
        if(typeof recording==="string"&&/^reconstruction:[a-f0-9-]{36}$/.test(recording))
            return {reconstructionId:recording.slice("reconstruction:".length)};
        const payload={filename:recording,audioMode:"versioned"},key=versionedAudioPreferenceKey(recording);
        if(!key)return payload;
        let choice=versionedAudioPreferences.get(key);
        if(choice===undefined)try{choice=localStorage.getItem(key);}catch{/* Optional storage. */}
        if(validVersionedAudioPreference(choice))payload.audioPreference=choice;
        return payload;
    }
    function calibrationFailureColor(state, noticeFailed = false) {
        return noticeFailed || ["refused","insufficient","error"].includes(state) ? "#ff7777" : "";
    }
    function versionedReplayStatus(raw) {
        const v=raw?.versionedAudio;
        if(!v)return raw;
        const token=raw.sessionToken, a=v.audio, p=v.preview;
        const epoch=raw.loaded===true&&Number.isSafeInteger(token)&&token>0&&v.sessionToken===token;
        const ready=epoch&&v.phase==="ready"&&a?.status==="delivery_ready"&&
            a.url==="/api/replay/audio/"+token&&["wav","flac"].includes(a.identity?.kind);
        const plan=q=>ready&&q?.sessionToken===token&&q.url===a.url&&
            ["before_audio","within_audio","after_audio"].includes(q.state)?q:null;
        const saved=ready&&v.saved?.status==="available"?v.saved.sync?.calibration??null:null;
        const savedPlan=saved?plan(v.plans?.saved):null;
        const preview=ready&&p?.sessionToken===token&&Number.isSafeInteger(p.revision)&&
            p.draft?.status==="preview_only"&&p.draft?.calibration?.method==="manual_offset"?
            {mode:"preview_only",previewId:token,state:"ready",revision:p.revision,draft:p.draft,
             automaticProposal:null,audioPlan:plan(v.plans?.preview)}:null;
        const source=ready?{status:"available",filename:a.filename,url:a.url,format:a.timeline,reason:null}:
            {status:!epoch?"refused":v.phase==="preparing"?"preparing":a?.status??"refused",
             filename:null,url:null,format:null,reason:!epoch?"stale_versioned_audio_session":v.audioReason??a?.reason??null};
        if(raw.reconstruction){
            const direct=plan(v.plans?.saved);
            return {...raw,audioSource:source,audioIncluded:!!direct,audioPlan:direct,
                savedCalibration:null,manualPreview:null};
        }
        return {...raw,audioSource:source,audioIncluded:!!savedPlan,audioPlan:savedPlan,
            savedCalibration:saved,manualPreview:preview};
    }
    function versionedManualRoute(action) {
        const routes={begin:"begin",auto:"automatic",recalibrate:"recalibrate",set:"offset",nudge:"nudge",save:"save",cancel:"cancel"};
        if(!Object.prototype.hasOwnProperty.call(routes,action))throw new Error("Unknown versioned calibration action.");
        return "/api/replay/versioned/"+routes[action];
    }
    function versionedPreviewOwned(owner,p,token) {
        return !!owner&&owner.token===token&&p?.mode==="preview_only"&&p.previewId===owner.id&&p.revision===owner.revision;
    }
`;
const PANEL = String.raw`
    const versionedChoice=document.createElement("select");
    versionedChoice.setAttribute("aria-label","Recording audio file");
    const versionedChoiceButton=document.createElement("button");
    versionedChoiceButton.type="button";versionedChoiceButton.textContent="Load selected audio";
    versionedChoiceButton.title="Reload this recording with the selected audio file; replay returns to the start.";
    const versionedChoices=document.createElement("div");
    versionedChoices.style.display="none";versionedChoices.style.flexBasis="100%";
    versionedChoices.append(versionedChoice,versionedChoiceButton);
    calibrationTitle.after(versionedChoices);
    let versionedChoiceKey="",versionedNotice="",versionedNoticeFailed=false,versionedNoticeToken=null,versionedProposal=null;
    function isVersionedReplay(){return currentStatus?.versionedAudio!=null;}
    let individualOpenedToken=null,individualReturnButton=null,individualOpenScheduled=false,individualSessionToken=null;
    async function finishIndividualCalibration(accept){
        if(individualSessionToken===null||busy||scrubbing||versionedActionBusy())return;
        const token=individualSessionToken,p=ownedManual();if(accept&&(activeToken!==token||!currentStatus?.versionedAudio?.reconstructionCalibration||!p||!manualSaveReady()))return;
        busy=true;controls();
        try{await window.replayManagement.finishIndividualCalibration(token,accept?p.revision:null);}
        catch(error){manualNotice="Unable to return to reconstruction: "+String(error);lastError=manualNotice;message.textContent=manualNotice;}
        finally{busy=false;controls();}
    }
    function updateIndividualCalibration(){
        individualSessionToken??=activeToken;button.disabled=true;select.disabled=true;repairButton.disabled=true;renameButton.disabled=true;
        if(!individualReturnButton){
            individualReturnButton=document.createElement("button");individualReturnButton.type="button";individualReturnButton.textContent="Cancel · Return to reconstruction";
            individualReturnButton.addEventListener("click",()=>void finishIndividualCalibration(false));button.after(individualReturnButton);
        }
        individualReturnButton.disabled=busy||scrubbing||versionedActionBusy();
        if(currentStatus?.versionedAudio?.reconstructionCalibration&&currentStatus.manualPreview&&individualOpenedToken!==activeToken&&!individualOpenScheduled){
            const token=activeToken;individualOpenScheduled=true;
            setTimeout(()=>{individualOpenScheduled=false;if(activeToken!==token||busy||scrubbing||versionedActionBusy()||!currentStatus?.versionedAudio?.reconstructionCalibration||!currentStatus.manualPreview)return;
                if(!manualButton.disabled){individualOpenedToken=token;manualButton.click();}},0);
        }
    }
    function versionedActionBusy(){return isVersionedReplay()&&(visualBusy||currentStatus.versionedAudio.busy===true);}
    function versionedAudioReason(reason){
        const descriptions={unsupported_recording_audio_format:"MP3 recording audio is unsupported because accurate telemetry synchronization cannot be guaranteed. Provide WAV or FLAC. Original files are unchanged.",
            compressed_decoder_unavailable:"FLAC decoder unavailable. Install the application-owned FFmpeg/FFprobe pair before reloading.",
            flac_playback_runtime_unqualified:"FLAC playback requires the qualified Research Studio desktop runtime.",
            flac_playback_profile_unqualified:"This FLAC sample format or sample rate has not yet been qualified for synchronized playback.",
            audio_source_stale:"Recording audio changed. Reload the recording."};
        return descriptions[reason]??String(reason??"Audio unavailable");
    }
    function versionedCalibrationControls(){
        const v=currentStatus.versionedAudio,a=currentStatus.audioSource;
        if(v.reconstructionCalibration){
            setCalibrationState(currentStatus.manualPreview?"missing":"refused","Reconstruction calibration · draft only. Original files are unchanged.","");
            estimateCalibration.disabled=true;checkCalibration.hidden=true;checkCalibration.disabled=true;acceptCalibration.disabled=true;
            return;
        }
        const token=activeToken;
        calibrationKey="versioned:"+token;calibrationProposal=null;
        checkCalibration.hidden=true;checkCalibration.disabled=true;acceptCalibration.disabled=true;
        estimateCalibration.title="Automatically estimate, save and apply synchronization";
        estimateCalibration.setAttribute("aria-label",estimateCalibration.title);
        if(currentStatus.reconstruction){
            const ready=!!currentStatus.audioPlan;
            setCalibrationState(ready?"available":"unavailable",ready?"Accepted reconstruction alignments · continuous audio":
                versionedAudioReason(v.playbackRestriction??v.plans?.saved?.reason),"");
            estimateCalibration.disabled=true;
            return;
        }
        let state="unavailable",caption="",evidence="";
        if(v.phase==="preparing") {state="working";caption="Preparing recording audio and checking saved calibration…";}
        else if(a?.status==="ambiguous")caption="Choose the WAV or FLAC recording audio file below.";
        else if(a?.status==="missing")caption="Telemetry only — add WAV or FLAC audio to the recording folder.";
        else if(a?.status!=="available")caption=versionedAudioReason(a?.reason);
        else if(v.saved?.status==="available"&&currentStatus.savedCalibration){
            state="available";const c=currentStatus.savedCalibration;
            caption="Validated saved calibration · offset "+manualOffsetText(c.offsetNs)+" s";
            evidence=calibrationSummary(c);
        }else if(v.saved?.status==="missing"&&v.saved.reason==="no_calibration"){
            state="missing";caption="No saved calibration. Use Auto Calibrate or Manual Calibrate.";
        }else{state=v.busy?"working":"refused";caption=v.busy?"Validating calibration…":"Saved calibration unavailable: "+String(v.saved?.reason??"reload recording");}
        const blockedPlan=v.plans?.preview?.reason??v.plans?.saved?.reason;
        const restriction=v.playbackRestriction??(blockedPlan==="flac_playback_profile_unqualified"?blockedPlan:null);
        if(restriction)caption+=" · "+versionedAudioReason(restriction);
        if(versionedNoticeToken===token&&versionedNotice)caption+=" · "+versionedNotice;
        setCalibrationState(state,caption,evidence,versionedNoticeToken===token&&versionedNoticeFailed);
        estimateCalibration.disabled=busy||scrubbing||versionedActionBusy()||state!=="missing"||currentStatus.manualPreview!=null||!!v.playbackRestriction;
    }
    function updateVersionedSelection(){
        const v=currentStatus?.versionedAudio;
        if(!v){versionedChoices.style.display="none";versionedChoiceKey="";return;}
        const a=v.audio,candidates=Array.isArray(a?.candidates)?a.candidates.filter(c=>
            typeof c.filename==="string"&&["wav","flac"].includes(c.formatHint)):[];
        const key=JSON.stringify([activeToken,candidates.map(c=>c.filename)]);
        if(key!==versionedChoiceKey){
            versionedChoiceKey=key;versionedChoice.replaceChildren();
            const empty=document.createElement("option");empty.value="";empty.textContent="Choose recording audio…";versionedChoice.append(empty);
            for(const c of candidates){const option=document.createElement("option");option.value=c.filename;option.textContent=c.filename;versionedChoice.append(option);}
            versionedChoice.value=a?.status==="delivery_ready"?a.filename:"";
        }
        const show=v.phase==="ready"&&candidates.length>1;
        versionedChoices.style.display=show?"flex":"none";
        versionedChoice.disabled=busy||scrubbing||versionedActionBusy()||currentStatus.manualPreview!=null;
        versionedChoiceButton.disabled=!show||versionedChoice.disabled||!versionedChoice.value||
            (a?.status==="delivery_ready"&&a.filename===versionedChoice.value);
        // Do not offer an unqualified, unsynchronized raw audio link.
        audioPreview.hidden=true;audioPreview.removeAttribute("href");
        audioCaption.textContent=v.phase==="preparing"?"Preparing recording audio…":
            a?.status==="delivery_ready"?a.identity.kind.toUpperCase()+": "+a.filename:
            a?.status==="ambiguous"?"Multiple supported audio files — choose one":
            a?.status==="missing"?"Telemetry only (no WAV or FLAC)":versionedAudioReason(v.audioReason??a?.reason);
    }
    versionedChoice.addEventListener("change",updateVersionedSelection);
    versionedChoiceButton.addEventListener("click",()=>{
        if(versionedChoiceButton.disabled||!isVersionedReplay())return;
        rememberVersionedAudio(currentStatus.filename,versionedChoice.value);
        void apply("/api/replay/load",{filename:currentStatus.filename,audioMode:"versioned",audioChoice:versionedChoice.value});
    });
    async function versionedVisualCommand(action,payload){
        if(!isVersionedReplay())return command("/api/replay/visual/"+action,payload);
        const reply=await command("/api/replay/versioned/visual/"+action,payload);
        if(reply?.sessionToken!==payload.sessionToken||reply.result?.sessionToken!==payload.sessionToken)throw new Error("Stale visual data.");
        return reply.result;
    }
    // Clicking Auto Calibrate explicitly authorizes the successful estimate.
    // Keep the internal draft off the UI; save only its exact server revision.
    // Refusal is informational, never an implicit manual-calibration action.
    async function autoCalibrateVersioned(){
        if(busy||scrubbing||calibrationRequest!==null||versionedActionBusy()||!manualEligible()||
            calibrationState!=="missing"||currentStatus.manualPreview!=null||currentStatus.versionedAudio.playbackRestriction)return;
        const token=activeToken;
        busy=true;revision++;versionedNoticeToken=token;
        versionedNoticeFailed=false;
        versionedNotice="Automatically estimating synchronization…";
        manualNotice="";controls();
        let saveRequested=false,published=false;
        const readCurrent=async()=>{
            const raw=await getJson("/api/replay/status");
            if(activeToken!==token||raw?.sessionToken!==token||raw.versionedAudio?.sessionToken!==token||!raw.loaded)
                throw new Error("Replay session changed.");
            return raw;
        };
        try{
            const reply=await command(versionedManualRoute("auto"),{sessionToken:token});
            if(reply?.sessionToken!==token||activeToken!==token)throw new Error("Replay session changed.");
            const proposal=reply.result?.evaluation?.proposal,next=reply.result?.preview;
            const raw=await readCurrent(),status=versionedReplayStatus(raw);
            if(!next){
                if(status.manualPreview!==null||status.savedCalibration!==null||!proposal||proposal.status==="proposed")
                    throw new Error("Unexpected automatic result.");
                versionedNoticeFailed=true;
                versionedNotice="Auto calibration unavailable — "+String(proposal.reason??"no usable offset")+". Use Manual Calibrate.";
                render(raw,true);return;
            }
            const q=status.manualPreview,offset=proposal?.offsetNs;
            if(proposal?.status!=="proposed"||!Object.prototype.hasOwnProperty.call({transport:1,fader:1,master_start:1,master_stop:1},proposal.method)||
                typeof offset!=="string"||next.mode!=="create"||next.sessionToken!==token||
                q?.revision!==next.revision||q.draft.calibration.offsetNs!==offset||
                next.draft?.calibration?.offsetNs!==offset||q.draft.calibration.rateCorrectionPpb!==0||
                status.savedCalibration!==null||status.versionedAudio.saved?.status!=="missing"||status.versionedAudio.saved.reason!=="no_calibration")
                throw new Error("Invalid or superseded automatic estimate.");
            if(!q.audioPlan){
                versionedNoticeFailed=true;
                versionedNotice="Auto calibration not saved — "+versionedAudioReason(status.versionedAudio.plans?.preview?.reason??status.versionedAudio.playbackRestriction)+". Reload or use Manual Calibrate to inspect the unsaved draft.";
                render(raw,true);return;
            }
            versionedNotice="Estimate found — saving and validating synchronization…";controls();
            saveRequested=true;
            const saved=await command(versionedManualRoute("save"),{sessionToken:token,revision:q.revision});
            published=!!saved?.result?.sync;
            if(saved?.sessionToken!==token||activeToken!==token)throw new Error("Replay session changed.");
            const confirmed=await readCurrent(),checked=versionedReplayStatus(confirmed),c=saved.result?.sync?.calibration;
            manualOwner=null;manualShownRevision=null;versionedProposal=null;
            if(saved.result?.mode!=="create"||c?.method!=="manual_offset"||c.offsetNs!==offset||c.rateCorrectionPpb!==0||
                checked.manualPreview!==null||checked.versionedAudio.saved?.status!=="available"||
                checked.savedCalibration?.offsetNs!==offset||checked.savedCalibration?.rateCorrectionPpb!==0||!checked.audioIncluded){
                versionedNoticeFailed=true;
                versionedNotice="Automatic save outcome requires reload and validation; do not retry blindly.";
            }else{
                versionedNotice="Automatically calibrated, saved and validated.";
                audioToken=String(token)+":saved";
            }
            lastError="";audioNeedsSeek=true;render(confirmed,true);
        }catch(error){
            if(activeToken===token){
                versionedNoticeFailed=true;
                versionedNotice=(published?"Automatic calibration was saved; reload to verify: ":saveRequested?"Automatic save not confirmed; reload before retrying: ":"Auto calibration failed: ")+String(error);
                // Never retry a write automatically. Refresh authoritative state.
                try{render(await readCurrent(),true);}catch{/* Normal polling recovers. */}
            }
        }finally{busy=false;controls();void poll();}
    }
    async function sendVersionedManual(action,extra){
        if(action==="auto")return autoCalibrateVersioned();
        if(busy||scrubbing||calibrationRequest!==null||versionedActionBusy()||!manualEligible())return;
        const token=activeToken,p=ownedManual();
        const starting=["begin","recalibrate"].includes(action);
        if(starting?currentStatus.manualPreview!=null:!p)return;
        if(action==="save"&&!manualSaveReady())return;
        if(action==="recalibrate"&&!recalibrationEligible())return;
        if(action==="begin"&&calibrationState!=="missing")return;
        const payload={sessionToken:token,...extra};
        if(p&&action!=="cancel")payload.revision=p.revision;
        busy=true;revision++;versionedNoticeToken=token;versionedNotice="";versionedNoticeFailed=false;
        manualNotice=action==="save"?"Saving and independently revalidating calibration…":"Preparing audio calibration…";
        controls();
        let published=false;
        try{
            const reply=await command(versionedManualRoute(action),payload);
            if(reply?.sessionToken!==token||activeToken!==token)throw new Error("Replay session changed.");
            const result=reply.result;
            if(action==="save")published=!!result?.sync;
            const raw=await getJson("/api/replay/status");
            if(raw?.sessionToken!==token||raw.versionedAudio?.sessionToken!==token||!raw.loaded)throw new Error("Replay session changed.");
            const status=versionedReplayStatus(raw);
            if(action==="save"){
                manualOwner=null;manualShownRevision=null;versionedProposal=null;
                const c=result?.sync?.calibration,accepted=p.draft.calibration.offsetNs;
                if(c?.method!=="manual_offset"||c.offsetNs!==accepted||status.manualPreview!==null||
                    status.savedCalibration?.offsetNs!==accepted||status.versionedAudio.saved?.status!=="available"){
                    versionedNoticeFailed=true;
                    versionedNotice="Save outcome requires reload and validation; do not retry blindly.";
                    manualNotice=versionedNotice;
                }else{
                    versionedNotice="Calibration saved and independently validated.";manualNotice="";
                    audioToken=String(token)+":saved";
                    if(manualPanel.matches(":popover-open"))manualPanel.hidePopover();
                }
            }else if(action==="cancel"){
                if(status.manualPreview!==null)throw new Error("Preview was not discarded.");
                manualOwner=null;manualShownRevision=null;versionedProposal=null;manualNotice="";
                if(status.savedCalibration)audioToken=String(token)+":saved";
                if(manualPanel.matches(":popover-open"))manualPanel.hidePopover();
            }else{
                const next=result,q=status.manualPreview;
                if(next?.sessionToken!==token||q?.revision!==next.revision||q.draft.calibration.offsetNs!==next.draft?.calibration?.offsetNs)
                    throw new Error("Invalid or superseded preview response.");
                manualOwner={token,id:q.previewId,revision:q.revision};manualShownRevision=null;
                if(action==="recalibrate")audioToken=String(token)+":manual:"+q.previewId;
                if(starting)versionedProposal=null;
                manualNotice="";versionedNotice="";
                if(!q.audioPlan)manualNotice=versionedAudioReason(status.versionedAudio.plans?.preview?.reason??status.versionedAudio.playbackRestriction);
            }
            lastError="";audioNeedsSeek=true;render(raw,true);
            if(starting&&!manualPanel.matches(":popover-open"))manualPanel.showPopover();
        }catch(error){
            if(activeToken===token){
                versionedNoticeFailed=true;
                versionedNotice=(published?"Calibration was saved; reload to verify: ":action==="save"?"Save not confirmed; reload before retrying: ":"Calibration request refused: ")+String(error);
                manualNotice=versionedNotice;
                // No write retry. A fresh status determines whether the draft
                // or a persisted calibration still exists.
                try{const raw=await getJson("/api/replay/status");if(raw?.sessionToken===token)render(raw,true);}catch{/* Normal poll will recover. */}
            }
        }finally{busy=false;controls();void poll();}
    }
`;

// R6G1B3: presentation only. Progress is an observation, never admission
// or cancellation authority. While the modal is visible, use a bounded
// read-only status poll that does not render or advance replay state.
const LOADING = String.raw`
    const replayLoadingJobs=new Map();
    let replayLoadingTimer=null,replayLoadingPanel=null,replayLoadingTitle=null;
    let replayProgressRows=[],replayProgressInterval=null,replayProgressRequest=null;
    let replayProgressLabel=null,replayProgressToken=null,replayProgressJob=null;
    function replayProgressAllowed(label){
        switch(label){
            case "Preparing recording audio…":return ["prepare_audio","validate_saved"];
            case "Preparing manual calibration…":return ["calibrate_manual","calibrate_replace"];
            case "Automatically calibrating audio…":return ["calibrate_auto"];
            case "Saving and validating calibration…":return ["save_calibration","validate_saved"];
            case "Indexing audio and telemetry…":return ["index_visual","open_flac_waveform"];
            default:return [];
        }
    }
    function replayProgressTime(seconds){
        const n=Math.max(0,Math.ceil(seconds)),h=Math.floor(n/3600),m=Math.floor(n%3600/60),s=n%60;
        return h?h+"h "+m+"m "+s+"s":m?m+"m "+s+"s":s+"s";
    }
    function replayProgressView(raw,token,label){
        const v=raw?.versionedAudio,allowed=replayProgressAllowed(label);
        if(!Number.isSafeInteger(token)||token<=0||raw?.loaded!==true||raw.sessionToken!==token||v?.sessionToken!==token||
            v.phase==="closed"||v.audioReason==="audio_source_stale"||!allowed.length)return [];
        const operations={prepare_audio:"Audio preparation",validate_saved:"Independent saved calibration check",
            calibrate_manual:"Manual calibration",calibrate_replace:"Recalibration",calibrate_auto:"Automatic calibration",
            save_calibration:"Calibration save",index_visual:"Visual index",open_flac_waveform:"FLAC waveform index"};
        const phases={probe_audio:"Reading audio format",decode_audio:"Decoding audio",hash_audio:"Verifying audio bytes",
            index_wav:"Indexing WAV samples",scan_telemetry:"Indexing telemetry",validate_telemetry:"Validating telemetry",
            analyse_evidence:"Analysing synchronization evidence",finalize_calibration:"Finalizing validation",validate_legacy:"Validating legacy calibration"};
        const rows=[];
        for(const p of [v.visualProcessing,v.processing]){
            if(!p||p.sessionToken!==token||!allowed.includes(p.operation)||rows.some(r=>r.operation===p.operation))continue;
            const stage=p.stage,op=operations[p.operation];
            if(!stage){rows.push({operation:p.operation,label:op,percent:null,detail:"Preparing processing stage…"});continue;}
            if(!Object.prototype.hasOwnProperty.call(phases,stage.phase))continue;
            const name=op+" · "+phases[stage.phase];
            if(stage.total===null&&stage.unit===null&&stage.completed===0){rows.push({operation:p.operation,label:name,percent:null,detail:"Progress is not measurable for this stage."});continue;}
            if(!Number.isSafeInteger(stage.total)||stage.total<=0||!Number.isSafeInteger(stage.completed)||stage.completed<0||stage.completed>stage.total)continue;
            const frames=["decode_audio","index_wav"].includes(stage.phase)&&stage.unit==="frames"&&Number.isSafeInteger(stage.sampleRate)&&stage.sampleRate>0;
            const bytes=["hash_audio","scan_telemetry"].includes(stage.phase)&&stage.unit==="bytes"&&stage.sampleRate===null;
            if(!frames&&!bytes)continue;
            const percent=stage.completed===stage.total?100:Math.floor(stage.completed/stage.total*100);
            const count=frames?replayProgressTime(Math.floor(stage.completed/stage.sampleRate))+" / "+replayProgressTime(Math.ceil(stage.total/stage.sampleRate))+" audio":
                (stage.completed/1048576).toFixed(1)+" / "+(stage.total/1048576).toFixed(1)+" MiB";
            const eta=percent===100?"Stage complete — waiting for next step":
                Number.isFinite(p.stageEtaMs)&&p.stageEtaMs>0?"About "+replayProgressTime(p.stageEtaMs/1000)+" remaining in this stage":"Estimating stage time…";
            rows.push({operation:p.operation,label:name,percent,detail:count+" · "+eta});
        }
        return rows;
    }
    function paintReplayProgress(rows){
        if(!rows.length)rows=[{label:"Working…",percent:null,detail:"Waiting for measurable progress…"}];
        replayProgressRows.forEach((row,i)=>{
            const v=rows[i];row.host.hidden=!v;if(!v)return;
            row.caption.textContent=v.label+(v.percent===null?"":" — "+v.percent+"%");
            row.progress.setAttribute("aria-label",v.label);
            if(v.percent===null)row.progress.removeAttribute("value");else row.progress.value=v.percent;
            row.detail.textContent=v.detail;
        });
    }
    function resetReplayProgress(){
        replayProgressRequest?.abort();
        if(replayProgressRows.length)paintReplayProgress([]);
    }
    async function pollReplayProgress(){
        const label=replayLoadingLabel(),token=activeToken;
        if(!replayLoadingPanel?.open||replayProgressRequest||!replayProgressAllowed(label).length||!Number.isSafeInteger(token))return;
        const job=replayProgressJob,request=new AbortController();replayProgressRequest=request;
        const current=()=>!request.signal.aborted&&replayLoadingPanel?.open&&replayProgressLabel===label&&
            replayProgressToken===token&&replayProgressJob===job&&activeToken===token&&replayLoadingLabel()===label;
        try{
            const response=await fetch("/api/replay/status",{cache:"no-store",signal:AbortSignal.any([request.signal,AbortSignal.timeout(5000)])});
            if(!response.ok)throw Error("Progress status unavailable");
            const raw=await response.json();
            if(current())paintReplayProgress(replayProgressView(raw,token,label));
        }catch{if(current())paintReplayProgress([]);}
        finally{if(replayProgressRequest===request)replayProgressRequest=null;}
    }
    function replayLoadingLabel(){
        const jobs=Array.from(replayLoadingJobs.values());
        if(jobs.length)return jobs[jobs.length-1];
        const v=currentStatus?.versionedAudio;
        return currentStatus?.loaded===true&&v?.sessionToken===activeToken&&v?.phase==="preparing"?
            "Preparing recording audio…":null;
    }
    function createReplayLoadingPanel(){
        const panel=document.createElement("dialog");
        panel.id="s3-replay-loading";panel.setAttribute("aria-labelledby","s3-replay-loading-title");
        panel.setAttribute("aria-describedby","s3-replay-loading-detail");
        const style=document.createElement("style");
        style.textContent="#s3-replay-loading{box-sizing:border-box;width:min(460px,calc(100vw - 32px));max-width:100%;margin:auto;padding:26px;background:#1b2637;color:#edf3ff;border:1px solid #2f4058;border-radius:14px;box-shadow:0 16px 60px #0008;font-family:Segoe UI,system-ui,sans-serif;text-align:left} #s3-replay-loading::backdrop{background:rgba(9,14,23,.74)} #s3-replay-loading-title{font-size:20px;margin:12px 0 14px;color:#edf3ff} #s3-replay-loading progress{display:block;width:100%;height:8px;accent-color:#7bddb5;margin:16px 0} #s3-replay-loading p{font-size:13px;line-height:1.5;color:#aebcd0;margin:0} #s3-replay-loading .loading-eyebrow{font-size:10px;letter-spacing:1.8px;color:#93a6c0;font-weight:650}";
        document.head.append(style);
        const title=document.createElement("h2");title.id="s3-replay-loading-title";title.setAttribute("role","status");
        const lanes=document.createElement("div");
        for(let i=0;i<2;i++){
            const host=document.createElement("section");host.style.margin="14px 0 18px";
            const caption=document.createElement("p");caption.style.fontWeight="600";
            const progress=document.createElement("progress");progress.max=100;progress.style.margin="8px 0";
            const detail=document.createElement("p");host.append(caption,progress,detail);lanes.append(host);
            replayProgressRows.push({host,caption,progress,detail});
        }
        const detail=document.createElement("p");detail.id="s3-replay-loading-detail";detail.textContent="Estimates are for the current stage. This window closes when the operation finishes.";
        panel.append(title,lanes,detail);paintReplayProgress([]);
        // Escape must not imply that an admitted calibration save was cancelled.
        // Native window close retains the existing cooperative shutdown path.
        panel.addEventListener("cancel",event=>event.preventDefault());
        document.body.append(panel);replayLoadingPanel=panel;replayLoadingTitle=title;
    }
    function refreshReplayLoading(){
        const label=replayLoadingLabel(),job=Array.from(replayLoadingJobs.keys()).at(-1)??null;
        if(label!==replayProgressLabel||activeToken!==replayProgressToken||job!==replayProgressJob){
            replayProgressLabel=label;replayProgressToken=activeToken;replayProgressJob=job;resetReplayProgress();
        }
        if(!label){
            if(replayProgressInterval!==null){clearInterval(replayProgressInterval);replayProgressInterval=null;}
            if(replayLoadingTimer!==null){clearTimeout(replayLoadingTimer);replayLoadingTimer=null;}
            if(replayLoadingPanel?.open)replayLoadingPanel.close();
            return;
        }
        if(replayLoadingPanel?.open){if(replayLoadingTitle.textContent!==label)replayLoadingTitle.textContent=label;return;}
        if(replayLoadingTimer!==null)return;
        replayLoadingTimer=setTimeout(()=>{
            replayLoadingTimer=null;
            const next=replayLoadingLabel();if(!next)return;
            if(!replayLoadingPanel)createReplayLoadingPanel();
            replayLoadingTitle.textContent=next;
            if(!replayLoadingPanel.open)replayLoadingPanel.showModal();
            if(replayProgressInterval===null)replayProgressInterval=setInterval(()=>void pollReplayProgress(),500);
        },300);
    }
    async function withReplayLoading(label,operation){
        const job=Symbol();replayLoadingJobs.set(job,label);
        try{refreshReplayLoading();return await operation();}
        finally{replayLoadingJobs.delete(job);refreshReplayLoading();}
    }
    async function apply(url,body,historyPrompt=false){
        if(historyPrompt&&url==="/api/replay/load"&&window.replayManagement?.historyLookup)return applyReplayCommand(url,body,true);
        if(url!=="/api/replay/load"||busy||scrubbing||calibrationRequest!==null)return applyReplayCommand(url,body);
        return withReplayLoading("Loading recording…",()=>applyReplayCommand(url,body));
    }
    async function autoCalibrateVersioned(){
        return withReplayLoading("Automatically calibrating audio…",()=>autoCalibrateVersionedCore());
    }
    async function sendVersionedManual(action,extra){
        const label=action==="save"?"Saving and validating calibration…":
            ["begin","recalibrate"].includes(action)?"Preparing manual calibration…":null;
        return label?withReplayLoading(label,()=>sendVersionedManualCore(action,extra)):sendVersionedManualCore(action,extra);
    }
    async function versionedVisualCommand(action,payload){
        return action==="open"?withReplayLoading("Indexing audio and telemetry…",()=>versionedVisualCommandCore(action,payload)):
            versionedVisualCommandCore(action,payload);
    }
`;

export function versionedReplayBrowser(source:string):string {
    let result=source;
    const replace=(before:string,after:string,count=1)=>{
        const parts=result.split(before);assert.equal(parts.length-1,count,'R6F6D incompatible browser anchor: '+before);result=parts.join(after);
    };
    replace('    function controls() {',STATE+PANEL+LOADING+REPLAY_HISTORY_BROWSER+'\n    function controls() {');
    replace('        currentStatus = status;','        status = versionedReplayStatus(status);\n        if(status?.manualPreview&&versionedProposal?.token===status.sessionToken)status.manualPreview.automaticProposal=versionedProposal.value;\n        currentStatus = status;');
    replace('        if (select.value) void apply("/api/replay/load", { filename: select.value });',
        '        if (select.value) void apply("/api/replay/load", versionedAudioLoadPayload(select.value),true);');
    replace('    estimateCalibration.textContent = "Estimate";', '    estimateCalibration.textContent = "Auto Calibrate";');
    replace('    manualButton.textContent = "Manual offset";', '    manualButton.textContent = "Manual Calibrate";');
    replace('        manualButton.textContent = p ? "Manual preview" : recalibrating ? "Recalibrate" : "Manual offset";', '        manualButton.textContent = "Manual Calibrate";');
    // Explicit failure state survives ordinary polling; normal states clear the inline color.
    replace('    function setCalibrationState(state, caption, evidence = "") {',
        '    function setCalibrationState(state, caption, evidence = "", noticeFailed = false) {\n        calibrationCaption.style.color = calibrationFailureColor(state, noticeFailed);');
    replace('    function updateCalibrationControls() {','    function updateCalibrationControls() {\n        if(isVersionedReplay()){versionedCalibrationControls();return;}\n        checkCalibration.hidden=false;estimateCalibration.title="Estimate, save and apply synchronization";estimateCalibration.setAttribute("aria-label",estimateCalibration.title);');
    replace('    async function runCalibration(action, automaticCheck = null) {','    async function runCalibration(action, automaticCheck = null) {\n        if(isVersionedReplay())return;');
    replace('        updateCalibrationControls();\n        updateManualControls();','        updateVersionedSelection();\n        updateCalibrationControls();\n        updateManualControls();\n        if(currentStatus?.versionedAudio?.reconstructionCalibration||individualSessionToken!==null)updateIndividualCalibration();');
    replace('        return manualOwner && p?.mode === "preview_only" && manualOwner.token === activeToken &&','        if(isVersionedReplay())return versionedPreviewOwned(manualOwner,p,activeToken)?p:null;\n        return manualOwner && p?.mode === "preview_only" && manualOwner.token === activeToken &&');
    replace('            manualOwner = { token: activeToken, id: p.previewId };','            manualOwner = { token: activeToken, id: p.previewId, revision: p.revision };');
    replace('    async function sendManual(action, extra) {','    async function sendManual(action, extra) {\n        if(isVersionedReplay())return sendVersionedManual(action,extra);');
    replace('    const manualCancel = manualControl("Close", () => {',
        '    const manualCancel = manualControl("Close", () => {\n        if(currentStatus?.versionedAudio?.reconstructionCalibration){void finishIndividualCalibration(false);return;}');
    replace('    const manualSave = manualControl("Accept & Save", () => {',
        '    const manualSave = manualControl("Accept & Save", () => {\n        if(currentStatus?.versionedAudio?.reconstructionCalibration){void finishIndividualCalibration(true);return;}');
    replace('        manualCancel.textContent = p ? "Discard preview" : "Close";',
        '        manualCancel.textContent = currentStatus?.versionedAudio?.reconstructionCalibration?"Cancel · Return":p ? "Discard preview" : "Close";\n        manualSave.textContent=currentStatus?.versionedAudio?.reconstructionCalibration?"Accept Calibration":"Accept & Save";');
    replace('        const blocked = busy || scrubbing || calibrationRequest !== null;','        const blocked = busy || scrubbing || calibrationRequest !== null || versionedActionBusy();');
    replace('        return p?.state === "ready" && !busy && !scrubbing && calibrationRequest === null &&','        return p?.state === "ready" && !busy && !scrubbing && calibrationRequest === null &&\n            (!isVersionedReplay()||(!versionedActionBusy()&&!!p.audioPlan)) &&');
    replace('    async function refreshVisual() {','    async function refreshVisual() {\n        if(isVersionedReplay()&&(busy||currentStatus.versionedAudio.busy===true))return;');
    replace('    function updateVisualControls(){','    function updateVisualControls(){\n        if(currentStatus?.reconstruction||(isVersionedReplay()&&currentStatus.audioSource?.status!=="available")){resetVisual(activeToken);if(manualPanel.matches(":popover-open"))manualPanel.hidePopover();return;}');
    replace('await command("/api/replay/visual/open",{sessionToken:token})','await versionedVisualCommand("open",{sessionToken:token})');
    replace('await command("/api/replay/visual/window",req)','await versionedVisualCommand("window",req)');
    replace('The original sync.json will be backed up.', 'The original calibration file will be backed up.');
    replace("s to this recording's sync.json?", "s for this selected recording audio file?");
    // These labels describe native audio, not a fictitious WAV container.
    replace('s.wavFilename+" · "','(s.audioFilename??s.wavFilename)+" · "');
    replace('"WAV mono":ch===0?"WAV left":"WAV right"','"Audio mono":ch===0?"Audio left":"Audio right"');
    replace('Drag WAV','Drag audio',2);
    replace('a WAV point and a telemetry point','an audio point and a telemetry point');
    replace('"WAV "+alignMarker.audio','"Audio "+alignMarker.audio');
    replace('WAV and telemetry must overlap','audio and telemetry must overlap');
    replace('Indexing WAV and telemetry…','Indexing audio and telemetry…',2);
    replace('no WAV in view','no audio in view');
    replace('telemetry time at WAV time zero','telemetry time at audio time zero');
    replace('WAV playback failed','Recording audio playback failed');
    replace('Loading synchronized WAV…','Loading synchronized audio…');
    replace('Browser WAV duration disagrees','Browser audio duration disagrees');
    replace('waiting for WAV start','waiting for audio start');
    replace('Synced audio: WAV ended','Synced audio: audio ended');
    replace('Synced audio · WAV ','Synced audio · ');
    // Route only slow operations through the presentation wrapper. All old
    // guards, result handling and command ownership remain in the originals.
    replace('    async function apply(url, body) {','    async function applyReplayCommand(url, body, historyPrompt=false) {');
    replace('            render(await command(url, payload), true);',
        '            const result=await (historyPrompt&&url==="/api/replay/load"?loadWithPlaybackHistory(payload):command(url,payload));\n            if(result!==null)render(result,true);');
    replace('    setInterval(() => { void poll(); }, 100);',
        '    setInterval(() => { void poll(); }, 100);\n    setInterval(()=>void periodicPlaybackHistory(),5000);');
    replace('    async function autoCalibrateVersioned(){\n        if(busy','    async function autoCalibrateVersionedCore(){\n        if(busy');
    replace('    async function sendVersionedManual(action,extra){\n        if(action===','    async function sendVersionedManualCore(action,extra){\n        if(action===');
    replace('    async function versionedVisualCommand(action,payload){\n        if(!isVersionedReplay())','    async function versionedVisualCommandCore(action,payload){\n        if(!isVersionedReplay())');
    replace('            const saved=await command(versionedManualRoute("save"),{sessionToken:token,revision:q.revision});',
        '            const saved=await withReplayLoading("Saving and validating calibration…",()=>command(versionedManualRoute("save"),{sessionToken:token,revision:q.revision}));');
    replace('        updateVersionedSelection();\n        updateCalibrationControls();','        refreshReplayLoading();\n        updateVersionedSelection();\n        updateCalibrationControls();');
    // R8C uses the existing transport controls, not a new management UI.
    replace('    function calibrationSession() {','    function calibrationSession() {\n        if(currentStatus?.reconstruction)return null;');
    replace('    function updateDetails(status) {',String.raw`    function updateDetails(status) {
        const r=status?.reconstruction;
        if(r){
            const elapsed=Number(r.elapsedNs)/1e9,duration=Number(r.durationNs)/1e9;
            slider.max=String(duration);slider.value=String(elapsed);
            time.textContent=formatTime(elapsed)+" / "+formatTime(duration);
            message.textContent=r.telemetryStatus==="active"?
                "Reconstruction · "+r.telemetryFilename+(r.completion==="interrupted"?" · interrupted source":""):
                r.telemetryStatus==="ended"?"Reconstruction · audio ended":"Reconstruction · telemetry unavailable (audio continues)";
            for(const id of DECKS)setRecordedMetadata(status.snapshot?.decks?.find(d=>d.deck===id)??{deck:id,trackKey:null});
            return;
        }`);
    // Preserve the original v1/v2 name grammar after removing only the
    // strictly shaped composite prefix; old artwork URLs remain unchanged.
    replace('ARTWORK_URL.test(url)',String.raw`(ARTWORK_URL.test(url)||(/^\/api\/replay\/artwork\/[1-9][0-9]*\/[0-9]+\/[a-f0-9-]{36}\//.test(url)&&ARTWORK_URL.test(url.replace(/^(\/api\/replay\/artwork\/[1-9][0-9]*\/)[0-9]+\/[a-f0-9-]{36}\//,"$1"))))`);
    new Script(result,{filename:'s3-dashboard-offline-replay.js'});
    return result;
}

async function testReplayLoading():Promise<void> {
    // Fake only the presentation boundary and timer; no simulated backend
    // success is used to authorize a calibration or new recording epoch.
    const harness=String.raw`
        let currentStatus=null,activeToken=null,busy=false,scrubbing=false,calibrationRequest=null;
        let timer=null,interval=null,opened=0,closed=0,calls=[],progressReply=null,holdProgress=false,releaseProgress=null;
        function setInterval(fn,ms){assert.equal(ms,500);assert.equal(interval,null);interval=fn;return 2;}
        function clearInterval(id){assert.equal(id,2);interval=null;}
        async function fetch(url,options){assert.equal(url,"/api/replay/status");assert.equal(options.cache,"no-store");if(holdProgress)await new Promise(r=>releaseProgress=r);return {ok:true,json:async()=>progressReply};}
        function setTimeout(fn,ms){assert.equal(ms,300);assert.equal(timer,null);timer=fn;return 1;}
        function clearTimeout(id){assert.equal(id,1);timer=null;}
        function tick(){const fn=timer;timer=null;assert.ok(fn);fn();}
        class Element{
            constructor(){this.open=false;this.children=[];this.textContent="";this.attributes={};this.style={};}
            setAttribute(k,v){this.attributes[k]=v;}
            removeAttribute(k){delete this.attributes[k];if(k==="value")delete this.value;}
            addEventListener(k,fn){this[k]=fn;}
            append(...children){this.children.push(...children);}
            showModal(){assert.equal(this.open,false);this.open=true;opened++;}
            close(){assert.equal(this.open,true);this.open=false;closed++;}
        }
        const document={createElement:()=>new Element(),head:new Element(),body:new Element()};
        let pending;
        const defer=()=>new Promise((resolve,reject)=>{pending={resolve,reject};});
        function applyReplayCommand(url){calls.push(url);return defer();}
        function autoCalibrateVersionedCore(){calls.push("auto");return defer();}
        function sendVersionedManualCore(action){calls.push(action);return defer();}
        function versionedVisualCommandCore(action){calls.push(action);return defer();}
    `;
    const checks=String.raw`
        (async()=>{
            let job=apply("/api/replay/seek",{});assert.equal(timer,null);pending.resolve(1);assert.equal(await job,1);
            job=apply("/api/replay/load",{});assert.ok(timer);pending.resolve(2);assert.equal(await job,2);assert.equal(timer,null);assert.equal(opened,0);
            job=apply("/api/replay/load",{});tick();assert.equal(replayLoadingTitle.textContent,"Loading recording…");
            activeToken=7;currentStatus={loaded:true,versionedAudio:{sessionToken:7,phase:"preparing"}};
            pending.resolve(3);assert.equal(await job,3);assert.equal(replayLoadingTitle.textContent,"Preparing recording audio…");assert.equal(opened,1);assert.equal(closed,0);
            const snapshot=(operation,phase,completed,total,unit="frames",sampleRate=48000,sessionToken=7)=>({sessionToken,operation,stage:{phase,completed,total,unit,sampleRate},stageEtaMs:15000});
            const raw=(processing,visualProcessing=null)=>({loaded:true,sessionToken:7,versionedAudio:{sessionToken:7,phase:"preparing",processing,visualProcessing}});
            progressReply=raw(snapshot("prepare_audio","decode_audio",48000*384,48000*600));
            await pollReplayProgress();assert.equal(replayProgressRows[0].progress.value,64);
            assert.match(replayProgressRows[0].detail.textContent,/About 15s remaining in this stage/);
            assert.equal(replayProgressRows[1].host.hidden,true);
            progressReply=raw(snapshot("prepare_audio","decode_audio",1,10,"frames",48000,6));
            await pollReplayProgress();assert.equal(replayProgressRows[0].progress.value,undefined);
            progressReply=raw(snapshot("prepare_audio","probe_audio",0,null,null,null));
            await pollReplayProgress();assert.equal(replayProgressRows[0].progress.value,undefined);
            const lanes=replayProgressView(raw(snapshot("open_flac_waveform","decode_audio",4,10),snapshot("index_visual","scan_telemetry",10,10,"bytes",null)),7,"Indexing audio and telemetry…");
            assert.equal(lanes.length,2);assert.equal(lanes[0].percent,100);assert.equal(lanes[1].percent,40);assert.match(lanes[0].detail,/Stage complete/);
            assert.equal(replayProgressView(raw(snapshot("prepare_audio","decode_audio",11,10)),7,"Preparing recording audio…").length,0);
            assert.equal(replayProgressView(raw(snapshot("prepare_audio","decode_audio",1,10)),7,"Saving and validating calibration…").length,0);
            currentStatus.versionedAudio.phase="ready";refreshReplayLoading();assert.equal(closed,1);assert.equal(interval,null);
            currentStatus.versionedAudio.phase="preparing";currentStatus.versionedAudio.sessionToken=6;refreshReplayLoading();assert.equal(timer,null);
            currentStatus=null;
            job=sendVersionedManual("begin",{});tick();assert.equal(replayLoadingTitle.textContent,"Preparing manual calibration…");pending.reject(Error("refused"));await assert.rejects(job,/refused/);assert.equal(closed,2);
            job=versionedVisualCommand("open",{});tick();assert.equal(replayLoadingTitle.textContent,"Indexing audio and telemetry…");pending.resolve(4);assert.equal(await job,4);assert.equal(closed,3);
            job=versionedVisualCommand("window",{});assert.equal(timer,null);pending.resolve(5);assert.equal(await job,5);
            job=sendVersionedManual("save",{});tick();assert.equal(replayLoadingTitle.textContent,"Saving and validating calibration…");
            let prevented=false;replayLoadingPanel.cancel({preventDefault:()=>{prevented=true;}});assert.ok(prevented&&replayLoadingPanel.open);
            pending.resolve(6);assert.equal(await job,6);assert.equal(closed,4);
            job=autoCalibrateVersioned();tick();assert.equal(replayLoadingTitle.textContent,"Automatically calibrating audio…");
            const previous=pending;const save=withReplayLoading("Saving and validating calibration…",defer);assert.equal(replayLoadingTitle.textContent,"Saving and validating calibration…");
            pending.resolve(7);await save;assert.equal(replayLoadingTitle.textContent,"Automatically calibrating audio…");assert.equal(closed,4);
            previous.resolve(8);await job;assert.equal(closed,5);assert.equal(opened,5);assert.equal(replayLoadingJobs.size,0);
            assert.equal(document.body.children.length,1);assert.equal(document.head.children.length,1);
            activeToken=8;currentStatus={loaded:true,versionedAudio:{sessionToken:8,phase:"preparing"}};refreshReplayLoading();tick();
            holdProgress=true;const late=pollReplayProgress();assert.ok(replayProgressRequest);
            const signal=replayProgressRequest.signal;
            currentStatus=null;refreshReplayLoading();assert.equal(closed,6);assert.equal(timer,null);assert.ok(signal.aborted);
            activeToken=7;currentStatus={loaded:true,versionedAudio:{sessionToken:7,phase:"preparing"}};refreshReplayLoading();tick();
            progressReply=raw(snapshot("prepare_audio","decode_audio",9,10));releaseProgress();await late;
            assert.equal(replayProgressRows[0].progress.value,undefined);assert.equal(replayProgressRequest,null);
            currentStatus=null;refreshReplayLoading();assert.equal(interval,null);
        })()
    `;
    await new Script(harness+LOADING+checks).runInNewContext({assert,AbortController,AbortSignal});
    console.log('R6G1B3 determinate progress, measured ETA, simultaneous lanes, stale and invalid status refusal: PASS');
    console.log('R6G1 loading panel delay, preparation continuity, nested save, error/status cleanup and fast-command exclusion: PASS');
}

async function test():Promise<void> {
    await testReplayLoading();
    new Script(STATE+PANEL);
    // Separate contexts model closing/reopening the dashboard with the same profile.
    const prefs=new Map<string,string>();
    const storage={getItem:(k:string)=>prefs.get(k)??null,setItem:(k:string,v:string)=>{prefs.set(k,v);}};
    const preferenceApi=(localStorage:unknown)=>new Script(STATE+'\n({rememberVersionedAudio,versionedAudioLoadPayload});').runInNewContext({localStorage}) as {
        rememberVersionedAudio:(recording:string,choice:string)=>void;versionedAudioLoadPayload:(recording:string)=>unknown};
    const first=preferenceApi(storage),recording='StageS3-test.jsonl',other='StageS3-other.jsonl';
    const payload=(api:ReturnType<typeof preferenceApi>,name=recording)=>JSON.parse(JSON.stringify(api.versionedAudioLoadPayload(name)));
    assert.deepEqual(payload(first),{filename:recording,audioMode:'versioned'});
    first.rememberVersionedAudio(recording,'Mix.FLAC');
    const reopened=preferenceApi(storage);
    assert.deepEqual(payload(reopened),{filename:recording,audioMode:'versioned',audioPreference:'Mix.FLAC'});
    assert.deepEqual(payload(reopened,other),{filename:other,audioMode:'versioned'});
    assert.deepEqual(payload(reopened,'reconstruction:00000000-0000-4000-8000-000000000001'),{reconstructionId:'00000000-0000-4000-8000-000000000001'});
    reopened.rememberVersionedAudio(recording,'Mix.wav');
    for(const invalid of ['../Mix.flac','Mix.mp3','x.wav:stream','Mix.wav\n','x'.repeat(256)+'.wav'])reopened.rememberVersionedAudio(recording,invalid);
    assert.equal(payload(preferenceApi(storage)).audioPreference,'Mix.wav');
    const fallback=preferenceApi({getItem:()=>{throw Error('disabled');},setItem:()=>{throw Error('disabled');}});
    fallback.rememberVersionedAudio(other,'Mix.flac');assert.equal(payload(fallback,other).audioPreference,'Mix.flac');
    console.log('R9B default WAV/FLAC load, reconstruction selector, explicit audio preference, profile reopen, recording isolation and storage fallback: PASS');
    const f=new Script(STATE+'\n({versionedReplayStatus,versionedManualRoute,versionedPreviewOwned,calibrationFailureColor});').runInNewContext() as {
        versionedReplayStatus:(raw:any)=>any;versionedManualRoute:(action:string)=>string;
        versionedPreviewOwned:(owner:any,p:any,token:number)=>boolean;calibrationFailureColor:(state:string,noticeFailed?:boolean)=>string};
    for(const state of ['refused','insufficient','error'])assert.equal(f.calibrationFailureColor(state),'#ff7777');
    for(const state of ['missing','working','available','unchecked','unavailable'])assert.equal(f.calibrationFailureColor(state),'');
    assert.equal(f.calibrationFailureColor('missing',true),'#ff7777');
    const base={loaded:true,sessionToken:7,audioSource:{status:'available'},audioPlan:{legacy:true}};
    assert.equal(f.versionedReplayStatus(base),base);
    const c={method:'manual_offset',offsetNs:'125000000',rateCorrectionPpb:0};
    const plan={sessionToken:7,url:'/api/replay/audio/7',state:'within_audio',durationSeconds:2,targetSeconds:1,playbackRate:1,shouldPlay:false};
    const v={sessionToken:7,phase:'ready',audio:{status:'delivery_ready',filename:'Mix.flac',url:plan.url,identity:{kind:'flac'},timeline:{sampleFrames:96000}},
        saved:{status:'available',sync:{calibration:c}},preview:{sessionToken:7,revision:3,mode:'create',draft:{status:'preview_only',calibration:c}},plans:{saved:plan,preview:plan}};
    const raw={...base,versionedAudio:v};const s=f.versionedReplayStatus(raw);
    assert.equal(s.audioSource.filename,'Mix.flac');assert.equal(s.audioIncluded,true);assert.equal(s.savedCalibration,c);
    assert.equal(s.manualPreview.revision,3);assert.equal(s.manualPreview.audioPlan,plan);
    assert.equal(f.versionedPreviewOwned({token:7,id:7,revision:3},s.manualPreview,7),true);
    assert.equal(f.versionedPreviewOwned({token:7,id:7,revision:2},s.manualPreview,7),false);
    assert.equal(f.versionedPreviewOwned(null,s.manualPreview,7),false);
    for(const changed of [{...v,sessionToken:6},{...v,phase:'preparing'},{...v,audio:{...v.audio,url:'/api/replay/audio/6'}},{...v,audio:{...v.audio,identity:{kind:'mp3'}}}]){
        const x=f.versionedReplayStatus({...base,versionedAudio:changed});assert.equal(x.audioPlan,null);assert.equal(x.manualPreview,null);assert.equal(x.audioIncluded,false);
    }
    const blocked=f.versionedReplayStatus({...base,versionedAudio:{...v,plans:{saved:{...plan,state:'unavailable',url:null},preview:null}}});
    assert.equal(blocked.audioIncluded,false);assert.equal(blocked.manualPreview.audioPlan,null);
    assert.equal(f.versionedManualRoute('auto'),'/api/replay/versioned/automatic');assert.equal(f.versionedManualRoute('set'),'/api/replay/versioned/offset');
    assert.equal(f.versionedManualRoute('save'),'/api/replay/versioned/save');assert.throws(()=>f.versionedManualRoute('__proto__'));
    console.log('R6F6D browser versioned status, qualified plans, exact preview ownership, legacy parity and command routing: PASS (hardware NONE)');
    // Exercise the real versioned command handler with a minimal DOM and
    // a controlled server reply. No simulated result is called Electron proof.
    const element=()=>({style:{},value:'',append(){},before(){},after(){},setAttribute(){},addEventListener(){}});
    let rawState:any={...base,filename:'StageS3-test.jsonl',versionedAudio:{...v,saved:{status:'missing',reason:'no_calibration',sync:null},preview:null,plans:{saved:null,preview:null}}};
    const calls:{route:string;body:any}[]=[];
    let open=false,scenario="success",captionColor="";
    const ctx:any={document:{createElement:element,createTextNode:(x:string)=>x},button:element(),calibrationTitle:element(),
        currentStatus:f.versionedReplayStatus(rawState),activeToken:7,busy:false,scrubbing:false,visualBusy:false,
        calibrationRequest:null,calibrationState:'missing',manualOwner:null,manualShownRevision:null,manualNotice:'',manualInput:{value:'0'},
        lastError:'',audioNeedsSeek:false,audioToken:null,revision:0,
        calibrationKey:null,calibrationProposal:null,checkCalibration:element(),acceptCalibration:element(),estimateCalibration:element(),
        manualOffsetText:(x:string)=>x,calibrationSummary:()=>'',
        setCalibrationState:(state:string,_caption:string,_evidence:string,failed:boolean)=>{captionColor=f.calibrationFailureColor(state,failed);},
        manualPanel:{matches:()=>open,showPopover:()=>{open=true;},hidePopover:()=>{open=false;}},
        manualEligible:()=>true,recalibrationEligible:()=>false,manualSaveReady:()=>true,controls:()=>{},poll:()=>{},
        render:(raw:any)=>{ctx.currentStatus=f.versionedReplayStatus(raw);},getJson:async()=>rawState,
        ownedManual:()=>{const p=ctx.currentStatus.manualPreview;return f.versionedPreviewOwned(ctx.manualOwner,p,7)?p:null;},
        command:async(route:string,body:any)=>{
            calls.push({route,body});
            const audio=rawState.versionedAudio;
            if(route.endsWith('/automatic')){
                if(scenario==='refused')return {sessionToken:7,result:{preview:null,evaluation:{proposal:{status:'insufficient',reason:'insufficient_evidence'}}}};
                audio.preview=scenario==='stale'?{...v.preview,revision:4}:v.preview;
                audio.plans.preview=scenario==='blocked'?null:plan;
                return {sessionToken:7,result:{preview:v.preview,evaluation:{proposal:{status:'proposed',method:'fader',offsetNs:c.offsetNs}}}};
            }
            if(route.endsWith('/begin')){
                audio.preview=v.preview;audio.plans.preview=plan;
                return {sessionToken:7,result:v.preview};
            }
            if(route.endsWith('/offset')){
                assert.equal(body.revision,3);assert.equal(body.offsetSeconds,'0.25');
                audio.preview={...v.preview,revision:4,draft:{...v.preview.draft,calibration:{...c,offsetNs:'250000000'}}};
                return {sessionToken:7,result:audio.preview};
            }
            if(route.endsWith('/save')){
                assert.equal(body.revision,audio.preview.revision);
                if(scenario==='save-failure')throw Error('save_not_confirmed');
                const sync={calibration:audio.preview.draft.calibration};
                audio.saved={status:'available',sync};audio.preview=null;audio.plans={saved:plan,preview:null};
                return {sessionToken:7,result:{mode:'create',sync}};
            }
            throw Error('unexpected route '+route);
        }};
    const ui=new Script(STATE+PANEL+'\n({sendVersionedManual,versionedCalibrationControls,notice:()=>versionedNotice});').runInNewContext(ctx) as {sendVersionedManual:(action:string,extra:object)=>Promise<void>;notice:()=>string;versionedCalibrationControls:()=>void};
    assert.equal(new Script('typeof versionedMode').runInContext(ctx),'undefined');
    console.log('R9B temporary WAV/FLAC checkbox removed: PASS');
    const reset=(kind:string)=>{
        scenario=kind;calls.length=0;open=false;ctx.manualOwner=null;ctx.manualShownRevision=null;
        rawState={...base,filename:'StageS3-test.jsonl',versionedAudio:{...v,saved:{status:'missing',reason:'no_calibration',sync:null},preview:null,plans:{saved:null,preview:null}}};
        ctx.currentStatus=f.versionedReplayStatus(rawState);ctx.calibrationState='missing';
    };
    reset('success');await ui.sendVersionedManual('auto',{});
    assert.deepEqual(calls.map(x=>x.route),['/api/replay/versioned/automatic','/api/replay/versioned/save']);
    assert.equal(calls[1].body.sessionToken,7);assert.equal(calls[1].body.revision,3);assert.equal(Object.keys(calls[1].body).length,2);
    assert.equal(rawState.versionedAudio.saved.sync.calibration.offsetNs,c.offsetNs);
    assert.equal(ctx.manualOwner,null);assert.equal(open,false);assert.match(ui.notice(),/saved and validated/);
    ui.versionedCalibrationControls();assert.equal(captionColor,'');
    for(const kind of ['refused','stale','blocked','save-failure']){
        reset(kind);await ui.sendVersionedManual('auto',{});
        assert.equal(open,false);assert.equal(ctx.manualOwner,null);assert.equal(ctx.busy,false);
        assert.equal(rawState.versionedAudio.saved.status,'missing');
        assert.equal(calls.length,kind==='save-failure'?2:1);
        ui.versionedCalibrationControls();assert.equal(captionColor,'#ff7777');
        assert.match(ui.notice(),kind==='refused'?/unavailable.*insufficient_evidence/:kind==='blocked'?/not saved/:kind==='stale'?/failed.*superseded/:/not confirmed/);
    }
    // Old failure notices cannot bleed into another epoch or a successful retry.
    ctx.activeToken=8;ui.versionedCalibrationControls();assert.equal(captionColor,'');ctx.activeToken=7;
    reset('success');await ui.sendVersionedManual('auto',{});ui.versionedCalibrationControls();assert.equal(captionColor,'');
    console.log('R6F6D calibration failure red, normal status and session/retry color reset: PASS');
    console.log('R6F6D one-click automatic calibration, exact revision save, refusal/stale/blocked/save-failure status and no manual popup: PASS');
    reset('success');await ui.sendVersionedManual('begin',{offsetSeconds:'0.125'});
    assert.deepEqual(calls.map(x=>x.route),['/api/replay/versioned/begin']);assert.equal(ctx.manualOwner.revision,3);assert.equal(open,true);
    assert.equal(rawState.versionedAudio.saved.status,'missing');
    await ui.sendVersionedManual('set',{offsetSeconds:'0.25'});assert.equal(ctx.manualOwner.revision,4);
    await ui.sendVersionedManual('save',{});assert.equal(calls.length,3);assert.equal(rawState.versionedAudio.saved.sync.calibration.offsetNs,'250000000');
    assert.equal(ctx.manualOwner,null);assert.equal(open,false);assert.equal(ctx.busy,false);
    await ui.sendVersionedManual('save',{});assert.equal(calls.length,3);
    console.log('R6F6D manual preview, exact revision edit and explicit save routing: PASS');
}
if(require.main===module)void test().catch(error=>{console.error('R6F6D browser adapter FAILED:',error);process.exitCode=1;});
