import { store, byOrder, orderKeyForTime, orderKeyBefore, onCourtAtTime, type LSGame, type LSStatEvent, type LeagueRole, leagueRules } from "./local-store";
import { computePossessionEffect, applyScoreDelta, describeEvent } from "./local-possession";

import { gameRules, inGameOrder, playingTime } from "./game-state";
import { listMembers, addMember, updateMemberRole, removeMember, OfflineError } from "./remote";

// Local-only dev mode seeds a "Local Games" league; signed-in mode uses the
// user's real leagues pulled from the server.
const LOCAL_ONLY = import.meta.env.VITE_LOCAL_MODE === "true";

type HandlerResult = { status: number; body: unknown };

function ok(body: unknown, status = 200): HandlerResult {
  return { status, body };
}

function notFound(msg = "Not found"): HandlerResult {
  return { status: 404, body: { error: msg } };
}

function badRequest(msg: string): HandlerResult {
  return { status: 400, body: { error: msg } };
}

function emptyStatLine(player: { id: number; teamId: number; firstName: string; lastName: string; jerseyNumber: string }) {
  return {
    playerId: player.id,
    firstName: player.firstName,
    lastName: player.lastName,
    jerseyNumber: player.jerseyNumber,
    teamId: player.teamId,
    points: 0,
    fgMade: 0,
    fgAttempted: 0,
    twoPtMade: 0,
    twoPtAttempted: 0,
    threePtMade: 0,
    threePtAttempted: 0,
    ftMade: 0,
    ftAttempted: 0,
    offensiveRebounds: 0,
    defensiveRebounds: 0,
    totalRebounds: 0,
    assists: 0,
    steals: 0,
    turnovers: 0,
    blocks: 0,
    personalFouls: 0,
    technicalFouls: 0,
    flagrantFouls: 0,
  };
}

type StatLine = ReturnType<typeof emptyStatLine>;

function applyEvent(line: StatLine, ev: LSStatEvent): void {
  switch (ev.eventType) {
    case "2ptm": line.points += 2; line.twoPtMade += 1; line.twoPtAttempted += 1; line.fgMade += 1; line.fgAttempted += 1; break;
    case "2pta": case "2ptb": line.twoPtAttempted += 1; line.fgAttempted += 1; break;
    case "3ptm": line.points += 3; line.threePtMade += 1; line.threePtAttempted += 1; line.fgMade += 1; line.fgAttempted += 1; break;
    case "3pta": case "3ptb": line.threePtAttempted += 1; line.fgAttempted += 1; break;
    case "ftm": line.points += 1; line.ftMade += 1; line.ftAttempted += 1; break;
    case "fta": line.ftAttempted += 1; break;
    case "oreb": line.offensiveRebounds += 1; line.totalRebounds += 1; break;
    case "dreb": line.defensiveRebounds += 1; line.totalRebounds += 1; break;
    case "ast": line.assists += 1; break;
    case "stl": line.steals += 1; break;
    case "tov": line.turnovers += 1; break;
    case "blk": line.blocks += 1; break;
    case "pf": line.personalFouls += 1; break;
    case "tf": line.technicalFouls += 1; break;
    case "flagrant": line.flagrantFouls += 1; break;
  }
}

function teamTotals(lines: StatLine[], teamId: number): StatLine {
  const total = emptyStatLine({ id: 0, teamId, firstName: "Team", lastName: "Total", jerseyNumber: "—" });
  for (const l of lines) {
    total.points += l.points;
    total.fgMade += l.fgMade;
    total.fgAttempted += l.fgAttempted;
    total.twoPtMade += l.twoPtMade;
    total.twoPtAttempted += l.twoPtAttempted;
    total.threePtMade += l.threePtMade;
    total.threePtAttempted += l.threePtAttempted;
    total.ftMade += l.ftMade;
    total.ftAttempted += l.ftAttempted;
    total.offensiveRebounds += l.offensiveRebounds;
    total.defensiveRebounds += l.defensiveRebounds;
    total.totalRebounds += l.totalRebounds;
    total.assists += l.assists;
    total.steals += l.steals;
    total.turnovers += l.turnovers;
    total.blocks += l.blocks;
    total.personalFouls += l.personalFouls;
    total.technicalFouls += l.technicalFouls;
    total.flagrantFouls += l.flagrantFouls;
  }
  return total;
}

/**
 * Replay a team's substitutions in game order and say where they contradict
 * each other (a player taken off who was not on, or put on who already was).
 * Used after a missed sub is slotted into the past, so the scorer can check the
 * later subs that were scored without it.
 */
export function lineupProblems(gameId: number, teamId: number): string[] {
  const onCourt = new Set(store.players.forGame(gameId).filter(p => p.teamId === teamId && p.isStarter).map(p => p.id));
  const name = (id: number | null) => { const p = id != null ? store.players.get(id) : null; return p ? `#${p.jerseyNumber} ${p.lastName}` : "A player"; };
  const at = (e: LSStatEvent) => `Q${e.period} ${Math.floor(e.clockSeconds / 60)}:${String(e.clockSeconds % 60).padStart(2, "0")}`;
  const problems: string[] = [];
  const subs = store.statEvents.forGame(gameId)
    .filter(e => e.teamId === teamId && (e.eventType === "sub_in" || e.eventType === "sub_out"))
    .sort(byOrder);
  for (const e of subs) {
    if (e.playerId == null) continue;
    if (e.eventType === "sub_out") {
      if (!onCourt.has(e.playerId)) problems.push(`${name(e.playerId)} comes off at ${at(e)} but was not on the court`);
      onCourt.delete(e.playerId);
    } else {
      if (onCourt.has(e.playerId)) problems.push(`${name(e.playerId)} goes on at ${at(e)} but was already on the court`);
      onCourt.add(e.playerId);
    }
  }
  return problems;
}

