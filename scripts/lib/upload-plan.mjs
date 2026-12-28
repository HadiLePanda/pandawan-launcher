import { isDeepStrictEqual } from 'node:util';

export function manifestFiles(manifest, platform) {
  if (!platform) return Array.isArray(manifest?.files) ? manifest.files : [];
  return manifest?.platforms?.[platform]?.files ?? [];
}

// Only skip files already at the destination. A new version needs its own objects.
export function planUpload(localFiles, publishedFiles, previousFiles = []) {
  const hashes = (files) => new Map(files.map((file) => [file.path, file.hash]));
  const published = hashes(publishedFiles);
  const previous = hashes(previousFiles);
  const upload = [];
  const copy = [];
  const skipped = [];
  for (const { path, hash } of localFiles) {
    if (hash && published.get(path) === hash) skipped.push(path);
    else if (hash && previous.get(path) === hash) copy.push(path);
    else upload.push(path);
  }
  return { upload, copy, skipped };
}

// Regeneration changes timestamps. The installation payload must stay identical.
export function sameBuild(existing, incoming) {
  return [
    'game_id',
    'version',
    'build_number',
    'executable',
    'base_url',
    'files',
    'platforms',
  ].every((key) => isDeepStrictEqual(existing?.[key], incoming[key]));
}
