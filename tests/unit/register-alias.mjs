import { existsSync, statSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SRC_DIR = path.join(ROOT_DIR, 'src');

function resolveFileCandidate(basePath) {
  const candidates = [
    basePath,
    `${basePath}.ts`,
    `${basePath}.tsx`,
    `${basePath}.js`,
    `${basePath}.mjs`,
    path.join(basePath, 'index.ts'),
    path.join(basePath, 'index.tsx'),
    path.join(basePath, 'index.js'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return pathToFileURL(candidate).href;
    }
  }
  return null;
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'next/server') {
      return {
        shortCircuit: true,
        url: pathToFileURL(path.join(ROOT_DIR, 'tests', 'unit', 'next-server-shim.mjs')).href,
      };
    }
    if (specifier.startsWith('@/')) {
      const target = path.join(SRC_DIR, specifier.slice(2));
      const resolved = resolveFileCandidate(target);
      if (resolved) {
        return { shortCircuit: true, url: resolved };
      }
    }
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL?.startsWith('file:')) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const target = path.resolve(parentDir, specifier);
      const resolved = resolveFileCandidate(target);
      if (resolved) {
        return { shortCircuit: true, url: resolved };
      }
    }
    return nextResolve(specifier, context);
  },
});
