import { Room, Client } from 'colyseus';
import {
  LexiconRoomState,
  PlayerState,
  TokenState,
  PickupState,
  DroneState,
  C4State,
} from '../../shared/schema/LexiconState.js';
import {
  AVATAR_STYLES,
  EDUCATION_POOL,
  WEAPONS,
  WeaponId,
} from '../../shared/lexiconData.js';
import {
  generateWorldData,
  generateRoundTokenSpawns,
  sampleWorldField,
  AsteroidFieldData,
} from '../../shared/worldGen.js';

interface JoinOptions {
  name?: string;
  avatarIndex?: number;
  seed?: number;
}

export class LexiconRoom extends Room {
  state = new LexiconRoomState();
  maxClients = 12;
  private asteroids: AsteroidFieldData[] = [];
  private droppedSeq = 0;
  private phraseDeck: number[] = [];
  private carriedOrigin = new Map<string, { x: number; y: number; z: number }>();
  private c4Seq = 0;
  private lastC4Throw = new Map<string, number>();

  private drawNextRoundIndex(): number {
    if (this.phraseDeck.length === 0) {
      this.phraseDeck = Array.from({ length: EDUCATION_POOL.length }, (_, i) => i);
      for (let i = this.phraseDeck.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [this.phraseDeck[i], this.phraseDeck[j]] = [this.phraseDeck[j], this.phraseDeck[i]];
      }
    }
    return this.phraseDeck.pop()!;
  }

  private pickAvailableAvatar(preferred: number, excludeId?: string): number {
    const taken = new Set<number>();
    this.state.players.forEach((p: PlayerState, id: string) => {
      if (id !== excludeId && p.name !== 'PROJECTOR') {
        taken.add(p.avatarIndex);
      }
    });
    const norm = Math.abs(preferred) % AVATAR_STYLES.length;
    if (!taken.has(norm)) return norm;
    for (let i = 0; i < AVATAR_STYLES.length; i++) {
      if (!taken.has(i)) return i;
    }
    return norm;
  }

