import { Client } from "@colyseus/sdk";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, extra = "") => {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${name} ${extra}`);
};

const client = new Client("ws://localhost:2567");
const spectator = await client.joinOrCreate("vector_arena", { spectator: true });
const players = [];
for (let i = 0; i < 7; i++) {
  const r = await client.joinOrCreate("vector_arena", { name: `P${i + 1}` });
  r.onMessage("*", () => {});
  players.push(r);
}
await sleep(400);
const st = spectator.state;
check("6 active players only", st.players.size === 6, `size=${st.players.size}`);
let c = 0, a = 0;
st.players.forEach((p) => (p.team === "cyan" ? c++ : a++));
check("3v3 balance", c === 3 && a === 3, `cyan=${c} amber=${a}`);
check("lobby targets", st.targets.size === 8);
check("power-ups", st.powerUps.size === 4);

// Lobby shooting: shoot a range target
const p1 = players[0];
let hit = null;
p1.onMessage("hit_confirm", (m) => (hit = m));
p1.send("tag", { origin: { x: 0, y: 3, z: 0 }, hitPos: { x: 0, y: 3, z: -13 }, lobbyTargetId: "tgt-1" });
await sleep(300);
check("lobby range target hit", hit && hit.isRangeTarget === true, JSON.stringify(hit));

// Start round: new seed + chunks on terrain
const seedBefore = st.mapSeed;
p1.send("start_round", { roundIndex: 0 });
await sleep(500);
check("round playing", st.phase === "playing");
check("seed rerolled", st.mapSeed !== seedBefore, st.mapSeed);
check("chunks spawned", st.chunks.size >= 36, `n=${st.chunks.size}`);
let bad = 0;
st.chunks.forEach((ch) => { if (!Number.isFinite(ch.y) || ch.y < 0 || ch.y > 20) bad++; });
check("chunk heights sane", bad === 0, `bad=${bad}`);

// Power-up pickup: teleport player onto pedestal
const p2 = players[1];
let pu = null;
p2.onMessage("powerup_pickup", (m) => (pu = m));
p2.send("move", { x: 20, y: 4.3, z: -20, yaw: 0, pitch: 0 });
await sleep(450);
check("power-up pickup", pu !== null, pu ? pu.kind : "");

// Shield blocks a tag
const target = [...st.players.values()].find((p) => p.id === players[1].sessionId);
const shooterRoom = players.find((r) => st.players.get(r.sessionId).team !== target.team);
if (target.shieldUntil > Date.now()) {
  shooterRoom.send("tag", { origin: { x: 0, y: 3, z: 0 }, hitPos: { x: 20, y: 5, z: -20 }, targetId: target.id });
  p2.send("move", { x: 20, y: 4.3, z: -20, yaw: 0, pitch: 0 });
  await sleep(300);
  check("shield consumed by tag", st.players.get(target.id).shieldUntil === 0);
} else {
  console.log("INFO picked power-up was not shield:", pu && pu.kind);
}

p1.send("end_round_now");
await sleep(1500);
check("reveal + answers", st.phase === "reveal" && st.cyanAnswer.length > 0);

console.log(results.every(Boolean) ? "ALL PASSED" : "SOME FAILED");
process.exit(results.every(Boolean) ? 0 : 1);
