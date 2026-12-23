import { execFileSync, spawn } from 'node:child_process';

import {
	LauncherLoopError,
	MissingBinaryError,
	SUPPORTED_TARGETS,
	binFilename,
	bundledBinaryPath,
	bundledTargets,
	resolveBinaryPath,
	resolveLaunchTarget,
	targetKey,
} from './resolve-binary.mjs';

export {
	LauncherLoopError,
	MissingBinaryError,
	SUPPORTED_TARGETS,
	binFilename,
	bundledBinaryPath,
	bundledTargets,
	resolveBinaryPath,
	resolveLaunchTarget,
	targetKey,
};

export function version(options = {}) {
	const binary = resolveBinaryPath(options.binaryPath);
	return execFileSync(binary, ['--version'], {
		encoding: 'utf8',
		env: options.env ?? process.env,
	}).trim();
}

export function evalCode(code, options = {}) {
	const binary = resolveBinaryPath(options.binaryPath);
	const flag = options.print ? '-p' : 'eval';
	return execFileSync(binary, [flag, code], {
		encoding: 'utf8',
		cwd: options.cwd,
		env: options.env ?? process.env,
	});
}

export function runFile(filePath, options = {}) {
	const binary = resolveBinaryPath(options.binaryPath);
	return execFileSync(binary, ['run', filePath], {
		encoding: 'utf8',
		cwd: options.cwd,
		env: options.env ?? process.env,
	});
}

export function spawnJs2Wasm(args = [], options = {}) {
	const binary = resolveBinaryPath(options.binaryPath);
	return spawn(binary, args, {
		stdio: options.stdio ?? 'inherit',
		cwd: options.cwd,
		env: options.env ?? process.env,
	});
}
