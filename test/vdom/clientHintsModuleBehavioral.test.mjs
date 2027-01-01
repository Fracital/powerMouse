import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadClientHints() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as ClientHintsModule } from './src/inject/dom/modules/ClientHints.ts';
				export { CLIENT_HINTS } from './src/transport/messages.ts';
				export { triggerDocumentOpen } from '../Client';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		plugins: [
			{
				name: 'stub-client',
				setup(build) {
					build.onResolve({ filter: /^\.\.\/Client$/ }, () => ({
						path: 'client-stub',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
						contents: `
							const openListeners = new Map();
							export function addDocumentOpenListener(global, fn) {
								if (!openListeners.has(global)) openListeners.set(global, []);
								openListeners.get(global).push(fn);
							}
							export function triggerDocumentOpen(global) {
								for (const fn of openListeners.get(global) ?? []) fn();
							}
							export default class DocumentClient {}
						`,
						loader: 'js',
					}));
				},
			},
		],
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

function makeMediaQuery(matches = false) {
	const listeners = [];
	return {
		matches,
		addEventListener(type, fn) {
			if (type === 'change') listeners.push(fn);
		},
		emit(nextMatches) {
			this.matches = nextMatches;
			for (const fn of listeners) fn();
		},
	};
}

function makeClient({
	routed = true,
	nested = false,
	throwMatchMedia = false,
	missingMatchMedia = false,
} = {}) {
	const posted = [];
	const resizeListeners = [];
	const timers = [];
	const mq = {
		'(prefers-color-scheme: dark)': makeMediaQuery(true),
		'(prefers-reduced-motion: reduce)': makeMediaQuery(false),
		'(prefers-reduced-transparency: reduce)': makeMediaQuery(true),
	};
	const global = {
		devicePixelRatio: 2,
		innerWidth: 1280,
		innerHeight: 720,
		matchMedia: missingMatchMedia
			? undefined
			: (query) => {
					if (throwMatchMedia) throw new Error('matchMedia failed');
					return mq[query] ?? null;
				},
		addEventListener(type, fn) {
			if (type === 'resize') resizeListeners.push(fn);
		},
		setTimeout(fn, delay) {
			const entry = { fn, delay, ran: false };
			timers.push(entry);
			return timers.length;
		},
	};
	const client = {
		directory: '/stomp/abc123/',
		nested,
		global,
		reportAcceptCH: undefined,
		routedClient() {
			return routed ? client : {};
		},
		postToWorker(msg) {
			posted.push(msg);
		},
	};
	return { client, global, posted, resizeListeners, timers, mq };
}

test('ClientHintsModule skips non-routed documents and falls back when matchMedia fails or is missing', async () => {
	const { ClientHintsModule, CLIENT_HINTS } = await loadClientHints();

	const nonRouted = makeClient({ routed: false });
	new ClientHintsModule(nonRouted.client).apply();
	assert.equal(nonRouted.posted.length, 0);
	assert.equal(nonRouted.resizeListeners.length, 0);
	assert.equal(nonRouted.client.reportAcceptCH, undefined);

	for (const opts of [{ throwMatchMedia: true }, { missingMatchMedia: true }]) {
		const fx = makeClient(opts);
		new ClientHintsModule(fx.client).apply();
		assert.equal(fx.posted.length, 1);
		assert.deepEqual(fx.posted[0][CLIENT_HINTS], {
			directory: '/stomp/abc123/',
			dpr: 2,
			colorScheme: 'light',
			reducedMotion: 'no-preference',
			reducedTransparency: 'no-preference',
			viewport: [1280, 720],
		});
		assert.equal('accept' in fx.posted[0][CLIENT_HINTS], false);
	}
});

test('ClientHintsModule debounces resize, re-attaches on document.open, reports media changes, and gates Accept-CH to top-level documents', async () => {
	const { ClientHintsModule, CLIENT_HINTS, triggerDocumentOpen } =
		await loadClientHints();

	const top = makeClient({ nested: false });
	new ClientHintsModule(top.client).apply();
	assert.equal(top.posted.length, 1);
	assert.deepEqual(top.posted[0][CLIENT_HINTS], {
		directory: '/stomp/abc123/',
		dpr: 2,
		colorScheme: 'dark',
		reducedMotion: 'no-preference',
		reducedTransparency: 'reduce',
		viewport: [1280, 720],
	});

	// Resize is debounced to 100ms.
	top.global.innerWidth = 1440;
	top.resizeListeners[0]();
	top.global.innerWidth = 1600;
	top.resizeListeners[0]();
	assert.equal(top.timers.length, 1);
	assert.equal(top.timers[0].delay, 100);
	top.timers[0].fn();
	assert.equal(top.posted.length, 2);
	assert.deepEqual(top.posted[1][CLIENT_HINTS].viewport, [1600, 720]);

	// document.open() re-registers resize listener.
	const countBeforeOpen = top.resizeListeners.length;
	triggerDocumentOpen(top.global);
	assert.equal(top.resizeListeners.length, countBeforeOpen + 1);

	// Media query change reports immediately.
	top.mq['(prefers-reduced-motion: reduce)'].emit(true);
	assert.equal(top.posted.length, 3);
	assert.equal(top.posted[2][CLIENT_HINTS].reducedMotion, 'reduce');

	// Accept-CH empty list is ignored; non-empty list schedules setTimeout(..., 0).
	top.client.reportAcceptCH([]);
	assert.equal(top.timers.length, 1);
	top.client.reportAcceptCH(['Sec-CH-UA-Platform']);
	assert.equal(top.timers.length, 2);
	assert.equal(top.timers[1].delay, 0);
	top.timers[1].fn();
	assert.equal(top.posted.length, 4);
	assert.deepEqual(top.posted[3][CLIENT_HINTS].accept, ['Sec-CH-UA-Platform']);

	// Nested document ignores Accept-CH meta reports.
	const nested = makeClient({ nested: true });
	new ClientHintsModule(nested.client).apply();
	nested.client.reportAcceptCH(['Sec-CH-UA-Mobile']);
	assert.equal(nested.timers.length, 0);
});
