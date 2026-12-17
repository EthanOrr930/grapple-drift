import { Schema, type, MapSchema } from '@colyseus/schema';

export class PlayerState extends Schema {
  @type('string') id: string = '';
  @type('string') name: string = 'Drifter';
  @type('number') avatarIndex: number = 0;
  @type('string') colorHex: string = '#00e5ff';

  @type('number') x: number = 0;
  @type('number') y: number = -9.5;
  @type('number') z: number = 14;
  @type('number') yaw: number = 0;
  @type('number') pitch: number = 0;
  @type('number') speed: number = 0;

  @type('string') weaponId: string = 'pulse';
  @type('string') specialWeaponId: string = '';
  @type('string') weaponSlots: string = 'pulse,,';
  @type('number') activeSlot: number = 0;
  @type('number') weaponExpiresAt: number = 0;
  @type('number') overdriveUntil: number = 0;
  @type('number') surgeUntil: number = 0;

  @type('string') carriedWord: string = '';
  @type('string') carriedTheme: string = '';
  @type('number') carriedFit: number = 0;
  @type('string') carriedColor: string = '';

  @type('boolean') grappleActive: boolean = false;
  @type('number') gx: number = 0;
  @type('number') gy: number = 0;
  @type('number') gz: number = 0;

  @type('number') score: number = 0;
  @type('number') captures: number = 0;
  @type('number') tags: number = 0;
  @type('number') hp: number = 6;
  @type('number') maxHp: number = 6;
  @type('number') invulnUntil: number = 0;
  @type('number') respawnUntil: number = 0;

  @type('boolean') spectating: boolean = false;
  @type('string') extractedWord: string = '';
  @type('number') extractedFit: number = 0;
  @type('number') walletTokens: number = 0;
  @type('number') bankedTokens: number = 0;
  @type('boolean') inQuiz: boolean = false;

  @type('boolean') beamActive: boolean = false;
  @type('number') beamFocus: number = 0;
  @type('number') beamEx: number = 0;
  @type('number') beamEy: number = 0;
  @type('number') beamEz: number = 0;

  @type('number') sentinelShield: number = 0;
  @type('number') sentinelMaxShield: number = 0;
  @type('number') sentinelRegenWait: number = 0;
}

export class TokenState extends Schema {
  @type('string') id: string = '';
  @type('string') word: string = '';
  @type('string') theme: string = '';
  @type('number') fit: number = 0;
  @type('string') colorHex: string = '#00e5ff';
  @type('number') x: number = 0;
  @type('number') y: number = 0;
  @type('number') z: number = 0;
  @type('number') origX: number = 0;
  @type('number') origY: number = 0;
  @type('number') origZ: number = 0;
  @type('number') hp: number = 3;
  @type('number') maxHp: number = 3;
  @type('boolean') isDropped: boolean = false;
  @type('string') lockedOutIds: string = '';
}

export class PickupState extends Schema {
  @type('string') id: string = '';
  @type('string') kind: string = 'weapon'; // 'weapon' | 'powerup'
  @type('string') subType: string = '';    // WeaponId | 'overdrive' | 'surge'
  @type('number') x: number = 0;
  @type('number') y: number = 0;
  @type('number') z: number = 0;
  @type('number') cooldownUntil: number = 0;
}

export class DroneState extends Schema {
  @type('string') id: string = '';
  @type('number') ox: number = 0;
  @type('number') oy: number = 0;
  @type('number') oz: number = 0;
  @type('number') orbitRadius: number = 41;
  @type('number') angle: number = 0;
  @type('number') height: number = 0;
  @type('number') hp: number = 3;
  @type('number') maxHp: number = 3;
  @type('number') respawnUntil: number = 0;
}

export class C4State extends Schema {
  @type('string') id: string = '';
  @type('string') ownerId: string = '';
  @type('string') colorHex: string = '#ff2a85';
  @type('number') x: number = 0;
  @type('number') y: number = 0;
  @type('number') z: number = 0;
  @type('number') vx: number = 0;
  @type('number') vy: number = 0;
  @type('number') vz: number = 0;
  @type('boolean') stuck: boolean = false;
}

export class LexiconRoomState extends Schema {
  @type('string') phase: string = 'lobby'; // 'lobby' | 'playing'
  @type('string') hostId: string = '';
  @type('number') roundTimeRemaining: number = 300;
  @type('number') worldSeed: number = 4072;
  @type('number') roundIndex: number = 0;
  @type('string') roundId: string = 'cow_moon';
  @type('string') phrase: string = 'The cow jumped over the ____';
  @type('string') lastBanner: string = '';
  @type('number') totalCaptures: number = 0;

  @type({ map: PlayerState }) players = new MapSchema<PlayerState>();
  @type({ map: TokenState }) tokens = new MapSchema<TokenState>();
  @type({ map: PickupState }) pickups = new MapSchema<PickupState>();
  @type({ map: DroneState }) drones = new MapSchema<DroneState>();
  @type({ map: C4State }) c4s = new MapSchema<C4State>();
}
