export type KeybindAction =
  | 'moveForward'
  | 'moveBack'
  | 'moveLeft'
  | 'moveRight'
  | 'jump'
  | 'sprint'
  | 'fastFall'
  | 'fire'
  | 'grapple'
  | 'grappleAlt'
  | 'zoom'
  | 'reload'
  | 'swapWeapon'
  | 'flashlight'
  | 'scoreboard'
  | 'quiz1'
  | 'quiz2'
  | 'quiz3'
  | 'quiz4';

export type KeybindConfig = Record<KeybindAction, string>;

export interface KeybindSettings {
  binds: KeybindConfig;
  scrollWheelSwap: boolean;
}

export const DEFAULT_KEYBINDS: KeybindConfig = {
  moveForward: 'KeyW',
  moveBack: 'KeyS',
  moveLeft: 'KeyA',
  moveRight: 'KeyD',
  jump: 'Space',
  sprint: 'ShiftLeft',
  fastFall: 'KeyC',
  fire: 'Mouse0',
  grapple: 'Mouse2',
  grappleAlt: 'KeyE',
  zoom: 'KeyZ',
  reload: 'KeyR',
  swapWeapon: 'KeyQ',
  flashlight: 'KeyF',
  scoreboard: 'Tab',
  quiz1: 'Digit1',
  quiz2: 'Digit2',
  quiz3: 'Digit3',
  quiz4: 'Digit4',
};

export interface KeybindGroup {
  title: string;
  items: Array<{ action: KeybindAction; label: string }>;
}

export const KEYBIND_GROUPS: KeybindGroup[] = [
  {
    title: 'MOVEMENT',
    items: [
      { action: 'moveForward', label: 'Move Forward' },
      { action: 'moveBack', label: 'Move Backward' },
      { action: 'moveLeft', label: 'Strafe Left' },
      { action: 'moveRight', label: 'Strafe Right' },
      { action: 'jump', label: 'Jump / Fly Up' },
      { action: 'sprint', label: 'Sprint / Boost' },
      { action: 'fastFall', label: 'Fast Fall / Fly Down' },
    ],
  },
  {
    title: 'COMBAT & GEAR',
    items: [
      { action: 'fire', label: 'Fire Weapon / Prism' },
      { action: 'grapple', label: 'Grapple (Primary)' },
      { action: 'grappleAlt', label: 'Grapple (Alt Key)' },
      { action: 'zoom', label: 'Scope / Zoom (2x)' },
      { action: 'reload', label: 'Reload Weapon' },
      { action: 'swapWeapon', label: 'Swap Weapon' },
      { action: 'flashlight', label: 'Toggle Flashlight' },
    ],
  },
  {
    title: 'HUD & QUIZ',
    items: [
      { action: 'scoreboard', label: 'Show Leaderboard' },
      { action: 'quiz1', label: 'Quiz Choice 1 (▲)' },
      { action: 'quiz2', label: 'Quiz Choice 2 (◆)' },
      { action: 'quiz3', label: 'Quiz Choice 3 (●)' },
      { action: 'quiz4', label: 'Quiz Choice 4 (■)' },
    ],
  },
];

const STORAGE_KEY = 'grapple_rush_keybinds_v1';

/** Loads persisted keybind settings merged with defaults. */
export function loadKeybindSettings(): KeybindSettings {
  const binds: KeybindConfig = { ...DEFAULT_KEYBINDS };
  let scrollWheelSwap = true;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<{
        binds: Partial<Record<KeybindAction, string>>;
        scrollWheelSwap: boolean;
      }>;
      if (parsed.binds) {
        (Object.keys(DEFAULT_KEYBINDS) as KeybindAction[]).forEach((act) => {
          const val = parsed.binds?.[act];
          if (typeof val === 'string' && val.length > 0) {
            binds[act] = val;
          }
        });
      }
      if (typeof parsed.scrollWheelSwap === 'boolean') {
        scrollWheelSwap = parsed.scrollWheelSwap;
      }
    }
  } catch {
    // Ignore storage read errors in restricted contexts
  }
  return { binds, scrollWheelSwap };
}

/** Saves the current keybind settings to localStorage. */
export function saveKeybindSettings(settings: KeybindSettings): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage quota or privacy-mode errors
  }
}

/** Resets all bindings and scroll wheel toggle to defaults and saves. */
export function resetKeybindSettings(): KeybindSettings {
  const fresh: KeybindSettings = {
    binds: { ...DEFAULT_KEYBINDS },
    scrollWheelSwap: true,
  };
  saveKeybindSettings(fresh);
  return fresh;
}

/**
 * Assigns `code` to `action`. If another action already uses `code`, swaps that
 * conflicting action to `action`'s previous code and returns its action id.
 */
export function setActionBind(
  settings: KeybindSettings,
  action: KeybindAction,
  code: string
): KeybindAction | null {
  const prevCode = settings.binds[action];
  let swappedAction: KeybindAction | null = null;
  if (prevCode === code) {
    return null;
  }
  (Object.keys(settings.binds) as KeybindAction[]).forEach((other) => {
    if (other !== action && settings.binds[other] === code) {
      settings.binds[other] = prevCode;
      swappedAction = other;
    }
  });
  settings.binds[action] = code;
  saveKeybindSettings(settings);
  return swappedAction;
}

/** Normalizes a DOM MouseEvent.button number to a bind code string. */
export function mouseButtonToCode(button: number): string {
  return `Mouse${button}`;
}

const SPECIAL_LABELS: Record<string, string> = {
  Mouse0: 'LMB',
  Mouse1: 'MMB',
  Mouse2: 'RMB',
  Mouse3: 'MB4',
  Mouse4: 'MB5',
  Space: 'SPACE',
  ShiftLeft: 'L-SHIFT',
  ShiftRight: 'R-SHIFT',
  ControlLeft: 'L-CTRL',
  ControlRight: 'R-CTRL',
  AltLeft: 'L-ALT',
  AltRight: 'R-ALT',
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
  Tab: 'TAB',
  Backquote: '`',
  BracketLeft: '[',
  BracketRight: ']',
};

/** Converts an internal KeyboardEvent.code / MouseN string to a compact badge label. */
export function formatBindCode(code: string): string {
  if (SPECIAL_LABELS[code]) return SPECIAL_LABELS[code];
  if (code.startsWith('Key')) return code.slice(3).toUpperCase();
  if (code.startsWith('Digit')) return code.slice(5);
  if (code.startsWith('Numpad')) return `NUM ${code.slice(6).toUpperCase()}`;
  return code.toUpperCase();
}
