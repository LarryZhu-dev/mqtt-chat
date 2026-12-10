import React, { useState, useEffect } from 'react';
import { Lobby } from './components/Lobby';
import { ChatRoom } from './components/ChatRoom';
import { UserProfile, RoomInfo, PublicRoomPayload, BrokerConfig } from './types';
import { getStoredUser, saveUser, generateRandomUsername, generateAvatarFromSeed, getStoredBroker } from './utils/helpers';
import { MqttService } from './services/mqttService';
import { brokerAddress, readInvite, roomUrl, tabClientId } from './services/roomLinks';
import { Crown, Check, X } from 'lucide-react';

const App: React.FC = () => {
  const [currentUser, setCurrentUser] = useState<UserProfile | null>(null);
  const [currentRoom, setCurrentRoom] = useState<RoomInfo | null>(null);
  const [publicRooms, setPublicRooms] = useState<RoomInfo[]>([]);
  const [urlBroker, setUrlBroker] = useState<BrokerConfig | null>(null);
  
  const [inviteError, setInviteError] = useState('');
  const [showVipInput, setShowVipInput] = useState(false);
  const [vipInputVal, setVipInputVal] = useState('');
  const [savedVipCode, setSavedVipCode] = useState<string | undefined>(undefined);

  useEffect(() => {
    if (!window.isSecureContext || !window.crypto?.subtle || !window.RTCPeerConnection) {
      setInviteError('此设备需要支持 WebRTC 的浏览器，并通过 HTTPS 或 localhost 访问。');
      return;
    }
    const sessionClientId = tabClientId();
    const stored = getStoredUser();
    const storedBroker = getStoredBroker();
    let invite;
    try { invite = readInvite(new URL(location.href)); }
    catch { setInviteError('邀请链接无效，请向房间成员重新获取完整链接。'); return; }
    const roomParam = invite?.roomId;

    let initUsername = stored?.username || '';
    if (!initUsername && roomParam) {
        initUsername = generateRandomUsername();
    }

    const user: UserProfile = {
        clientId: sessionClientId,
        username: initUsername,
        avatarBase64: stored?.avatarBase64 || (initUsername ? generateAvatarFromSeed(initUsername).base64 : null),
        avatarColor: stored?.avatarColor,
        vipCode: undefined
    };
    setCurrentUser(user);

    const brokerFromUrl = invite?.broker;
    if (brokerFromUrl) setUrlBroker(brokerFromUrl);

    if (roomParam) {
        const roomId = roomParam.replace(/[^a-zA-Z0-9]/g, '').substring(0, 32);
        if (roomId) {
            let finalBroker = brokerFromUrl;
            let shouldAutoJoin = !brokerFromUrl; // Default EMQX rooms auto-join

            // Requirement: If it's a custom broker and we have stored matching credentials, reuse them.
            if (brokerFromUrl && storedBroker && 
                brokerAddress(storedBroker) === brokerAddress(brokerFromUrl) &&
                storedBroker.username) {
                finalBroker = { ...brokerFromUrl, username: storedBroker.username, password: storedBroker.password };
                shouldAutoJoin = true; // Credentials found, we can attempt auto-join
            }

            const room: RoomInfo = {
                id: roomId,
                topicName: roomId,
                isPublic: !invite?.secret,
                secret: invite?.secret,
                onlineCount: 0,
                lastActivity: Date.now(),
                isCustom: !!brokerFromUrl,
                customBroker: finalBroker || undefined
            };
            
            if (shouldAutoJoin) {
                setCurrentRoom(room);
            }
        }
    }

    const lobbyClient = new MqttService(`lobby_watcher_${Math.random().toString(16).substr(2, 8)}`);
    lobbyClient.setCallbacks({
        onRoomListUpdate: (payload: PublicRoomPayload) => {
            if (!payload || payload.userCount <= 0) {
                 setPublicRooms(prev => prev.filter(r => r.id !== payload.roomId));
            } else {
                 setPublicRooms(prev => {
                     const idx = prev.findIndex(r => r.id === payload.roomId);
                     const newRoom: RoomInfo = {
                         id: payload.roomId,
                         topicName: payload.topicName,
                         isPublic: true,
                         onlineCount: payload.userCount,
                         lastActivity: Date.now()
                     };
                     if (idx >= 0) {
                         const copy = [...prev];
                         copy[idx] = newRoom;
                         return copy;
                     }
                     return [...prev, newRoom];
                 });
            }
        },
        onConnectionChange: () => {},
        onPresence: () => {},
        onConfigUpdate: () => {},
        onVote: () => {}
    });

    lobbyClient.connect(() => {
        lobbyClient.subscribeToLobby();
    });

    const prune = setInterval(() => setPublicRooms(list => list.filter(room => Date.now()-room.lastActivity < 20000)),5000);
    return () => {
        clearInterval(prune);
        lobbyClient.disconnect();
    };
  }, []);

  useEffect(() => {
    (window as any).VIPA = () => {
        setShowVipInput(true);
        console.log("%c 欢迎，尊贵的 VIP ", "background: #ffd700; color: #000; font-size: 20px; font-weight: bold; padding: 4px; border-radius: 4px;");
    };
  }, []);

  useEffect(() => {
      if (currentUser && savedVipCode !== currentUser.vipCode) {
          setCurrentUser(prev => prev ? ({ ...prev, vipCode: savedVipCode }) : null);
      }
  }, [savedVipCode]);

  const handleVipSubmit = (e: React.FormEvent) => {
      e.preventDefault();
      const code = vipInputVal.trim();
      if (code === '995231030' || code === 'xiaozuotvt') {
          setSavedVipCode(code);
          alert("VIP 身份已激活。特效将在特定场景触发。");
          setShowVipInput(false);
      } else {
          alert("无效的口令");
      }
  };

  const handleJoin = (user: UserProfile, room: RoomInfo, saveOptions: { saveUsername: boolean; saveAvatar: boolean }) => {
    const stored = getStoredUser() || {};
    saveUser({ 
        username: saveOptions.saveUsername ? user.username : stored.username, 
        avatarBase64: saveOptions.saveAvatar ? user.avatarBase64 : stored.avatarBase64,
        avatarColor: saveOptions.saveAvatar ? user.avatarColor : stored.avatarColor
    });
    const finalUser = { ...user, vipCode: savedVipCode };
    setCurrentUser(finalUser);
    history.replaceState({}, '', roomUrl(room));
    setCurrentRoom(room);
  };

  const handleLeave = () => {
    setCurrentRoom(null);
    setUrlBroker(null);
    window.history.pushState({}, '', window.location.pathname);
  };

  if (inviteError) return <main className="lobby-container"><section className="lobby-card"><h1>无法进入房间</h1><p>{inviteError}</p><a href={location.pathname}>返回大厅</a></section></main>;
  if (!currentUser) return <main className="lobby-container" aria-busy="true">正在打开大厅…</main>;
  return (
    <>
        {currentRoom && currentUser ? (
            <ChatRoom user={currentUser} room={currentRoom} onLeave={handleLeave} />
        ) : (
            <Lobby 
                initialUser={currentUser} 
                onJoin={handleJoin} 
                publicRooms={publicRooms}
                urlBroker={urlBroker}
            />
        )}

        {showVipInput && (
            <div className="modal-overlay animate-fade-in" onClick={() => setShowVipInput(false)}>
                <div className="modal-content" onClick={e => e.stopPropagation()} style={{ padding: '24px' }}>
                    <div style={{ textAlign: 'center', marginBottom: '20px' }}>
                        <Crown size={48} color="#ffd700" style={{ marginBottom: '16px' }} />
                        <h2 style={{ margin: 0, color: '#ffd700' }}>欢迎，尊贵的 VIP</h2>
                        <p style={{ color: 'var(--text-muted)', marginTop: '8px' }}>请输入专属口令激活特权</p>
                    </div>
                    <form onSubmit={handleVipSubmit}>
                        <input 
                            type="password"
                            value={vipInputVal}
                            onChange={e => setVipInputVal(e.target.value)}
                            placeholder="在此输入口令..."
                            className="styled-input"
                            autoFocus
                            style={{ textAlign: 'center', letterSpacing: '4px', fontSize: '18px' }}
                        />
                        <div className="flex gap-4" style={{ marginTop: '20px' }}>
                            <button type="button" onClick={() => setShowVipInput(false)} className="btn-primary" style={{ flex: 1, backgroundColor: 'var(--bg-hover)', color: 'var(--text-primary)' }}>
                                <X size={20} /> 取消
                            </button>
                            <button type="submit" className="btn-primary" style={{ flex: 1, backgroundColor: '#ffd700', color: 'black' }}>
                                <Check size={20} /> 激活
                            </button>
                        </div>
                    </form>
                </div>
            </div>
        )}
    </>
  );
};

export default App;