  onCreate(options: { seed?: number }) {
    this.state.phase = 'lobby';
    this.state.roundTimeRemaining = 300;
    this.state.worldSeed = typeof options?.seed === 'number' ? options.seed : 4072;
    this.state.roundIndex = this.drawNextRoundIndex();

    this.rebuildWorld(this.state.worldSeed);

    // 10Hz authoritative maintenance loop (drones, weapon timers, invuln/respawns)
    this.setSimulationInterval((dtMs) => this.onTick(dtMs), 100);

    this.onMessage('move', (client, data) => {
      const p = this.state.players.get(client.sessionId);
      if (!p || !data) return;
      p.x = Number(data.x) || 0;
      p.y = Number(data.y) || 0;
      p.z = Number(data.z) || 0;
      p.yaw = Number(data.yaw) || 0;
      p.pitch = Number(data.pitch) || 0;
      p.speed = Number(data.speed) || 0;
      p.grappleActive = Boolean(data.grappleActive);
      p.gx = Number(data.gx) || 0;
      p.gy = Number(data.gy) || 0;
      p.gz = Number(data.gz) || 0;
    });

    this.onMessage('fire_fx', (client, data) => {
      if (!data) return;
      this.broadcast(
        'fire_fx',
        {
          playerId: client.sessionId,
          sx: data.sx,
          sy: data.sy,
          sz: data.sz,
          ex: data.ex,
          ey: data.ey,
          ez: data.ez,
          color: data.color,
        },
        { except: client }
      );
    });

    this.onMessage('damage_token', (client, data: { tokenId: string; dmg?: number }) => {
      const p = this.state.players.get(client.sessionId);
      const tok = data?.tokenId ? this.state.tokens.get(data.tokenId) : undefined;
      if (!p || p.spectating || !tok) return;

      const dmg = Math.max(1, Math.min(5, Number(data.dmg) || 1));
      tok.hp = Math.max(0, tok.hp - dmg);

      if (tok.hp <= 0) {
        const claimedWord = tok.word;
        const claimedTheme = tok.theme;
        const claimedFit = tok.fit;
        const claimedColor = tok.colorHex;
        const claimX = tok.x;
        const claimY = tok.y;
        const claimZ = tok.z;
        const origX = tok.origX || tok.x;
        const origY = tok.origY || tok.y;
        const origZ = tok.origZ || tok.z;

        this.state.tokens.delete(tok.id);

        // If player already holds a word, drop it cleanly where they stand
        if (p.carriedWord) {
          const prevOrig = this.carriedOrigin.get(p.id) || { x: p.x, y: p.y - 0.3, z: p.z };
          this.spawnDroppedToken(p.carriedWord, p.carriedTheme, p.carriedFit, p.carriedColor, p.x, p.y - 0.3, p.z, prevOrig.x, prevOrig.y, prevOrig.z);
        }

        this.carriedOrigin.set(p.id, { x: origX, y: origY, z: origZ });
        p.carriedWord = claimedWord;
        p.carriedTheme = claimedTheme;
        p.carriedFit = claimedFit;
        p.carriedColor = claimedColor;

        this.broadcast('token_claimed', {
          playerId: client.sessionId,
          playerName: p.name,
          word: claimedWord,
          theme: claimedTheme,
          colorHex: claimedColor,
          x: claimX,
          y: claimY,
          z: claimZ,
        });
      }
    });

    this.onMessage('drop_token', (client, data?: { x?: number; y?: number; z?: number }) => {
      const p = this.state.players.get(client.sessionId);
      if (!p || !p.carriedWord) return;
      const dx = typeof data?.x === 'number' ? data.x : p.x;
      const dy = typeof data?.y === 'number' ? data.y : p.y;
      const dz = typeof data?.z === 'number' ? data.z : p.z;
      this.spawnDroppedToken(p.carriedWord, p.carriedTheme, p.carriedFit, p.carriedColor, dx, dy, dz);
      p.carriedWord = '';
      p.carriedTheme = '';
      p.carriedFit = 0;
      p.carriedColor = '';
    });

    this.onMessage(
      'tag_player',
      (client, data: { targetId: string; dmg?: number; headshot?: boolean; dirX?: number; dirY?: number; dirZ?: number }) => {
        const attacker = this.state.players.get(client.sessionId);
        const target = data?.targetId ? this.state.players.get(data.targetId) : undefined;
        if (!attacker || !target || attacker.id === target.id) return;
        if (attacker.spectating) return;

        const now = Date.now();
        if (now < target.invulnUntil) return;

        const inDome = (x: number, y: number, z: number) =>
          Math.hypot(x, z) < 19.5 && y > -16 && y < 14;
        if (!target.spectating && (inDome(attacker.x, attacker.y, attacker.z) || inDome(target.x, target.y, target.z))) {
          client.send('immune_hit', {});
          return;
        }

        const rawDmg = Math.max(1, Math.min(12, Number(data.dmg) || 1));
        const dmg = target.spectating ? (rawDmg >= 6 ? 2 : 1) : rawDmg;
        target.hp = Math.max(0, target.hp - dmg);

        const targetClient = this.clients.find((c) => c.sessionId === target.id);
        if (targetClient) {
          targetClient.send('player_hit', {
            attackerId: attacker.id,
            attackerName: attacker.name,
            dmg,
            headshot: Boolean(data.headshot),
            dirX: Number(data.dirX) || 0,
            dirY: Number(data.dirY) || 0,
            dirZ: Number(data.dirZ) || 0,
          });
        }

        if (target.hp <= 0) {
          const distance = Math.round(
            Math.hypot(attacker.x - target.x, attacker.y - target.y, attacker.z - target.z)
          );
          attacker.score += 150;
          attacker.tags += 1;

          if (target.spectating) {
            // Giant Sentinel respawns above the center dome
            target.hp = 2;
            target.maxHp = 2;
            target.beamActive = false;
            target.beamFocus = 0;
            target.invulnUntil = now + 2000;
            target.x = 0;
            target.y = 56;
            target.z = 0;
            if (targetClient) {
              targetClient.send('player_respawn', {
                reason: `SENTINEL DOWNED BY ${attacker.name.toUpperCase()}`,
                sentinel: true,
              });
            }
          } else {
            if (target.carriedWord) {
              const orig = this.carriedOrigin.get(target.id) || { x: target.x, y: target.y + 0.5, z: target.z };
              this.spawnDroppedToken(
                target.carriedWord,
                target.carriedTheme,
                target.carriedFit,
                target.carriedColor,
                target.x,
                target.y + 0.5,
                target.z,
                orig.x,
                orig.y,
                orig.z
              );
              this.carriedOrigin.delete(target.id);
              target.carriedWord = '';
              target.carriedTheme = '';
              target.carriedFit = 0;
              target.carriedColor = '';
            }

            target.weaponId = 'pulse';
            target.specialWeaponId = '';
            target.weaponExpiresAt = 0;
            target.hp = target.maxHp;
            target.invulnUntil = now + 2000;
            target.x = 0;
            target.y = -9.5;
            target.z = 14;
            target.grappleActive = false;

            if (targetClient) {
              targetClient.send('player_respawn', {
                reason: `TAGGED BY ${attacker.name.toUpperCase()}`,
                sentinel: false,
              });
            }
          }

          this.broadcast('tag_feed', {
            attackerName: attacker.name,
            targetName: target.name,
            headshot: Boolean(data.headshot),
            distance,
          });
        }
      }
    );

    this.onMessage('claim_pickup', (client, data: { pickupId: string }) => {
      const p = this.state.players.get(client.sessionId);
      const pk = data?.pickupId ? this.state.pickups.get(data.pickupId) : undefined;
      if (!p || p.spectating || !pk) return;

      const now = Date.now();
      if (now < pk.cooldownUntil) return;

      if (pk.kind === 'weapon') {
        const wId = pk.subType as WeaponId;
        if (!WEAPONS[wId]) return;
        pk.cooldownUntil = now + 12000;
        p.specialWeaponId = wId;
        p.weaponId = wId;
        p.weaponExpiresAt = 0;
        client.send('pickup_granted', { kind: 'weapon', subType: wId });
      } else if (pk.kind === 'powerup') {
        pk.cooldownUntil = now + 18000;
        if (pk.subType === 'overdrive') {
          p.overdriveUntil = now + 15000;
        } else {
          p.surgeUntil = now + 15000;
        }
        client.send('pickup_granted', { kind: 'powerup', subType: pk.subType });
      }
    });

    this.onMessage('switch_weapon', (client, data: { weaponId: string }) => {
      const p = this.state.players.get(client.sessionId);
      if (!p || p.spectating || !data?.weaponId) return;
      if (data.weaponId === 'pulse' || data.weaponId === p.specialWeaponId) {
        p.weaponId = data.weaponId;
      }
    });

    this.onMessage('void_death', (client) => {
      const p = this.state.players.get(client.sessionId);
      if (!p || p.spectating) return;
      if (p.carriedWord) {
        const orig = this.carriedOrigin.get(p.id) || { x: 0, y: -9.5, z: 14 };
        this.spawnDroppedToken(
          p.carriedWord,
          p.carriedTheme,
          p.carriedFit,
          p.carriedColor,
          orig.x,
          orig.y,
          orig.z,
          orig.x,
          orig.y,
          orig.z,
          false
        );
        this.carriedOrigin.delete(p.id);
        p.carriedWord = '';
        p.carriedTheme = '';
        p.carriedFit = 0;
        p.carriedColor = '';
      }
      p.specialWeaponId = '';
      p.weaponId = 'pulse';
      p.weaponExpiresAt = 0;
      p.hp = p.maxHp;
      p.weaponId = 'pulse';
      p.specialWeaponId = '';
      p.weaponExpiresAt = 0;
      p.grappleActive = false;
      p.x = 0;
      p.y = -9.5;
      p.z = 14;
    });

    this.onMessage('beam_state', (client, data: { active: boolean; focus: number; ex: number; ey: number; ez: number }) => {
      const p = this.state.players.get(client.sessionId);
      if (!p || !p.spectating || !data) return;
      p.beamActive = Boolean(data.active);
      p.beamFocus = Math.max(0, Math.min(1, Number(data.focus) || 0));
      p.beamEx = Number(data.ex) || 0;
      p.beamEy = Number(data.ey) || 0;
      p.beamEz = Number(data.ez) || 0;
    });

    this.onMessage('beam_hit', (client, data: { targetId: string }) => {
      const p = this.state.players.get(client.sessionId);
      const target = data?.targetId ? this.state.players.get(data.targetId) : undefined;
      if (!p || !p.spectating || !p.beamActive || p.beamFocus < 0.85) return;
      if (!target || target.spectating || target.name === 'PROJECTOR') return;

      const now = Date.now();
      if (now < target.invulnUntil) return;
      const inDome = (x: number, y: number, z: number) => Math.hypot(x, z) < 19.5 && y > -16 && y < 14;
      if (inDome(target.x, target.y, target.z)) {
        client.send('immune_hit', {});
        return;
      }

      target.hp = Math.max(0, target.hp - 2);
      const targetClient = this.clients.find((c) => c.sessionId === target.id);
      if (targetClient) {
        targetClient.send('player_hit', {
          attackerId: p.id,
          attackerName: p.name,
          dmg: 2,
          headshot: false,
          dirX: 0,
          dirY: 0.2,
          dirZ: 0,
        });
      }

      if (target.hp <= 0) {
        const dist = Math.round(Math.hypot(p.x - target.x, p.y - target.y, p.z - target.z));
        p.score += 150;
        p.tags += 1;

        if (target.carriedWord) {
          const orig = this.carriedOrigin.get(target.id) || { x: target.x, y: target.y + 0.5, z: target.z };
          this.spawnDroppedToken(
            target.carriedWord, target.carriedTheme, target.carriedFit, target.carriedColor,
            target.x, target.y + 0.5, target.z, orig.x, orig.y, orig.z
          );
          this.carriedOrigin.delete(target.id);
          target.carriedWord = '';
          target.carriedTheme = '';
          target.carriedFit = 0;
          target.carriedColor = '';
        }

        target.weaponId = 'pulse';
        target.specialWeaponId = '';
        target.weaponExpiresAt = 0;
        target.hp = target.maxHp;
        target.invulnUntil = now + 2000;
        target.x = 0;
        target.y = -9.5;
        target.z = 14;
        target.grappleActive = false;

        if (targetClient) {
          targetClient.send('player_respawn', {
            reason: `PRISM BEAMED BY SENTINEL ${p.name.toUpperCase()}`,
            sentinel: false,
          });
        }
        this.broadcast('tag_feed', {
          attackerName: `${p.name} [PRISM]`,
          targetName: target.name,
          headshot: false,
          distance: dist,
        });
      }
    });

    this.onMessage('damage_drone', (client, data: { droneId: string; dmg?: number }) => {
      const p = this.state.players.get(client.sessionId);
      const d = data?.droneId ? this.state.drones.get(data.droneId) : undefined;
      if (!p || !d || d.respawnUntil > Date.now()) return;

      d.hp = Math.max(0, d.hp - Math.max(1, Number(data.dmg) || 1));
      if (d.hp <= 0) {
        d.respawnUntil = Date.now() + 15000;
        p.score += 100;
        this.broadcast('drone_destroyed', {
          droneId: d.id,
          playerName: p.name,
        });
      }
    });

    this.onMessage('capture_token', (client) => {
      const p = this.state.players.get(client.sessionId);
      if (!p || p.spectating || !p.carriedWord) return;

      // Verify proximity to Atrium Capture Ring (center 0, -10.5, 0)
      const distXZ = Math.hypot(p.x, p.z);
      if (distXZ > 9.5 || Math.abs(p.y + 10.5) > 6.5) return;

      const round = EDUCATION_POOL[this.state.roundIndex % EDUCATION_POOL.length];
      const sorted = [...round.words].sort((a, b) => b.fit - a.fit);
      const best = sorted[0];

      const fit = p.carriedFit;
      const word = p.carriedWord;
      const isOptimal = fit >= best.fit - 0.05;
      const points = Math.round(fit * 500) + (isOptimal ? 250 : 100);

      p.score += points;
      p.captures += 1;
      this.state.totalCaptures += 1;

      p.extractedWord = word;
      p.extractedFit = fit;
      p.spectating = true;
      p.hp = 2;
      p.maxHp = 2;
      p.x = 0;
      p.y = 56;
      p.z = 0;
      p.grappleActive = false;

      p.carriedWord = '';
      p.carriedTheme = '';
      p.carriedFit = 0;
      p.carriedColor = '';

      const activePlayers = this.getActivePlayers();
      const extractedCount = activePlayers.filter((pl) => pl.spectating).length;

      this.state.lastBanner = `${p.name} locked "${word.toUpperCase()}" (${extractedCount}/${activePlayers.length})`;

      this.broadcast('round_captured', {
        playerId: client.sessionId,
        playerName: p.name,
        word,
        fit,
        bestWord: best.word,
        bestFit: best.fit,
        phrase: round.phrase,
        points,
        isOptimal,
        extractedCount,
        totalPlayers: activePlayers.length,
      });

      this.checkRoundComplete();
    });

    this.onMessage('new_seed', (_client, data?: { seed?: number }) => {
      const nextSeed = typeof data?.seed === 'number'
        ? data.seed
        : Math.floor(1000 + Math.random() * 9000);
      this.rebuildWorld(nextSeed);
      this.broadcast('world_rebuilt', { seed: nextSeed });
    });

    this.onMessage('select_avatar', (client, data: { avatarIndex: number }) => {
      const p = this.state.players.get(client.sessionId);
      if (!p || typeof data?.avatarIndex !== 'number') return;
      const chosen = this.pickAvailableAvatar(data.avatarIndex, client.sessionId);
      p.avatarIndex = chosen;
      p.colorHex = AVATAR_STYLES[chosen].colorHex;
    });

    this.onMessage('set_name', (client, data: { name: string }) => {
      const p = this.state.players.get(client.sessionId);
      if (!p || !data?.name) return;
      const cleaned = data.name.trim().slice(0, 18);
      if (cleaned) p.name = cleaned;
    });

    this.onMessage('start_match', (client) => {
      if (client.sessionId !== this.state.hostId) return;
      if (this.state.phase === 'playing') return;
      this.state.phase = 'playing';
      this.state.roundTimeRemaining = 300;
      this.state.roundIndex = this.drawNextRoundIndex();
      this.resetPlayersForNewRound();
      this.spawnRoundTokens();
      this.broadcast('match_started', { seed: this.state.worldSeed });
    });

    this.onMessage('next_round', (client) => {
      if (this.state.hostId && client.sessionId !== this.state.hostId) {
        const sender = this.state.players.get(client.sessionId);
        if (sender?.name !== 'PROJECTOR') return;
      }
      this.resetPlayersForNewRound();
      this.state.roundTimeRemaining = 300;
      this.state.roundIndex = this.drawNextRoundIndex();
      this.spawnRoundTokens();
    });

    this.onMessage('reset_scores', () => {
      this.state.players.forEach((p: PlayerState) => {
        p.score = 0;
        p.captures = 0;
        p.tags = 0;
      });
      this.state.totalCaptures = 0;
    });
  }

