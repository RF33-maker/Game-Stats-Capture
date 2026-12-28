// Changing a shot's type after it was recorded (a dunk labelled once it's in).
// Run: node --test src/lib/shot-type-edit.test.ts
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const vite = createRequire(import.meta.url).resolve("vite");
const { build } = createRequire(vite)("esbuild") as typeof import("esbuild");

async function newApp() {
  const g = globalThis as any;
  Object.defineProperty(g, "navigator", { value: { onLine: false }, configurable: true });
  g.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  const code = (await build({
    stdin: {
      contents: `export * from "./local-store"; export { handleLocalRequest } from "./local-handler";`,
      resolveDir: fileURLToPath(new URL(".", import.meta.url)), loader: "ts",
    },
    bundle: true, write: false, format: "esm", platform: "node",
    define: { "import.meta.env.VITE_LOCAL_MODE": '"true"', "import.meta.env": "{}" },
    plugins: [{
      name: "fakes",
      setup(b) {
        b.onResolve({ filter: /^\.\/(supabase|local-persist)$/ }, a => ({ path: a.path, namespace: "fake" }));
        b.onLoad({ filter: /supabase$/, namespace: "fake" }, () => ({ contents: "export const supabase = {}; export const SUPABASE_CONFIGURED = false;" }));
        b.onLoad({ filter: /local-persist$/, namespace: "fake" }, () => ({ contents: "export const readAll = async () => new Map(); export const scheduleWrite = () => {}; export const flush = async () => {}; export const clearAll = async () => {}; export const requestPersistence = async () => true;" }));
      },
    }],
  })).outputFiles[0].text;
  const app = await import(`data:text/javascript,${encodeURIComponent(code)}`);
  await app.store.hydrate();
  app.setOutboxEnabled(true);
  return app;
}

test("a dunk labelled after the basket keeps its place, points, assist and spot, and is sent", async () => {
  const app = await newApp();
  const { store } = app;
  const call = (method: string, path: string, body?: unknown) => app.handleLocalRequest(method, path, body);
  const game = store.games.create({ status: "active", date: "2026-12-27", captureMode: "complex", periodCount: 4, periodDurationMins: 10, currentPeriod: 1, clockSeconds: 400 });
  const home = store.teams.create({ gameId: game.id, isHome: true, name: "Blanco", abbreviation: "BLA" });
  store.teams.create({ gameId: game.id, isHome: false, name: "Noir", abbreviation: "NOI" });
  const [a, b] = ["One", "Two"].map(lastName => store.players.create({ teamId: home.id, jerseyNumber: "1", firstName: "P", lastName, isStarter: true, isActive: true }));
  const play = (body: object) => call("POST", `/api/games/${game.id}/stats`, { teamId: home.id, period: 1, clockSeconds: 400, ...body });
  await play({ playerId: a.id, eventType: "2ptm", value: 2, shotX: 6, shotY: 50, shotZone: "rim", qualifiers: ["fastbreak"] });
  const shot = store.statEvents.forGame(game.id)[0];
  await play({ playerId: b.id, eventType: "ast", value: 0 });

  const res = await call("PATCH", `/api/stats/${shot.id}`, { qualifiers: ["fastbreak", "dunk"] });
  assert.equal(res.status, 200);

  const plays = store.statEvents.forGame(game.id).sort(app.byOrder);
  assert.deepEqual(plays.map((e: any) => e.eventType), ["2ptm", "ast"], "still before its assist, and only counted once");
  const { value, shotX, shotY, playerId, qualifiers, clockSeconds } = plays[0];
  assert.deepEqual({ value, shotX, shotY, playerId, qualifiers, clockSeconds },
    { value: 2, shotX: 6, shotY: 50, playerId: a.id, qualifiers: ["fastbreak", "dunk"], clockSeconds: 400 });
  const ops = store.outbox.list().filter((i: any) => i.table === "stat_events").map((i: any) => [i.uid, i.op]);
  assert.ok(ops.some(([uid, op]: string[]) => uid === shot.uid && op !== "review"), "the old copy is accounted for");
  assert.ok(ops.some(([uid, op]: string[]) => uid === plays[0].uid && op === "insert"), "the labelled shot is queued for the server");
  const feed = store.playByPlay.forGame(game.id).map((p: any) => p.eventText);
  assert.ok(feed.some((t: string) => /dunk/.test(t)), `the play-by-play says dunk: ${feed.join(" | ")}`);
});

