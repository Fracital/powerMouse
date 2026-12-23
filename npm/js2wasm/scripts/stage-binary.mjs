#!/usr/bin/env node
// Stage or verify native js2wasm binaries under npm/js2wasm/native/<os>-<cpu>/.
//
// Usage:
//   node npm/js2wasm/scripts/stage-binary.mjs --check
//   node npm/js2wasm/scripts/stage-binary.mjs --target linux-x64 --from rust/js2wasm_cli/target/release/js2wasm
import { chmodSync, copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
	SUPPORTED_TARGETS,
	binFilename,
	bundledTargets,
} from '../lib/resolve-binary.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const PKG_DIR = dirname(SCRIPT_DIR);

const args = process.argv.slice(2);

if (args.includes('--check')) {
	const found = bundledTargets();
	if (found.length === 0) {
		console.error(
			'No native js2wasm binary staged under npm/js2wasm/native/<os>-<cpu>/. ' +
				'Build rust/js2wasm_cli and run scripts/stage-binary.mjs before publishing.',
		);
		process.exit(1);
	}
	console.log(`staged native targets: ${found.join(', ')}`);
	process.exit(0);
}

const targetIdx = args.indexOf('--target');
const fromIdx = args.indexOf('--from');
const target = targetIdx !== -1 ? args[targetIdx + 1] : null;
const from = fromIdx !== -1 ? args[fromIdx + 1] : null;

if (!target || !from || !SUPPORTED_TARGETS.includes(target)) {
	console.error(
		`usage: stage-binary.mjs --target <${SUPPORTED_TARGETS.join('|')}> --from <binary-path>`,
	);
	process.exit(2);
}

const src = resolve(from);
if (!existsSync(src)) {
	console.error(`source binary not found: ${src}`);
	process.exit(1);
}

const platform = target.split('-')[0];
const destDir = join(PKG_DIR, 'native', target);
const dest = join(destDir, binFilename(platform));
mkdirSync(destDir, { recursive: true });
copyFileSync(src, dest);
if (platform !== 'win32') {
	chmodSync(dest, 0o755);
}
console.log(`staged ${src} -> ${dest}`);