export function rebuildPlayByPlay(gameId: number): void {
  const game = store.games.get(gameId);
  if (!game) return;

  const teams = store.teams.forGame(gameId);
  const home = teams.find(t => t.isHome);
  const away = teams.find(t => !t.isHome);
  if (!home || !away) return;

  const players = store.players.forGame(gameId);
  const playerMap = new Map(players.map(p => [p.id, p]));
  const teamMap = new Map(teams.map(t => [t.id, t]));

  const events = store.statEvents.forGame(gameId).sort(byOrder);

  store.playByPlay.deleteForGame(gameId);

  let homeScore = 0;
  let awayScore = 0;
  let possessionTeamId: number | null = null;
  // Alternating possession: the opening tip's loser holds the arrow, and it
  // flips each time it is used (see arrowTeam in game-state.ts).
  let arrow: number | null = null;
  const otherTeamId = (id: number) => (id === home.id ? away.id : home.id);

  for (const ev of events) {
    let effect = computePossessionEffect({
      eventType: ev.eventType,
      eventTeamId: ev.teamId,
      ftSequenceIndex: ev.ftSequenceIndex,
      ftSequenceTotal: ev.ftSequenceTotal,
      homeTeamId: home.id,
      awayTeamId: away.id,
      currentPossessionTeamId: possessionTeamId,
    });

    if (ev.eventType === "jump_ball" && ev.teamId != null) {
      arrow = otherTeamId(ev.teamId);
    } else if (ev.eventType === "period_start" && ev.period > 1 && arrow != null) {
      effect = { ...effect, nextPossessionTeamId: arrow };
      arrow = otherTeamId(arrow);
    }

    const next = applyScoreDelta(effect.scoreDelta, ev.teamId, home.id, homeScore, awayScore);
    homeScore = next.homeScore;
    awayScore = next.awayScore;

    const team = ev.teamId ? (teamMap.get(ev.teamId) ?? null) : null;
    const player = ev.playerId ? (playerMap.get(ev.playerId) ?? null) : null;
    const otherPlayer =
      (ev.eventType === "sub_in" || ev.eventType === "sub_out") && ev.value != null
        ? (playerMap.get(ev.value) ?? null)
        : null;

    const eventText = describeEvent({
      eventType: ev.eventType,
      team,
      player,
      period: ev.period,
      clockSeconds: ev.clockSeconds,
      ftSequenceIndex: ev.ftSequenceIndex,
      ftSequenceTotal: ev.ftSequenceTotal,
      otherPlayer,
      qualifiers: ev.qualifiers,
      periodCount: game.periodCount,
    });

    store.playByPlay.create({
      gameId,
      statEventId: ev.id,
      teamId: ev.teamId,
      playerId: ev.playerId,
      period: ev.period,
      clockSeconds: ev.clockSeconds,
      possessionTeamId,
      possessionEnded: effect.possessionEnded ? "true" : "false",
      homeScore,
      awayScore,
      eventText,
      // Keep the pbp row's flag in sync with its source stat event, mirroring
      // the server's rebuildPlayByPlay.
      needsReview: ev.needsReview,
    });

    if (effect.nextPossessionTeamId !== undefined) {
      possessionTeamId = effect.nextPossessionTeamId;
    }
  }

  store.games.update(gameId, { possessionTeamId });
}

function buildBoxScore(gameId: number): HandlerResult {
  const game = store.games.get(gameId);
  if (!game) return notFound("Game not found");

  const teams = store.teams.forGame(gameId);
  const home = teams.find(t => t.isHome);
  const away = teams.find(t => !t.isHome);
  if (!home || !away) return badRequest("Game must have both home and away teams");

  const allPlayers = store.players.forGame(gameId);
  const events = store.statEvents.forGame(gameId);

  const lineByPlayer = new Map<number, StatLine>();
  for (const p of allPlayers) {
    lineByPlayer.set(p.id, emptyStatLine(p));
  }
  // Stats credited to the team rather than a player (team rebounds, team
  // turnovers, bench technicals) get their own line, so totals include them.
  const teamLineByTeam = new Map<number, StatLine>();
  for (const t of teams) {
    teamLineByTeam.set(t.id, emptyStatLine({ id: 0, teamId: t.id, firstName: "", lastName: "Team", jerseyNumber: "" }));
  }
  for (const ev of events) {
    if (ev.playerId == null) {
      const teamLine = ev.teamId != null ? teamLineByTeam.get(ev.teamId) : undefined;
      if (teamLine) applyEvent(teamLine, ev);
      continue;
    }
    const line = lineByPlayer.get(ev.playerId);
    if (!line) continue;
    applyEvent(line, ev);
  }

  const pbpRows = store.playByPlay.forGame(gameId).sort((a, b) => a.id - b.id);
  const possessionsForTeam = (teamId: number) => pbpRows.filter(r => r.possessionTeamId === teamId).length;

  const lastPbp = pbpRows[pbpRows.length - 1];
  const homePoints = lastPbp?.homeScore ?? 0;
  const awayPoints = lastPbp?.awayScore ?? 0;

  const time = playingTime(inGameOrder(events), allPlayers, gameRules(game),
    { period: game.currentPeriod, clockSeconds: game.status === "setup" ? game.periodDurationMins * 60 : game.clockSeconds });

  // The box score is the players in this game: the ones ticked as playing, plus
  // anyone who has a recorded play (so taking someone off the roster later never
  // hides stats they already have). Linked players who were never in it stay off.
  const hasPlays = new Set(events.filter(e => e.playerId != null).map(e => e.playerId as number));

  const buildTeam = (team: typeof home, totalPoints: number) => {
    const lines = allPlayers
      .filter(p => p.teamId === team.id)
      .filter(p => p.isActive || hasPlays.has(p.id))
      .filter(p => lineByPlayer.has(p.id))
      .map(p => ({
        ...lineByPlayer.get(p.id)!,
        isStarter: p.isStarter,
        secondsPlayed: time.get(p.id)?.seconds ?? 0,
        plusMinus: time.get(p.id)?.plusMinus ?? 0,
      }));
    return {
      teamId: team.id,
      name: team.name,
      abbreviation: team.abbreviation,
      isHome: team.isHome,
      totalPoints,
      possessions: possessionsForTeam(team.id),
      players: lines,
      teamLine: teamLineByTeam.get(team.id)!,
      teamTotals: teamTotals([...lines, teamLineByTeam.get(team.id)!], team.id),
    };
  };

  return ok({ gameId, home: buildTeam(home, homePoints), away: buildTeam(away, awayPoints) });
}

