import { candidateFragment } from './icePathEvidence.ts';

interface MediaIce {
  kind: string;
  portZero: boolean;
  bundleOnly: boolean;
  mid: string | null;
  index: number;
  ufrag: string;
  password: string;
  candidates: Set<string>;
  ended: boolean;
}

// ICE credentials can be inherited from the session or specified per media section.
function mediaIce(sdp: string): MediaIce[] {
  const sections: MediaIce[] = [];
  let section: MediaIce | undefined;
  let ufrag = '', password = '';
  for (const raw of sdp.split('\n')) {
    const line = raw.trimEnd();
    if (line.startsWith('m=')) {
      const [kind,port] = line.slice(2).split(/\s+/,2);
      section = {kind,portZero:port === '0',bundleOnly:false,mid:null,index:sections.length,ufrag,password,candidates:new Set(),ended:false};
      sections.push(section);
    } else if (line.startsWith('a=ice-ufrag:')) {
      if (section) section.ufrag = line.slice(12); else ufrag = line.slice(12);
    } else if (line.startsWith('a=ice-pwd:')) {
      if (section) section.password = line.slice(10); else password = line.slice(10);
    } else if (section) {
      if (line.startsWith('a=mid:')) section.mid = line.slice(6);
      else if (line === 'a=bundle-only') section.bundleOnly = true;
      else if (line.startsWith('a=candidate:')) section.candidates.add(line.slice(2));
      else if (line === 'a=end-of-candidates') section.ended = true;
    }
  }
  return sections;
}

/** Extract only additional candidates for already accepted media and ICE credentials. */
export function additionalIceCandidates(acceptedSdp: string, receivedSdp: string): RTCIceCandidateInit[] {
  const accepted = mediaIce(acceptedSdp);
  const candidates: RTCIceCandidateInit[] = [], ends: RTCIceCandidateInit[] = [];
  for (const section of mediaIce(receivedSdp)) {
    const active = accepted[section.index];
    if (!active || active.kind !== section.kind || active.mid !== section.mid || !active.ufrag || !active.password ||
        (active.portZero && !active.bundleOnly) || (section.portZero && !section.bundleOnly) ||
        active.ufrag !== section.ufrag || active.password !== section.password || active.ended) continue;
    const media = {sdpMid:active.mid, sdpMLineIndex:active.index, usernameFragment:active.ufrag};
    for (const line of section.candidates) {
      if (line.length > 4096 || active.candidates.has(line)) continue;
      const inlineFragment = candidateFragment(line);
      if (inlineFragment && inlineFragment !== active.ufrag) continue;
      // A capped snapshot remains open to subsequent trickled candidates.
      if (candidates.length === 256) return candidates;
      candidates.push({...media,candidate:line});
    }
    if (section.ended && ends.length < 128) ends.push({...media,candidate:''});
  }
  return candidates.concat(ends);
}
