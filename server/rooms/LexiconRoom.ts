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
  WEAPONS,
  WeaponId,
  parseWeaponSlots,
  serializeWeaponSlots,
  DEFAULT_PLAYER_MAX_HP,
  SENTINEL_MAX_HULL_HP,
  SENTINEL_MAX_SHIELD,
  SENTINEL_SHIELD_REGEN_DELAY,
  SENTINEL_SHIELD_REGEN_RATE,
  SENTINEL_BEAM_FOCUS_THRESHOLD,
} from '../../shared/lexiconData.js';
import {
  carveAsteroidSphere,
  generateWorldData,
  generateQuizTokenSpawns,
  isInsideAtriumSafeDome,
  pickRespawnTokenPosition,
  sampleWorldField,
  AsteroidFieldData,
  Vec3,
} from '../../shared/worldGen.js';
import { drawQuestionForPlayer, clearPlayerQuizDecks } from '../quizBank.js';

interface JoinOptions {
  name?: string;
  avatarIndex?: number;
  seed?: number;
  isProjector?: boolean;
}

interface ActiveQuiz {
  tokenId: string;
  astIndex: number;
  prompt: string;
  categoryLabel: string;
  choices: string[];
  correctIndex: number;
  correctAnswer: string;
  unlockAt: number;
  expiresAt: number;
}

export class LexiconRoom extends Room {
  state = new LexiconRoomState();
  maxClients = 32;
  private asteroids: AsteroidFieldData[] = [];
  private projectorClients = new Set<string>();
  private pendingSpawnMode = new Map<string, 'atrium'>();
  private roundIntermissionUntil = 0;
  private activeQuizzes = new Map<string, ActiveQuiz>();
  private tokenSeq = 0;
  private pendingTokenRespawns: Array<{ astIndex: number; spawnAt: number }> = [];
  private asteroidCarves: Array<{ astIndex: number; x: number; y: number; z: number; r: number }> = [];
  private lastCarveAt = new Map<string, number>();
  private lastLandingAt = new Map<string, number>();

  private isHost(client: Client): boolean {
    return (
      Boolean(this.state.hostId) &&
      client.sessionId === this.state.hostId &&
      !this.projectorClients.has(client.sessionId)
    );
  }

  private isDead(p: PlayerState, now = Date.now()): boolean {
    return p.respawnUntil > now || p.hp <= 0;
  }

  private getAtriumSpawn(slot: number): { x: number; y: number; z: number; yaw: number; label: string } {
    const ang = ((slot % 6) / 6) * Math.PI * 2;
    const x = Math.cos(ang) * 7.2;
    const y = -9.5;
    const z = Math.sin(ang) * 7.2;
    return { x, y, z, yaw: Math.atan2(x, z), label: 'MAIN ASTEROID (ATRIUM)' };
  }

  private clearSentinelStats(p: PlayerState, restoreNormalHp: boolean) {
    p.spectating = false;
    p.beamActive = false;
    p.beamFocus = 0;
    p.sentinelShield = 0;
    p.sentinelMaxShield = 0;
    p.sentinelRegenWait = 0;
    p.maxHp = DEFAULT_PLAYER_MAX_HP;
    if (restoreNormalHp) p.hp = DEFAULT_PLAYER_MAX_HP;
  }

  private applyPlayerDamage(
    attacker: PlayerState,
    target: PlayerState,
    rawDmg: number,
    opts: { headshot: boolean; dirX: number; dirY: number; dirZ: number; isPrism: boolean }
  ) {
    let remainingDmg = Math.max(0.5, target.spectating ? Math.min(12, rawDmg) : rawDmg);
    const wasSentinel = target.spectating;
    let shieldHit = false;
    let shieldBroken = false;

    if (wasSentinel) {
      target.sentinelRegenWait = SENTINEL_SHIELD_REGEN_DELAY;
      if (target.sentinelShield > 0) {
        shieldHit = true;
        const prevShield = target.sentinelShield;
        const absorbed = Math.min(prevShield, remainingDmg);
        const nextShield = Math.max(0, +(prevShield - absorbed).toFixed(2));
        target.sentinelShield = nextShield;
        remainingDmg = +(remainingDmg - absorbed).toFixed(2);

        if (prevShield > 0.01 && nextShield <= 0.01) {
          target.sentinelShield = 0;
          shieldBroken = true;
          this.broadcast('sentinel_shield_break', {
            playerId: target.id,
            playerName: target.name,
            x: target.x,
            y: target.y,
            z: target.z,
          });
        }
      }
    }

    if (remainingDmg > 0) {
      target.hp = Math.max(0, +(target.hp - remainingDmg).toFixed(2));
    }

    const targetClient = this.clients.find((c) => c.sessionId === target.id);
    if (targetClient && target.hp > 0) {
      targetClient.send('player_hit', {
        attackerId: attacker.id,
        attackerName: attacker.name,
        dmg: rawDmg,
        headshot: Boolean(opts.headshot),
        dirX: opts.dirX,
        dirY: opts.dirY,
        dirZ: opts.dirZ,
        shieldHit,
        shieldBroken,
        isSentinel: wasSentinel,
      });
    }

    if (target.hp <= 0) {
      const distance = Math.round(
        Math.hypot(attacker.x - target.x, attacker.y - target.y, attacker.z - target.z)
      );
      attacker.score += wasSentinel ? 250 : 150;
      attacker.tags += 1;

      this.transferWalletOnKill(attacker, target, wasSentinel ? 2 : 0);
      this.killPlayerToRespawn(
        target,
        opts.isPrism
          ? wasSentinel
            ? `PRISM VAPORIZED BY SENTINEL ${attacker.name.toUpperCase()}`
            : `PRISM BEAMED BY SENTINEL ${attacker.name.toUpperCase()}`
          : wasSentinel
            ? `SENTINEL TITAN DOWNED BY ${attacker.name.toUpperCase()}`
            : `TAGGED BY ${attacker.name.toUpperCase()}`
      );

      this.broadcast('tag_feed', {
        attackerName: opts.isPrism ? `${attacker.name} [PRISM]` : attacker.name,
        targetName: target.name,
        targetId: target.id,
        headshot: Boolean(opts.headshot),
        distance,
        x: target.x,
        y: target.y - 0.6,
        z: target.z,
        colorHex: target.colorHex,
      });

      if (wasSentinel) {
        this.broadcast('sentinel_destroyed', {
          attackerName: attacker.name,
          targetName: target.name,
          x: target.x,
          y: target.y,
          z: target.z,
        });
      }
    }
  }