  onJoin(client: Client, options: JoinOptions) {
    const p = new PlayerState();
    p.id = client.sessionId;
    const rawName = (options?.name || '').trim().slice(0, 18);
    p.name = rawName || `Drifter ${this.state.players.size + 1}`;

    const requestedIdx =
      typeof options?.avatarIndex === 'number'
        ? options.avatarIndex
        : this.state.players.size;
    const idx = p.name === 'PROJECTOR' ? 0 : this.pickAvailableAvatar(requestedIdx);
    p.avatarIndex = idx;
    p.colorHex = AVATAR_STYLES[idx].colorHex;

    if (p.name !== 'PROJECTOR' && !this.state.hostId) {
      this.state.hostId = client.sessionId;
    }

    const slot = this.state.players.size % 6;
    const ang = (slot / 6) * Math.PI * 2;
    p.x = Math.cos(ang) * 14;
    p.y = -9.5;
    p.z = Math.sin(ang) * 14;
    p.yaw = Math.atan2(p.x, p.z);

    this.state.players.set(client.sessionId, p);
  }

  onLeave(client: Client) {
    const p = this.state.players.get(client.sessionId);
    if (p && p.carriedWord) {
      this.spawnDroppedToken(p.carriedWord, p.carriedTheme, p.carriedFit, p.carriedColor, p.x, p.y, p.z);
    }
    this.state.players.delete(client.sessionId);

    const active = this.getActivePlayers();
    if (this.state.hostId === client.sessionId) {
      this.state.hostId = active.length > 0 ? active[0].id : '';
    }
    if (active.length === 0) {
      this.state.phase = 'lobby';
      this.state.roundTimeRemaining = 300;
    } else if (this.state.phase === 'playing') {
      this.checkRoundComplete();
    }
  }

