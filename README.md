# LEXICON // DRIFT

A browser-based 3D first-person PvP educational extraction game built with **Three.js**, **Vite**, **TypeScript**, **Node.js**, and **Colyseus 0.18**. Designed for classroom LAN play, students grapple across procedural Marching Cubes asteroids, shatter semantic word crystals, tag opponents, and extract the strongest contextual match back to the Central Atrium.

## Key Features

- **Procedural Marching Cubes Asteroids:** 1 Central Atrium asteroid (`outerRadius: 41`) surrounded by 6 themed outer asteroids (`celestial`, `environment`, `household`, `structures`, `creatures`, `objects`) generated deterministically from a shared seed with 3D BFS pocket elimination.
- **Educational Extraction Loop:** 14 randomized sentence-completion prompts (`EDUCATION_POOL`), 3-hit word crystal tokens spawned in reachable cave nodes, semantic `fit%` scoring, and an End-of-Round Fit Comparison card.
- **VIP Host Lobby & Unique Skins:** Text-only waiting lobby displaying the live roster, **★ VIP HOST** controls (`START MATCH`, `NEW SEED`, `NEXT PHRASE`), LAN IP + scannable QR code, and 6 unique colorized Kenney Blocky Character skins with a live rotating 3D skin preview.
- **Movement & Combat:** Karlson-style SpringJoint grapple (`RMB` / `E`), sprint (`Shift`), double jump (`Space`), fast fall (`C`), 7 Kenney Blaster Kit weapons with permanent alternate-loadout swapping (`Scroll Wheel` / `Arrow Keys`) until elimination or round end, Atrium Safe Dome protection, 6 HP balance, and a 5-minute round timer.
- **Giant Sentinel Mode & Last Prism:** Players who lock a token transform into a 3x-sized Giant Sentinel (`2` HP) spawning above the center dome with collision-aware freecam flight and a Terraria-style **Last Prism Death Ray** (`10s` fuel, `20s` cooldown, continuous recoil, under-cursor meter).
- **3-Asteroid Gauntlet Run:** Single-player practice course chaining 3 procedural Marching Cubes asteroids (`ALPHA CAVERN`, `NEXUS CORE`, `APEX VAULT`) with grapple anchors, targets, and a speedrun timer.
- **Classroom Projector View:** Dedicated `/projector.html` spectator flyover with LAN join QR code, live leaderboard, and teacher controls.
- **Visual Polish:** `UnrealBloomPass`, reactive **Chromatic Aberration + Cinematic Vignette** post-processing, custom Tron triplanar grid shader, and procedural Web Audio synthesis.

## Quick Start

### Development Mode (Hot Reload)
```bash
npm install
npm run dev
```
- **Player Client:** `http://localhost:5173` (or `http://<YOUR_LAN_IP>:5173`)
- **Projector View:** `http://<YOUR_LAN_IP>:5173/projector.html`
- **Colyseus Server:** Port `2567`

### Production Mode (Single Port)
```bash
npm install
npm run build
NODE_ENV=production npm start
```
Serves both the built client and Colyseus multiplayer server on port `2567`.

### Re-fetching CC0 Assets
```bash
npm run setup:assets
```
Downloads and extracts the CC0 Kenney GLB models and textures into `client/public/models/`.

## Controls

| Action | Active Drifter | Giant Sentinel Spectator |
| --- | --- | --- |
| Move / Fly | `WASD` | `WASD` (3D freecam) |
| Jump / Ascend | `Space` (Double Jump) | `Space` |
| Fast Fall / Descend | `C` | `C` |
| Sprint / Boost | `Shift` | `Shift` |
| Shoot / Death Ray | `Left Click` | `Left Click` (Hold to focus) |
| Grapple | `Right Click` or `E` | — |
| Swap Loadout | `Scroll Wheel` / `Arrow Keys` | — |
| Reload | `R` | — |
| Drop Token | `Q` or `G` | — |
| Flashlight | `F` | `F` |
| Leaderboard | `Tab` | `Tab` |

## Credits

- Low-poly CC0 3D weapons, targets, characters, and sci-fi props by **Kenney** (`blaster-kit`, `blocky-characters`, `space-station-kit`).
