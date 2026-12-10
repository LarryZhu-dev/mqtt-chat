export const DEFAULT_STUN = 'stun:stun.l.google.com:19302';
export interface IceSettings { stun: string; turn: string; username: string; credential: string }
export function readIce(): IceSettings {
  return JSON.parse(sessionStorage.getItem('mqtt-chat.ice') || 'null') ??
    {stun: DEFAULT_STUN, turn:'', username:'', credential:''};
}
export function iceServers(settings: IceSettings): RTCIceServer[] {
  const urls = (value: string, scheme: RegExp) => value.trim().split(/\s+/).filter(Boolean).map(url => {
    if (!scheme.test(url) || /[@#\/]/.test(url)) throw new Error('ICE 地址格式无效，请输入 stun:host 或 turn:host:port');
    return url;
  });
  const stun = urls(settings.stun, /^stuns?:[^?]+$/i);
  const turn = urls(settings.turn, /^turns?:[^?]+(?:\?transport=(?:udp|tcp))?$/i);
  return [...(stun.length ? [{urls:stun}] : []), ...(turn.length ? [{urls:turn,username:settings.username,credential:settings.credential}] : [])];
}
export function saveIce(settings: IceSettings) {
  iceServers(settings);
  sessionStorage.setItem('mqtt-chat.ice', JSON.stringify(settings));
}
