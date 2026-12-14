'use client';

import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  Mic,
  MicOff,
  Volume2,
  VolumeX,
  PhoneCall,
  PhoneOff,
  PhoneIncoming,
  PhoneMissed,
  HeartHandshake,
  Radio,
  ShieldCheck,
  Clock,
  AlertCircle,
  Maximize2,
  RefreshCw,
  Headphones,
  Settings2,
} from 'lucide-react';
import { Room, RoomEvent, Track } from 'livekit-client';
import { AnimatedSkinnedAvatar } from './CosmeticAvatarAndBanner';
import { PlayerProfile } from './AuthModal';
import { EnrichedCouplePairing } from './CouplePairingPanel';
import { soundFX } from '@/src/lib/sound';

export interface CoupleVoiceAudioPacketClient {
  id: string;
  senderUid: string;
  senderUsername?: string;
  mimeType: string;
  dataBase64: string;
  timestamp: number;
}

export interface CoupleVoiceCallRecord {
  id: number;
  callId: string;
  coupleId: number;
  callerUid: string;
  callerUsername: string;
  calleeUid: string;
  calleeUsername: string;
  status: 'ringing' | 'connecting' | 'connected' | 'declined' | 'missed' | 'ended';
  signaling: {
    offer?: RTCSessionDescriptionInit | null;
    answer?: RTCSessionDescriptionInit | null;
    callerCandidates?: RTCIceCandidateInit[];
    calleeCandidates?: RTCIceCandidateInit[];
    audioPackets?: CoupleVoiceAudioPacketClient[];
    reconnectSeq?: number;
    participantState?: Record<
      string,
      {
        micMuted: boolean;
        speakerDeafened: boolean;
        speakingLevel?: number;
        updatedAt: number | string;
      }
    >;
    participantStates?: Record<
      string,
      {
        micMuted: boolean;
        speakerDeafened: boolean;
        speakingLevel: number;
        updatedAt: string | number;
      }
    >;
  };
  connectedAt?: string | null;
  endedAt?: string | null;
  durationSeconds: number;
  createdAt: string;
  updatedAt: string;
}

export interface CoupleVoiceChatState {
  paired: boolean;
  coupleId?: number;
  coupleName?: string;
  coupleBanner?: string;
  equippedCoupleSkin?: string;
  myProfile: {
    uid: string;
    username: string;
    avatar: string;
    customPhotoUrl: string;
    equippedSkin: string;
    equippedBanner: string;
    presenceStatus: string;
  } | null;
  partnerProfile: {
    uid: string;
    username: string;
    avatar: string;
    customPhotoUrl: string;
    equippedSkin: string;
    equippedBanner: string;
    presenceStatus: string;
  } | null;
  activeCall: CoupleVoiceCallRecord | null;
  recentCalls: CoupleVoiceCallRecord[];
  livekit: {
    configured: boolean;
    url: string | null;
  };
}

export interface AudioDeviceOption {
  deviceId: string;
  label: string;
}

export interface CoupleVoiceController {
  voiceState: CoupleVoiceChatState | null;
  connectionStatus: 'idle' | 'ringing' | 'connecting' | 'connected' | 'ended';
  isIncomingRinging: boolean;
  isOutgoingRinging: boolean;
  micMuted: boolean;
  speakerDeafened: boolean;
  partnerVolume: number;
  mySpeakingLevel: number;
  partnerSpeakingLevel: number;
  callDurationSec: number;
  permissionError: string | null;
  transportMode: 'livekit' | 'webrtc_p2p';
  webrtcConnected: boolean;
  reconnecting: boolean;
  autoplayBlocked: boolean;
  audioInputDevices: AudioDeviceOption[];
  audioOutputDevices: AudioDeviceOption[];
  selectedMicDeviceId: string;
  selectedSpeakerDeviceId: string;
  startCall: () => Promise<void>;
  acceptIncomingCall: () => Promise<void>;
  declineIncomingCall: () => Promise<void>;
  endCall: () => Promise<void>;
  reconnectCall: () => Promise<void>;
  unlockAudioPlayback: () => Promise<void>;
  toggleMicMute: () => void;
  toggleSpeakerDeafen: () => void;
  setPartnerVolume: (val: number) => void;
  selectMicDevice: (deviceId: string) => Promise<void>;
  selectSpeakerDevice: (deviceId: string) => Promise<void>;
  clearPermissionError: () => void;
}

export function formatCallDuration(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

/**
 * Encode an array of 8kHz mono 8-bit unsigned PCM samples into a valid RIFF WAV base64 string.
 * Standard RIFF WAV is natively decoded by every desktop & mobile browser's AudioContext.decodeAudioData.
 */
function encode8BitMonoWavBase64(samples: Uint8Array, sampleRate = 8000): string {
  const dataLen = samples.length;
  const buffer = new ArrayBuffer(44 + dataLen);
  const view = new DataView(buffer);

  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i += 1) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataLen, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format = 1
  view.setUint16(22, 1, true); // Mono = 1 channel
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate, true); // byte rate (8-bit mono = 1 byte/sample)
  view.setUint16(32, 1, true); // block align
  view.setUint16(34, 8, true); // bits per sample = 8
  writeStr(36, 'data');
  view.setUint32(40, dataLen, true);

  const outBytes = new Uint8Array(buffer);
  outBytes.set(samples, 44);

  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < outBytes.length; i += chunkSize) {
    binary += String.fromCharCode(...outBytes.subarray(i, i + chunkSize));
  }
  return typeof btoa === 'function' ? btoa(binary) : '';
}

function decodeBase64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = typeof atob === 'function' ? atob(base64) : '';
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

const RTC_ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

/**
 * Top-level persistent hook so Couple Voice Call stays connected across
 * 1v1 Games, 2v2 Games, Party Games, and all other sections without ever
 * disconnecting on navigation or auto-starting without user consent.
 */
