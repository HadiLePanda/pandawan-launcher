export function validatePins(current) {
  if (!current || typeof current !== 'object' || Array.isArray(current)) {
    throw new Error('Invalid game platform index');
  }
  for (const pin of Object.values(current)) validatePin(pin);
}

export function validatePin(pin) {
  if (
    !Number.isSafeInteger(pin?.build) ||
    pin.build < 0 ||
    typeof pin.version !== 'string' ||
    !/^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(pin.version)
  ) {
    throw new Error('Invalid game version or build number');
  }
}

export function nextPins(current, platforms, next) {
  validatePins(current);
  validatePin(next);
  const result = { ...current };
  for (const platform of platforms) {
    const live = current[platform];
    if (
      live &&
      (next.build < live.build || (next.build === live.build && next.version !== live.version))
    ) {
      throw new Error(
        `${platform} is on ${live.version} build ${live.build}. Increase the build number.`
      );
    }
    result[platform] = next;
  }
  return result;
}
