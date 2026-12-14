'use client';

import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  RotateCcw,
  Check,
  X,
  Loader2,
  ArrowLeft,
  Sparkles,
  AlertCircle,
  Clock,
} from 'lucide-react';
import type { MultiplayerRoomState } from './VoiceAndLobbyDock';

interface RematchStatePayload {
  status: 'pending' | 'accepted' | 'declined' | 'cancelled' | 'expired';
  requestedByUid: string;
  requestedByName: string;
  requestedAt: string;
  expiresAt?: string;
  nextRoomCode?: string;
  declinedByName?: string;
  reason?: string;
}

interface PostGameRematchSectionProps {
  roomCode?: string;
  currentUid?: string;
  currentName?: string;
  opponentName?: string;
  isTurnBasedSwap?: boolean;
  authFetcher?: (url: string, options?: RequestInit) => Promise<Response>;
  onRematchAccepted: (newRoom: MultiplayerRoomState) => void;
  onReturnToSelection: () => void;
}

export default function PostGameRematchSection({
  roomCode,
  currentUid,
  opponentName = 'Opponent',
  isTurnBasedSwap = false,
  authFetcher,
  onRematchAccepted,
  onReturnToSelection,
}: PostGameRematchSectionProps) {
  const [rematchState, setRematchState] = useState<RematchStatePayload | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [secondsRemaining, setSecondsRemaining] = useState<number | null>(null);
  const transitionedRoomRef = useRef<string | null>(null);

  const fetchImpl = useCallback(
    async (url: string, options?: RequestInit) => {
      if (authFetcher) {
        return authFetcher(url, options);
      }
      return fetch(url, options);
    },
    [authFetcher]
  );

  const pollRoomRematchState = useCallback(async () => {
    if (!roomCode) return;
    try {
      const res = await fetchImpl(`/api/arcade?roomCode=${encodeURIComponent(roomCode)}`);
      if (!res.ok) return;
      const data = await res.json();
      const room: MultiplayerRoomState | null = data.room || null;
      if (!room) return;

      const gs = (room.gameState || {}) as Record<string, unknown>;
      const rs = (gs.rematchState as RematchStatePayload | undefined) || null;
      setRematchState(rs);

      if (rs?.status === 'accepted' && rs.nextRoomCode && transitionedRoomRef.current !== rs.nextRoomCode) {
        transitionedRoomRef.current = rs.nextRoomCode;
        const nextRes = await fetchImpl(`/api/arcade?roomCode=${encodeURIComponent(rs.nextRoomCode)}`);
        if (nextRes.ok) {
          const nextData = await nextRes.json();
          if (nextData.room) {
            onRematchAccepted(nextData.room as MultiplayerRoomState);
          }
        }
      }
    } catch {
      // Ignore transient poll errors
    }
  }, [roomCode, fetchImpl, onRematchAccepted]);

  useEffect(() => {
    if (!roomCode) return;
    Promise.resolve().then(() => {
      void pollRoomRematchState();
    });
    const interval = setInterval(() => {
      void pollRoomRematchState();
    }, 1200);
    return () => clearInterval(interval);
  }, [roomCode, pollRoomRematchState]);

  useEffect(() => {
    if (rematchState?.status !== 'pending' || !rematchState.expiresAt) {
      Promise.resolve().then(() => {
        setSecondsRemaining(null);
      });
      return;
    }
    const updateCountdown = () => {
      const diffMs = new Date(rematchState.expiresAt!).getTime() - Date.now();
      setSecondsRemaining(Math.max(0, Math.ceil(diffMs / 1000)));
    };
    Promise.resolve().then(updateCountdown);
    const timer = setInterval(updateCountdown, 500);
    return () => clearInterval(timer);
  }, [rematchState]);

  const handleRequestRematch = async () => {
    if (!roomCode || busyAction) return;
    setBusyAction('request');
    setErrorMsg(null);
    try {
      const res = await fetchImpl('/api/arcade', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'request_rematch',
          roomCode,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setErrorMsg(data.error || 'Could not send rematch request.');
        return;
      }
      if (data.rematchState) {
        setRematchState(data.rematchState as RematchStatePayload);
      }
    } catch {
      setErrorMsg('Network error while requesting rematch.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleRespondRematch = async (accept: boolean) => {
    if (!roomCode || busyAction) return;
    setBusyAction(accept ? 'accept' : 'decline');
    setErrorMsg(null);
    try {
      const res = await fetchImpl('/api/arcade', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'respond_rematch',
          roomCode,
          accept,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setErrorMsg(data.error || 'Could not respond to rematch request.');
        return;
      }
      if (data.rematchState) {
        setRematchState(data.rematchState as RematchStatePayload);
      }
      if (accept && data.nextRoom) {
        transitionedRoomRef.current = data.nextRoom.roomCode;
        onRematchAccepted(data.nextRoom as MultiplayerRoomState);
      }
    } catch {
      setErrorMsg('Network error while responding to rematch.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleCancelRematch = async (reason?: string) => {
    if (!roomCode) return;
    setBusyAction('cancel');
    setErrorMsg(null);
    try {
      const res = await fetchImpl('/api/arcade', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'cancel_rematch',
          roomCode,
          reason: reason || 'cancelled',
        }),
      });
      const data = await res.json();
      if (res.ok && data.rematchState) {
        setRematchState(data.rematchState as RematchStatePayload);
      }
    } catch {
      // Ignore errors on cancel
    } finally {
      setBusyAction(null);
    }
  };

  const handleReturnClick = async () => {
    if (rematchState?.status === 'pending' && roomCode) {
      try {
        await fetchImpl('/api/arcade', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'cancel_rematch',
            roomCode,
            reason: 'player_left',
          }),
        });
      } catch {
        // Proceed back to selection regardless
      }
    }
    onReturnToSelection();
  };

  const isRequester = Boolean(
    rematchState && currentUid && rematchState.requestedByUid === currentUid
  );
  const isPending = rematchState?.status === 'pending';
  const isDeclined = rematchState?.status === 'declined';
  const isCancelled = rematchState?.status === 'cancelled';
  const isExpired = rematchState?.status === 'expired';
  const isAccepted = rematchState?.status === 'accepted';

  return (
    <div className="w-full space-y-3 pt-2">
      {/* Status Banner for Rematch */}
      {isPending && isRequester && (
        <div className="p-3.5 rounded-2xl bg-amber-500/15 border border-amber-400/35 text-amber-100 text-xs space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="font-bold flex items-center gap-2">
              <Loader2 className="w-4 h-4 animate-spin text-amber-300" />
              Waiting for {opponentName} to accept rematch...
            </span>
            {secondsRemaining !== null && (
              <span className="inline-flex items-center gap-1 font-mono text-[11px] text-amber-200 bg-black/25 px-2 py-0.5 rounded-lg">
                <Clock className="w-3 h-3" /> {secondsRemaining}s
              </span>
            )}
          </div>
          {isTurnBasedSwap && (
            <p className="text-[11px] text-amber-200/80">
              Sides will swap automatically and time settings will be preserved.
            </p>
          )}
          <button
            type="button"
            onClick={() => void handleCancelRematch('cancelled')}
            disabled={busyAction !== null}
            className="w-full py-2 rounded-xl bg-white/10 hover:bg-white/15 border border-white/15 text-white font-bold text-xs transition-all cursor-pointer"
          >
            Cancel Rematch Request
          </button>
        </div>
      )}

      {isPending && !isRequester && (
        <div className="p-4 rounded-2xl bg-gradient-to-br from-pink-500/20 to-violet-500/20 border-2 border-pink-400/50 text-white space-y-3 shadow-lg">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-extrabold text-pink-200 uppercase tracking-wider">
              <Sparkles className="w-4 h-4 text-pink-400" />
              Rematch Challenge!
            </div>
            {secondsRemaining !== null && (
              <span className="inline-flex items-center gap-1 font-mono text-[11px] text-pink-200 bg-black/30 px-2 py-0.5 rounded-lg">
                <Clock className="w-3 h-3" /> {secondsRemaining}s
              </span>
            )}
          </div>
          <p className="text-sm font-bold text-white">
            {rematchState?.requestedByName || opponentName} wants a rematch!
          </p>
          {isTurnBasedSwap && (
            <p className="text-[11px] text-pink-100/85">
              Colors/starting turns will swap and time settings will stay the same.
            </p>
          )}
          <div className="grid grid-cols-2 gap-2.5 pt-1">
            <button
              type="button"
              onClick={() => void handleRespondRematch(true)}
              disabled={busyAction !== null}
              className="py-2.5 px-3 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-black text-xs flex items-center justify-center gap-1.5 shadow-md transition-all cursor-pointer disabled:opacity-50"
            >
              {busyAction === 'accept' ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Check className="w-4 h-4" />
              )}
              Accept Rematch
            </button>
            <button
              type="button"
              onClick={() => void handleRespondRematch(false)}
              disabled={busyAction !== null}
              className="py-2.5 px-3 rounded-xl bg-rose-500/25 hover:bg-rose-500/40 border border-rose-400/40 text-rose-100 font-bold text-xs flex items-center justify-center gap-1.5 transition-all cursor-pointer disabled:opacity-50"
            >
              {busyAction === 'decline' ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <X className="w-4 h-4" />
              )}
              Decline
            </button>
          </div>
        </div>
      )}

      {isAccepted && (
        <div className="p-3.5 rounded-2xl bg-emerald-500/20 border border-emerald-400/40 text-emerald-100 text-xs font-bold flex items-center justify-center gap-2">
          <Loader2 className="w-4 h-4 animate-spin text-emerald-300" />
          Rematch accepted! Launching new match room...
        </div>
      )}

      {(isDeclined || isCancelled || isExpired) && (
        <div className="p-3 rounded-xl bg-rose-500/15 border border-rose-400/30 text-rose-200 text-xs flex items-center justify-center gap-2">
          <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
          <span>
            {isDeclined
              ? `${rematchState?.declinedByName || opponentName} declined the rematch request.`
              : isExpired
              ? 'Rematch request expired.'
              : rematchState?.reason === 'player_left'
              ? `${opponentName} returned to game selection.`
              : 'Rematch request was cancelled.'}
          </span>
        </div>
      )}

      {errorMsg && (
        <div className="p-2.5 rounded-xl bg-rose-500/20 border border-rose-400/40 text-rose-200 text-xs flex items-center justify-center gap-1.5">
          <AlertCircle className="w-3.5 h-3.5 text-rose-400 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {/* Primary Action Buttons */}
      <div className="flex flex-col sm:flex-row gap-2.5">
        {!isPending && !isAccepted && roomCode && (
          <button
            type="button"
            onClick={() => void handleRequestRematch()}
            disabled={busyAction !== null || rematchState?.reason === 'player_left'}
            className="flex-1 py-3 px-4 rounded-xl bg-gradient-to-r from-pink-500 to-violet-500 hover:from-pink-400 hover:to-violet-400 text-white font-black text-xs shadow-lg shadow-pink-500/25 flex items-center justify-center gap-2 transition-all cursor-pointer disabled:opacity-50"
          >
            {busyAction === 'request' ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <RotateCcw className="w-4 h-4" />
            )}
            {isTurnBasedSwap ? 'Request Rematch (Swap Sides)' : 'Request Rematch'}
          </button>
        )}

        <button
          type="button"
          onClick={() => void handleReturnClick()}
          className="flex-1 py-3 px-4 rounded-xl bg-white/10 hover:bg-white/15 border border-white/15 text-white font-bold text-xs flex items-center justify-center gap-2 transition-all cursor-pointer"
        >
          <ArrowLeft className="w-4 h-4" />
          Return to Game Selection
        </button>
      </div>
    </div>
  );
}