  private getActivePlayers(): PlayerState[] {
    const list: PlayerState[] = [];
    this.state.players.forEach((p: PlayerState) => {
      if (p.name !== 'PROJECTOR') list.push(p);
    });
    return list;
  }

  private resetPlayersForNewRound() {
    this.state.c4s.clear();
    let slot = 0;
    this.state.players.forEach((p: PlayerState) => {
      p.spectating = false;
      p.beamActive = false;
      p.beamFocus = 0;
      p.extractedWord = '';
      p.extractedFit = 0;
      p.carriedWord = '';
      p.carriedTheme = '';
      p.carriedFit = 0;
      p.carriedColor = '';
      p.maxHp = 6;
      p.hp = 6;
      p.weaponId = 'pulse';
      p.specialWeaponId = '';
      p.weaponExpiresAt = 0;
      p.grappleActive = false;
      const ang = ((slot % 6) / 6) * Math.PI * 2;
      p.x = Math.cos(ang) * 14;
      p.y = -9.5;
      p.z = Math.sin(ang) * 14;
      slot++;
    });
  }

  private checkRoundComplete() {
    const active = this.getActivePlayers();
    if (active.length === 0) return;
    if (!active.every((p) => p.spectating)) return;
    this.finishRound(false);
  }

  private finishRound(timedOut: boolean) {
    const active = this.getActivePlayers();
    if (active.length === 0) return;

    const round = EDUCATION_POOL[this.state.roundIndex % EDUCATION_POOL.length];
    const sortedWords = [...round.words].sort((a, b) => b.fit - a.fit);
    const best = sortedWords[0];

    const extracted = active.filter((p) => p.extractedWord);
    const ranked = [...(extracted.length > 0 ? extracted : active)].sort((a, b) => b.extractedFit - a.extractedFit);
    const topFit = ranked[0].extractedFit;
    if (extracted.length > 0) {
      ranked.forEach((p) => {
        if (p.extractedFit >= topFit - 0.001) {
          p.score += 200;
        }
      });
    }

    this.broadcast('round_complete', {
      winnerName: extracted.length > 0 ? ranked[0].name : 'NO ONE',
      winnerWord: extracted.length > 0 ? ranked[0].extractedWord : 'TIME EXPIRED',
      winnerFit: extracted.length > 0 ? ranked[0].extractedFit : 0,
      bestWord: best.word,
      bestFit: best.fit,
      phrase: round.phrase,
      timedOut,
      entries: ranked.map((p) => ({
        name: p.name,
        colorHex: p.colorHex,
        word: p.extractedWord || '—',
        fit: p.extractedFit,
      })),
    });

    this.resetPlayersForNewRound();
    this.state.roundTimeRemaining = 300;
    this.state.roundIndex = this.drawNextRoundIndex();
    this.spawnRoundTokens();
  }

