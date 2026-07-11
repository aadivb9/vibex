const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const productName = packageJson.build?.productName || packageJson.productName || packageJson.name;

function fail(message) {
  console.error(`macOS production build failed: ${message}`);
  process.exit(1);
}

function run(command, args, env = process.env) {
  console.log(`> ${command} ${args.join(' ')}`);
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', env });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

if (process.platform !== 'darwin') fail('macOS releases must be built on macOS.');

const requested = process.argv.slice(2);
const allowed = new Set(['--arm64', '--x64', '--all']);
if (requested.some((argument) => !allowed.has(argument))) {
  fail(`Unknown option. Use --arm64, --x64, or --all.`);
}
const architectures = requested.includes('--all')
  ? ['arm64', 'x64']
  : requested.includes('--arm64')
    ? ['arm64']
    : requested.includes('--x64')
      ? ['x64']
      : [process.arch];

run('node', ['scripts/check-mac-production-release.cjs']);
run('npm', ['run', 'build']);

for (const arch of architectures) {
  run('./node_modules/.bin/electron-builder', [
    '--mac',
    `--${arch}`,
    '--config.forceCodeSigning=true',
  ]);

  const appDirectories = arch === 'x64' ? ['mac', 'mac-x64'] : [`mac-${arch}`];
  const appPath = appDirectories
    .map((directory) => path.join(root, 'release', directory, `${productName}.app`))
    .find((candidate) => fs.existsSync(candidate));
  if (!appPath) fail(`electron-builder did not produce a ${productName}.app bundle for ${arch}.`);
  run('node', ['scripts/verify-mac-release.cjs', appPath]);
}

run('node', ['scripts/create-release-checksums.cjs']);
console.log(`Production macOS release complete for: ${architectures.join(', ')}`);
