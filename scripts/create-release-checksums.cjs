const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const releaseDir = path.join(root, 'release');
const manifestPath = path.join(releaseDir, 'SHA256SUMS.txt');
const releaseExtensions = new Set(['.dmg', '.zip', '.exe', '.appimage', '.deb']);

function fail(message) {
  console.error(`Checksum generation failed: ${message}`);
  process.exit(1);
}

if (!fs.existsSync(releaseDir)) fail('The release directory does not exist.');

const artifacts = fs
  .readdirSync(releaseDir, { withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => entry.name)
  .filter((name) => !name.toLowerCase().includes('unsigned'))
  .filter((name) => releaseExtensions.has(path.extname(name).toLowerCase()))
  .sort();

if (artifacts.length === 0) {
  fail('No public release artifacts were found. Unsigned artifacts are deliberately excluded.');
}

const lines = artifacts.map((name) => {
  const digest = crypto.createHash('sha256').update(fs.readFileSync(path.join(releaseDir, name))).digest('hex');
  return `${digest}  ${name}`;
});
fs.writeFileSync(manifestPath, `${lines.join('\n')}\n`, { mode: 0o644 });
console.log(`Created ${manifestPath} for ${artifacts.length} artifact${artifacts.length === 1 ? '' : 's'}.`);