  private rebuildWorld(seed: number) {
    this.state.worldSeed = seed;
    const world = generateWorldData(seed);
    this.asteroids = world.asteroids;

    this.state.pickups.clear();
    for (const pk of world.pickups) {
      const s = new PickupState();
      s.id = pk.id;
      s.kind = pk.kind;
      s.subType = pk.subType;
      s.x = pk.pos.x;
      s.y = pk.pos.y;
      s.z = pk.pos.z;
      s.cooldownUntil = 0;
      this.state.pickups.set(s.id, s);
    }

    this.state.drones.clear();
    for (const dr of world.drones) {
      const s = new DroneState();
      s.id = dr.id;
      s.ox = dr.orbitCenter.x;
      s.oy = dr.orbitCenter.y;
      s.oz = dr.orbitCenter.z;
      s.orbitRadius = dr.orbitRadius;
      s.angle = dr.angle;
      s.height = dr.height;
      s.hp = 3;
      s.maxHp = 3;
      this.state.drones.set(s.id, s);
    }

    // Clear any carried/extracted tokens on seed change so players start fresh in new map
    this.resetPlayersForNewRound();

    this.spawnRoundTokens();
  }

  private spawnRoundTokens() {
    this.state.tokens.clear();
    const round = EDUCATION_POOL[this.state.roundIndex % EDUCATION_POOL.length];
    this.state.roundId = round.id;
    this.state.phrase = round.phrase;

    const spawns = generateRoundTokenSpawns(this.state.worldSeed, this.state.roundIndex, this.asteroids);
    for (const sp of spawns) {
      const tok = new TokenState();
      tok.id = sp.id;
      tok.word = sp.word;
      tok.theme = sp.theme;
      tok.fit = sp.fit;
      tok.colorHex = sp.colorHex;
      tok.x = sp.pos.x;
      tok.y = sp.pos.y;
      tok.z = sp.pos.z;
      tok.origX = sp.pos.x;
      tok.origY = sp.pos.y;
      tok.origZ = sp.pos.z;
      tok.hp = 3;
      tok.maxHp = 3;
      tok.isDropped = false;
      this.state.tokens.set(tok.id, tok);
    }
  }

