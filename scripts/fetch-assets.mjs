import { mkdirSync, writeFileSync, rmSync } from "fs";
import { inflateRawSync } from "zlib";
import { resolve, dirname, basename } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUT_ROOT = resolve(__dirname, "../client/public/models");

// Clean & recreate separated asset namespaces so each pack keeps its own Textures/colormap.png
rmSync(OUT_ROOT, { recursive: true, force: true });
for (const sub of ["blasters/Textures", "characters/Textures", "scifi/Textures"]) {
  mkdirSync(resolve(OUT_ROOT, sub), { recursive: true });
}

function parseZipEntries(buf) {
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error("ZIP EOCD not found");

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  const entries = [];
  let ptr = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (buf.readUInt32LE(ptr) !== 0x02014b50) break;
    const method = buf.readUInt16LE(ptr + 10);
    const compSize = buf.readUInt32LE(ptr + 20);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localHeaderOffset = buf.readUInt32LE(ptr + 42);
    const name = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString("utf8");

    entries.push({
      name,
      extract() {
        const lNameLen = buf.readUInt16LE(localHeaderOffset + 26);
        const lExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
        const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
        const slice = buf.subarray(dataStart, dataStart + compSize);
        if (method === 0) return slice;
        if (method === 8) return inflateRawSync(slice);
        throw new Error(`Unsupported compression method ${method}`);
      }
    });
    ptr += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

async function fetchKenneyZip(slug) {
  const pageUrl = `https://kenney.nl/assets/${slug}`;
  const pageRes = await fetch(pageUrl);
  const cookies = pageRes.headers.getSetCookie
    ? pageRes.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ")
    : pageRes.headers.get("set-cookie") || "";
  const html = await pageRes.text();

  const marker = "data-download-id=";
  const idx = html.indexOf(marker);
  if (idx < 0) throw new Error(`Could not find download id on ${pageUrl}`);
  const quote = html[idx + marker.length];
  const dlId = html.slice(idx + marker.length + 1).split(quote)[0];

  const linkRes = await fetch(`https://kenney.nl/download-link/${dlId}`, {
    headers: { cookie: cookies, referer: pageUrl }
  });
  const { url } = await linkRes.json();
  if (!url) throw new Error(`No signed URL returned for ${slug}`);

  console.log(`⬇ Downloading CC0 pack: ${slug}...`);
  const zipRes = await fetch(url);
  if (!zipRes.ok) throw new Error(`HTTP ${zipRes.status} downloading ${slug}`);
  return Buffer.from(await zipRes.arrayBuffer());
}

function saveEntry(entries, srcBasename, outPath) {
  const prefix = srcBasename.split("-")[0].toLowerCase();
  const match =
    entries.find((e) => basename(e.name).toLowerCase() === srcBasename.toLowerCase()) ||
    entries.find((e) => e.name.toLowerCase().endsWith(".glb") && basename(e.name).toLowerCase().startsWith(prefix));
  if (!match) {
    console.warn(`   ! Missing ${srcBasename}`);
    return 0;
  }
  const buf = match.extract();
  writeFileSync(outPath, buf);
  console.log(`   ✓ ${outPath.replace(OUT_ROOT, "models")} (${(buf.length / 1024).toFixed(1)} KB)`);
  return buf.length;
}

async function main() {
  let totalBytes = 0;

  // 1. Blaster Kit -> models/blasters/
  const blasterEntries = parseZipEntries(await fetchKenneyZip("blaster-kit"));
  const blasterMap = [
    ["blaster-b.glb", "blaster-b.glb"],
    ["blaster-d.glb", "blaster-d.glb"],
    ["blaster-e.glb", "blaster-e.glb"],
    ["blaster-f.glb", "blaster-f.glb"],
    ["blaster-g.glb", "blaster-g.glb"],
    ["blaster-l.glb", "blaster-l.glb"],
    ["blaster-p.glb", "blaster-p.glb"],
    ["grenade-a.glb", "grenade-a.glb"],
    ["grenade-b.glb", "grenade-b.glb"],
    ["target-a.glb", "target.glb"],
    ["crate-small.glb", "crate-small.glb"],
    ["crate-medium.glb", "crate-medium.glb"],
    ["crate-wide.glb", "crate-wide.glb"],
    ["foam-bullet-a.glb", "dart.glb"]
  ];
  for (const [src, dst] of blasterMap) {
    totalBytes += saveEntry(blasterEntries, src, resolve(OUT_ROOT, "blasters", dst));
  }
  for (const tex of blasterEntries.filter((e) => e.name.includes("GLB") && e.name.toLowerCase().endsWith(".png"))) {
    const b = tex.extract();
    totalBytes += b.length;
    writeFileSync(resolve(OUT_ROOT, "blasters/Textures", basename(tex.name)), b);
  }

  // 2. Blocky Characters -> models/characters/
  const charEntries = parseZipEntries(await fetchKenneyZip("blocky-characters"));
  for (const letter of ["a", "b", "c", "d", "e", "f"]) {
    totalBytes += saveEntry(charEntries, `character-${letter}.glb`, resolve(OUT_ROOT, `characters/character-${letter}.glb`));
  }
  for (const tex of charEntries.filter((e) => e.name.includes("GLB") && /texture-[a-z]\.png/i.test(e.name))) {
    const b = tex.extract();
    totalBytes += b.length;
    writeFileSync(resolve(OUT_ROOT, "characters/Textures", basename(tex.name)), b);
  }

  // 3. Space Station Kit -> models/scifi/
  const spaceEntries = parseZipEntries(await fetchKenneyZip("space-station-kit"));
  const spaceMap = [
    ["computer-system.glb", "terminal-console.glb"],
    ["table-display-planet.glb", "holo-table.glb"],
    ["display-wall-wide.glb", "sector-banner.glb"],
    ["container-tall.glb", "pedestal.glb"]
  ];
  for (const [src, dst] of spaceMap) {
    totalBytes += saveEntry(spaceEntries, src, resolve(OUT_ROOT, "scifi", dst));
  }
  for (const tex of spaceEntries.filter((e) => e.name.includes("GLB") && e.name.toLowerCase().endsWith(".png"))) {
    const b = tex.extract();
    totalBytes += b.length;
    writeFileSync(resolve(OUT_ROOT, "scifi/Textures", basename(tex.name)), b);
  }

  console.log(`\n✨ All CC0 GLB assets unpacked! Total size: ${(totalBytes / 1024).toFixed(1)} KB`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
