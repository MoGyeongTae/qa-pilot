import { contextBridge, ipcRenderer } from 'electron';
import { API_METHODS, EVENT_NAMES, type Envelope } from '../shared/api';

const bridge: Record<string, unknown> = {};
for (const method of API_METHODS) {
  bridge[method] = async (arg?: unknown) => {
    const res = (await ipcRenderer.invoke(`qa:${method}`, arg)) as Envelope;
    if (!res.ok) throw new Error(res.error);
    return res.value;
  };
}
bridge.on = (name: string, cb: (payload: unknown) => void) => {
  if (!(EVENT_NAMES as readonly string[]).includes(name)) throw new Error('알 수 없는 이벤트');
  const listener = (_e: unknown, payload: unknown) => cb(payload);
  ipcRenderer.on(`qa-event:${name}`, listener);
  return () => void ipcRenderer.removeListener(`qa-event:${name}`, listener);
};
contextBridge.exposeInMainWorld('qa', bridge);
