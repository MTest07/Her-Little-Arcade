'use client';

import React, { useState, useEffect, useRef } from 'react';
import {
  Mic,
  MicOff,
  Volume2,
  VolumeX,
  PhoneCall,
  PhoneOff,
  PhoneIncoming,
  RefreshCw,
  MessageSquare,
  Send,
  AlertCircle,
  Headphones,
  Settings2,
  Wifi,
  WifiOff,
  Radio,
} from 'lucide-react';
import { AnimatedSkinnedAvatar } from './CosmeticAvatarAndBanner';
import { CoupleVoiceController, formatCallDuration } from './CoupleVoiceChatPanel';
import { MultiplayerRoomState } from './VoiceAndLobbyDock';
import { EnrichedCouplePairing } from './CouplePairingPanel';
import { soundFX } from '@/src/lib/sound';

export interface GameplaySidebarDockProps {
  currentUser: {
    uid: string;
    username: string;
    avatar: string;
    customPhotoUrl?: string;
    equippedSkin?: string;
  };
  activeCouple: EnrichedCouplePairing | null;
  activeRoom: MultiplayerRoomState | null;
  coupleVoiceController: CoupleVoiceController;
  authFetcher: (url: string, options?: RequestInit) => Promise<Response>;
  onRoomUpdated: (room: MultiplayerRoomState) => void;
}

function parseRoomPayload(dbRoom: Record<string, unknown>): MultiplayerRoomState {
  const safeParse = <T,>(raw: unknown, fallback: T): T => {
    if (typeof raw !== 'string' || !raw) return fallback;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  };
  const resolvedMode =
    dbRoom.mode === 'party' ? 'party' : dbRoom.mode === '2v2' ? '2v2' : '1v1';
  return {
    roomCode: String(dbRoom.roomCode || ''),
    gameId: String(dbRoom.gameId || 'chess'),
    mode: resolvedMode,
    visibility: dbRoom.visibility === 'private' ? 'private' : 'public',
    joinPolicy:
      dbRoom.joinPolicy === 'approval_required' ? 'approval_required' : 'immediate',
    maxPlayers: Number(dbRoom.maxPlayers || 2),
    hostUid: String(dbRoom.hostUid || ''),
    hostName: String(dbRoom.hostName || 'Player'),
    hostAvatar: String(dbRoom.hostAvatar || '🦊'),
    status:
      dbRoom.status === 'playing'
        ? 'playing'
        : dbRoom.status === 'finished'
        ? 'finished'
        : 'lobby',
    settings: safeParse(dbRoom.settingsJson, {}),
    players: safeParse(dbRoom.playersJson, []),
    teams: safeParse(dbRoom.teamsJson, []),
    pendingRequests: safeParse(dbRoom.pendingRequestsJson, []),
    invitedUids: safeParse(dbRoom.invitedUidsJson, []),
    gameState: safeParse(dbRoom.gameStateJson, {}),
    chat: safeParse(dbRoom.chatJson, []),
    voiceParticipants: safeParse(dbRoom.voiceParticipantsJson, []),
  };
}

/**
 * Right-hand gameplay sidebar containing ONLY:
 * 1. Voice Groups (live Couple Voice Chat & Room Voice participants + real audio controls)
 * 2. Messaging (real-time in-game chat strictly scoped to the current match/room)
 */
