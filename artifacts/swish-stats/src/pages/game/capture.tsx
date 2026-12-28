import { clockAfter, parseClock } from "@/lib/game-clock";
import { DIRECTORY_AVAILABLE, localApi, splitName } from "@/lib/directory";
import { PlayerSearchDialog } from "@/components/directory-search";
import { onCourtAtTime } from "@/lib/local-store";
import { useState, useEffect, useRef } from "react";
import { useRoute, Link, useLocation, useSearch } from "wouter";
import { 
  useGetGame, 
  useListTeams, 
  useListGamePlayers,
  useListPlayByPlay,
  useGetBoxScore,
  useGetPossessions,
  useRecordStatEvent,
  useSubstitutePlayers,
  useDeleteStatEvent,
  useUpdateStatEvent,
  useUpdateClock,
  useUpdateGame,
  useListStatEvents,
  getGetGameQueryKey,
  getListTeamsQueryKey,
  getListGamePlayersQueryKey,
  getListPlayByPlayQueryKey,
  getGetBoxScoreQueryKey,
  getGetPossessionsQueryKey,
  getListStatEventsQueryKey,
  getListGamesQueryKey,
  PlayByPlayEntry,
  StatEventType
} from "@workspace/api-client-react";
import { Loader2, Plus, Play, Pause, Undo2, ArrowLeft, ArrowRight, ArrowLeftRight, BarChart2, ListOrdered, Pencil, Trash2, Home, X, Flag, FlagOff, ShieldAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { AppMenu } from "@/components/app-menu";
import { BrandMark } from "@/components/brand";
import { LocalModeBadge } from "@/components/local-mode-badge";
import { LOCAL_MODE_ENABLED } from "@/lib/local-mode";
import { loadSettings } from "@/lib/app-settings";
import { toast } from "sonner";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter, DialogDescription } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ShotCourt, FullCourt, type CourtShot, type FullCourtShot } from "@/components/shot-court";
import {
  attacksLeft, classifyShot, classifyStored, distanceMetres, distanceMetresStored, fullToStored,
  halfPointFor, halfPointToStored, storedToFull,
  type CourtPoint, type FullPoint, type ShotZoneKey, type StoredShot,
} from "@/lib/shot-geometry";
import { teamTextColor, appSurface } from "@/lib/team-colors";
import {
  SHOT_TAGS_2PT, SHOT_TAGS_2PT_COMMON, SHOT_TAGS_3PT, TURNOVER_TYPES, arrowTeam, canBeStolen, gameRules, inGameOrder, periodLabel as gamePeriodLabel, playerFouls, teamFouls, timeoutsLeft,
  type GameEvent, type PlayerFouls,
} from "@/lib/game-state";

// Field-goal make/miss event types — the only ones a shot zone applies to.
const FG_SHOT_TYPES = new Set<StatEventType>(['2ptm', '2pta', '3ptm', '3pta']);

// Point value a given FG stat button represents, or null for non-FG stats.
// Shots and free throws can be given to the team until someone knows who took them.
function canGoToTeam(type: string): boolean {
  return ['2ptm', '2pta', '3ptm', '3pta', 'ftm', 'fta'].includes(type);
}
function fgShotValue(type: StatEventType): 2 | 3 | null {
  if (type === '2ptm' || type === '2pta') return 2;
  if (type === '3ptm' || type === '3pta') return 3;
  return null;
}

// The tags that make sense for a shot worth this much: a three isn't a layup.
function shotTagsFor(type: StatEventType, tags: string[]): string[] {
  const options = fgShotValue(type) === 2 ? SHOT_TAGS_2PT : SHOT_TAGS_3PT;
  return tags.filter(t => t === 'fastbreak' || options.some(([k]) => k === t));
}

// A shot the scorer has started in Pro. It completes as soon as both a result
// and a shooter are known, in whichever order the scorer gives them.
type PendingShot = {
  // Where it was taken: a real floor position (full court), a spot on the
  // half-court diagram (which basket depends on the shooter's team), or null
  // when recorded without a location.
  tap: { kind: 'full'; stored: StoredShot } | { kind: 'half'; point: CourtPoint } | null;
  // Full court: the team attacking the basket that was tapped (or the team of
  // a player picked first). Only that team can be the shooter.
  teamId: number | null;
  value: 2 | 3;
  zone: ShotZoneKey | null;
  label: string;
  metres: number | null;
  made: boolean | null;
  // Fouled on the shot and it didn't go in: free throws, and no attempt counted.
  fouled?: boolean;
  // Optional detail: "layup", "dunk", "floater", "fastbreak"...
  tags?: string[];
};

// What usually comes next. `teamId` is always the team whose player the
// scorer is being asked to tap. A prompt never blocks — any other action
// simply dismisses it.
type Missed = { id: number; value: 2 | 3 };
type FollowUp =
  // Assist after a make (the shooter's team); rebound after a miss (teamId = the shooting team).
  | { kind: 'assist' | 'rebound'; teamId: number; shooterId: number | null; blocked?: boolean; andOneTaken?: boolean;
      // The shot whose type is still to be said. Tapping a player answers the assist / rebound and skips it.
      askType?: { shotId: number; tags: string[] };
      // The miss this rebound follows, in case the shooter turns out to have been fouled on it.
      missed?: Missed }
  // Who blocked it (the defending team), then back to the rebound.
  | { kind: 'block'; teamId: number; shotTeamId: number; shooterId: number | null; missed?: Missed }
  // A block with no missed shot recorded first: whose shot it was (teamId = the
  // shooting team). `miss` is a miss just recorded that it may already be.
  | { kind: 'blockedShot'; teamId: number; blockId: number; value: 2 | 3; miss: { shooterId: number | null; rebounded: boolean } | null }
  // After a turnover: who stole it. After a steal: who lost it.
  | { kind: 'steal' | 'turnover'; teamId: number }
  // After a foul: who was fouled, and how many free throws they get.
  | { kind: 'fouled'; teamId: number; fts: number; recordFd: boolean; noRebound: boolean }
  // A non-shooting foul by a team in the penalty: is it 2 free throws? teamId =
  // the fouled team; playerId once known; recordFd = their "drew foul" isn't in yet.
  | { kind: 'penalty'; teamId: number; playerId: number | null; recordFd: boolean }
  // After the first player of a double foul: who the other one was (teamId = the team to tap).
  | { kind: 'double'; teamId: number; firstPlayerId: number }
  // After "foul drawn": who committed it (teamId = the fouling team). The free
  // throws go to the player who was fouled.
  // `then` is what to ask once the free throws are done (the assist, for an and-one).
  | { kind: 'fouler'; teamId: number; choice: FoulChoice; victimTeamId: number; victimPlayerId: number; fts: number; then?: FollowUp };

// A trip to the line. total 0 = still asking how many shots.
type FtSeq = { teamId: number; playerId: number; total: number; index: number; noRebound: boolean; then?: FollowUp };

type FoulChoice = 'personal' | 'penalty' | 'double' | 'shooting2' | 'shooting3' | 'and1' | 'offensive' | 'technical' | 'unsportsmanlike' | 'disqualifying' | 'coach' | 'bench';

type ShotEvent = { id: number; eventType: string; teamId: number | null; period: number; shotX?: number | null; shotY?: number | null; shotZone?: string | null };

