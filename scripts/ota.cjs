// Builds a signed JavaScript update for the APK version in build.gradle.
//   node scripts/ota.cjs            build into artifacts/ota
//   node scripts/ota.cjs --publish  build, then upload it to the releases repo
// Only for JavaScript changes. New native code, packages or images need an APK.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const REPO = 'Swotboysandy/groovix_release';
const out = path.join(root, 'artifacts', 'ota');
const versionCode = Number(fs.readFileSync(path.join(root, 'android/app/build.gradle'), 'utf8').match(/versionCode (\d+)/)[1]);
const id = Math.floor(Date.now() / 1000); // always newer than the last one, and fits an Int
const run = (file, args) => execFileSync(file, args, { cwd: root, stdio: 'inherit' });

fs.mkdirSync(out, { recursive: true });
const js = path.join(out, 'index.js.tmp');
const bundle = path.join(out, `groovix-${id}.bundle`);
run(process.execPath, ['node_modules/react-native/cli.js', 'bundle', '--config', 'scripts/ota-metro.cjs', '--max-workers', '2', '--platform', 'android', '--dev', 'false', '--minify', 'false', '--entry-file', 'index.js', '--bundle-output', js]);
const platform = { win32: 'win64-bin/hermesc.exe', darwin: 'osx-bin/hermesc', linux: 'linux64-bin/hermesc' }[process.platform];
run(path.join(root, 'node_modules/hermes-compiler/hermesc', platform), ['-w', '-O', '-emit-binary', '-out', bundle, js]);
fs.unlinkSync(js);

const payload = JSON.stringify({ id, versionCode, sha256: crypto.createHash('sha256').update(fs.readFileSync(bundle)).digest('hex') });
const signature = crypto.sign('sha256', Buffer.from(payload), fs.readFileSync(path.join(root, 'keys/ota-private.pem'))).toString('base64');
const publicKey = fs.readFileSync(path.join(root, 'android/app/src/main/java/com/player/ota/OtaUpdates.kt'), 'utf8').match(/PUBLIC_KEY =\s*"([^"]+)"/)[1];
if (!crypto.verify('sha256', Buffer.from(payload), { key: Buffer.from(publicKey, 'base64'), type: 'spki', format: 'der' }, Buffer.from(signature, 'base64'))) throw Error('Wrong OTA signing key');
const manifest = path.join(out, 'ota.json');
fs.writeFileSync(manifest, JSON.stringify({ payload, signature }));
console.log(`Built update ${id} for versionCode ${versionCode}: ${(fs.statSync(bundle).size / 1e6).toFixed(1)} MB`);

if (process.argv.includes('--publish')) {
    const tag = `ota-${versionCode}`;
    try { execFileSync('gh', ['release', 'view', tag, '--repo', REPO], { stdio: 'ignore' }); } catch {
        // A pre-release, so the APK updater's "latest release" never points here.
        run('gh', ['release', 'create', tag, '--repo', REPO, '--prerelease', '--latest=false', '--title', `In-app updates for build ${versionCode}`, '--notes', 'Downloaded by the app itself. Nothing to install here.']);
    }
    // The bundle first: the manifest must never point at a file that isn't there yet.
    run('gh', ['release', 'upload', tag, bundle, '--repo', REPO]);
    run('gh', ['release', 'upload', tag, manifest, '--repo', REPO, '--clobber']);
    console.log(`Published ${tag}`);
}
