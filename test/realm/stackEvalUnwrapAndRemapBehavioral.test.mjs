import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { sanitizeGuestStackTrace } from './src/vdom/VirtualDOM.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const { sanitizeGuestStackTrace } = mod;

describe('src/vdom/VirtualDOM.ts stack eval unwrap and location remap behavioral', () => {
	test('unwrapEvalWrapper unwraps nested eval frames with parenthesized origins', () => {
		const page = 'https://example.test/app';
		const raw = [
			'Error: boom',
			'    at eval at outer (file (1).js:1:2), <anonymous>:10:5',
			'    at fn (eval at wrapper (x.js:2:3, y.js:4:5), stomp-shadow-1:eval.js:7:8)',
		].join('\n');

		const out = sanitizeGuestStackTrace(raw, () => page);
		assert.equal(
			out,
			['Error: boom', `    at ${page}:10:5`, `    at fn (${page}:7:8)`].join(
				'\n',
			),
		);
	});

	test('remapGuestLocation replaces VM/eval/stomp markers and invalidates cache on page URL change', () => {
		const raw = [
			'Error: remap',
			'    at a (stomp-realm.js:1:2)',
			'    at b (VM42:3:4)',
			'    at c ([eval]:5:6)',
			'    at d (eval:7:8)',
			'    at eval:9:10',
			'    at eval (https://cdn.test/lib.js:11:12)',
		].join('\n');

		const out1 = sanitizeGuestStackTrace(raw, () => 'https://one.test/');
		assert.equal(
			out1,
			[
				'Error: remap',
				'    at a (https://one.test/:1:2)',
				'    at b (https://one.test/:3:4)',
				'    at c (https://one.test/:5:6)',
				'    at d (https://one.test/:7:8)',
				'    at https://one.test/:9:10',
				'    at https://cdn.test/lib.js:11:12',
			].join('\n'),
		);

		// Changing page URL must invalidate cached sanitized output.
		const out2 = sanitizeGuestStackTrace(raw, () => 'https://two.test/');
		assert.equal(out2.includes('https://two.test/:1:2'), true);
		assert.equal(out2.includes('https://one.test/'), false);
	});
});
