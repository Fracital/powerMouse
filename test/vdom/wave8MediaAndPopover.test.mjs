import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });

const bundlePath = `${outDir}wave8-media-popover-bundle.mjs`;

await esbuild.build({
	stdin: {
		contents: `
			export * from './src/vdom/index.ts';
			export { hideAllAutoPopovers } from './src/vdom/VirtualDOM.ts';
			export { reemitMediaHostState } from './src/vdom/WorkerGraphicsMediaApis.ts';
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

const vdom = await import(pathToFileURL(bundlePath).href);
const {
	hideAllAutoPopovers,
	installWorkerDomGlobals,
	installWorkerGraphicsMediaApis,
	parseHTMLDocument,
	reemitMediaHostState,
	VirtualDocument,
	VirtualEvent,
} = vdom;

describe('Wave 8: MSE reparent WeakMap', () => {
	test('reemitMediaHostState preserves attached MediaSource after URL.revokeObjectURL and clears on non-MSE src / removeAttribute', () => {
		const doc = new VirtualDocument({
			url: 'https://www.youtube.com/shorts/abc123',
		});
		const html = doc.createElement('html');
		const body = doc.createElement('body');
		html.appendChild(body);
		doc.appendChild(html);

		const target = {};
		const domBridge = installWorkerDomGlobals(target, {
			doc,
			url: 'https://www.youtube.com/shorts/abc123',
		});

		const sentCommands = [];
		const mediaBridge = {
			sendMediaCommand(cmd) {
				sentCommands.push(cmd);
			},
			onMediaEvent() {
				return () => {};
			},
		};

		const gfx = installWorkerGraphicsMediaApis(target, {
			url: 'https://www.youtube.com/shorts/abc123',
			origin: 'https://www.youtube.com',
			mediaBridge,
		});

		try {
			const ms = new target.MediaSource();
			const blobUrl = target.URL.createObjectURL(ms);
			const video = target.document.createElement('video');
			body.appendChild(video);

			video.src = blobUrl;
			assert.ok(
				sentCommands.some(
					(c) =>
						c.type === 'media_attach_ms' &&
						c.nodeId === video.nodeId &&
						c.msId === ms._msId,
				),
				'setting video.src to MediaSource blob URL must send media_attach_ms',
			);

			// YouTube Shorts revokes the blob URL before reparenting <video> into #shorts-player.
			target.URL.revokeObjectURL(blobUrl);
			sentCommands.length = 0;

			reemitMediaHostState(video);
			assert.ok(
				sentCommands.some(
					(c) =>
						c.type === 'media_attach_ms' &&
						c.nodeId === video.nodeId &&
						c.msId === ms._msId,
				),
				'reemitMediaHostState must re-emit media_attach_ms after URL.revokeObjectURL',
			);
			assert.equal(
				sentCommands.some(
					(c) => c.type === 'media_set_prop' && c.prop === 'src',
				),
				false,
				'reemitMediaHostState must not send revoked blob URL via media_set_prop',
			);

			// Explicit non-MSE src clears the WeakMap entry.
			video.src = 'https://example.com/fallback.mp4';
			sentCommands.length = 0;
			reemitMediaHostState(video);
			assert.equal(
				sentCommands.some((c) => c.type === 'media_attach_ms'),
				false,
				'non-MSE src must clear tracked MediaSource',
			);
			assert.ok(
				sentCommands.some(
					(c) =>
						c.type === 'media_set_prop' &&
						c.prop === 'src' &&
						c.value === 'https://example.com/fallback.mp4',
				),
				'reemitMediaHostState must emit media_set_prop for non-MSE src',
			);

			// setAttribute('src', blobUrl2) also populates WeakMap; removeAttribute('src') clears it.
			const ms2 = new target.MediaSource();
			const blobUrl2 = target.URL.createObjectURL(ms2);
			video.setAttribute('src', blobUrl2);
			target.URL.revokeObjectURL(blobUrl2);
			sentCommands.length = 0;
			reemitMediaHostState(video);
			assert.ok(
				sentCommands.some(
					(c) =>
						c.type === 'media_attach_ms' &&
						c.nodeId === video.nodeId &&
						c.msId === ms2._msId,
				),
				'setAttribute(src, blobUrl) must track MediaSource across revoke',
			);

			video.removeAttribute('src');
			sentCommands.length = 0;
			reemitMediaHostState(video);
			assert.equal(
				sentCommands.some((c) => c.type === 'media_attach_ms'),
				false,
				'removeAttribute(src) must clear tracked MediaSource',
			);
			assert.equal(
				sentCommands.some(
					(c) => c.type === 'media_set_prop' && c.prop === 'src',
				),
				false,
				'removeAttribute(src) must not emit src prop on reemit',
			);
		} finally {
			gfx.dispose();
			domBridge.dispose();
		}
	});
});

describe('Wave 8: Popover light-dismiss pointerdown snapshot & invoker preservation', () => {
	function makeDoc() {
		return parseHTMLDocument(
			`<!doctype html><html><body>
				<button id="gear"><span id="gear-icon">G</span></button>
				<div id="menu" popover="auto"><button id="menu-item">Item</button></div>
				<div id="other" popover="auto">Other</div>
				<div id="outside">Outside</div>
			</body></html>`,
			{ url: 'https://www.google.com/' },
		);
	}

	function pointerClick(el, { preventPointerDown = false } = {}) {
		const down = new VirtualEvent('pointerdown', {
			bubbles: true,
			cancelable: true,
		});
		if (preventPointerDown) {
			el.addEventListener(
				'pointerdown',
				(e) => {
					e.preventDefault();
				},
				{ once: true },
			);
		}
		el.dispatchEvent(down);
		el.dispatchEvent(
			new VirtualEvent('click', { bubbles: true, cancelable: true }),
		);
	}

	test('click listener calling menu.showPopover() without preventDefault() is not force-hidden on same click', () => {
		const doc = makeDoc();
		const gear = doc.getElementById('gear');
		const menu = doc.getElementById('menu');
		const outside = doc.getElementById('outside');

		gear.addEventListener('click', () => {
			menu.showPopover();
		});

		pointerClick(gear);
		assert.equal(
			menu._popoverOpen,
			true,
			'menu must stay open after gear click',
		);

		// Clicking outside after a fresh pointerdown light-dismisses menu.
		pointerClick(outside);
		assert.equal(
			menu._popoverOpen,
			false,
			'menu must light-dismiss on outside pointerdown+click',
		);
	});

	test('pointerdown with preventDefault() still snapshots open popovers', () => {
		const doc = makeDoc();
		const gear = doc.getElementById('gear');
		const menu = doc.getElementById('menu');
		const other = doc.getElementById('other');

		other.showPopover();
		gear.addEventListener('click', () => {
			menu.showPopover();
		});

		pointerClick(gear, { preventPointerDown: true });
		assert.equal(other._popoverOpen, false, 'other popover must close');
		assert.equal(menu._popoverOpen, true, 'new menu popover must stay open');
	});

	test('hideAllAutoPopovers keeps pop._popoverInvoker (and its descendants) open', () => {
		const doc = makeDoc();
		const gear = doc.getElementById('gear');
		const gearIcon = doc.getElementById('gear-icon');
		const menu = doc.getElementById('menu');
		const outside = doc.getElementById('outside');

		menu.showPopover({ source: gear });
		assert.equal(menu._popoverOpen, true);

		hideAllAutoPopovers(doc, gear);
		assert.equal(menu._popoverOpen, true, 'invoker itself keeps popover open');

		hideAllAutoPopovers(doc, gearIcon);
		assert.equal(
			menu._popoverOpen,
			true,
			'descendant of invoker keeps popover open',
		);

		hideAllAutoPopovers(doc, outside);
		assert.equal(menu._popoverOpen, false, 'outside click hides popover');
	});
});

describe('Wave 8: VirtualEventTarget addEventListener options.signal', () => {
	test('skips already-aborted signal and removes listener on abort', () => {
		const doc = parseHTMLDocument(
			'<!doctype html><html><body><div id="box"></div></body></html>',
			{ url: 'https://example.test/' },
		);
		const box = doc.getElementById('box');

		const preAborted = new AbortController();
		preAborted.abort();
		let preCalls = 0;
		box.addEventListener(
			'ping',
			() => {
				preCalls++;
			},
			{ signal: preAborted.signal },
		);
		box.dispatchEvent(new VirtualEvent('ping', { bubbles: false }));
		assert.equal(preCalls, 0, 'pre-aborted listener must not be registered');

		const ctrl = new AbortController();
		let activeCalls = 0;
		box.addEventListener(
			'ping',
			() => {
				activeCalls++;
			},
			{ signal: ctrl.signal },
		);
		box.dispatchEvent(new VirtualEvent('ping', { bubbles: false }));
		assert.equal(activeCalls, 1);

		ctrl.abort();
		box.dispatchEvent(new VirtualEvent('ping', { bubbles: false }));
		assert.equal(activeCalls, 1, 'listener must be removed after abort');
	});
});
