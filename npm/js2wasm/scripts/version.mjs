#!/usr/bin/env node
// Single-source version tool for @sysce/js2wasm.
// Reads the canonical version from rust/js2wasm_cli/Cargo.toml so Cargo crates,
// the compiled js2wasm binary (--version), and npm/js2wasm/package.json never
// drift apart.
//
// Usage:
//   node npm/js2wasm/scripts/version.mjs                 # print Cargo base version (e.g. 0.6.9)
//   node npm/js2wasm/scripts/version.mjs --nightly       # print <base>-nightly.<YYYYMMDDHHMM>.g<sha>
//   node npm/js2wasm/scripts/version.mjs --commit        # print g<7-char-sha>
//   node npm/js2wasm/scripts/version.mjs --sync <ver>    # set Cargo.toml + package.json to <ver>
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const PKG_DIR = dirname(SCRIPT_DIR);
const REPO_ROOT = resolve(PKG_DIR, '../..');
const CLI_CARGO = resolve(REPO_ROOT, 'rust/js2wasm_cli/Cargo.toml');
const PKG_JSON = resolve(PKG_DIR, 'package.json');

function readCargoVersion(path) {
	const text = readFileSync(path, 'utf8');
	const match = text.match(/^version\s*=\s*"([^"]+)"/m);
	if (!match) throw new Error(`no version field in ${path}`);
	return match[1];
}

function writeCargoVersion(path, nextVersion) {
	const text = readFileSync(path, 'utf8');
	const next = text.replace(
		/^version\s*=\s*"[^"]+"/m,
		`version = "${nextVersion}"`,
	);
	if (next === text) return;
	writeFileSync(path, next, 'utf8');
}

function writePkgVersion(path, nextVersion) {
	const pkg = JSON.parse(readFileSync(path, 'utf8'));
	pkg.version = nextVersion;
	writeFileSync(path, `${JSON.stringify(pkg, null, '\t')}\n`, 'utf8');
}

function shortCommit() {
	const sha = execFileSync('git', ['rev-parse', '--short=7', 'HEAD'], {
		cwd: REPO_ROOT,
		encoding: 'utf8',
	}).trim();
	return `g${sha}`;
}

const args = process.argv.slice(2);

if (args.includes('--commit')) {
	console.log(shortCommit());
	process.exit(0);
}

const syncIndex = args.indexOf('--sync');
if (syncIndex !== -1) {
	const targetVersion = args[syncIndex + 1];
	if (!targetVersion) {
		console.error('usage: version.mjs --sync <semver>');
		process.exit(2);
	}
	writeCargoVersion(CLI_CARGO, targetVersion);
	writePkgVersion(PKG_JSON, targetVersion);
	console.log(targetVersion);
	process.exit(0);
}

const baseVersion = readCargoVersion(CLI_CARGO);

if (args.includes('--nightly')) {
	const at = new Date().toISOString().replace(/\D/g, '').slice(0, 12);
	console.log(`${baseVersion.split('-')[0]}-nightly.${at}.${shortCommit()}`);
	process.exit(0);
}

console.log(baseVersion);
