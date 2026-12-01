---- MODULE BoardState ----
EXTENDS Naturals, FiniteSets

CONSTANTS Variant, Modes, MaxVersion, MaxPly, MaxCommands, MaxFailures

\* "dropsEvent" is the machine at 08c7363 (#137): a Reconcile that finds a read out is forgotten.
\* "keepsRetryAtTakenPly" is the machine at 58a6f0a (#143): a failed send keeps its retry unless the
\* snapshot holds this very Move, so another Move at the same ply leaves Try again offered.
Machine == Variant \in {"machine", "dropsEvent", "keepsRetryAtTakenPly"}
NotReviewing == MaxPly + 1
NoAhead == [has |-> FALSE, v |-> 0, p |-> 0]
NoCommand == [kind |-> "none", id |-> 0, base |-> 0]

VARIABLES server, accepted, mode, snap, sync, cmd, rv, net, nextCmd, fails, heard, owed,
          canon, captured, drawn, screen

core == <<server, accepted, mode, snap, sync, cmd, rv, net, nextCmd, fails, heard, owed,
          canon, captured, drawn>>
vars == <<core, screen>>

Msg(type, cur, ok, v, p, id, base, kind) ==
  [type |-> type, cur |-> cur, ok |-> ok, v |-> v, p |-> p, id |-> id, base |-> base, kind |-> kind]
GetReq == Msg("get", TRUE, TRUE, 0, 0, 0, 0, "none")
IsRead(m) == m.type \in {"get", "getr"}
Max(a, b) == IF a > b THEN a ELSE b
ViewerTurn(p) == p % 2 = 0
Side(p) == IF p % 2 = 0 THEN "white" ELSE "black"
Fresh(reading) ==
  [kind |-> "fresh", reading |-> reading, bg |-> TRUE, ahead |-> NoAhead, again |-> "none"]
Kept(ahead, s) == IF ahead.has /\ ahead.v > s.v THEN ahead ELSE NoAhead

LiveBoard ==
  IF Machine
  THEN IF sync.ahead.has THEN [v |-> sync.ahead.v, p |-> sync.ahead.p] ELSE snap
  ELSE canon
Known == LiveBoard.v
Pending == cmd.kind \in {"staged", "sending"}
Reviewing == rv < snap.p
BoardShown ==
  IF Reviewing THEN [kind |-> "review", p |-> rv]
  ELSE IF ~Machine THEN drawn
  ELSE IF Pending /\ cmd.base = LiveBoard.p THEN [kind |-> "preview", p |-> cmd.base + 1]
  ELSE [kind |-> "live", p |-> LiveBoard.p]
Dot == IF Machine THEN Side(screen.p) ELSE Side(snap.p)
CanMove == sync.kind = "fresh" /\ ViewerTurn(snap.p) /\ cmd.kind \in {"none", "retryable"}

Init ==
  /\ server = [v |-> 0, p |-> 0]
  /\ accepted = [i \in 1..MaxCommands |-> NoAhead]
  /\ mode \in Modes
  /\ snap = [v |-> 0, p |-> 0]
  /\ sync = Fresh(FALSE)
  /\ cmd = NoCommand
  /\ rv = NotReviewing
  /\ net = {}
  /\ nextCmd = 1
  /\ fails = 0
  /\ heard = 0
  /\ owed = FALSE
  /\ canon = [v |-> 0, p |-> 0]
  /\ captured = [v |-> 0, p |-> 0]
  /\ drawn = [kind |-> "live", p |-> 0]
  /\ screen = BoardShown

Orphaned(n) == {IF IsRead(m) THEN [m EXCEPT !.cur = FALSE] ELSE m : m \in n}

StartRead(bg) ==
  IF sync.reading
  THEN /\ UNCHANGED net
       \* A poll, focus or event that finds a read out: the read may have left before whatever
       \* prompted it, so the machine asks for one more background read after the answer.
       /\ sync' = IF Machine /\ Variant # "dropsEvent" /\ sync.again = "none"
                  THEN [sync EXCEPT !.again = "background"]
                  ELSE sync
       /\ owed' = Machine
  ELSE /\ sync' = IF bg /\ sync.kind = "fresh" THEN Fresh(TRUE)
                  ELSE [kind |-> "stale", reading |-> TRUE, bg |-> bg, ahead |-> sync.ahead,
                        again |-> "none"]
       /\ net' = net \cup {GetReq}
       /\ owed' = FALSE

Send(id, base) ==
  /\ cmd' = [kind |-> "sending", id |-> id, base |-> base]
  /\ IF Machine
     THEN /\ net' = net \cup {Msg("post", TRUE, TRUE, 0, 0, id, base, "none")}
          /\ UNCHANGED <<sync, captured, drawn>>
     ELSE /\ net' = Orphaned(net) \cup {Msg("post", TRUE, TRUE, 0, 0, id, base, "none")}
          /\ sync' = [sync EXCEPT !.reading = FALSE]
          /\ captured' = canon
          /\ drawn' = IF base = canon.p THEN [kind |-> "preview", p |-> base + 1]
                      ELSE [kind |-> "live", p |-> canon.p]

\* apps/web/src/app/h/[houseId]/games/[gameId]/board-machine.ts transition squareTapped -> commit
Commit ==
  /\ CanMove
  /\ nextCmd <= MaxCommands
  /\ nextCmd' = nextCmd + 1
  /\ rv' = NotReviewing
  /\ IF mode = "live"
     THEN Send(nextCmd, LiveBoard.p)
     ELSE /\ cmd' = [kind |-> "staged", id |-> nextCmd, base |-> LiveBoard.p]
          /\ UNCHANGED captured
          /\ IF Machine
             THEN UNCHANGED <<sync, net, drawn>>
             ELSE /\ drawn' = [kind |-> "preview", p |-> canon.p + 1]
                  /\ IF Variant = "before0840393"
                     THEN /\ sync' = [sync EXCEPT !.reading = FALSE]
                          /\ net' = Orphaned(net)
                     ELSE UNCHANGED <<sync, net>>
  /\ UNCHANGED <<server, accepted, mode, snap, fails, heard, owed, canon>>
  /\ screen' = BoardShown'

\* apps/web/src/app/h/[houseId]/games/[gameId]/board-machine.ts transition squareTapped -> tapSquare,
\* and dragStarted and pieceDropped, which go through the same touched
DismissRetry ==
  /\ cmd.kind = "retryable" /\ CanMove
  /\ cmd' = NoCommand
  /\ UNCHANGED <<server, accepted, mode, snap, sync, rv, net, nextCmd, fails, heard, owed, canon, captured, drawn>>
  /\ screen' = BoardShown'

\* apps/web/src/app/h/[houseId]/games/[gameId]/board-machine.ts transition undoPressed
Undo ==
  /\ cmd.kind = "staged"
  /\ cmd' = NoCommand
  /\ drawn' = IF Machine THEN drawn ELSE [kind |-> "live", p |-> canon.p]
  /\ UNCHANGED <<server, accepted, mode, snap, sync, rv, net, nextCmd, fails, heard, owed, canon, captured>>
  /\ screen' = BoardShown'

\* apps/web/src/app/h/[houseId]/games/[gameId]/board-machine.ts transition undoWindowEnded -> releaseStaged
UndoTimerFires ==
  /\ cmd.kind = "staged"
  /\ Send(cmd.id, cmd.base)
  /\ UNCHANGED <<server, accepted, mode, snap, rv, nextCmd, fails, heard, owed, canon>>
  /\ screen' = BoardShown'

\* apps/web/src/app/h/[houseId]/games/[gameId]/board-machine.ts transition pageHidden -> releaseStaged
PageHides ==
  /\ cmd.kind = "staged"
  /\ Send(cmd.id, cmd.base)
  /\ UNCHANGED <<server, accepted, mode, snap, rv, nextCmd, fails, heard, owed, canon>>
  /\ screen' = BoardShown'

\* apps/web/src/app/h/[houseId]/games/[gameId]/board-machine.ts transition retryPressed
Retry ==
  /\ cmd.kind = "retryable"
  /\ Send(cmd.id, cmd.base)
  /\ UNCHANGED <<server, accepted, mode, snap, rv, nextCmd, fails, heard, owed, canon>>
  /\ screen' = BoardShown'

\* apps/web/src/app/h/[houseId]/games/[gameId]/board-machine.ts transition reconcileWanted
Reconcile(bg) ==
  /\ ~Pending
  /\ mode = "live" \/ bg
  /\ StartRead(bg)
  /\ UNCHANGED <<server, accepted, mode, snap, cmd, rv, nextCmd, fails, heard, canon, captured, drawn>>
  /\ screen' = BoardShown'

\* apps/web/src/app/h/[houseId]/games/[gameId]/board-machine.ts transition refreshRequested
RefreshPressed ==
  /\ IF Machine /\ sync.reading
     THEN /\ sync' = [sync EXCEPT !.kind = "stale", !.bg = FALSE, !.again = "foreground"]
          /\ UNCHANGED <<net, owed>>
     ELSE StartRead(FALSE)
  /\ UNCHANGED <<server, accepted, mode, snap, cmd, rv, nextCmd, fails, heard, canon, captured, drawn>>
  /\ screen' = BoardShown'

\* apps/web/src/app/h/[houseId]/games/[gameId]/board-machine.ts transition reviewStepped
StepBack ==
  /\ snap.p > 0 /\ rv # 0
  /\ rv' = IF Reviewing THEN rv - 1 ELSE snap.p - 1
  /\ UNCHANGED <<server, accepted, mode, snap, sync, cmd, net, nextCmd, fails, heard, owed, canon, captured, drawn>>
  /\ screen' = BoardShown'

\* apps/web/src/app/h/[houseId]/games/[gameId]/board-machine.ts transition reviewShown
BackToGame ==
  /\ rv # NotReviewing
  /\ rv' = NotReviewing
  /\ UNCHANGED <<server, accepted, mode, snap, sync, cmd, net, nextCmd, fails, heard, owed, canon, captured, drawn>>
  /\ screen' = BoardShown'

\* packages/db/src/pg-game-completion-repository.ts and the draw offer writes
ServerBumps ==
  /\ server.v < MaxVersion
  /\ server' = [server EXCEPT !.v = @ + 1]
  /\ UNCHANGED <<accepted, mode, snap, sync, cmd, rv, net, nextCmd, fails, heard, owed, canon, captured, drawn>>
  /\ screen' = BoardShown'

\* packages/db/src/pg-submit-move-repository.ts from the opponent, or this seat in another tab
ServerMoves ==
  /\ server.v < MaxVersion /\ server.p < MaxPly
  /\ server' = [v |-> server.v + 1, p |-> server.p + 1]
  /\ UNCHANGED <<accepted, mode, snap, sync, cmd, rv, net, nextCmd, fails, heard, owed, canon, captured, drawn>>
  /\ screen' = BoardShown'

\* apps/web/src/app/api/houses/[houseId]/games/[gameId]/route.ts GET
ServerAnswersRead(m) ==
  /\ m.type = "get"
  /\ net' = (net \ {m}) \cup {[m EXCEPT !.type = "getr", !.v = server.v, !.p = server.p]}
  /\ UNCHANGED <<server, accepted, mode, snap, sync, cmd, rv, nextCmd, fails, heard, owed, canon, captured, drawn>>
  /\ screen' = BoardShown'

\* packages/db/src/pg-submit-move-repository.ts submitMove, which replays a known clientCommandId
ServerAnswersMove(m) ==
  /\ m.type = "post"
  /\ LET a == accepted[m.id]
         answer(kind, v, p) == (net \ {m}) \cup {Msg("postr", TRUE, TRUE, v, p, m.id, m.base, kind)}
     IN \/ /\ a.has
           /\ net' = answer("accepted", a.v, a.p)
           /\ UNCHANGED <<server, accepted>>
        \/ /\ ~a.has /\ m.base = server.p /\ server.v < MaxVersion /\ server.p < MaxPly
           /\ server' = [v |-> server.v + 1, p |-> server.p + 1]
           /\ accepted' = [accepted EXCEPT ![m.id] = [has |-> TRUE, v |-> server.v + 1, p |-> server.p + 1]]
           /\ net' = answer("accepted", server.v + 1, server.p + 1)
        \/ /\ ~a.has /\ m.base # server.p
           /\ net' = answer("conflict", server.v, server.p)
           /\ UNCHANGED <<server, accepted>>
        \/ /\ ~a.has
           /\ net' = answer("rejected", 0, 0)
           /\ UNCHANGED <<server, accepted>>
        \/ /\ ~a.has /\ mode = "live" /\ server.v < MaxVersion
           /\ server' = [server EXCEPT !.v = @ + 1]
           /\ net' = answer("flag", 0, 0)
           /\ UNCHANGED accepted
  /\ UNCHANGED <<mode, snap, sync, cmd, rv, nextCmd, fails, heard, owed, canon, captured, drawn>>
  /\ screen' = BoardShown'

\* apps/web/src/app/h/[houseId]/games/[gameId]/board-store.ts readGame and sendMove catch
NetworkFails(m) ==
  /\ fails < MaxFailures
  /\ fails' = fails + 1
  /\ \/ /\ IsRead(m) /\ m.ok
        /\ net' = (net \ {m}) \cup {[m EXCEPT !.type = "getr", !.ok = FALSE, !.v = 0, !.p = 0]}
     \/ /\ m.type = "post"
        /\ net' = (net \ {m}) \cup {Msg("postr", TRUE, TRUE, 0, 0, m.id, m.base, "unreachable")}
     \/ /\ m.type = "postr" /\ m.kind # "unreachable"
        /\ net' = (net \ {m}) \cup {[m EXCEPT !.kind = "unreachable", !.v = 0, !.p = 0]}
     \* A 2xx the client cannot read: the request was taken, but its board is unknown.
     \/ /\ m.type = "postr" /\ m.kind \in {"accepted", "flag"}
        /\ net' = (net \ {m}) \cup {[m EXCEPT !.kind = "taken", !.v = 0, !.p = 0]}
     \* No answer by the send's deadline, before or after the server took the request.
     \/ /\ Machine /\ m.type = "post"
        /\ net' = (net \ {m}) \cup {Msg("postr", TRUE, TRUE, 0, 0, m.id, m.base, "timeout")}
     \/ /\ Machine /\ m.type = "postr" /\ m.kind \notin {"unreachable", "timeout"}
        /\ net' = (net \ {m}) \cup {[m EXCEPT !.kind = "timeout", !.v = 0, !.p = 0]}
  /\ UNCHANGED <<server, accepted, mode, snap, sync, cmd, rv, nextCmd, heard, owed, canon, captured, drawn>>
  /\ screen' = BoardShown'

\* The machine keeps a retry until the Game moves on. The old code also dropped it on a foreground read.
\* A send that fails after a read landed its Move keeps no retry either (see MoveArrives).
RetryCleared(bg, v) ==
  IF cmd.kind = "retryable" /\ (v # Known \/ (~Machine /\ ~bg)) THEN NoCommand ELSE cmd

\* The snapshot holds this command's own Move. The server takes a command at most once, so another
\* Move at the same ply is a snapshot past cmd.base while accepted[cmd.id] is not in it.
HoldsOwnMove == accepted[cmd.id].has /\ snap.p >= accepted[cmd.id].p

\* A failed send keeps its retry only while the Game still waits for a Move at cmd.base. The
\* machine drops it as soon as the snapshot is past that ply, whoever played there.
RetryAfterFailure ==
  IF (IF Variant = "keepsRetryAtTakenPly" THEN HoldsOwnMove ELSE snap.p > cmd.base)
  THEN NoCommand
  ELSE [cmd EXCEPT !.kind = "retryable"]

ReadFails(m) == ~m.ok \/ (IF Machine THEN sync.ahead.has /\ m.v < sync.ahead.v ELSE m.v < canon.v)

\* The current read landed and a refresh or an event asked for one more read after it.
Rereads(m) == m.cur /\ sync.reading /\ ~ReadFails(m) /\ sync.again # "none"

\* apps/web/src/app/h/[houseId]/games/[gameId]/board-machine.ts transition readAnswered
ReadArrives(m) ==
  /\ m.type = "getr"
  /\ heard' = IF m.ok THEN Max(heard, m.v) ELSE heard
  /\ net' = IF Rereads(m) THEN (net \ {m}) \cup {GetReq} ELSE net \ {m}
  /\ owed' = IF Rereads(m) \/ (m.cur /\ sync.reading /\ ReadFails(m)) THEN FALSE ELSE owed
  /\ IF ~(m.cur /\ sync.reading)
     THEN IF Machine /\ m.ok /\ m.v > snap.v
          THEN /\ snap' = [v |-> m.v, p |-> m.p]
               /\ cmd' = RetryCleared(TRUE, m.v)
               \* A failed sync is repaired by an earlier read that is as new as everything known,
               \* and so is a background read that follows the failure: it keeps reading, as a fresh
               \* board's poll does, but no longer holds the board back.
               /\ sync' = IF sync.kind = "fresh" THEN sync
                          ELSE IF (sync.kind = "failed" \/ (sync.kind = "stale" /\ sync.bg))
                                  /\ ~Kept(sync.ahead, [v |-> m.v, p |-> m.p]).has
                          THEN [sync EXCEPT !.kind = "fresh", !.ahead = NoAhead]
                          ELSE [sync EXCEPT !.ahead = Kept(sync.ahead, [v |-> m.v, p |-> m.p])]
               /\ UNCHANGED <<canon, drawn>>
          ELSE UNCHANGED <<snap, sync, cmd, canon, drawn>>
     ELSE IF ReadFails(m)
     THEN /\ sync' = [kind |-> "failed", reading |-> FALSE, bg |-> TRUE, ahead |-> sync.ahead,
                       again |-> "none"]
          /\ UNCHANGED <<snap, cmd, canon, drawn>>
     ELSE /\ snap' = IF m.v >= snap.v THEN [v |-> m.v, p |-> m.p] ELSE snap
          /\ cmd' = IF m.v >= snap.v THEN RetryCleared(sync.bg, m.v) ELSE cmd
          /\ sync' = CASE sync.again = "foreground" ->
                           [kind |-> "stale", reading |-> TRUE, bg |-> FALSE, ahead |-> NoAhead,
                            again |-> "none"]
                      [] sync.again = "background" -> Fresh(TRUE)
                      [] OTHER -> Fresh(FALSE)
          /\ canon' = IF Machine THEN canon ELSE [v |-> m.v, p |-> m.p]
          /\ drawn' = IF ~Machine /\ (Variant = "before80fbdd8" \/ cmd.kind # "staged")
                      THEN [kind |-> "live", p |-> m.p] ELSE drawn
  /\ UNCHANGED <<server, accepted, mode, rv, nextCmd, fails, captured>>
  /\ screen' = BoardShown'

ReadAfterAnswer(ahead, s, n) ==
  /\ owed' = FALSE
  /\ IF Machine
     THEN /\ sync' = [kind |-> "stale", reading |-> TRUE, bg |-> FALSE, ahead |-> Kept(ahead, s),
                       again |-> "none"]
          /\ net' = Orphaned(n) \cup {GetReq}
     ELSE IF sync.reading
     THEN /\ sync' = [sync EXCEPT !.kind = "stale"]
          /\ net' = n
     ELSE /\ sync' = [kind |-> "stale", reading |-> TRUE, bg |-> FALSE, ahead |-> NoAhead,
                       again |-> "none"]
          /\ net' = n \cup {GetReq}