export default function GameCapture() {
  const [, params] = useRoute("/game/:gameId");
  const gameId = Number(params?.gameId);
  const queryClient = useQueryClient();
  const [, setLocation] = useLocation();
  const search = useSearch();
  const leagueQuery = new URLSearchParams(search).get("league");

  const [selectedPlayerId, setSelectedPlayerId] = useState<number | null>(null);
  const [selectedTeamId, setSelectedTeamId] = useState<number | null>(null);
  const [pendingShot, setPendingShot] = useState<PendingShot | null>(null);
  // "1PT" was tapped: waiting for the team or player it belongs to.
  const [onePoint, setOnePoint] = useState(false);
  const [followUp, setFollowUp] = useState<FollowUp | null>(null);
  // Full-court Pro tucks the play-by-play into a slide-in panel.
  const [playsOpen, setPlaysOpen] = useState(false);
  const [isRunning, setIsRunning] = useState(false);
  const [localClock, setLocalClock] = useState(0);
  const [ftSeq, setFtSeq] = useState<FtSeq | null>(null);
  // drawn = the prompt is about the player who was FOULED (FOUL DRAWN); otherwise about the one who fouled.
  // "Add a missed play": a play (or sub) added at a past game time. It never touches the live clock.
  const [addPlay, setAddPlay] = useState<{ type: string; teamId: number | null; playerId: number | null; inPlayerId: number | null; period: number; clock: string;
    // A shot's type, and whether it goes to the team because nobody saw who took it.
    tags: string[]; teamShot: boolean } | null>(null);
  const [addingPlay, setAddingPlay] = useState(false);
  // "Add a player": someone missed off the roster, added to the bench while the game is on.
  const [addRoster, setAddRoster] = useState<{ teamId: number } | null>(null);
  const [rosterForm, setRosterForm] = useState<{ jersey: string; first: string; last: string; sitePlayerId: string | null; photo: string | null; position: string | null }>({ jersey: '', first: '', last: '', sitePlayerId: null, photo: null, position: null });
  const [findOnSwish, setFindOnSwish] = useState(false);
  const [savingRoster, setSavingRoster] = useState(false);
  const [foulDialog, setFoulDialog] = useState<{ teamId: number; playerId: number | null; drawn?: boolean } | null>(null);
  const [tovDialog, setTovDialog] = useState<{ teamId: number; playerId: number | null; afterSteal?: boolean } | null>(null);
  const [tipDialog, setTipDialog] = useState(false);
  const [endsOpen, setEndsOpen] = useState(false);
  const [attendance, setAttendance] = useState("");
  const [editPbp, setEditPbp] = useState<PlayByPlayEntry | null>(null);
  // Substitution flow: tapping a bench player arms it, then tapping an
  // on-court player on the same team completes the swap.
  const [subMode, setSubMode] = useState<{ teamId: number; benchPlayerId: number } | null>(null);
  const [editForm, setEditForm] = useState<{ eventType: StatEventType; teamId: number | null; playerId: number | null; shotZone: string | null; shotX: number | null; shotY: number | null; period: number; clock: string; tags: string[] }>({ eventType: '2ptm' as StatEventType, teamId: null, playerId: null, shotZone: null, shotX: null, shotY: null, period: 1, clock: '', tags: [] });
  const [finalizeDialogOpen, setFinalizeDialogOpen] = useState(false);
  // Non-blocking prompt shown after a period ends or a timeout is called,
  // listing plays flagged "needs review" in the relevant period so the
  // scorer can double-check them while it's fresh rather than only at
  // finalize time.
  const [reviewPrompt, setReviewPrompt] = useState<{ open: boolean; periodLabel: string; entries: PlayByPlayEntry[] }>({ open: false, periodLabel: '', entries: [] });

  // Data fetching
  const { data: game, isLoading: gameLoading } = useGetGame(gameId, { query: { enabled: !!gameId, queryKey: getGetGameQueryKey(gameId) } });
  const { data: teams, isLoading: teamsLoading } = useListTeams(gameId, { query: { enabled: !!gameId, queryKey: getListTeamsQueryKey(gameId) } });
  const { data: players, isLoading: playersLoading } = useListGamePlayers(gameId, { query: { enabled: !!gameId, queryKey: getListGamePlayersQueryKey(gameId) } });
  const { data: pbp } = useListPlayByPlay(gameId, { query: { enabled: !!gameId, queryKey: getListPlayByPlayQueryKey(gameId) } });
  const { data: boxScore } = useGetBoxScore(gameId, { query: { enabled: !!gameId, queryKey: getGetBoxScoreQueryKey(gameId) } });
  const { data: possessions } = useGetPossessions(gameId, { query: { enabled: !!gameId, queryKey: getGetPossessionsQueryKey(gameId) } });
  const { data: statEvents } = useListStatEvents(gameId, { query: { enabled: !!gameId, queryKey: getListStatEventsQueryKey(gameId) } });

  const effectiveLeagueId =
    leagueQuery ?? (game?.leagueId != null ? String(game.leagueId) : null);
  const homeHref = effectiveLeagueId
    ? `/leagues/${effectiveLeagueId}`
    : "/leagues";

  // The Swish competition this game's league publishes to (for the player search).
  const { data: leagueLink } = useQuery({
    queryKey: ["league-site-link", effectiveLeagueId],
    queryFn: () => localApi<{ siteLeagueId?: string | null }>(`/api/leagues/${effectiveLeagueId}`, "GET"),
    enabled: !!effectiveLeagueId,
  });

  // Mutations
  const recordStat = useRecordStatEvent();
  const substitutePlayers = useSubstitutePlayers();
  const deleteStat = useDeleteStatEvent();
  const updateStat = useUpdateStatEvent();
  const updateClock = useUpdateClock();
  const updateGame = useUpdateGame();

  const homeTeam = teams?.find(t => t.isHome);
  const awayTeam = teams?.find(t => !t.isHome);

  // The clock on this screen is the scorer's own: it is copied from the game
  // once, when the game loads, and never again from the saved game. (It used
  // to be copied back every time the clock stopped, and the saved value is only
  // refreshed every few seconds, so stopping snapped the clock back to where it
  // had started.) Period changes set it explicitly where they happen.
  const clockLoadedFor = useRef<number | null>(null);
  useEffect(() => {
    if (!game || isRunning) return;
    if (clockLoadedFor.current !== game.id) {
      clockLoadedFor.current = game.id;
      setLocalClock(game.clockSeconds);
    }
  }, [game?.id, game?.clockSeconds, isRunning]);

  // Timer. While running, the time is worked out from when the clock started
  // (see lib/game-clock.ts), so it neither drifts nor stalls in a background tab.
  const lastSyncRef = useRef<number>(Date.now());
  const transitioningRef = useRef<boolean>(false);
  // Only a running → paused transition should write the clock back. Without
  // this, the first render (localClock still 0, game just loaded) wrote 0
  // over the saved clock every time the capture screen was opened.
  const wasRunningRef = useRef<boolean>(false);
  const runRef = useRef<{ startedAt: number; from: number } | null>(null);
  const localClockRef = useRef(localClock);
  localClockRef.current = localClock;
  const gameRef = useRef(game);
  gameRef.current = game;
  /** The clock right now, to the second, even between timer ticks. */
  const nowClock = () => (runRef.current ? clockAfter(runRef.current.from, runRef.current.startedAt, Date.now()) : localClockRef.current);

  useEffect(() => {
    if (isRunning) {
      wasRunningRef.current = true;
      runRef.current = { startedAt: Date.now(), from: localClockRef.current };
      const timer = setInterval(() => {
        const next = nowClock();
        setLocalClock(next);
        // Save every 5 seconds
        if (Date.now() - lastSyncRef.current > 5000 && !transitioningRef.current) {
          updateClock.mutate({ gameId, data: { clockSeconds: next, currentPeriod: gameRef.current?.currentPeriod } });
          lastSyncRef.current = Date.now();
        }
        if (next === 0) setIsRunning(false); // the horn: a period clock stops at zero
      }, 250);
      return () => {
        clearInterval(timer);
        // Settle on the exact time the clock was stopped at.
        const stoppedAt = nowClock();
        runRef.current = null;
        localClockRef.current = stoppedAt;
        setLocalClock(stoppedAt);
      };
    }
    // Final save on pause, unless we're in the middle of a period transition
    // (handleEndPeriod issues its own authoritative clock + period write).
    if (wasRunningRef.current && !transitioningRef.current) {
      updateClock.mutate({ gameId, data: { clockSeconds: localClockRef.current, currentPeriod: gameRef.current?.currentPeriod } });
    }
    wasRunningRef.current = false;
    return undefined;
  }, [isRunning, gameId]);

  // Type the clock in (the scorer reads it off the scoreboard or the video).
  const [editingClock, setEditingClock] = useState(false);
  const setClockTo = (seconds: number) => {
    runRef.current = null;
    localClockRef.current = seconds;
    setLocalClock(seconds);
    updateClock.mutate({ gameId, data: { clockSeconds: seconds, currentPeriod: gameRef.current?.currentPeriod } });
    lastSyncRef.current = Date.now();
  };
  const clockEditCancelled = useRef(false);
  const startEditingClock = () => {
    setIsRunning(false); // stop it first; the typed time is where it resumes from
    clockEditCancelled.current = false;
    setEditingClock(true);
  };
  const finishEditingClock = (text: string, cancel = false) => {
    if (clockEditCancelled.current) return;
    clockEditCancelled.current = true; // one result per edit, whichever of Enter / blur comes first
    if (!cancel) {
      const sec = parseClock(text);
      if (sec != null && sec !== localClockRef.current) setClockTo(sec);
      else if (sec == null && text.trim() !== '') toast.error("Enter the clock as minutes:seconds, e.g. 7:42");
    }
    setEditingClock(false);
  };

  // Before the first play of a full-court game, check the teams are shown
  // attacking the right baskets — every shot location depends on it.
  const endsKey = `swish-stats:ends:${gameId}`;
  useEffect(() => {
    if (!game || !statEvents || game.status === 'final') return;
    if (game.captureMode === 'simple' || loadSettings().courtView !== 'full') return;
    if (statEvents.length === 0 && !window.localStorage.getItem(endsKey)) setEndsOpen(true);
  }, [game?.id, game?.status, game?.captureMode, statEvents?.length, endsKey]);

  // Keyboard: space starts/stops the clock, Ctrl/Cmd+Z undoes the last play.
  const undoRef = useRef<() => void>(() => {});
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable)) return;
      if (document.querySelector('[role="dialog"]')) return;
      if (e.code === 'Space') { e.preventDefault(); setIsRunning(r => !r); }
      else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); undoRef.current(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  if (gameLoading || teamsLoading || playersLoading) {
    return <div className="min-h-[100dvh] flex items-center justify-center bg-background"><Loader2 className="w-8 h-8 animate-spin text-muted-foreground" /></div>;
  }

  if (!game || !homeTeam || !awayTeam || !players) return null;

  if (game.status === 'final') {
    return (
      <div className="min-h-[100dvh] flex items-center justify-center bg-background text-foreground">
        <div className="text-center space-y-6 p-8 max-w-sm">
          <div className="flex justify-center"><BrandMark className="h-16" /></div>
          <div>
            <p className="sa-eyebrow mb-2">Final</p>
            <h1 className="text-4xl font-bold mb-2">Game finalized</h1>
            <p className="text-muted-foreground text-sm">This game has already been finalized and is locked for editing.</p>
          </div>
          <div className="flex flex-col gap-3">
            <Link href={`/game/${gameId}/box${effectiveLeagueId ? `?league=${effectiveLeagueId}` : ""}`}>
              <Button className="w-full">
                <BarChart2 className="w-4 h-4 mr-2" /> View Box Score
              </Button>
            </Link>
            <Link href={homeHref}>
              <Button variant="outline" className="w-full border-[hsl(var(--border-strong))] bg-card hover:bg-accent">
                <Home className="w-4 h-4 mr-2" /> Back to League
              </Button>
            </Link>
          </div>
        </div>
      </div>
    );
  }

  // Compute on-court 5 based on starters + substitutions
  const getOnCourtPlayers = (teamId: number) => {
    const teamPlayers = players.filter(p => p.teamId === teamId);
    let onCourtIds = new Set(teamPlayers.filter(p => p.isStarter).map(p => p.id));
    
    // Process sub events in order
    const subs = statEvents?.filter(e => e.teamId === teamId && (e.eventType === 'sub_in' || e.eventType === 'sub_out')) ?? [];
    const subsInOrder = inGameOrder((subs as unknown as GameEvent[])) as unknown as typeof subs;

    for (const sub of subsInOrder) {
      if (sub.playerId) {
        if (sub.eventType === 'sub_in') onCourtIds.add(sub.playerId);
        if (sub.eventType === 'sub_out') onCourtIds.delete(sub.playerId);
      }
    }
    
    return teamPlayers.filter(p => onCourtIds.has(p.id));
  };

  const homeOnCourt = getOnCourtPlayers(homeTeam.id);
  const awayOnCourt = getOnCourtPlayers(awayTeam.id);

  // Bench = active roster players not currently on the court. This is a
  // read-only placeholder for now (see TeamPanel) — no sub-in/sub-out UI yet.
  const getBenchPlayers = (teamId: number, onCourt: { id: number }[]) => {
    const onCourtIds = new Set(onCourt.map(p => p.id));
    return players
      .filter(p => p.teamId === teamId && p.isActive && !onCourtIds.has(p.id))
      .sort((a, b) => Number(a.jerseyNumber) - Number(b.jerseyNumber));
  };

  const homeBench = getBenchPlayers(homeTeam.id, homeOnCourt);
  const awayBench = getBenchPlayers(awayTeam.id, awayOnCourt);

  // Table-crew state, worked out from the plays so far.
  const rules = gameRules(game as unknown as Parameters<typeof gameRules>[0]);
  const evAsc = inGameOrder((statEvents ?? []) as unknown as GameEvent[]);
  const otherTeamId = (id: number) => (id === homeTeam.id ? awayTeam.id : homeTeam.id);
  const abbr = (id: number | null) => (id === homeTeam.id ? homeTeam.abbreviation : awayTeam.abbreviation);
  const playerName = (id: number | null) => {
    const p = players.find(x => x.id === id);
    return p ? `#${p.jerseyNumber} ${p.lastName}` : 'player';
  };
  const foulsByPlayer = new Map<number, PlayerFouls>(players.map(p => [p.id, playerFouls(evAsc, p.id, rules)]));
  const teamFoulCount = (teamId: number) => teamFouls(evAsc, teamId, game.currentPeriod, rules);
  // At the limit, every further foul sends the other team to the line.
  const inPenalty = (teamId: number) => teamFoulCount(teamId) >= rules.bonusAfterTeamFouls;
  const arrowId = arrowTeam(evAsc, homeTeam.id, awayTeam.id);
  // Pro always records LiveStats-level detail (turnover type, every shot's
  // type, fast breaks); Lite only when the Settings switch is on.
  const detail = game.captureMode !== 'simple' || loadSettings().detailPrompts;

  const invalidateData = () => {
    queryClient.invalidateQueries({ queryKey: getListStatEventsQueryKey(gameId) });
    queryClient.invalidateQueries({ queryKey: getListPlayByPlayQueryKey(gameId) });
    queryClient.invalidateQueries({ queryKey: getGetBoxScoreQueryKey(gameId) });
    queryClient.invalidateQueries({ queryKey: getGetPossessionsQueryKey(gameId) });
    queryClient.invalidateQueries({ queryKey: getGetGameQueryKey(gameId) });
  };

  // `extra` overrides the defaults below: free-throw sequence data, a team
  // for team events, the shooter + location for a shot, or qualifier tags.
  // `opts.next` says what to ask for afterwards instead of the usual prompt.
  const handleStat = async (eventType: StatEventType, value: number = 0, ftData?: any, opts?: { next?: FollowUp | null }): Promise<boolean> => {
    if (!(ftData?.teamId ?? selectedTeamId) && !['timeout', 'period_start', 'period_end', 'jump_ball'].includes(eventType)) {
      toast.error("Select a player first");
      return false;
    }

    const isFt = eventType === 'ftm' || eventType === 'fta';
    const isFgShot = FG_SHOT_TYPES.has(eventType);

    try {
      const recorded = await recordStat.mutateAsync({
        gameId,
        data: {
          teamId: selectedTeamId,
          playerId: selectedPlayerId,
          period: game.currentPeriod,
          clockSeconds: nowClock(),
          eventType,
          value,
          shotZone: null,
          ...ftData
        }
      });
      invalidateData();
      if (!isFt) {
        setSelectedPlayerId(null);
        setSelectedTeamId(null);
      }
      if (isFgShot) setPendingShot(null);

      const eventTeamId: number | null = ftData?.teamId ?? selectedTeamId;
      const eventPlayerId: number | null = ftData?.playerId !== undefined ? ftData.playerId : selectedPlayerId;

      // Foul trouble: say so the moment it happens.
      if (eventPlayerId != null && ['pf', 'tf', 'flagrant'].includes(eventType)) {
        const after = playerFouls(
          [...evAsc, { id: -1, teamId: eventTeamId, playerId: eventPlayerId, period: game.currentPeriod, clockSeconds: nowClock(), eventType, qualifiers: ftData?.qualifiers }],
          eventPlayerId, rules);
        if (after.out === 'ejected') toast.error(`${playerName(eventPlayerId)} is ejected — substitute them now`, { duration: 8000 });
        else if (after.out === 'fouls') toast.error(`${playerName(eventPlayerId)} has fouled out (${after.total}) — substitute them now`, { duration: 8000 });
        else if (after.total === rules.foulLimit - 1) toast.warning(`${playerName(eventPlayerId)} is on ${after.total} fouls`);
      }

      // A 2 recorded without a type: ask, ahead of the assist or rebound. It
      // holds the shot itself, so a quick tap can't label the one before.
      const shotTags: string[] = ftData?.qualifiers ?? [];
      const askType = detail && fgShotValue(eventType) === 2 && !shotTags.some(q => q !== 'fastbreak')
        ? { shotId: recorded.statEvent.id, tags: shotTags } : undefined;
      // Offer the natural next step (see FollowUp).
      if (opts?.next !== undefined) setFollowUp(opts.next);
      else if (!loadSettings().followUpPrompts || eventTeamId == null) setFollowUp(null);
      else if (eventType === '2ptm' || eventType === '3ptm') setFollowUp({ kind: 'assist', teamId: eventTeamId, shooterId: eventPlayerId, askType });
      else if (eventType === '2pta' || eventType === '3pta') setFollowUp({ kind: 'rebound', teamId: eventTeamId, shooterId: eventPlayerId, askType,
        missed: { id: recorded.statEvent.id, value: fgShotValue(eventType)! } });
      else if (eventType === 'tov' && eventPlayerId != null && canBeStolen(ftData?.qualifiers)) setFollowUp({ kind: 'steal', teamId: otherTeamId(eventTeamId) });
      else if (eventType === 'stl') setFollowUp({ kind: 'turnover', teamId: otherTeamId(eventTeamId) });
      else if (eventType === 'blk') {
        const shotTeamId = otherTeamId(eventTeamId);
        const recent = evAsc.slice(-4);
        const i = recent.findLastIndex(e => (e.eventType === '2pta' || e.eventType === '3pta') && e.teamId === shotTeamId
          && e.period === game.currentPeriod && e.clockSeconds - nowClock() <= 5);
        const since = i < 0 ? [] : recent.slice(i + 1);
        setFollowUp({ kind: 'blockedShot', teamId: shotTeamId, blockId: recorded.statEvent.id, value: 2,
          miss: i < 0 || since.some(e => e.eventType === 'blk') ? null
            : { shooterId: recent[i].playerId ?? null, rebounded: since.some(e => e.eventType === 'oreb' || e.eventType === 'dreb') } });
      }
      else setFollowUp(null);

      if (eventType === 'timeout') {
        const flaggedThisPeriod = (pbp ?? []).filter(
          p => p.period === game.currentPeriod && p.needsReview,
        );
        if (flaggedThisPeriod.length > 0) {
          setReviewPrompt({ open: true, periodLabel: periodLabel(game.currentPeriod), entries: flaggedThisPeriod });
        }
      }
      return true;
    } catch (e) {
      toast.error("Failed to record stat");
      return false;
    }
  };

  // ---- Fouls: what kind, who was fouled, then the free throws.

  const openFoul = (teamId: number, playerId: number | null) => {
    setIsRunning(false); // a whistle stops the clock
    setFollowUp(null);
    setFoulDialog({ teamId, playerId });
  };

  // FOUL DRAWN: the scorer tapped the player who was fouled. Ask what kind of
  // foul, then who committed it, then the free throws go to the fouled player.
  const openFoulDrawn = (teamId: number, playerId: number) => {
    setIsRunning(false); // a whistle stops the clock
    setFollowUp(null);
    setFoulDialog({ teamId, playerId, drawn: true });
  };

  const recordFoulDrawn = async (choice: FoulChoice) => {
    const f = foulDialog;
    if (!f || f.playerId == null) return;
    setFoulDialog(null);
    const foulerTeam = otherTeamId(f.teamId);
    if (choice === 'double') {
      // Both players are charged; this is the first one.
      await handleStat('pf' as StatEventType, 0, { teamId: f.teamId, playerId: f.playerId, qualifiers: ['double'] },
        { next: { kind: 'double', teamId: foulerTeam, firstPlayerId: f.playerId } });
      return;
    }
    const fts = choice === 'shooting2' ? 2 : choice === 'shooting3' ? 3 : choice === 'and1' ? 1
      : choice === 'penalty' ? 2 : 0; // inbound (personal) and charge: no shots
    await handleStat('fd' as StatEventType, 0, { teamId: f.teamId, playerId: f.playerId },
      { next: { kind: 'fouler', teamId: foulerTeam, choice, victimTeamId: f.teamId, victimPlayerId: f.playerId, fts } });
  };

  // Who committed a foul that was recorded from the fouled player's side.
  const recordFouler = async (f: Extract<FollowUp, { kind: 'fouler' }>, foulerId: number | null) => {
    const who = { teamId: f.teamId, playerId: foulerId };
    if (f.choice === 'offensive') {
      if (await handleStat('pf' as StatEventType, 0, { ...who, qualifiers: ['offensive'] }, { next: null })) {
        await handleStat('tov' as StatEventType, 0, { ...who, qualifiers: ['offensive_foul'] }, { next: null });
      }
    } else if (f.choice === 'shooting2' || f.choice === 'shooting3' || f.choice === 'and1') {
      await handleStat('pf' as StatEventType, 0, { ...who, qualifiers: ['shooting'] }, { next: null });
    } else {
      // Counted before this foul goes in: at the limit already means this one is 2 shots.
      const ask = f.choice === 'personal' && inPenalty(f.teamId);
      await handleStat('pf' as StatEventType, 0, who, { next: ask ? { kind: 'penalty', teamId: f.victimTeamId, playerId: f.victimPlayerId, recordFd: false } : null });
    }
    if (f.fts > 0) setFtSeq({ teamId: f.victimTeamId, playerId: f.victimPlayerId, total: f.fts, index: 1, noRebound: false, then: f.then });
    else if (f.then) setFollowUp(f.then);
  };

  // "In the penalty: 2 free throws?" answered.
  const answerPenalty = async (f: Extract<FollowUp, { kind: 'penalty' }>, yes: boolean) => {
    if (f.playerId == null) {
      setFollowUp({ kind: 'fouled', teamId: f.teamId, fts: yes ? 2 : 0, recordFd: true, noRebound: false });
      return;
    }
    if (f.recordFd) await handleStat('fd' as StatEventType, 0, { teamId: f.teamId, playerId: f.playerId }, { next: null });
    else setFollowUp(null);
    if (yes) setFtSeq({ teamId: f.teamId, playerId: f.playerId, total: 2, index: 1, noRebound: false });
  };

  const recordFoul = async (choice: FoulChoice) => {
    const f = foulDialog;
    if (!f) return;
    if (f.drawn) { await recordFoulDrawn(choice); return; }
    setFoulDialog(null);
    const who = { teamId: f.teamId, playerId: f.playerId };
    const victim = otherTeamId(f.teamId);
    const fouled = (fts: number, recordFd: boolean, noRebound: boolean): FollowUp => ({ kind: 'fouled', teamId: victim, fts, recordFd, noRebound });
    switch (choice) {
      case 'personal':
        // Non-shooting: the ball goes out (sideline or endline inbound). No shots.
        await handleStat('pf' as StatEventType, 0, who, { next: inPenalty(f.teamId) ? { kind: 'penalty', teamId: victim, playerId: null, recordFd: true } : fouled(0, true, false) });
        break;
      case 'penalty':
        // Non-shooting, but the team is in the penalty: two shots.
        await handleStat('pf' as StatEventType, 0, who, { next: fouled(2, true, false) });
        break;
      case 'double':
        // Two opponents foul each other: both are charged, no shots. Record this one, then ask who the other was.
        if (f.playerId != null) {
          await handleStat('pf' as StatEventType, 0, { ...who, qualifiers: ['double'] },
            { next: { kind: 'double', teamId: victim, firstPlayerId: f.playerId } });
        }
        break;
      case 'shooting2': case 'shooting3': case 'and1':
        await handleStat('pf' as StatEventType, 0, { ...who, qualifiers: ['shooting'] },
          { next: fouled(choice === 'shooting3' ? 3 : choice === 'and1' ? 1 : 2, true, false) });
        break;
      case 'offensive':
        // No free throws; the ball goes the other way.
        if (await handleStat('pf' as StatEventType, 0, { ...who, qualifiers: ['offensive'] }, { next: null })) {
          await handleStat('tov' as StatEventType, 0, { ...who, qualifiers: ['offensive_foul'] }, { next: null });
        }
        break;
      case 'technical':
        await handleStat('tf' as StatEventType, 0, who, { next: fouled(1, false, true) });
        break;
      case 'unsportsmanlike': case 'disqualifying':
        await handleStat('flagrant' as StatEventType, 0, { ...who, qualifiers: [choice] }, { next: fouled(2, true, true) });
        break;
      case 'coach': case 'bench':
        await handleStat('tf' as StatEventType, 0, { teamId: f.teamId, playerId: null, qualifiers: [choice] }, { next: fouled(1, false, true) });
        break;
    }
  };

  const handleFreeThrow = async (made: boolean) => {
    const s = ftSeq;
    if (!s || !s.total) return;
    const last = s.index >= s.total;
    // Only the last shot is live: a miss needs a rebound (not after a
    // technical or unsportsmanlike, where the shooting team keeps the ball).
    const next: FollowUp | null = last && !made && !s.noRebound && loadSettings().followUpPrompts
      ? { kind: 'rebound', teamId: s.teamId, shooterId: s.playerId }
      : last && s.then ? s.then : null;
    setFtSeq(last ? null : { ...s, index: s.index + 1 });
    await handleStat((made ? 'ftm' : 'fta') as StatEventType, made ? 1 : 0,
      { teamId: s.teamId, playerId: s.playerId, ftSequenceIndex: s.index, ftSequenceTotal: s.total }, { next });
  };

  const handleTimeout = (teamId: number) => {
    const go = () => { setIsRunning(false); void handleStat('timeout' as StatEventType, 0, { teamId, playerId: null }); };
    if (timeoutsLeft(evAsc, teamId, game.currentPeriod, rules).left > 0) { go(); return; }
    toast.warning(`${abbr(teamId)} have no timeouts left`, { action: { label: 'Record anyway', onClick: go } });
  };

  // afterSteal: the steal is already in, so don't ask for one again.
  const recordTurnover = (teamId: number, playerId: number | null, type?: string, afterSteal = false) => {
    void handleStat('tov' as StatEventType, 0, { teamId, playerId, ...(type ? { qualifiers: [type] } : {}) }, afterSteal ? { next: null } : undefined);
  };
  const handleTeamTurnover = (teamId: number) => {
    if (detail) setTovDialog({ teamId, playerId: null });
    else recordTurnover(teamId, null);
  };

  // Jump ball: the opening tip asks who won it; after that the arrow decides.
  const handleJumpBall = () => {
    setFollowUp(null);
    if (arrowId == null) { setTipDialog(true); return; }
    void handleStat('jump_ball' as StatEventType, 0, { teamId: arrowId, playerId: null }, { next: null });
    toast.info(`Held ball — ${abbr(arrowId)} ball. The arrow now points to ${abbr(otherTeamId(arrowId))}.`);
  };

  const handleStatButtonClick = (eventType: StatEventType | 'reb' | 'ft', value?: number) => {
    if (selectedTeamId == null || selectedPlayerId == null) return;
    if (eventType === 'reb') {
      // A missed shot leaves possession with the shooting team until the
      // rebound, so a board by the team in possession is offensive.
      const possessionTeamId = possessions?.currentPossessionTeamId ?? null;
      handleStat(possessionTeamId != null && possessionTeamId === selectedTeamId ? 'oreb' : 'dreb', value);
      return;
    }
    if (eventType === 'ft') {
      setFollowUp(null);
      setFtSeq({ teamId: selectedTeamId, playerId: selectedPlayerId, total: 0, index: 1, noRebound: false });
      return;
    }
    if (eventType === 'pf') { openFoul(selectedTeamId, selectedPlayerId); return; }
    if (eventType === 'fd') { openFoulDrawn(selectedTeamId, selectedPlayerId); return; }
    if (eventType === 'tov' && detail) { setTovDialog({ teamId: selectedTeamId, playerId: selectedPlayerId }); return; }
    if (eventType === 'blk' && followUp?.kind === 'rebound' && followUp.teamId !== selectedTeamId) {
      // A block on the shot that was just missed: keep asking for the rebound.
      handleStat(eventType, value, undefined, { next: { ...followUp, blocked: true } });
      return;
    }
    handleStat(eventType, value);
  };

  // ---- Pro shots: tap the court, then Made / Missed, then (or first) the shooter.

  // Which basket a team attacks (they swap at half-time).
  const homeLeftFirst = (game as unknown as { homeAttacksLeftFirstHalf?: boolean }).homeAttacksLeftFirstHalf ?? false;
  const teamAttacksLeft = (teamId: number | null, period: number = game.currentPeriod) =>
    attacksLeft({ isHome: teamId === homeTeam.id, period, periodCount: game.periodCount, homeAttacksLeftFirstHalf: homeLeftFirst });
  const leftTeam = teamAttacksLeft(homeTeam.id) ? homeTeam : awayTeam;
  const rightTeam = leftTeam.id === homeTeam.id ? awayTeam : homeTeam;
  const fullCourt = game.captureMode !== 'simple' && loadSettings().courtView === 'full';

  const handleSwapEnds = async () => {
    try {
      await updateGame.mutateAsync({ gameId, data: { homeAttacksLeftFirstHalf: !homeLeftFirst } as never });
      setPendingShot(null);
      invalidateData();
    } catch {
      toast.error("Couldn't swap ends");
    }
  };

  // A full-court tap read for a given team: what it's worth and from where.
  const readFullTap = (stored: StoredShot, teamId: number) => {
    const left = teamAttacksLeft(teamId);
    const call = classifyStored(stored, left);
    return { value: call.value, zone: call.zone, label: call.label, metres: distanceMetresStored(stored, left) };
  };

  const recordShot = (shot: PendingShot, made: boolean, who: { teamId: number; playerId: number | null }) => {
    const left = teamAttacksLeft(who.teamId);
    let value = shot.value;
    let location: Record<string, unknown> = {};
    if (shot.tap?.kind === 'full') {
      const call = classifyStored(shot.tap.stored, left);
      value = call.value;
      location = { ...shot.tap.stored, shotZone: call.zone };
    } else if (shot.tap?.kind === 'half') {
      // The diagram shows one basket; put the shot at the end this team attacks.
      location = { ...halfPointToStored(shot.tap.point, left), shotZone: classifyShot(shot.tap.point).zone };
    }
    const type = `${value}pt${made ? 'm' : 'a'}` as StatEventType;
    // The court tap can change a 2 into a 3 after a shot type was chosen; a three isn't a layup.
    const tags = shotTagsFor(type, shot.tags ?? []);
    void handleStat(type, made ? value : 0, {
      teamId: who.teamId, playerId: who.playerId, ...location,
      ...(tags.length ? { qualifiers: tags } : {}),
      // Nobody saw who took it: don't ask who assisted or what type it was. A miss still has a rebound.
    }, who.playerId == null ? { next: made || !loadSettings().followUpPrompts ? null : { kind: 'rebound', teamId: who.teamId, shooterId: null } } : undefined);
  };

  // Fouled in the act of shooting and it didn't go in: 2 free throws (3 for a
  // three), and FIBA doesn't count the attempt. Next: who fouled, then the shots.
  const recordFouledShot = (value: 2 | 3, teamId: number, playerId: number) => {
    setIsRunning(false); // a whistle stops the clock
    setPendingShot(null);
    void handleStat('fd' as StatEventType, 0, { teamId, playerId },
      { next: { kind: 'fouler', teamId: otherTeamId(teamId), choice: value === 3 ? 'shooting3' : 'shooting2', victimTeamId: teamId, victimPlayerId: playerId, fts: value } });
  };
  // The same, when it was already down as a miss: take the miss off first.
  const missWasFouled = async (missed: Missed, teamId: number, playerId: number) => {
    if (deleteStat.isPending || updateStat.isPending) return;
    setIsRunning(false);
    try {
      await deleteStat.mutateAsync({ statEventId: missed.id });
    } catch {
      toast.error("Couldn't take the miss off");
      return;
    }
    recordFouledShot(missed.value, teamId, playerId);
  };

  // The shot a block stopped: a miss, filed just before the block, then the rebound.
  const recordBlockedShot = (f: Extract<FollowUp, { kind: 'blockedShot' }>, playerId: number | null) => {
    void handleStat(`${f.value}pta` as StatEventType, 0, { teamId: f.teamId, playerId, retro: true, beforeId: f.blockId },
      { next: { kind: 'rebound', teamId: f.teamId, shooterId: playerId, blocked: true } });
  };

  // A rebound nobody secured (out of bounds, a foul on the rebound, the ball
  // wedged...) goes to a team. Offensive if that team took the shot — or,
  // with no prompt showing, if it's the team still in possession.
  const handleTeamRebound = (teamId: number) => {
    const shootingTeamId = followUp?.kind === 'rebound' ? followUp.teamId : (possessions?.currentPossessionTeamId ?? null);
    void handleStat((teamId === shootingTeamId ? 'oreb' : 'dreb') as StatEventType, 0, { teamId, playerId: null }, { next: null });
  };

  // The type of a shot is often only clear once it's gone in, so the buttons
  // stay up for the last shot, through its assist or rebound, until the next one.
  const lastFg = [...evAsc].reverse().find(e => e.period === game.currentPeriod && fgShotValue(e.eventType as StatEventType) != null);
  const lastShot = lastFg ? {
    id: lastFg.id, playerId: lastFg.playerId ?? null, team: lastFg.teamId === homeTeam.id ? homeTeam.abbreviation : awayTeam.abbreviation, value: fgShotValue(lastFg.eventType as StatEventType)!,
    made: lastFg.eventType.endsWith('m'), tags: (lastFg as { qualifiers?: string[] }).qualifiers ?? [],
  } : null;
  // Shots given to the team because nobody saw who took them, still to be assigned.
  const unassignedShots = new Set(evAsc.filter(e => e.playerId == null && canGoToTeam(e.eventType)).map(e => e.id));
  // While the banner is asking, the same buttons aren't shown twice.
  const askingType = (followUp?.kind === 'assist' || followUp?.kind === 'rebound') && !!followUp.askType;
  const tagShot = async (shotId: number, qualifiers: string[]) => {
    if (updateStat.isPending) return;
    try {
      const updated = await updateStat.mutateAsync({ statEventId: shotId, data: { qualifiers } as never });
      // A corrected play gets a new id: keep pointing at the same miss.
      setFollowUp(f => f?.kind === 'rebound' && f.missed?.id === shotId ? { ...f, missed: { ...f.missed, id: updated.id } } : f);
      invalidateData();
    } catch {
      toast.error("Couldn't change the shot type");
    }
  };
  // Most common first and biggest; no pick = jump shot. One type per shot; fast
  // break sits on top of any.
  const shotTypeButtons = (value: 2 | 3, tags: string[], onChange: (tags: string[]) => void, busy = false) => {
    if (value === 3 && !detail) return null;
    const options = value === 2 ? SHOT_TAGS_2PT : SHOT_TAGS_3PT;
    const common = value === 2 ? SHOT_TAGS_2PT_COMMON : options.length;
    const btn = (tag: string, label: string, big: boolean) => {
      const on = tags.includes(tag);
      return (
        <button key={tag} type="button" data-testid={`shot-tag-${tag}`} aria-pressed={on} disabled={busy}
          onClick={() => onChange([...tags.filter(x => x === 'fastbreak'), ...(on ? [] : [tag])])}
          className={`rounded-md border font-semibold ${big ? 'h-8 px-3 text-sm' : 'h-6 px-2 text-[11px]'} ${on ? 'border-primary bg-primary/15 text-primary' : big ? 'border-[hsl(var(--border-strong))] text-foreground hover:bg-accent' : 'border-border text-muted-foreground hover:bg-accent'}`}>
          {label}
        </button>
      );
    };
    return (
      <div className="flex flex-col gap-1 mb-2 shrink-0" data-testid="shot-tags">
        <div className="flex flex-wrap gap-1">{options.slice(0, common).map(([k, l]) => btn(k, l, true))}</div>
        {options.length > common && (
          <div className="flex flex-wrap gap-1">{options.slice(common).map(([k, l]) => btn(k, l, false))}</div>
        )}
      </div>
    );
  };

  const handleFullCourtTap = (point: FullPoint) => {
    setOnePoint(false);
    setFollowUp(null);
    const stored = fullToStored(point);
    // The basket tapped says which team shot — unless a player is already
    // picked, in which case it's theirs (a backcourt heave if it's the far end).
    const teamId = selectedTeamId ?? (stored.shotX <= 50 ? leftTeam.id : rightTeam.id);
    setFtSeq(null);
    setPendingShot(prev => ({ tap: { kind: 'full', stored }, teamId, ...readFullTap(stored, teamId), made: prev?.made ?? null, tags: prev?.tags }));
  };

  const handleCourtTap = (point: CourtPoint) => {
    setOnePoint(false);
    setFollowUp(null);
    const call = classifyShot(point);
    // Re-tapping just moves the spot; keep a result that was already chosen.
    setPendingShot(prev => ({
      tap: { kind: 'half', point }, teamId: null,
      value: call.value, zone: call.zone, label: call.label, metres: distanceMetres(point),
      made: prev?.made ?? null, tags: prev?.tags,
    }));
  };

  // One point with no free-throw sequence: missed at the time, or added by the
  // officials at a break. Between periods it belongs to the one that just ended.
  const recordOnePoint = (teamId: number, playerId: number | null) => {
    setOnePoint(false);
    const atBreak = game.currentPeriod > 1 && !evAsc.some(e => e.period === game.currentPeriod);
    void handleStat('ftm' as StatEventType, 1, {
      teamId, playerId, ...(atBreak ? { period: game.currentPeriod - 1, clockSeconds: 0, retro: true } : {}),
    }, { next: null }).then(ok => {
      if (!ok) return;
      setSelectedPlayerId(null);
      setSelectedTeamId(null);
      // It sits before "End of Q2", so it isn't the last play and Undo won't reach it.
      if (atBreak) toast.success(`1 point to ${teamId === homeTeam.id ? homeTeam.abbreviation : awayTeam.abbreviation} at the end of ${gamePeriodLabel(game.currentPeriod - 1, game.periodCount)}. To change or remove it, open Plays.`, { duration: 7000 });
    });
  };
  const handleOnePoint = () => {
    setFollowUp(null);
    if (selectedPlayerId != null && selectedTeamId != null) recordOnePoint(selectedTeamId, selectedPlayerId);
    else setOnePoint(true);
  };

  const handleShotWithoutLocation = (value: 2 | 3) => {
    setOnePoint(false);
    setFollowUp(null);
    setPendingShot({ tap: null, teamId: null, value, zone: null, label: 'No location', metres: null, made: null });
  };

  // A tap on the full court is a 2 or a 3 depending on which way the shooter attacks.
  const shotValueFor = (shot: PendingShot, teamId: number): 2 | 3 =>
    shot.tap?.kind === 'full' ? readFullTap(shot.tap.stored, teamId).value : shot.value;
  const handleShotResult = (made: boolean, fouled = false) => {
    if (!pendingShot) return;
    if (fouled) {
      if (selectedPlayerId != null && selectedTeamId != null) recordFouledShot(shotValueFor(pendingShot, selectedTeamId), selectedTeamId, selectedPlayerId);
      else { setIsRunning(false); setPendingShot({ ...pendingShot, made: false, fouled: true }); }
      return;
    }
    if (selectedPlayerId != null && selectedTeamId != null) {
      recordShot(pendingShot, made, { teamId: selectedTeamId, playerId: selectedPlayerId });
    } else {
      setPendingShot({ ...pendingShot, made });
    }
  };

  const handlePlayerTap = (teamId: number, playerId: number) => {
    if (subMode && subMode.teamId === teamId) { handleSubstitute(teamId, playerId); return; }
    if (onePoint && !pendingShot) { recordOnePoint(teamId, playerId); return; }
    if (pendingShot && pendingShot.made != null) {
      // The shot was only waiting for its shooter.
      if (pendingShot.teamId != null && pendingShot.teamId !== teamId) {
        const owner = pendingShot.teamId === homeTeam.id ? homeTeam : awayTeam;
        toast.error(`That's ${owner.abbreviation}'s basket — tap a ${owner.abbreviation} player, or swap ends if they're the wrong way round.`);
        return;
      }
      if (pendingShot.fouled) recordFouledShot(shotValueFor(pendingShot, teamId), teamId, playerId);
      else recordShot(pendingShot, pendingShot.made, { teamId, playerId });
      return;
    }
    if (pendingShot?.tap?.kind === 'full' && pendingShot.teamId !== teamId) {
      // Shooter picked after the tap and they attack the other basket: it's
      // their shot, from the backcourt.
      setPendingShot({ ...pendingShot, teamId, ...readFullTap(pendingShot.tap.stored, teamId) });
    }
    if (followUp && !pendingShot && !ftSeq) {
      const f = followUp;
      if (f.kind === 'rebound') {
        // Same team as the shooter = offensive board, otherwise defensive.
        void handleStat((teamId === f.teamId ? 'oreb' : 'dreb') as StatEventType, 0, { teamId, playerId }, { next: null });
        return;
      }
      if (f.kind === 'assist' && teamId === f.teamId && playerId !== f.shooterId) {
        void handleStat('ast' as StatEventType, 0, { teamId, playerId }, { next: null });
        return;
      }
      if (f.kind === 'block' && teamId === f.teamId) {
        void handleStat('blk' as StatEventType, 0, { teamId, playerId },
          { next: { kind: 'rebound', teamId: f.shotTeamId, shooterId: f.shooterId, blocked: true } });
        return;
      }
      if (f.kind === 'blockedShot' && teamId === f.teamId) { recordBlockedShot(f, playerId); return; }
      if (f.kind === 'steal' && teamId === f.teamId) {
        void handleStat('stl' as StatEventType, 0, { teamId, playerId }, { next: null });
        return;
      }
      if (f.kind === 'turnover' && teamId === f.teamId) {
        if (detail) { setFollowUp(null); setTovDialog({ teamId, playerId, afterSteal: true }); }
        else void handleStat('tov' as StatEventType, 0, { teamId, playerId }, { next: null });
        return;
      }
      if (f.kind === 'fouler' && teamId === f.teamId) {
        void recordFouler(f, playerId);
        return;
      }
      // The fouled player tapped before the question is answered: remember them, keep asking.
      // Once their "drew foul" is recorded they can't change here.
      if (f.kind === 'penalty' && teamId === f.teamId) { if (f.recordFd) setFollowUp({ ...f, playerId }); return; }
      if (f.kind === 'double' && teamId === f.teamId) {
        void handleStat('pf' as StatEventType, 0, { teamId, playerId, qualifiers: ['double'] }, { next: null });
        return;
      }
      if (f.kind === 'fouled' && teamId === f.teamId) {
        void (async () => {
          if (f.recordFd) await handleStat('fd' as StatEventType, 0, { teamId, playerId }, { next: null });
          else setFollowUp(null);
          if (f.fts > 0) setFtSeq({ teamId, playerId, total: f.fts, index: 1, noRebound: f.noRebound });
        })();
        return;
      }
      // Anyone else is the scorer moving on: drop the prompt and select the
      // player as usual.
      setFollowUp(null);
    }
    setSelectedPlayerId(playerId);
    setSelectedTeamId(teamId);
  };

  const handleBenchPlayerClick = (teamId: number, benchPlayerId: number) => {
    // Ignore taps while a substitution is in flight so a rapid double-tap
    // can't arm a second player before the first swap's request settles.
    if (substitutePlayers.isPending) return;
    if (subMode && subMode.teamId === teamId && subMode.benchPlayerId === benchPlayerId) {
      setSubMode(null);
      return;
    }
    setSubMode({ teamId, benchPlayerId });
  };

  const handleSubstitute = async (teamId: number, onCourtPlayerId: number) => {
    if (!subMode || subMode.teamId !== teamId) return;
    // Guard against a second tap landing before this request settles and
    // clears subMode — the swap is a single atomic API call either way, but
    // this stops a duplicate request for the same pair from firing.
    if (substitutePlayers.isPending) return;
    const benchPlayerId = subMode.benchPlayerId;
    const outPlayer = players.find(p => p.id === onCourtPlayerId);
    const inPlayer = players.find(p => p.id === benchPlayerId);
    try {
      await substitutePlayers.mutateAsync({
        gameId,
        data: {
          teamId,
          outPlayerId: onCourtPlayerId,
          inPlayerId: benchPlayerId,
          period: game.currentPeriod,
          clockSeconds: nowClock(),
        },
      });
      setSubMode(null);
      invalidateData();
      toast.success(`${inPlayer?.lastName ?? 'Player'} subs in for ${outPlayer?.lastName ?? 'player'}`);
    } catch (err) {
      // Leave subMode armed on failure — the swap did not happen (the API
      // validates and writes both sides in one transaction), so the bench
      // player is still correctly armed and the scorer can retry or cancel.
      const message = err instanceof Error ? err.message : "Failed to substitute";
      toast.error(message);
    }
  };

  const handleUndo = async () => {
    setOnePoint(false);
    setFollowUp(null);
    setFtSeq(null);
    const lastEvent = statEvents?.[0];
    if (!lastEvent) return;
    try {
      await deleteStat.mutateAsync({ statEventId: lastEvent.id });
      invalidateData();
    } catch {
      toast.error("Failed to undo");
    }
  };

  undoRef.current = () => { void handleUndo(); };

  const handleEndPeriod = async () => {
    if (!game) return;
    // Mark that we're transitioning BEFORE pausing the clock so the timer
    // useEffect's pause-sync branch skips its competing write.
    transitioningRef.current = true;
    setIsRunning(false);
    // The last period stays current until the game is finalised, so END can be
    // tapped again; record its end once (the Liverpool game had Q4 ended 3 times).
    const alreadyEnded = evAsc.some(e => e.eventType === 'period_end' && e.period === game.currentPeriod);
    try {
      if (!alreadyEnded) await recordStat.mutateAsync({
        gameId,
        data: {
          teamId: null,
          playerId: null,
          period: game.currentPeriod,
          clockSeconds: 0,
          eventType: 'period_end' as StatEventType,
          value: 0,
        },
      });

      const isLastRegPeriod = game.currentPeriod >= game.periodCount;
      const nextPeriod = game.currentPeriod + 1;
      const nextDurationSec = (isLastRegPeriod ? rules.overtimeDurationMins : game.periodDurationMins) * 60;

      // Regulation (or an overtime) is over and someone is ahead: that's the
      // game. Don't roll on into an overtime nobody is going to play.
      if (isLastRegPeriod && (boxScore?.home.totalPoints ?? 0) !== (boxScore?.away.totalPoints ?? 0)) {
        await updateClock.mutateAsync({ gameId, data: { currentPeriod: game.currentPeriod, clockSeconds: 0 } });
        setLocalClock(0);
        setSelectedPlayerId(null);
        setSelectedTeamId(null);
        setPendingShot(null);
        setFollowUp(null);
        setFtSeq(null);
        invalidateData();
        setPlaysOpen(false);
        setFinalizeDialogOpen(true);
        return;
      }

      await updateClock.mutateAsync({
        gameId,
        data: {
          currentPeriod: nextPeriod,
          clockSeconds: nextDurationSec,
        },
      });

      setLocalClock(nextDurationSec);
      setSelectedPlayerId(null);
      setSelectedTeamId(null);
      setPendingShot(null);
      invalidateData();

      setFollowUp(null);
      setFtSeq(null);
      const label = periodLabel(nextPeriod);
      toast.success(`Period ended — advanced to ${label}`);

      const flaggedThisPeriod = (pbp ?? []).filter(
        p => p.period === game.currentPeriod && p.needsReview,
      );
      if (flaggedThisPeriod.length > 0) {
        setReviewPrompt({ open: true, periodLabel: periodLabel(game.currentPeriod), entries: flaggedThisPeriod });
      }
    } catch {
      toast.error("Failed to end period");
    } finally {
      transitioningRef.current = false;
    }
  };

  const handleStartPeriod = async () => {
    if (!game) return;
    try {
      await recordStat.mutateAsync({
        gameId,
        data: {
          teamId: null,
          playerId: null,
          period: game.currentPeriod,
          clockSeconds: nowClock(),
          eventType: 'period_start' as StatEventType,
          value: 0,
        },
      });
      invalidateData();
      setIsRunning(true);
    } catch {
      toast.error("Failed to start period");
    }
  };

  const openEditPbp = (entry: PlayByPlayEntry) => {
    if (entry.statEventId == null) {
      toast.error("This entry can't be edited");
      return;
    }
    const ev = statEvents?.find(e => e.id === entry.statEventId);
    if (!ev) {
      toast.error("Original event not found");
      return;
    }
    setEditPbp(entry);
    setEditForm({
      eventType: ev.eventType as StatEventType,
      teamId: ev.teamId ?? null,
      playerId: ev.playerId ?? null,
      shotZone: (ev as unknown as ShotEvent).shotZone ?? null,
      shotX: (ev as unknown as ShotEvent).shotX ?? null,
      shotY: (ev as unknown as ShotEvent).shotY ?? null,
      period: ev.period,
      clock: formatClock(ev.clockSeconds),
      tags: (ev as { qualifiers?: string[] }).qualifiers ?? [],
    });
  };

  const closeEditPbp = () => {
    setEditPbp(null);
  };

  const handleSaveEdit = async () => {
    if (!editPbp || editPbp.statEventId == null) return;
    // Auto-normalize: structural events should not carry a team/player.
    const structural = new Set<StatEventType>([
      'period_start' as StatEventType,
      'period_end' as StatEventType,
      'jump_ball' as StatEventType,
    ]);
    const isStructural = structural.has(editForm.eventType);
    const isFgShot = FG_SHOT_TYPES.has(editForm.eventType);
    const clockSeconds = parseClock(editForm.clock);
    if (clockSeconds == null) { toast.error("Enter the clock as minutes:seconds, e.g. 7:42"); return; }
    const original = statEvents?.find(e => e.id === editPbp.statEventId);
    try {
      await updateStat.mutateAsync({
        statEventId: editPbp.statEventId,
        data: {
          eventType: editForm.eventType,
          // Only send the time when it was actually changed.
          ...(original && (original.period !== editForm.period || original.clockSeconds !== clockSeconds)
            ? ({ period: editForm.period, clockSeconds } as object) : {}),
          teamId: isStructural ? null : editForm.teamId,
          playerId: isStructural ? null : editForm.playerId,
          // Keep the points in step with the (possibly changed) event type.
          ...(editForm.eventType === '2ptm' ? { value: 2 } : editForm.eventType === '3ptm' ? { value: 3 }
            : editForm.eventType === 'ftm' ? { value: 1 }
            : ['2pta', '3pta', 'fta'].includes(editForm.eventType) ? { value: 0 } : {}),
          ...({
            shotZone: isFgShot ? editForm.shotZone : null,
            shotX: isFgShot ? editForm.shotX : null,
            shotY: isFgShot ? editForm.shotY : null,
            ...(isFgShot ? { qualifiers: shotTagsFor(editForm.eventType, editForm.tags) } : {}),
          } as object),
        },
      });
      invalidateData();
      toast.success("Play updated");
      closeEditPbp();
    } catch (e) {
      toast.error(e instanceof Error && e.message ? e.message : "Failed to update play");
    }
  };

  // ---- Add a player to the roster during the game.

  const rosterTeam = addRoster ? (addRoster.teamId === homeTeam.id ? homeTeam : awayTeam) : null;
  const refreshPlayers = () => queryClient.invalidateQueries({ queryKey: getListGamePlayersQueryKey(gameId) });
  const numberHolder = (teamId: number, jersey: string, exceptId?: number) =>
    (players ?? []).find(p => p.teamId === teamId && p.isActive && p.id !== exceptId && String(p.jerseyNumber).trim() === jersey.trim());
  const closeAddRoster = () => {
    setAddRoster(null);
    setFindOnSwish(false);
    setRosterForm({ jersey: '', first: '', last: '', sitePlayerId: null, photo: null, position: null });
  };
  // A linked player who was left unticked in setup: put them in the game.
  const bringIntoGame = async (p: { id: number; firstName: string; lastName: string; jerseyNumber: string | number; teamId: number }) => {
    const clash = numberHolder(p.teamId, String(p.jerseyNumber), p.id);
    if (clash) { toast.error(`#${p.jerseyNumber} is already worn by ${clash.lastName}. Add them as a new player with their number for this game.`); return; }
    try {
      await localApi(`/api/players/${p.id}`, "PATCH", { isActive: true });
      refreshPlayers();
      toast.success(`${p.firstName} ${p.lastName} is on the bench`);
      closeAddRoster();
    } catch (e) { toast.error(e instanceof Error ? e.message : "Couldn't add the player"); }
  };
  const saveRosterPlayer = async () => {
    if (!rosterTeam) return;
    const f = rosterForm;
    if (!f.jersey.trim()) { toast.error("Enter their shirt number"); return; }
    if (!f.first.trim() && !f.last.trim()) { toast.error("Enter their name"); return; }
    const clash = numberHolder(rosterTeam.id, f.jersey);
    if (clash) { toast.error(`#${f.jersey.trim()} is already worn by ${clash.lastName}. Use a different number.`); return; }
    const already = f.sitePlayerId ? (players ?? []).find(p => p.teamId === rosterTeam.id && (p as unknown as { sitePlayerId?: string | null }).sitePlayerId === f.sitePlayerId) : null;
    if (already && already.isActive) { toast.error(`${already.firstName} ${already.lastName} is already in this game`); return; }
    setSavingRoster(true);
    try {
      if (already) {
        await localApi(`/api/players/${already.id}`, "PATCH", { isActive: true, jerseyNumber: f.jersey.trim() });
      } else {
        await localApi(`/api/teams/${rosterTeam.id}/players`, "POST", {
          jerseyNumber: f.jersey.trim(), firstName: f.first.trim(), lastName: f.last.trim(),
          position: f.position, headshotUrl: f.photo, isStarter: false, isActive: true, sitePlayerId: f.sitePlayerId,
        });
      }
      refreshPlayers();
      toast.success(`${f.first.trim()} ${f.last.trim()} is on the ${rosterTeam.abbreviation} bench`.replace('  ', ' '));
      closeAddRoster();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn't add the player");
    } finally {
      setSavingRoster(false);
    }
  };

  // ---- Add a missed play: placed by its game time, the live game clock is left alone.

  const PLAY_TYPES: [string, string][] = [
    ['sub', 'Substitution'], ['2ptm', '2PT made'], ['2pta', '2PT missed'], ['3ptm', '3PT made'], ['3pta', '3PT missed'],
    ['ftm', 'FT made'], ['fta', 'FT missed'], ['oreb', 'Off. rebound'], ['dreb', 'Def. rebound'], ['ast', 'Assist'],
    ['stl', 'Steal'], ['blk', 'Block'], ['tov', 'Turnover'], ['pf', 'Foul'], ['fd', 'Foul drawn'], ['timeout', 'Timeout'],
  ];
  const openAddPlay = () => {
    setPlaysOpen(false);
    setAddPlay({ type: 'sub', teamId: null, playerId: null, inPlayerId: null, period: game.currentPeriod, clock: formatClock(nowClock()), tags: [], teamShot: false });
  };
  const submitAddPlay = async () => {
    const a = addPlay;
    if (!a) return;
    const clockSeconds = parseClock(a.clock);
    if (clockSeconds == null) { toast.error("Enter the clock as minutes:seconds, e.g. 7:42"); return; }
    if (a.teamId == null) { toast.error("Pick the team"); return; }
    setAddingPlay(true);
    try {
      let warnings: string[] = [];
      if (a.type === 'sub') {
        if (a.playerId == null || a.inPlayerId == null) { toast.error("Pick who comes off and who goes on"); return; }
        const res = await localApi<{ warnings?: string[] }>(`/api/games/${gameId}/substitutions`, 'POST', {
          teamId: a.teamId, outPlayerId: a.playerId, inPlayerId: a.inPlayerId, period: a.period, clockSeconds, retro: true,
        });
        warnings = res.warnings ?? [];
      } else {
        const isShot = fgShotValue(a.type as StatEventType) != null;
        if (a.type !== 'timeout' && a.playerId == null && !(canGoToTeam(a.type) && a.teamShot)) { toast.error("Pick the player"); return; }
        const tags = isShot ? shotTagsFor(a.type as StatEventType, a.tags) : [];
        await localApi(`/api/games/${gameId}/stats`, 'POST', {
          teamId: a.teamId, playerId: a.type === 'timeout' ? null : a.playerId, period: a.period, clockSeconds, eventType: a.type,
          value: a.type === '2ptm' ? 2 : a.type === '3ptm' ? 3 : a.type === 'ftm' ? 1 : 0, retro: true,
          ...(tags.length ? { qualifiers: tags } : {}),
        });
      }
      invalidateData();
      toast.success(`Added at ${gamePeriodLabel(a.period, game.periodCount)} ${formatClock(clockSeconds)}`);
      if (warnings.length) toast.warning(`Check the other subs: ${warnings.slice(0, 3).join('; ')}`, { duration: 12000 });
      setAddPlay(null);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to add the play");
    } finally {
      setAddingPlay(false);
    }
  };

  const handleDeletePbp = async () => {
    if (!editPbp || editPbp.statEventId == null) return;
    try {
      await deleteStat.mutateAsync({ statEventId: editPbp.statEventId });
      invalidateData();
      toast.success("Play deleted");
      closeEditPbp();
    } catch {
      toast.error("Failed to delete play");
    }
  };

  const handleFinalizeGame = async () => {
    setFinalizeDialogOpen(false);
    setIsRunning(false);
    try {
      const crowd = attendance.trim() === "" ? null : Math.max(0, Math.round(Number(attendance)));
      await updateGame.mutateAsync({
        gameId,
        data: { status: 'final', ...(crowd != null && Number.isFinite(crowd) ? { attendance: crowd } : {}) } as never,
      });
      queryClient.invalidateQueries({ queryKey: getGetGameQueryKey(gameId) });
      queryClient.invalidateQueries({ queryKey: getListGamesQueryKey() });
      toast.success("Game finalized!");
      setLocation(`/game/${gameId}/box${effectiveLeagueId ? `?league=${effectiveLeagueId}` : ""}`);
    } catch {
      toast.error("Failed to finalize game. Please try again.");
    }
  };

  const formatClock = (seconds: number) => {
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    return `${m}:${s < 10 ? '0' : ''}${s}`;
  };

  const periodLabel = (period: number) => gamePeriodLabel(period, game.periodCount);

  const handleToggleReview = async (entry: PlayByPlayEntry) => {
    if (entry.statEventId == null) return;
    try {
      await updateStat.mutateAsync({
        statEventId: entry.statEventId,
        data: { needsReview: !entry.needsReview },
      });
      invalidateData();
      toast.success(entry.needsReview ? "Marked as reviewed" : "Flagged for review");
    } catch {
      toast.error("Failed to update flag");
    }
  };

  const activeMode = game.captureMode;

  const complexStats = [
    { type: '2ptm', label: '2PT MAKE', color: 'bg-green-600 hover:bg-green-700', val: 2 },
    { type: '2pta', label: '2PT MISS', color: 'bg-red-600 hover:bg-red-700' },
    { type: '3ptm', label: '3PT MAKE', color: 'bg-green-600 hover:bg-green-700', val: 3 },
    { type: '3pta', label: '3PT MISS', color: 'bg-red-600 hover:bg-red-700' },
    { type: 'ftm', label: 'FT MAKE', color: 'bg-green-700 hover:bg-green-800', val: 1 },
    { type: 'fta', label: 'FT MISS', color: 'bg-red-700 hover:bg-red-800' },
    { type: 'oreb', label: 'O REB', color: 'bg-blue-600 hover:bg-blue-700' },
    { type: 'dreb', label: 'D REB', color: 'bg-indigo-600 hover:bg-indigo-700' },
    { type: 'ast', label: 'ASSIST', color: 'bg-sky-600 hover:bg-sky-700' },
    { type: 'tov', label: 'TOV', color: 'bg-orange-600 hover:bg-orange-700' },
    { type: 'stl', label: 'STEAL', color: 'bg-cyan-600 hover:bg-cyan-700' },
    { type: 'blk', label: 'BLOCK', color: 'bg-teal-600 hover:bg-teal-700' },
    { type: 'pf', label: 'P FOUL', color: 'bg-purple-600 hover:bg-purple-700' },
    { type: 'tf', label: 'T FOUL', color: 'bg-purple-700 hover:bg-purple-800' },
    { type: 'fd', label: 'FOUL DRAWN', color: 'bg-amber-600 hover:bg-amber-700' },
  ];

  // The grid. Free throws and fouls open their own short flows.
  const proButtons = [
    { type: 'ft', label: 'FREE THROWS', color: 'bg-green-700 hover:bg-green-800' },
    { type: 'oreb', label: 'O REB', color: 'bg-blue-600 hover:bg-blue-700' },
    { type: 'dreb', label: 'D REB', color: 'bg-indigo-600 hover:bg-indigo-700' },
    { type: 'ast', label: 'ASSIST', color: 'bg-sky-600 hover:bg-sky-700' },
    { type: 'tov', label: 'TURNOVER', color: 'bg-orange-600 hover:bg-orange-700' },
    { type: 'stl', label: 'STEAL', color: 'bg-cyan-600 hover:bg-cyan-700' },
    { type: 'blk', label: 'BLOCK', color: 'bg-teal-600 hover:bg-teal-700' },
    { type: 'pf', label: 'FOUL', color: 'bg-purple-600 hover:bg-purple-700' },
    { type: 'fd', label: 'FOUL DRAWN', color: 'bg-amber-600 hover:bg-amber-700' },
  ];

  const simpleStats = [
    { type: '2ptm', label: '2PT MAKE', color: 'bg-green-600 hover:bg-green-700', val: 2 },
    { type: '2pta', label: '2PT MISS', color: 'bg-red-600 hover:bg-red-700' },
    { type: '3ptm', label: '3PT MAKE', color: 'bg-green-600 hover:bg-green-700', val: 3 },
    { type: '3pta', label: '3PT MISS', color: 'bg-red-600 hover:bg-red-700' },
    { type: 'ft', label: 'FREE THROWS', color: 'bg-green-700 hover:bg-green-800' },
    { type: 'reb', label: 'REBOUND', color: 'bg-blue-600 hover:bg-blue-700' },
    { type: 'ast', label: 'ASSIST', color: 'bg-sky-600 hover:bg-sky-700' },
    { type: 'tov', label: 'TURNOVER', color: 'bg-orange-600 hover:bg-orange-700' },
    { type: 'stl', label: 'STEAL', color: 'bg-cyan-600 hover:bg-cyan-700' },
    { type: 'blk', label: 'BLOCK', color: 'bg-teal-600 hover:bg-teal-700' },
    { type: 'pf', label: 'FOUL', color: 'bg-purple-600 hover:bg-purple-700' },
    { type: 'fd', label: 'FOUL DRAWN', color: 'bg-amber-600 hover:bg-amber-700' },
  ] as { type: string; label: string; color: string; val?: number }[];

  const isLite = activeMode === 'simple';
  // In Pro, field goals are recorded by tapping the court, so the grid only
  // carries everything else.
  const statButtons: { type: string; label: string; color: string; val?: number }[] = isLite ? simpleStats : proButtons;

  // Shots already recorded, for the court. The newest few are drawn brighter.
  const locatedShots = ((statEvents ?? []) as unknown as ShotEvent[])
    .filter(e => FG_SHOT_TYPES.has(e.eventType as StatEventType) && e.shotX != null && e.shotY != null)
    .map((e, i) => {
      const team = e.teamId === homeTeam.id ? homeTeam : awayTeam;
      return {
        id: e.id,
        stored: { shotX: e.shotX!, shotY: e.shotY! },
        left: teamAttacksLeft(team.id, e.period),
        made: e.eventType.endsWith('m'),
        color: teamTextColor(team.colorPrimary, appSurface()),
        recent: i < 6, // statEvents is newest-first
      };
    });
  const fullShots: FullCourtShot[] = locatedShots.map(s => ({ id: s.id, ...storedToFull(s.stored.shotX, s.stored.shotY), made: s.made, color: s.color, recent: s.recent }));
  const courtShots: CourtShot[] = locatedShots.map(s => ({ id: s.id, ...halfPointFor(s.stored, s.left), made: s.made, color: s.color, recent: s.recent }));
  const endOf = (t: typeof homeTeam) => ({ label: t.abbreviation, color: teamTextColor(t.colorPrimary, appSurface()) });

  const shootingTeam = selectedTeamId === homeTeam.id ? homeTeam : selectedTeamId === awayTeam.id ? awayTeam : null;

  // The prompt banner: the question that follows the last play (who assisted,
  // who got the rebound, who committed the foul, how the free throw went...).
  // It sits across the top of the play area so it can't be missed, says what to
  // tap, and numbers the steps of a foul. Answered by tapping a player or a
  // button, or dismissed.
  const bar = (
    tone: 'sky' | 'green' | 'amber', testId: string, kind: string,
    title: React.ReactNode, hint: React.ReactNode, actions: React.ReactNode, step?: string,
  ) => {
    const look = tone === 'green' ? 'border-green-500/60 bg-green-500/10 text-green-300'
      : tone === 'amber' ? 'border-amber-500/60 bg-amber-500/10 text-amber-300'
      : 'border-sky-500/60 bg-sky-500/10 text-sky-300';
    return (
      <div className={`shrink-0 flex items-center justify-between gap-4 rounded-xl border-2 px-4 py-2.5 ${look}`} data-testid={testId} data-kind={kind} role="status" aria-live="polite">
        <div className="min-w-0">
          {step && <div className="text-[11px] font-bold uppercase tracking-wider opacity-80 mb-0.5">{step}</div>}
          <div className="sa-display font-bold text-2xl leading-none text-foreground">{title}</div>
          <div className="text-sm mt-1 font-medium">{hint}</div>
        </div>
        <div className="flex items-center gap-1.5 shrink-0 flex-wrap justify-end">{actions}</div>
      </div>
    );
  };
  // "Tap the RHK player": the team's abbreviation in its own colour.
  const tapTeam = (teamId: number, what = 'player', midSentence = false) => {
    const t = teamId === homeTeam.id ? homeTeam : awayTeam;
    return <>{midSentence ? 'tap' : 'Tap'} the <span className="font-black" style={{ color: teamTextColor(t.colorPrimary, appSurface()) }}>{t.abbreviation}</span> {what}</>;
  };
  const skip = (label: string) => (
    <Button variant="ghost" size="sm" className="px-3" onClick={() => setFollowUp(null)} data-testid="follow-up-skip">{label}</Button>
  );
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  let followUpBar: React.ReactNode = null;
  if (pendingShot) followUpBar = null;
  else if (ftSeq) {
    followUpBar = ftSeq.total === 0
      ? bar('green', 'ft-bar', 'count', `How many free throws?`, <>{playerName(ftSeq.playerId)} is going to the line. Choose 1, 2 or 3.</>, <>
          {[1, 2, 3].map(n => (
            <Button key={n} size="sm" variant="outline" className="px-4 font-bold" onClick={() => setFtSeq({ ...ftSeq, total: n })} data-testid={`ft-count-${n}`}>{n}</Button>
          ))}
          <Button variant="ghost" size="sm" className="px-2" onClick={() => setFtSeq(null)} title="Cancel"><X className="w-4 h-4" /></Button>
        </>)
      : bar('green', 'ft-bar', 'shot', `Free throw ${ftSeq.index} of ${ftSeq.total}`, <>{playerName(ftSeq.playerId)} shoots. Was it made?</>, <>
          <Button size="sm" className="px-4 font-bold bg-green-600 hover:bg-green-700 text-white" disabled={recordStat.isPending} onClick={() => handleFreeThrow(true)} data-testid="ft-made">MADE</Button>
          <Button size="sm" className="px-4 font-bold bg-red-600 hover:bg-red-700 text-white" disabled={recordStat.isPending} onClick={() => handleFreeThrow(false)} data-testid="ft-missed">MISSED</Button>
          <Button variant="ghost" size="sm" className="px-2" onClick={() => setFtSeq(null)} title="Stop this trip to the line"><X className="w-4 h-4" /></Button>
        </>);
  } else if (followUp) {
    const f = followUp;
    const who = abbr(f.teamId);
    const fouledBtn = f.kind === 'rebound' && f.missed && f.shooterId != null && !f.blocked && (
      <Button variant="outline" size="sm" className="px-3 font-bold border-purple-400/70 text-purple-200 hover:bg-purple-500/20" data-testid="follow-up-fouled"
        disabled={deleteStat.isPending || updateStat.isPending}
        title={`The shooter was fouled: ${f.missed.value} free throws, and the miss doesn't count`}
        onClick={() => void missWasFouled(f.missed!, f.teamId, f.shooterId!)}>
        Fouled on the shot
      </Button>
    );
    if ((f.kind === 'assist' || f.kind === 'rebound') && f.askType) {
      const ask = f.askType;
      const answer = (tag: string | null) => {
        setFollowUp({ ...f, askType: undefined });
        if (tag) void tagShot(ask.shotId, [...ask.tags, tag]);
      };
      const typeBtn = ([tag, label]: readonly [string, string], big: boolean) => (
        <Button key={tag} variant="outline" size="sm" className={big ? 'px-3 font-bold' : 'h-7 px-2 text-xs'} disabled={updateStat.isPending}
          onClick={() => answer(tag === 'jump' ? null : tag)} data-testid={`ask-type-${tag}`}>{label}</Button>
      );
      followUpBar = bar('sky', 'follow-up', 'shot-type', 'What type of shot?',
        f.kind === 'assist' ? <>Or {tapTeam(f.teamId, 'player who assisted', true)}.</> : <>Or tap the player who got the rebound.</>,
        <div className="flex flex-col items-end gap-1.5">
          <div className="flex flex-wrap justify-end gap-1.5">
            {fouledBtn}
            {typeBtn(['jump', 'Jump shot'], true)}
            {SHOT_TAGS_2PT.slice(0, SHOT_TAGS_2PT_COMMON).map(t => typeBtn(t, true))}
          </div>
          <div className="flex flex-wrap justify-end gap-1.5">
            {SHOT_TAGS_2PT.slice(SHOT_TAGS_2PT_COMMON).map(t => typeBtn(t, false))}
          </div>
        </div>);
    } else if (f.kind === 'assist') followUpBar = bar('sky', 'follow-up', f.kind, 'Who assisted?', <>{tapTeam(f.teamId, 'player who passed it')}.{!f.andOneTaken && ' Fouled on the play? Choose And one.'}</>, <>
        {f.shooterId != null && !f.andOneTaken && (
          <Button variant="outline" size="sm" className="px-3 font-bold border-purple-400/70 text-purple-200 hover:bg-purple-500/20" data-testid="follow-up-and1"
            title="The shooter was fouled on the shot and the basket counts: 1 free throw"
            onClick={() => void handleStat('fd' as StatEventType, 0, { teamId: f.teamId, playerId: f.shooterId },
              { next: { kind: 'fouler', teamId: otherTeamId(f.teamId), choice: 'and1', victimTeamId: f.teamId, victimPlayerId: f.shooterId!, fts: 1, then: { ...f, andOneTaken: true } } })}>
            AND ONE
          </Button>
        )}
        {skip('No assist')}
      </>);
    else if (f.kind === 'rebound') followUpBar = bar('sky', 'follow-up', f.kind, 'Who got the rebound?', <>Tap the player who got it, or choose a team rebound.</>, <>
        {fouledBtn}
        {!f.blocked && (
          <Button variant="outline" size="sm" className="px-3" data-testid="follow-up-blocked" title="The shot was blocked — say who by"
            onClick={() => setFollowUp({ kind: 'block', teamId: otherTeamId(f.teamId), shotTeamId: f.teamId, shooterId: f.shooterId, missed: f.missed })}>
            Blocked
          </Button>
        )}
        {[awayTeam, homeTeam].map(t => (
          <Button key={t.id} variant="outline" size="sm" className="px-3" onClick={() => handleTeamRebound(t.id)}
            title={`Nobody secured it — credit ${t.name} with a team rebound`} data-testid={`team-rebound-${t.isHome ? 'home' : 'away'}`}>
            {t.abbreviation} team
          </Button>
        ))}
        {skip('None')}
      </>);
    else if (f.kind === 'block') followUpBar = bar('sky', 'follow-up', f.kind, 'Who blocked it?', <>{tapTeam(f.teamId)}</>,
      <Button variant="ghost" size="sm" className="px-3" onClick={() => setFollowUp({ kind: 'rebound', teamId: f.shotTeamId, shooterId: f.shooterId, blocked: true, missed: f.missed })}>Back</Button>);
    else if (f.kind === 'blockedShot') followUpBar = bar('sky', 'follow-up', f.kind, 'Who got blocked?', <>{tapTeam(f.teamId, 'player who shot it')}. It counts as a missed {f.value}.</>, <>
        {f.miss && (
          <Button variant="outline" size="sm" className="px-3" data-testid="blocked-already-in" title="The missed shot is already recorded"
            onClick={() => setFollowUp(f.miss!.rebounded ? null : { kind: 'rebound', teamId: f.teamId, shooterId: f.miss!.shooterId, blocked: true })}>
            {f.miss.shooterId != null ? `${playerName(f.miss.shooterId)}'s miss` : 'The last miss'}, already in
          </Button>
        )}
        {([2, 3] as const).map(v => (
          <Button key={v} variant="outline" size="sm" aria-pressed={f.value === v} data-testid={`blocked-${v}`}
            className={`px-3 font-bold ${f.value === v ? 'border-primary bg-primary/20 text-foreground' : ''}`}
            onClick={() => setFollowUp({ ...f, value: v })}>{v}PT</Button>
        ))}
        <Button variant="outline" size="sm" className="px-3" data-testid="blocked-team" title="Give the miss to the team and pick the player later in Plays"
          onClick={() => recordBlockedShot(f, null)}>Not sure who</Button>
        {skip('Skip')}
      </>);
    else if (f.kind === 'steal') followUpBar = bar('sky', 'follow-up', f.kind, 'Who stole it?', <>{tapTeam(f.teamId, 'player who took it')}</>, skip('No steal'));
    else if (f.kind === 'turnover') followUpBar = bar('sky', 'follow-up', f.kind, 'Whose turnover?', <>{tapTeam(f.teamId, 'player who lost it')}</>, <>
        <Button variant="outline" size="sm" className="px-3" onClick={() => { if (detail) { setFollowUp(null); setTovDialog({ teamId: f.teamId, playerId: null, afterSteal: true }); } else void handleStat('tov' as StatEventType, 0, { teamId: f.teamId, playerId: null }, { next: null }); }}>{who} team</Button>
        {skip('Skip')}
      </>);
    else if (f.kind === 'fouler') followUpBar = bar('sky', 'follow-up', f.kind,
      'Who committed the foul?',
      <>{tapTeam(f.teamId)}.{' '}
        <span className="opacity-90">
          {f.choice === 'and1' ? <>The basket counts. Then {playerName(f.victimPlayerId)} shoots 1 free throw.</>
            : f.fts > 0 ? <>Then {plural(f.fts, 'free throw')} for {playerName(f.victimPlayerId)}.</>
            : f.choice === 'offensive' ? <>It is also their turnover.</> : <>Then {who === abbr(f.victimTeamId) ? '' : abbr(f.victimTeamId) + ' '}inbound.</>}
        </span>
      </>, <>
        <Button variant="outline" size="sm" className="px-3" data-testid="fouler-team" title="Charge it to the team, not a player"
          onClick={() => void recordFouler(f, null)}>{who} team</Button>
        <Button variant="ghost" size="sm" className="px-3" data-testid="fouler-skip" title="Don't record who fouled"
          onClick={() => { setFollowUp(f.fts === 0 ? (f.then ?? null) : null); if (f.fts > 0) setFtSeq({ teamId: f.victimTeamId, playerId: f.victimPlayerId, total: f.fts, index: 1, noRebound: false, then: f.then }); }}>
          {f.fts > 0 ? 'Just the shots' : 'Skip'}
        </Button>
      </>, `${f.choice === 'and1' ? 'And one' : 'Foul'} · step 2 of ${f.fts > 0 ? 3 : 2}`);
    else if (f.kind === 'penalty') followUpBar = bar('amber', 'follow-up', f.kind, `${abbr(otherTeamId(f.teamId))} in the penalty: 2 free throws?`,
      <>That's team foul {teamFoulCount(otherTeamId(f.teamId))}.{' '}
        {f.playerId != null ? <>{playerName(f.playerId)} was fouled.</> : <>Next: which {who} player was fouled.</>}</>, <>
        <Button size="sm" className="px-4 font-bold bg-green-600 hover:bg-green-700 text-white" disabled={recordStat.isPending} data-testid="penalty-yes"
          onClick={() => void answerPenalty(f, true)}>YES, 2 SHOTS</Button>
        <Button variant="outline" size="sm" className="px-4 font-bold" disabled={recordStat.isPending} data-testid="penalty-no"
          onClick={() => void answerPenalty(f, false)}>No, inbound</Button>
      </>);
    else if (f.kind === 'double') followUpBar = bar('sky', 'follow-up', f.kind,
      'Who else was involved?',
      <>{tapTeam(f.teamId)} in the double foul. Both players get a personal foul. No free throws.</>,
      skip('Just one'), 'Double foul · step 2 of 2');
    else if (f.kind === 'fouled') followUpBar = bar('sky', 'follow-up', f.kind,
      'Who was fouled?',
      <>{tapTeam(f.teamId)}.{' '}
        <span className="opacity-90">{f.fts > 0 ? <>They shoot {plural(f.fts, 'free throw')}.</> : <>Then inbound.</>}</span></>,
      skip(f.fts > 0 ? 'No shots' : 'Skip'), `Foul · step 2 of ${f.fts > 0 ? 3 : 2}`);
  }
  // A shot's result is in and it only needs its shooter.
  const shooterBanner = pendingShot && pendingShot.made != null && !isLite
    ? bar('amber', 'shot-banner', 'shooter',
        pendingShot.fouled ? 'Fouled on the shot — who was shooting?' : `${pendingShot.value}PT ${pendingShot.made ? 'made' : 'missed'} — who took the shot?`,
        pendingShot.fouled ? <>{pendingShot.teamId != null ? tapTeam(pendingShot.teamId, 'shooter') : <>Tap the shooter</>}. They get {pendingShot.value} free throws and the shot doesn't count as a miss.</> : <>{pendingShot.teamId != null ? tapTeam(pendingShot.teamId, 'shooter') : <>Tap the shooter</>}. Not sure? Give it to the team and pick the player later in Plays.</>, <>
          {!pendingShot.fouled && (pendingShot.teamId != null ? [pendingShot.teamId] : [awayTeam.id, homeTeam.id]).map(id => (
            <Button key={id} variant="outline" size="sm" className="px-3 font-bold" data-testid={`shot-team-${id === homeTeam.id ? 'home' : 'away'}`}
              onClick={() => recordShot(pendingShot, pendingShot.made!, { teamId: id, playerId: null })}>
              {id === homeTeam.id ? homeTeam.abbreviation : awayTeam.abbreviation} team
            </Button>
          ))}
          <Button variant="ghost" size="sm" className="px-3" onClick={() => setPendingShot(null)}>Cancel</Button>
        </>)
    : null;
  const onePointBanner = onePoint && !pendingShot
    ? bar('amber', 'one-point-banner', 'one-point', '1PT: who gets the point?',
        <>Tap the player, or give it to the team. You can pick the player later in Plays.</>, <>
          {[awayTeam, homeTeam].map(t => (
            <Button key={t.id} variant="outline" size="sm" className="px-3 font-bold" data-testid={`one-point-${t.isHome ? 'home' : 'away'}`}
              onClick={() => recordOnePoint(t.id, null)}>{t.abbreviation} team</Button>
          ))}
          <Button variant="ghost" size="sm" className="px-3" onClick={() => setOnePoint(false)}>Cancel</Button>
        </>)
    : null;
  const promptBanner = shooterBanner ?? onePointBanner ?? followUpBar;

  // Which team's on-court players are being asked for right now.
  const awaiting = (teamId: number) => {
    if (onePoint && !pendingShot) return true;
    if (pendingShot) return !isLite && pendingShot.made != null && (pendingShot.teamId == null || pendingShot.teamId === teamId);
    if (ftSeq || !followUp || (followUp.kind === 'penalty' && followUp.playerId != null)) return false;
    return followUp.kind === 'rebound' || followUp.teamId === teamId;
  };
  const awaitingAny = awaiting(homeTeam.id) || awaiting(awayTeam.id);
  const panelProps = (team: typeof homeTeam) => ({
    awaitingShooter: awaiting(team.id),
    dimmed: awaitingAny && !awaiting(team.id),
    onTimeout: () => handleTimeout(team.id),
    onBenchTech: () => openFoul(team.id, null),
    onTeamRebound: () => handleTeamRebound(team.id),
    onTeamTurnover: () => handleTeamTurnover(team.id),
    onAddPlayer: () => setAddRoster({ teamId: team.id }),
    fouls: foulsByPlayer,
    foulLimit: rules.foulLimit,
    timeouts: timeoutsLeft(evAsc, team.id, game.currentPeriod, rules).left,
  });

  return (
    <div className="h-[100dvh] flex flex-col bg-background text-foreground overflow-hidden font-sans select-none">
      
      {/* Top Header Scoreboard */}
      <div className="sa-topline shrink-0" />
      <header className="h-16 border-b border-border bg-card flex items-center justify-between px-4 shrink-0">
        <div className="flex items-center w-1/3 gap-3">
          <Link href={homeHref} title="Back to league (does not finalize)" className="shrink-0 hover:opacity-90 transition-opacity">
            <BrandMark className="h-8" />
          </Link>
          <AppMenu triggerClassName="text-muted-foreground hover:text-foreground hover:bg-accent" />
          <div className="text-3xl font-black font-mono tracking-tighter" style={{ color: teamTextColor(awayTeam.colorPrimary, appSurface()) }}>
            {awayTeam.abbreviation}
          </div>
          <div className="text-4xl font-black font-mono tracking-tighter text-foreground">
            {boxScore?.away.totalPoints || 0}
          </div>
          <TeamFoulBadge count={teamFoulCount(awayTeam.id)} penalty={inPenalty(awayTeam.id)} side="away" />
          {possessions?.currentPossessionTeamId === awayTeam.id && <ArrowLeft className="w-5 h-5 text-muted-foreground" />}
        </div>
        
        <div className="flex-1 flex justify-center items-center gap-6">
          <div className="text-center font-mono font-bold">
            <div className="text-xs text-muted-foreground">PERIOD</div>
            <div className="text-xl leading-none text-foreground" data-testid="period-label">{periodLabel(game.currentPeriod)}</div>
          </div>
          {arrowId != null && (
            <div className="text-center font-mono font-bold hidden md:block" title="Alternating possession: who gets the ball at the next held ball or period start" data-testid="possession-arrow">
              <div className="text-xs text-muted-foreground">ARROW</div>
              <div className="text-sm leading-none" style={{ color: teamTextColor((arrowId === homeTeam.id ? homeTeam : awayTeam).colorPrimary, appSurface()) }}>
                {arrowId === awayTeam.id ? '◀ ' : ''}{abbr(arrowId)}{arrowId === homeTeam.id ? ' ▶' : ''}
              </div>
            </div>
          )}
          
          <div className="bg-[#0b0d10] border border-white/10 rounded-xl px-4 py-1 flex items-center gap-4">
            {editingClock ? (
              <input
                autoFocus
                defaultValue={formatClock(localClock)}
                inputMode="numeric"
                aria-label="Set the game clock"
                data-testid="game-clock-input"
                onFocus={e => e.currentTarget.select()}
                onBlur={e => finishEditingClock(e.currentTarget.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter') finishEditingClock(e.currentTarget.value);
                  else if (e.key === 'Escape') finishEditingClock('', true);
                }}
                className="w-28 bg-transparent text-4xl font-bold font-mono text-amber-400 tabular-nums outline-none border-b border-amber-400/60"
              />
            ) : (
              <button type="button" onClick={startEditingClock} title="Tap to type the time shown on the scoreboard or video"
                data-testid="game-clock" className="text-4xl font-bold font-mono text-amber-400 tabular-nums hover:text-amber-300">
                {formatClock(localClock)}
              </button>
            )}
            <Button 
              variant="outline" 
              size="icon" 
              className={`h-10 w-10 ${isRunning ? 'bg-amber-500/20 text-amber-400 border-amber-500/50 hover:bg-amber-500/30' : 'bg-white/10 text-white border-white/15 hover:bg-white/20'}`}
              onClick={() => setIsRunning(!isRunning)}
            >
              {isRunning ? <Pause className="w-5 h-5 fill-current" /> : <Play className="w-5 h-5 fill-current" />}
            </Button>
          </div>
          <LocalModeBadge inline />
        </div>

        <div className="flex items-center justify-end w-1/3 gap-4">
          {possessions?.currentPossessionTeamId === homeTeam.id && <ArrowRight className="w-5 h-5 text-muted-foreground" />}
          <TeamFoulBadge count={teamFoulCount(homeTeam.id)} penalty={inPenalty(homeTeam.id)} side="home" />
          <div className="text-4xl font-black font-mono tracking-tighter text-foreground">
            {boxScore?.home.totalPoints || 0}
          </div>
          <div className="text-3xl font-black font-mono tracking-tighter" style={{ color: teamTextColor(homeTeam.colorPrimary, appSurface()) }}>
            {homeTeam.abbreviation}
          </div>
        </div>
      </header>

      {/* Main Content */}
      <div className="flex-1 flex overflow-hidden">
        
        {/* Play Capture Area */}
        <div className="flex-1 flex flex-col p-4 gap-4 overflow-hidden">
          
          {/* Full-court Pro: the latest plays in a slim strip; the full list slides in */}
          {fullCourt && (
            <div className="h-10 shrink-0 flex items-center gap-2 rounded-xl border border-border bg-card pl-1.5 pr-1.5" data-testid="plays-strip">
              <Button size="sm" variant="ghost" className="h-7 px-2 gap-1.5" onClick={handleUndo} disabled={!statEvents?.length}>
                <Undo2 className="w-4 h-4" /> Undo
              </Button>
              <button type="button" className="flex-1 min-w-0 flex items-center gap-3 text-left text-sm" onClick={() => setPlaysOpen(true)} title="Open the play-by-play">
                {pbp?.[0] ? (
                  <>
                    <span className="truncate text-foreground">{pbp[0].eventText}</span>
                    {pbp[1] && <span className="hidden lg:block truncate text-muted-foreground/70 text-xs">{pbp[1].eventText}</span>}
                  </>
                ) : (
                  <span className="text-muted-foreground">No plays yet</span>
                )}
              </button>
              {/* Game flow lives up here in full-court Pro, so the court gets the height */}
              <div className="flex items-center gap-1 shrink-0">
                <Button size="sm" variant="outline" className="h-7 px-2 text-[11px] font-bold" onClick={handleJumpBall}>JUMP BALL</Button>
                <Button size="sm" variant="outline" className="h-7 px-2 text-[11px] font-bold" onClick={handleEndPeriod}>END PERIOD</Button>
                <Button size="sm" variant="outline" className="h-7 px-2 text-[11px] font-bold" onClick={handleStartPeriod}>START PERIOD</Button>
                <Button size="sm" variant="outline" className="h-7 px-2 text-[11px] font-bold gap-1" onClick={openAddPlay}
                  title="Add a play or sub that was missed, at the time it happened" data-testid="add-missed-play-strip">
                  <Plus className="w-3 h-3" /> ADD PLAY
                </Button>
              </div>
              <Button size="sm" variant="outline" className="h-7 px-2.5 gap-1.5" onClick={() => setPlaysOpen(true)} data-testid="open-plays">
                <ListOrdered className="w-4 h-4" /> Plays
                {(pbp?.length ?? 0) > 0 && <span className="sa-num text-muted-foreground">{pbp!.length}</span>}
                {unassignedShots.size > 0 && (
                  <span className="rounded bg-amber-400 px-1.5 text-[11px] font-bold text-black" data-testid="unassigned-count">{unassignedShots.size} to assign</span>
                )}
              </Button>
            </div>
          )}

          {/* The question to answer next (who assisted / who fouled / free throw ...) */}
          {promptBanner}

          {/* Team Panels + Court */}
          <div className={`flex-1 grid grid-rows-1 gap-3 xl:gap-4 min-h-0 ${
            isLite ? 'grid-cols-2'
            : fullCourt ? 'grid-cols-[minmax(150px,168px)_minmax(0,1fr)_minmax(150px,168px)] xl:grid-cols-[200px_minmax(0,1fr)_200px]'
            : 'grid-cols-[minmax(150px,0.75fr)_minmax(0,1.9fr)_minmax(150px,0.75fr)] xl:grid-cols-[minmax(190px,0.7fr)_minmax(0,1.8fr)_minmax(190px,0.7fr)]'
          }`}>
            {[awayTeam].map(team => (
              <TeamPanel
                key={team.id}
                team={team}
                onCourt={awayOnCourt}
                bench={awayBench}
                selectedPlayerId={selectedPlayerId}
                onSelectPlayer={(id) => handlePlayerTap(team.id, id)}
                {...panelProps(team)}
                subModeBenchPlayerId={subMode && subMode.teamId === team.id ? subMode.benchPlayerId : null}
                onSelectBenchPlayer={(id) => handleBenchPlayerClick(team.id, id)}
                benchBeside={isLite}
              />
            ))}

            {/* Shot court (Pro only) — tap where the shot was taken */}
            {!isLite && (
            <div className="flex flex-col bg-card rounded-xl border border-border shadow-sm p-3 min-h-0" data-testid="shot-panel">
              <div className="flex items-center justify-between gap-2 mb-2 shrink-0 min-h-[24px]">
                {pendingShot ? (
                  <div className="flex items-baseline gap-2 min-w-0">
                    <span className="sa-display font-bold text-xl leading-none text-primary">{pendingShot.value}PT</span>
                    <span className="text-xs font-semibold text-foreground truncate">
                      {pendingShot.teamId != null && `${pendingShot.teamId === homeTeam.id ? homeTeam.abbreviation : awayTeam.abbreviation} · `}{pendingShot.label}
                    </span>
                    {pendingShot.metres != null && (
                      <span className="text-[11px] text-muted-foreground tabular-nums">{pendingShot.metres}m</span>
                    )}
                  </div>
                ) : lastShot ? (
                  <span className="text-xs font-semibold text-foreground truncate" data-testid="last-shot">
                    Last shot: {lastShot.playerId == null ? `${lastShot.team} team` : playerName(lastShot.playerId)}, {lastShot.value}PT {lastShot.made ? 'made' : 'missed'}
                  </span>
                ) : (
                  <span className="sa-eyebrow-muted whitespace-nowrap">Tap the court to record a shot</span>
                )}
                {(pendingShot || lastShot) && detail && !askingType && (() => {
                  const tags = (pendingShot ? pendingShot.tags : lastShot?.tags) ?? [];
                  const on = tags.includes('fastbreak');
                  return (
                    <button type="button" data-testid="shot-tag-fastbreak" disabled={!pendingShot && updateStat.isPending}
                      className={`h-7 px-2.5 rounded-md border text-xs font-bold shrink-0 ${on ? 'border-primary bg-primary/15 text-primary' : 'border-border text-muted-foreground hover:bg-accent'}`}
                      onClick={() => {
                        const next = on ? tags.filter(x => x !== 'fastbreak') : [...tags, 'fastbreak'];
                        if (pendingShot) setPendingShot({ ...pendingShot, tags: next });
                        else if (lastShot) void tagShot(lastShot.id, next);
                      }}>
                      Fast break
                    </button>
                  );
                })()}
                {fullCourt && !pendingShot && (
                  <Button variant="ghost" size="sm" className="h-6 px-2 gap-1 text-[11px] text-muted-foreground shrink-0" onClick={handleSwapEnds}
                    disabled={updateGame.isPending} title="The teams are shown attacking the wrong baskets" data-testid="swap-ends">
                    <ArrowLeftRight className="w-3.5 h-3.5" /> Swap ends
                  </Button>
                )}
              </div>

              {/* Shot type: most common first and biggest; no pick = jump shot. One
                  type per shot; fast break (above) sits on top of any. */}
              {pendingShot ? !pendingShot.fouled && shotTypeButtons(pendingShot.value, pendingShot.tags ?? [], tags => setPendingShot({ ...pendingShot, tags }))
                : lastShot && !askingType && shotTypeButtons(lastShot.value, lastShot.tags, tags => void tagShot(lastShot.id, tags), updateStat.isPending)}

              {fullCourt ? (
                <FullCourt
                  shots={fullShots}
                  pending={pendingShot?.tap?.kind === 'full' ? storedToFull(pendingShot.tap.stored.shotX, pendingShot.tap.stored.shotY) : null}
                  left={endOf(leftTeam)}
                  right={endOf(rightTeam)}
                  onTap={handleFullCourtTap}
                  className="flex-1"
                />
              ) : (
                <ShotCourt
                  shots={courtShots}
                  pending={pendingShot?.tap?.kind === 'half' ? pendingShot.tap.point : null}
                  accentColor={shootingTeam ? teamTextColor(shootingTeam.colorPrimary, appSurface()) : '#f97316'}
                  onTap={handleCourtTap}
                  className="flex-1"
                />
              )}

              {/* Made / Missed — appears once a spot (or a no-location shot) is chosen */}
              <div className="mt-2 shrink-0 h-14">
                {pendingShot ? (
                  pendingShot.made == null ? (
                    <div className="grid grid-cols-[1fr_1fr_1fr_auto] gap-2 h-full">
                      <button type="button" onClick={() => handleShotResult(true)} data-testid="shot-made"
                        className="rounded-[10px] bg-green-600 hover:bg-green-700 text-white sa-display font-bold text-2xl shadow-md active:scale-95 transition-all">
                        MADE
                      </button>
                      <button type="button" onClick={() => handleShotResult(false)} data-testid="shot-missed"
                        className="rounded-[10px] bg-red-600 hover:bg-red-700 text-white sa-display font-bold text-2xl shadow-md active:scale-95 transition-all">
                        MISSED
                      </button>
                      <button type="button" onClick={() => handleShotResult(false, true)} data-testid="shot-fouled"
                        title="Fouled on the shot and it didn't go in: free throws, and the attempt doesn't count"
                        className="rounded-[10px] bg-purple-600 hover:bg-purple-700 text-white sa-display font-bold text-2xl leading-none shadow-md active:scale-95 transition-all">
                        FOULED
                        <span className="block mt-0.5 font-sans text-[11px] font-semibold leading-none">no basket, free throws</span>
                      </button>
                      <Button variant="outline" className="h-full px-3" onClick={() => setPendingShot(null)} title="Cancel this shot">
                        <X className="w-4 h-4" />
                      </Button>
                    </div>
                  ) : (
                    <div className="h-full flex items-center justify-center text-xs text-muted-foreground text-center px-2" data-testid="shot-needs-shooter">
                      Now pick the shooter, as asked above.
                    </div>
                  )
                ) : followUpBar || onePoint ? (
                  <div className="h-full flex items-center justify-center text-xs text-muted-foreground text-center px-2">
                    Answer the question above first.
                  </div>
                ) : (
                  <div className="h-full flex flex-col items-center justify-center gap-1.5 text-xs text-muted-foreground text-center px-2">
                    <span>
                      {selectedPlayerId
                        ? "Tap where the shot was taken — the app works out 2 or 3."
                        : fullCourt
                          ? "Tap the spot: the basket tells the app which team shot."
                          : "Pick the shooter first or after — either order works."}
                    </span>
                    <span className="flex items-center gap-1.5 text-[11px]">
                      Didn't see where?
                      <button type="button" className="px-2 py-0.5 rounded-md border border-border hover:bg-accent font-semibold text-foreground" onClick={handleOnePoint} data-testid="shot-noloc-1">1PT</button>
                      <button type="button" className="px-2 py-0.5 rounded-md border border-border hover:bg-accent font-semibold text-foreground" onClick={() => handleShotWithoutLocation(2)} data-testid="shot-noloc-2">2PT</button>
                      <button type="button" className="px-2 py-0.5 rounded-md border border-border hover:bg-accent font-semibold text-foreground" onClick={() => handleShotWithoutLocation(3)} data-testid="shot-noloc-3">3PT</button>
                    </span>
                  </div>
                )}
              </div>
            </div>
            )}

            {[homeTeam].map(team => (
              <TeamPanel
                key={team.id}
                team={team}
                onCourt={homeOnCourt}
                bench={homeBench}
                selectedPlayerId={selectedPlayerId}
                onSelectPlayer={(id) => handlePlayerTap(team.id, id)}
                {...panelProps(team)}
                subModeBenchPlayerId={subMode && subMode.teamId === team.id ? subMode.benchPlayerId : null}
                onSelectBenchPlayer={(id) => handleBenchPlayerClick(team.id, id)}
                benchBeside={isLite}
              />
            ))}
          </div>

          {/* Stat Buttons Matrix */}
          <div className={`${isLite ? 'h-72 xl:h-80' : fullCourt ? 'h-36 xl:h-40' : 'h-52 xl:h-56'} bg-card rounded-xl border border-border shadow-sm p-4 flex flex-col gap-4 shrink-0`}>
            <div className={`grid gap-2 flex-1 ${isLite ? 'grid-cols-6 xl:gap-3' : 'grid-cols-6'}`}>
              {statButtons.map(btn => {
                const isDisabled = !selectedPlayerId;
                return (
                  <button
                    key={btn.type}
                    disabled={isDisabled}
                    onClick={() => handleStatButtonClick(btn.type as StatEventType | 'reb' | 'ft', btn.val)}
                    className={`rounded-[10px] sa-display font-bold leading-none ${isLite ? 'text-2xl xl:text-3xl' : 'text-xl xl:text-2xl'} text-white transition-all
                      ${btn.color} 
                      ${isDisabled ? 'opacity-20 cursor-not-allowed grayscale' : 'shadow-md active:scale-95'}
                    `}
                  >
                    {btn.label}
                  </button>
                );
              })}
            </div>
            {!fullCourt && <div className="flex gap-2 h-12">
              <Button 
                variant="outline" 
                className="flex-1 bg-card hover:bg-accent border-[hsl(var(--border-strong))] text-foreground font-bold"
                onClick={handleJumpBall}
              >
                JUMP BALL
              </Button>
              <Button 
                variant="outline" 
                className="flex-1 bg-card hover:bg-accent border-[hsl(var(--border-strong))] text-foreground font-bold"
                onClick={handleEndPeriod}
              >
                END PERIOD
              </Button>
              <Button 
                variant="outline" 
                className="flex-1 bg-card hover:bg-accent border-[hsl(var(--border-strong))] text-foreground font-bold"
                onClick={handleStartPeriod}
              >
                START PERIOD
              </Button>
            </div>}
          </div>

        </div>

        {/* Play-by-play: a fixed column, or a slide-in panel when the full court needs the width */}
        {fullCourt && playsOpen && (
          <button type="button" aria-label="Close the play-by-play" className="fixed inset-0 z-30 bg-black/50" onClick={() => setPlaysOpen(false)} />
        )}
        <div
          className={fullCourt
            ? `fixed inset-y-0 right-0 z-40 w-[22rem] max-w-[92vw] bg-card border-l border-border flex flex-col shadow-2xl transition-transform duration-200 ${playsOpen ? 'translate-x-0' : 'translate-x-full'}`
            : "w-64 xl:w-80 bg-card border-l border-border flex flex-col shrink-0"}
          aria-hidden={fullCourt && !playsOpen}
          data-testid="plays-panel"
        >
          <div className="p-4 border-b border-border flex justify-between items-center bg-secondary/60">
            <h2 className="font-bold text-muted-foreground text-sm tracking-wide">PLAY BY PLAY</h2>
            <div className="flex gap-2">
              {fullCourt && (
                <Button size="sm" variant="ghost" className="h-8 px-2" onClick={() => setPlaysOpen(false)} title="Close">
                  <X className="w-4 h-4" />
                </Button>
              )}
              <Button size="sm" variant="outline" className="h-8 bg-card border-[hsl(var(--border-strong))] text-foreground hover:bg-accent" onClick={openAddPlay}
                title="Add a play or sub that was missed, at the time it happened" data-testid="add-missed-play">
                <Plus className="w-4 h-4 mr-1" /> Add play
              </Button>
              <Button size="sm" variant="outline" className="h-8 bg-card border-[hsl(var(--border-strong))] text-foreground hover:bg-accent" onClick={handleUndo}>
                <Undo2 className="w-4 h-4 mr-2" /> Undo
              </Button>
              <Link href={`/game/${gameId}/box`}>
                <Button size="sm" variant="outline" className="h-8 bg-card border-[hsl(var(--border-strong))] text-foreground hover:bg-accent">
                  <BarChart2 className="w-4 h-4" />
                </Button>
              </Link>
            </div>
          </div>
          
          <div className="flex-1 overflow-auto p-2 space-y-1">
            {pbp?.map(entry => {
              const t = entry.teamId ? teams?.find(x => x.id === entry.teamId) : null;
              const editable = entry.statEventId != null;
              return (
                <div
                  key={entry.id}
                  role={editable ? "button" : undefined}
                  tabIndex={editable ? 0 : undefined}
                  onClick={editable ? () => openEditPbp(entry) : undefined}
                  onKeyDown={editable ? (e) => { if (e.key === 'Enter') openEditPbp(entry); } : undefined}
                  className={`w-full text-left text-sm p-3 rounded flex items-start gap-3 border group ${entry.needsReview ? 'bg-amber-50 border-amber-300' : 'bg-secondary/60 border-border'} ${editable ? 'hover:bg-accent hover:border-amber-400 cursor-pointer' : 'opacity-70 cursor-default'}`}
                >
                  <div className="text-xs font-mono text-muted-foreground shrink-0 w-12 text-right pt-0.5">
                    {formatClock(entry.clockSeconds)}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 mb-1">
                      {t && <div className="w-2 h-2 rounded-full ring-1 ring-foreground/25" style={{ backgroundColor: t.colorPrimary }} />}
                      <span className="font-bold font-mono tracking-tighter text-foreground">
                        {entry.awayScore} - {entry.homeScore}
                      </span>
                    </div>
                    <div className="text-muted-foreground leading-tight">
                      {entry.eventText}
                    </div>
                    {entry.statEventId != null && unassignedShots.has(entry.statEventId) && (
                      <span className="mt-1.5 inline-block rounded bg-amber-400 px-1.5 py-0.5 text-xs font-bold text-black" data-testid="assign-shot">Who took it?</span>
                    )}
                  </div>
                  {editable && (
                    <button
                      type="button"
                      title={entry.needsReview ? "Mark as reviewed" : "Flag for review"}
                      onClick={(e) => { e.stopPropagation(); handleToggleReview(entry); }}
                      className={`shrink-0 mt-0.5 p-0.5 rounded ${entry.needsReview ? 'text-amber-600 hover:text-amber-700' : 'text-muted-foreground/60 hover:text-amber-500'}`}
                    >
                      {entry.needsReview ? <Flag className="w-3.5 h-3.5 fill-current" /> : <Flag className="w-3.5 h-3.5" />}
                    </button>
                  )}
                  {editable && (
                    <Pencil className="w-3.5 h-3.5 text-muted-foreground/60 group-hover:text-amber-500 shrink-0 mt-0.5" />
                  )}
                </div>
              );
            })}
          </div>

          <div className="p-4 bg-secondary/60 border-t border-border">
            <Button 
              className="w-full font-bold" 
              onClick={() => {
                const flagged = (pbp ?? []).filter(p => p.needsReview);
                // Outstanding flags always force the confirmation dialog —
                // even if the scorer turned off "confirm before finalize" —
                // so a flagged play is never silently finalized unseen.
                if (loadSettings().confirmBeforeFinalize || flagged.length > 0) {
                  setFinalizeDialogOpen(true);
                } else {
                  handleFinalizeGame();
                }
              }}
              disabled={updateGame.isPending}
            >
              {updateGame.isPending ? (
                <>
                  <Loader2 className="w-4 h-4 mr-2 animate-spin" /> FINALIZING...
                </>
              ) : (
                'FINALIZE GAME'
              )}
            </Button>
          </div>
        </div>
      </div>

      <Dialog open={!!editPbp} onOpenChange={(open) => !open && closeEditPbp()}>
        <DialogContent className="bg-card text-foreground border-border sm:max-w-[480px]">
          <DialogHeader>
            <DialogTitle className="text-2xl font-black uppercase tracking-tighter">
              Edit play
            </DialogTitle>
            <DialogDescription className="text-muted-foreground">
              Correct the event type, team, player, or shot location for this play.
            </DialogDescription>
          </DialogHeader>
          {editPbp && (() => {
            const allEventTypes: StatEventType[] = complexStats.map(s => s.type as StatEventType);
            const eventTypeOptions: { value: StatEventType; label: string }[] = [
              ...allEventTypes.map(t => ({ value: t, label: (complexStats.find(b => b.type === t)?.label ?? t) })),
              { value: 'flagrant' as StatEventType, label: 'FLAGRANT' },
              { value: 'sub_in' as StatEventType, label: 'SUB IN' },
              { value: 'sub_out' as StatEventType, label: 'SUB OUT' },
              { value: 'timeout' as StatEventType, label: 'TIMEOUT' },
              { value: 'jump_ball' as StatEventType, label: 'JUMP BALL' },
              { value: 'period_start' as StatEventType, label: 'PERIOD START' },
              { value: 'period_end' as StatEventType, label: 'PERIOD END' },
            ].filter((opt, i, arr) => arr.findIndex(o => o.value === opt.value) === i);

            const currentTeam = editForm.teamId ? teams?.find(t => t.id === editForm.teamId) : null;
            const eligiblePlayers = editForm.teamId
              ? (players ?? []).filter(p => p.teamId === editForm.teamId)
              : [];
            const isFgShot = FG_SHOT_TYPES.has(editForm.eventType);
            return (
              <div className="space-y-4 mt-2">
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <div className="text-xs font-bold uppercase tracking-wider text-muted-foreground mb-2">Period</div>
                    <Select value={String(editForm.period)} onValueChange={(v) => setEditForm({ ...editForm, period: Number(v) })}>
                      <SelectTrigger className="bg-card border-[hsl(var(--border-strong))] text-foreground h-10" data-testid="edit-period"><SelectValue /></SelectTrigger>
                      <SelectContent className="bg-card border-[hsl(var(--border-strong))] text-foreground">
                        {Array.from({ length: Math.max(game.currentPeriod, game.periodCount, editForm.period) }, (_, i) => i + 1).map(n => (
                          <SelectItem key={n} value={String(n)}>{periodLabel(n)}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div>
                    <div className="text-xs font-bold uppercase tracking-wider text-muted-foreground mb-2">Game clock</div>
                    <input value={editForm.clock} onChange={(e) => setEditForm({ ...editForm, clock: e.target.value })}
                      inputMode="numeric" placeholder="7:42" aria-label="Game clock" data-testid="edit-clock"
                      className={`w-full h-10 rounded-md border bg-card px-3 font-mono text-sm ${parseClock(editForm.clock) == null ? 'border-destructive' : 'border-[hsl(var(--border-strong))]'}`} />
                  </div>
                </div>
                <div className="text-sm text-muted-foreground bg-secondary/60 rounded p-3 border border-border">
                  Currently: {editPbp.eventText}
                </div>

                <div className={isFgShot ? "grid grid-cols-2 gap-3" : undefined}>
                  <div>
                    <div className="text-xs font-bold uppercase tracking-wider text-muted-foreground mb-2">Event type</div>
                    <Select
                      value={editForm.eventType}
                      onValueChange={(v) => {
                        const nextType = v as StatEventType;
                        const nextShotValue = fgShotValue(nextType);
                        // A location on the wrong side of the arc for the new
                        // type can't be right any more — drop it.
                        const keepLocation = nextShotValue != null && editForm.shotX != null && editForm.shotY != null
                          && classifyStored({ shotX: editForm.shotX, shotY: editForm.shotY }, teamAttacksLeft(editForm.teamId, editPbp.period)).value === nextShotValue;
                        setEditForm(keepLocation
                          ? { ...editForm, eventType: nextType }
                          : { ...editForm, eventType: nextType, shotZone: null, shotX: null, shotY: null });
                      }}
                    >
                      <SelectTrigger className="bg-card border-[hsl(var(--border-strong))] text-foreground h-10">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent className="bg-card border-[hsl(var(--border-strong))] text-foreground">
                        {eventTypeOptions.map(opt => (
                          <SelectItem key={opt.value} value={opt.value} className="focus:bg-accent focus:text-foreground">
                            {opt.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  {isFgShot && (
                    <div>
                      <div className="text-xs font-bold uppercase tracking-wider text-muted-foreground mb-2">Shot type</div>
                      <Select
                        value={shotTagsFor(editForm.eventType, editForm.tags).find(t => t !== 'fastbreak') ?? 'jump'}
                        onValueChange={(v) => setEditForm({ ...editForm, tags: [...editForm.tags.filter(t => t === 'fastbreak'), ...(v === 'jump' ? [] : [v])] })}
                      >
                        <SelectTrigger className="bg-card border-[hsl(var(--border-strong))] text-foreground h-10" data-testid="edit-shot-type">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent className="bg-card border-[hsl(var(--border-strong))] text-foreground">
                          <SelectItem value="jump" className="focus:bg-accent focus:text-foreground">Jump shot</SelectItem>
                          {(fgShotValue(editForm.eventType) === 2 ? SHOT_TAGS_2PT : SHOT_TAGS_3PT).map(([k, label]) => (
                            <SelectItem key={k} value={k} className="focus:bg-accent focus:text-foreground">{label}</SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  )}
                </div>

                <div>
                  <div className="text-xs font-bold uppercase tracking-wider text-muted-foreground mb-2">Team</div>
                  <div className="grid grid-cols-3 gap-2">
                    {[
                      { id: null, label: 'NONE', color: '#94a3b8' },
                      { id: awayTeam.id, label: awayTeam.abbreviation, color: teamTextColor(awayTeam.colorPrimary, appSurface()) },
                      { id: homeTeam.id, label: homeTeam.abbreviation, color: teamTextColor(homeTeam.colorPrimary, appSurface()) },
                    ].map(opt => {
                      const selected = editForm.teamId === opt.id;
                      return (
                        <button
                          key={String(opt.id)}
                          type="button"
                          onClick={() => setEditForm({ ...editForm, teamId: opt.id, playerId: opt.id === editForm.teamId ? editForm.playerId : null })}
                          className={`h-10 rounded font-black text-sm tracking-tighter border-2 transition ${selected ? 'border-primary bg-primary/10' : 'border-border bg-card hover:bg-secondary'}`}
                          style={{ color: opt.color }}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div>
                  <div className="text-xs font-bold uppercase tracking-wider text-muted-foreground mb-2">
                    Player {currentTeam ? `(${currentTeam.abbreviation})` : ''}
                  </div>
                  <Select
                    value={editForm.playerId == null ? 'none' : String(editForm.playerId)}
                    onValueChange={(v) => setEditForm({ ...editForm, playerId: v === 'none' ? null : Number(v) })}
                    disabled={editForm.teamId == null}
                  >
                    <SelectTrigger className="bg-card border-[hsl(var(--border-strong))] text-foreground h-10 disabled:opacity-50">
                      <SelectValue placeholder={editForm.teamId == null ? 'Select a team first' : 'No player'} />
                    </SelectTrigger>
                    <SelectContent className="bg-card border-[hsl(var(--border-strong))] text-foreground">
                      <SelectItem value="none" className="focus:bg-accent focus:text-foreground">No player</SelectItem>
                      {eligiblePlayers.map(p => (
                        <SelectItem key={p.id} value={String(p.id)} className="focus:bg-accent focus:text-foreground">
                          #{p.jerseyNumber} {p.firstName} {p.lastName}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                {isFgShot && !isLite && (() => {
                  // The shot belongs to this team, in the period it was taken.
                  const left = teamAttacksLeft(editForm.teamId, editPbp.period);
                  const stored = editForm.shotX != null && editForm.shotY != null ? { shotX: editForm.shotX, shotY: editForm.shotY } : null;
                  const made = editForm.eventType.endsWith('m');
                  // Moving a shot across the arc changes what it's worth.
                  const moveTo = (next: StoredShot) => {
                    const call = classifyStored(next, left);
                    setEditForm({ ...editForm, eventType: `${call.value}pt${made ? 'm' : 'a'}` as StatEventType, shotZone: call.zone, ...next });
                  };
                  const editLeft = left ? (editForm.teamId === homeTeam.id ? homeTeam : awayTeam) : (editForm.teamId === homeTeam.id ? awayTeam : homeTeam);
                  const editRight = editLeft.id === homeTeam.id ? awayTeam : homeTeam;
                  return (
                    <div>
                      <div className="flex items-center justify-between mb-2">
                        <div className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
                          Shot location
                        </div>
                        <div className="text-xs text-muted-foreground">
                          {stored ? (
                            <>
                              {classifyStored(stored, left).label}
                              <button type="button" className="ml-2 underline underline-offset-2 hover:text-foreground"
                                onClick={() => setEditForm({ ...editForm, shotZone: null, shotX: null, shotY: null })}>
                                Clear
                              </button>
                            </>
                          ) : 'None — tap the court to add one'}
                        </div>
                      </div>
                      {fullCourt ? (
                        <FullCourt
                          className="h-52"
                          left={endOf(editLeft)}
                          right={endOf(editRight)}
                          pending={stored ? storedToFull(stored.shotX, stored.shotY) : null}
                          onTap={(point) => moveTo(fullToStored(point))}
                        />
                      ) : (
                        <ShotCourt
                          className="h-56"
                          pending={stored ? halfPointFor(stored, left) : null}
                          onTap={(point) => moveTo(halfPointToStored(point, left))}
                        />
                      )}
                    </div>
                  );
                })()}
              </div>
            );
          })()}
          <DialogFooter className="gap-2 sm:gap-2 mt-4">
            <Button
              variant="outline"
              className="bg-destructive/10 border-destructive/40 text-destructive hover:bg-destructive/20"
              onClick={handleDeletePbp}
              disabled={updateStat.isPending || deleteStat.isPending}
            >
              <Trash2 className="w-4 h-4 mr-2" /> Delete
            </Button>
            <div className="flex-1" />
            <Button
              variant="outline"
              className="bg-card border-[hsl(var(--border-strong))] text-foreground hover:bg-accent"
              onClick={closeEditPbp}
              disabled={updateStat.isPending || deleteStat.isPending}
            >
              Cancel
            </Button>
            <Button
              className="font-bold"
              onClick={handleSaveEdit}
              disabled={updateStat.isPending || deleteStat.isPending}
            >
              {updateStat.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Save'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={finalizeDialogOpen} onOpenChange={(open) => !updateGame.isPending && setFinalizeDialogOpen(open)}>
        <DialogContent className="bg-card text-foreground border-border sm:max-w-[440px]">
          <DialogHeader>
            <DialogTitle className="text-2xl font-black uppercase tracking-tighter">
              Finalize this game?
            </DialogTitle>
            <DialogDescription className="text-muted-foreground">
              This locks the game and stops all stat capture. You won't be able to record or edit any more plays. This action cannot be undone.
            </DialogDescription>
          </DialogHeader>
          {(() => {
            // Things that usually mean the game isn't really finished, or a play needs another look.
            const checks: string[] = [];
            const hs = boxScore?.home.totalPoints ?? 0, as = boxScore?.away.totalPoints ?? 0;
            if (hs === as) checks.push("The scores are level — play overtime first, unless this competition allows a draw.");
            if (game.currentPeriod < game.periodCount) checks.push(`Only ${periodLabel(game.currentPeriod)} has been reached — a full game is ${game.periodCount} periods.`);
            else if (localClock > 0) checks.push(`There is still ${formatClock(localClock)} on the clock in ${periodLabel(game.currentPeriod)}.`);
            const needPlayer = new Set(['2ptm', '2pta', '3ptm', '3pta', 'ftm', 'fta', 'ast', 'stl', 'blk', 'pf', 'fd']);
            const orphan = evAsc.filter(e => e.playerId == null && needPlayer.has(e.eventType)).length;
            if (orphan) checks.push(`${orphan} ${orphan === 1 ? 'play has' : 'plays have'} no player against ${orphan === 1 ? 'it' : 'them'}.`);
            for (const [tm, five] of [[awayTeam, awayOnCourt], [homeTeam, homeOnCourt]] as const) {
              if (five.length !== 5) checks.push(`${tm.abbreviation} are shown with ${five.length} players on court — check the substitutions.`);
            }
            return (
              <div className="space-y-3 mt-1">
                {checks.length > 0 && (
                  <div className="border border-amber-500/40 bg-amber-500/10 rounded-lg p-3 space-y-1" data-testid="final-checks">
                    <div className="flex items-center gap-2 text-amber-500 font-bold text-xs uppercase tracking-wide">
                      <ShieldAlert className="w-4 h-4" /> Before you finalize
                    </div>
                    {checks.map(c => <p key={c} className="text-xs text-foreground">{c}</p>)}
                  </div>
                )}
                <label className="flex items-center justify-between gap-3 text-sm">
                  <span className="text-muted-foreground">Attendance <span className="text-xs">(optional)</span></span>
                  <input type="number" min={0} inputMode="numeric" value={attendance} onChange={(e) => setAttendance(e.target.value)}
                    className="w-28 h-9 rounded-md border border-[hsl(var(--border-strong))] bg-card px-2 text-right font-mono" data-testid="attendance" />
                </label>
              </div>
            );
          })()}
          {(() => {
            const flaggedPlays = (pbp ?? []).filter(p => p.needsReview);
            if (flaggedPlays.length === 0) return null;
            return (
              <div className="mt-2 border border-amber-300 bg-amber-50 rounded-lg p-3 max-h-48 overflow-auto">
                <div className="flex items-center gap-2 text-amber-700 font-bold text-xs uppercase tracking-wide mb-2">
                  <ShieldAlert className="w-4 h-4" />
                  Quality check — {flaggedPlays.length} flagged {flaggedPlays.length === 1 ? 'play' : 'plays'}
                </div>
                <div className="space-y-1.5">
                  {flaggedPlays.map(entry => (
                    <button
                      key={entry.id}
                      type="button"
                      className="w-full text-left text-xs text-foreground hover:text-foreground flex items-start gap-2"
                      onClick={() => { setFinalizeDialogOpen(false); openEditPbp(entry); }}
                    >
                      <Flag className="w-3 h-3 fill-current text-amber-600 shrink-0 mt-0.5" />
                      <span>{periodLabel(entry.period)} {formatClock(entry.clockSeconds)} — {entry.eventText}</span>
                    </button>
                  ))}
                </div>
              </div>
            );
          })()}
          <DialogFooter className="gap-2 sm:gap-2 mt-4">
            <Button
              variant="outline"
              className="bg-card border-[hsl(var(--border-strong))] text-foreground hover:bg-accent"
              onClick={() => setFinalizeDialogOpen(false)}
              disabled={updateGame.isPending}
            >
              Cancel
            </Button>
            <Button
              className="font-bold"
              onClick={handleFinalizeGame}
              disabled={updateGame.isPending}
            >
              {updateGame.isPending ? (
                <>
                  <Loader2 className="w-4 h-4 mr-2 animate-spin" /> Finalizing...
                </>
              ) : (
                'Yes, finalize game'
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Non-blocking prompt after a period ends or a timeout is called —
          surfaces flagged plays from the relevant period while it's still
          fresh, without stopping the scorer from continuing. */}
      <Dialog open={reviewPrompt.open} onOpenChange={(open) => !open && setReviewPrompt(p => ({ ...p, open: false }))}>
        <DialogContent className="bg-card text-foreground border-border sm:max-w-[440px]">
          <DialogHeader>
            <DialogTitle className="text-xl font-black uppercase tracking-tighter flex items-center gap-2">
              <ShieldAlert className="w-5 h-5 text-amber-500" />
              Flagged plays — {reviewPrompt.periodLabel}
            </DialogTitle>
            <DialogDescription className="text-muted-foreground">
              These plays were flagged for review during {reviewPrompt.periodLabel}. Take a look now, or check them again before you finalize.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2 max-h-72 overflow-auto">
            {reviewPrompt.entries.map(entry => (
              <div key={entry.id} className="flex items-start gap-2 p-2 rounded border border-amber-200 bg-amber-50">
                <div className="flex-1 min-w-0 text-sm">
                  <div className="text-xs font-mono text-muted-foreground">{formatClock(entry.clockSeconds)}</div>
                  <div className="text-foreground leading-tight">{entry.eventText}</div>
                </div>
                <div className="flex flex-col gap-1 shrink-0">
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 text-xs bg-card border-[hsl(var(--border-strong))]"
                    onClick={() => { setReviewPrompt(p => ({ ...p, open: false })); openEditPbp(entry); }}
                  >
                    Edit
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-7 text-xs text-amber-700 hover:text-amber-800"
                    onClick={async () => {
                      await handleToggleReview(entry);
                      setReviewPrompt(p => ({ ...p, entries: p.entries.filter(e => e.id !== entry.id) }));
                    }}
                  >
                    <FlagOff className="w-3.5 h-3.5 mr-1" /> Reviewed
                  </Button>
                </div>
              </div>
            ))}
          </div>
          <DialogFooter className="mt-2">
            <Button
              variant="outline"
              className="bg-card border-[hsl(var(--border-strong))] text-foreground hover:bg-accent"
              onClick={() => setReviewPrompt(p => ({ ...p, open: false }))}
            >
              Dismiss
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Add a player to the roster mid-game */}
      <Dialog open={!!addRoster} onOpenChange={(open) => !open && !savingRoster && closeAddRoster()}>
        <DialogContent className="bg-card text-foreground border-border sm:max-w-[520px] max-h-[90dvh] overflow-y-auto" data-testid="add-roster-dialog">
          {rosterTeam && (() => {
            const pool = (players ?? []).filter(p => p.teamId === rosterTeam.id && !p.isActive)
              .sort((a, b) => Number(a.jerseyNumber) - Number(b.jerseyNumber));
            const field = "h-10 rounded-md border border-[hsl(var(--border-strong))] bg-card px-3 text-sm";
            return (
              <>
                <DialogHeader>
                  <DialogTitle className="text-2xl font-black uppercase tracking-tighter">Add a player to {rosterTeam.abbreviation}</DialogTitle>
                  <DialogDescription className="text-muted-foreground">
                    They join the bench and can be subbed in. Plays already recorded are not affected.
                  </DialogDescription>
                </DialogHeader>
                <div className="space-y-4">
                  {pool.length > 0 && (
                    <div>
                      <div className="text-[11px] font-bold uppercase tracking-wider text-muted-foreground mb-1.5">On the team's list, not in this game</div>
                      <div className="flex flex-wrap gap-1.5">
                        {pool.map(p => (
                          <button key={p.id} type="button" onClick={() => void bringIntoGame(p)} data-testid="add-roster-pool"
                            className="px-3 py-1.5 rounded-lg border border-border text-sm font-semibold text-muted-foreground hover:bg-accent hover:text-foreground">
                            <span className="font-mono">{p.jerseyNumber || '–'}</span> {p.lastName}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                  <div>
                    <div className="flex items-center justify-between mb-1.5">
                      <div className="text-[11px] font-bold uppercase tracking-wider text-muted-foreground">Someone else</div>
                      {DIRECTORY_AVAILABLE && (
                        <Button type="button" size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => setFindOnSwish(true)} data-testid="add-roster-find">
                          Find on Swish
                        </Button>
                      )}
                    </div>
                    <div className="flex gap-2">
                      <input value={rosterForm.jersey} onChange={e => setRosterForm({ ...rosterForm, jersey: e.target.value })} placeholder="#" inputMode="numeric"
                        aria-label="Shirt number" data-testid="add-roster-number" className={`${field} w-16 shrink-0`} />
                      <input value={rosterForm.first} onChange={e => setRosterForm({ ...rosterForm, first: e.target.value })} placeholder="First name"
                        aria-label="First name" data-testid="add-roster-first" className={`${field} flex-1 min-w-0`} />
                      <input value={rosterForm.last} onChange={e => setRosterForm({ ...rosterForm, last: e.target.value })} placeholder="Last name"
                        aria-label="Last name" data-testid="add-roster-last" className={`${field} flex-1 min-w-0`} />
                    </div>
                    {rosterForm.sitePlayerId && <p className="text-xs text-emerald-500 mt-1.5">Linked to their Swish profile. Check the number, then add them.</p>}
                  </div>
                </div>
                <DialogFooter>
                  <Button variant="ghost" onClick={closeAddRoster} disabled={savingRoster}>Cancel</Button>
                  <Button onClick={() => void saveRosterPlayer()} disabled={savingRoster} data-testid="add-roster-save">
                    {savingRoster && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}Add to bench
                  </Button>
                </DialogFooter>
              </>
            );
          })()}
        </DialogContent>
      </Dialog>
      <PlayerSearchDialog
        open={findOnSwish}
        onOpenChange={setFindOnSwish}
        teamId={(rosterTeam as unknown as { siteTeamId?: string | null } | null)?.siteTeamId ?? null}
        competitionId={leagueLink?.siteLeagueId ?? null}
        title={`Add a player to ${rosterTeam?.name ?? ''}`}
        onPick={(sp) => {
          const { firstName, lastName } = splitName(sp);
          setRosterForm({ jersey: sp.shirtNumber ?? '', first: firstName, last: lastName, sitePlayerId: sp.playerId, photo: sp.photoUrl, position: sp.position ?? null });
          setFindOnSwish(false);
        }}
      />

      {/* Add a missed play (or sub) at a past time; the live clock is not touched */}
      <Dialog open={!!addPlay} onOpenChange={(open) => !open && !addingPlay && setAddPlay(null)}>
        <DialogContent className="bg-card text-foreground border-border sm:max-w-[600px] max-h-[90dvh] overflow-y-auto" data-testid="add-play-dialog">
          {addPlay && (() => {
            const clockSecs = parseClock(addPlay.clock);
            const shotValue = fgShotValue(addPlay.type as StatEventType);
            const chip = (on: boolean) => `px-3 py-1.5 rounded-lg border text-sm font-semibold transition-colors ${on ? 'border-primary bg-primary/15 text-foreground' : 'border-border text-muted-foreground hover:bg-accent'}`;
            const teamPlayers = addPlay.teamId != null ? (players ?? []).filter(p => p.teamId === addPlay.teamId && p.isActive) : [];
            const onCourtThen = addPlay.teamId != null && clockSecs != null
              ? onCourtAtTime(gameId, addPlay.teamId, addPlay.period, clockSecs) : new Set<number>();
            const sorted = (list: typeof teamPlayers) => [...list].sort((a, b) => Number(a.jerseyNumber) - Number(b.jerseyNumber));
            const playerChip = (p: typeof teamPlayers[number], picked: number | null, onPick: (id: number) => void, testId: string) => (
              <button key={p.id} type="button" className={chip(picked === p.id)} onClick={() => onPick(p.id)} data-testid={testId}>
                <span className="font-mono">{p.jerseyNumber}</span> {p.lastName}
              </button>
            );
            const periods = Array.from({ length: Math.max(game.periodCount, game.currentPeriod) }, (_, i) => i + 1);
            return (
              <>
                <DialogHeader>
                  <DialogTitle className="text-2xl font-black uppercase tracking-tighter">Add a missed play</DialogTitle>
                  <DialogDescription className="text-muted-foreground">
                    It goes in at the time you choose, in game order, and updates the lineups, score and box score. The live clock is not changed.
                  </DialogDescription>
                </DialogHeader>
                <div className="space-y-4">
                  <div>
                    <div className="text-[11px] font-bold uppercase tracking-wider text-muted-foreground mb-1.5">When it happened</div>
                    <div className="flex items-center gap-2 flex-wrap">
                      {periods.map(p => (
                        <button key={p} type="button" className={chip(addPlay.period === p)} onClick={() => setAddPlay({ ...addPlay, period: p, playerId: null, inPlayerId: null, teamShot: false })}>
                          {gamePeriodLabel(p, game.periodCount)}
                        </button>
                      ))}
                      <input value={addPlay.clock} onChange={e => setAddPlay({ ...addPlay, clock: e.target.value, playerId: null, inPlayerId: null, teamShot: false })}
                        inputMode="numeric" placeholder="7:42" aria-label="Clock when it happened" data-testid="add-play-clock"
                        className={`w-24 h-9 rounded-md border bg-card px-3 font-mono text-sm ${clockSecs == null ? 'border-destructive' : 'border-[hsl(var(--border-strong))]'}`} />
                      <span className="text-xs text-muted-foreground">on the game clock</span>
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] font-bold uppercase tracking-wider text-muted-foreground mb-1.5">What happened</div>
                    <div className="flex flex-wrap gap-1.5">
                      {PLAY_TYPES.map(([key, label]) => (
                        <button key={key} type="button" className={chip(addPlay.type === key)} data-testid={`add-play-type-${key}`}
                          onClick={() => setAddPlay({ ...addPlay, type: key, playerId: null, inPlayerId: null, teamShot: false })}>{label}</button>
                      ))}
                    </div>
                  </div>
                  {shotValue != null && detail && (
                    <div>
                      <div className="text-[11px] font-bold uppercase tracking-wider text-muted-foreground mb-1.5">Shot type <span className="normal-case font-medium">(leave empty for a jump shot)</span></div>
                      <div className="flex flex-wrap gap-1.5">
                        {[...(shotValue === 2 ? SHOT_TAGS_2PT : SHOT_TAGS_3PT), ['fastbreak', 'Fast break'] as const].map(([key, label]) => {
                          const on = addPlay.tags.includes(key);
                          // One type per shot; fast break sits on top of any.
                          const others = addPlay.tags.filter(x => key === 'fastbreak' ? x !== key : x === 'fastbreak');
                          return (
                            <button key={key} type="button" aria-pressed={on} data-testid={`add-play-tag-${key}`}
                              className={chip(on).replace('px-3 py-1.5', 'px-2.5 py-1')}
                              onClick={() => setAddPlay({ ...addPlay, tags: on ? others : [...others, key] })}>{label}</button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                  <div>
                    <div className="text-[11px] font-bold uppercase tracking-wider text-muted-foreground mb-1.5">Team</div>
                    <div className="flex gap-2">
                      {[awayTeam, homeTeam].map(t => (
                        <button key={t.id} type="button" className={chip(addPlay.teamId === t.id)} data-testid={`add-play-team-${t.isHome ? 'home' : 'away'}`}
                          onClick={() => setAddPlay({ ...addPlay, teamId: t.id, playerId: null, inPlayerId: null, teamShot: false })}>{t.abbreviation} · {t.name}</button>
                      ))}
                    </div>
                  </div>
                  {addPlay.teamId != null && addPlay.type === 'sub' && (
                    <>
                      <div>
                        <div className="text-[11px] font-bold uppercase tracking-wider text-muted-foreground mb-1.5">Comes off <span className="normal-case font-medium">(on the court then)</span></div>
                        <div className="flex flex-wrap gap-1.5">
                          {sorted(teamPlayers.filter(p => onCourtThen.has(p.id))).map(p => playerChip(p, addPlay.playerId, id => setAddPlay({ ...addPlay, playerId: id }), 'add-play-out'))}
                          {clockSecs != null && !teamPlayers.some(p => onCourtThen.has(p.id)) && <span className="text-sm text-muted-foreground">Nobody on the court at that time. Check the clock and period.</span>}
                        </div>
                      </div>
                      <div>
                        <div className="text-[11px] font-bold uppercase tracking-wider text-muted-foreground mb-1.5">Goes on <span className="normal-case font-medium">(on the bench then)</span></div>
                        <div className="flex flex-wrap gap-1.5">
                          {sorted(teamPlayers.filter(p => !onCourtThen.has(p.id))).map(p => playerChip(p, addPlay.inPlayerId, id => setAddPlay({ ...addPlay, inPlayerId: id }), 'add-play-in'))}
                        </div>
                      </div>
                    </>
                  )}
                  {addPlay.teamId != null && addPlay.type !== 'sub' && addPlay.type !== 'timeout' && (
                    <div>
                      <div className="text-[11px] font-bold uppercase tracking-wider text-muted-foreground mb-1.5">Player</div>
                      <div className="flex flex-wrap gap-1.5">
                        {sorted(teamPlayers).map(p => playerChip(p, addPlay.playerId, id => setAddPlay({ ...addPlay, playerId: id, teamShot: false }), 'add-play-player'))}
                        {canGoToTeam(addPlay.type) && (
                          <button type="button" className={chip(addPlay.teamShot)} data-testid="add-play-team-shot"
                            onClick={() => setAddPlay({ ...addPlay, playerId: null, teamShot: !addPlay.teamShot })}>Not sure who</button>
                        )}
                      </div>
                    </div>
                  )}
                </div>
                <DialogFooter>
                  <Button variant="ghost" onClick={() => setAddPlay(null)} disabled={addingPlay}>Cancel</Button>
                  <Button onClick={() => void submitAddPlay()} disabled={addingPlay} data-testid="add-play-save">
                    {addingPlay && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}Add play
                  </Button>
                </DialogFooter>
              </>
            );
          })()}
        </DialogContent>
      </Dialog>

      {/* What kind of foul? One tap records it and sets up what follows. */}
      <Dialog open={!!foulDialog} onOpenChange={(open) => !open && setFoulDialog(null)}>
        <DialogContent className="bg-card text-foreground border-border sm:max-w-[520px]" data-testid="foul-dialog">
          {foulDialog && (() => {
            const team = foulDialog.teamId === homeTeam.id ? homeTeam : awayTeam;
            const penalty = inPenalty(team.id);
            const option = (choice: FoulChoice, label: string, hint: string, tone = 'bg-purple-600 hover:bg-purple-700') => (
              <button key={choice} type="button" onClick={() => void recordFoul(choice)} data-testid={`foul-${choice}`}
                className={`rounded-[10px] ${tone} text-white px-3 py-3 text-left shadow-md active:scale-95 transition-all`}>
                <div className="sa-display font-bold text-xl leading-none">{label}</div>
                <div className="text-[11px] opacity-85 mt-1 leading-tight">{hint}</div>
              </button>
            );
            const group = (title: string, note: string) => (
              <div className="flex items-baseline justify-between mb-1.5">
                <span className="text-[11px] font-bold uppercase tracking-wider text-foreground/80">{title}</span>
                <span className="text-[10px] text-muted-foreground">{note}</span>
              </div>
            );
            if (foulDialog.drawn && foulDialog.playerId != null) {
              // Prompt about the player who was fouled: what kind, then who did it.
              const foulerTeam = foulDialog.teamId === homeTeam.id ? awayTeam : homeTeam;
              const foulerPenalty = inPenalty(foulerTeam.id);
              // The newest play is a made basket by this player: it is probably an and-one.
              const newest = evAsc[evAsc.length - 1];
              const justScored = !!newest && (newest.eventType === '2ptm' || newest.eventType === '3ptm') && newest.playerId === foulDialog.playerId;
              return (
                <>
                  <DialogHeader>
                    <DialogTitle className="text-2xl font-black uppercase tracking-tighter">{playerName(foulDialog.playerId)} was fouled</DialogTitle>
                    <DialogDescription className="text-muted-foreground">
                      Shooting or non-shooting? {foulerTeam.abbreviation} team fouls this period: {teamFoulCount(foulerTeam.id)}
                      {foulerPenalty && <span className="text-red-400 font-semibold"> — in the penalty: a non-shooting foul is 2 shots</span>}
                    </DialogDescription>
                  </DialogHeader>
                  <div className="space-y-3 mt-2">
                    <div>
                      {group('Non-shooting foul', 'team foul')}
                      <div className="grid grid-cols-2 gap-2">
                        {option('personal', 'INBOUND', foulerPenalty ? 'Off the ball or on the ball handler — asks about the 2 shots' : 'Off the ball or on the ball handler — no shots, sideline or endline inbound')}
                        {option('penalty', 'PENALTY · 2', foulerPenalty ? 'They are in the penalty — 2 shots' : 'Only if they are in the penalty — 2 shots',
                          foulerPenalty ? 'bg-red-700 hover:bg-red-800 ring-2 ring-red-300' : 'bg-slate-600 hover:bg-slate-700')}
                        {option('offensive', 'CHARGE', 'Offensive foul on the other team. Also their turnover. No shots', 'bg-slate-600 hover:bg-slate-700')}
                        {option('double', 'DOUBLE FOUL', 'Both players charged a foul. No shots', 'bg-slate-600 hover:bg-slate-700')}
                      </div>
                    </div>
                    <div>
                      {group('Shooting foul', 'team foul + free throws')}
                      <div className="grid grid-cols-3 gap-2">
                        {option('shooting2', '2 SHOTS', 'Fouled taking a 2-pointer', 'bg-purple-700 hover:bg-purple-800')}
                        {option('shooting3', '3 SHOTS', 'Fouled taking a 3-pointer', 'bg-purple-700 hover:bg-purple-800')}
                        {option('and1', 'AND ONE', justScored ? 'He just scored — 1 shot' : 'Record the basket first. Then 1 shot',
                          justScored ? 'bg-purple-600 hover:bg-purple-700 ring-2 ring-purple-300' : 'bg-purple-700 hover:bg-purple-800')}
                      </div>
                    </div>
                  </div>
                </>
              );
            }
            return (
              <>
                <DialogHeader>
                  <DialogTitle className="text-2xl font-black uppercase tracking-tighter">
                    {foulDialog.playerId != null ? `Foul on ${playerName(foulDialog.playerId)}` : `${team.abbreviation} technical`}
                  </DialogTitle>
                  <DialogDescription className="text-muted-foreground">
                    {foulDialog.playerId != null
                      ? <>{team.abbreviation} team fouls this period: {teamFoulCount(team.id)}{penalty && <span className="text-red-400 font-semibold"> — in the penalty: a non-shooting foul is 2 shots</span>}</>
                      : 'Charged to the bench, not to a player. The other team shoots one free throw.'}
                  </DialogDescription>
                </DialogHeader>
                {foulDialog.playerId != null ? (
                  <div className="space-y-3 mt-2">
                    <div>
                      {group('Non-shooting foul', 'team foul')}
                      <div className="grid grid-cols-2 gap-2">
                        {option('personal', 'INBOUND', penalty ? 'Off the ball or on the ball handler — asks about the 2 shots' : 'Off the ball or on the ball handler — no shots, sideline or endline inbound')}
                        {option('penalty', 'PENALTY · 2', penalty ? 'In the penalty — 2 shots' : 'Only if in the penalty — 2 shots',
                          penalty ? 'bg-red-700 hover:bg-red-800 ring-2 ring-red-300' : 'bg-slate-600 hover:bg-slate-700')}
                        {option('offensive', 'OFFENSIVE', 'Also a turnover. No shots')}
                        {option('double', 'DOUBLE FOUL', 'Both players charged a foul. No shots', 'bg-slate-600 hover:bg-slate-700')}
                      </div>
                    </div>
                    <div>
                      {group('Shooting foul', 'team foul + free throws')}
                      <div className="grid grid-cols-3 gap-2">
                        {option('shooting2', '2 SHOTS', 'On a 2-point attempt', 'bg-purple-700 hover:bg-purple-800')}
                        {option('shooting3', '3 SHOTS', 'On a 3-point attempt', 'bg-purple-700 hover:bg-purple-800')}
                        {option('and1', 'AND ONE', 'Basket counted — 1 shot', 'bg-purple-700 hover:bg-purple-800')}
                      </div>
                    </div>
                    <div>
                      {group('Other', 'technical and unsportsmanlike')}
                      <div className="grid grid-cols-3 gap-2">
                        {option('technical', 'TECHNICAL', '1 shot, any shooter', 'bg-slate-600 hover:bg-slate-700')}
                        {option('unsportsmanlike', 'UNSPORTS.', '2 shots + possession', 'bg-red-700 hover:bg-red-800')}
                        {option('disqualifying', 'DISQUALIFY', 'Ejected. 2 shots + possession', 'bg-red-800 hover:bg-red-900')}
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="grid grid-cols-2 gap-2 mt-2">
                    {option('coach', 'COACH', 'Technical on the head coach', 'bg-slate-600 hover:bg-slate-700')}
                    {option('bench', 'BENCH', 'Technical on the bench', 'bg-slate-600 hover:bg-slate-700')}
                  </div>
                )}
              </>
            );
          })()}
        </DialogContent>
      </Dialog>

      {/* Turnover type (always in Pro; in Lite when "Record turnover and shot types" is on) */}
      <Dialog open={!!tovDialog} onOpenChange={(open) => !open && setTovDialog(null)}>
        <DialogContent className="bg-card text-foreground border-border sm:max-w-[480px]" data-testid="tov-dialog">
          <DialogHeader>
            <DialogTitle className="text-2xl font-black uppercase tracking-tighter">
              {tovDialog?.playerId != null ? `Turnover — ${playerName(tovDialog.playerId)}` : `${abbr(tovDialog?.teamId ?? null)} team turnover`}
            </DialogTitle>
            <DialogDescription className="text-muted-foreground">What happened?</DialogDescription>
          </DialogHeader>
          <div className="grid grid-cols-3 gap-2 mt-2">
            {TURNOVER_TYPES.filter(([key]) => key !== 'offensive_foul' && (!tovDialog?.afterSteal || canBeStolen([key]))).map(([key, label]) => (
              <Button key={key} variant="outline" className="h-12 bg-card border-[hsl(var(--border-strong))] text-foreground hover:bg-accent font-semibold"
                data-testid={`tov-${key}`}
                onClick={() => { const d = tovDialog!; setTovDialog(null); recordTurnover(d.teamId, d.playerId, key, d.afterSteal); }}>
                {label}
              </Button>
            ))}
          </div>
        </DialogContent>
      </Dialog>

      {/* Opening tip: who came away with it? The other team gets the arrow. */}
      <Dialog open={tipDialog} onOpenChange={setTipDialog}>
        <DialogContent className="bg-card text-foreground border-border sm:max-w-[400px]" data-testid="tip-dialog">
          <DialogHeader>
            <DialogTitle className="text-2xl font-black uppercase tracking-tighter">Who won the tip?</DialogTitle>
            <DialogDescription className="text-muted-foreground">
              They start with the ball. The other team gets the possession arrow for the next held ball.
            </DialogDescription>
          </DialogHeader>
          <div className="grid grid-cols-2 gap-3 mt-2">
            {[awayTeam, homeTeam].map(tm => (
              <button key={tm.id} type="button" data-testid={`tip-${tm.isHome ? 'home' : 'away'}`}
                className="h-20 rounded-[10px] border-2 border-border bg-secondary/60 hover:bg-accent sa-display font-bold text-3xl"
                style={{ color: teamTextColor(tm.colorPrimary, appSurface()) }}
                onClick={() => { setTipDialog(false); void handleStat('jump_ball' as StatEventType, 0, { teamId: tm.id, playerId: null }, { next: null }); }}>
                {tm.abbreviation}
              </button>
            ))}
          </div>
        </DialogContent>
      </Dialog>

      {/* Before the first play: are the teams shown shooting the right way? */}
      <Dialog open={endsOpen} onOpenChange={(open) => { if (!open) { window.localStorage.setItem(endsKey, '1'); setEndsOpen(false); } }}>
        <DialogContent className="bg-card text-foreground border-border sm:max-w-[460px]" data-testid="ends-dialog">
          <DialogHeader>
            <DialogTitle className="text-2xl font-black uppercase tracking-tighter">Which way are they shooting?</DialogTitle>
            <DialogDescription className="text-muted-foreground">
              Looking at the court from where you're sitting. Shot locations depend on this — the teams swap automatically at half-time.
            </DialogDescription>
          </DialogHeader>
          <div className="grid grid-cols-2 gap-3 mt-2 text-center">
            {[{ tm: leftTeam, side: '◀ LEFT basket' }, { tm: rightTeam, side: 'RIGHT basket ▶' }].map(({ tm, side }) => (
              <div key={tm.id} className="rounded-[10px] border border-border bg-secondary/60 py-4">
                <div className="sa-display font-bold text-3xl" style={{ color: teamTextColor(tm.colorPrimary, appSurface()) }}>{tm.abbreviation}</div>
                <div className="text-xs text-muted-foreground mt-1">attack the {side}</div>
              </div>
            ))}
          </div>
          <DialogFooter className="gap-2 sm:gap-2 mt-2">
            <Button variant="outline" className="bg-card border-[hsl(var(--border-strong))] text-foreground hover:bg-accent" onClick={handleSwapEnds} disabled={updateGame.isPending}>
              <ArrowLeftRight className="w-4 h-4 mr-2" /> Swap them
            </Button>
            <Button className="font-bold" data-testid="ends-confirm" onClick={() => { window.localStorage.setItem(endsKey, '1'); setEndsOpen(false); }}>
              That's right
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function TeamPanel({
  team,
  onCourt,
  bench,
  selectedPlayerId,
  onSelectPlayer,
  onTimeout,
  onBenchTech,
  onTeamRebound,
  onTeamTurnover,
  onAddPlayer,
  fouls,
  foulLimit,
  timeouts,
  subModeBenchPlayerId,
  onSelectBenchPlayer,
  benchBeside = false,
  awaitingShooter = false,
  dimmed = false,
}: {
  team: { id: number; abbreviation: string; colorPrimary: string };
  onCourt: { id: number; jerseyNumber: string | number; lastName: string }[];
  bench: { id: number; jerseyNumber: string | number; lastName: string }[];
  selectedPlayerId: number | null;
  onSelectPlayer: (id: number) => void;
  onTimeout: () => void;
  onBenchTech: () => void;
  onTeamRebound: () => void;
  onTeamTurnover: () => void;
  // Add someone who was missed off the roster, mid-game.
  onAddPlayer: () => void;
  fouls: Map<number, PlayerFouls>;
  foulLimit: number;
  // Timeouts this team has left in the current half / overtime.
  timeouts: number;
  // Non-null when a bench player on this team is armed for a substitution —
  // the value is that bench player's id, and on-court rows become tap
  // targets to complete the swap.
  subModeBenchPlayerId: number | null;
  onSelectBenchPlayer: (id: number) => void;
  // Wide panels (Lite has no court) put the bench beside the on-court five
  // instead of underneath, so it stays visible without scrolling.
  benchBeside?: boolean;
  // A shot's result is in and it only needs its shooter: on-court rows glow.
  awaitingShooter?: boolean;
  // The other team is being asked a question: fade this one so the eye goes to the right side.
  dimmed?: boolean;
}) {
  const subActive = subModeBenchPlayerId != null;
  return (
    <div className={`flex flex-col min-h-0 bg-card rounded-xl border shadow-sm relative overflow-y-auto overflow-x-hidden transition-opacity ${awaitingShooter ? 'border-amber-400/70 ring-2 ring-amber-400/40' : 'border-border'} ${dimmed ? 'opacity-40' : ''}`}>
      <div className="sticky top-0 left-0 w-full h-1 z-10" style={{ backgroundColor: team.colorPrimary }} />

      <div className={benchBeside ? "flex-1 min-h-0 grid grid-cols-[3fr_2fr]" : "contents"}>
      <div className="p-2 grid grid-rows-5 gap-2 shrink-0">
        {onCourt.map(p => {
          const isSelected = selectedPlayerId === p.id;
          return (
            <button
              key={p.id}
              onClick={() => onSelectPlayer(p.id)}
              title={subActive ? "Tap to sub this player out" : undefined}
              className={`flex items-center gap-2 px-2 xl:gap-4 xl:px-4 py-2 rounded-lg border-2 transition-all font-bold ${
                subActive
                  ? 'border-amber-400 bg-amber-500/20 hover:bg-amber-500/30'
                  : isSelected
                  ? 'border-primary bg-primary/10'
                  : awaitingShooter
                  ? 'border-amber-400 bg-amber-500/20 hover:bg-amber-500/30'
                  : 'border-transparent bg-secondary/60 hover:bg-accent'
              }`}
            >
              <div
                className="text-xl xl:text-2xl font-black font-mono w-9 xl:w-12 shrink-0 text-center"
                style={{ color: teamTextColor(team.colorPrimary, appSurface()) }}
              >
                {p.jerseyNumber}
              </div>
              <div className="text-left flex-1 min-w-0 truncate sa-display font-semibold text-lg xl:text-2xl text-foreground">
                {p.lastName}
              </div>
              <FoulPill fouls={fouls.get(p.id)} limit={foulLimit} />
            </button>
          );
        })}
      </div>

      {/* Bench — tap a bench player, then tap an on-court player to swap them in.
          min-h floor keeps this from collapsing to invisible on short viewports;
          the panel as a whole scrolls (see overflow-y-auto above) if space is tight. */}
      <div className={`flex-1 min-h-[72px] flex flex-col border-border px-2 pt-2 ${benchBeside ? 'border-l min-h-0' : 'border-t'}`}>
        <div className="flex items-center justify-between px-1 shrink-0">
          <span className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">Bench</span>
          <span className="flex items-center gap-1.5">
            <span className="text-[10px] font-mono text-muted-foreground/60">{bench.length}</span>
            <button type="button" onClick={onAddPlayer} data-testid="add-roster-player" title="Add a player who was missed off the roster"
              className="text-[10px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded border border-border text-muted-foreground hover:text-foreground hover:bg-accent">
              + Player
            </button>
          </span>
        </div>
        <div className="flex-1 min-h-[40px] overflow-y-auto space-y-1 py-1">
          {bench.length === 0 ? (
            <div className="h-full flex items-center justify-center text-center text-[11px] text-muted-foreground/60 italic px-2">
              No bench players
            </div>
          ) : (
            bench.map(p => {
              const isArmed = subModeBenchPlayerId === p.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => onSelectBenchPlayer(p.id)}
                  title={isArmed ? "Tap an on-court player to sub in this player" : "Tap to substitute this player in"}
                  className={`w-full flex items-center gap-3 px-3 py-1.5 rounded-lg border transition-all select-none ${
                    isArmed
                      ? 'border-amber-400 bg-amber-500/30 ring-2 ring-amber-400/40'
                      : 'border-transparent bg-secondary/60 hover:bg-accent'
                  }`}
                >
                  <div className={`text-sm font-black font-mono w-8 text-center ${isArmed ? 'text-foreground' : 'text-muted-foreground'}`}>
                    {p.jerseyNumber}
                  </div>
                  <div className={`text-left flex-1 min-w-0 truncate text-sm tracking-tight uppercase ${isArmed ? 'text-foreground font-bold' : 'text-muted-foreground'} ${fouls.get(p.id)?.out ? 'line-through' : ''}`}>
                    {p.lastName}
                  </div>
                  <FoulPill fouls={fouls.get(p.id)} limit={foulLimit} small />
                </button>
              );
            })
          )}
        </div>
        {subActive && (
          <div className="text-[11px] font-bold text-foreground text-center py-1 shrink-0">
            Who comes off?
          </div>
        )}
      </div>
      </div>

      {/* Team Actions — things credited to the team rather than a player */}
      <div className="sticky bottom-0 mt-auto h-[4.5rem] xl:h-20 shrink-0 border-t border-border bg-secondary/60 grid grid-cols-2 grid-rows-2 p-1.5 gap-1.5">
        {([
          { label: <>TIME OUT <span className={`font-mono ${timeouts === 0 ? 'text-red-400' : 'text-muted-foreground'}`}>· {timeouts}</span></>, onClick: onTimeout, title: `${timeouts} left this half`, id: 'team-timeout' },
          { label: 'TEAM REB', onClick: onTeamRebound, title: 'Nobody secured the rebound — credit the team', id: 'team-rebound' },
          { label: 'TEAM TOV', onClick: onTeamTurnover, title: 'A turnover on the team: shot clock, 5 or 8 seconds…', id: 'team-turnover' },
          { label: 'BENCH TECH', onClick: onBenchTech, title: 'Technical foul on the coach or bench', id: 'team-bench-tech' },
        ]).map(b => (
          <Button key={b.id} className="min-w-0 h-full px-1 whitespace-nowrap text-[10px] xl:text-[11px] bg-card hover:bg-accent text-foreground border border-[hsl(var(--border-strong))] font-bold"
            onClick={b.onClick} title={b.title} data-testid={b.id}>
            {b.label}
          </Button>
        ))}
      </div>
    </div>
  );
}

// A player's foul count, turning amber one short of the limit and red when out.
function FoulPill({ fouls, limit, small = false }: { fouls?: PlayerFouls; limit: number; small?: boolean }) {
  if (!fouls || fouls.total === 0) return null;
  const tone = fouls.out ? 'bg-red-600 text-white' : fouls.total >= limit - 1 ? 'bg-amber-500 text-black' : 'bg-foreground/10 text-muted-foreground';
  return (
    <span className={`shrink-0 rounded font-mono font-bold ${small ? 'text-[10px] px-1' : 'text-xs px-1.5 py-0.5'} ${tone}`}
      title={fouls.out === 'ejected' ? 'Ejected' : fouls.out === 'fouls' ? 'Fouled out' : `${fouls.total} foul${fouls.total === 1 ? '' : 's'}`} data-testid="foul-pill">
      {fouls.out ? 'OUT' : `${fouls.total}F`}
    </span>
  );
}

// Team fouls this period, shown beside the score. Red once the team is in
// the penalty (the other team shoots on every further foul).
function TeamFoulBadge({ count, penalty, side }: { count: number; penalty: boolean; side: 'home' | 'away' }) {
  return (
    <div className={`font-mono font-bold leading-tight ${side === 'home' ? 'text-right' : 'text-left'}`} data-testid={`team-fouls-${side}`} title="Team fouls this period">
      <div className="text-[10px] text-muted-foreground">FOULS</div>
      <div className={`text-sm ${penalty ? 'text-red-400' : 'text-foreground'}`}>{count}{penalty && <span className="text-[9px] ml-1 align-middle">PENALTY</span>}</div>
    </div>
  );
}
