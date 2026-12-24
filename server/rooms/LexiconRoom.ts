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
  generateRoundTokenSpawns,
  isInsideAtriumSafeDome,
  sampleWorldField,
  AsteroidFieldData,
} from '../../shared/worldGen.js';

interface JoinOptions {
  name?: string;
  avatarIndex?: number;
  seed?: number;
  isProjector?: boolean;
}

export class LexiconRoom extends Room {
  state = new LexiconRoomState();
  maxClients = 32;
  private asteroids: AsteroidFieldData[] = [];
  private droppedSeq = 0;
  private phraseDeck: number[] = [];
  private carriedOrigin = new Map<string, { x: number; y: number; z: number }>();
  private c4Seq = 0;
  private lastC4Throw = new Map<string, number>();
  private projectorClients = new Set<string>();
  private pendingSpawnMode = new Map<string, 'atrium'>();
  private roundIntermissionUntil = 0;
  private allLockedTriggered = false;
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

  private resetAsteroidCarves(broadcastRebuild = true) {
    if (this.asteroidCarves.length === 0) return;
    this.asteroidCarves = [];
    this.lastCarveAt.clear();
    this.asteroids = generateWorldData(this.state.worldSeed).asteroids;
    if (broadcastRebuild) {
      this.broadcast('asteroids_reset', { seed: this.state.worldSeed });
    }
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

      this.killPlayerToRespawn(
        target,
        opts.isPrism
          ? wasSentinel
            ? `PRISM VAPORIZED BY SENTINEL ${attacker.name.toUpperCase()}`
            : `PRISM BEAMED BY SENTINEL ${attacker.name.toUpperCase()}`
          : wasSentinel
            ? `SENTINEL TITAN DOWNED BY ${attacker.name.toUpperCase()}`
            : `TAGGED BY ${attacker.name.toUpperCase()}`,
        true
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

  private killPlayerToRespawn(target: PlayerState, reason: string, dropAtPos: boolean) {
    if (target.carriedWord) {
      const orig = this.carriedOrigin.get(target.id) || { x: target.x, y: target.y + 0.5, z: target.z };
      if (dropAtPos) {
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
          orig.z,
          true
        );
      } else {
        this.spawnDroppedToken(
          target.carriedWord,
          target.carriedTheme,
          target.carriedFit,
          target.carriedColor,
          orig.x,
          orig.y,
          orig.z,
          orig.x,
          orig.y,
          orig.z,
          false
        );
      }
      this.carriedOrigin.delete(target.id);
      target.carriedWord = '';
      target.carriedTheme = '';
      target.carriedFit = 0;
      target.carriedColor = '';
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

    const targetClient = this.clients.find((c) => c.sessionId === target.id);
    if (targetClient) {
      targetClient.send('player_respawn', {
        reason,
        respawnSeconds: 5,
        spawnTarget: 'MAIN ASTEROID (ATRIUM)',
        isRoundEnd: false,
      });
    }
  }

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
    this.state.roundTimeRemaining = 180;
    this.state.worldSeed = typeof options?.seed === 'number' ? options.seed : 4072;
    this.state.roundIndex = this.drawNextRoundIndex();

    this.rebuildWorld(this.state.worldSeed);

    // 10Hz authoritative maintenance loop (drones, weapon timers, invuln/respawns)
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
      p.grappleActive = Boolean(data.grappleActive);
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
      if (!p || p.spectating || this.isDead(p)) return;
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
      if (!p || p.spectating || this.isDead(p)) return;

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
      if (!p || p.spectating || !tok || this.isDead(p)) return;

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
      if (!p || !p.carriedWord || this.isDead(p)) return;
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
      if (!p || p.spectating || !pk || this.isDead(p)) return;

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
      if (!p || p.spectating || this.isDead(p)) return;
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
      this.killPlayerToRespawn(p, 'VOID DRIFT — TOKEN RETURNED TO SPAWN', false);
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
        if (this.state.phase !== 'playing') return;
        const now = Date.now();
        const p = this.state.players.get(client.sessionId);
        if (!p || !p.spectating || !p.beamActive || p.beamFocus < SENTINEL_BEAM_FOCUS_THRESHOLD || this.isDead(p, now)) return;

        const last = this.lastCarveAt.get(p.id) || 0;
        if (now - last < 120) return;

        const astIndex = Math.trunc(Number(data?.astIndex));
        if (!Number.isFinite(astIndex) || astIndex < 1 || astIndex >= this.asteroids.length) return;
        const ast = this.asteroids[astIndex];
        if (!ast || ast.isCenter) return;

        const x = Number(data?.x);
        const y = Number(data?.y);
        const z = Number(data?.z);
        const r = Math.min(4.2, Math.max(1.2, Number(data?.r) || 3.2));
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return;
        if (
          Math.abs(x - ast.center.x) > ast.half + 6 ||
          Math.abs(y - ast.center.y) > ast.half + 6 ||
          Math.abs(z - ast.center.z) > ast.half + 6
        ) {
          return;
        }

        const nx = Number.isFinite(Number(data?.nx)) ? Number(data.nx) : 0;
        const ny = Number.isFinite(Number(data?.ny)) ? Number(data.ny) : 1;
        const nz = Number.isFinite(Number(data?.nz)) ? Number(data.nz) : 0;

        this.lastCarveAt.set(p.id, now);
        const changed = carveAsteroidSphere(ast, x, y, z, r);
        if (!changed) return;

        this.asteroidCarves.push({ astIndex, x, y, z, r });
        this.broadcast('asteroid_carve', { astIndex, x, y, z, r, nx, ny, nz });
      }
    );