  private killPlayerToRespawn(target: PlayerState, reason: string) {
    const targetClient = this.clients.find((c) => c.sessionId === target.id);
    if (this.activeQuizzes.delete(target.id)) {
      target.inQuiz = false;
      targetClient?.send('quiz_cancel', {});
    }

    this.clearSentinelStats(target, false);
    target.weaponId = 'pulse';
    target.specialWeaponId = '';
    target.weaponSlots = 'pulse,,';
    target.activeSlot = 0;
    target.weaponExpiresAt = 0;
    target.hp = 0;
    target.grappleActive = false;
    target.respawnUntil = Date.now() + 5000;
    this.pendingSpawnMode.set(target.id, 'atrium');

    if (targetClient) {
      targetClient.send('player_respawn', {
        reason,
        respawnSeconds: 5,
        spawnTarget: 'MAIN ASTEROID (ATRIUM)',
        isRoundEnd: false,
      });
    }
  }

  private resetAsteroidCarves(broadcastRebuild = true) {
    if (this.asteroidCarves.length === 0) return;
    this.asteroidCarves = [];
    this.lastCarveAt.clear();
    this.asteroids = generateWorldData(this.state.worldSeed).asteroids;
    if (broadcastRebuild) {
      this.broadcast('asteroids_reset', { seed: this.state.worldSeed });
    }
  }

  private transferWalletOnKill(attacker: PlayerState, target: PlayerState, bonusTokens = 0) {
    const stolen = target.walletTokens;
    const totalGain = stolen + bonusTokens;
    if (totalGain <= 0) return;
    attacker.walletTokens += totalGain;
    target.walletTokens = 0;
    this.broadcast('tokens_stolen', {
      fromId: target.id,
      toId: attacker.id,
      fromX: target.x,
      fromY: target.y + 0.5,
      fromZ: target.z,
      count: totalGain,
      sentinelBounty: bonusTokens,
      attackerName: attacker.name,
      targetName: target.name,
      colorHex: bonusTokens > 0 ? '#ffab00' : target.colorHex,
    });
  }

  private resolveQuiz(clientId: string, chosenIndex: number, timedOut: boolean) {
    const quiz = this.activeQuizzes.get(clientId);
    if (!quiz) return;
    this.activeQuizzes.delete(clientId);

    const p = this.state.players.get(clientId);
    if (!p) return;
    p.inQuiz = false;

    const client = this.clients.find((c) => c.sessionId === clientId);
    const now = Date.now();
    const correct =
      !timedOut &&
      !this.isDead(p, now) &&
      now <= quiz.expiresAt + 600 &&
      chosenIndex === quiz.correctIndex;

    const tok = this.state.tokens.get(quiz.tokenId);
    if (correct) {
      if (tok) {
        const claimX = tok.x;
        const claimY = tok.y;
        const claimZ = tok.z;
        const claimedWord = tok.word;
        const claimedTheme = tok.theme;
        const claimedColor = tok.colorHex;

        this.state.tokens.delete(tok.id);
        this.pendingTokenRespawns.push({
          astIndex: quiz.astIndex,
          spawnAt: now + 7000 + Math.random() * 5000,
        });

        this.broadcast('token_claimed', {
          playerId: clientId,
          playerName: p.name,
          word: claimedWord,
          theme: claimedTheme,
          colorHex: claimedColor,
          x: claimX,
          y: claimY,
          z: claimZ,
        });
      }

      p.walletTokens += 1;
      client?.send('quiz_result', {
        correct: true,
        timedOut: false,
        chosenIndex,
        correctIndex: quiz.correctIndex,
        correctAnswer: quiz.correctAnswer,
        walletTokens: p.walletTokens,
      });
    } else {
      if (tok) {
        const locked = tok.lockedOutIds ? tok.lockedOutIds.split(',') : [];
        if (!locked.includes(clientId)) {
          locked.push(clientId);
          tok.lockedOutIds = locked.join(',');
        }
      }
      client?.send('quiz_result', {
        correct: false,
        timedOut,
        chosenIndex,
        correctIndex: quiz.correctIndex,
        correctAnswer: quiz.correctAnswer,
        walletTokens: p.walletTokens,
      });
    }
  }

