import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					toldOf,
					callAnswerOf,
				} from './src/controller/justCallStomp.ts';
				export {
					outOfReach,
					isApartAgent,
					publishCore,
				} from './src/controller/apart.ts';
			`,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('justCallStomp: toldOf validates message shapes and required fields', async () => {
	const { toldOf } = await loadModules();

	assert.equal(toldOf(null), null);
	assert.equal(toldOf([]), null);
	assert.equal(toldOf({ op: 'unknown' }), null);

	// navigate requires url unless reload=true
	assert.equal(toldOf({ op: 'navigate' }), null);
	assert.deepEqual(toldOf({ op: 'navigate', reload: true }), {
		op: 'navigate',
		reload: true,
	});
	assert.deepEqual(
		toldOf({
			op: 'navigate',
			url: 'https://a.example/',
			entries: [['k', 'v']],
			enctype: 'application/x-www-form-urlencoded',
		}),
		{
			op: 'navigate',
			url: 'https://a.example/',
			entries: [['k', 'v']],
			enctype: 'application/x-www-form-urlencoded',
		},
	);

	// bad entries tuple rejected
	assert.equal(
		toldOf({
			op: 'navigate',
			url: 'https://a.example/',
			entries: [['k', 123]],
		}),
		null,
	);

	// step / scroll / token / traversing checks
	assert.equal(toldOf({ op: 'step' }), null);
	assert.deepEqual(toldOf({ op: 'step', delta: -1 }), {
		op: 'step',
		delta: -1,
	});
	assert.equal(toldOf({ op: 'scroll', scroll: [1, Number.NaN] }), null);
	assert.deepEqual(toldOf({ op: 'scroll', scroll: [10, 20] }), {
		op: 'scroll',
		scroll: [10, 20],
	});
	assert.equal(toldOf({ op: 'token', routed: '/x' }), null);
	assert.deepEqual(toldOf({ op: 'token', routed: '/x', id: 7 }), {
		op: 'token',
		routed: '/x',
		id: 7,
	});
	assert.equal(toldOf({ op: 'traversing' }), null);
	assert.deepEqual(toldOf({ op: 'traversing', req: 'r1', ok: false }), {
		op: 'traversing',
		req: 'r1',
		ok: false,
	});
});

test('justCallStomp: callAnswerOf validates failed, moved, and answered payloads', async () => {
	const { callAnswerOf } = await loadModules();

	assert.equal(callAnswerOf(null), null);
	assert.deepEqual(callAnswerOf({ failed: 'boom' }), { failed: 'boom' });
	assert.equal(callAnswerOf({ moved: 'not a url' }), null);
	assert.deepEqual(callAnswerOf({ moved: 'https://slot2.example/x' }), {
		moved: 'https://slot2.example/x',
	});

	assert.deepEqual(
		callAnswerOf({
			answered: {
				url: 'https://site.example/doc',
				routed: '/stomp/abc/doc',
				status: 200,
			},
		}),
		{
			answered: {
				url: 'https://site.example/doc',
				routed: '/stomp/abc/doc',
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
				routed: '/stomp/abc/doc',
				status: 200,
			},
		}),
		null,
	);
});

test('apart: outOfReach detects throwing document getter and isApartAgent is false in Node', async () => {
	const { outOfReach, isApartAgent, publishCore } = await loadModules();

	assert.equal(outOfReach(null), false);
	assert.equal(outOfReach({ document: {} }), false);
	const crossOrigin = {};
	Object.defineProperty(crossOrigin, 'document', {
		get() {
			throw new DOMException('Blocked', 'SecurityError');
		},
	});
	assert.equal(outOfReach(crossOrigin), true);
	assert.equal(isApartAgent(), false);
	// empty client name is a safe no-op
	assert.equal(publishCore(undefined, {}), undefined);
});
