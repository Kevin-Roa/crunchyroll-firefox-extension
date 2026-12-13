// Compile through npm run build, then package the generated classic scripts and static assets.
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SRC = join(ROOT, 'src');
const COMPILED = join(ROOT, '.build', 'src');
const DIST = join(ROOT, 'dist');

// Source files that are not part of the shipped extension.
const EXCLUDE = new Set(['manifest.json', join('icons', 'icon.svg')]);

const GECKO_ID = 'crunchyroll-reddit-mal@example.local'; // changing it changes the MAL redirect URL

type BaseManifest = { short_name: string; version: string; manifest_version: number; [key: string]: unknown };
const TARGETS = {
  chrome: (m: BaseManifest) => ({
    ...m,
    minimum_chrome_version: '111', // content_scripts "world": "MAIN"
    background: { service_worker: 'background.js' },
  }),
  firefox: (m: BaseManifest) => ({
    ...m,
    background: { scripts: ['compat.js', 'state-machines.js', 'settings.js', 'mal.js', 'anilist.js', 'background.js'] },
    browser_specific_settings: {
      gecko: {
        id: GECKO_ID,
        strict_min_version: '128.0', // content_scripts "world": "MAIN"
        // What leaves the browser (see PRIVACY.md): the MAL login, the series/episode you watch,
        // and text read from the Crunchyroll page to find the matching discussion.
        data_collection_permissions: { required: ['authenticationInfo', 'browsingActivity', 'websiteContent'] },
      },
    },
  }),
};

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? files(p) : [p];
  });
}

// ---------- minimal zip writer (deflate, no dependencies) ----------
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf: Buffer) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function zip(entries: { name: string; data: Buffer }[]) { // entries: [{ name, data: Buffer }]
  const local: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  const DOS_DATE = ((2020 - 1980) << 9) | (1 << 5) | 1; // fixed timestamp -> reproducible archives
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const packed = deflateRawSync(data, { level: 9 });
    const crc = crc32(data);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(0x0800, 6);
    head.writeUInt16LE(8, 8); head.writeUInt16LE(0, 10); head.writeUInt16LE(DOS_DATE, 12);
    head.writeUInt32LE(crc, 14); head.writeUInt32LE(packed.length, 18); head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(nameBuf.length, 26); head.writeUInt16LE(0, 28);
    local.push(head, nameBuf, packed);

    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6); cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(8, 10); cen.writeUInt16LE(0, 12); cen.writeUInt16LE(DOS_DATE, 14);
    cen.writeUInt32LE(crc, 16); cen.writeUInt32LE(packed.length, 20); cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28); cen.writeUInt32LE(offset, 42);
    central.push(cen, nameBuf);
    offset += head.length + nameBuf.length + packed.length;
  }
  const cenSize = central.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cenSize, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end]);
}

// ---------- build ----------
const base: BaseManifest = JSON.parse(readFileSync(join(SRC, 'manifest.json'), 'utf8'));
const sources = files(SRC).map((path) => relative(SRC, path))
  .filter((path) => !EXCLUDE.has(path) && !path.endsWith('.d.ts'))
  .map((path) => path.endsWith('.ts')
    ? { output: path.replace(/\.ts$/, '.js'), input: join(COMPILED, path.replace(/\.ts$/, '.js')) }
    : { output: path, input: join(SRC, path) })
  .concat({ output: 'LICENSE', input: join(ROOT, 'LICENSE') })
  .sort((a, b) => a.output < b.output ? -1 : a.output > b.output ? 1 : 0);
const slug = base.short_name.toLowerCase().replace(/[^a-z0-9]+/g, '-');

const wanted = process.argv.slice(2);
for (const t of wanted) if (!Object.hasOwn(TARGETS, t)) { console.error(`Unknown target "${t}". Use: ${Object.keys(TARGETS).join(', ')}`); process.exit(1); }

for (const [target, makeManifest] of Object.entries(TARGETS)) {
  if (wanted.length && !wanted.includes(target)) continue;
  const out = join(DIST, target);
  if (existsSync(out)) {
    const expected = join(realpathSync(ROOT), 'dist', target);
    if (realpathSync(out) !== expected) throw new Error('Unexpected output directory: ' + out);
    rmSync(out, { recursive: true });
  }
  mkdirSync(out, { recursive: true });

  const entries: { name: string; data: Buffer }[] = [];
  for (const { input, output } of sources) {
    mkdirSync(dirname(join(out, output)), { recursive: true });
    cpSync(input, join(out, output));
    entries.push({ name: output.split(sep).join('/'), data: readFileSync(input) });
  }
  const manifest = Buffer.from(JSON.stringify(makeManifest(base), null, 2) + '\n');
  writeFileSync(join(out, 'manifest.json'), manifest);
  entries.unshift({ name: 'manifest.json', data: manifest });

  const zipPath = join(DIST, `${slug}-${base.version}-${target}.zip`);
  writeFileSync(zipPath, zip(entries));
  console.log(`${target.padEnd(8)} ${relative(ROOT, out)}${sep}  +  ${relative(ROOT, zipPath)}`);
}

// ---------- source archive ----------
// AMO requires the original source for compiled add-ons: everything needed to reproduce dist/firefox.
if (!wanted.length || wanted.includes('firefox')) {
  const paths = ['LICENSE', 'README.md', 'PRIVACY.md', 'package.json', 'package-lock.json', 'tsconfig.json', 'tsconfig.scripts.json']
    .concat(['scripts', 'src'].flatMap((dir) => files(join(ROOT, dir))).map((path) => relative(ROOT, path)))
    .sort();
  const sourcePath = join(DIST, `${slug}-${base.version}-source.zip`);
  writeFileSync(sourcePath, zip(paths.map((path) => ({ name: path.split(sep).join('/'), data: readFileSync(join(ROOT, path)) }))));
  console.log(`source   ${relative(ROOT, sourcePath)}`);
  if (GECKO_ID.endsWith('@example.local')) console.warn('Warning: GECKO_ID is still a placeholder. Set it before the first AMO upload.');
}
