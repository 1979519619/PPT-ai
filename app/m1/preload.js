const { contextBridge, ipcRenderer } = require('electron');
// Set the same preference on newly created and already-open surfaces. The
// renderer only gets an enum. No user settings file or extra IPC is exposed.
let motion = process.argv.find(arg => arg.startsWith('--ppt-ai-motion='))?.split('=')[1];
function applyMotion() {
  if (document.documentElement) document.documentElement.dataset.motion =
    ['gentle', 'off'].includes(motion) ? motion : 'system';
}
document.addEventListener('DOMContentLoaded', applyMotion, { once: true });
ipcRenderer.on('m1:motion', (_event, mode) => { motion = mode; applyMotion(); });
const invoke = channel => payload => ipcRenderer.invoke('m1:' + channel, payload);
const on = channel => callback => {
  const listener = (_event, value) => callback(value);
  ipcRenderer.on('m1:' + channel, listener);
  return () => ipcRenderer.removeListener('m1:' + channel, listener);
};
contextBridge.exposeInMainWorld('m1', {
  asr: invoke('asr'), ask: invoke('ask'), abort: invoke('abort'), clear: invoke('clear'),
  panelSize: invoke('panelSize'),
  saveMotion: invoke('saveMotion'),
  focusShow: invoke('focusShow'), focusPanel: invoke('focusPanel'), hidePanel: invoke('hidePanel'), quit: invoke('quit'),
  startLasso: invoke('startLasso'), lassoDone: invoke('lassoDone'), lassoCancel: invoke('lassoCancel'), lassoViewport: invoke('lassoViewport'),
  openSettings: invoke('openSettings'), settingsInfo: invoke('settingsInfo'), saveMicrophone: invoke('saveMicrophone'), saveKey: invoke('saveKey'), testKey: invoke('testKey'), openLogs: invoke('openLogs'),
  copyText: invoke('copyText'), petMenu: invoke('petMenu'), petDrag: invoke('petDrag'),
  overlayAction: invoke('overlayAction'), overlayPointer: invoke('overlayPointer'),
  onRec: on('rec'), onDelta: on('delta'), onDone: on('done'), onError: on('error'), onState: on('state'),
  onLassoInit: on('lassoInit'), onLasso: on('lasso'), onSources: on('sources'), onOverlay: on('overlay'), onPetStatus: on('petStatus'),
  onClear: on('clear'), onVoice: on('voice'), onResult: on('result'), onNotice: on('notice'), onStopAudio: on('stopAudio'),
  onAppInfo: on('appInfo'), onMicrophone: on('microphone')
});