test("a basket given to the team counts at once, and moves to the player when assigned", async () => {
  const app = await newApp();
  const { store } = app;
  const call = (method: string, path: string, body?: unknown) => app.handleLocalRequest(method, path, body);
  const game = store.games.create({ status: "active", date: "2026-12-27", captureMode: "complex", periodCount: 4, periodDurationMins: 10, currentPeriod: 1, clockSeconds: 400 });
  const home = store.teams.create({ gameId: game.id, isHome: true, name: "Blanco", abbreviation: "BLA" });
  store.teams.create({ gameId: game.id, isHome: false, name: "Noir", abbreviation: "NOI" });
  const scorer = store.players.create({ teamId: home.id, jerseyNumber: "7", firstName: "P", lastName: "One", isStarter: true, isActive: true });
  const res = await call("POST", `/api/games/${game.id}/stats`,
    { teamId: home.id, playerId: null, period: 1, clockSeconds: 400, eventType: "2ptm", value: 2, shotX: 6, shotY: 50, shotZone: "rim" });
  const box = async () => {
    const { home: h } = (await call("GET", `/api/games/${game.id}/box-score`)).body;
    return { score: h.totalPoints, total: h.teamTotals.points, team: h.teamLine.points, player: h.players[0].points };
  };
  assert.deepEqual(await box(), { score: 2, total: 2, team: 2, player: 0 });

  assert.equal((await call("PATCH", `/api/stats/${res.body.statEvent.id}`, { teamId: home.id, playerId: scorer.id })).status, 200);
  assert.deepEqual(await box(), { score: 2, total: 2, team: 0, player: 2 });
  const [shot, ...rest] = store.statEvents.forGame(game.id);
  assert.equal(rest.length, 0);
  assert.deepEqual([shot.playerId, shot.shotX, shot.clockSeconds], [scorer.id, 6, 400]);
});

test("a basket added later keeps its shot type, and can go to the team", async () => {
  const app = await newApp();
  const { store } = app;
  const game = store.games.create({ status: "active", date: "2026-12-27", captureMode: "complex", periodCount: 4, periodDurationMins: 10, currentPeriod: 1, clockSeconds: 300 });
  const home = store.teams.create({ gameId: game.id, isHome: true, name: "Blanco", abbreviation: "BLA" });
  store.teams.create({ gameId: game.id, isHome: false, name: "Noir", abbreviation: "NOI" });
  const res = await app.handleLocalRequest("POST", `/api/games/${game.id}/stats`,
    { teamId: home.id, playerId: null, period: 1, clockSeconds: 420, eventType: "2ptm", value: 2, retro: true, qualifiers: ["fastbreak", "putback_dunk"] });
  assert.equal(res.status, 201);
  assert.deepEqual(res.body.statEvent.qualifiers, ["fastbreak", "putback_dunk"]);
  assert.equal(res.body.playByPlay.homeScore, 2);
  assert.match(res.body.playByPlay.eventText, /BLA made 2-pt putback dunk \(fast break\)/);
  assert.equal(store.games.get(game.id).clockSeconds, 300, "the live clock is left alone");
});

test("a point added at halftime counts in the first half and leaves Q3 ready to start", async () => {
  const app = await newApp();
  const { store } = app;
  const game = store.games.create({ status: "active", date: "2026-12-27", captureMode: "complex", periodCount: 4, periodDurationMins: 10, currentPeriod: 2, clockSeconds: 5 });
  const home = store.teams.create({ gameId: game.id, isHome: true, name: "Blanco", abbreviation: "BLA" });
  const away = store.teams.create({ gameId: game.id, isHome: false, name: "Noir", abbreviation: "NOI" });
  const post = (body: object) => app.handleLocalRequest("POST", `/api/games/${game.id}/stats`, body);
  await post({ teamId: away.id, playerId: null, period: 2, clockSeconds: 5, eventType: "2ptm", value: 2 });
  await post({ teamId: null, playerId: null, period: 2, clockSeconds: 0, eventType: "period_end", value: 0 });
  store.games.update(game.id, { currentPeriod: 3, clockSeconds: 600 });

  const res = await post({ teamId: home.id, playerId: null, period: 2, clockSeconds: 0, eventType: "ftm", value: 1, retro: true });
  assert.equal(res.status, 201);
  assert.deepEqual([res.body.playByPlay.homeScore, res.body.playByPlay.awayScore, res.body.playByPlay.period], [1, 2, 2]);
  const after = store.games.get(game.id);
  assert.deepEqual([after.currentPeriod, after.clockSeconds, after.possessionTeamId], [3, 600, null]);
  assert.deepEqual(store.statEvents.forGame(game.id).sort(app.byOrder).map((e: any) => e.eventType), ["2ptm", "ftm", "period_end"]);
});