\* apps/web/src/app/h/[houseId]/games/[gameId]/board-machine.ts transition moveAnswered
MoveArrives(m) ==
  /\ m.type = "postr"
  /\ heard' = IF m.kind \in {"accepted", "conflict"} THEN Max(heard, m.v) ELSE heard
  /\ LET n == net \ {m}
         board == [has |-> TRUE, v |-> m.v, p |-> m.p]
         newer == m.kind \in {"accepted", "conflict"} /\ m.v > Known
     IN IF cmd.kind # "sending" \/ m.id # cmd.id
        THEN /\ net' = n
             /\ UNCHANGED <<snap, sync, cmd, owed, canon, captured, drawn>>
        ELSE IF Machine
        THEN CASE m.kind = "accepted" /\ newer /\ mode = "correspondence" ->
                    /\ snap' = [v |-> m.v, p |-> m.p] /\ cmd' = NoCommand
                    /\ ReadAfterAnswer(sync.ahead, [v |-> m.v, p |-> m.p], n)
                    /\ UNCHANGED <<canon, captured, drawn>>
               [] newer ->
                    /\ cmd' = NoCommand /\ ReadAfterAnswer(board, snap, n)
                    /\ UNCHANGED <<snap, canon, captured, drawn>>
               [] m.kind \in {"accepted", "conflict", "flag", "taken"} ->
                    /\ cmd' = NoCommand /\ ReadAfterAnswer(sync.ahead, snap, n)
                    /\ UNCHANGED <<snap, canon, captured, drawn>>
               [] m.kind = "timeout" ->
                    /\ cmd' = RetryAfterFailure
                    /\ ReadAfterAnswer(sync.ahead, snap, n)
                    /\ UNCHANGED <<snap, canon, captured, drawn>>
               [] m.kind = "rejected" ->
                    /\ cmd' = NoCommand /\ net' = n
                    /\ UNCHANGED <<snap, sync, owed, canon, captured, drawn>>
               [] OTHER ->
                    \* The unsent Move is already in the snapshot when a read that was out
                    \* before the send landed it, so there is nothing left to retry.
                    /\ cmd' = RetryAfterFailure
                    /\ net' = n
                    /\ UNCHANGED <<snap, sync, owed, canon, captured, drawn>>
        ELSE CASE m.kind \in {"accepted", "conflict"} ->
                    /\ canon' = [v |-> m.v, p |-> m.p]
                    /\ snap' = IF mode = "correspondence" THEN [v |-> m.v, p |-> m.p] ELSE snap
                    /\ drawn' = [kind |-> "live", p |-> m.p]
                    /\ cmd' = NoCommand /\ ReadAfterAnswer(NoAhead, snap, n)
                    /\ UNCHANGED captured
               [] m.kind = "flag" ->
                    /\ drawn' = [kind |-> "live", p |-> captured.p]
                    /\ cmd' = NoCommand /\ ReadAfterAnswer(NoAhead, snap, n)
                    /\ UNCHANGED <<snap, canon, captured>>
               [] m.kind = "rejected" ->
                    /\ drawn' = [kind |-> "live", p |-> captured.p]
                    /\ cmd' = NoCommand /\ net' = n
                    /\ UNCHANGED <<snap, sync, owed, canon, captured>>
               [] OTHER ->
                    /\ drawn' = [kind |-> "live", p |-> captured.p]
                    /\ cmd' = [cmd EXCEPT !.kind = "retryable"] /\ net' = n
                    /\ UNCHANGED <<snap, sync, owed, canon, captured>>
  /\ UNCHANGED <<server, accepted, mode, rv, nextCmd, fails>>
  /\ screen' = BoardShown'