    this.onMessage('capture_token', (client) => {
      const p = this.state.players.get(client.sessionId);
      if (!p || p.spectating || !p.carriedWord || this.isDead(p)) return;

      // Verify proximity to Atrium Capture Ring (center 0, -10.5, 0)
      const distXZ = Math.hypot(p.x, p.z);
      if (distXZ > 9.5 || Math.abs(p.y + 10.5) > 6.5) return;

      const round = EDUCATION_POOL[this.state.roundIndex % EDUCATION_POOL.length];
      const sorted = [...round.words].sort((a, b) => b.fit - a.fit);
      const best = sorted[0];

      const fit = p.carriedFit;
      const word = p.carriedWord;
      const isOptimal = fit >= best.fit - 0.05;

      let points = 25;
      let upgraded = false;
      let keptPrevious = false;
      if (!p.extractedWord) {
        points = Math.round(fit * 500) + (isOptimal ? 250 : 100);
        p.extractedWord = word;
        p.extractedFit = fit;
      } else if (fit > p.extractedFit) {
        points = Math.max(50, Math.round((fit - p.extractedFit) * 600) + (isOptimal ? 200 : 50));
        p.extractedWord = word;
        p.extractedFit = fit;
        upgraded = true;
      } else {
        keptPrevious = true;
      }

      p.score += points;
      p.captures += 1;
      this.state.totalCaptures += 1;

      this.carriedOrigin.delete(p.id);
      p.carriedWord = '';
      p.carriedTheme = '';
      p.carriedFit = 0;
      p.carriedColor = '';

      const activePlayers = this.getActivePlayers();
      const lockedCount = activePlayers.filter((pl) => Boolean(pl.extractedWord)).length;

      this.state.lastBanner = keptPrevious
        ? `${p.name} kept best "${p.extractedWord.toUpperCase()}" (${Math.round(p.extractedFit * 100)}%)`
        : `${p.name} locked "${word.toUpperCase()}" (${lockedCount}/${activePlayers.length})`;

      this.broadcast('round_captured', {
        playerId: client.sessionId,
        playerName: p.name,
        word,
        fit,
        bestLockedWord: p.extractedWord,
        bestLockedFit: p.extractedFit,
        bestWord: best.word,
        bestFit: best.fit,
        phrase: round.phrase,
        points,
        isOptimal,
        upgraded,
        keptPrevious,
        extractedCount: lockedCount,
        totalPlayers: activePlayers.length,
      });

      this.checkRoundComplete();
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
      this.allLockedTriggered = false;
      this.state.roundTimeRemaining = 180;
      this.state.roundIndex = this.drawNextRoundIndex();
      this.state.players.forEach((p: PlayerState) => {
        p.score = 0;
        p.captures = 0;
        p.tags = 0;
      });
      this.state.totalCaptures = 0;
      this.resetAsteroidCarves(true);
      this.resetPlayersForNewRound(false);
      this.spawnRoundTokens();
      this.broadcast('match_started', { seed: this.state.worldSeed });
    });

    this.onMessage('next_round', (client) => {
      if (!this.isHost(client)) return;
      this.allLockedTriggered = false;
      this.state.roundTimeRemaining = 180;
      this.state.roundIndex = this.drawNextRoundIndex();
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

    this.lastLandingAt.delete(client.sessionId);
    const p = this.state.players.get(client.sessionId);
    if (p && p.carriedWord) {
      this.spawnDroppedToken(p.carriedWord, p.carriedTheme, p.carriedFit, p.carriedColor, p.x, p.y, p.z);
    }
    this.state.players.delete(client.sessionId);
    this.pendingSpawnMode.delete(client.sessionId);
    this.carriedOrigin.delete(client.sessionId);

    const active = this.getActivePlayers();
    if (this.state.hostId === client.sessionId) {
      this.state.hostId = active.length > 0 ? active[0].id : '';
    }
    if (active.length === 0) {
      this.state.phase = 'lobby';
      this.state.roundTimeRemaining = 180;
      this.allLockedTriggered = false;
      this.roundIntermissionUntil = 0;
    } else if (this.state.phase === 'playing') {
      this.checkRoundComplete();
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
    this.carriedOrigin.clear();
    const now = Date.now();
    this.roundIntermissionUntil = withCountdown ? now + 5000 : 0;
    let slot = 0;
    this.state.players.forEach((p: PlayerState) => {
      this.clearSentinelStats(p, false);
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
            reason: 'ROUND COMPLETE — NEXT PHRASE',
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

  private checkRoundComplete() {
    const active = this.getActivePlayers();
    if (active.length === 0) return;
    if (this.state.tokens.size === 0 && active.every((p) => !p.carriedWord)) {
      this.finishRound(false);
      return;
    }
    if (!this.allLockedTriggered && active.every((p) => Boolean(p.extractedWord))) {
      this.allLockedTriggered = true;
      if (this.state.roundTimeRemaining > 35) {
        this.state.roundTimeRemaining = 35;
        this.broadcast('final_countdown', { seconds: 35 });
      }
    }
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

    this.allLockedTriggered = false;
    this.state.roundTimeRemaining = 180;
    this.state.roundIndex = this.drawNextRoundIndex();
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

    // Clear any carried/extracted tokens on seed change so players start fresh in new map
    this.allLockedTriggered = false;
    this.resetPlayersForNewRound(false);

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

    let atriumSlot = 0;
    this.state.players.forEach((p: PlayerState) => {
      if (p.respawnUntil > 0 && now >= p.respawnUntil) {
        this.pendingSpawnMode.delete(p.id);
        const sp = this.getAtriumSpawn(atriumSlot++);
        this.clearSentinelStats(p, true);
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
