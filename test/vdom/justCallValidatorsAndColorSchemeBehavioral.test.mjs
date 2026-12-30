import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = process.cwd();

async function bundleAndImport(entryFile) {
	const result = await esbuild.build({
		entryPoints: [path.resolve(root, entryFile)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const dataUrl =
		'data:text/javascript;base64,' +
		Buffer.from(code).toString('base64') +
		`#${Math.random()}`;
	return import(dataUrl);
}

test('justCallStomp: toldOf validates op payloads, types, limits, and entries', async () => {
	const { toldOf } = await bundleAndImport('src/controller/justCallStomp.ts');

	assert.equal(toldOf(null), null);
	assert.equal(toldOf([]), null);
	assert.equal(toldOf({ op: 'unknown' }), null);

	assert.deepEqual(toldOf({ op: 'navigate', url: 'https://a.test' }), {
		op: 'navigate',
		url: 'https://a.test',
	});
	assert.equal(toldOf({ op: 'navigate' }), null);
	assert.deepEqual(toldOf({ op: 'navigate', reload: true }), {
		op: 'navigate',
		reload: true,
	});

	assert.deepEqual(toldOf({ op: 'push', url: 'https://a.test/p' }), {
		op: 'push',
		url: 'https://a.test/p',
	});
	assert.equal(toldOf({ op: 'push' }), null);

	assert.deepEqual(toldOf({ op: 'step', delta: -1 }), {
		op: 'step',
		delta: -1,
	});
	assert.equal(toldOf({ op: 'step', delta: 1.5 }), null);
	assert.equal(toldOf({ op: 'step' }), null);

	assert.deepEqual(toldOf({ op: 'scroll', scroll: [10, 20] }), {
		op: 'scroll',
		scroll: [10, 20],
	});
	assert.equal(toldOf({ op: 'scroll', scroll: [NaN, 0] }), null);

	assert.deepEqual(toldOf({ op: 'token', routed: '/stomp/abc/', id: 7 }), {
		op: 'token',
		routed: '/stomp/abc/',
		id: 7,
	});
	assert.equal(toldOf({ op: 'token', routed: '/stomp/abc/' }), null);

	assert.deepEqual(
		toldOf({
			op: 'traversing',
			req: 'r1',
			ok: false,
		}),
		{ op: 'traversing', req: 'r1', ok: false },
	);
	assert.equal(toldOf({ op: 'swapped' }), null);

	assert.equal(
		toldOf({
			op: 'navigate',
			url: 'https://a.test',
			entries: [['k', 'v']],
		})?.op,
		'navigate',
	);
	assert.equal(
		toldOf({
			op: 'navigate',
			url: 'https://a.test',
			entries: [['k', 123]],
		}),
		null,
	);
	assert.equal(toldOf({ op: 'navigate', url: 'x'.repeat(32_769) }), null);
});

test('justCallStomp: callAnswerOf validates answered, failed, and moved shapes', async () => {
	const { callAnswerOf } = await bundleAndImport(
		'src/controller/justCallStomp.ts',
	);

	assert.equal(callAnswerOf(null), null);
	assert.deepEqual(callAnswerOf({ failed: 'timeout' }), { failed: 'timeout' });
	assert.equal(callAnswerOf({ failed: 'x'.repeat(1025) }), null);

	assert.deepEqual(callAnswerOf({ moved: 'https://slot2.test/r' }), {
		moved: 'https://slot2.test/r',
	});
	assert.equal(callAnswerOf({ moved: 'not a url' }), null);

	assert.deepEqual(
		callAnswerOf({
			answered: {
				url: 'https://a.test/',
				routed: '/stomp/id/',
				status: 200,
			},
		}),
		{
			answered: {
				url: 'https://a.test/',
				routed: '/stomp/id/',
				status: 200,
				type: null,
				disposition: null,
			},
		},
	);
	assert.equal(
		callAnswerOf({
			answered: {
				url: 'bad',
				routed: '/stomp/id/',
				status: 200,
			},
		}),
		null,
	);
	assert.equal(
		callAnswerOf({
			answered: {
				url: 'https://a.test/',
				routed: '/stomp/id/',
				status: 200.5,
			},
		}),
		null,
	);
});

test('colorScheme: schemeOf and frameColorScheme handle inner windows, CSS color-scheme, and fallbacks', async () => {
	const { schemeOf, frameColorScheme } = await bundleAndImport(
		'src/controller/colorScheme.ts',
	);

	assert.equal(schemeOf('dark'), 'dark');
	assert.equal(schemeOf('light'), 'light');
	assert.equal(schemeOf('auto'), undefined);
	assert.equal(schemeOf(null), undefined);

	assert.equal(frameColorScheme({}), 'light');

	const makeEl = (colorScheme, parentDark, innerMatches) => {
		const inner = innerMatches === undefined ? null : { matches: innerMatches };
		const view = {
			matchMedia() {
				return this === inner
					? { matches: Boolean(inner?.matches) }
					: { matches: parentDark };
			},
			getComputedStyle() {
				return { colorScheme };
			},
		};
		return {
			contentWindow: inner,
			ownerDocument: { defaultView: view },
		};
	};

	assert.equal(frameColorScheme(makeEl('light', false, true)), 'dark');
	assert.equal(frameColorScheme(makeEl('dark', false, undefined)), 'dark');
	assert.equal(frameColorScheme(makeEl('light', true, undefined)), 'light');
	assert.equal(frameColorScheme(makeEl('light dark', true, undefined)), 'dark');
	assert.equal(
		frameColorScheme(makeEl('light dark', false, undefined)),
		'light',
	);
	assert.equal(frameColorScheme(makeEl('normal', true, undefined)), 'dark');
	assert.equal(frameColorScheme(makeEl('only dark', false, undefined)), 'dark');
});