ServerAnswers == \E m \in net : ServerAnswersRead(m) \/ ServerAnswersMove(m)
Delivery == \E m \in net : ReadArrives(m) \/ MoveArrives(m)

Next ==
  \/ Commit \/ DismissRetry \/ Undo \/ UndoTimerFires \/ PageHides \/ Retry
  \/ Reconcile(TRUE) \/ Reconcile(FALSE) \/ RefreshPressed \/ StepBack \/ BackToGame
  \/ ServerBumps \/ ServerMoves \/ ServerAnswers \/ Delivery
  \/ \E m \in net : NetworkFails(m)

Spec == Init /\ [][Next]_vars

FairSpec ==
  /\ Spec
  /\ WF_core(UndoTimerFires)
  /\ WF_core(Reconcile(TRUE))
  /\ WF_core(\E m \in net : ServerAnswersRead(m))
  /\ WF_core(\E m \in net : ServerAnswersMove(m))
  /\ WF_core(\E m \in net : ReadArrives(m))
  /\ WF_core(\E m \in net : MoveArrives(m))

StagedMoveStaysShown ==
  Pending /\ ~Reviewing /\ cmd.base = LiveBoard.p
    => screen = [kind |-> "preview", p |-> cmd.base + 1]

IdleBoardShowsNewest ==
  ~Pending /\ ~Reviewing => screen = [kind |-> "live", p |-> LiveBoard.p]

