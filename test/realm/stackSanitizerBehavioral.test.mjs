import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				isInternalStackFrame,
				sanitizeGuestStackTrace,
				formatGuestCallSites,
				withScopedStackSanitizer,
			} from './src/vdom/VirtualDOM.ts';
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

const {
	isInternalStackFrame,
	sanitizeGuestStackTrace,
	formatGuestCallSites,
	withScopedStackSanitizer,
} = mod;

describe('src/vdom/VirtualDOM.ts stack sanitizer helpers behavioral', () => {
	test('filters internal frames, keeps user frames, and handles empty stacks', () => {
		assert.equal(sanitizeGuestStackTrace(''), '');
		assert.equal(
			isInternalStackFrame('    at VirtualEventTarget.dispatchEvent (x:1:1)'),
			true,
		);
		assert.equal(
			isInternalStackFrame('    at appFn (https://example.test/app.js:3:9)'),
			false,
		);

		const raw = [
			'TypeError: boom',
			'    at userFn (https://example.test/app.js:12:4)',
			'    at StompRealm.evalRaw (realm.mjs:100:2)',
			'    at node:internal/process/task_queues:95:5',
		].join('\n');

		const clean = sanitizeGuestStackTrace(
			raw,
			() => 'https://example.test/page',
		);
		assert.equal(clean.includes('TypeError: boom'), true);
		assert.equal(clean.includes('userFn'), true);
		assert.equal(clean.includes('StompRealm'), false);
		assert.equal(clean.includes('node:internal'), false);
	});

	test('formatGuestCallSites and withScopedStackSanitizer sanitize call sites', () => {
		const formatted = formatGuestCallSites(
			{ name: 'RangeError', message: 'bad' },
			[
				{ toString: () => 'guest (https://example.test/a.js:1:2)' },
				{ toString: () => 'VirtualDOM.run (vdom.mjs:5:6)' },
			],
			() => 'https://example.test/',
		);
		assert.equal(formatted.startsWith('RangeError: bad\n'), true);
		assert.equal(formatted.includes('guest'), true);
		assert.equal(formatted.includes('vdom.mjs'), false);

		const value = withScopedStackSanitizer(
			() => 42,
			() => 'https://example.test/',
		);
		assert.equal(value, 42);
	});
});
