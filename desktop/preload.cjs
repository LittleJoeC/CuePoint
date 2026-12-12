'use strict';
const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('studio',Object.freeze({
  settings:()=>ipcRenderer.invoke('studio:settings'),
  onboarding:()=>ipcRenderer.invoke('studio:onboarding'),
  saveOnboarding:preference=>ipcRenderer.invoke('studio:save-onboarding',preference),
  chooseRecordings:()=>ipcRenderer.invoke('studio:choose-recordings'),
  resetRecordings:()=>ipcRenderer.invoke('studio:reset-recordings'),
  copyDiagnostics:()=>ipcRenderer.invoke('studio:copy-diagnostics'),
  check:()=>ipcRenderer.invoke('studio:preflight'),
  launch:(mode,lan)=>ipcRenderer.invoke('studio:launch',mode,lan),
  status:()=>ipcRenderer.invoke('studio:status'),
  stop:()=>ipcRenderer.invoke('studio:stop'),
  chooseDevice:()=>ipcRenderer.invoke('studio:choose-device'),
  libraries:()=>ipcRenderer.invoke('studio:libraries'),
  refreshLocalLibraries:()=>ipcRenderer.invoke('studio:refresh-local-libraries'),
  discoverLibraries:()=>ipcRenderer.invoke('studio:discover-libraries'),
  retryDiscovery:()=>ipcRenderer.invoke('studio:retry-discovery'),
  chooseLibrary:(id=null)=>ipcRenderer.invoke('studio:choose-library',id),
  removeLibrary:id=>ipcRenderer.invoke('studio:remove-library',id),
  confirmLibrary:expected=>ipcRenderer.invoke('studio:confirm-library',expected),
  removeAssociation:(token,source)=>ipcRenderer.invoke('studio:remove-association',token,source),
  listLibraryBackups:id=>ipcRenderer.invoke('studio:list-library-backups',id),
  updateLibrary:id=>ipcRenderer.invoke('studio:update-library',id),
  restoreLibrary:(id,backup)=>ipcRenderer.invoke('studio:restore-library',id,backup),
  downloadLibrary:expected=>ipcRenderer.invoke('studio:download-library',expected)
}));
