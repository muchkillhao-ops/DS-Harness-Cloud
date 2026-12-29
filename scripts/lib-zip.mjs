import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';

const crcTable = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  crcTable[i] = c >>> 0;
}
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function extractZip(zipPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const py = [
    'import sys, zipfile',
    'with zipfile.ZipFile(sys.argv[1]) as z:',
    '    z.extractall(sys.argv[2])',
  ].join('\n');
  const r = spawnSync('python3', ['-c', py, zipPath, destDir], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('unzip failed: ' + r.stderr);
}

function walk(dir, base = dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(base, full).split(path.sep).join('/');
    if (entry.isDirectory()) walk(full, base, out);
    else if (entry.isFile()) out.push({ full, rel, size: fs.statSync(full).size });
  }
  return out;
}

const NO_COMPRESS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.zip', '.gz', '.pak', '.dat', '.woff2', '.7z']);

export function createZipFromDir(srcDir, outZipPath, rootPrefix = '') {
  const files = walk(srcDir);
  const fd = fs.openSync(outZipPath, 'w');
  const central = [];
  let offset = 0;

  const writeBuf = (b) => { fs.writeSync(fd, b); offset += b.length; };

  for (const f of files) {
    const nameUtf8 = Buffer.from(rootPrefix ? `${rootPrefix}/${f.rel}` : f.rel, 'utf8');
    const ext = path.extname(f.rel).toLowerCase();
    const method = NO_COMPRESS.has(ext) || f.size === 0 ? 0 : 8;
    const raw = fs.readFileSync(f.full);
    const data = method === 8 ? zlib.deflateRawSync(raw, { level: 6 }) : raw;
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x21, 12); // fixed dos date/time (deterministic)
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameUtf8.length, 26);
    local.writeUInt16LE(0, 28);
    writeBuf(local);
    writeBuf(nameUtf8);
    writeBuf(data);

    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(method, 10);
    cen.writeUInt16LE(0, 12);
    cen.writeUInt16LE(0x21, 14);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(data.length, 20);
    cen.writeUInt32LE(raw.length, 24);
    cen.writeUInt16LE(nameUtf8.length, 28);
    cen.writeUInt16LE(0, 30);
    cen.writeUInt16LE(0, 32);
    cen.writeUInt16LE(0, 34);
    cen.writeUInt16LE(0, 36);
    cen.writeUInt32LE(0, 38); // external attrs
    cen.writeUInt32LE(localOffsetOf(offset, local.length, nameUtf8.length, data.length), 42);
    central.push({ cen, nameUtf8 });
  }

  const startOfCentral = offset;
  let centralSize = 0;
  for (const c of central) { writeBuf(c.cen); writeBuf(c.nameUtf8); centralSize += c.cen.length + c.nameUtf8.length; }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(central.length, 8);
  eocd.writeUInt16LE(central.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(startOfCentral, 16);
  eocd.writeUInt16LE(0, 20);
  writeBuf(eocd);
  fs.closeSync(fd);
  return { files: files.length, size: offset };
}

function localOffsetOf(currentOffsetAfterRecord, localLen, nameLen, dataLen) {
  return currentOffsetAfterRecord - (localLen + nameLen + dataLen);
}