  private pickAvailableAvatar(preferred: number, excludeId?: string): number {
    const taken = new Set<number>();
    this.state.players.forEach((p: PlayerState, id: string) => {
      if (id !== excludeId) {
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
    this.state.roundTimeRemaining = 240;
    this.state.worldSeed = typeof options?.seed === 'number' ? options.seed : 4072;
    this.state.roundIndex = 0;

    this.rebuildWorld(this.state.worldSeed);

    // 10Hz authoritative maintenance loop (drones, token respawns, quiz timeouts, player respawns)
    this.setSimulationInterval((dtMs) => this.onTick(dtMs), 100);

    this.onMessage('move', (client, data) => {
      const p = this.state.players.get(client.sessionId);
      if (!p || !data || this.isDead(p)) return;
      p.x = Number(data.x) || 0;
      p.y = Number(data.y) || 0;
      p.z = Number(data.z) || 0;
      p.yaw = Number(data.yaw) || 0;
      p.pitch = Number(data.pitch) || 0;
      p.speed = Number(data.speed) || 0;
      p.grappleActive = p.inQuiz ? false : Boolean(data.grappleActive);
      p.gx = Number(data.gx) || 0;
      p.gy = Number(data.gy) || 0;
      p.gz = Number(data.gz) || 0;
    });

    this.onMessage('fire_fx', (client, data) => {
      if (!data || !this.state.players.has(client.sessionId)) return;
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
          weaponId: typeof data.weaponId === 'string' ? data.weaponId : 'pulse',
          heavyTrail: Boolean(data.heavyTrail),
        },
        { except: client }
      );
    });

    this.onMessage('double_jump_fx', (client, data) => {
      const p = this.state.players.get(client.sessionId);
      if (!p || p.spectating || this.isDead(p) || p.inQuiz) return;
      const x = Number.isFinite(Number(data?.x)) ? Number(data.x) : p.x;
      const y = Number.isFinite(Number(data?.y)) ? Number(data.y) : p.y - 1.45;
      const z = Number.isFinite(Number(data?.z)) ? Number(data.z) : p.z;
      this.broadcast(
        'double_jump_fx',
        { x, y, z, colorHex: p.colorHex },
        { except: client }
      );
    });

    this.onMessage('landing_impact', (client, data) => {
      const p = this.state.players.get(client.sessionId);
      if (!p || p.spectating || this.isDead(p) || p.inQuiz) return;

      const impactSpeed = Math.max(0, Math.min(65, Number(data?.speed) || 0));
      if (impactSpeed < 15.5) return;

      const now = Date.now();
      const prevAt = this.lastLandingAt.get(client.sessionId) ?? 0;
      if (now - prevAt < 250) return;
      this.lastLandingAt.set(client.sessionId, now);

      let x = Number(data?.x);
      let y = Number(data?.y);
      let z = Number(data?.z);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z) || Math.hypot(x - p.x, y - p.y, z - p.z) > 6) {
        x = p.x;
        y = p.y - 1.45;
        z = p.z;
      }

      let nx = Number.isFinite(Number(data?.nx)) ? Number(data.nx) : 0;
      let ny = Number.isFinite(Number(data?.ny)) ? Number(data.ny) : 1;
      let nz = Number.isFinite(Number(data?.nz)) ? Number(data.nz) : 0;
      const nLen = Math.hypot(nx, ny, nz);
      if (nLen > 0.001) {
        nx /= nLen;
        ny /= nLen;
        nz /= nLen;
      } else {
        nx = 0;
        ny = 1;
        nz = 0;
      }

      const intensity = Math.max(0, Math.min(1, (impactSpeed - 15.5) / (38 - 15.5)));
      const speed01 = Math.max(0, Math.min(1, (impactSpeed - 15.5) / (52 - 15.5)));
      const radius = 7.5 + (18.0 - 7.5) * speed01;
      const color = Number.isFinite(Number(data?.color)) ? Number(data.color) : 0x9be7ff;

      this.broadcast(
        'landing_impact',
        { x, y, z, nx, ny, nz, intensity, speed01, color },
        { except: client }
      );

      this.state.players.forEach((other: PlayerState, otherId: string) => {
        if (otherId === p.id || this.isDead(other)) return;
        const dist = Math.hypot(other.x - x, (other.y - 0.6) - y, other.z - z);
        if (dist > radius) return;

        const distFalloff = Math.pow(1 - Math.min(1, dist / radius), 0.85);
        let hx = other.x - x;
        let hz = other.z - z;
        let hLen = Math.hypot(hx, hz);
        if (hLen < 0.02) {
          hx = -Math.sin(other.yaw || 0);
          hz = -Math.cos(other.yaw || 0);
          hLen = Math.hypot(hx, hz) || 1;
        }
        hx /= hLen;
        hz /= hLen;

        const maxHoriz = Math.max(8, Math.min(36, impactSpeed * 0.62));
        const maxUp = Math.max(3.2, Math.min(15, impactSpeed * 0.26));
        const sentinelScale = other.spectating ? 0.3 : 1.0;

        const ix = hx * maxHoriz * distFalloff * sentinelScale;
        const iy = maxUp * (0.35 + 0.65 * distFalloff) * sentinelScale;
        const iz = hz * maxHoriz * distFalloff * sentinelScale;
        const shake = (0.12 + 0.43 * intensity) * distFalloff;

        const targetClient = this.clients.find((c) => c.sessionId === otherId);
        targetClient?.send('landing_knockback', { ix, iy, iz, shake });
      });
    });