function seedSampleGame(): HandlerResult {
  const now = new Date().toISOString();
  const game = store.games.create({
    competition: "Sample League",
    venue: "Replit Arena",
    captureMode: "complex",
    periodCount: 4,
    periodDurationMins: 10,
    clockSeconds: 600,
    status: "active",
    date: now,
  });

  const home = store.teams.create({
    gameId: game.id,
    name: "Replit Hawks",
    abbreviation: "RHK",
    colorPrimary: "#f26207",
    colorSecondary: "#0a0a0a",
    isHome: true,
    logoUrl: null,
  });
  const away = store.teams.create({
    gameId: game.id,
    name: "Pixel Pacers",
    abbreviation: "PXP",
    colorPrimary: "#005bb5",
    colorSecondary: "#fde047",
    isHome: false,
    logoUrl: null,
  });

  const positions = ["G", "G", "F", "F", "C", "G", "F", "G"];

  const homeNames = [
    { first: "Marcus", last: "Williams" },
    { first: "DeShawn", last: "Taylor" },
    { first: "Jordan", last: "Carter" },
    { first: "Tre", last: "Robinson" },
    { first: "Malik", last: "Johnson" },
    { first: "Chris", last: "Davis" },
    { first: "Andre", last: "Brown" },
    { first: "Kevin", last: "White" },
  ];
  const awayNames = [
    { first: "Jaylen", last: "Thompson" },
    { first: "Darius", last: "Harris" },
    { first: "Isaiah", last: "Martin" },
    { first: "Cameron", last: "Lee" },
    { first: "Bryce", last: "Wilson" },
    { first: "Elijah", last: "Moore" },
    { first: "Xavier", last: "Jackson" },
    { first: "Zion", last: "Anderson" },
  ];

  const homePlayers = homeNames.map((n, i) =>
    store.players.create({
      teamId: home.id,
      jerseyNumber: String(i + 4),
      firstName: n.first,
      lastName: n.last,
      position: positions[i],
      isStarter: i < 5,
      headshotUrl: null,
      isActive: true,
    })
  );
  const awayPlayers = awayNames.map((n, i) =>
    store.players.create({
      teamId: away.id,
      jerseyNumber: String(i + 4),
      firstName: n.first,
      lastName: n.last,
      position: positions[i],
      isStarter: i < 5,
      headshotUrl: null,
      isActive: true,
    })
  );

  const homeStarters = homePlayers.slice(0, 5);
  const awayStarters = awayPlayers.slice(0, 5);

  const sampleEvents: Array<{
    teamId: number;
    playerId: number;
    eventType: string;
    value: number;
    clockSeconds: number;
    ftSeqIdx?: number;
    ftSeqTotal?: number;
  }> = [
    { teamId: home.id, playerId: homeStarters[0].id, eventType: "2ptm", value: 2, clockSeconds: 575 },
    { teamId: away.id, playerId: awayStarters[1].id, eventType: "2ptm", value: 2, clockSeconds: 555 },
    { teamId: home.id, playerId: homeStarters[2].id, eventType: "3ptm", value: 3, clockSeconds: 540 },
    { teamId: away.id, playerId: awayStarters[0].id, eventType: "3pta", value: 0, clockSeconds: 520 },
    { teamId: home.id, playerId: homeStarters[4].id, eventType: "dreb", value: 0, clockSeconds: 518 },
    { teamId: home.id, playerId: homeStarters[1].id, eventType: "ast", value: 0, clockSeconds: 510 },
    { teamId: home.id, playerId: homeStarters[3].id, eventType: "2ptm", value: 2, clockSeconds: 502 },
    { teamId: away.id, playerId: awayStarters[2].id, eventType: "tov", value: 0, clockSeconds: 490 },
    { teamId: home.id, playerId: homeStarters[0].id, eventType: "stl", value: 0, clockSeconds: 490 },
    { teamId: home.id, playerId: homeStarters[0].id, eventType: "ftm", value: 1, clockSeconds: 480, ftSeqIdx: 1, ftSeqTotal: 2 },
    { teamId: home.id, playerId: homeStarters[0].id, eventType: "ftm", value: 1, clockSeconds: 480, ftSeqIdx: 2, ftSeqTotal: 2 },
    { teamId: away.id, playerId: awayStarters[3].id, eventType: "2ptm", value: 2, clockSeconds: 460 },
    { teamId: away.id, playerId: awayStarters[4].id, eventType: "oreb", value: 0, clockSeconds: 445 },
    { teamId: away.id, playerId: awayStarters[1].id, eventType: "3ptm", value: 3, clockSeconds: 440 },
    { teamId: home.id, playerId: homeStarters[2].id, eventType: "blk", value: 0, clockSeconds: 425 },
    { teamId: home.id, playerId: homeStarters[4].id, eventType: "dreb", value: 0, clockSeconds: 424 },
    { teamId: home.id, playerId: homeStarters[3].id, eventType: "2ptm", value: 2, clockSeconds: 410 },
    { teamId: away.id, playerId: awayStarters[0].id, eventType: "pf", value: 0, clockSeconds: 395 },
    { teamId: home.id, playerId: homeStarters[1].id, eventType: "ftm", value: 1, clockSeconds: 390, ftSeqIdx: 1, ftSeqTotal: 2 },
    { teamId: home.id, playerId: homeStarters[1].id, eventType: "fta", value: 0, clockSeconds: 390, ftSeqIdx: 2, ftSeqTotal: 2 },
    { teamId: away.id, playerId: awayStarters[4].id, eventType: "dreb", value: 0, clockSeconds: 388 },
    { teamId: away.id, playerId: awayStarters[3].id, eventType: "2ptm", value: 2, clockSeconds: 370 },
  ];

  for (const ev of sampleEvents) {
    const currentGame = store.games.get(game.id)!;
    const effect = computePossessionEffect({
      eventType: ev.eventType,
      eventTeamId: ev.teamId,
      ftSequenceIndex: ev.ftSeqIdx ?? null,
      ftSequenceTotal: ev.ftSeqTotal ?? null,
      homeTeamId: home.id,
      awayTeamId: away.id,
      currentPossessionTeamId: currentGame.possessionTeamId,
    });

    const pbpRows = store.playByPlay.forGame(game.id).sort((a, b) => a.id - b.id);
    const lastPbp = pbpRows[pbpRows.length - 1];
    const prevHome = lastPbp?.homeScore ?? 0;
    const prevAway = lastPbp?.awayScore ?? 0;
    const { homeScore, awayScore } = applyScoreDelta(effect.scoreDelta, ev.teamId, home.id, prevHome, prevAway);

    const statEvent = store.statEvents.create({
      gameId: game.id,
      teamId: ev.teamId,
      playerId: ev.playerId,
      period: 1,
      clockSeconds: ev.clockSeconds,
      eventType: ev.eventType,
      value: ev.value,
      ftSequenceIndex: ev.ftSeqIdx ?? null,
      ftSequenceTotal: ev.ftSeqTotal ?? null,
      possessionTeamId: currentGame.possessionTeamId,
      pairEventId: null,
      needsReview: false,
    });

    const team = [home, away].find(t => t.id === ev.teamId) ?? null;
    const player = [...homePlayers, ...awayPlayers].find(p => p.id === ev.playerId) ?? null;

    const eventText = describeEvent({
      eventType: ev.eventType,
      team,
      player,
      period: 1,
      clockSeconds: ev.clockSeconds,
      ftSequenceIndex: ev.ftSeqIdx ?? null,
      ftSequenceTotal: ev.ftSeqTotal ?? null,
    });

    store.playByPlay.create({
      gameId: game.id,
      statEventId: statEvent.id,
      teamId: ev.teamId,
      playerId: ev.playerId,
      period: 1,
      clockSeconds: ev.clockSeconds,
      possessionTeamId: currentGame.possessionTeamId,
      possessionEnded: effect.possessionEnded ? "true" : "false",
      homeScore,
      awayScore,
      eventText,
      needsReview: false,
    });

    if (effect.nextPossessionTeamId !== undefined) {
      store.games.update(game.id, { possessionTeamId: effect.nextPossessionTeamId });
    }
  }

  store.games.update(game.id, { clockSeconds: 370, currentPeriod: 1 });

  return ok(store.games.get(game.id), 201);
}

/** Games with the two team names attached, for lists ("Hawks v Wolves"). */
function gamesWithTeams(games: LSGame[]) {
  const teams = store.teams.list();
  return games.map((g) => ({
    ...g,
    homeTeamName: teams.find(t => t.gameId === g.id && t.isHome)?.name ?? null,
    awayTeamName: teams.find(t => t.gameId === g.id && !t.isHome)?.name ?? null,
  }));
}

