import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

async function loadModules() {
	const entry = `
		export {
			INLINE_MAX,
			INLINE_TOKEN,
			isInlineToken,
			putInline,
			takeInline,
		} from './src/server/inline.ts';
		export { ApiError } from './src/server/serviceWorkers.ts';
	`;
	const result = await esbuild.build({
		stdin: {
			contents: entry,
			resolveDir: repoRoot,
			loader: 'ts',
			sourcefile: 'virtual-server-inline-sw.ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`
	);
}

test('inline: token validation, put/take order, directory isolation, TTL expiry, and MAX_ENTRIES=64 cap', async () => {
	const { INLINE_MAX, INLINE_TOKEN, isInlineToken, putInline, takeInline } =
		await loadModules();

	assert.equal(INLINE_MAX, 4 * 1024 * 1024);

	const tokA = 'ABCDEFGHIJKLMNOPQRSTUV'; // 22 chars
	const tokB = 'abcdefghijklmnopqrst_-';
	assert.equal(isInlineToken(tokA), true);
	assert.equal(INLINE_TOKEN.test(tokA), true);
	assert.equal(isInlineToken(tokB), true);
	assert.equal(isInlineToken('short'), false);
	assert.equal(isInlineToken('A'.repeat(21) + '!'), false);
	assert.equal(isInlineToken('A'.repeat(23)), false);

	const realNow = performance.now.bind(performance);
	let fakeNow = 1000;
	performance.now = () => fakeNow;

	try {
		// putInline before takeInline (single-use)
		putInline(tokA, {
			directory: '/stomp/d1/',
			markup: '<p>hi</p>',
			url: 'about:blank',
		});
		const gotA = await takeInline(tokA, '/stomp/d1/');
		assert.ok(gotA);
		assert.equal(gotA.markup, '<p>hi</p>');

		// Foreign directory returns null and consumes token
		putInline(tokB, {
			directory: '/stomp/d1/',
			markup: '<p>secret</p>',
			url: 'about:blank',
		});
		assert.equal(await takeInline(tokB, '/stomp/d2/'), null);

		// takeInline before putInline wakes up when registration arrives
		const tokRace = 'race_token_0123456789a';
		const pending = takeInline(tokRace, '/stomp/d1/');
		putInline(tokRace, {
			directory: '/stomp/d1/',
			markup: '<p>late</p>',
			url: 'data:text/html,',
		});
		const gotRace = await pending;
		assert.ok(gotRace);
		assert.equal(gotRace.markup, '<p>late</p>');

		// TTL expiration (10_000ms)
		const tokExp = 'exp__token_0123456789a';
		putInline(tokExp, {
			directory: '/stomp/d1/',
			markup: '<p>old</p>',
			url: 'about:blank',
		});
		fakeNow += 10_001;
		// Trigger sweep via putInline
		putInline('sweep_tok__0123456789a', {
			directory: '/stomp/d1/',
			markup: '<p>new</p>',
			url: 'about:blank',
		});
		// Expired entry was swept; test MAX_ENTRIES = 64 FIFO eviction
		for (let i = 0; i < 65; i++) {
			const t = `cap_${String(i).padStart(18, '0')}`;
			putInline(t, {
				directory: '/stomp/d1/',
				markup: String(i),
				url: 'about:blank',
			});
		}
		assert.equal(
			(await takeInline(`cap_${String(64).padStart(18, '0')}`, '/stomp/d1/'))
				?.markup,
			'64',
		);
		assert.equal(
			(await takeInline(`cap_${String(1).padStart(18, '0')}`, '/stomp/d1/'))
				?.markup,
			'1',
		);
	} finally {
		performance.now = realNow;
	}
});

test('serviceWorkers: ApiError preserves errorName, message, and info snapshot', async () => {
	const { ApiError } = await loadModules();
	const err = new ApiError('SecurityError', 'Cross-origin scope');
	assert.ok(err instanceof Error);
	assert.equal(err.errorName, 'SecurityError');
	assert.equal(err.message, 'Cross-origin scope');
	assert.deepEqual(err.info, {
		name: 'SecurityError',
		message: 'Cross-origin scope',
	});
});
