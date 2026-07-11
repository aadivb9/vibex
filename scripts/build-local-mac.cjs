const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const productName = packageJson.build?.productName || packageJson.productName || packageJson.name;
const version = packageJson.version;
const arch = process.arch;
const tmpOut = '/private/tmp/relay-release';
const releaseDir = path.join(root, 'release');
const appDirectory = arch === 'x64' ? 'mac' : `mac-${arch}`;
const tmpApp = path.join(tmpOut, appDirectory, `${productName}.app`);
const releaseZip = path.join(releaseDir, `${productName}-${version}-mac-${arch}-unsigned.zip`);

function run(command, args, options = {}) {
  console.log(`> ${command} ${args.join(' ')}`);
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, ...options.env },
  });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

fs.rmSync(tmpOut, { recursive: true, force: true });
fs.mkdirSync(releaseDir, { recursive: true });

run('npm', ['run', 'build']);
run('./node_modules/.bin/electron-builder', ['--dir', '--config.directories.output=/private/tmp/relay-release'], {
  env: { CSC_IDENTITY_AUTO_DISCOVERY: 'false' },
});
run('codesign', ['--force', '--deep', '--sign', '-', tmpApp]);

const verify = execFileSync('codesign', ['--verify', '--deep', '--strict', '--verbose=2', tmpApp], {
  cwd: root,
  encoding: 'utf8',
  stdio: 'pipe',
});
if (verify) process.stdout.write(verify);

fs.rmSync(releaseZip, { force: true });
run('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', tmpApp, releaseZip]);

console.log(`\nCreated ${releaseZip}`);
console.log(`Signed app bundle is at ${tmpApp}`);
console.log('This artifact is ad-hoc signed and intentionally marked unsigned. Do not publish it.');
