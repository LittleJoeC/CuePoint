'use strict';
const {contextBridge,ipcRenderer}=require('electron');
// The main process validates the exact top-level sender URL and window for
// every call. No generic IPC, filesystem access or evidence is exposed.
contextBridge.exposeInMainWorld('replayManagement',Object.freeze({
  open:()=>ipcRenderer.invoke('recording-management:open'),
  openTrackRecovery:()=>ipcRenderer.invoke('recording-management:open-track-recovery'),
  trackRecoveryTargets:()=>ipcRenderer.invoke('recording-management:track-recovery-targets'),
  previewTrackRecovery:index=>ipcRenderer.invoke('recording-management:preview-track-recovery',index),
  changeTrackRecovery:change=>ipcRenderer.invoke('recording-management:change-track-recovery',change),
  openRename:name=>ipcRenderer.invoke('recording-management:open-rename',name),
  initial:()=>ipcRenderer.invoke('recording-management:initial'),
  progress:()=>ipcRenderer.invoke('recording-management:progress'),
  reconstructionSources:owner=>ipcRenderer.invoke('recording-management:reconstruction-sources',owner),
  reconstructionPreview:request=>ipcRenderer.invoke('recording-management:reconstruction-preview',request),
  applyReconstructionCalibrations:draftId=>ipcRenderer.invoke('recording-management:apply-reconstruction-calibrations',draftId),
  closeReconstructionAudition:()=>ipcRenderer.invoke('recording-management:close-reconstruction-audition'),
  openIndividualCalibration:request=>ipcRenderer.invoke('recording-management:open-individual-calibration',request),
  finishIndividualCalibration:(token,revision)=>ipcRenderer.invoke('recording-management:finish-individual-calibration',token,revision),
  checkpointHistory:()=>ipcRenderer.invoke('recording-management:history-checkpoint'),
  historyLookup:selector=>ipcRenderer.invoke('recording-management:history-lookup',selector),
  resumeHistory:(selector,revision)=>ipcRenderer.invoke('recording-management:history-resume',selector,revision),
  archivedRecordings:()=>ipcRenderer.invoke('recording-management:archived-recordings'),
  publishReconstruction:request=>ipcRenderer.invoke('recording-management:publish-reconstruction',request),
  restoreArchivedRecording:folder=>ipcRenderer.invoke('recording-management:restore-archived-recording',folder),
  recoverReconstruction:discardStage=>ipcRenderer.invoke('recording-management:recover-reconstruction',discardStage),
  recover:()=>ipcRenderer.invoke('recording-management:recover'),
  assess:choice=>ipcRenderer.invoke('recording-management:assess',choice),
  establishIdentity:()=>ipcRenderer.invoke('recording-management:establish-identity'),
  rename:name=>ipcRenderer.invoke('recording-management:rename',name),
  previewArtwork:()=>ipcRenderer.invoke('recording-management:preview-artwork'),
  publishArtwork:()=>ipcRenderer.invoke('recording-management:publish-artwork'),
  openCalibration:()=>ipcRenderer.invoke('recording-management:open-calibration'),
  back:()=>ipcRenderer.invoke('recording-management:back')
}));
