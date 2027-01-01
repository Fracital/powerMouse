import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadCors() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { unsafeHeaderNames } from './src/server/cors.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { unsafeHeaderNames } = await loadCors();
const never = () => false;

describe('CORS Range header safelist validation', () => {
	test('accepts open-ended, ascending, and single-byte ranges and rejects inverted or malformed ranges', () => {
		for (const valid of [
			'bytes=0-',
			'bytes=0-10',
			'bytes=5-5',
			'bytes=100-200',
		]) {
			assert.deepEqual(
				unsafeHeaderNames(new Headers([['range', valid]]), never),
				[],
				valid,
			);
		}
		for (const invalid of [
			'bytes=10-0',
			'bytes=100-99',
			'bytes=-500',
			'bytes=0-1, 2-3',
			'items=0-10',
		]) {
			assert.deepEqual(
				unsafeHeaderNames(new Headers([['range', invalid]]), never),
				['range'],
				invalid,
			);
		}
	});
});
