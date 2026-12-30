import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

test('SwEdgeBundleManager constructor accepts null options', async () => {
	const tempDir = mkdtempSync(join(tmpdir(), 'stomp-edge-null-opts-'));
	const outFile = join(tempDir, 'edgeBundle.mjs');
	try {
		await esbuild.build({
			entryPoints: [resolve('src/server/edgeBundle.ts')],
			outfile: outFile,
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'es2022',
		});
		const mod = await import(pathToFileURL(outFile).href);
		const client = new mod.SwEdgeBundleManager(null);
		assert.equal(typeof client.endpoint, 'string');
		assert.equal(client.brotli, true);
		assert.equal(client.gzip, true);
		assert.equal(client.readyState, false);
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test('installCommand accepts null options', async () => {
	const tempDir = mkdtempSync(join(tmpdir(), 'stomp-ext-install-null-opts-'));
	const outFile = join(tempDir, 'extensions.mjs');
	try {
		await esbuild.build({
			entryPoints: [resolve('src/controller/extensions.ts')],
			outfile: outFile,
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'es2022',
		});
		const mod = await import(pathToFileURL(outFile).href);
		const res = await mod.installCommand('https://example.test/ext.crx', null);
		assert.equal(res.command.op, 'install');
		assert.equal(res.command.webStore, 'https://example.test/ext.crx');
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test('localNetwork helpers accept null options', async () => {
	const tempDir = mkdtempSync(join(tmpdir(), 'stomp-localnet-null-opts-'));
	const outFile = join(tempDir, 'localNetwork.mjs');
	try {
		await esbuild.build({
			entryPoints: [resolve('src/transport/localNetwork.ts')],
			outfile: outFile,
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'es2022',
		});
		const mod = await import(pathToFileURL(outFile).href);
		assert.ok(Array.isArray(mod.getHolyWispRuntimeCandidates(null)));
		assert.ok(Array.isArray(mod.readSystemHostsFile(null)));
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test('parseCookie accepts null options', async () => {
	const tempDir = mkdtempSync(join(tmpdir(), 'stomp-cookies-null-opts-'));
	const outFile = join(tempDir, 'Cookies.mjs');
	try {
		await esbuild.build({
			entryPoints: [resolve('src/server/Cookies.ts')],
			outfile: outFile,
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'es2022',
		});
		const mod = await import(pathToFileURL(outFile).href);
		const cookie = mod.parseCookie(
			'a=1; Path=/',
			new URL('https://example.test/'),
			() => 'test',
			null,
		);
		assert.equal(cookie.name, 'a');
		assert.equal(cookie.value, '1');
		assert.equal(cookie.path, '/');
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test('extensionViews accepts null filter', async () => {
	const tempDir = mkdtempSync(join(tmpdir(), 'stomp-ext-api-null-opts-'));
	const outFile = join(tempDir, 'api.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `export { extensionViews } from ${JSON.stringify(resolve('src/extensions/runtime/api.ts'))}; export { useNatives } from ${JSON.stringify(resolve('src/extensions/runtime/natives.ts'))};`,
				resolveDir: resolve('.'),
				loader: 'ts',
			},
			outfile: outFile,
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'es2022',
		});
		const mod = await import(pathToFileURL(outFile).href);
		const win = { length: 0 };
		win.top = win;
		mod.useNatives({ global: win });
		const ctx = {
			ext: { id: 'a'.repeat(32), manifest: { manifest_version: 3 } },
		};
		assert.deepEqual(mod.extensionViews(ctx, null), []);
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test('decodeText falls back to utf-8 on invalid encoding label', async () => {
	const tempDir = mkdtempSync(join(tmpdir(), 'stomp-charset-fallback-'));
	const outFile = join(tempDir, 'charset.mjs');
	try {
		await esbuild.build({
			entryPoints: [resolve('src/server/charset.ts')],
			outfile: outFile,
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'es2022',
		});
		const mod = await import(pathToFileURL(outFile).href);
		const bytes = new TextEncoder().encode('hello');
		assert.equal(mod.decodeText(bytes, 'not-a-valid-encoding'), 'hello');
		assert.equal(
			mod.decodeDocument(bytes, 'text/html', 'not-a-valid-encoding'),
			'hello',
		);
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test('serviceWorker webStore.fetch handles malformed redirect location', async () => {
	const src = await import('node:fs').then((fs) =>
		fs.readFileSync(resolve('src/server/serviceWorker.ts'), 'utf8'),
	);
	assert.match(
		src,
		/try\s*\{\s*url = new URL\(location, url\)\.href;\s*\}\s*catch\s*\(error\)\s*\{\s*break;\s*\}/,
	);
});

test('fetchSubresourcesFast accepts null options', async () => {
	const tempDir = mkdtempSync(join(tmpdir(), 'stomp-resumable-null-opts-'));
	const outFile = join(tempDir, 'ResumableRuntime.mjs');
	try {
		await esbuild.build({
			entryPoints: [resolve('src/vdom/ResumableRuntime.ts')],
			outfile: outFile,
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'es2022',
		});
		const mod = await import(pathToFileURL(outFile).href);
		const res = await mod.fetchSubresourcesFast([], async () => null, null);
		assert.deepEqual(res.completed, []);
		assert.deepEqual(res.deferredLazy, []);
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test('FrameMessageRouter and EdgeBundleClient accept null options', async () => {
	const tempDir = mkdtempSync(join(tmpdir(), 'stomp-vdom-null-opts-'));
	const outFile = join(tempDir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `export { FrameMessageRouter } from ${JSON.stringify(resolve('src/vdom/FrameBridge.ts'))}; export { EdgeBundleClient } from ${JSON.stringify(resolve('src/vdom/EdgeBundleClient.ts'))}; export { encodeWireFrame, WIRE_OP } from ${JSON.stringify(resolve('src/vdom/WireProtocol.ts'))};`,
				resolveDir: resolve('.'),
				loader: 'ts',
			},
			outfile: outFile,
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'es2022',
		});
		const mod = await import(pathToFileURL(outFile).href);
		const router = new mod.FrameMessageRouter(null);
		assert.equal(router.localFrameId, 'self');
		const client = new mod.EdgeBundleClient(null);
		assert.equal(client.brotli, true);
		const frame = mod.encodeWireFrame(mod.WIRE_OP.PING, undefined, null);
		assert.ok(frame instanceof ArrayBuffer);
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test('PacketBatch constructor accepts null options', async () => {
	const tempDir = mkdtempSync(join(tmpdir(), 'stomp-packetbatch-null-opts-'));
	const outFile = join(tempDir, 'packetBatch.mjs');
	try {
		await esbuild.build({
			entryPoints: [resolve('src/transport/packetBatch.ts')],
			outfile: outFile,
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'es2022',
		});
		const mod = await import(pathToFileURL(outFile).href);
		const sent = [];
		const batch = new mod.PacketBatch((items) => sent.push(items), null);
		batch.push(new ArrayBuffer(4));
		batch.flush();
		assert.equal(sent.length, 1);
		assert.equal(sent[0].length, 1);
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test('Sync.fetch guards null init', async () => {
	const src = await import('node:fs').then((fs) =>
		fs.readFileSync(resolve('src/inject/dom/modules/Sync.ts'), 'utf8'),
	);
	assert.match(src, /const safeInit = init \?\? \{\};/);
	assert.match(src, /this\.#send\(url, safeInit, loopback, limit, budget\)/);
});

test('ServiceWorkerGlobal ExtendableMessageEvent guards null init', async () => {
	const src = await import('node:fs').then((fs) =>
		fs.readFileSync(
			resolve('src/inject/worker/modules/ServiceWorkerGlobal.ts'),
			'utf8',
		),
	);
	assert.match(
		src,
		/class ExtendableMessageEvent extends ExtendableEvent\s*\{\s*constructor\(type: string, init: Record<string, unknown> \| null = \{\}\)\s*\{\s*const opts = init \?\? \{\};/,
	);
});

test('VirtualDOMMatrixReadOnly.transformPoint accepts null point', async () => {
	const tempDir = mkdtempSync(join(tmpdir(), 'stomp-matrix-null-point-'));
	const outFile = join(tempDir, 'mdnCanvasGraphics.mjs');
	try {
		await esbuild.build({
			entryPoints: [resolve('src/vdom/mdnCanvasGraphics.ts')],
			outfile: outFile,
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'es2022',
		});
		const mod = await import(pathToFileURL(outFile).href);
		const pt = new mod.VirtualDOMMatrix().transformPoint(null);
		assert.equal(pt.x, 0);
		assert.equal(pt.y, 0);
		assert.equal(pt.z, 0);
		assert.equal(pt.w, 1);
		const pt2 = mod.VirtualDOMPoint.fromPoint(null);
		assert.equal(pt2.w, 1);
		assert.equal(mod.VirtualDOMMatrix.fromMatrix(null).isIdentity, true);
		assert.equal(new mod.VirtualDOMMatrix().multiply(null).isIdentity, true);
		assert.equal(
			new mod.VirtualDOMMatrix().preMultiplySelf(null).isIdentity,
			true,
		);
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test('VirtualAudioNode accepts null options', async () => {
	const tempDir = mkdtempSync(join(tmpdir(), 'stomp-audio-null-opts-'));
	const outFile = join(tempDir, 'mdnWebAudioRtc.mjs');
	try {
		await esbuild.build({
			entryPoints: [resolve('src/realm/mdnWebAudioRtc.ts')],
			outfile: outFile,
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'es2022',
		});
		const mod = await import(pathToFileURL(outFile).href);
		const ctx = new mod.VirtualAudioContext(null);
		const node = new mod.VirtualAudioNode(ctx, 1, 1, null);
		assert.equal(node.channelCount, 2);
		assert.equal(node.numberOfInputs, 1);
		assert.equal(node.numberOfOutputs, 1);
		assert.ok(new mod.VirtualGainNode(ctx, null));
		assert.ok(new mod.VirtualOscillatorNode(ctx, null));
		assert.ok(new mod.VirtualPeriodicWave(ctx, null));
		assert.ok(new mod.VirtualMediaStreamTrack(null));
		assert.ok(new mod.VirtualRTCIceCandidate(null));
		assert.ok(new mod.VirtualRTCDataChannel('dc', null));
		assert.throws(
			() => new mod.VirtualAudioProcessingEvent('audioprocess', null),
			TypeError,
		);
		assert.throws(
			() => new mod.VirtualMediaStreamTrackEvent('addtrack', null),
			TypeError,
		);
		assert.throws(
			() => new mod.VirtualRTCDataChannelEvent('datachannel', null),
			TypeError,
		);
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test('GeolocationCoordinates and Navigation constructors reject null init', async () => {
	const tempDir = mkdtempSync(join(tmpdir(), 'stomp-realm-init-guard-'));
	const outFile = join(tempDir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `export { VirtualGeolocationCoordinates } from ${JSON.stringify(resolve('src/realm/mdnWave3Platform.ts'))}; export { VirtualNavigationHistoryEntry, VirtualNavigateEvent, VirtualNavigationCurrentEntryChangeEvent } from ${JSON.stringify(resolve('src/realm/mdnIndexedDbAndWorkers.ts'))};`,
				resolveDir: resolve('.'),
				loader: 'ts',
			},
			outfile: outFile,
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'es2022',
		});
		const mod = await import(pathToFileURL(outFile).href);
		assert.throws(
			() => new mod.VirtualGeolocationCoordinates(null),
			/GeolocationCoordinates/,
		);
		assert.throws(
			() => new mod.VirtualNavigationHistoryEntry(null),
			/NavigationHistoryEntry/,
		);
		assert.throws(() => new mod.VirtualNavigateEvent(null), /NavigateEvent/);
		assert.throws(
			() =>
				new mod.VirtualNavigationCurrentEntryChangeEvent(
					'currententrychange',
					null,
				),
			/NavigationCurrentEntryChangeEvent/,
		);
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test('CSSStyleSheet and observers accept null options', async () => {
	const tempDir = mkdtempSync(join(tmpdir(), 'stomp-cssom-null-opts-'));
	const outFile = join(tempDir, 'mdnCssomObservers.mjs');
	try {
		await esbuild.build({
			entryPoints: [resolve('src/vdom/mdnCssomObservers.ts')],
			outfile: outFile,
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'es2022',
		});
		const mod = await import(pathToFileURL(outFile).href);
		const sheet = new mod.VirtualCSSStyleSheet(null);
		assert.equal(sheet.cssRules.length, 0);
		const io = new mod.VirtualIntersectionObserver(() => {}, null);
		assert.equal(io.root, null);
		const ro = new mod.VirtualResizeObserver(() => {});
		ro.observe({}, null);
		ro.disconnect();
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test('MutationRing and LayoutGeometryCache accept null options', async () => {
	const tempDir = mkdtempSync(join(tmpdir(), 'stomp-ring-null-opts-'));
	const outFile = join(tempDir, 'MutationRing.mjs');
	try {
		await esbuild.build({
			entryPoints: [resolve('src/vdom/MutationRing.ts')],
			outfile: outFile,
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'es2022',
		});
		const mod = await import(pathToFileURL(outFile).href);
		const ring = new mod.MutationRing(null);
		assert.equal(ring.droppedCount, 0);
		const cache = new mod.LayoutGeometryCache(null);
		assert.ok(cache.maxNodes >= 64);
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test('VirtualEvent, VirtualCustomEvent, VirtualToggleEvent, and VirtualDocumentTimeline accept null init', async () => {
	const tempDir = mkdtempSync(join(tmpdir(), 'stomp-vdom-event-null-opts-'));
	const outFile = join(tempDir, 'VirtualDOM.mjs');
	try {
		await esbuild.build({
			entryPoints: [resolve('src/vdom/VirtualDOM.ts')],
			outfile: outFile,
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'es2022',
		});
		const mod = await import(pathToFileURL(outFile).href);
		const ev = new mod.VirtualEvent('click', null);
		assert.equal(ev.type, 'click');
		assert.equal(ev.bubbles, false);
		const cev = new mod.VirtualCustomEvent('custom', null);
		assert.equal(cev.detail, null);
		const tev = new mod.VirtualToggleEvent('toggle', null);
		assert.equal(tev.oldState, 'closed');
		assert.equal(tev.newState, 'closed');
		const tl = new mod.VirtualDocumentTimeline(null);
		assert.equal(tl.originTime, 0);
		const doc = new mod.VirtualDocument(null);
		assert.equal(doc.url, 'about:blank');
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test('BridgeAnimationEvent, BridgeTransitionEvent, BridgeClipboardEvent, and BridgeDragEvent accept null init', async () => {
	const src = await import('node:fs').then((fs) =>
		fs.readFileSync(resolve('src/vdom/WorkerDomBridge.ts'), 'utf8'),
	);
	assert.match(
		src,
		/constructor\(type: string, init: BridgeTouchEventInit \| null = \{\}\)\s*\{\s*const opts = init \?\? \{\};/,
	);
	assert.match(
		src,
		/constructor\(type: string, init: BridgeAnimationEventInit \| null = \{\}\)\s*\{\s*const opts = init \?\? \{\};/,
	);
	assert.match(
		src,
		/constructor\(type: string, init: BridgeClipboardEventInit \| null = \{\}\)\s*\{\s*const opts = init \?\? \{\};/,
	);
});

test('ViewportHost.mountHostOverlay guards null options', async () => {
	const src = await import('node:fs').then((fs) =>
		fs.readFileSync(resolve('src/vdom/ViewportHost.ts'), 'utf8'),
	);
	assert.match(
		src,
		/mountHostOverlay\(\s*slotId: string,\s*options: HostOverlayOptions \| null = \{\},\s*\)/,
	);
});

test('ShadowFrame constructor guards null options', async () => {
	const src = await import('node:fs').then((fs) =>
		fs.readFileSync(resolve('src/vdom/ShadowFrame.ts'), 'utf8'),
	);
	assert.match(
		src,
		/constructor\(\s*container: HostElementLike,\s*options: ShadowFrameOptions \| null = \{\},\s*\)\s*\{\s*const opts = options \?\? \{\};/,
	);
	assert.match(src, /onHostInteract: opts\.onHostInteract,/);
	assert.match(src, /if \(!opts\.hostEnv\?\.userAgentData\)/);
});

test('mdnWebGlSvg and mdnCssomObservers null parameter types match runtime guards', async () => {
	const fs = await import('node:fs');
	const svgSrc = fs.readFileSync(resolve('src/vdom/mdnWebGlSvg.ts'), 'utf8');
	assert.match(
		svgSrc,
		/isPointInFill\(point: VirtualDOMPointInit \| null = \{\}\): boolean/,
	);
	assert.match(
		svgSrc,
		/isPointInStroke\(point: VirtualDOMPointInit \| null = \{\}\): boolean/,
	);
	assert.match(
		svgSrc,
		/override isPointInFill\(point: VirtualDOMPointInit \| null = \{\}\): boolean/,
	);
	assert.match(
		svgSrc,
		/override isPointInStroke\(point: VirtualDOMPointInit \| null = \{\}\): boolean/,
	);
	assert.match(
		svgSrc,
		/getCharNumAtPosition\(point: VirtualDOMPointInit \| null = \{\}\): number/,
	);
	const cssomSrc = fs.readFileSync(
		resolve('src/vdom/mdnCssomObservers.ts'),
		'utf8',
	);
	assert.match(
		cssomSrc,
		/init: \{ media\?: string; matches\?: boolean \} \| null = \{\},/,
	);
	assert.match(
		cssomSrc,
		/descriptors: VirtualFontFaceDescriptors \| null = \{\},/,
	);
});

test('mdnWave3Platform null init parameter types match runtime guards', async () => {
	const fs = await import('node:fs');
	const src = fs.readFileSync(resolve('src/realm/mdnWave3Platform.ts'), 'utf8');
	assert.match(
		src,
		/constructor\(type: string, init: VirtualClipboardEventInit \| null = \{\}\)/,
	);
	assert.match(
		src,
		/constructor\(type: string, init: VirtualDragEventInit \| null = \{\}\)/,
	);
	assert.match(
		src,
		/constructor\(type: string, init: VirtualAnimationEventInit \| null = \{\}\)/,
	);
	assert.match(
		src,
		/constructor\(type: string, init: VirtualTransitionEventInit \| null = \{\}\)/,
	);
	assert.match(
		src,
		/constructor\(type = 'beforeunload', init: VirtualEventInit \| null = \{\}\)/,
	);
	assert.match(
		src,
		/constructor\(type: string, init: VirtualPageTransitionEventInit \| null = \{\}\)/,
	);
	assert.match(
		src,
		/init: VirtualSecurityPolicyViolationEventInit \| null = \{\},/,
	);
	assert.match(
		src,
		/constructor\(fields: Record<string, unknown> \| null = \{\}\)/,
	);
	assert.match(src, /options: VirtualReportingObserverOptions \| null = \{\},/);
});

test('mdnStreamsCrypto null parameter types match runtime guards', async () => {
	const fs = await import('node:fs');
	const src = fs.readFileSync(resolve('src/realm/mdnStreamsCrypto.ts'), 'utf8');
	assert.match(
		src,
		/underlyingSource: VirtualUnderlyingSource<R> \| null = \{\},\s*strategy: VirtualQueuingStrategy<R> \| null = \{\},/,
	);
	assert.match(src, /options: VirtualStreamPipeOptions \| null = \{\},/);
	assert.match(src, /options: \{ preventCancel\?: boolean \} \| null = \{\},/);
	assert.match(
		src,
		/underlyingSink: VirtualUnderlyingSink<W> \| null = \{\},\s*strategy: VirtualQueuingStrategy<W> \| null = \{\},/,
	);
	assert.match(
		src,
		/ports\?: readonly VirtualMessagePort\[\];\s*\} \| null = \{\},/,
	);
});

test('VirtualMediaStreamTrack.applyConstraints allows null constraints', async () => {
	const fs = await import('node:fs');
	const src = fs.readFileSync(resolve('src/realm/mdnWebAudioRtc.ts'), 'utf8');
	assert.match(
		src,
		/async applyConstraints\(\s*constraints: Record<string, unknown> \| null = \{\},\s*\): Promise<void>/,
	);
});

test('WorkerPool constructor guards null options', async () => {
	const fs = await import('node:fs');
	const src = fs.readFileSync(resolve('src/vdom/WorkerPool.ts'), 'utf8');
	assert.match(
		src,
		/constructor\(options: WorkerPoolOptions \| null = \{\}\)\s*\{\s*const opts = options \?\? \{\};/,
	);
});

test('createVirtualImageBitmap guards non-finite dimensions', async () => {
	const fs = await import('node:fs');
	const src = fs.readFileSync(
		resolve('src/vdom/WorkerGraphicsMediaApis.ts'),
		'utf8',
	);
	assert.match(src, /const finiteTrunc = \(val: unknown, fallback: number\)/);
	assert.match(
		src,
		/const outWidth = Math\.max\(1, finiteTrunc\(rawOutW, srcWidth \|\| 1\)\);/,
	);
	assert.match(
		src,
		/const outHeight = Math\.max\(1, finiteTrunc\(rawOutH, srcHeight \|\| 1\)\);/,
	);
});

test('makeWebGLFallbackTexSource and WorkerOffscreenCanvas guard non-finite dimensions', async () => {
	const fs = await import('node:fs');
	const src = fs.readFileSync(
		resolve('src/vdom/WorkerGraphicsMediaApis.ts'),
		'utf8',
	);
	assert.match(
		src,
		/const w = Number\.isFinite\(rawW\) \? Math\.max\(1, Math\.trunc\(rawW\)\) : 1;/,
	);
	assert.match(src, /const w = toNonNegativeInt\(width\);/);
});

test('mdnWebGlSvg guards non-finite canvas size and multisample samples', async () => {
	const fs = await import('node:fs');
	const src = fs.readFileSync(resolve('src/vdom/mdnWebGlSvg.ts'), 'utf8');
	assert.match(src, /Number\.isFinite\(rawInitW\) && rawInitW > 0/);
	assert.match(src, /Number\.isFinite\(rawW\) && rawW > 0/);
	assert.match(src, /if \(!Number\.isFinite\(samples\) \|\| samples < 0\)/);
});
test('VirtualHistory.go and VirtualElement.selectedIndex guard non-finite values', async () => {
	const fs = await import('node:fs');
	const wpSrc = fs.readFileSync(resolve('src/realm/mdnWebPlatform.ts'), 'utf8');
	assert.match(
		wpSrc,
		/go\(delta = 0\): void\s*\{\s*const n = Number\(delta\);\s*const step = Number\.isFinite\(n\) \? Math\.trunc\(n\) : 0;/,
	);
	const vdomSrc = fs.readFileSync(resolve('src/vdom/VirtualDOM.ts'), 'utf8');
	assert.match(
		vdomSrc,
		/set selectedIndex\(val: number\)\s*\{\s*if \(this\.localName !== 'select'\) return;\s*const n = Number\(val\);\s*const idx = Number\.isFinite\(n\) \? Math\.trunc\(n\) : 0;/,
	);
});
test('ViewportHost canvas bitmap, pixels, and paint frame guard non-finite dimensions', async () => {
	const fs = await import('node:fs');
	const src = fs.readFileSync(resolve('src/vdom/ViewportHost.ts'), 'utf8');
	assert.match(
		src,
		/if \(!Number\.isFinite\(w\) \|\| !Number\.isFinite\(h\) \|\| w <= 0 \|\| h <= 0\)/,
	);
	assert.match(src, /const fallbackTs = \(frame\.frameId \?\? 0\) \* 33333;/);
	assert.match(
		src,
		/: Number\.isFinite\(fallbackTs\)\s*\?\s*Math\.max\(0, Math\.trunc\(fallbackTs\)\)\s*:\s*0;/,
	);
});
test('WorkerDomBridge guards non-finite img size, scrollTo, WebSocket.close, and AbortSignal.timeout', async () => {
	const fs = await import('node:fs');
	const src = fs.readFileSync(resolve('src/vdom/WorkerDomBridge.ts'), 'utf8');
	assert.match(
		src,
		/const n = Number\.isFinite\(raw\) \? Math\.max\(0, Math\.trunc\(raw\)\) : 0;/,
	);
	assert.match(
		src,
		/scrollX = Number\.isFinite\(rawX\) \? Math\.max\(0, rawX\) : 0;/,
	);
	assert.match(
		src,
		/!Number\.isFinite\(normalizedCode\) \|\|\s*\(normalizedCode !== 1000/,
	);
	assert.match(src, /if \(!Number\.isFinite\(rawMs\) \|\| rawMs < 0\)/);
});

test('VirtualXMLHttpRequest guards non-finite timeout before setTimeout', async () => {
	const fs = await import('node:fs');
	const src = fs.readFileSync(resolve('src/realm/mdnWebPlatform.ts'), 'utf8');
	assert.match(
		src,
		/const rawTimeout = Number\(this\.timeout\);\s*if \(Number\.isFinite\(rawTimeout\) && rawTimeout > 0\)/,
	);
});

test('VirtualPerformanceMark rejects non-finite or negative startTime', async () => {
	const fs = await import('node:fs');
	const src = fs.readFileSync(resolve('src/realm/mdnWebPlatform.ts'), 'utf8');
	assert.match(
		src,
		/const startTime = rawStart !== undefined \? Number\(rawStart\) : 0;\s*if \(!Number\.isFinite\(startTime\) \|\| startTime < 0\)/,
	);
});
test('decoded AudioBuffer metadata guards non-finite length, sampleRate, and channels', async () => {
	const fs = await import('node:fs');
	const src = fs.readFileSync(
		resolve('src/vdom/WorkerGraphicsMediaApis.ts'),
		'utf8',
	);
	assert.match(
		src,
		/typeof ev\.length === 'number' &&\s*Number\.isFinite\(ev\.length\) &&\s*typeof ev\.sampleRate === 'number' &&\s*Number\.isFinite\(ev\.sampleRate\) &&\s*typeof ev\.numberOfChannels === 'number' &&\s*Number\.isFinite\(ev\.numberOfChannels\)/,
	);
});

test('VirtualEventSource retry field guards non-finite parseInt overflow', async () => {
	const fs = await import('node:fs');
	const src = fs.readFileSync(
		resolve('src/vdom/WorkerGraphicsMediaApis.ts'),
		'utf8',
	);
	assert.match(
		src,
		/const parsedRetry = Number\.parseInt\(val, 10\);\s*if \(Number\.isSafeInteger\(parsedRetry\)\)/,
	);
});

test('ViewportHost nodeId attribute parser guards non-finite parseInt', async () => {
	const fs = await import('node:fs');
	const src = fs.readFileSync(resolve('src/vdom/ViewportHost.ts'), 'utf8');
	assert.match(
		src,
		/const parsed = Number\.parseInt\(attr, 10\);\s*if \(Number\.isSafeInteger\(parsed\) && parsed >= 0\)/,
	);
});

test('inject XMLHttpRequest guards content-length parseInt radix and finiteness', async () => {
	const fs = await import('node:fs');
	const src = fs.readFileSync(
		resolve('src/inject/dom/modules/XMLHttpRequest.ts'),
		'utf8',
	);
	assert.match(
		src,
		/const length =\s*Number\.isFinite\(parsedLen\) && parsedLen >= 0 \? parsedLen : 1000;/,
	);
});

test('inject History.go and worker XMLHttpRequest guard non-finite values', async () => {
	const fs = await import('node:fs');
	const historySrc = fs.readFileSync(
		resolve('src/inject/dom/modules/History.ts'),
		'utf8',
	);
	assert.match(
		historySrc,
		/if \(delta === 0 \|\| !Number\.isFinite\(delta\)\)/,
	);
	const xhrSrc = fs.readFileSync(
		resolve('src/inject/worker/modules/XMLHttpRequest.ts'),
		'utf8',
	);
	assert.match(
		xhrSrc,
		/const length =\s*Number\.isFinite\(parsedLen\) && parsedLen >= 0 \? parsedLen : 1000;/,
	);
});

test('inject dom and worker XMLHttpRequest guard non-finite timeout setter', async () => {
	const fs = await import('node:fs');
	const domSrc = fs.readFileSync(
		resolve('src/inject/dom/modules/XMLHttpRequest.ts'),
		'utf8',
	);
	assert.match(
		domSrc,
		/const n = Number\(value\);\s*this\.#timeout = Number\.isFinite\(n\) && n > 0 \? n : 0;/,
	);
	const workerSrc = fs.readFileSync(
		resolve('src/inject/worker/modules/XMLHttpRequest.ts'),
		'utf8',
	);
	assert.match(
		workerSrc,
		/const n = Number\(value\);\s*this\.#timeout = Number\.isFinite\(n\) && n > 0 \? n : 0;/,
	);
});

test('decodeJsxEntities guards out-of-range code points before fromCodePoint', async () => {
	const fs = await import('node:fs');
	const src = fs.readFileSync(resolve('src/realm/reactTsxRuntime.ts'), 'utf8');
	assert.match(
		src,
		/Number\.isInteger\(code\) && code >= 0 && code <= 0x10ffff/,
	);
});

test('WorkerPlatformApis guards unicode escape code point range before fromCodePoint', async () => {
	const fs = await import('node:fs');
	const src = fs.readFileSync(
		resolve('src/vdom/WorkerPlatformApis.ts'),
		'utf8',
	);
	assert.match(src, /Number\.isInteger\(cp\) && cp >= 0 && cp <= 0x10ffff/);
});

test('server rewrites guards malformed redirect Location before rememberReturn', async () => {
	const fs = await import('node:fs');
	const src = fs.readFileSync(resolve('src/server/rewrites.ts'), 'utf8');
	assert.match(
		src,
		/let to: string \| null = null;\s*try \{\s*to = new URL\(responseHeaders\.get\('location'\)!, serverRequest\.url\)\.href;/,
	);
});
test('compartmentLowerer cache hydration guards malformed decodeURIComponent', async () => {
	const fs = await import('node:fs');
	const src = fs.readFileSync(
		resolve('src/realm/compartmentLowerer.ts'),
		'utf8',
	);
	assert.match(
		src,
		/try \{\s*cacheKey = decodeURIComponent\(\s*req\.url\.slice\(LOWER_CACHE_ORIGIN\.length\),\s*\);\s*\} catch \{\s*return null;\s*\}/,
	);
});

test('WorkerGraphicsMediaApis swFetch rejects on invalid URL instead of throwing synchronously', async () => {
	const fs = await import('node:fs');
	const src = fs.readFileSync(
		resolve('src/vdom/WorkerGraphicsMediaApis.ts'),
		'utf8',
	);
	assert.match(
		src,
		/try \{\s*resolved = new URL\(String\(input\), resolvedScript\.href\)\.href;\s*\} catch \(err\) \{\s*return Promise\.reject\(err\);\s*\}/,
	);
});
test('uncontrolledCopies guards out-of-range CSS hex escape before fromCodePoint', async () => {
	const fs = await import('node:fs');
	const src = fs.readFileSync(
		resolve('src/inject/dom/uncontrolledCopies.ts'),
		'utf8',
	);
	assert.match(
		src,
		/const cp = parseInt\(hex, 16\);\s*named \+=\s*cp > 0 && cp <= 0x10ffff && \(cp < 0xd800 \|\| cp > 0xdfff\)\s*\? String\.fromCodePoint\(cp\)\s*: '\\ufffd';/,
	);
});

test('mdnCanvasGraphics parseHueDegrees rejects non-finite hues', async () => {
	const fs = await import('node:fs');
	const src = fs.readFileSync(resolve('src/vdom/mdnCanvasGraphics.ts'), 'utf8');
	assert.match(
		src,
		/function parseHueDegrees\(raw: string\): number \{\s*const s = raw\.trim\(\)\.toLowerCase\(\);\s*const val = parseFloat\(s\);\s*if \(!Number\.isFinite\(val\)\) return Number\.NaN;/,
	);
});

test('dnsHttps rejects zero-length ALPN id and port 0 in HTTPS records', async () => {
	const fs = await import('node:fs');
	const src = fs.readFileSync(
		resolve('src/transport/http3/dnsHttps.ts'),
		'utf8',
	);
	assert.match(src, /if \(n === 0\) break;/);
	assert.match(
		src,
		/const port = \(bytes\[value\] << 8\) \| bytes\[value \+ 1\];\s*if \(port >= 1 && port <= 65535\) record\.port = port;/,
	);
});
