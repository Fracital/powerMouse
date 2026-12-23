import type { ChildProcess, SpawnOptions } from 'node:child_process';

export declare const SUPPORTED_TARGETS: readonly string[];

export declare class MissingBinaryError extends Error {
	constructor(message: string);
}

export declare class LauncherLoopError extends Error {
	constructor(message: string);
}

export interface LaunchTarget {
	binary: string;
	env: NodeJS.ProcessEnv;
	ignored?: string;
}

export interface RunOptions {
	binaryPath?: string;
	cwd?: string;
	env?: NodeJS.ProcessEnv;
}

export interface EvalOptions extends RunOptions {
	print?: boolean;
}

export interface SpawnJs2WasmOptions extends RunOptions {
	stdio?: SpawnOptions['stdio'];
}

export declare function targetKey(
	platform?: string,
	arch?: string,
): string | null;
export declare function binFilename(platform?: string): string;
export declare function bundledTargets(): string[];
export declare function bundledBinaryPath(
	platform?: string,
	arch?: string,
): string;
export declare function resolveBinaryPath(override?: string): string;
export declare function resolveLaunchTarget(
	launcher: string,
	env?: NodeJS.ProcessEnv,
): LaunchTarget;
export declare function version(options?: RunOptions): string;
export declare function evalCode(code: string, options?: EvalOptions): string;
export declare function runFile(filePath: string, options?: RunOptions): string;
export declare function spawnJs2Wasm(
	args?: readonly string[],
	options?: SpawnJs2WasmOptions,
): ChildProcess;
