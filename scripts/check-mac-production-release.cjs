const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');

function fail(message) {
  console.error(`Production release check failed: ${message}`);
  process.exit(1);
}

let identities = '';
try {
  identities = execFileSync('security', ['find-identity', '-v', '-p', 'codesigning'], {
    encoding: 'utf8',
  });
} catch (error) {
  fail(`Unable to inspect the macOS keychain: ${error.message}`);
}

const hasDeveloperId = /Developer ID Application:/.test(identities);
const hasImportableCertificate = Boolean(process.env.CSC_LINK && process.env.CSC_KEY_PASSWORD);
if (!hasDeveloperId && !hasImportableCertificate) {
  fail(
    'No Developer ID Application certificate is installed. Install one in Keychain, or set CSC_LINK + CSC_KEY_PASSWORD for an importable certificate.',
  );
}

const hasApiKey = process.env.APPLE_API_KEY && process.env.APPLE_API_KEY_ID && process.env.APPLE_API_ISSUER;
const hasAppleId =
  process.env.APPLE_ID && process.env.APPLE_APP_SPECIFIC_PASSWORD && process.env.APPLE_TEAM_ID;
const hasKeychainProfile = process.env.APPLE_KEYCHAIN_PROFILE;
const hasPartialApiKey =
  !hasApiKey && Boolean(process.env.APPLE_API_KEY || process.env.APPLE_API_KEY_ID || process.env.APPLE_API_ISSUER);
const hasPartialAppleId =
  !hasAppleId &&
  Boolean(process.env.APPLE_ID || process.env.APPLE_APP_SPECIFIC_PASSWORD || process.env.APPLE_TEAM_ID);

if (hasPartialApiKey) {
  fail('API-key notarization requires APPLE_API_KEY + APPLE_API_KEY_ID + APPLE_API_ISSUER together.');
}
if (hasPartialAppleId) {
  fail('Apple-ID notarization requires APPLE_ID + APPLE_APP_SPECIFIC_PASSWORD + APPLE_TEAM_ID together.');
}

if (!hasApiKey && !hasAppleId && !hasKeychainProfile) {
  fail(
    'Missing notarization credentials. Set APPLE_API_KEY + APPLE_API_KEY_ID + APPLE_API_ISSUER, or APPLE_ID + APPLE_APP_SPECIFIC_PASSWORD + APPLE_TEAM_ID, or APPLE_KEYCHAIN_PROFILE.',
  );
}

if (hasApiKey && !path.isAbsolute(process.env.APPLE_API_KEY)) {
  fail('APPLE_API_KEY must be an absolute path to the App Store Connect .p8 key.');
}
if (hasApiKey && !fs.existsSync(process.env.APPLE_API_KEY)) {
  fail(`APPLE_API_KEY does not exist: ${process.env.APPLE_API_KEY}`);
}

for (const relativePath of ['build/icon.icns', 'build/entitlements.mac.plist']) {
  if (!fs.existsSync(path.join(root, relativePath))) fail(`Missing required release asset: ${relativePath}`);
}

console.log('Production release check passed.');