    this.onMessage('damage_token', (client, data: { tokenId: string; dmg?: number }) => {
      const p = this.state.players.get(client.sessionId);
      const tok = data?.tokenId ? this.state.tokens.get(data.tokenId) : undefined;
      if (!p || p.spectating || !tok || this.isDead(p) || p.inQuiz) return;

      const locked = tok.lockedOutIds ? tok.lockedOutIds.split(',') : [];
      if (locked.includes(p.id)) {
        client.send('token_locked_out', { tokenId: tok.id });
        return;
      }

      const dmg = Math.max(1, Math.min(5, Number(data.dmg) || 1));
      tok.hp = Math.max(0, tok.hp - dmg);

      if (tok.hp <= 0) {
        tok.hp = tok.maxHp;
        const foundIdx = this.asteroids.findIndex((a) => a.id === tok.theme);
        const astIndex = foundIdx >= 1 ? foundIdx : 1;
        const q = drawQuestionForPlayer(p.id, tok.theme);
        const readDelayMs = 1000;
        const durationMs = 15000;
        const now = Date.now();
        const unlockAt = now + readDelayMs;
        const expiresAt = unlockAt + durationMs;

        this.activeQuizzes.set(p.id, {
          tokenId: tok.id,
          astIndex,
          prompt: q.prompt,
          categoryLabel: q.categoryLabel,
          choices: q.choices,
          correctIndex: q.correctIndex,
          correctAnswer: q.correctAnswer,
          unlockAt,
          expiresAt,
        });
        p.inQuiz = true;
        p.invulnUntil = 0;
        p.grappleActive = false;

        client.send('quiz_start', {
          tokenId: tok.id,
          category: q.categoryLabel,
          colorHex: tok.colorHex,
          prompt: q.prompt,
          choices: q.choices,
          durationMs,
          readDelayMs,
        });
      }
    });

    this.onMessage('quiz_answer', (client, data: { choiceIndex: number }) => {
      const quiz = this.activeQuizzes.get(client.sessionId);
      if (!quiz || Date.now() < quiz.unlockAt) return;
      this.resolveQuiz(client.sessionId, Number(data?.choiceIndex), false);
    });

    this.onMessage(
      'tag_player',
      (client, data: { targetId: string; dmg?: number; headshot?: boolean; dirX?: number; dirY?: number; dirZ?: number }) => {
        const attacker = this.state.players.get(client.sessionId);
        const target = data?.targetId ? this.state.players.get(data.targetId) : undefined;
        const now = Date.now();
        if (!attacker || !target || attacker.id === target.id) return;
        if (attacker.spectating || this.isDead(attacker, now) || this.isDead(target, now)) return;

        if (now < target.invulnUntil) return;

        if (
          !target.spectating &&
          (isInsideAtriumSafeDome(attacker.x, attacker.y, attacker.z) ||
            isInsideAtriumSafeDome(target.x, target.y, target.z))
        ) {
          client.send('immune_hit', {});
          return;
        }

        const rawDmg = Math.max(1, Math.min(18, Number(data.dmg) || 1));
        this.applyPlayerDamage(attacker, target, rawDmg, {
          headshot: Boolean(data.headshot),
          dirX: Number(data.dirX) || 0,
          dirY: Number(data.dirY) || 0,
          dirZ: Number(data.dirZ) || 0,
          isPrism: false,
        });
      }
    );