export function useCoupleVoiceCallController({
  currentUser,
  sessionToken,
  initialVoiceState,
  onVoiceAchievement,
}: {
  currentUser: PlayerProfile | null;
  sessionToken: string;
  initialVoiceState?: CoupleVoiceChatState | null;
  onVoiceAchievement?: () => void;
}): CoupleVoiceController {
  const [voiceState, setVoiceState] = useState<CoupleVoiceChatState | null>(
    initialVoiceState || null
  );
  const [micMuted, setMicMuted] = useState<boolean>(false);
  const [speakerDeafened, setSpeakerDeafened] = useState<boolean>(false);
  const [partnerVolume, setPartnerVolumeState] = useState<number>(90);
  const [mySpeakingLevel, setMySpeakingLevel] = useState<number>(0);
  const [callDurationSec, setCallDurationSec] = useState<number>(0);
  const [permissionError, setPermissionError] = useState<string | null>(null);
  const [transportMode, setTransportMode] = useState<'livekit' | 'webrtc_p2p'>('webrtc_p2p');
  const [webrtcConnected, setWebrtcConnected] = useState<boolean>(false);
  const [reconnecting, setReconnecting] = useState<boolean>(false);
  const [autoplayBlocked, setAutoplayBlocked] = useState<boolean>(false);

  const [audioInputDevices, setAudioInputDevices] = useState<AudioDeviceOption[]>([]);
  const [audioOutputDevices, setAudioOutputDevices] = useState<AudioDeviceOption[]>([]);
  const [selectedMicDeviceId, setSelectedMicDeviceId] = useState<string>('default');
  const [selectedSpeakerDeviceId, setSelectedSpeakerDeviceId] = useState<string>('default');

  // Synchronized refs so WebRTC callbacks never use stale state or recreate peer connections
  const micMutedRef = useRef<boolean>(false);
  const speakerDeafenedRef = useRef<boolean>(false);
  const partnerVolumeRef = useRef<number>(90);
  const sessionTokenRef = useRef<string>(sessionToken);
  const mySpeakingLevelRef = useRef<number>(0);
  const webrtcConnectedRef = useRef<boolean>(false);

  useEffect(() => {
    micMutedRef.current = micMuted;
  }, [micMuted]);
  useEffect(() => {
    speakerDeafenedRef.current = speakerDeafened;
  }, [speakerDeafened]);
  useEffect(() => {
    partnerVolumeRef.current = partnerVolume;
  }, [partnerVolume]);
  useEffect(() => {
    sessionTokenRef.current = sessionToken;
  }, [sessionToken]);
  useEffect(() => {
    mySpeakingLevelRef.current = mySpeakingLevel;
  }, [mySpeakingLevel]);
  useEffect(() => {
    webrtcConnectedRef.current = webrtcConnected;
  }, [webrtcConnected]);

  // Hardware & WebRTC / LiveKit / Audio Relay refs
  const localStreamRef = useRef<MediaStream | null>(null);
  const peerConnRef = useRef<RTCPeerConnection | null>(null);
  const livekitRoomRef = useRef<Room | null>(null);
  const remoteAudioElRef = useRef<HTMLAudioElement | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const scriptProcessorRef = useRef<ScriptProcessorNode | null>(null);
  const relayPcmChunksRef = useRef<number[]>([]);
  const playedPacketIdsRef = useRef<Set<string>>(new Set());
  const nextScheduledPlayTimeRef = useRef<number>(0);
  const meterAnimRef = useRef<number | null>(null);
  const activeCallIdRef = useRef<string | null>(null);
  const appliedCandidateCountRef = useRef<number>(0);
  const appliedAnswerRef = useRef<boolean>(false);
  const appliedOfferSdpRef = useRef<string>('');
  const lastReconnectSeqRef = useRef<number>(0);
  const pendingLocalCandidatesRef = useRef<RTCIceCandidateInit[]>([]);
  const flushCandidatesTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const uid = currentUser?.uid || '';

  // Enumerate available microphone & speaker devices
  const refreshAudioDevices = useCallback(async () => {
    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.enumerateDevices !== 'function'
    ) {
      return;
    }
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const inputs: AudioDeviceOption[] = [];
      const outputs: AudioDeviceOption[] = [];
      devices.forEach((d, idx) => {
        if (d.kind === 'audioinput') {
          inputs.push({
            deviceId: d.deviceId || `mic-${idx}`,
            label: d.label || `Microphone ${inputs.length + 1}`,
          });
        } else if (d.kind === 'audiooutput') {
          outputs.push({
            deviceId: d.deviceId || `spk-${idx}`,
            label: d.label || `Speaker / Headphones ${outputs.length + 1}`,
          });
        }
      });
      if (inputs.length > 0) setAudioInputDevices(inputs);
      if (outputs.length > 0) setAudioOutputDevices(outputs);
    } catch {
      // Ignore device enumeration errors
    }
  }, []);

  useEffect(() => {
    Promise.resolve().then(() => {
      void refreshAudioDevices();
    });
    if (
      typeof navigator !== 'undefined' &&
      navigator.mediaDevices &&
      typeof navigator.mediaDevices.addEventListener === 'function'
    ) {
      navigator.mediaDevices.addEventListener('devicechange', refreshAudioDevices);
      return () => {
        navigator.mediaDevices.removeEventListener('devicechange', refreshAudioDevices);
      };
    }
  }, [refreshAudioDevices]);

  // Attach a real DOM <audio> element for remote partner voice output
  useEffect(() => {
    if (typeof document === 'undefined') return;
    let audio = document.getElementById(
      'hla-couple-voice-remote-audio'
    ) as HTMLAudioElement | null;
    if (!audio) {
      audio = document.createElement('audio');
      audio.id = 'hla-couple-voice-remote-audio';
      audio.autoplay = true;
      audio.setAttribute('playsinline', 'true');
      audio.style.display = 'none';
      document.body.appendChild(audio);
    }
    remoteAudioElRef.current = audio;
    return () => {
      if (audio) {
        audio.pause();
        audio.srcObject = null;
      }
    };
  }, []);

  const ensureAudioContextRunning = useCallback(async (): Promise<AudioContext | null> => {
    if (typeof window === 'undefined') return null;
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return null;

    if (!audioCtxRef.current || audioCtxRef.current.state === 'closed') {
      audioCtxRef.current = new AudioCtx();
    }
    if (audioCtxRef.current.state === 'suspended') {
      try {
        await audioCtxRef.current.resume();
      } catch {
        // Ignore if awaiting user gesture
      }
    }
    return audioCtxRef.current;
  }, []);

  const unlockAudioPlayback = useCallback(async () => {
    setAutoplayBlocked(false);
    await ensureAudioContextRunning();
    if (remoteAudioElRef.current && remoteAudioElRef.current.srcObject) {
      try {
        remoteAudioElRef.current.muted = speakerDeafenedRef.current;
        remoteAudioElRef.current.volume = speakerDeafenedRef.current
          ? 0
          : Math.max(0, Math.min(1, partnerVolumeRef.current / 100));
        await remoteAudioElRef.current.play();
      } catch {
        // Ignore
      }
    }
  }, [ensureAudioContextRunning]);

  // Clean up all hardware audio tracks & peer connections when call ends
  const cleanupHardwareMedia = useCallback(() => {
    if (flushCandidatesTimerRef.current) {
      clearTimeout(flushCandidatesTimerRef.current);
      flushCandidatesTimerRef.current = null;
    }
    pendingLocalCandidatesRef.current = [];
    if (meterAnimRef.current) {
      cancelAnimationFrame(meterAnimRef.current);
      meterAnimRef.current = null;
    }
    if (scriptProcessorRef.current) {
      try {
        scriptProcessorRef.current.disconnect();
      } catch {
        // Ignore
      }
      scriptProcessorRef.current = null;
    }
    relayPcmChunksRef.current = [];
    if (livekitRoomRef.current) {
      try {
        livekitRoomRef.current.disconnect();
      } catch {
        // Ignore
      }
      livekitRoomRef.current = null;
    }
    if (peerConnRef.current) {
      try {
        peerConnRef.current.close();
      } catch {
        // Ignore
      }
      peerConnRef.current = null;
    }
    if (localStreamRef.current) {
      localStreamRef.current.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch {
          // Ignore
        }
      });
      localStreamRef.current = null;
    }
    if (remoteAudioElRef.current) {
      try {
        remoteAudioElRef.current.pause();
        remoteAudioElRef.current.srcObject = null;
      } catch {
        // Ignore
      }
    }
    analyserRef.current = null;
    appliedCandidateCountRef.current = 0;
    appliedAnswerRef.current = false;
    appliedOfferSdpRef.current = '';
    setWebrtcConnected(false);
    setReconnecting(false);
    setMySpeakingLevel(0);
  }, []);

  useEffect(() => {
    return () => {
      cleanupHardwareMedia();
    };
  }, [cleanupHardwareMedia]);

  // Poll server for Couple Voice Call state (fast 750ms polling during active call, 2600ms when idle)
  const fetchVoiceState = useCallback(async () => {
    if (!uid || !sessionTokenRef.current) return;
    try {
      const res = await fetch('/api/arcade', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${sessionTokenRef.current}`,
        },
        body: JSON.stringify({ action: 'get_couple_voice_state' }),
      });
      const data = await res.json();
      if (res.ok && data.coupleVoiceState) {
        setVoiceState(data.coupleVoiceState);
      }
    } catch {
      // Ignore transient error
    }
  }, [uid]);

  const activeCall = voiceState?.activeCall || null;
  const isCallActiveOrRinging = Boolean(
    activeCall &&
      (activeCall.status === 'ringing' ||
        activeCall.status === 'connecting' ||
        activeCall.status === 'connected')
  );

  useEffect(() => {
    if (!uid || !sessionToken) return;
    const timer = setTimeout(() => {
      fetchVoiceState();
    }, 60);
    const pollMs = isCallActiveOrRinging ? 750 : 2600;
    const interval = setInterval(() => {
      fetchVoiceState();
    }, pollMs);
    return () => {
      clearTimeout(timer);
      clearInterval(interval);
    };
  }, [uid, sessionToken, isCallActiveOrRinging, fetchVoiceState]);

  // Request microphone explicitly on user-initiated Start Call or Accept Call
  const acquireMicrophoneStream = useCallback(
    async (preferredDeviceId?: string): Promise<MediaStream | null> => {
      setPermissionError(null);
      if (
        typeof navigator === 'undefined' ||
        !navigator.mediaDevices ||
        typeof navigator.mediaDevices.getUserMedia !== 'function'
      ) {
        setPermissionError(
          'Microphone capture is not supported by this browser or device.'
        );
        return null;
      }

      try {
        const targetMicId = preferredDeviceId ?? selectedMicDeviceId;
        const audioConstraints: MediaTrackConstraints = {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          ...(targetMicId && targetMicId !== 'default'
            ? { deviceId: { ideal: targetMicId } }
            : {}),
        };

        const stream = await navigator.mediaDevices.getUserMedia({
          audio: audioConstraints,
          video: false,
        });

        // Apply current mute state to newly acquired tracks
        stream.getAudioTracks().forEach((track) => {
          track.enabled = !micMutedRef.current;
        });

        localStreamRef.current = stream;
        await refreshAudioDevices();

        // Setup Web Audio API analyser + 8kHz mono PCM capture for hybrid voice relay
        const ctx = await ensureAudioContextRunning();
        if (ctx) {
          const source = ctx.createMediaStreamSource(stream);
          const analyser = ctx.createAnalyser();
          analyser.fftSize = 256;
          source.connect(analyser);
          analyserRef.current = analyser;

          // Attach ScriptProcessorNode to capture real microphone audio for relay fallback
          if (typeof ctx.createScriptProcessor === 'function') {
            if (scriptProcessorRef.current) {
              try {
                scriptProcessorRef.current.disconnect();
              } catch {
                // Ignore
              }
            }
            const processor = ctx.createScriptProcessor(2048, 1, 1);
            const silentSink = ctx.createGain();
            silentSink.gain.value = 0;
            source.connect(processor);
            processor.connect(silentSink);
            silentSink.connect(ctx.destination);

            const inSampleRate = ctx.sampleRate || 48000;
            const outSampleRate = 8000;
            const ratio = Math.max(1, inSampleRate / outSampleRate);

            processor.onaudioprocess = (e) => {
              if (micMutedRef.current) return;
              const inputData = e.inputBuffer.getChannelData(0);
              // Downsample to 8000 Hz 8-bit unsigned PCM
              for (let i = 0; i < inputData.length; i += ratio) {
                const idx = Math.min(inputData.length - 1, Math.floor(i));
                const sample = Math.max(-1, Math.min(1, inputData[idx]));
                const uint8 = Math.round((sample + 1) * 127.5);
                relayPcmChunksRef.current.push(uint8);
              }
              // Cap buffer at ~1.5 seconds (12,000 samples)
              if (relayPcmChunksRef.current.length > 12000) {
                relayPcmChunksRef.current = relayPcmChunksRef.current.slice(-8000);
              }
            };
            scriptProcessorRef.current = processor;
          }

          const dataArray = new Uint8Array(analyser.frequencyBinCount);
          if (meterAnimRef.current) {
            cancelAnimationFrame(meterAnimRef.current);
          }
          const tickMeter = () => {
            if (!analyserRef.current) return;
            analyserRef.current.getByteFrequencyData(dataArray);
            let sum = 0;
            for (let i = 0; i < dataArray.length; i += 1) {
              sum += dataArray[i];
            }
            const avg = sum / dataArray.length;
            const normalized = micMutedRef.current
              ? 0
              : Math.min(100, Math.round((avg / 85) * 100));
            setMySpeakingLevel(normalized);
            meterAnimRef.current = requestAnimationFrame(tickMeter);
          };
          meterAnimRef.current = requestAnimationFrame(tickMeter);
        }

        return stream;
      } catch (err: unknown) {
        const errName = err instanceof Error ? err.name : '';
        if (errName === 'NotAllowedError' || errName === 'PermissionDeniedError') {
          setPermissionError(
            'Microphone permission was denied. Please allow microphone access in your browser address bar to join Couple Voice Chat.'
          );
        } else if (errName === 'NotFoundError' || errName === 'DevicesNotFoundError') {
          setPermissionError(
            'No microphone was detected on your device. Connect a headset or microphone and try again.'
          );
        } else if (errName === 'NotReadableError' || errName === 'TrackStartError') {
          setPermissionError(
            'Your microphone is currently busy or in use by another application. Close other audio apps and retry.'
          );
        } else {
          setPermissionError(
            err instanceof Error
              ? err.message
              : 'Unable to access microphone. Please check your audio settings.'
          );
        }
        return null;
      }
    },
    [selectedMicDeviceId, refreshAudioDevices, ensureAudioContextRunning]
  );

  const attachAndPlayRemoteStream = useCallback((remoteStream: MediaStream) => {
    const audioEl = remoteAudioElRef.current;
    if (!audioEl) return;
    if (audioEl.srcObject !== remoteStream) {
      audioEl.srcObject = remoteStream;
    }
    audioEl.muted = speakerDeafenedRef.current;
    audioEl.volume = speakerDeafenedRef.current
      ? 0
      : Math.max(0, Math.min(1, partnerVolumeRef.current / 100));

    const playPromise = audioEl.play();
    if (playPromise && typeof playPromise.catch === 'function') {
      playPromise
        .then(() => {
          setAutoplayBlocked(false);
        })
        .catch(() => {
          setAutoplayBlocked(true);
        });
    }
  }, []);

  const queueLocalIceCandidate = useCallback((candidate: RTCIceCandidateInit) => {
    pendingLocalCandidatesRef.current.push(candidate);
    if (flushCandidatesTimerRef.current) return;
    flushCandidatesTimerRef.current = setTimeout(async () => {
      flushCandidatesTimerRef.current = null;
      const batch = [...pendingLocalCandidatesRef.current];
      pendingLocalCandidatesRef.current = [];
      if (!batch.length || !activeCallIdRef.current || !sessionTokenRef.current) return;
      try {
        await fetch('/api/arcade', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${sessionTokenRef.current}`,
          },
          body: JSON.stringify({
            action: 'sync_couple_voice_signaling',
            callId: activeCallIdRef.current,
            iceCandidates: batch,
          }),
        });
      } catch {
        // Ignore transient network errors
      }
    }, 120);
  }, []);

  // Initialize WebRTC or LiveKit transport for an active call
  const setupCallTransport = useCallback(
    async (
      call: CoupleVoiceCallRecord,
      role: 'caller' | 'callee',
      stream: MediaStream
    ) => {
      activeCallIdRef.current = call.callId;
      appliedCandidateCountRef.current = 0;
      appliedAnswerRef.current = false;
      appliedOfferSdpRef.current = '';

      // 1. Check if LiveKit server credentials are configured
      try {
        const tokenRes = await fetch('/api/arcade', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${sessionTokenRef.current}`,
          },
          body: JSON.stringify({ action: 'issue_couple_livekit_token' }),
        });
        const tokenData = await tokenRes.json();
        if (
          tokenRes.ok &&
          tokenData.mode === 'livekit' &&
          tokenData.token &&
          tokenData.livekitUrl
        ) {
          setTransportMode('livekit');
          if (livekitRoomRef.current) {
            try {
              livekitRoomRef.current.disconnect();
            } catch {
              // Ignore
            }
          }
          const lkRoom = new Room({
            adaptiveStream: true,
            dynacast: true,
          });
          livekitRoomRef.current = lkRoom;

          lkRoom.on(RoomEvent.TrackSubscribed, (track) => {
            if (track.kind === Track.Kind.Audio && remoteAudioElRef.current) {
              track.attach(remoteAudioElRef.current);
              remoteAudioElRef.current.muted = speakerDeafenedRef.current;
              remoteAudioElRef.current.volume = speakerDeafenedRef.current
                ? 0
                : Math.max(0, Math.min(1, partnerVolumeRef.current / 100));
              remoteAudioElRef.current.play().catch(() => {
                setAutoplayBlocked(true);
              });
              setWebrtcConnected(true);
            }
          });

          lkRoom.on(RoomEvent.Reconnecting, () => setReconnecting(true));
          lkRoom.on(RoomEvent.Reconnected, () => {
            setReconnecting(false);
            setWebrtcConnected(true);
          });

          await lkRoom.connect(tokenData.livekitUrl, tokenData.token);
          await lkRoom.localParticipant.setMicrophoneEnabled(!micMutedRef.current);
          setWebrtcConnected(true);
          return;
        }
      } catch {
        // Fallback seamlessly to direct WebRTC P2P + Server Audio Relay
      }

      // 2. WebRTC RTCPeerConnection P2P Audio with Server SDP/ICE Relay
      setTransportMode('webrtc_p2p');
      if (peerConnRef.current) {
        try {
          peerConnRef.current.close();
        } catch {
          // Ignore
        }
      }

      const pc = new RTCPeerConnection({
        iceServers: RTC_ICE_SERVERS,
      });
      peerConnRef.current = pc;

      stream.getTracks().forEach((track) => {
        pc.addTrack(track, stream);
      });

      pc.ontrack = (event) => {
        const remoteStream =
          event.streams && event.streams[0]
            ? event.streams[0]
            : new MediaStream([event.track]);
        attachAndPlayRemoteStream(remoteStream);
      };

      pc.oniceconnectionstatechange = () => {
        const state = pc.iceConnectionState;
        if (state === 'connected' || state === 'completed') {
          setWebrtcConnected(true);
          setReconnecting(false);
        } else if (state === 'disconnected' || state === 'failed') {
          setWebrtcConnected(false);
        }
      };

      pc.onicecandidate = (event) => {
        if (event.candidate && activeCallIdRef.current) {
          queueLocalIceCandidate(event.candidate.toJSON());
        }
      };

      if (role === 'caller') {
        const offer = await pc.createOffer({
          offerToReceiveAudio: true,
        });
        await pc.setLocalDescription(offer);
        await fetch('/api/arcade', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${sessionTokenRef.current}`,
          },
          body: JSON.stringify({
            action: 'sync_couple_voice_signaling',
            callId: call.callId,
            offer: { type: offer.type, sdp: offer.sdp },
          }),
        });
      } else if (role === 'callee' && call.signaling?.offer?.sdp) {
        appliedOfferSdpRef.current = call.signaling.offer.sdp;
        await pc.setRemoteDescription(new RTCSessionDescription(call.signaling.offer));
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        await fetch('/api/arcade', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${sessionTokenRef.current}`,
          },
          body: JSON.stringify({
            action: 'sync_couple_voice_signaling',
            callId: call.callId,
            answer: { type: answer.type, sdp: answer.sdp },
          }),
        });
      }
    },
    [attachAndPlayRemoteStream, queueLocalIceCandidate]
  );

  // Sync incoming WebRTC SDP offer/answer, ICE candidates, reconnection sequence & live audio relay packets
  useEffect(() => {
    if (!activeCall || activeCall.status === 'ended' || activeCall.status === 'declined' || activeCall.status === 'missed') {
      if (activeCallIdRef.current) {
        activeCallIdRef.current = null;
        Promise.resolve().then(() => {
          cleanupHardwareMedia();
          setCallDurationSec(0);
        });
      }
      return;
    }

    const isCaller = activeCall.callerUid === uid;
    const incomingReconnectSeq = Number(activeCall.signaling?.reconnectSeq || 0);

    // If partner triggered an ICE/WebRTC reconnect, re-initialize transport with existing mic stream
    if (
      incomingReconnectSeq > lastReconnectSeqRef.current &&
      localStreamRef.current &&
      activeCall.status === 'connected'
    ) {
      lastReconnectSeqRef.current = incomingReconnectSeq;
      setupCallTransport(
        activeCall,
        isCaller ? 'caller' : 'callee',
        localStreamRef.current
      ).catch(() => {});
      return;
    }

    // Play any incoming audio relay packets from partner when not deafened
    const incomingPackets = activeCall.signaling?.audioPackets || [];
    if (incomingPackets.length > 0) {
      const unplayedFromPartner = incomingPackets.filter(
        (pkt) =>
          pkt &&
          pkt.senderUid !== uid &&
          pkt.dataBase64 &&
          !playedPacketIdsRef.current.has(pkt.id)
      );

      if (unplayedFromPartner.length > 0) {
        unplayedFromPartner.forEach((pkt) => {
          playedPacketIdsRef.current.add(pkt.id);
        });

        // If WebRTC P2P track is not currently playing live audio, play through WebAudio relay
        const remoteElPlaying = Boolean(
          webrtcConnectedRef.current &&
            remoteAudioElRef.current &&
            remoteAudioElRef.current.srcObject &&
            !remoteAudioElRef.current.paused
        );

        if (!remoteElPlaying && !speakerDeafenedRef.current && partnerVolumeRef.current > 0) {
          (async () => {
            const ctx = await ensureAudioContextRunning();
            if (!ctx) return;
            for (const pkt of unplayedFromPartner) {
              try {
                const wavBuf = decodeBase64ToArrayBuffer(pkt.dataBase64);
                const audioBuffer = await ctx.decodeAudioData(wavBuf.slice(0));
                const source = ctx.createBufferSource();
                source.buffer = audioBuffer;
                const gainNode = ctx.createGain();
                gainNode.gain.value = speakerDeafenedRef.current
                  ? 0
                  : Math.max(0, Math.min(1, partnerVolumeRef.current / 100));
                source.connect(gainNode);
                gainNode.connect(ctx.destination);

                const nowTime = ctx.currentTime;
                const startAt = Math.max(nowTime, nextScheduledPlayTimeRef.current);
                source.start(startAt);
                nextScheduledPlayTimeRef.current = startAt + audioBuffer.duration;
              } catch {
                // Ignore malformed packet
              }
            }
          })();
        }
      }
    }

    const pc = peerConnRef.current;
    if (!pc) return;

    (async () => {
      try {
        if (
          isCaller &&
          activeCall.signaling?.answer?.sdp &&
          !appliedAnswerRef.current &&
          pc.signalingState === 'have-local-offer'
        ) {
          appliedAnswerRef.current = true;
          await pc.setRemoteDescription(
            new RTCSessionDescription(activeCall.signaling.answer)
          );
        } else if (
          !isCaller &&
          activeCall.signaling?.offer?.sdp &&
          activeCall.signaling.offer.sdp !== appliedOfferSdpRef.current &&
          (pc.signalingState === 'stable' || !pc.remoteDescription)
        ) {
          appliedOfferSdpRef.current = activeCall.signaling.offer.sdp;
          await pc.setRemoteDescription(
            new RTCSessionDescription(activeCall.signaling.offer)
          );
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          await fetch('/api/arcade', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${sessionTokenRef.current}`,
            },
            body: JSON.stringify({
              action: 'sync_couple_voice_signaling',
              callId: activeCall.callId,
              answer: { type: answer.type, sdp: answer.sdp },
            }),
          });
        }

        const remoteCandidates = isCaller
          ? activeCall.signaling?.calleeCandidates || []
          : activeCall.signaling?.callerCandidates || [];

        if (
          pc.remoteDescription &&
          remoteCandidates.length > appliedCandidateCountRef.current
        ) {
          for (
            let i = appliedCandidateCountRef.current;
            i < remoteCandidates.length;
            i += 1
          ) {
            try {
              await pc.addIceCandidate(new RTCIceCandidate(remoteCandidates[i]));
            } catch {
              // Ignore individual candidate error and continue applying remaining candidates
            }
          }
          appliedCandidateCountRef.current = remoteCandidates.length;
        }
      } catch {
        // Ignore transient WebRTC negotiation states
      }
    })();
  }, [
    activeCall,
    uid,
    cleanupHardwareMedia,
    setupCallTransport,
    ensureAudioContextRunning,
  ]);

  // Call Duration Timer when connected
  const connectedAtIso = activeCall?.connectedAt || null;
  const callStatus = activeCall?.status || null;

  useEffect(() => {
    if (callStatus !== 'connected' || !connectedAtIso) {
      Promise.resolve().then(() => setCallDurationSec(0));
      return;
    }
    const startMs = new Date(connectedAtIso).getTime();
    const updateClock = () => {
      if (Number.isNaN(startMs)) return;
      const elapsed = Math.max(0, Math.floor((Date.now() - startMs) / 1000));
      setCallDurationSec(elapsed);
    };
    const initTimer = setTimeout(updateClock, 20);
    const interval = setInterval(updateClock, 1000);
    return () => {
      clearTimeout(initTimer);
      clearInterval(interval);
    };
  }, [callStatus, connectedAtIso]);

  // Periodically sync speaking level, mute/deafen state, AND live microphone audio relay packets
  useEffect(() => {
    if (!activeCall || activeCall.status !== 'connected' || !sessionToken) return;
    const interval = setInterval(() => {
      let audioPacket: CoupleVoiceAudioPacketClient | undefined;
      if (!micMutedRef.current && relayPcmChunksRef.current.length >= 1600) {
        const samplesToSend = new Uint8Array(relayPcmChunksRef.current.splice(0, 6400));
        // Check if chunk has audible signal or send heartbeat voice frame
        let maxDeviation = 0;
        for (let i = 0; i < samplesToSend.length; i += 4) {
          const dev = Math.abs(samplesToSend[i] - 128);
          if (dev > maxDeviation) maxDeviation = dev;
        }
        if (maxDeviation >= 2 || mySpeakingLevelRef.current > 3) {
          const wavBase64 = encode8BitMonoWavBase64(samplesToSend, 8000);
          if (wavBase64) {
            audioPacket = {
              id: `pkt-${uid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              senderUid: uid,
              mimeType: 'audio/wav',
              dataBase64: wavBase64,
              timestamp: Date.now(),
            };
          }
        }
      } else if (micMutedRef.current) {
        relayPcmChunksRef.current = [];
      }

      fetch('/api/arcade', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${sessionTokenRef.current}`,
        },
        body: JSON.stringify({
          action: 'sync_couple_voice_signaling',
          callId: activeCall.callId,
          micMuted: micMutedRef.current,
          speakerDeafened: speakerDeafenedRef.current,
          speakingLevel: micMutedRef.current ? 0 : mySpeakingLevelRef.current,
          ...(audioPacket ? { audioPacket } : {}),
        }),
      })
        .then((r) => r.json())
        .then((data) => {
          if (data?.coupleVoiceState) {
            setVoiceState(data.coupleVoiceState);
          }
        })
        .catch(() => {});
    }, 650);
    return () => clearInterval(interval);
  }, [activeCall, sessionToken, uid]);

  const startCall = useCallback(async () => {
    if (!uid || !sessionTokenRef.current) return;
    await ensureAudioContextRunning();
    const stream = await acquireMicrophoneStream();
    if (!stream) return;

    try {
      const res = await fetch('/api/arcade', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${sessionTokenRef.current}`,
        },
        body: JSON.stringify({ action: 'start_couple_voice_call' }),
      });
      const data = await res.json();
      if (!res.ok) {
        cleanupHardwareMedia();
        setPermissionError(data.error || 'Could not start Couple Voice Call.');
        soundFX.playError();
        return;
      }
      if (data.coupleVoiceState) {
        setVoiceState(data.coupleVoiceState);
        const call = data.coupleVoiceState.activeCall as CoupleVoiceCallRecord | null;
        if (call) {
          await setupCallTransport(
            call,
            call.callerUid === uid ? 'caller' : 'callee',
            stream
          );
          onVoiceAchievement?.();
          soundFX.playSuccess();
        }
      }
    } catch {
      cleanupHardwareMedia();
      setPermissionError('Network error while starting Couple Voice Call.');
    }
  }, [
    uid,
    ensureAudioContextRunning,
    acquireMicrophoneStream,
    cleanupHardwareMedia,
    setupCallTransport,
    onVoiceAchievement,
  ]);

  const acceptIncomingCall = useCallback(async () => {
    if (!activeCall || !sessionTokenRef.current) return;
    await ensureAudioContextRunning();
    const stream = await acquireMicrophoneStream();
    if (!stream) return;

    try {
      const res = await fetch('/api/arcade', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${sessionTokenRef.current}`,
        },
        body: JSON.stringify({
          action: 'respond_couple_voice_call',
          callId: activeCall.callId,
          accept: true,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        cleanupHardwareMedia();
        setPermissionError(data.error || 'Could not accept incoming call.');
        soundFX.playError();
        return;
      }
      if (data.coupleVoiceState) {
        setVoiceState(data.coupleVoiceState);
        const updatedCall = data.coupleVoiceState
          .activeCall as CoupleVoiceCallRecord | null;
        if (updatedCall) {
          await setupCallTransport(updatedCall, 'callee', stream);
          onVoiceAchievement?.();
          soundFX.playSuccess();
        }
      }
    } catch {
      cleanupHardwareMedia();
      setPermissionError('Network error while accepting call.');
    }
  }, [
    activeCall,
    ensureAudioContextRunning,
    acquireMicrophoneStream,
    cleanupHardwareMedia,
    setupCallTransport,
    onVoiceAchievement,
  ]);

  const declineIncomingCall = useCallback(async () => {
    if (!activeCall || !sessionTokenRef.current) return;
    try {
      const res = await fetch('/api/arcade', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${sessionTokenRef.current}`,
        },
        body: JSON.stringify({
          action: 'respond_couple_voice_call',
          callId: activeCall.callId,
          accept: false,
        }),
      });
      const data = await res.json();
      if (res.ok && data.coupleVoiceState) {
        setVoiceState(data.coupleVoiceState);
      }
      cleanupHardwareMedia();
      soundFX.playMove();
    } catch {
      // Ignore
    }
  }, [activeCall, cleanupHardwareMedia]);

  const activeCallId = activeCall?.callId;

  const endCall = useCallback(async () => {
    cleanupHardwareMedia();
    if (!sessionTokenRef.current) return;
    try {
      const res = await fetch('/api/arcade', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${sessionTokenRef.current}`,
        },
        body: JSON.stringify({
          action: 'end_couple_voice_call',
          callId: activeCallId,
        }),
      });
      const data = await res.json();
      if (res.ok && data.coupleVoiceState) {
        setVoiceState(data.coupleVoiceState);
      }
      soundFX.playMove();
    } catch {
      // Ignore
    }
  }, [cleanupHardwareMedia, activeCallId]);

  const reconnectCall = useCallback(async () => {
    if (!activeCall || !sessionTokenRef.current) return;
    setReconnecting(true);
    setPermissionError(null);
    try {
      await ensureAudioContextRunning();
      const stream =
        localStreamRef.current &&
        localStreamRef.current.getAudioTracks().some((t) => t.readyState === 'live')
          ? localStreamRef.current
          : await acquireMicrophoneStream();
      if (!stream) {
        setReconnecting(false);
        return;
      }

      const res = await fetch('/api/arcade', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${sessionTokenRef.current}`,
        },
        body: JSON.stringify({
          action: 'sync_couple_voice_signaling',
          callId: activeCall.callId,
          reconnectRestart: true,
        }),
      });
      const data = await res.json();
      const refreshedCall =
        (data?.coupleVoiceState?.activeCall as CoupleVoiceCallRecord | undefined) ||
        activeCall;
      lastReconnectSeqRef.current = Number(refreshedCall.signaling?.reconnectSeq || 0);
      await setupCallTransport(
        refreshedCall,
        refreshedCall.callerUid === uid ? 'caller' : 'callee',
        stream
      );
      setReconnecting(false);
      soundFX.playSuccess();
    } catch {
      setReconnecting(false);
      setPermissionError('Could not reconnect voice session. Check your network connection.');
    }
  }, [
    activeCall,
    uid,
    ensureAudioContextRunning,
    acquireMicrophoneStream,
    setupCallTransport,
  ]);

  // Automatically recover when browser network comes back online
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleOnline = () => {
      if (activeCall && activeCall.status === 'connected') {
        reconnectCall().catch(() => {});
      }
    };
    window.addEventListener('online', handleOnline);
    return () => window.removeEventListener('online', handleOnline);
  }, [activeCall, reconnectCall]);

  const toggleMicMute = useCallback(() => {
    setMicMuted((prev) => {
      const next = !prev;
      micMutedRef.current = next;
      if (localStreamRef.current) {
        localStreamRef.current.getAudioTracks().forEach((track) => {
          track.enabled = !next;
        });
      }
      if (livekitRoomRef.current) {
        livekitRoomRef.current.localParticipant
          .setMicrophoneEnabled(!next)
          .catch(() => {});
      }
      if (activeCallIdRef.current && sessionTokenRef.current) {
        fetch('/api/arcade', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${sessionTokenRef.current}`,
          },
          body: JSON.stringify({
            action: 'sync_couple_voice_signaling',
            callId: activeCallIdRef.current,
            micMuted: next,
            speakingLevel: next ? 0 : mySpeakingLevelRef.current,
          }),
        }).catch(() => {});
      }
      return next;
    });
    soundFX.playMove();
  }, []);

  const toggleSpeakerDeafen = useCallback(() => {
    setSpeakerDeafened((prev) => {
      const next = !prev;
      speakerDeafenedRef.current = next;
      if (remoteAudioElRef.current) {
        remoteAudioElRef.current.muted = next;
        remoteAudioElRef.current.volume = next
          ? 0
          : Math.max(0, Math.min(1, partnerVolumeRef.current / 100));
      }
      if (activeCallIdRef.current && sessionTokenRef.current) {
        fetch('/api/arcade', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${sessionTokenRef.current}`,
          },
          body: JSON.stringify({
            action: 'sync_couple_voice_signaling',
            callId: activeCallIdRef.current,
            speakerDeafened: next,
          }),
        }).catch(() => {});
      }
      return next;
    });
    soundFX.playMove();
  }, []);

  const setPartnerVolume = useCallback((val: number) => {
    const clamped = Math.max(0, Math.min(100, val));
    setPartnerVolumeState(clamped);
    partnerVolumeRef.current = clamped;
    if (remoteAudioElRef.current && !speakerDeafenedRef.current) {
      remoteAudioElRef.current.volume = clamped / 100;
    }
  }, []);

  const selectMicDevice = useCallback(
    async (deviceId: string) => {
      setSelectedMicDeviceId(deviceId);
      if (activeCall && activeCall.status === 'connected') {
        const newStream = await acquireMicrophoneStream(deviceId);
        if (newStream && peerConnRef.current) {
          const [newAudioTrack] = newStream.getAudioTracks();
          if (newAudioTrack) {
            const sender = peerConnRef.current
              .getSenders()
              .find((s) => s.track && s.track.kind === 'audio');
            if (sender) {
              await sender.replaceTrack(newAudioTrack).catch(() => {});
            }
          }
        }
      }
    },
    [activeCall, acquireMicrophoneStream]
  );

  const selectSpeakerDevice = useCallback(async (deviceId: string) => {
    setSelectedSpeakerDeviceId(deviceId);
    const audioEl = remoteAudioElRef.current as
      | (HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> })
      | null;
    if (audioEl && typeof audioEl.setSinkId === 'function' && deviceId !== 'default') {
      try {
        await audioEl.setSinkId(deviceId);
      } catch {
        // Ignore if browser does not permit setSinkId
      }
    }
  }, []);

  const connectionStatus: 'idle' | 'ringing' | 'connecting' | 'connected' | 'ended' =
    !activeCall
      ? 'idle'
      : activeCall.status === 'ringing'
      ? 'ringing'
      : activeCall.status === 'connecting'
      ? 'connecting'
      : activeCall.status === 'connected'
      ? 'connected'
      : 'ended';

  const isIncomingRinging = Boolean(
    activeCall && activeCall.status === 'ringing' && activeCall.calleeUid === uid
  );
  const isOutgoingRinging = Boolean(
    activeCall && activeCall.status === 'ringing' && activeCall.callerUid === uid
  );

  const partnerUid = voiceState?.partnerProfile?.uid || '';
  const partnerRemoteState =
    (partnerUid &&
      (activeCall?.signaling?.participantStates?.[partnerUid] ||
        activeCall?.signaling?.participantState?.[partnerUid])) ||
    null;
  const partnerSpeakingLevel = Number(partnerRemoteState?.speakingLevel || 0);

  return {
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
    transportMode,
    webrtcConnected,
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
    clearPermissionError: () => setPermissionError(null),
  };
}

/**
 * Persistent Floating Couple Voice Call Bar displayed across 1v1, 2v2, Party Games,
 * and other arcade sections whenever a call is ringing or connected.
 */
export function FloatingCoupleCallBar({
  controller,
  isOnVoiceChatPage,
  onOpenCoupleVoicePage,
}: {
  controller: CoupleVoiceController;
  isOnVoiceChatPage: boolean;
  onOpenCoupleVoicePage: () => void;
}) {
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
    autoplayBlocked,
    reconnecting,
    acceptIncomingCall,
    declineIncomingCall,
    endCall,
    reconnectCall,
    unlockAudioPlayback,
    toggleMicMute,
    toggleSpeakerDeafen,
    setPartnerVolume,
  } = controller;

  if (connectionStatus === 'idle' || connectionStatus === 'ended') {
    return null;
  }

  // If already viewing the full Couple Voice Chat page and not incoming ringing, no duplicate bar needed
  if (isOnVoiceChatPage && !isIncomingRinging) {
    return null;
  }

  const partner = voiceState?.partnerProfile;

  return (
    <div className="fixed bottom-4 right-4 z-50 w-[370px] max-w-[94vw] rounded-2xl border border-rose-500/50 bg-stone-950/95 p-3.5 shadow-2xl backdrop-blur-md">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5 min-w-0">
          {partner && (
            <div
              className={`rounded-full p-0.5 transition-shadow ${
                partnerSpeakingLevel > 12
                  ? 'ring-2 ring-emerald-400 shadow-[0_0_12px_rgba(52,211,153,0.6)]'
                  : ''
              }`}
            >
              <AnimatedSkinnedAvatar
                avatarId={partner.avatar}
                customPhotoUrl={partner.customPhotoUrl}
                skinId={partner.equippedSkin}
                size="xs"
              />
            </div>
          )}
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="truncate text-xs font-bold text-stone-100">
                Couple Call · @{partner?.username || 'Partner'}
              </span>
              <span
                className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase ${
                  connectionStatus === 'connected'
                    ? 'bg-emerald-500/20 text-emerald-300'
                    : 'bg-amber-500/20 text-amber-300 animate-pulse'
                }`}
              >
                {reconnecting
                  ? 'Reconnecting...'
                  : connectionStatus === 'connected'
                  ? formatCallDuration(callDurationSec)
                  : isIncomingRinging
                  ? 'Incoming'
                  : isOutgoingRinging
                  ? 'Ringing...'
                  : 'Connecting'}
              </span>
            </div>
            <div className="text-[11px] text-stone-400">
              {connectionStatus === 'connected'
                ? `Live Two-Way Audio · Mic ${micMuted ? 'Muted' : `${mySpeakingLevel}%`}`
                : isIncomingRinging
                ? `@${partner?.username} is calling you!`
                : `Calling @${partner?.username}...`}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1">
          {connectionStatus === 'connected' && (
            <button
              type="button"
              onClick={reconnectCall}
              title="Reconnect Voice Audio"
              className="rounded-lg border border-stone-800 bg-stone-900 p-1.5 text-stone-300 hover:border-teal-400 hover:text-teal-300"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${reconnecting ? 'animate-spin' : ''}`} />
            </button>
          )}
          <button
            type="button"
            onClick={onOpenCoupleVoicePage}
            title="Open Couple Voice Chat"
            className="rounded-lg border border-stone-800 bg-stone-900 p-1.5 text-stone-300 hover:border-amber-500 hover:text-amber-300"
          >
            <Maximize2 className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {autoplayBlocked && (
        <button
          type="button"
          onClick={unlockAudioPlayback}
          className="mt-2.5 flex w-full items-center justify-center gap-1.5 rounded-xl bg-amber-500 py-1.5 text-xs font-bold text-stone-950 hover:bg-amber-400"
        >
          <Volume2 className="h-3.5 w-3.5" />
          <span>Tap to Enable Partner Speaker Output</span>
        </button>
      )}

      {/* Controls */}
      {isIncomingRinging ? (
        <div className="mt-3 flex items-center gap-2">
          <button
            type="button"
            onClick={acceptIncomingCall}
            className="flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-emerald-500 py-2 text-xs font-bold text-stone-950 hover:bg-emerald-400"
          >
            <PhoneCall className="h-3.5 w-3.5" />
            <span>Accept Call</span>
          </button>
          <button
            type="button"
            onClick={declineIncomingCall}
            className="flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-rose-500 py-2 text-xs font-bold text-white hover:bg-rose-400"
          >
            <PhoneOff className="h-3.5 w-3.5" />
            <span>Decline</span>
          </button>
        </div>
      ) : (
        <div className="mt-3 flex items-center justify-between gap-2 border-t border-stone-800/80 pt-2.5">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={toggleMicMute}
              className={`flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-semibold ${
                micMuted
                  ? 'border-rose-500/40 bg-rose-500/15 text-rose-300'
                  : 'border-stone-700 bg-stone-900 text-stone-200 hover:border-amber-500'
              }`}
            >
              {micMuted ? <MicOff className="h-3.5 w-3.5" /> : <Mic className="h-3.5 w-3.5" />}
              <span>{micMuted ? 'Muted' : 'Mic'}</span>
            </button>

            <button
              type="button"
              onClick={toggleSpeakerDeafen}
              className={`flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-semibold ${
                speakerDeafened
                  ? 'border-rose-500/40 bg-rose-500/15 text-rose-300'
                  : 'border-stone-700 bg-stone-900 text-stone-200 hover:border-amber-500'
              }`}
            >
              {speakerDeafened ? (
                <VolumeX className="h-3.5 w-3.5" />
              ) : (
                <Volume2 className="h-3.5 w-3.5" />
              )}
            </button>
          </div>

          <input
            type="range"
            min={0}
            max={100}
            value={speakerDeafened ? 0 : partnerVolume}
            onChange={(e) => setPartnerVolume(Number(e.target.value))}
            aria-label="Partner voice volume"
            className="h-1.5 w-20 accent-amber-500"
          />

          <button
            type="button"
            onClick={endCall}
            className="flex items-center gap-1 rounded-lg bg-rose-500 px-3 py-1.5 text-xs font-bold text-white hover:bg-rose-400"
          >
            <PhoneOff className="h-3.5 w-3.5" />
            <span>End</span>
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * Full-page Couple Voice Chat view (Social -> Couple Voice Chat)
 */
export function CoupleVoiceChatPanel({
  currentUser,
  activeCouple,
  controller,
  onOpenCouplePairing,
  onNavigateToGameMode,
}: {
  currentUser: PlayerProfile;
  activeCouple: EnrichedCouplePairing | null;
  controller: CoupleVoiceController;
  onOpenCouplePairing: () => void;
  onNavigateToGameMode: (mode: 'mp-1v1' | 'mp-2v2' | 'mp-party') => void;
}) {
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
    transportMode,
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
  } = controller;

  if (!activeCouple || !voiceState?.paired || !voiceState.partnerProfile) {
    return (
      <div className="flex flex-col items-center justify-center rounded-2xl border border-stone-800 bg-stone-900/90 p-10 text-center">
        <HeartHandshake className="h-12 w-12 text-rose-400" />
        <h1 className="mt-4 text-2xl font-bold tracking-tight text-stone-100">
          Couple Voice Chat (Paired Partners Only)
        </h1>
        <p className="mt-2 max-w-lg text-sm leading-relaxed text-stone-300">
          Couple Voice Chat is a private, encrypted audio sanctuary reserved exclusively for you and your actively paired partner. Unpaired users or other couples can never join this channel.
        </p>
        <button
          type="button"
          onClick={onOpenCouplePairing}
          className="mt-6 flex items-center gap-2 rounded-xl bg-rose-500 px-5 py-2.5 text-xs font-bold text-white hover:bg-rose-400"
        >
          <HeartHandshake className="h-4 w-4" />
          <span>Pair with Partner in Couple Profile</span>
        </button>
      </div>
    );
  }

  const me = voiceState.myProfile || {
    uid: currentUser.uid,
    username: currentUser.username,
    avatar: currentUser.avatar,
    customPhotoUrl: currentUser.customPhotoUrl || '',
    equippedSkin: currentUser.equippedSkin,
    equippedBanner: currentUser.equippedBanner,
    presenceStatus: 'online',
  };
  const partner = voiceState.partnerProfile;
  const activeCall = voiceState.activeCall;
  const partnerRemoteState =
    activeCall?.signaling?.participantStates?.[partner.uid] ||
    activeCall?.signaling?.participantState?.[partner.uid] ||
    null;

  const partnerStatusBadge = reconnecting
    ? 'Reconnecting Audio...'
    : connectionStatus === 'connected'
    ? 'Connected in Call (Two-Way Audio)'
    : connectionStatus === 'ringing'
    ? 'Ringing...'
    : connectionStatus === 'connecting'
    ? 'Connecting...'
    : partner.presenceStatus === 'online'
    ? 'Online & Ready'
    : partner.presenceStatus === 'in_match'
    ? 'In Match (Online)'
    : 'Offline / Disconnected';

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-stone-800 pb-4">
        <div>
          <div className="flex items-center gap-2.5">
            <Mic className="h-6 w-6 text-rose-400" />
            <h1 className="text-2xl font-bold tracking-tight text-stone-100">
              Couple Voice Chat
            </h1>
            <span className="rounded-md border border-rose-500/40 bg-rose-500/15 px-2.5 py-0.5 font-mono text-xs font-bold text-rose-200">
              ♥ {voiceState.coupleName || activeCouple.coupleName}
            </span>
          </div>
          <p className="mt-1 text-xs text-stone-400">
            Dedicated private two-way voice communication for you and @{partner.username}. Your call stays connected across 1v1 Games, 2v2 Games, and Party Games.
          </p>
        </div>

        <div className="flex items-center gap-2 font-mono text-xs">
          <ShieldCheck className="h-4 w-4 text-emerald-400" />
          <span className="text-stone-300">
            Private 2-Partner Channel (
            {transportMode === 'livekit' ? 'LiveKit SFU' : 'WebRTC P2P + Live Audio Relay'})
          </span>
        </div>
      </div>

      {permissionError && (
        <div className="flex items-center justify-between gap-3 rounded-xl border border-rose-500/40 bg-rose-500/10 p-4 text-xs font-semibold text-rose-200">
          <div className="flex items-center gap-2">
            <AlertCircle className="h-4 w-4 shrink-0 text-rose-400" />
            <span>{permissionError}</span>
          </div>
          <button
            type="button"
            onClick={clearPermissionError}
            className="text-stone-400 hover:text-stone-100"
          >
            Dismiss
          </button>
        </div>
      )}

      {autoplayBlocked && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border-2 border-amber-400 bg-amber-500/15 p-4 text-xs">
          <div className="flex items-center gap-2 font-bold text-amber-200">
            <Headphones className="h-4 w-4 text-amber-400" />
            <span>
              Your browser paused incoming audio output. Click to enable hearing @{partner.username}.
            </span>
          </div>
          <button
            type="button"
            onClick={unlockAudioPlayback}
            className="rounded-lg bg-amber-500 px-4 py-1.5 font-bold text-stone-950 hover:bg-amber-400"
          >
            Enable Partner Audio
          </button>
        </div>
      )}

      {/* Main Two-Partner Studio Stage */}
      <div className="rounded-2xl border border-stone-800 bg-stone-900/90 p-6">
        <div className="grid grid-cols-1 items-center gap-6 md:grid-cols-12">
          {/* Partner 1: You */}
          <div className="flex flex-col items-center rounded-2xl border border-stone-800 bg-stone-950/90 p-5 text-center md:col-span-5">
            <div
              className={`rounded-full p-1 transition-all duration-150 ${
                connectionStatus === 'connected' && !micMuted && mySpeakingLevel > 10
                  ? 'ring-4 ring-emerald-400 shadow-[0_0_24px_rgba(52,211,153,0.45)]'
                  : 'ring-1 ring-stone-700'
              }`}
            >
              <AnimatedSkinnedAvatar
                avatarId={me.avatar}
                customPhotoUrl={me.customPhotoUrl}
                skinId={me.equippedSkin}
                size="lg"
              />
            </div>

            <div className="mt-3 text-base font-bold text-stone-100">
              @{me.username} <span className="text-xs text-amber-300">(You)</span>
            </div>

            <div className="mt-1 flex items-center gap-1.5 font-mono text-xs text-emerald-300">
              <span className="h-2 w-2 rounded-full bg-emerald-400" />
              <span>
                {connectionStatus === 'connected'
                  ? micMuted
                    ? 'Connected · Mic Muted'
                    : 'Connected · Transmitting Voice'
                  : connectionStatus === 'ringing'
                  ? 'Ringing'
                  : 'Online'}
              </span>
            </div>

            {/* Live Mic Level Bar */}
            <div className="mt-3 w-full max-w-[200px]">
              <div className="flex items-center justify-between font-mono text-[10px] text-stone-400">
                <span>Your Microphone</span>
                <span>{micMuted ? 'Muted' : `${mySpeakingLevel}%`}</span>
              </div>
              <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-stone-800">
                <div
                  className="h-full bg-emerald-400 transition-all duration-100"
                  style={{ width: `${micMuted ? 0 : mySpeakingLevel}%` }}
                />
              </div>
            </div>
          </div>

          {/* Center Call Status & Timer Bridge */}
          <div className="flex flex-col items-center justify-center space-y-3 text-center md:col-span-2">
            <div
              className={`flex h-14 w-14 items-center justify-center rounded-full border ${
                connectionStatus === 'connected'
                  ? 'border-emerald-400 bg-emerald-500/15 text-emerald-300'
                  : connectionStatus === 'ringing'
                  ? 'border-amber-400 bg-amber-500/15 text-amber-300 animate-pulse'
                  : 'border-stone-700 bg-stone-950 text-stone-400'
              }`}
            >
              {connectionStatus === 'connected' ? (
                <Radio className="h-6 w-6" />
              ) : connectionStatus === 'ringing' ? (
                <PhoneIncoming className="h-6 w-6" />
              ) : (
                <PhoneCall className="h-6 w-6" />
              )}
            </div>

            <div className="font-mono text-lg font-bold text-stone-100 tabular-nums">
              {connectionStatus === 'connected'
                ? formatCallDuration(callDurationSec)
                : connectionStatus === 'ringing'
                ? 'RINGING'
                : 'READY'}
            </div>

            <div className="text-[11px] text-stone-400">
              {connectionStatus === 'connected'
                ? 'Live Two-Way Call'
                : isIncomingRinging
                ? `@${partner.username} is calling`
                : isOutgoingRinging
                ? `Calling @${partner.username}...`
                : 'Click Start Call below'}
            </div>
          </div>

          {/* Partner 2: Paired Partner */}
          <div className="flex flex-col items-center rounded-2xl border border-stone-800 bg-stone-950/90 p-5 text-center md:col-span-5">
            <div
              className={`rounded-full p-1 transition-all duration-150 ${
                connectionStatus === 'connected' &&
                !partnerRemoteState?.micMuted &&
                partnerSpeakingLevel > 10
                  ? 'ring-4 ring-emerald-400 shadow-[0_0_24px_rgba(52,211,153,0.45)]'
                  : 'ring-1 ring-stone-700'
              }`}
            >
              <AnimatedSkinnedAvatar
                avatarId={partner.avatar}
                customPhotoUrl={partner.customPhotoUrl}
                skinId={partner.equippedSkin}
                size="lg"
              />
            </div>

            <div className="mt-3 text-base font-bold text-stone-100">
              @{partner.username}{' '}
              <span className="text-xs text-rose-300">(Paired Partner)</span>
            </div>

            <div className="mt-1 flex items-center gap-1.5 font-mono text-xs text-stone-300">
              <span
                className={`h-2 w-2 rounded-full ${
                  connectionStatus === 'connected' ||
                  partner.presenceStatus === 'online' ||
                  partner.presenceStatus === 'in_match'
                    ? 'bg-emerald-400'
                    : 'bg-stone-500'
                }`}
              />
              <span>{partnerStatusBadge}</span>
            </div>

            {/* Partner Speaking & Volume Meter */}
            <div className="mt-3 w-full max-w-[200px]">
              <div className="flex items-center justify-between font-mono text-[10px] text-stone-400">
                <span>Partner Audio</span>
                <span>
                  {partnerRemoteState?.micMuted
                    ? 'Partner Muted'
                    : `${partnerSpeakingLevel}%`}
                </span>
              </div>
              <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-stone-800">
                <div
                  className="h-full bg-rose-400 transition-all duration-100"
                  style={{
                    width: `${
                      partnerRemoteState?.micMuted ? 0 : partnerSpeakingLevel
                    }%`,
                  }}
                />
              </div>
            </div>
          </div>
        </div>

        {/* Control Deck */}
        <div className="mt-6 flex flex-wrap items-center justify-between gap-4 border-t border-stone-800 pt-5">
          {/* Left: Start / Accept / Decline / End Call */}
          <div className="flex flex-wrap items-center gap-3">
            {connectionStatus === 'idle' || connectionStatus === 'ended' ? (
              <button
                type="button"
                onClick={startCall}
                className="flex items-center gap-2 rounded-xl bg-emerald-500 px-5 py-2.5 text-xs font-bold text-stone-950 hover:bg-emerald-400"
              >
                <PhoneCall className="h-4 w-4" />
                <span>Start Couple Voice Call</span>
              </button>
            ) : isIncomingRinging ? (
              <>
                <button
                  type="button"
                  onClick={acceptIncomingCall}
                  className="flex items-center gap-2 rounded-xl bg-emerald-500 px-5 py-2.5 text-xs font-bold text-stone-950 hover:bg-emerald-400"
                >
                  <PhoneCall className="h-4 w-4" />
                  <span>Accept Call from @{partner.username}</span>
                </button>
                <button
                  type="button"
                  onClick={declineIncomingCall}
                  className="flex items-center gap-2 rounded-xl bg-rose-500 px-5 py-2.5 text-xs font-bold text-white hover:bg-rose-400"
                >
                  <PhoneOff className="h-4 w-4" />
                  <span>Decline Call</span>
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  onClick={endCall}
                  className="flex items-center gap-2 rounded-xl bg-rose-500 px-5 py-2.5 text-xs font-bold text-white hover:bg-rose-400"
                >
                  <PhoneOff className="h-4 w-4" />
                  <span>End Call</span>
                </button>
                <button
                  type="button"
                  disabled={reconnecting}
                  onClick={reconnectCall}
                  className="flex items-center gap-1.5 rounded-xl border border-stone-700 bg-stone-950 px-3.5 py-2.5 text-xs font-semibold text-stone-200 hover:border-teal-400 disabled:opacity-50"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${reconnecting ? 'animate-spin' : ''}`} />
                  <span>{reconnecting ? 'Reconnecting...' : 'Reconnect Audio'}</span>
                </button>
              </>
            )}

            <button
              type="button"
              onClick={toggleMicMute}
              className={`flex items-center gap-1.5 rounded-xl border px-4 py-2.5 text-xs font-bold transition-colors ${
                micMuted
                  ? 'border-rose-500/50 bg-rose-500/15 text-rose-200'
                  : 'border-stone-700 bg-stone-950 text-stone-200 hover:border-amber-500'
              }`}
            >
              {micMuted ? <MicOff className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
              <span>{micMuted ? 'Unmute Microphone' : 'Mute Microphone'}</span>
            </button>

            <button
              type="button"
              onClick={toggleSpeakerDeafen}
              className={`flex items-center gap-1.5 rounded-xl border px-4 py-2.5 text-xs font-bold transition-colors ${
                speakerDeafened
                  ? 'border-rose-500/50 bg-rose-500/15 text-rose-200'
                  : 'border-stone-700 bg-stone-950 text-stone-200 hover:border-amber-500'
              }`}
            >
              {speakerDeafened ? (
                <VolumeX className="h-4 w-4" />
              ) : (
                <Volume2 className="h-4 w-4" />
              )}
              <span>{speakerDeafened ? 'Unmute Speaker' : 'Mute Speaker'}</span>
            </button>
          </div>

          {/* Right: Individual Partner Volume Slider */}
          <div className="flex items-center gap-3 rounded-xl border border-stone-800 bg-stone-950 px-4 py-2">
            <Volume2 className="h-4 w-4 text-amber-400" />
            <div className="w-36">
              <div className="flex items-center justify-between text-[11px] font-semibold text-stone-300">
                <span>@{partner.username} Volume</span>
                <span className="font-mono text-amber-300">
                  {speakerDeafened ? '0%' : `${partnerVolume}%`}
                </span>
              </div>
              <input
                type="range"
                min={0}
                max={100}
                value={speakerDeafened ? 0 : partnerVolume}
                onChange={(e) => setPartnerVolume(Number(e.target.value))}
                className="mt-1 h-1.5 w-full accent-amber-500"
              />
            </div>
          </div>
        </div>

        {/* Audio Input & Output Device Selection */}
        <div className="mt-4 grid grid-cols-1 gap-3 border-t border-stone-800/80 pt-4 sm:grid-cols-2">
          <div className="flex items-center gap-2.5 rounded-xl border border-stone-800 bg-stone-950 px-3.5 py-2 text-xs">
            <Settings2 className="h-4 w-4 shrink-0 text-teal-400" />
            <div className="min-w-0 flex-1">
              <label className="block text-[10px] font-semibold uppercase tracking-wider text-stone-400">
                Microphone Input Device
              </label>
              <select
                value={selectedMicDeviceId}
                onChange={(e) => selectMicDevice(e.target.value)}
                className="mt-0.5 w-full truncate bg-transparent text-xs font-medium text-stone-200 focus:outline-none"
              >
                <option value="default" className="bg-stone-900">
                  System Default Microphone
                </option>
                {audioInputDevices.map((d) => (
                  <option key={d.deviceId} value={d.deviceId} className="bg-stone-900">
                    {d.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="flex items-center gap-2.5 rounded-xl border border-stone-800 bg-stone-950 px-3.5 py-2 text-xs">
            <Headphones className="h-4 w-4 shrink-0 text-amber-400" />
            <div className="min-w-0 flex-1">
              <label className="block text-[10px] font-semibold uppercase tracking-wider text-stone-400">
                Speaker / Audio Output Device
              </label>
              <select
                value={selectedSpeakerDeviceId}
                onChange={(e) => selectSpeakerDevice(e.target.value)}
                className="mt-0.5 w-full truncate bg-transparent text-xs font-medium text-stone-200 focus:outline-none"
              >
                <option value="default" className="bg-stone-900">
                  System Default Speaker / Output
                </option>
                {audioOutputDevices.map((d) => (
                  <option key={d.deviceId} value={d.deviceId} className="bg-stone-900">
                    {d.label}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </div>
      </div>

      {/* Play Together While on Call Quick Bar */}
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-stone-800 bg-stone-900/70 p-4">
        <div>
          <div className="text-sm font-bold text-stone-100">
            Play Together While Connected on Couple Voice Chat
          </div>
          <p className="text-xs text-stone-400">
            Your Couple Voice Call stays active across screens when you switch to 1v1 Games, 2v2 Games, or Party Games.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => onNavigateToGameMode('mp-1v1')}
            className="rounded-xl bg-amber-500 px-3.5 py-2 text-xs font-bold text-stone-950 hover:bg-amber-400"
          >
            1v1 Games
          </button>
          <button
            type="button"
            onClick={() => onNavigateToGameMode('mp-2v2')}
            className="rounded-xl bg-rose-500 px-3.5 py-2 text-xs font-bold text-white hover:bg-rose-400"
          >
            2v2 Games
          </button>
          <button
            type="button"
            onClick={() => onNavigateToGameMode('mp-party')}
            className="rounded-xl border border-stone-700 bg-stone-950 px-3.5 py-2 text-xs font-bold text-stone-200 hover:border-amber-500"
          >
            Party Games
          </button>
        </div>
      </div>

      {/* Recent Couple Calls & Missed Calls Ledger */}
      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-bold text-stone-200">
            Recent Couple Calls &amp; Missed Calls
          </h2>
          <span className="font-mono text-xs text-stone-400">
            End-to-End Couple Call Log
          </span>
        </div>

        <div className="overflow-hidden rounded-2xl border border-stone-800 bg-stone-900/80">
          {!voiceState.recentCalls || voiceState.recentCalls.length === 0 ? (
            <div className="p-6 text-center text-xs text-stone-400">
              No voice calls recorded yet for your couple. Start a Couple Voice Call above anytime!
            </div>
          ) : (
            <div className="divide-y divide-stone-800/70">
              {voiceState.recentCalls.map((call) => {
                const isMissed =
                  call.status === 'missed' || call.status === 'declined';
                return (
                  <div
                    key={call.callId}
                    className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs"
                  >
                    <div className="flex items-center gap-2.5">
                      {isMissed ? (
                        <PhoneMissed className="h-4 w-4 text-rose-400" />
                      ) : (
                        <PhoneCall className="h-4 w-4 text-emerald-400" />
                      )}
                      <div>
                        <span className="font-bold text-stone-100">
                          @{call.callerUsername} → @{call.calleeUsername}
                        </span>
                        <span className="ml-2 font-mono text-[11px] text-stone-400">
                          <Clock className="mr-1 inline h-3 w-3" />
                          {new Date(call.createdAt).toLocaleString()}
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center gap-3 font-mono">
                      {call.durationSeconds > 0 && (
                        <span className="text-stone-300">
                          Duration: {formatCallDuration(call.durationSeconds)}
                        </span>
                      )}
                      <span
                        className={`rounded px-2 py-0.5 text-[10px] font-bold uppercase ${
                          call.status === 'connected' || call.status === 'ended'
                            ? 'bg-emerald-500/15 text-emerald-300'
                            : call.status === 'missed' || call.status === 'declined'
                            ? 'bg-rose-500/15 text-rose-300'
                            : 'bg-amber-500/15 text-amber-300'
                        }`}
                      >
                        {call.status}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