NoAnswerDropped == Known >= heard

NoBoardFromNowhere == Known <= server.v /\ LiveBoard.p <= server.p

DotFollowsBoard == Dot = Side(screen.p)

OneCurrentRead ==
  LET current == {m \in net : IsRead(m) /\ m.cur}
  IN Cardinality(current) <= 1 /\ (sync.reading <=> current # {})

FreshHasNoAhead == sync.kind = "fresh" => ~sync.ahead.has

AgainOnlyWhileReading ==
  /\ sync.again # "none" => sync.reading
  /\ sync.again = "foreground" => sync.kind = "stale"

\* An event, focus or poll that finds a read out is not dropped: it leaves the board a read that
\* starts after it, so the board does not wait for the next poll to see a Move the read missed.
EventNotDropped == owed => sync.reading

\* Try again is never offered for a ply another Move already holds, so it cannot send a Move the
\* server will refuse.
NoRetryAtTakenPly == cmd.kind = "retryable" => snap.p <= cmd.base

MoveNotLost ==
  [][Pending /\ cmd' # cmd =>
       \/ cmd.kind = "staged" /\ cmd'.kind = "sending" /\ cmd'.id = cmd.id
       \/ cmd.kind = "staged" /\ Undo
       \/ cmd.kind = "sending" /\ \E m \in net : m.type = "postr" /\ m.id = cmd.id /\ m \notin net']_vars

\* A Refresh press during a read asks for one more read, so presses that never stop keep the board
\* from settling. A reader presses finitely often.
Settles ==
  <>[][~RefreshPressed]_vars => []<>(sync.kind = "fresh" /\ snap = server /\ ~Pending)
====
