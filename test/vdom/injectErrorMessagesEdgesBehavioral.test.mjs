import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadErrorMessages() {
	const stubPlugin = {
		name: 'access-failure-parts-stub',
		setup(build) {
			build.onResolve({ filter: /^\.\/accessFailureParts$/ }, () => ({
				path: 'access-failure-parts-stub',
				namespace: 'stub',
			}));
			build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
				contents: `export const accessFailureParts = { failures: null };`,
				loader: 'js',
			}));
		},
	};
	const entry = path.join(ROOT, 'src/inject/errorMessages.ts');
	const result = await esbuild.build({
		stdin: {
			contents: `export { default as ErrorMessages, messageOf } from ${JSON.stringify(entry)};`,
			resolveDir: ROOT,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'browser',
		write: false,
		logLevel: 'silent',
		plugins: [stubPlugin],
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

test('src/inject/errorMessages.ts messageOf and ErrorMessages paths and fallbacks', async () => {
	const { ErrorMessages, messageOf } = await loadErrorMessages();

	// messageOf extracts strings, converts non-strings, and swallows throwing getters
	assert.equal(messageOf(new Error('oops')), 'oops');
	assert.equal(messageOf('raw'), 'raw');
	assert.equal(messageOf(42), '42');
	assert.equal(
		messageOf({
			get message() {
				throw new Error('getter-boom');
			},
		}),
		'',
	);

	class RealmTypeError extends Error {}
	const em = new ErrorMessages({
		global: { TypeError: RealmTypeError },
	});

	// error() uses the client realm's TypeError constructor
	const made = em.error('realm-msg');
	assert.ok(made instanceof RealmTypeError);
	assert.equal(made.message, 'realm-msg');

	// read() captures V8's message on null/undefined into realm TypeError
	const readErr = em.read(null, 'foo');
	assert.ok(readErr instanceof RealmTypeError);
	assert.match(readErr.message, /Cannot read properties of null/);

	// call() / callValue() / construct() succeed on valid targets and rethrow without failures part
	assert.equal(
		em.call(
			function (x) {
				return this.base + x;
			},
			{ base: 10 },
			[5],
			'o.m()',
		),
		15,
	);
	assert.throws(() => em.call(null, undefined, [], 'o.m()'), TypeError);
	assert.equal(
		em.callValue((x) => x * 3, [4], 'f()'),
		12,
	);
	assert.throws(() => em.callValue(undefined, [], 'f()'), TypeError);

	class Box {
		constructor(v) {
			this.v = v;
		}
	}
	assert.equal(em.construct(Box, [7], 'new Box()').v, 7);
	// Arrow functions are not constructors; rethrows when failures part is absent
	assert.throws(() => em.construct(() => {}, [], 'new arrow()'), TypeError);

	// iterate() returns iterable values, ignores unknown shapes, and returns throwing iterator getters
	assert.deepEqual(em.iterate([1, 2], 'of', 'arr'), [1, 2]);
	assert.equal(em.iterate(123, 'unknown-shape', 'x'), 123);
	const throwingIter = {
		get [Symbol.iterator]() {
			throw new Error('iter-boom');
		},
	};
	assert.equal(em.iterate(throwingIter, 'of', 't'), throwingIter);
	// Without failures part, non-iterable returns value so page iteration throws naturally
	assert.equal(em.iterate(123, 'of', 'n'), 123);

	// coerce() returns non-nullish values unchanged and falls back when failures part is absent
	assert.equal(em.coerce('ok', '{} = v'), 'ok');
	assert.equal(em.coerce(null, '{} = v'), null);
	assert.equal(em.coerce(undefined, '{} = v'), undefined);
});
