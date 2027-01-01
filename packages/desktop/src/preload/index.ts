import { contextBridge, ipcRenderer } from 'electron';
import { API_METHODS, EVENT_NAMES, type Envelope } from '../shared/api';
import { isThemeId, THEME_ARG } from '../shared/themes';

// 첫 페인트 전에 테마를 적용한다. 이 시점에는 <html>이 아직 없을 수 있다.
const theme = process.argv.find((a) => a.startsWith(THEME_ARG))?.slice(THEME_ARG.length);
if (isThemeId(theme)) {
  const apply = () => { if (document.documentElement) document.documentElement.dataset.theme = theme; return !!document.documentElement; };
  if (!apply()) new MutationObserver((_m, o) => { if (apply()) o.disconnect(); }).observe(document, { childList: true });
}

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
