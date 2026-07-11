const { spawnSync } = require('node:child_process');
const path = require('node:path');

const root = path.resolve(__dirname, '..');

function fail(message) {
  console.error(`Production build failed: ${message}`);
  process.exit(1);
}

function run(command, args) {
  console.log(`> ${command} ${args.join(' ')}`);
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', env: process.env });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';

const target = process.argv[2];
const platformByTarget = { win: 'win32', linux: 'linux' };
if (!platformByTarget[target]) fail('Choose either win or linux.');
if (process.platform !== platformByTarget[target]) {
  fail(
    `${target} must be built on ${platformByTarget[target]} because Relay includes the native node-pty module.`,
  );
}

const requestedArchitecture = process.argv.slice(3).find((argument) => ['--arm64', '--x64'].includes(argument));
const architecture = requestedArchitecture || `--${process.arch}`;
const builderArgs = [`--${target}`, architecture];
if (target === 'win') builderArgs.push('--config.forceCodeSigning=true');

run(npmCommand, ['run', 'build']);
run(npmCommand, ['exec', 'electron-builder', '--', ...builderArgs]);
run(process.execPath, ['scripts/create-release-checksums.cjs']);