  private spawnDroppedToken(
    word: string,
    theme: string,
    fit: number,
    colorHex: string,
    x: number,
    y: number,
    z: number,
    origX?: number,
    origY?: number,
    origZ?: number,
    isDropped = true
  ) {
    const tok = new TokenState();
    tok.id = `drop_${++this.droppedSeq}_${word}`;
    tok.word = word;
    tok.theme = theme;
    tok.fit = fit;
    tok.colorHex = colorHex || '#00e5ff';
    tok.x = x;
    tok.y = y;
    tok.z = z;
    tok.origX = origX ?? x;
    tok.origY = origY ?? y;
    tok.origZ = origZ ?? z;
    tok.hp = 3;
    tok.maxHp = 3;
    tok.isDropped = isDropped;
    this.state.tokens.set(tok.id, tok);
  }

  private onTick(dtMs: number) {
    const dt = dtMs / 1000;
    const now = Date.now();

    if (this.state.phase === 'playing') {
      this.state.roundTimeRemaining = Math.max(0, this.state.roundTimeRemaining - dt);
      if (this.state.roundTimeRemaining <= 0) {
        this.finishRound(true);
      }
    }

    this.state.drones.forEach((d: DroneState) => {
      d.angle += dt * 0.45;
      if (d.hp <= 0 && d.respawnUntil > 0 && now >= d.respawnUntil) {
        d.hp = d.maxHp;
        d.respawnUntil = 0;
      }
    });

    const staleC4: string[] = [];
    this.state.c4s.forEach((c4: C4State, id: string) => {
      if (c4.stuck) return;
      c4.vy -= 22.0 * dt;
      c4.x += c4.vx * dt;
      c4.y += c4.vy * dt;
      c4.z += c4.vz * dt;
      if (sampleWorldField(this.asteroids, c4.x, c4.y, c4.z).val >= -0.2) {
        c4.stuck = true;
        c4.vx = 0;
        c4.vy = 0;
        c4.vz = 0;
      } else if (c4.y < -120 || Math.hypot(c4.x, c4.y, c4.z) > 320) {
        staleC4.push(id);
      }
    });
    staleC4.forEach((id) => this.state.c4s.delete(id));
  }
}
