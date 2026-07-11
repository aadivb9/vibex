const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const source = path.join(root, 'public', 'favicon.svg');
const buildDir = path.join(root, 'build');
const iconset = path.join(buildDir, 'icon.iconset');
const linuxIcons = path.join(buildDir, 'icons');

function fail(message) {
  console.error(`Icon generation failed: ${message}`);
  process.exit(1);
}

function run(command, args) {
  execFileSync(command, args, { cwd: root, stdio: 'inherit' });
}

if (process.platform !== 'darwin') {
  fail('Run this script on macOS; it uses the built-in sips and iconutil tools.');
}
if (!fs.existsSync(source)) fail(`Missing source artwork at ${source}`);

fs.rmSync(iconset, { recursive: true, force: true });
fs.mkdirSync(iconset, { recursive: true });
fs.mkdirSync(linuxIcons, { recursive: true });

const iconsetSizes = [
  ['icon_16x16.png', 16],
  ['icon_16x16@2x.png', 32],
  ['icon_32x32.png', 32],
  ['icon_32x32@2x.png', 64],
  ['icon_128x128.png', 128],
  ['icon_128x128@2x.png', 256],
  ['icon_256x256.png', 256],
  ['icon_256x256@2x.png', 512],
  ['icon_512x512.png', 512],
  ['icon_512x512@2x.png', 1024],
];

for (const [filename, size] of iconsetSizes) {
  run('sips', ['-s', 'format', 'png', '-z', String(size), String(size), source, '--out', path.join(iconset, filename)]);
}

run('iconutil', ['-c', 'icns', iconset, '-o', path.join(buildDir, 'icon.icns')]);
run('sips', ['-s', 'format', 'ico', '-z', '256', '256', source, '--out', path.join(buildDir, 'icon.ico')]);

for (const size of [16, 32, 48, 64, 128, 256, 512, 1024]) {
  run('sips', [
    '-s',
    'format',
    'png',
    '-z',
    String(size),
    String(size),
    source,
    '--out',
    path.join(linuxIcons, `${size}x${size}.png`),
  ]);
}

fs.rmSync(iconset, { recursive: true, force: true });
console.log('Created build/icon.icns, build/icon.ico, and build/icons/*.png');
