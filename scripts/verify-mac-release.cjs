const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const releaseDir = path.join(root, 'release');

function fail(message) {
  console.error(`macOS release verification failed: ${message}`);
  process.exit(1);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options,
  });
  const output = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
  if (result.status !== 0) {
    fail(`${command} ${args.join(' ')} failed${output ? `:\n${output}` : ''}`);
  }
  return output;
}

function findApps(directory, depth = 0) {
  if (!fs.existsSync(directory) || depth > 3) return [];
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.name === 'legacy-unsigned' || entry.name.startsWith('.')) return [];
    if (entry.isDirectory() && entry.name.endsWith('.app')) return [entryPath];
    return entry.isDirectory() ? findApps(entryPath, depth + 1) : [];
  });
}

const requestedApps = process.argv.slice(2).map((entry) => path.resolve(root, entry));
const apps = requestedApps.length > 0 ? requestedApps : findApps(releaseDir);
if (apps.length === 0) fail('No .app bundles were found. Pass an app path or build a release first.');

for (const appPath of apps) {
  if (!fs.existsSync(appPath)) fail(`App bundle does not exist: ${appPath}`);
  run('codesign', ['--verify', '--deep', '--strict', '--verbose=4', appPath]);
  const displayDetails = run('codesign', ['--display', '--verbose=4', appPath]);
  if (/Signature=adhoc/.test(displayDetails) || /TeamIdentifier=not set/.test(displayDetails)) {
    fail(`${appPath} is only ad-hoc signed.`);
  }
  if (!/Authority=Developer ID Application:/.test(displayDetails)) {
    fail(`${appPath} is not signed with a Developer ID Application certificate.`);
  }
  run('spctl', ['--assess', '--type', 'execute', '--verbose=4', appPath]);
  run('xcrun', ['stapler', 'validate', appPath]);
  console.log(`Verified signed and notarized app: ${appPath}`);
}