// URL pattern matching
const patterns = {
  listGames: /^\/api\/games$/,
  createGame: /^\/api\/games$/,
  getGame: /^\/api\/games\/(\d+)$/,
  updateGame: /^\/api\/games\/(\d+)$/,
  updateClock: /^\/api\/games\/(\d+)\/clock$/,
  listTeams: /^\/api\/games\/(\d+)\/teams$/,
  createTeam: /^\/api\/games\/(\d+)\/teams$/,
  updateTeam: /^\/api\/teams\/(\d+)$/,
  listGamePlayers: /^\/api\/games\/(\d+)\/players$/,
  createPlayer: /^\/api\/teams\/(\d+)\/players$/,
  updatePlayer: /^\/api\/players\/(\d+)$/,
  deletePlayer: /^\/api\/players\/(\d+)$/,
  listStatEvents: /^\/api\/games\/(\d+)\/stats$/,
  recordStatEvent: /^\/api\/games\/(\d+)\/stats$/,
  deleteStatEvent: /^\/api\/stats\/(\d+)$/,
  listPlayByPlay: /^\/api\/games\/(\d+)\/play-by-play$/,
  getBoxScore: /^\/api\/games\/(\d+)\/box-score$/,
  getPossessions: /^\/api\/games\/(\d+)\/possessions$/,
  seed: /^\/api\/seed$/,
  health: /^\/api\/healthz$/,
};