    this.onMessage('claim_pickup', (client, data: { pickupId: string }) => {
      const p = this.state.players.get(client.sessionId);
      const pk = data?.pickupId ? this.state.pickups.get(data.pickupId) : undefined;
      if (!p || p.spectating || !pk || this.isDead(p) || p.inQuiz) return;

      const now = Date.now();
      if (now < pk.cooldownUntil) return;

      if (pk.kind === 'weapon') {
        const wId = pk.subType as WeaponId;
        if (!WEAPONS[wId]) return;
        pk.cooldownUntil = now + 12000;

        const slots = parseWeaponSlots(p.weaponSlots);
        const curSlot = Math.max(0, Math.min(2, Math.trunc(p.activeSlot || 0)));
        const existingIdx = slots.indexOf(wId);
        let targetSlot = curSlot;
        let replacedWeapon = '';
        let refilled = false;

        if (existingIdx >= 0) {
          targetSlot = existingIdx;
          refilled = true;
        } else {
          const emptyIdx = slots.indexOf('');
          if (emptyIdx >= 0) {
            slots[emptyIdx] = wId;
            targetSlot = emptyIdx;
          } else {
            replacedWeapon = slots[curSlot] || '';
            slots[curSlot] = wId;
            targetSlot = curSlot;
          }
        }

        p.weaponSlots = serializeWeaponSlots(slots);
        p.activeSlot = targetSlot;
        p.weaponId = wId;
        p.specialWeaponId = slots.find((w) => Boolean(w) && w !== 'pulse') || '';
        p.weaponExpiresAt = 0;
        client.send('pickup_granted', {
          kind: 'weapon',
          subType: wId,
          slotIndex: targetSlot,
          slots,
          replacedWeapon,
          refilled,
        });
      } else if (pk.kind === 'powerup') {
        if (pk.subType === 'sentinel') {
          pk.cooldownUntil = now + 30000;
          p.spectating = true;
          p.hp = SENTINEL_MAX_HULL_HP;
          p.maxHp = SENTINEL_MAX_HULL_HP;
          p.sentinelShield = SENTINEL_MAX_SHIELD;
          p.sentinelMaxShield = SENTINEL_MAX_SHIELD;
          p.sentinelRegenWait = 0;
          p.beamActive = false;
          p.beamFocus = 0;
          p.grappleActive = false;
        } else {
          pk.cooldownUntil = now + 18000;
          if (pk.subType === 'overdrive') {
            p.overdriveUntil = now + 15000;
          } else {
            p.surgeUntil = now + 15000;
          }
        }
        client.send('pickup_granted', { kind: 'powerup', subType: pk.subType });
      }
    });

    this.onMessage('sentinel_expire', (client, data?: { x?: number; y?: number; z?: number }) => {
      const p = this.state.players.get(client.sessionId);
      if (!p || !p.spectating || this.isDead(p)) return;
      this.clearSentinelStats(p, true);
      p.grappleActive = false;
      if (data && Number.isFinite(data.x) && Number.isFinite(data.y) && Number.isFinite(data.z)) {
        p.x = Number(data.x);
        p.y = Number(data.y);
        p.z = Number(data.z);
      }
    });

    this.onMessage('switch_weapon', (client, data: { slotIndex?: number; weaponId?: string }) => {
      const p = this.state.players.get(client.sessionId);
      if (!p || p.spectating || this.isDead(p) || p.inQuiz) return;
      const slots = parseWeaponSlots(p.weaponSlots);
      if (
        typeof data?.slotIndex === 'number' &&
        Number.isInteger(data.slotIndex) &&
        data.slotIndex >= 0 &&
        data.slotIndex < slots.length &&
        slots[data.slotIndex]
      ) {
        p.activeSlot = data.slotIndex;
        p.weaponId = slots[data.slotIndex] as WeaponId;
        return;
      }
      if (data?.weaponId) {
        const idx = slots.indexOf(data.weaponId as WeaponId);
        if (idx >= 0) {
          p.activeSlot = idx;
          p.weaponId = data.weaponId;
        }
      }
    });

    this.onMessage('void_death', (client) => {
      const p = this.state.players.get(client.sessionId);
      if (!p || this.isDead(p)) return;
      const hadTokens = p.walletTokens > 0;
      p.walletTokens = 0;
      this.killPlayerToRespawn(
        p,
        hadTokens ? 'VOID DRIFT — UNBANKED TOKENS LOST' : 'VOID DRIFT — RETURNING TO ATRIUM'
      );
    });

    this.onMessage('beam_state', (client, data: { active: boolean; focus: number; ex: number; ey: number; ez: number }) => {
      const p = this.state.players.get(client.sessionId);
      if (!p || !p.spectating || !data || this.isDead(p)) return;
      p.beamActive = Boolean(data.active);
      p.beamFocus = Math.max(0, Math.min(1, Number(data.focus) || 0));
      p.beamEx = Number(data.ex) || 0;
      p.beamEy = Number(data.ey) || 0;
      p.beamEz = Number(data.ez) || 0;
    });

