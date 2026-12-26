'use client';

import type {
  HouseChatSnapshotResponse,
  NightRailSnapshotResponse,
} from '@between-moves/contracts';
import { NIGHT_ATTENDANCE_THRESHOLD_SECONDS } from '@between-moves/domain';
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { AppMasthead } from '@/app/_components/app-masthead';
import { Piece } from '@/app/_components/piece';
import { parseFenPieces, squareName } from '../../games/[gameId]/board-model';
import { AttendanceControl, type RailAttendance } from './attendance-control';
import {
  applyOrRepairHouseChat,
  postedChatWireEvent,
  retainNewerChatSnapshot,
} from './chat-realtime';
import { HouseChat } from './house-chat';
import { nightRailRequests, refetchChat, startNightRailLive } from './night-rail-live';

const files = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'] as const;
const ranks = [8, 7, 6, 5, 4, 3, 2, 1] as const;
const SILHOUETTES = ['braid', 'headphones', 'chai', 'dupatta', 'cap'] as const;

/** Everyone on the rail is a shadow at the table; the name picks which one, every time. */
function silhouetteFor(name: string): (typeof SILHOUETTES)[number] {
  const sum = Array.from(name).reduce((total, character) => total + character.charCodeAt(0), 0);
  return SILHOUETTES[sum % SILHOUETTES.length] ?? 'chai';
}

function stateLabel(state: NightRailSnapshotResponse['state']): string {
  switch (state) {
    case 'scheduled':
      return 'Scheduled';
    case 'live':
      return 'Live';
    case 'ended':
      return 'Ended';
  }
}

function resultLabel(result: NightRailSnapshotResponse['recentResults'][number]): string {
  switch (result.result) {
    case 'white_win':
      return `${result.white.name} won`;
    case 'black_win':
      return `${result.black.name} won`;
    case 'draw':
      return 'Drawn';
    case 'aborted':
      return 'Abandoned';
  }
}

function presenceLabel(count: number): string {
  if (count === 0) return 'The table is quiet.';
  if (count === 1) return '1 member at the table';
  return `${count} members at the table`;
}

function RailThumbnail({
  board,
}: {
  readonly board: NightRailSnapshotResponse['activeBoards'][number];
}) {
  const pieces = parseFenPieces(board.currentFen);
  const last = board.lastSan === null ? '' : ` Last move ${board.lastSan}.`;
  const label = `${board.white.name} versus ${board.black.name}. ${board.sideToMove} to move.${last}`;
  return (
    <div className="rail-thumb" role="img" aria-label={label}>
      {ranks.map((rank) => (
        <div className="rail-thumb__row" key={rank}>
          {files.map((file) => {
            const square = `${file}${rank}` as const;
            const piece = pieces[square];
            return (
              <span
                key={square}
                className="rail-thumb__square"
                data-color={(file.charCodeAt(0) + rank) % 2 === 0 ? 'dark' : 'light'}
                title={squareName(square, piece)}
              >
                {piece === undefined ? null : (
                  <Piece className="rail-thumb__piece" color={piece.color} kind={piece.kind} />
                )}
              </span>
            );
          })}
        </div>
      ))}
    </div>
  );
}

