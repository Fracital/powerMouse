#!/usr/bin/env node
// @sysce/js2wasm launcher. Resolves the native js2wasm binary bundled for the
// current platform (or JS2WASM_BINARY when set) and spawns it with inherited
// stdio, forwarding argv and the exit code.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
	LauncherLoopError,
	MissingBinaryError,
	resolveLaunchTarget,
} from '../lib/resolve-binary.mjs';

let target;
try {
	target = resolveLaunchTarget(fileURLToPath(import.meta.url));
} catch (error) {
	if (
		error instanceof MissingBinaryError ||
		error instanceof LauncherLoopError
	) {
		process.stderr.write(`${error.message}\n`);
		process.exit(1);
	}
	throw error;
}

if (target.ignored !== undefined) {
	process.stderr.write(
		`js2wasm: JS2WASM_BINARY=${target.ignored} is a js2wasm launcher, ` +
			`not the native binary; running ${target.binary}\n`,
	);
}

const child = spawn(target.binary, process.argv.slice(2), {
	stdio: 'inherit',
	env: target.env,
});

child.on('error', (error) => {
	process.stderr.write(`js2wasm failed to start: ${error.message}\n`);
	process.exit(1);
});

child.on('close', (code, signal) => {
	if (signal) {
		process.kill(process.pid, signal);
		return;
	}
	process.exit(code ?? 1);
});