    this.onMessage('beam_hit', (client, data: { targetId: string }) => {
      const now = Date.now();
      const p = this.state.players.get(client.sessionId);
      const target = data?.targetId ? this.state.players.get(data.targetId) : undefined;
      if (!p || !p.spectating || !p.beamActive || p.beamFocus < SENTINEL_BEAM_FOCUS_THRESHOLD || this.isDead(p, now)) return;
      if (!target || target.id === p.id || this.isDead(target, now)) return;

      if (now < target.invulnUntil) return;
      if (!target.spectating && isInsideAtriumSafeDome(target.x, target.y, target.z)) {
        client.send('immune_hit', {});
        return;
      }

      this.applyPlayerDamage(p, target, 2.6, {
        headshot: false,
        dirX: 0,
        dirY: 0.2,
        dirZ: 0,
        isPrism: true,
      });
    });

    this.onMessage('damage_drone', (client, data: { droneId: string; dmg?: number }) => {
      const p = this.state.players.get(client.sessionId);
      const d = data?.droneId ? this.state.drones.get(data.droneId) : undefined;
      if (!p || !d || d.respawnUntil > Date.now() || this.isDead(p)) return;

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

    this.onMessage(
      'carve_asteroid',
      (client, data: { astIndex: number; x: number; y: number; z: number; r?: number; nx?: number; ny?: number; nz?: number }) => {
        const p = this.state.players.get(client.sessionId);
        const now = Date.now();
        if (!p || !p.spectating || !p.beamActive || p.beamFocus < SENTINEL_BEAM_FOCUS_THRESHOLD || this.isDead(p, now)) return;
        if (now - (this.lastCarveAt.get(p.id) || 0) < 180) return;

        const astIndex = Number(data?.astIndex);
        const ast = Number.isInteger(astIndex) ? this.asteroids[astIndex] : undefined;
        if (!ast || ast.isCenter) return;

        const x = Number(data?.x);
        const y = Number(data?.y);
        const z = Number(data?.z);
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return;

        const nx = Number.isFinite(Number(data?.nx)) ? Number(data.nx) : 0;
        const ny = Number.isFinite(Number(data?.ny)) ? Number(data.ny) : 1;
        const nz = Number.isFinite(Number(data?.nz)) ? Number(data.nz) : 0;

        const r = Math.max(1.8, Math.min(3.5, Number(data?.r) || 3.2));
        if (carveAsteroidSphere(ast, x, y, z, r)) {
          this.lastCarveAt.set(p.id, now);
          this.asteroidCarves.push({ astIndex, x, y, z, r });
          this.broadcast('asteroid_carve', { astIndex, x, y, z, r, nx, ny, nz });
        }
      }
    );

    this.onMessage('capture_token', (client) => {
      const p = this.state.players.get(client.sessionId);
      if (!p || p.spectating || p.walletTokens <= 0 || this.isDead(p) || p.inQuiz) return;

      // Verify proximity to Atrium Capture Ring (center 0, -10.5, 0)
      const distXZ = Math.hypot(p.x, p.z);
      if (distXZ > 9.5 || Math.abs(p.y + 10.5) > 6.5) return;

      const count = p.walletTokens;
      const stackBonus = count > 1 ? Math.round(((count - 1) * count) / 2) * 25 : 0;
      const points = count * 100 + stackBonus;

      p.score += points;
      p.bankedTokens += count;
      p.captures += count;
      this.state.totalCaptures += count;
      p.walletTokens = 0;

      this.state.lastBanner = `${p.name} sealed ${count} token${count > 1 ? 's' : ''}! +${points}`;

      this.broadcast('tokens_banked', {
        playerId: p.id,
        playerName: p.name,
        count,
        points,
        stackBonus,
        totalBanked: p.bankedTokens,
        colorHex: p.colorHex,
      });
    });

    this.onMessage('new_seed', (client, data?: { seed?: number }) => {
      if (!this.isHost(client)) return;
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
      if (!this.isHost(client)) return;
      if (this.state.phase === 'playing') return;
      this.state.phase = 'playing';
      this.state.roundTimeRemaining = 240;
      this.resetAsteroidCarves(true);
      this.resetPlayersForNewRound(false);
      this.spawnRoundTokens();
      this.broadcast('match_started', { seed: this.state.worldSeed });
    });

    this.onMessage('next_round', (client) => {
      if (!this.isHost(client)) return;
      this.state.roundTimeRemaining = 240;
      this.state.roundIndex += 1;
      this.resetAsteroidCarves(true);
      this.spawnRoundTokens();
      this.resetPlayersForNewRound(true);
    });

    this.onMessage('reset_scores', (client) => {
      if (!this.isHost(client)) return;
      this.state.players.forEach((p: PlayerState) => {
        p.score = 0;
        p.captures = 0;
        p.tags = 0;
        p.bankedTokens = 0;
        p.walletTokens = 0;
      });
      this.state.totalCaptures = 0;
    });
  }

  onJoin(client: Client, options: JoinOptions) {
    if (options?.isProjector) {
      this.projectorClients.add(client.sessionId);
      return;
    }

    const p = new PlayerState();
    p.id = client.sessionId;
    const rawName = (options?.name || '').trim().slice(0, 18);
    p.name = rawName || `Drifter ${this.state.players.size + 1}`;
    p.weaponId = 'pulse';
    p.specialWeaponId = '';
    p.weaponSlots = 'pulse,,';
    p.activeSlot = 0;

    const requestedIdx =
      typeof options?.avatarIndex === 'number'
        ? options.avatarIndex
        : this.state.players.size;
    const idx = this.pickAvailableAvatar(requestedIdx);
    p.avatarIndex = idx;
    p.colorHex = AVATAR_STYLES[idx].colorHex;

    if (!this.state.hostId) {
      this.state.hostId = client.sessionId;
    }

    const sp = this.getAtriumSpawn(this.state.players.size);
    p.x = sp.x;
    p.y = sp.y;
    p.z = sp.z;
    p.yaw = sp.yaw;
    if (this.asteroidCarves.length > 0) {
      client.send('asteroid_carves_sync', { carves: this.asteroidCarves });
    }

    if (this.roundIntermissionUntil > Date.now()) {
      p.hp = 0;
      p.respawnUntil = this.roundIntermissionUntil;
      this.pendingSpawnMode.set(client.sessionId, 'atrium');
    }

    this.state.players.set(client.sessionId, p);
  }

  onLeave(client: Client) {
    if (this.projectorClients.delete(client.sessionId)) {
      return;
    }

    this.activeQuizzes.delete(client.sessionId);
    this.lastLandingAt.delete(client.sessionId);
    clearPlayerQuizDecks(client.sessionId);
    this.state.players.delete(client.sessionId);
    this.pendingSpawnMode.delete(client.sessionId);

    const active = this.getActivePlayers();
    if (this.state.hostId === client.sessionId) {
      this.state.hostId = active.length > 0 ? active[0].id : '';
    }
    if (active.length === 0) {
      this.state.phase = 'lobby';
      this.state.roundTimeRemaining = 240;
      this.roundIntermissionUntil = 0;
      this.activeQuizzes.clear();
    }
  }

  private getActivePlayers(): PlayerState[] {
    const list: PlayerState[] = [];
    this.state.players.forEach((p: PlayerState) => {
      list.push(p);
    });
    return list;
  }

  private resetPlayersForNewRound(withCountdown = false) {
    this.state.c4s.clear();
    for (const qId of this.activeQuizzes.keys()) {
      const qc = this.clients.find((c) => c.sessionId === qId);
      qc?.send('quiz_cancel', {});
    }
    this.activeQuizzes.clear();

    this.state.totalCaptures = 0;
    const now = Date.now();
    this.roundIntermissionUntil = withCountdown ? now + 5000 : 0;
    let slot = 0;
    this.state.players.forEach((p: PlayerState) => {
      this.clearSentinelStats(p, false);
      p.inQuiz = false;
      p.score = 0;
      p.tags = 0;
      p.captures = 0;
      p.walletTokens = 0;
      p.bankedTokens = 0;
      p.extractedWord = '';
      p.extractedFit = 0;
      p.carriedWord = '';
      p.carriedTheme = '';
      p.carriedFit = 0;
      p.carriedColor = '';
      p.weaponId = 'pulse';
      p.specialWeaponId = '';
      p.weaponSlots = 'pulse,,';
      p.activeSlot = 0;
      p.weaponExpiresAt = 0;
      p.grappleActive = false;
      const sp = this.getAtriumSpawn(slot++);
      p.x = sp.x;
      p.y = sp.y;
      p.z = sp.z;
      p.yaw = sp.yaw;
      if (withCountdown) {
        p.hp = 0;
        p.respawnUntil = this.roundIntermissionUntil;
        this.pendingSpawnMode.set(p.id, 'atrium');
        const targetClient = this.clients.find((c) => c.sessionId === p.id);
        if (targetClient) {
          targetClient.send('player_respawn', {
            reason: 'MATCH COMPLETE — NEXT ROUND',
            respawnSeconds: 5,
            spawnTarget: 'MAIN ASTEROID (ATRIUM)',
            isRoundEnd: true,
          });
        }
      } else {
        p.hp = DEFAULT_PLAYER_MAX_HP;
        p.respawnUntil = 0;
        this.pendingSpawnMode.delete(p.id);
      }
    });
  }

  private finishRound(timedOut: boolean) {
    const active = this.getActivePlayers();
    if (active.length === 0) return;

    const ranked = [...active].sort(
      (a, b) => b.score - a.score || b.bankedTokens - a.bankedTokens
    );

    this.broadcast('round_complete', {
      winnerName: ranked[0].name,
      winnerScore: ranked[0].score,
      timedOut,
      entries: ranked.map((p) => ({
        name: p.name,
        colorHex: p.colorHex,
        banked: p.bankedTokens,
        tags: p.tags,
        score: p.score,
      })),
    });

    this.state.roundTimeRemaining = 240;
    this.state.roundIndex += 1;
    this.resetAsteroidCarves(true);
    this.spawnRoundTokens();
    this.resetPlayersForNewRound(true);
  }

  private rebuildWorld(seed: number) {
    this.state.worldSeed = seed;
    const world = generateWorldData(seed);
    this.asteroids = world.asteroids;
    this.asteroidCarves = [];
    this.lastCarveAt.clear();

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

    this.pendingTokenRespawns = [];
    this.resetPlayersForNewRound(false);
    this.spawnRoundTokens();
  }

  private spawnRoundTokens() {
    this.state.tokens.clear();
    this.pendingTokenRespawns = [];
    for (const qId of this.activeQuizzes.keys()) {
      const qc = this.clients.find((c) => c.sessionId === qId);
      qc?.send('quiz_cancel', {});
    }
    this.activeQuizzes.clear();

    this.state.roundId = 'quiz_rush';
    this.state.phrase = 'TOKEN HEIST · SHOOT CRYSTALS · BANK AT ATRIUM';

    const spawns = generateQuizTokenSpawns(
      this.state.worldSeed + this.state.roundIndex * 101,
      this.asteroids,
      4
    );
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
      tok.lockedOutIds = '';
      this.state.tokens.set(tok.id, tok);
    }
  }

