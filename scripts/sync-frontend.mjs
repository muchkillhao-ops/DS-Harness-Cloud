#!/usr/bin/env node
// Sync the bundled official frontend dist from the NAS DSH installation.
// Run this on Synology after the brain DSH version upgrades so the native shell
// always serves the exact frontend build matching the brain backend.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const src = process.argv[2] || '/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-web-frontend/dist';
const dest = path.join(projectRoot, 'frontend-dist');

if (!fs.existsSync(path.join(src, 'index.html'))) {
  console.error('Source frontend dist not found or missing index.html:', src);
  process.exit(1);
}

fs.rmSync(dest, { recursive: true, force: true });
fs.cpSync(src, dest, { recursive: true });
fs.chmodSync(dest, 0o755);
for (const entry of fs.readdirSync(dest, { recursive: true })) {
  const p = path.join(dest, entry);
  try { fs.chmodSync(p, fs.statSync(p).isDirectory() ? 0o755 : 0o644); } catch {}
}
const iconSrc = path.join(dest, 'icon-512.png');
if (fs.existsSync(iconSrc)) fs.copyFileSync(iconSrc, path.join(projectRoot, 'icon.png'));
console.log('Synced frontend dist from:', src, '->', dest);
