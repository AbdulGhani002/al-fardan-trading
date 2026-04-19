/**
 * NAPI binding loader.
 *
 * The Rust core compiles to a platform-specific `.node` binary in
 * `native/` (e.g. `al-fardan-trading-core.win32-x64-msvc.node`). The
 * napi-rs CLI emits an `index.d.ts` next to it describing the shape,
 * but no runtime `index.js` (we build with `--js=false`). So we have
 * to load the `.node` file ourselves.
 *
 * This file is the ONLY place in the codebase that touches `require()`
 * or platform-specific filenames. Everything downstream imports the
 * typed exports below.
 */

import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import type {
  TradingEngine as NativeTradingEngine,
  SubmitParams as NativeSubmitParams,
  MatchResult as NativeMatchResult,
  Order as NativeOrder,
  Trade as NativeTrade,
  BookSnapshot as NativeBookSnapshot,
  Level as NativeLevel,
  EngineOptions as NativeEngineOptions,
} from '../../native/index.js';

/**
 * Resolve the `.node` artifact by scanning `native/` for the file
 * matching the current platform+arch+abi. The napi-rs CLI produces
 * one file per target triple; in practice there's exactly one that
 * matches.
 */
function resolveNative(): NativeModule {
  // Find the `native/` folder relative to this file. In dev we're
  // `src/core/native.ts`; in prod we're `dist/core/native.js`. Both
  // resolve to the repo's `native/` two levels up.
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '../../native'),   // dev (src/core/native.ts -> ../../native)
    path.resolve(here, '../../../native'), // prod (dist/core/native.js -> ../../../native)
  ];

  let nativeDir: string | null = null;
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      nativeDir = c;
      break;
    }
  }
  if (!nativeDir) {
    throw new Error(
      `Could not find native/ directory. Looked in: ${candidates.join(', ')}. ` +
      `Did you run 'npm run build:rust' first?`,
    );
  }

  const files = fs.readdirSync(nativeDir).filter((f) => f.endsWith('.node'));
  if (files.length === 0) {
    throw new Error(
      `No .node binary found in ${nativeDir}. Run 'npm run build:rust' to produce one.`,
    );
  }

  // Prefer the one matching the current platform; fall back to any.
  const { platform, arch } = process;
  const preferred = files.find((f) => f.includes(`${platform}-${arch}`));
  const chosen = preferred ?? files[0]!;
  const binPath = path.join(nativeDir, chosen);

  const require = createRequire(import.meta.url);
  return require(binPath) as NativeModule;
}

interface NativeModule {
  TradingEngine: new (opts?: NativeEngineOptions) => NativeTradingEngine;
}

const mod = resolveNative();

export const NativeTradingEngineCtor = mod.TradingEngine;

export type {
  NativeTradingEngine,
  NativeSubmitParams,
  NativeMatchResult,
  NativeOrder,
  NativeTrade,
  NativeBookSnapshot,
  NativeLevel,
  NativeEngineOptions,
};
