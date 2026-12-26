const COMPOUND_EXTENSIONS = ['.tar.bz2', '.tar.gz', '.tar.xz'];

export function splitFileName(name, isDirectory = false) {
  if (isDirectory) return { stem: name, extension: '' };
  const compound = COMPOUND_EXTENSIONS.find((suffix) => name.toLowerCase().endsWith(suffix) && name.length > suffix.length);
  const dot = compound ? name.length - compound.length : name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return { stem: name, extension: '' };
  return { stem: name.slice(0, dot), extension: name.slice(dot) };
}

export function validRename(name, original, isDirectory) {
  if (!name.trim() || name === '.' || name === '..' || /[\\/]/u.test(name) || [...name].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) return false;
  const originalExtension = splitFileName(original, isDirectory).extension;
  return !originalExtension || name.toLowerCase() !== originalExtension.toLowerCase();
}

export function renameProtection(original, next, isDirectory) {
  const before = splitFileName(original, isDirectory);
  const after = splitFileName(next, isDirectory);
  const needsConfirmation = !!before.extension && before.extension !== after.extension;
  return { before, after, needsConfirmation, removed: after.extension === '', safeName: after.stem + before.extension };
}
