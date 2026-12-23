import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { arch as processArch, platform as processPlatform } from 'node:process';
import { fileURLToPath } from 'node:url';

const PACKAGE_ROOT = dirname(
	dirname(realpathSync(fileURLToPath(import.meta.url))),
);

export const SUPPORTED_TARGETS = [
	'linux-x64',
	'linux-arm64',
	'darwin-x64',
	'darwin-arm64',
	'win32-x64',
];

export const LAUNCHER_DEPTH_ENV = 'JS2WASM_LAUNCHER_DEPTH';

export class MissingBinaryError extends Error {
	constructor(message) {
		super(message);
		this.name = 'MissingBinaryError';
	}
}

export class LauncherLoopError extends Error {
	constructor(message) {
		super(message);
		this.name = 'LauncherLoopError';
	}
}

export function targetKey(platform = processPlatform, arch = processArch) {
	const key = `${platform}-${arch}`;
	return SUPPORTED_TARGETS.includes(key) ? key : null;
}

export function binFilename(platform = processPlatform) {
	return platform === 'win32' ? 'js2wasm.exe' : 'js2wasm';
}

export function bundledTargets() {
	const nativeDir = join(PACKAGE_ROOT, 'native');
	if (!existsSync(nativeDir)) return [];
	const found = [];
	for (const entry of readdirSync(nativeDir)) {
		const platform = entry.split('-')[0];
		const candidate = join(nativeDir, entry, binFilename(platform));
		if (existsSync(candidate)) found.push(entry);
	}
	return found.sort();
}

const OVERRIDE_HINT =
	'To use a locally compiled binary, set JS2WASM_BINARY=/path/to/js2wasm ' +
	'or build from source with: cargo install --path rust/js2wasm_cli --offline';

export function bundledBinaryPath(
	platform = processPlatform,
	arch = processArch,
) {
	const key = targetKey(platform, arch);
	if (key === null) {
		throw new MissingBinaryError(
			`js2wasm has no prebuilt binary for ${platform}-${arch}. ` +
				`Supported targets: ${SUPPORTED_TARGETS.join(', ')}. ${OVERRIDE_HINT}`,
		);
	}
	const binary = join(PACKAGE_ROOT, 'native', key, binFilename(platform));
	if (!existsSync(binary)) {
		const present = bundledTargets();
		const presentText = present.length ? present.join(', ') : 'none';
		throw new MissingBinaryError(
			`js2wasm binary for ${key} is not bundled in this @sysce/js2wasm tarball ` +
				`(bundled targets: ${presentText}). ${OVERRIDE_HINT}`,
		);
	}
	return binary;
}

export function resolveBinaryPath(override) {
	if (override !== undefined && override !== '') return override;
	const fromEnv = process.env.JS2WASM_BINARY;
	if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
	return bundledBinaryPath();
}

function sameFile(a, b) {
	try {
		return realpathSync(a) === realpathSync(b);
	} catch {
		return false;
	}
}

export function resolveLaunchTarget(launcher, env = process.env) {
	const parsed = Number.parseInt(env[LAUNCHER_DEPTH_ENV] ?? '', 10);
	const depth = Number.isNaN(parsed) || parsed < 0 ? 0 : parsed;
	if (depth >= 2) {
		throw new LauncherLoopError(
			`js2wasm: ${depth} js2wasm launchers spawned each other without ` +
				`reaching a native binary. Point JS2WASM_BINARY at the native ` +
				`binary, or unset it.`,
		);
	}
	const childEnv = { ...env, [LAUNCHER_DEPTH_ENV]: String(depth + 1) };
	const fromEnv = env.JS2WASM_BINARY;
	if (fromEnv === undefined || fromEnv === '') {
		return { binary: bundledBinaryPath(), env: childEnv };
	}
	if (depth === 0 && !sameFile(fromEnv, launcher)) {
		return { binary: fromEnv, env: childEnv };
	}
	return { binary: bundledBinaryPath(), env: childEnv, ignored: fromEnv };
}