test("the shot a block stopped goes in just before the block", async () => {
  const app = await newApp();
  const { store } = app;
  const game = store.games.create({ status: "active", date: "2026-12-27", captureMode: "complex", periodCount: 4, periodDurationMins: 10, currentPeriod: 1, clockSeconds: 300 });
  const home = store.teams.create({ gameId: game.id, isHome: true, name: "Blanco", abbreviation: "BLA" });
  const away = store.teams.create({ gameId: game.id, isHome: false, name: "Noir", abbreviation: "NOI" });
  const post = (body: object) => app.handleLocalRequest("POST", `/api/games/${game.id}/stats`, { playerId: null, period: 1, value: 0, ...body });
  await post({ teamId: away.id, clockSeconds: 300, eventType: "2ptm", value: 2 });
  const blk = await post({ teamId: away.id, clockSeconds: 290, eventType: "blk" });
  // The clock ran on before the shooter was tapped.
  const shot = await post({ teamId: home.id, clockSeconds: 286, eventType: "3pta", retro: true, beforeId: blk.body.statEvent.id });
  assert.equal(shot.status, 201);
  assert.deepEqual([shot.body.statEvent.period, shot.body.statEvent.clockSeconds], [1, 290]);
  await post({ teamId: away.id, clockSeconds: 285, eventType: "dreb" });
  assert.deepEqual(store.statEvents.forGame(game.id).sort(app.byOrder).map((e: any) => e.eventType), ["2ptm", "3pta", "blk", "dreb"]);
  const pbp = store.playByPlay.forGame(game.id);
  assert.ok(pbp.every((r: any) => r.homeScore === 0 && r.awayScore === 2));
});

test("a miss the shooter was fouled on comes off, and two free throws go in", async () => {
  const app = await newApp();
  const { store } = app;
  const game = store.games.create({ status: "active", date: "2026-12-28", captureMode: "complex", periodCount: 4, periodDurationMins: 10, currentPeriod: 1, clockSeconds: 300 });
  const home = store.teams.create({ gameId: game.id, isHome: true, name: "Blanco", abbreviation: "BLA" });
  const away = store.teams.create({ gameId: game.id, isHome: false, name: "Noir", abbreviation: "NOI" });
  const player = store.players.create({ gameId: game.id, teamId: home.id, firstName: "A", lastName: "Shooter", jerseyNumber: "4", isStarter: true, isActive: true });
  const post = (body: object) => app.handleLocalRequest("POST", `/api/games/${game.id}/stats`, { period: 1, clockSeconds: 300, value: 0, ...body });
  const shooter = { teamId: home.id, playerId: player.id };
  const miss = await post({ ...shooter, eventType: "2pta" });
  // Labelled first, which gives the miss a new id: that is the one to take off.
  const labelled = await app.handleLocalRequest("PATCH", `/api/stats/${miss.body.statEvent.id}`, { qualifiers: ["layup"] });
  assert.equal((await app.handleLocalRequest("DELETE", `/api/stats/${labelled.body.id}`, undefined)).status, 204);
  await post({ ...shooter, eventType: "fd" });
  await post({ teamId: away.id, playerId: null, eventType: "pf", qualifiers: ["shooting"] });
  for (const i of [1, 2]) await post({ ...shooter, eventType: "ftm", value: 1, ftSequenceIndex: i, ftSequenceTotal: 2 });
  const box = (await app.handleLocalRequest("GET", `/api/games/${game.id}/box-score`, undefined)).body;
  assert.deepEqual(store.statEvents.forGame(game.id).sort(app.byOrder).map((e: any) => e.eventType), ["fd", "pf", "ftm", "ftm"]);
  assert.equal(box.home.totalPoints, 2);
  const line = box.home.players[0];
  assert.deepEqual([line.fgAttempted, line.ftMade, line.ftAttempted], [0, 2, 2], "no shot attempt is charged");
});