  private onTick(dtMs: number) {
    const dt = dtMs / 1000;
    const now = Date.now();

    // Enforce 15s quiz timers authoritatively
    for (const [clientId, quiz] of Array.from(this.activeQuizzes.entries())) {
      if (now > quiz.expiresAt + 400) {
        this.resolveQuiz(clientId, -1, true);
      }
    }

    // Resolve player respawns back in Main Asteroid (Central Atrium)
    let atriumSlot = 0;
    this.state.players.forEach((p: PlayerState) => {
      if (p.respawnUntil > 0 && now >= p.respawnUntil) {
        this.pendingSpawnMode.delete(p.id);
        const sp = this.getAtriumSpawn(atriumSlot++);
        this.clearSentinelStats(p, true);
        p.inQuiz = false;
        p.respawnUntil = 0;
        p.invulnUntil = now + 2000;
        p.x = sp.x;
        p.y = sp.y;
        p.z = sp.z;
        p.yaw = sp.yaw;
        p.grappleActive = false;
        const targetClient = this.clients.find((c) => c.sessionId === p.id);
        if (targetClient) {
          targetClient.send('player_spawned', {
            x: sp.x,
            y: sp.y,
            z: sp.z,
            yaw: sp.yaw,
            label: sp.label,
          });
        }
      }
    });

    // Titanfall-style Sentinel shield regeneration (5.0s out of combat before recharging)
    this.state.players.forEach((p: PlayerState) => {
      if (!p.spectating || this.isDead(p, now) || p.sentinelMaxShield <= 0.01) return;
      if (p.sentinelShield < p.sentinelMaxShield) {
        if (p.sentinelRegenWait > 0) {
          p.sentinelRegenWait = Math.max(0, +(p.sentinelRegenWait - dt).toFixed(2));
        } else {
          p.sentinelShield = Math.min(
            p.sentinelMaxShield,
            +(p.sentinelShield + SENTINEL_SHIELD_REGEN_RATE * dt).toFixed(2)
          );
        }
      } else {
        p.sentinelRegenWait = 0;
      }
    });

    // Respawn claimed tokens cleanly inside asteroid caves
    for (let i = this.pendingTokenRespawns.length - 1; i >= 0; i--) {
      const item = this.pendingTokenRespawns[i];
      if (item.spawnAt <= now) {
        this.pendingTokenRespawns.splice(i, 1);
        const ast = this.asteroids[item.astIndex];
        if (!ast || ast.isCenter) continue;
        const existing: Vec3[] = [];
        this.state.tokens.forEach((t: TokenState) => {
          if (t.theme === ast.id) existing.push({ x: t.x, y: t.y, z: t.z });
        });
        const pos = pickRespawnTokenPosition(ast, existing);
        const tok = new TokenState();
        tok.id = `qtok_r_${++this.tokenSeq}_${ast.id}`;
        tok.word = ast.name;
        tok.theme = ast.id;
        tok.fit = 1;
        tok.colorHex = ast.hex;
        tok.x = pos.x;
        tok.y = pos.y;
        tok.z = pos.z;
        tok.origX = pos.x;
        tok.origY = pos.y;
        tok.origZ = pos.z;
        tok.hp = 3;
        tok.maxHp = 3;
        tok.isDropped = false;
        tok.lockedOutIds = '';
        this.state.tokens.set(tok.id, tok);
      }
    }

    if (this.state.phase === 'playing' && now >= this.roundIntermissionUntil) {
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