export async function handleLocalRequest(
  method: string,
  path: string,
  body: unknown,
): Promise<HandlerResult> {
  // Strip query string
  const pathname = path.split("?")[0];
  const m = method.toUpperCase();
  let match: RegExpMatchArray | null;

  // Health check
  if (m === "GET" && patterns.health.test(pathname)) {
    return ok({ status: "ok (local mode)" });
  }

  // Seed
  if (m === "POST" && patterns.seed.test(pathname)) {
    return seedSampleGame();
  }

  // List games
  if (m === "GET" && patterns.listGames.test(pathname)) {
    return ok(gamesWithTeams(store.games.list()));
  }

  // Create game
  if (m === "POST" && patterns.createGame.test(pathname)) {
    const data = (body ?? {}) as Partial<LSGame>;
    const now = new Date().toISOString();
    const periodDuration = typeof data.periodDurationMins === "number" ? data.periodDurationMins : 10;
    const game = store.games.create({
      competition: (data as { competition?: string }).competition ?? null,
      venue: (data as { venue?: string }).venue ?? null,
      date: (data as { date?: string }).date ?? now,
      captureMode: (data as { captureMode?: "simple" | "complex" }).captureMode ?? "complex",
      periodCount: typeof (data as { periodCount?: number }).periodCount === "number" ? (data as { periodCount?: number }).periodCount : 4,
      periodDurationMins: periodDuration,
      clockSeconds: periodDuration * 60,
    });
    return ok(game, 201);
  }

  // Get game
  match = pathname.match(/^\/api\/games\/(\d+)$/);
  if (m === "GET" && match) {
    const gameId = Number(match[1]);
    const game = store.games.get(gameId);
    if (!game) return notFound("Game not found");
    return ok(game);
  }

  // Delete game (league admins; the server enforces it when the delete syncs)
  match = pathname.match(/^\/api\/games\/(\d+)$/);
  if (m === "DELETE" && match) {
    if (!store.games.delete(Number(match[1]))) return notFound("Game not found");
    return { status: 204, body: null };
  }

  // Update game
  match = pathname.match(/^\/api\/games\/(\d+)$/);
  if ((m === "PATCH" || m === "PUT") && match) {
    const gameId = Number(match[1]);
    const data = (body ?? {}) as Partial<LSGame>;
    const updated = store.games.update(gameId, data);
    if (!updated) return notFound("Game not found");
    return ok(updated);
  }

  // Update clock
  match = pathname.match(/^\/api\/games\/(\d+)\/clock$/);
  if ((m === "PATCH" || m === "PUT") && match) {
    const gameId = Number(match[1]);
    const data = (body ?? {}) as { clockSeconds?: number; currentPeriod?: number };
    const updated = store.games.update(gameId, {
      ...(data.clockSeconds !== undefined ? { clockSeconds: data.clockSeconds } : {}),
      ...(data.currentPeriod !== undefined ? { currentPeriod: data.currentPeriod } : {}),
    });
    if (!updated) return notFound("Game not found");
    return ok(updated);
  }

  // List teams
  match = pathname.match(/^\/api\/games\/(\d+)\/teams$/);
  if (m === "GET" && match) {
    return ok(store.teams.forGame(Number(match[1])));
  }

  // Create team
  match = pathname.match(/^\/api\/games\/(\d+)\/teams$/);
  if (m === "POST" && match) {
    const gameId = Number(match[1]);
    const data = (body ?? {}) as Partial<{ name: string; abbreviation: string; colorPrimary: string; colorSecondary: string; logoUrl: string | null; isHome: boolean; siteTeamId: string | null }>;
    const team = store.teams.create({
      siteTeamId: data.siteTeamId ?? null,
      gameId,
      name: data.name ?? "",
      abbreviation: data.abbreviation ?? "",
      colorPrimary: data.colorPrimary ?? "#ffffff",
      colorSecondary: data.colorSecondary ?? "#000000",
      logoUrl: data.logoUrl ?? null,
      isHome: data.isHome ?? false,
    });
    return ok(team, 201);
  }

  // Update team
  match = pathname.match(/^\/api\/teams\/(\d+)$/);
  if ((m === "PATCH" || m === "PUT") && match) {
    const teamId = Number(match[1]);
    const data = (body ?? {}) as Partial<{
      name: string;
      abbreviation: string;
      colorPrimary: string;
      colorSecondary: string;
      logoUrl: string | null;
      isHome: boolean;
      siteTeamId: string | null;
    }>;
    const updated = store.teams.update(teamId, data);
    if (!updated) return notFound("Team not found");
    return ok(updated);
  }

  // List game players
  match = pathname.match(/^\/api\/games\/(\d+)\/players$/);
  if (m === "GET" && match) {
    return ok(store.players.forGame(Number(match[1])));
  }

  // Create player
  match = pathname.match(/^\/api\/teams\/(\d+)\/players$/);
  if (m === "POST" && match) {
    const teamId = Number(match[1]);
    const data = (body ?? {}) as Partial<{ jerseyNumber: string; firstName: string; lastName: string; position: string | null; headshotUrl: string | null; isStarter: boolean; isActive: boolean; sitePlayerId: string | null }>;
    const player = store.players.create({
      sitePlayerId: data.sitePlayerId ?? null,
      teamId,
      jerseyNumber: data.jerseyNumber ?? "",
      firstName: data.firstName ?? "",
      lastName: data.lastName ?? "",
      position: data.position ?? null,
      headshotUrl: data.headshotUrl ?? null,
      isStarter: data.isStarter ?? false,
      isActive: data.isActive ?? true,
    });
    return ok(player, 201);
  }

  // Update player
  match = pathname.match(/^\/api\/players\/(\d+)$/);
  if ((m === "PATCH" || m === "PUT") && match) {
    const playerId = Number(match[1]);
    const data = (body ?? {}) as Partial<{
      jerseyNumber: string;
      firstName: string;
      lastName: string;
      position: string | null;
      headshotUrl: string | null;
      isActive: boolean;
      isStarter: boolean;
      sitePlayerId: string | null;
    }>;
    const updated = store.players.update(playerId, data);
    if (!updated) return notFound("Player not found");
    return ok(updated);
  }

  // Delete player
  match = pathname.match(/^\/api\/players\/(\d+)$/);
  if (m === "DELETE" && match) {
    const playerId = Number(match[1]);
    const p = store.players.get(playerId);
    if (p) {
      const gameId = store.teams.get(p.teamId)?.gameId;
      if (gameId != null && store.statEvents.allForGame(gameId).some(e => e.playerId === playerId)) {
        return badRequest("This player has recorded stats — mark them inactive instead of removing them");
      }
    }
    const deleted = store.players.delete(playerId);
    if (!deleted) return notFound("Player not found");
    return { status: 204, body: null };
  }

  // List stat events — newest first so statEvents[0] is the latest (used by undo)
  match = pathname.match(/^\/api\/games\/(\d+)\/stats$/);
  if (m === "GET" && match) {
    const events = store.statEvents.forGame(Number(match[1])).sort((a, b) => byOrder(b, a));
    return ok(events);
  }

  // Record stat event
  match = pathname.match(/^\/api\/games\/(\d+)\/stats$/);
  if (m === "POST" && match) {
    const gameId = Number(match[1]);
    const data = (body ?? {}) as {
      teamId?: number | null;
      playerId?: number | null;
      period: number;
      clockSeconds: number;
      eventType: string;
      value?: number;
      ftSequenceIndex?: number | null;
      ftSequenceTotal?: number | null;
      shotZone?: string | null;
      shotX?: number | null;
      shotY?: number | null;
      qualifiers?: string[] | null;
      /** A missed play added after the fact: placed by its game time, and the live clock, period and possession are left alone. */
      retro?: boolean;
      /** With retro: goes straight before this play, at its game time (the shot a block stopped). */
      beforeId?: number;
    };

    // Substitutions are an indivisible pair validated against the live
    // lineup — they must go through POST /api/games/:gameId/substitutions,
    // never this generic event-creation route, or a lone unpaired sub event
    // could desync the derived on-court lineup.
    if (data.eventType === "sub_in" || data.eventType === "sub_out") {
      return badRequest(
        "Substitutions must be created via POST /api/games/:gameId/substitutions, not this endpoint",
      );
    }

    const game = store.games.get(gameId);
    if (!game) return notFound("Game not found");

    const teams = store.teams.forGame(gameId);
    const home = teams.find(t => t.isHome);
    const away = teams.find(t => !t.isHome);
    if (!home || !away) return badRequest("Game must have both home and away teams");

    const effect = computePossessionEffect({
      eventType: data.eventType,
      eventTeamId: data.teamId ?? null,
      ftSequenceIndex: data.ftSequenceIndex ?? null,
      ftSequenceTotal: data.ftSequenceTotal ?? null,
      homeTeamId: home.id,
      awayTeamId: away.id,
      currentPossessionTeamId: game.possessionTeamId,
    });

    const pbpRows = store.playByPlay.forGame(gameId).sort((a, b) => a.id - b.id);
    const lastPbp = pbpRows[pbpRows.length - 1];
    const prevHome = lastPbp?.homeScore ?? 0;
    const prevAway = lastPbp?.awayScore ?? 0;
    const { homeScore, awayScore } = applyScoreDelta(effect.scoreDelta, data.teamId ?? null, home.id, prevHome, prevAway);

    const hasXY = typeof data.shotX === "number" && typeof data.shotY === "number";
    const retro = data.retro === true;
    const before = retro && data.beforeId != null ? store.statEvents.forGame(gameId).find(e => e.id === data.beforeId) : undefined;
    if (before) { data.period = before.period; data.clockSeconds = before.clockSeconds; }
    const statEvent = store.statEvents.create({
      ...(retro ? { orderKey: before ? orderKeyBefore(before) : orderKeyForTime(gameId, data.period, data.clockSeconds) } : {}),
      gameId,
      teamId: data.teamId ?? null,
      playerId: data.playerId ?? null,
      period: data.period,
      clockSeconds: data.clockSeconds,
      eventType: data.eventType,
      value: data.value ?? 0,
      shotZone: data.shotZone ?? null,
      shotX: hasXY ? data.shotX! : null,
      shotY: hasXY ? data.shotY! : null,
      ftSequenceIndex: data.ftSequenceIndex ?? null,
      ftSequenceTotal: data.ftSequenceTotal ?? null,
      qualifiers: (data.qualifiers ?? []).filter(q => /^[a-z0-9_]+$/.test(q)).slice(0, 6),
      possessionTeamId: game.possessionTeamId,
      pairEventId: null,
      needsReview: false,
    });

    if (retro) {
      // Scores and possession for every play after it change too: replay the lot.
      rebuildPlayByPlay(gameId);
      const row = store.playByPlay.forGame(gameId).find(r => r.statEventId === statEvent.id) ?? null;
      return ok({ statEvent, playByPlay: row, game: store.games.get(gameId)! }, 201);
    }

    const team = data.teamId ? (teams.find(t => t.id === data.teamId) ?? null) : null;
    const player = data.playerId ? (store.players.get(data.playerId)) : null;

    const eventText = describeEvent({
      eventType: data.eventType,
      team,
      player,
      period: data.period,
      clockSeconds: data.clockSeconds,
      ftSequenceIndex: data.ftSequenceIndex ?? null,
      ftSequenceTotal: data.ftSequenceTotal ?? null,
      qualifiers: statEvent.qualifiers,
      periodCount: game.periodCount,
    });

    const pbp = store.playByPlay.create({
      gameId,
      statEventId: statEvent.id,
      teamId: data.teamId ?? null,
      playerId: data.playerId ?? null,
      period: data.period,
      clockSeconds: data.clockSeconds,
      possessionTeamId: game.possessionTeamId,
      possessionEnded: effect.possessionEnded ? "true" : "false",
      homeScore,
      awayScore,
      eventText,
      needsReview: false,
    });

    const gameUpdates: Partial<LSGame> = {
      clockSeconds: data.clockSeconds,
      currentPeriod: data.period,
    };
    if (effect.nextPossessionTeamId !== undefined) {
      gameUpdates.possessionTeamId = effect.nextPossessionTeamId;
    }
    let updatedGame = store.games.update(gameId, gameUpdates)!;
    // The possession arrow depends on the whole sequence, so replay it when
    // one of the two events that use it comes in.
    if (data.eventType === "jump_ball" || data.eventType === "period_start") {
      rebuildPlayByPlay(gameId);
      updatedGame = store.games.get(gameId)!;
    }

    return ok({ statEvent, playByPlay: pbp, game: updatedGame }, 201);
  }

  // Update stat event (correct an existing PBP entry)
  match = pathname.match(/^\/api\/stats\/(\d+)$/);
  if ((m === "PATCH" || m === "PUT") && match) {
    const statEventId = Number(match[1]);
    const target = store.statEvents.get(statEventId);
    if (!target) return notFound("Stat event not found");

    const data = (body ?? {}) as Partial<{
      teamId: number | null;
      playerId: number | null;
      eventType: string;
      period: number;
      clockSeconds: number;
      value: number;
      shotZone: string | null;
      shotX: number | null;
      shotY: number | null;
      qualifiers: string[];
      needsReview: boolean;
    }>;

    // Toggling the review flag is allowed on any event, including a
    // substitution — it's advisory metadata, not part of the pair's
    // identity, so it doesn't need the same protection as the fields below.
    const isReviewFlagOnlyPatch = Object.keys(data).every(k => k === "needsReview");

    // Substitutions are an indivisible pair; editing one side independently
    // could desync it from its pair and corrupt the derived on-court lineup.
    // Scorers correct a substitution by deleting it (removes both sides) and
    // re-recording it via POST /api/games/:gameId/substitutions.
    const effectiveEventTypeForGuard = data.eventType !== undefined ? data.eventType : target.eventType;
    const touchesSub = target.eventType === "sub_in" || target.eventType === "sub_out"
      || effectiveEventTypeForGuard === "sub_in" || effectiveEventTypeForGuard === "sub_out";
    // The one correction a sub allows is its time: both halves of the swap move together.
    const onlyTimeChange = target.eventType === "sub_in" || target.eventType === "sub_out"
      ? effectiveEventTypeForGuard === target.eventType
        && (data.teamId === undefined || data.teamId === target.teamId)
        && (data.playerId === undefined || data.playerId === target.playerId)
        && (data.period !== undefined || data.clockSeconds !== undefined)
      : false;
    if (!isReviewFlagOnlyPatch && touchesSub && !onlyTimeChange) {
      return badRequest("A substitution's players can't be edited — delete it and add the right one with Add play. Its time can be changed.");
    }
    if (!isReviewFlagOnlyPatch && touchesSub && onlyTimeChange) {
      if (target.voidedAt) return badRequest("This event was already removed or corrected");
      const period = data.period ?? target.period;
      const clockSeconds = data.clockSeconds ?? target.clockSeconds;
      if (period === target.period && clockSeconds === target.clockSeconds) return ok(target);
      const partner = target.pairEventId != null ? store.statEvents.get(target.pairEventId) : null;
      const partnerLive = partner && !partner.voidedAt ? partner : null;
      const key = orderKeyForTime(target.gameId, period, clockSeconds, [target.id, ...(partnerLive ? [partnerLive.id] : [])]);
      const moved = store.statEvents.replace(target.id, { period, clockSeconds, orderKey: key });
      const movedPartner = partnerLive ? store.statEvents.replace(partnerLive.id, { period, clockSeconds, orderKey: key }) : null;
      if (moved && movedPartner) {
        store.statEvents.update(moved.id, { pairEventId: movedPartner.id });
        store.statEvents.update(movedPartner.id, { pairEventId: moved.id });
      }
      rebuildPlayByPlay(target.gameId);
      return ok({ ...(moved ?? target), warnings: target.teamId != null ? lineupProblems(target.gameId, target.teamId) : [] });
    }

    const teams = store.teams.forGame(target.gameId);

    if (data.teamId !== undefined && data.teamId !== null) {
      if (!teams.some(t => t.id === data.teamId)) {
        return badRequest("teamId does not belong to this game");
      }
    }

    // Validate the effective post-patch state, so that changing teamId alone
    // still re-checks the existing playerId.
    const effectiveTeamId = data.teamId !== undefined ? data.teamId : target.teamId;
    const effectivePlayerId = data.playerId !== undefined ? data.playerId : target.playerId;

    if (effectivePlayerId != null) {
      const p = store.players.get(effectivePlayerId);
      if (!p) return notFound("Player not found");
      if (!teams.some(t => t.id === p.teamId)) {
        return badRequest("Player does not belong to this game");
      }
      if (effectiveTeamId == null) {
        return badRequest("Cannot clear teamId while a player is still assigned");
      }
      if (p.teamId !== effectiveTeamId) {
        return badRequest("Player does not belong to the given team");
      }
    }

    if (target.voidedAt) return badRequest("This event was already removed or corrected");

    // Events are never edited in place (the server rejects it too): the
    // review flag is advisory metadata, anything else voids the event and
    // records a corrected copy in the same position in the sequence.
    let updated;
    if (isReviewFlagOnlyPatch) {
      updated = store.statEvents.update(statEventId, { needsReview: data.needsReview });
    } else {
      const changes: Parameters<typeof store.statEvents.replace>[1] = {};
      if (data.teamId !== undefined) changes.teamId = data.teamId;
      if (data.playerId !== undefined) changes.playerId = data.playerId;
      if (data.eventType !== undefined) changes.eventType = data.eventType;
      // Tags describe the original kind of event; they don't carry over to a different one.
      if (data.eventType !== undefined && data.eventType !== target.eventType) changes.qualifiers = [];
      if (data.qualifiers !== undefined) changes.qualifiers = data.qualifiers.filter(q => /^[a-z0-9_]+$/.test(q)).slice(0, 6);
      if (data.period !== undefined) changes.period = data.period;
      if (data.clockSeconds !== undefined) changes.clockSeconds = data.clockSeconds;
      if (data.value !== undefined) changes.value = data.value;
      if (data.shotZone !== undefined) changes.shotZone = data.shotZone;
      if (data.shotX !== undefined && data.shotY !== undefined) {
        changes.shotX = data.shotX;
        changes.shotY = data.shotY;
      }
      // A shot location only belongs on a field-goal attempt.
      const finalType = changes.eventType ?? target.eventType;
      if (!["2ptm", "2pta", "3ptm", "3pta"].includes(finalType)) {
        changes.shotZone = null;
        changes.shotX = null;
        changes.shotY = null;
      }
      if (data.needsReview !== undefined) changes.needsReview = data.needsReview;
      // A new time puts the play in its place in the sequence, not in its old slot.
      const movedTime = (changes.period !== undefined && changes.period !== target.period)
        || (changes.clockSeconds !== undefined && changes.clockSeconds !== target.clockSeconds);
      if (movedTime) {
        changes.orderKey = orderKeyForTime(target.gameId, changes.period ?? target.period, changes.clockSeconds ?? target.clockSeconds, [target.id]);
      }
      updated = store.statEvents.replace(statEventId, changes);
    }
    if (!updated) return notFound("Stat event not found");

    rebuildPlayByPlay(target.gameId);
    return ok(updated);
  }

  // Delete stat event
  match = pathname.match(/^\/api\/stats\/(\d+)$/);
  if (m === "DELETE" && match) {
    const statEventId = Number(match[1]);
    const ev = store.statEvents.get(statEventId);
    if (!ev) return notFound("Stat event not found");
    const gameId = ev.gameId;

    // Substitutions are an indivisible pair: deleting one side without the
    // other would leave a dangling sub_in/sub_out event and desync the
    // derived on-court lineup, so always delete both rows together.
    store.statEvents.void(statEventId, "removed");
    if ((ev.eventType === "sub_in" || ev.eventType === "sub_out") && ev.pairEventId != null) {
      store.statEvents.void(ev.pairEventId, "removed");
    }
    rebuildPlayByPlay(gameId);

    return { status: 204, body: null };
  }

  // Substitute players — atomic swap: validates the current on-court/bench
  // state server-side (mirrors the hosted API's /substitutions endpoint) and
  // writes both stat events + both play-by-play rows as a single pair.
  match = pathname.match(/^\/api\/games\/(\d+)\/substitutions$/);
  if (m === "POST" && match) {
    const gameId = Number(match[1]);
    const data = (body ?? {}) as {
      teamId?: number;
      outPlayerId?: number;
      inPlayerId?: number;
      period?: number;
      clockSeconds?: number;
      /** A missed sub added after the fact: validated against who was on court then, placed by game time, live clock left alone. */
      retro?: boolean;
    };

    const game = store.games.get(gameId);
    if (!game) return notFound("Game not found");

    if (
      typeof data.teamId !== "number" ||
      typeof data.outPlayerId !== "number" ||
      typeof data.inPlayerId !== "number" ||
      typeof data.period !== "number" ||
      typeof data.clockSeconds !== "number"
    ) {
      return badRequest("teamId, outPlayerId, inPlayerId, period, and clockSeconds are required");
    }
    if (data.outPlayerId === data.inPlayerId) {
      return badRequest("outPlayerId and inPlayerId must differ");
    }

    const teams = store.teams.forGame(gameId);
    const team = teams.find(t => t.id === data.teamId);
    if (!team) return badRequest("teamId does not belong to this game");

    const outPlayer = store.players.get(data.outPlayerId);
    const inPlayer = store.players.get(data.inPlayerId);
    if (!outPlayer || !inPlayer) return notFound("Player not found");
    if (outPlayer.teamId !== data.teamId || inPlayer.teamId !== data.teamId) {
      return badRequest("Both players must belong to the given team");
    }
    if (!outPlayer.isActive || !inPlayer.isActive) {
      return badRequest("Both players must be active on the roster");
    }

    // Derive the on-court set server-side (replaying sub history over
    // starters) so a stale client can't produce an invalid swap. A missed sub
    // added later is checked against the court at its own time, not now.
    const retro = data.retro === true;
    let onCourt: Set<number>;
    if (retro) {
      onCourt = onCourtAtTime(gameId, data.teamId, data.period, data.clockSeconds);
    } else {
      onCourt = new Set(
        store.players.forGame(gameId).filter(p => p.teamId === data.teamId && p.isStarter).map(p => p.id),
      );
      const subEvents = store.statEvents
        .forGame(gameId)
        .filter(e => e.teamId === data.teamId)
        .sort(byOrder);
      for (const e of subEvents) {
        if (e.eventType === "sub_in" && e.playerId != null) onCourt.add(e.playerId);
        else if (e.eventType === "sub_out" && e.playerId != null) onCourt.delete(e.playerId);
      }
    }
    if (!onCourt.has(data.outPlayerId)) return badRequest(retro ? "outPlayerId was not on court at that time" : "outPlayerId is not currently on court");
    if (onCourt.has(data.inPlayerId)) return badRequest(retro ? "inPlayerId was already on court at that time" : "inPlayerId is already on court");
    const retroKey = retro ? orderKeyForTime(gameId, data.period, data.clockSeconds) : undefined;

    const pbpRows = store.playByPlay.forGame(gameId).sort((a, b) => a.id - b.id);
    const lastPbp = pbpRows[pbpRows.length - 1];
    const homeScore = lastPbp?.homeScore ?? 0;
    const awayScore = lastPbp?.awayScore ?? 0;

    const outEvent = store.statEvents.create({
      ...(retroKey !== undefined ? { orderKey: retroKey } : {}),
      gameId,
      teamId: data.teamId,
      playerId: data.outPlayerId,
      period: data.period,
      clockSeconds: data.clockSeconds,
      eventType: "sub_out",
      value: data.inPlayerId,
      ftSequenceIndex: null,
      ftSequenceTotal: null,
      possessionTeamId: game.possessionTeamId,
      pairEventId: null,
      needsReview: false,
    });
    const inEvent = store.statEvents.create({
      ...(retroKey !== undefined ? { orderKey: retroKey } : {}),
      gameId,
      teamId: data.teamId,
      playerId: data.inPlayerId,
      period: data.period,
      clockSeconds: data.clockSeconds,
      eventType: "sub_in",
      value: data.outPlayerId,
      ftSequenceIndex: null,
      ftSequenceTotal: null,
      possessionTeamId: game.possessionTeamId,
      pairEventId: outEvent.id,
      needsReview: false,
    });
    const linkedOutEvent = store.statEvents.update(outEvent.id, { pairEventId: inEvent.id })!;

    if (retro) {
      rebuildPlayByPlay(gameId);
      return ok(
        {
          outEvent: linkedOutEvent,
          inEvent,
          game: store.games.get(gameId)!,
          // Later subs that were scored without this one may now contradict it.
          warnings: lineupProblems(gameId, data.teamId),
        },
        201,
      );
    }

    const outPbp = store.playByPlay.create({
      gameId,
      statEventId: linkedOutEvent.id,
      teamId: data.teamId,
      playerId: data.outPlayerId,
      period: data.period,
      clockSeconds: data.clockSeconds,
      possessionTeamId: game.possessionTeamId,
      possessionEnded: "false",
      homeScore,
      awayScore,
      eventText: describeEvent({
        eventType: "sub_out",
        team,
        player: outPlayer,
        period: data.period,
        clockSeconds: data.clockSeconds,
        ftSequenceIndex: null,
        ftSequenceTotal: null,
        otherPlayer: inPlayer,
      }),
      needsReview: false,
    });
    const inPbp = store.playByPlay.create({
      gameId,
      statEventId: inEvent.id,
      teamId: data.teamId,
      playerId: data.inPlayerId,
      period: data.period,
      clockSeconds: data.clockSeconds,
      possessionTeamId: game.possessionTeamId,
      possessionEnded: "false",
      homeScore,
      awayScore,
      eventText: describeEvent({
        eventType: "sub_in",
        team,
        player: inPlayer,
        period: data.period,
        clockSeconds: data.clockSeconds,
        ftSequenceIndex: null,
        ftSequenceTotal: null,
        otherPlayer: outPlayer,
      }),
      needsReview: false,
    });

    const updatedGame = store.games.update(gameId, { clockSeconds: data.clockSeconds, currentPeriod: data.period })!;

    return ok(
      {
        outEvent: linkedOutEvent,
        inEvent,
        outPlayByPlay: outPbp,
        inPlayByPlay: inPbp,
        game: updatedGame,
      },
      201,
    );
  }

  // List play-by-play (newest first to match server)
  match = pathname.match(/^\/api\/games\/(\d+)\/play-by-play$/);
  if (m === "GET" && match) {
    const pbp = store.playByPlay.forGame(Number(match[1])).sort((a, b) => b.id - a.id);
    return ok(pbp);
  }

  // Box score
  match = pathname.match(/^\/api\/games\/(\d+)\/box-score$/);
  if (m === "GET" && match) {
    return buildBoxScore(Number(match[1]));
  }

  // Possessions
  match = pathname.match(/^\/api\/games\/(\d+)\/possessions$/);
  if (m === "GET" && match) {
    const gameId = Number(match[1]);
    const game = store.games.get(gameId);
    if (!game) return notFound("Game not found");

    const teams = store.teams.forGame(gameId);
    const home = teams.find(t => t.isHome);
    const away = teams.find(t => !t.isHome);
    if (!home || !away) return badRequest("Game must have both home and away teams");

    const pbpRows = store.playByPlay.forGame(gameId);
    const homePossessions = pbpRows.filter(r => r.possessionTeamId === home.id).length;
    const awayPossessions = pbpRows.filter(r => r.possessionTeamId === away.id).length;

    return ok({
      gameId,
      currentPossessionTeamId: game.possessionTeamId ?? null,
      homeTeamId: home.id,
      awayTeamId: away.id,
      homePossessions,
      awayPossessions,
    });
  }

  // Auth bypass — return a synthetic local user.
  if (m === "GET" && pathname === "/api/auth/user") {
    return ok({
      user: {
        id: "local",
        email: "local@swish-stats.local",
        firstName: "Local",
        lastName: "Mode",
        profileImageUrl: null,
      },
    });
  }

  // Leagues — real local CRUD backed by store.leagues.
  if (m === "GET" && pathname === "/api/leagues") {
    if (LOCAL_ONLY) store.leagues.ensureSeed();
    return ok(
      store.leagues.list().map((l) => ({
        ...l,
        ownerUserId: "local",
        viewerRole: l.role as LeagueRole,
      })),
    );
  }
  if (m === "POST" && pathname === "/api/leagues") {
    const data = (body ?? {}) as { name?: unknown; season?: unknown; logoUrl?: unknown };
    const name = typeof data.name === "string" ? data.name.trim() : "";
    if (!name) return badRequest("League name is required");
    const season = typeof data.season === "string" ? data.season : null;
    const logoUrl = typeof data.logoUrl === "string" ? data.logoUrl : null;
    const created = store.leagues.create({ name, season, logoUrl });
    return ok({ ...created, ownerUserId: "local", viewerRole: "admin" as const }, 201);
  }
  if (m === "GET" && /^\/api\/leagues\/\d+$/.test(pathname)) {
    const id = Number(pathname.split("/")[3]);
    const league = store.leagues.get(id) ?? (LOCAL_ONLY ? store.leagues.ensureSeed() : null);
    if (!league) return notFound("League not found");
    return ok({ ...league, ownerUserId: "local", viewerRole: league.role });
  }
  if (m === "PATCH" && /^\/api\/leagues\/\d+$/.test(pathname)) {
    const id = Number(pathname.split("/")[3]);
    const data = (body ?? {}) as Partial<{ name: string; season: string | null; logoUrl: string | null; siteLeagueId: string | null; siteLeagueName: string | null }>;
    const updated = store.leagues.update(id, data);
    if (!updated) return notFound("League not found");
    return ok({ ...updated, ownerUserId: "local", viewerRole: updated.role });
  }
  if (m === "DELETE" && /^\/api\/leagues\/\d+$/.test(pathname)) {
    const id = Number(pathname.split("/")[3]);
    if (!store.leagues.delete(id)) return notFound("League not found");
    return ok({ ok: true });
  }
  if (m === "GET" && pathname === "/api/games") {
    return ok(gamesWithTeams(store.games.list()));
  }
  if (m === "GET" && /^\/api\/leagues\/\d+\/games$/.test(pathname)) {
    const leagueId = Number(pathname.split("/")[3]);
    return ok(gamesWithTeams(store.games.list()
      .filter((g) => g.leagueId === leagueId || (LOCAL_ONLY && g.leagueId == null))));
  }
  if (m === "GET" && /^\/api\/leagues\/\d+\/activity$/.test(pathname)) {
    const leagueId = Number(pathname.split("/")[3]);
    const qs = path.includes("?") ? path.slice(path.indexOf("?") + 1) : "";
    const limitParam = new URLSearchParams(qs).get("limit");
    const limitRaw = Number(limitParam ?? 20);
    const limit = Math.min(
      Math.max(Math.floor(Number.isFinite(limitRaw) ? limitRaw : 20), 1),
      50,
    );
    const finalized = store.games
      .list()
      .filter((g) => g.status === "final")
      .sort(
        (a, b) =>
          new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
      )
      .slice(0, limit)
      .map((g) => ({
        type: "game_finalized" as const,
        timestamp: g.updatedAt,
        gameId: g.id,
        gameLabel: g.competition || "Exhibition game",
        userId: null,
        userDisplayName: null,
        userEmail: null,
        role: null,
      }));
    void leagueId;
    return ok(finalized);
  }
  // League members: real accounts, so these go to the server (online only).
  const memberMatch = pathname.match(/^\/api\/leagues\/(\d+)\/members(?:\/([^/]+))?$/);
  if (memberMatch && !LOCAL_ONLY) {
    const league = store.leagues.get(Number(memberMatch[1]));
    if (!league) return notFound("League not found");
    const userId = memberMatch[2] ? decodeURIComponent(memberMatch[2]) : null;
    const data = (body ?? {}) as { email?: string; role?: LeagueRole };
    try {
      if (m === "GET" && !userId) return ok(await listMembers(league.uid, league.id));
      if (m === "POST" && !userId) {
        if (!data.email || !data.role) return badRequest("Email and role are required");
        await addMember(league.uid, data.email, data.role);
        const members = await listMembers(league.uid, league.id);
        return ok(members.find((x: { email: string | null }) => x.email?.toLowerCase() === data.email!.trim().toLowerCase()) ?? null, 201);
      }
      if ((m === "PATCH" || m === "PUT") && userId) {
        if (!data.role) return badRequest("Role is required");
        await updateMemberRole(league.uid, userId, data.role);
        const members = await listMembers(league.uid, league.id);
        return ok(members.find((x: { userId: string }) => x.userId === userId) ?? null);
      }
      if (m === "DELETE" && userId) {
        await removeMember(league.uid, userId);
        return { status: 204, body: null };
      }
    } catch (e) {
      const offline = e instanceof OfflineError;
      return { status: offline ? 503 : 400, body: { error: e instanceof Error ? e.message : String(e) } };
    }
  }
  if (m === "GET" && /^\/api\/leagues\/\d+\/members$/.test(pathname)) {
    return ok([
      {
        leagueId: Number(pathname.split("/")[3]),
        userId: "local",
        role: "admin",
        email: "local@swish-stats.local",
        firstName: "Local",
        lastName: "Mode",
        profileImageUrl: null,
        createdAt: new Date().toISOString(),
      },
    ]);
  }
  // Create a game inside a league — fall through to normal create flow.
  if (m === "POST" && /^\/api\/leagues\/\d+\/games$/.test(pathname)) {
    const leagueId = Number(pathname.split("/")[3]);
    const league = store.leagues.get(leagueId);
    // The league's competition rules win over the device's own defaults.
    const r = leagueRules(league);
    const created = store.games.create({
      ...(body as Record<string, unknown>),
      leagueId,
      competition: league?.name ?? null,
      captureMode: r.defaultCaptureMode,
      periodCount: r.periodCount,
      periodDurationMins: r.periodDurationMins,
      clockSeconds: r.periodDurationMins * 60,
      overtimeDurationMins: r.overtimeDurationMins,
      foulLimit: r.foulLimit,
      bonusAfterTeamFouls: r.bonusAfterTeamFouls,
      timeoutsFirstHalf: r.timeoutsFirstHalf,
      timeoutsSecondHalf: r.timeoutsSecondHalf,
      timeoutsOvertime: r.timeoutsOvertime,
    });
    return ok(created, 201);
  }

  return { status: 404, body: { error: `Local mode: no handler for ${m} ${pathname}` } };
}