export function GameplaySidebarDock({
  currentUser,
  activeCouple,
  activeRoom,
  coupleVoiceController,
  authFetcher,
  onRoomUpdated,
}: GameplaySidebarDockProps) {
  const [messageInput, setMessageInput] = useState<string>('');
  const [sendingMessage, setSendingMessage] = useState<boolean>(false);
  const [chatError, setChatError] = useState<string | null>(null);
  const [showDeviceSettings, setShowDeviceSettings] = useState<boolean>(false);
  const chatScrollRef = useRef<HTMLDivElement | null>(null);

  const {
    voiceState,
    connectionStatus,
    isIncomingRinging,
    isOutgoingRinging,
    micMuted,
    speakerDeafened,
    partnerVolume,
    mySpeakingLevel,
    partnerSpeakingLevel,
    callDurationSec,
    permissionError,
    reconnecting,
    autoplayBlocked,
    audioInputDevices,
    audioOutputDevices,
    selectedMicDeviceId,
    selectedSpeakerDeviceId,
    startCall,
    acceptIncomingCall,
    declineIncomingCall,
    endCall,
    reconnectCall,
    unlockAudioPlayback,
    toggleMicMute,
    toggleSpeakerDeafen,
    setPartnerVolume,
    selectMicDevice,
    selectSpeakerDevice,
    clearPermissionError,
  } = coupleVoiceController;

  const currentRoomCode = activeRoom?.roomCode || '';
  const roomMessages = activeRoom?.chat || [];
  const roomPlayers = activeRoom?.players || [];

  // Auto-scroll chat to bottom when new messages arrive in the current match room
  useEffect(() => {
    if (chatScrollRef.current) {
      chatScrollRef.current.scrollTop = chatScrollRef.current.scrollHeight;
    }
  }, [roomMessages.length, currentRoomCode]);

  // Reset draft input when switching to a different match room
  useEffect(() => {
    Promise.resolve().then(() => {
      setMessageInput('');
      setChatError(null);
    });
  }, [currentRoomCode]);

  async function handleSendMatchMessage(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = messageInput.trim();
    if (!trimmed || !activeRoom || !currentRoomCode || sendingMessage) return;

    // Verify currentUser is an authorized participant of this match room
    const isParticipant = roomPlayers.some((p) => p.uid === currentUser.uid);
    if (!isParticipant && activeRoom.hostUid !== currentUser.uid) {
      setChatError('Only participants of this match can send messages.');
      return;
    }

    setSendingMessage(true);
    setChatError(null);

    const newMsg = {
      id: `msg-${currentRoomCode}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      sender: `@${currentUser.username}`,
      text: trimmed,
      timestamp: new Date().toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
      }),
    };

    const nextChat = [...roomMessages, newMsg].slice(-80);
    setMessageInput('');

    try {
      const res = await authFetcher('/api/arcade', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'sync_room',
          roomCode: activeRoom.roomCode,
          gameId: activeRoom.gameId,
          mode: activeRoom.mode,
          visibility: activeRoom.visibility,
          joinPolicy: activeRoom.joinPolicy,
          maxPlayers: activeRoom.maxPlayers,
          hostUid: activeRoom.hostUid,
          hostName: activeRoom.hostName,
          hostAvatar: activeRoom.hostAvatar,
          status: activeRoom.status,
          settings: activeRoom.settings,
          players: activeRoom.players,
          teams: activeRoom.teams,
          pendingRequests: activeRoom.pendingRequests,
          invitedUids: activeRoom.invitedUids,
          gameState: activeRoom.gameState,
          chat: nextChat,
          voiceParticipants: activeRoom.voiceParticipants,
        }),
      });
      const data = await res.json();
      if (res.ok && data.room) {
        onRoomUpdated(parseRoomPayload(data.room));
        soundFX.playMove();
      } else {
        setChatError(data.error || 'Failed to send message.');
      }
    } catch {
      setChatError('Network error while sending message.');
    } finally {
      setSendingMessage(false);
    }
  }

  const partnerProfile =
    voiceState?.partnerProfile ||
    (activeCouple
      ? activeCouple.requesterUid === currentUser.uid
        ? activeCouple.partnerProfile
        : activeCouple.requesterProfile
      : null);

  const activeCall = voiceState?.activeCall || null;
  const partnerRemoteVoice =
    (partnerProfile?.uid &&
      (activeCall?.signaling?.participantStates?.[partnerProfile.uid] ||
        activeCall?.signaling?.participantState?.[partnerProfile.uid])) ||
    null;

  // Build actual Voice Group participant list (paired partner + any additional room participants)
  const voiceGroupParticipants = (() => {
    const list: Array<{
      uid: string;
      username: string;
      avatar: string;
      customPhotoUrl?: string;
      equippedSkin?: string;
      isMe: boolean;
      isPartner: boolean;
      isOnline: boolean;
      inVoiceCall: boolean;
      micMuted: boolean;
      speakingLevel: number;
    }> = [];

    const seen = new Set<string>();

    // 1. Current user
    seen.add(currentUser.uid);
    list.push({
      uid: currentUser.uid,
      username: currentUser.username,
      avatar: currentUser.avatar,
      customPhotoUrl: currentUser.customPhotoUrl,
      equippedSkin: currentUser.equippedSkin,
      isMe: true,
      isPartner: false,
      isOnline: true,
      inVoiceCall: connectionStatus === 'connected',
      micMuted,
      speakingLevel: micMuted ? 0 : mySpeakingLevel,
    });

    // 2. Paired partner
    if (partnerProfile?.uid && !seen.has(partnerProfile.uid)) {
      seen.add(partnerProfile.uid);
      const roomPartner = roomPlayers.find((p) => p.uid === partnerProfile.uid);
      const partnerOnline =
        roomPartner?.isOnline !== undefined
          ? Boolean(roomPartner.isOnline)
          : partnerProfile.presenceStatus === 'online' ||
            partnerProfile.presenceStatus === 'in_match' ||
            Boolean((partnerProfile as { isOnline?: boolean }).isOnline);
      list.push({
        uid: partnerProfile.uid,
        username: partnerProfile.username,
        avatar: partnerProfile.avatar,
        customPhotoUrl: partnerProfile.customPhotoUrl,
        equippedSkin: partnerProfile.equippedSkin,
        isMe: false,
        isPartner: true,
        isOnline: partnerOnline,
        inVoiceCall: connectionStatus === 'connected',
        micMuted: Boolean(partnerRemoteVoice?.micMuted),
        speakingLevel: partnerRemoteVoice?.micMuted ? 0 : partnerSpeakingLevel,
      });
    }

    // 3. Any additional human match participants (e.g., in 2v2 or Party rooms)
    for (const rp of roomPlayers) {
      if (!rp.uid || seen.has(rp.uid)) continue;
      seen.add(rp.uid);
      list.push({
        uid: rp.uid,
        username: rp.username,
        avatar: rp.avatar || '🐼',
        customPhotoUrl: rp.customPhotoUrl,
        equippedSkin: rp.equippedSkin,
        isMe: false,
        isPartner: false,
        isOnline: rp.isOnline !== false,
        inVoiceCall: false,
        micMuted: false,
        speakingLevel: 0,
      });
    }

    return list;
  })();

  return (
    <aside
      aria-label="Gameplay Voice Groups and Messaging Sidebar"
      className="flex flex-col gap-4"
    >
      {/* =====================================================================
          SECTION 1: VOICE GROUPS
          ===================================================================== */}
      <section
        aria-label="Voice Groups"
        className="rounded-2xl border border-stone-800 bg-stone-900/95 p-4 text-stone-100 shadow-lg"
      >
        <div className="flex items-center justify-between gap-2 border-b border-stone-800 pb-3">
          <div className="flex items-center gap-2">
            <div
              className={`flex h-8 w-8 items-center justify-center rounded-xl border ${
                connectionStatus === 'connected'
                  ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                  : 'border-rose-500/40 bg-rose-500/15 text-rose-300'
              }`}
            >
              <Radio className="h-4 w-4" />
            </div>
            <div>
              <h3 className="text-sm font-bold tracking-tight text-stone-100">
                Voice Groups
              </h3>
              <p className="text-[11px] text-stone-400">
                {activeCouple
                  ? `Couple Voice · ${activeCouple.coupleName}`
                  : 'Pair with your partner to unlock Couple Voice'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            <span
              className={`rounded-md px-2 py-0.5 font-mono text-[10px] font-bold uppercase ${
                reconnecting
                  ? 'bg-amber-500/20 text-amber-300 animate-pulse'
                  : connectionStatus === 'connected'
                  ? 'bg-emerald-500/20 text-emerald-300'
                  : connectionStatus === 'ringing' || connectionStatus === 'connecting'
                  ? 'bg-amber-500/20 text-amber-300 animate-pulse'
                  : 'bg-stone-800 text-stone-400'
              }`}
            >
              {reconnecting
                ? 'Reconnecting'
                : connectionStatus === 'connected'
                ? `LIVE · ${formatCallDuration(callDurationSec)}`
                : isIncomingRinging
                ? 'Incoming Call'
                : isOutgoingRinging
                ? 'Ringing...'
                : 'Standby'}
            </span>

            <button
              type="button"
              onClick={() => setShowDeviceSettings((prev) => !prev)}
              title="Audio Device Settings"
              className={`rounded-lg border p-1.5 text-xs transition-colors ${
                showDeviceSettings
                  ? 'border-amber-400 bg-amber-500/15 text-amber-200'
                  : 'border-stone-700 bg-stone-950 text-stone-300 hover:border-stone-600'
              }`}
            >
              <Settings2 className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {/* Permission / Device Error Banner */}
        {permissionError && (
          <div className="mt-3 flex items-start justify-between gap-2 rounded-xl border border-rose-500/50 bg-rose-500/15 p-3 text-xs text-rose-200">
            <div className="flex items-start gap-2">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
              <span>{permissionError}</span>
            </div>
            <button
              type="button"
              onClick={clearPermissionError}
              className="shrink-0 underline text-rose-300"
            >
              Dismiss
            </button>
          </div>
        )}

        {/* Autoplay Unlock Alert */}
        {autoplayBlocked && (
          <button
            type="button"
            onClick={unlockAudioPlayback}
            className="mt-3 flex w-full items-center justify-center gap-1.5 rounded-xl bg-amber-500 py-2 text-xs font-bold text-stone-950 hover:bg-amber-400"
          >
            <Headphones className="h-3.5 w-3.5" />
            <span>Tap to Enable Partner Speaker Output</span>
          </button>
        )}

        {/* Voice Group Participants List */}
        <div className="mt-3 space-y-2">
          {voiceGroupParticipants.map((p) => (
            <div
              key={p.uid}
              className="flex items-center justify-between gap-2 rounded-xl border border-stone-800 bg-stone-950/90 px-3 py-2 text-xs"
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <div
                  className={`rounded-full p-0.5 transition-all ${
                    p.inVoiceCall && !p.micMuted && p.speakingLevel > 10
                      ? 'ring-2 ring-emerald-400 shadow-[0_0_10px_rgba(52,211,153,0.5)]'
                      : ''
                  }`}
                >
                  <AnimatedSkinnedAvatar
                    avatarId={p.avatar}
                    customPhotoUrl={p.customPhotoUrl}
                    skinId={p.equippedSkin}
                    size="xs"
                  />
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate font-bold text-stone-100">
                      @{p.username}
                    </span>
                    {p.isMe && (
                      <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-bold text-amber-300">
                        You
                      </span>
                    )}
                    {p.isPartner && (
                      <span className="rounded bg-rose-500/20 px-1.5 py-0.5 text-[10px] font-bold text-rose-300">
                        Partner
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5 text-[11px] text-stone-400">
                    {p.inVoiceCall ? (
                      <span className="inline-flex items-center gap-1 text-emerald-300">
                        <Radio className="h-2.5 w-2.5" />
                        <span>
                          {p.micMuted
                            ? 'In Voice · Muted'
                            : p.speakingLevel > 10
                            ? `Speaking (${p.speakingLevel}%)`
                            : 'In Voice · Connected'}
                        </span>
                      </span>
                    ) : p.isOnline ? (
                      <span className="inline-flex items-center gap-1 text-teal-300">
                        <Wifi className="h-2.5 w-2.5" />
                        <span>Online</span>
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-stone-500">
                        <WifiOff className="h-2.5 w-2.5" />
                        <span>Offline</span>
                      </span>
                    )}
                  </div>
                </div>
              </div>

              {p.inVoiceCall && (
                <div className="flex items-center gap-1.5">
                  {p.micMuted ? (
                    <MicOff className="h-3.5 w-3.5 text-rose-400" />
                  ) : (
                    <Mic className="h-3.5 w-3.5 text-emerald-400" />
                  )}
                </div>
              )}
            </div>
          ))}
        </div>

        {/* Voice Call & Hardware Controls */}
        {activeCouple && (
          <div className="mt-3 space-y-2.5 border-t border-stone-800 pt-3">
            {isIncomingRinging ? (
              <div className="space-y-2 rounded-xl border border-amber-400/50 bg-amber-500/15 p-3">
                <div className="flex items-center gap-2 text-xs font-bold text-amber-200">
                  <PhoneIncoming className="h-4 w-4 animate-bounce text-amber-300" />
                  <span>
                    @{partnerProfile?.username || 'Partner'} is calling you!
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={acceptIncomingCall}
                    className="flex items-center justify-center gap-1.5 rounded-lg bg-emerald-500 py-2 text-xs font-bold text-stone-950 hover:bg-emerald-400"
                  >
                    <PhoneCall className="h-3.5 w-3.5" />
                    <span>Accept Call</span>
                  </button>
                  <button
                    type="button"
                    onClick={declineIncomingCall}
                    className="flex items-center justify-center gap-1.5 rounded-lg bg-rose-500 py-2 text-xs font-bold text-white hover:bg-rose-400"
                  >
                    <PhoneOff className="h-3.5 w-3.5" />
                    <span>Decline</span>
                  </button>
                </div>
              </div>
            ) : connectionStatus === 'idle' || connectionStatus === 'ended' ? (
              <button
                type="button"
                onClick={startCall}
                className="flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-500 py-2.5 text-xs font-bold text-stone-950 transition-colors hover:bg-emerald-400"
              >
                <PhoneCall className="h-4 w-4" />
                <span>
                  Start Couple Voice Call with @{partnerProfile?.username || 'Partner'}
                </span>
              </button>
            ) : (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={endCall}
                  className="flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-rose-500 py-2 text-xs font-bold text-white hover:bg-rose-400"
                >
                  <PhoneOff className="h-3.5 w-3.5" />
                  <span>End Voice Call</span>
                </button>
                <button
                  type="button"
                  disabled={reconnecting}
                  onClick={reconnectCall}
                  title="Reconnect Voice Audio"
                  className="flex items-center justify-center gap-1 rounded-xl border border-stone-700 bg-stone-950 px-3 py-2 text-xs font-semibold text-stone-200 hover:border-teal-400 disabled:opacity-50"
                >
                  <RefreshCw
                    className={`h-3.5 w-3.5 ${reconnecting ? 'animate-spin' : ''}`}
                  />
                  <span>Reconnect</span>
                </button>
              </div>
            )}

            {/* Mic Mute, Speaker Mute & Volume */}
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={toggleMicMute}
                className={`flex items-center justify-center gap-1.5 rounded-xl border py-2 text-xs font-semibold transition-colors ${
                  micMuted
                    ? 'border-rose-500/50 bg-rose-500/15 text-rose-200'
                    : 'border-stone-700 bg-stone-950 text-stone-200 hover:border-amber-500/60'
                }`}
              >
                {micMuted ? (
                  <>
                    <MicOff className="h-3.5 w-3.5 text-rose-400" />
                    <span>Unmute Mic</span>
                  </>
                ) : (
                  <>
                    <Mic className="h-3.5 w-3.5 text-emerald-400" />
                    <span>Mute Mic</span>
                  </>
                )}
              </button>

              <button
                type="button"
                onClick={toggleSpeakerDeafen}
                className={`flex items-center justify-center gap-1.5 rounded-xl border py-2 text-xs font-semibold transition-colors ${
                  speakerDeafened
                    ? 'border-rose-500/50 bg-rose-500/15 text-rose-200'
                    : 'border-stone-700 bg-stone-950 text-stone-200 hover:border-amber-500/60'
                }`}
              >
                {speakerDeafened ? (
                  <>
                    <VolumeX className="h-3.5 w-3.5 text-rose-400" />
                    <span>Unmute Speaker</span>
                  </>
                ) : (
                  <>
                    <Volume2 className="h-3.5 w-3.5 text-amber-400" />
                    <span>Mute Speaker</span>
                  </>
                )}
              </button>
            </div>

            {/* Partner Volume Slider */}
            <div className="flex items-center justify-between gap-3 rounded-xl border border-stone-800 bg-stone-950 px-3 py-2 text-xs">
              <span className="text-stone-400">Speaker Volume</span>
              <input
                type="range"
                min={0}
                max={100}
                value={speakerDeafened ? 0 : partnerVolume}
                onChange={(e) => setPartnerVolume(Number(e.target.value))}
                aria-label="Partner speaker volume"
                className="h-1.5 w-28 accent-amber-500"
              />
              <span className="w-9 text-right font-mono font-bold text-amber-300 tabular-nums">
                {speakerDeafened ? '0%' : `${partnerVolume}%`}
              </span>
            </div>

            {/* Expandable Microphone & Speaker Device Selector */}
            {showDeviceSettings && (
              <div className="space-y-2 rounded-xl border border-stone-800 bg-stone-950 p-3 text-xs">
                <div>
                  <label className="block text-[10px] font-semibold uppercase tracking-wider text-stone-400">
                    Microphone Input
                  </label>
                  <select
                    value={selectedMicDeviceId}
                    onChange={(e) => selectMicDevice(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-stone-800 bg-stone-900 px-2.5 py-1.5 text-xs text-stone-200 focus:outline-none"
                  >
                    <option value="default">System Default Microphone</option>
                    {audioInputDevices.map((d) => (
                      <option key={d.deviceId} value={d.deviceId}>
                        {d.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-[10px] font-semibold uppercase tracking-wider text-stone-400">
                    Speaker Output
                  </label>
                  <select
                    value={selectedSpeakerDeviceId}
                    onChange={(e) => selectSpeakerDevice(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-stone-800 bg-stone-900 px-2.5 py-1.5 text-xs text-stone-200 focus:outline-none"
                  >
                    <option value="default">System Default Speaker</option>
                    {audioOutputDevices.map((d) => (
                      <option key={d.deviceId} value={d.deviceId}>
                        {d.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            )}
          </div>
        )}
      </section>

      {/* =====================================================================
          SECTION 2: MESSAGING (Scoped Strictly to Active Match / Room)
          ===================================================================== */}
      <section
        aria-label="Messaging"
        className="flex flex-col rounded-2xl border border-stone-800 bg-stone-900/95 p-4 text-stone-100 shadow-lg"
      >
        <div className="flex items-center justify-between gap-2 border-b border-stone-800 pb-3">
          <div className="flex items-center gap-2">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl border border-amber-500/40 bg-amber-500/15 text-amber-300">
              <MessageSquare className="h-4 w-4" />
            </div>
            <div>
              <h3 className="text-sm font-bold tracking-tight text-stone-100">
                Messaging
              </h3>
              <p className="text-[11px] text-stone-400">
                {currentRoomCode
                  ? `Match Room #${currentRoomCode} Chat`
                  : 'Active Match Chat'}
              </p>
            </div>
          </div>

          {currentRoomCode && (
            <span className="rounded-md border border-stone-700 bg-stone-950 px-2 py-0.5 font-mono text-[10px] font-bold text-amber-300">
              #{currentRoomCode}
            </span>
          )}
        </div>

        {/* Messages Feed */}
        <div
          ref={chatScrollRef}
          className="mt-3 flex h-64 flex-col gap-2 overflow-y-auto rounded-xl border border-stone-800/90 bg-stone-950/90 p-3 text-xs"
        >
          {!currentRoomCode ? (
            <div className="my-auto text-center text-stone-400">
              Join or start a multiplayer match to exchange live messages with your match participants.
            </div>
          ) : roomMessages.length === 0 ? (
            <div className="my-auto text-center text-stone-400">
              No messages in Room #{currentRoomCode} yet. Say hello to your partner!
            </div>
          ) : (
            roomMessages.map((msg) => {
              const isMine =
                msg.sender === `@${currentUser.username}` ||
                msg.sender === currentUser.username;
              return (
                <div
                  key={msg.id}
                  className={`flex flex-col rounded-xl px-3 py-2 ${
                    isMine
                      ? 'ml-4 border border-amber-500/30 bg-amber-500/15 text-stone-100'
                      : 'mr-4 border border-stone-800 bg-stone-900 text-stone-200'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 text-[10px]">
                    <span
                      className={`font-bold ${
                        isMine ? 'text-amber-300' : 'text-teal-300'
                      }`}
                    >
                      {msg.sender}
                    </span>
                    <span className="font-mono text-stone-400">{msg.timestamp}</span>
                  </div>
                  <p className="mt-1 break-words leading-relaxed">{msg.text}</p>
                </div>
              );
            })
          )}
        </div>

        {chatError && (
          <div className="mt-2 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-1.5 text-[11px] text-rose-200">
            {chatError}
          </div>
        )}

        {/* Message Input Form */}
        <form onSubmit={handleSendMatchMessage} className="mt-3 flex items-center gap-2">
          <input
            type="text"
            value={messageInput}
            onChange={(e) => setMessageInput(e.target.value)}
            disabled={!currentRoomCode || sendingMessage}
            placeholder={
              currentRoomCode
                ? `Message Room #${currentRoomCode}...`
                : 'Waiting for match room...'
            }
            maxLength={280}
            className="flex-1 rounded-xl border border-stone-700 bg-stone-950 px-3 py-2 text-xs text-stone-100 placeholder:text-stone-500 focus:border-amber-500 focus:outline-none disabled:opacity-50"
          />
          <button
            type="submit"
            disabled={!currentRoomCode || !messageInput.trim() || sendingMessage}
            className="flex items-center justify-center gap-1 rounded-xl bg-amber-500 px-3.5 py-2 text-xs font-bold text-stone-950 hover:bg-amber-400 disabled:opacity-45"
          >
            <Send className="h-3.5 w-3.5" />
            <span>Send</span>
          </button>
        </form>
      </section>
    </aside>
  );
}
