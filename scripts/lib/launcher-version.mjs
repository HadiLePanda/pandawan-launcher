import semver from 'semver';

export function checkLauncherVersion(live, version, { allowDowngrade = false } = {}) {
  if (!semver.valid(version) || (live !== null && !semver.valid(live?.version))) {
    throw Error('Invalid launcher version. Check the live and incoming release documents.');
  }
  if (live && semver.lt(version, live.version) && !allowDowngrade) {
    throw Error(
      `Refusing launcher downgrade from ${live.version} to ${version}. Use --allow-downgrade for an intentional rollback.`
    );
  }
}
