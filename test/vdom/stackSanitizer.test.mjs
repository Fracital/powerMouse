import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });

const bundlePath = `${outDir}stack-sanitizer-bundle.mjs`;

await esbuild.build({
	stdin: {
		contents: `
			export * from './src/vdom/index.ts';
			export { sanitizeGuestStackTrace } from './src/vdom/VirtualDOM.ts';
		`,
		resolveDir: root,
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundlePath,
	logLevel: 'silent',
});

const {
	installWorkerDomGlobals,
	sanitizeGuestStackTrace,
	ScopedStyleEngine,
	VirtualDocument,
} = await import(pathToFileURL(bundlePath).href);

test('sanitizeGuestStackTrace remaps guest locations and strips internal frames', () => {
	const pageUrl = 'https://www.bbc.com/news';
	const raw = [
		'Error: boom',
		'    at Q (<anonymous>:2:13621)',
		'    at l6 (stomp-shadow-1:eval.js:2:82572)',
		'    at iM (stomp-realm.js:10:4)',
		'    at iz (VM42:1:9)',
		'    at iP ([eval]:3:5)',
		'    at fn (eval:4:6)',
		'    at eval:7:8',
		'    at eval (https://www.bbc.com/app.js:1:2)',
		'    at __vdom_env__ (https://host.example/vdomWorker.js:99:1)',
		'    at StompRealm.evaluate (https://host.example/vdomWorker.js:200:4)',
		'    at okFn (https://static.files.bbci.co.uk/app.js:12:34)',
	].join('\n');

	const cleaned = sanitizeGuestStackTrace(raw, () => pageUrl);
	const lines = cleaned.split('\n');
	assert.equal(lines[0], 'Error: boom');
	assert.equal(lines[1], `    at Q (${pageUrl}:2:13621)`);
	assert.equal(lines[2], `    at l6 (${pageUrl}:2:82572)`);
	assert.equal(lines[3], `    at iM (${pageUrl}:10:4)`);
	assert.equal(lines[4], `    at iz (${pageUrl}:1:9)`);
	assert.equal(lines[5], `    at iP (${pageUrl}:3:5)`);
	assert.equal(lines[6], `    at fn (${pageUrl}:4:6)`);
	assert.equal(lines[7], `    at ${pageUrl}:7:8`);
	assert.equal(lines[8], '    at https://www.bbc.com/app.js:1:2');
	assert.equal(
		lines[9],
		'    at okFn (https://static.files.bbci.co.uk/app.js:12:34)',
	);
	assert.equal(lines.length, 10);
});

test('sanitizeGuestStackTrace invalidates cache when pageUrl changes', () => {
	const raw = 'Error: x\n    at Q (<anonymous>:1:1)';
	assert.equal(
		sanitizeGuestStackTrace(raw, () => 'https://a.example/'),
		'Error: x\n    at Q (https://a.example/:1:1)',
	);
	assert.equal(
		sanitizeGuestStackTrace(raw, () => 'https://b.example/'),
		'Error: x\n    at Q (https://b.example/:1:1)',
	);
});

test('sanitizeGuestStackTrace bounds huge stacks, line counts, and line lengths', () => {
	const deepLines = ['Error: deep'];
	for (let i = 0; i < 5000; i++) {
		deepLines.push(`    at f${i} (<anonymous>:${i}:1)`);
	}
	const deepCleaned = sanitizeGuestStackTrace(
		deepLines.join('\n'),
		() => 'https://www.bbc.com/',
	);
	const outLines = deepCleaned.split('\n');
	assert.ok(
		outLines.length <= 200,
		`expected <= 200 lines, got ${outLines.length}`,
	);
	assert.equal(outLines[0], 'Error: deep');

	const hugeLine = `Error: wide\n    at f (${'x'.repeat(20000)}:1:1)`;
	const wideCleaned = sanitizeGuestStackTrace(
		hugeLine,
		() => 'https://www.pinterest.com/',
	);
	const wideLines = wideCleaned.split('\n');
	assert.equal(wideLines.length, 2);
	assert.ok(wideLines[1].length <= 2048);
});

test('sanitizeGuestStackTrace handles 10k hot-loop calls quickly', () => {
	const pageUrl = 'https://www.pinterest.com/';
	const sample = [
		'Error: hydration',
		'    at DetermineComponentFrameRoot (<anonymous>:4:267)',
		'    at ed (<anonymous>:4:21)',
		'    at rF (https://s.pinimg.com/webapp/app.js:9:33707)',
	].join('\n');

	const t0 = performance.now();
	let last = '';
	for (let i = 0; i < 10000; i++) {
		last = sanitizeGuestStackTrace(sample, () => pageUrl);
	}
	const elapsed = performance.now() - t0;
	assert.match(last, /https:\/\/www\.pinterest\.com\/:4:267/);
	assert.ok(elapsed < 500, `expected < 500ms, got ${elapsed.toFixed(1)}ms`);
});

test('guest Error.stack caches sanitized value and preserves custom writes', () => {
	const doc = new VirtualDocument({ url: 'https://www.bbc.com/' });
	const target = {};
	const handle = installWorkerDomGlobals(target, {
		doc,
		styleEngine: new ScopedStyleEngine(),
		url: 'https://www.bbc.com/',
		origin: 'https://www.bbc.com',
	});
	try {
		const GuestError = target.Error;
		const err = new GuestError('test');
		const first = err.stack;
		const second = err.stack;
		assert.equal(typeof first, 'string');
		assert.equal(first, second);
		assert.doesNotMatch(first, /vdomWorker\.js|StompRealm/);

		err.stack = 'custom stack';
		assert.equal(err.stack, 'custom stack');
	} finally {
		handle.dispose();
	}
});