/** [BM-038] Durable Night rail; live events attach after the snapshot is on screen. */
export function NightRailView({
  houseId,
  initial,
  initialChat,
  attachRealtime = true,
  attendance,
  attendanceThresholdSeconds = NIGHT_ATTENDANCE_THRESHOLD_SECONDS,
  seasonActive = true,
}: {
  readonly houseId: string;
  readonly initial: NightRailSnapshotResponse;
  readonly initialChat?: HouseChatSnapshotResponse;
  readonly attachRealtime?: boolean;
  /** Omitted when attendance is unavailable; `null` before the viewer's first join. */
  readonly attendance?: RailAttendance | null;
  readonly attendanceThresholdSeconds?: number;
  readonly seasonActive?: boolean;
}) {
  const [snapshot, setSnapshot] = useState(initial);
  const [chat, setChat] = useState(initialChat);
  const [live, setLive] = useState(false);
  const [idleConfirmed, setIdleConfirmed] = useState(
    initial.state === 'ended' && initial.activeBoards.length === 0,
  );
  const snapshotRef = useRef(snapshot);
  const chatRef = useRef(chat);
  const streamed = useRef(false);

  useEffect(() => {
    snapshotRef.current = snapshot;
  }, [snapshot]);

  useEffect(() => {
    chatRef.current = chat;
  }, [chat]);

  const applyChatSnapshot = (incoming: HouseChatSnapshotResponse) => {
    const next = retainNewerChatSnapshot(incoming, chatRef.current ?? incoming);
    chatRef.current = next;
    setChat(next);
  };

  // A board can outlast its Night, and a late game.started event can arrive after night.ended,
  // so an ended Night disconnects only once a canonical rail read confirms no board is in play.
  const connected =
    attachRealtime &&
    !(idleConfirmed && snapshot.state === 'ended' && snapshot.activeBoards.length === 0);
  useEffect(() => {
    if (!connected) return;
    streamed.current = true;
    const nightId = snapshot.nightId;
    return startNightRailLive({
      connect: () => new EventSource(`/api/houses/${houseId}/nights/${nightId}/rail/live`),
      browserWindow: window,
      requests: nightRailRequests(houseId, nightId),
      readSnapshot: () => snapshotRef.current,
      updateSnapshot: (update) => {
        snapshotRef.current = update(snapshotRef.current);
        setSnapshot(update);
      },
      readChat: () => chatRef.current,
      applyChat: applyChatSnapshot,
      setLive,
      onIdle: () => setIdleConfirmed(true),
    });
  }, [connected, houseId, snapshot.nightId]);

  // The stream can close before the last chat events arrive, and a message can still be removed
  // later, so read the chat once after the stream and again when the reader comes back or reconnects.
  const readsChatOnReturn = attachRealtime && !connected && initialChat !== undefined;
  useEffect(() => {
    if (!readsChatOnReturn) return;
    const read = () => {
      if (document.visibilityState === 'hidden') return;
      void refetchChat(houseId, snapshot.nightId)
        .then(applyChatSnapshot)
        .catch(() => undefined);
    };
    if (streamed.current) read();
    window.addEventListener('focus', read);
    window.addEventListener('online', read);
    document.addEventListener('visibilitychange', read);
    return () => {
      window.removeEventListener('focus', read);
      window.removeEventListener('online', read);
      document.removeEventListener('visibilitychange', read);
    };
  }, [readsChatOnReturn, houseId, snapshot.nightId]);

  return (
    <div className="night-rail">
      <AppMasthead houseId={houseId} current="night" tone="night" />
      <main className="night-rail__main">
        <header className="night-rail__head">
          <p className="house-home__eyebrow">Between Moves Night</p>
          <h1>The rail</h1>
          <p className="night-rail__status" data-state={snapshot.state} role="status">
            {stateLabel(snapshot.state)} · {presenceLabel(snapshot.presenceCount)}
          </p>
          <p className="night-rail__live" aria-live="polite" data-live={live && connected}>
            {live && connected ? 'Live updates are on.' : 'Showing the last saved table.'}
          </p>
          {attendance === undefined ? null : (
            <AttendanceControl
              key={
                attendance === null
                  ? 'none'
                  : `${attendance.joinedAt ?? 'away'}:${attendance.accumulatedSeconds}:${attendance.qualified}`
              }
              houseId={houseId}
              nightId={snapshot.nightId}
              live={snapshot.state === 'live'}
              initial={attendance}
              thresholdSeconds={attendanceThresholdSeconds}
            />
          )}
        </header>
        <div className="night-rail__grid">
          <div className="night-rail__tables">
            <section aria-labelledby="rail-boards-title">
              <h2 id="rail-boards-title">Boards in play</h2>
              {snapshot.state === 'live' ? (
                <Link
                  className="night-rail__start"
                  href={`/h/${encodeURIComponent(houseId)}/games/new?mode=live`}
                >
                  Start a live game
                </Link>
              ) : null}
              {snapshot.activeBoards.length === 0 ? (
                <p className="night-rail__empty">No boards are in play yet.</p>
              ) : (
                <ul className="night-rail__boards">
                  {snapshot.activeBoards.map((board) => (
                    <li key={board.gameId}>
                      <Link
                        href={`/h/${encodeURIComponent(houseId)}/games/${encodeURIComponent(board.gameId)}`}
                      >
                        <p className="night-rail__players">
                          {board.white.name} <span aria-hidden="true">—</span>{' '}
                          <span className="visually-hidden">versus </span>
                          {board.black.name}
                        </p>
                        <RailThumbnail board={board} />
                        <p className="night-rail__turn">
                          {board.sideToMove === 'white' ? 'White' : 'Black'} to move
                          {board.lastSan === null ? '' : ` · ${board.lastSan}`}
                        </p>
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </section>
            <section aria-labelledby="rail-results-title">
              <h2 id="rail-results-title">Recent results</h2>
              {snapshot.recentResults.length === 0 ? (
                <p className="night-rail__empty">No results yet tonight.</p>
              ) : (
                <ol className="night-rail__results">
                  {snapshot.recentResults.map((result) => (
                    <li key={result.gameId}>
                      <Link
                        href={`/h/${encodeURIComponent(houseId)}/games/${encodeURIComponent(result.gameId)}`}
                      >
                        {result.white.name} versus {result.black.name}: {resultLabel(result)}
                      </Link>
                    </li>
                  ))}
                </ol>
              )}
            </section>
          </div>
          <div className="night-rail__side">
            <section aria-labelledby="rail-presence-title" className="night-rail__here">
              <h2 id="rail-presence-title">Here now</h2>
              <div aria-live="polite">
                {snapshot.presence.length === 0 ? (
                  <p className="night-rail__empty">No one is on the rail yet.</p>
                ) : (
                  <ul className="night-rail__presence">
                    {snapshot.presence.map((member) => (
                      <li key={member.clientId}>
                        <span
                          className="night-rail__silhouette"
                          data-silhouette={silhouetteFor(member.displayName)}
                          aria-hidden="true"
                        />
                        <span>{member.displayName}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </section>
            {chat === undefined ? null : (
              <HouseChat
                houseId={houseId}
                nightId={snapshot.nightId}
                snapshot={chat}
                nightState={snapshot.state}
                seasonActive={seasonActive}
                acceptsMessages={seasonActive && snapshot.state === 'live'}
                onPosted={(message) => {
                  const current = chatRef.current;
                  if (current === undefined) return;
                  void applyOrRepairHouseChat(
                    current,
                    postedChatWireEvent(snapshot.nightId, message),
                    () => refetchChat(houseId, snapshot.nightId),
                  )
                    .then((result) => applyChatSnapshot(result.snapshot))
                    .catch(() => {
                      void refetchChat(houseId, snapshot.nightId).then(applyChatSnapshot);
                    });
                }}
                onDeleted={(messageId) => {
                  const current = chatRef.current;
                  if (current === undefined) return;
                  applyChatSnapshot({
                    ...current,
                    messages: current.messages.filter((message) => message.id !== messageId),
                  });
                  void refetchChat(houseId, snapshot.nightId)
                    .then(applyChatSnapshot)
                    .catch(() => undefined);
                }}
              />
            )}
          </div>
        </div>
      </main>
    </div>
  );
}
