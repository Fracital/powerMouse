import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadFingerprintModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as FingerprintModule } from './src/inject/dom/modules/Fingerprint.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
		plugins: [
			{
				name: 'fingerprint-stubs',
				setup(build) {
					const stubs = [
						[/Module$/, 'Module'],
						[/modules\/Proxy$/, 'Proxy'],
						[/Client$/, 'Client'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							Proxy: `export default class ProxyModule {}`,
							Client: `export default class DocumentClient {}`,
						};
						return { loader: 'js', contents: defs[args.path] ?? '' };
					});
				},
			},
		],
	});
	const mod = await import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
	return mod.FingerprintModule;
}

const proxyModule = {
	wrapFunction: (native, wrap) =>
		function (...args) {
			return wrap(native, this, args);
		},
};

function makeHarness(surfaces, siteKey = 'a.example') {
	const enabled = new Set(surfaces);
	class FakeScreen {}
	Object.defineProperties(FakeScreen.prototype, {
		width: { configurable: true, get: () => 1920 },
		height: { configurable: true, get: () => 1080 },
		availWidth: { configurable: true, get: () => 1875 },
		availHeight: { configurable: true, get: () => 1033 },
	});
	class FakeNavigator {}
	Object.defineProperties(FakeNavigator.prototype, {
		hardwareConcurrency: { configurable: true, get: () => 16 },
		deviceMemory: { configurable: true, get: () => 8 },
		languages: { configurable: true, get: () => ['fr-FR'] },
		language: { configurable: true, get: () => 'fr-FR' },
	});
	class FakeMediaDevices {
		async enumerateDevices() {
			return [
				{ kind: 'audioinput', deviceId: '1' },
				{ kind: 'audioinput', deviceId: '2' },
				{ kind: 'videoinput', deviceId: '3' },
				{ kind: 'audiooutput', deviceId: '4' },
				{ kind: 'audiooutput', deviceId: '5' },
			];
		}
	}
	class FakeDateTimeFormat {
		resolvedOptions() {
			return { timeZone: 'America/New_York' };
		}
	}
	class FakeDate {
		getTimezoneOffset() {
			return 300;
		}
	}
	class FakeCanvas2D {
		constructor() {
			this.font = '12px Arial';
		}
		getImageData() {
			return {
				data: new Uint8ClampedArray([100, 120, 140, 255, 10, 20, 30, 128]),
			};
		}
		putImageData() {}
		drawImage() {}
		measureText() {
			return { width: 42 };
		}
	}
	class FakeWebGL {
		readPixels(_x, _y, _w, _h, _fmt, _type, pixels) {
			pixels.fill(100);
		}
		getParameter(p) {
			return p === 0x9245
				? 'Real Vendor'
				: p === 0x9246
					? 'Real Renderer'
					: 'param:' + p;
		}
	}
	class FakeHTMLCanvas {
		get width() {
			return 2;
		}
		set width(_v) {}
		get height() {
			return 1;
		}
		set height(_v) {}
		getContext(kind) {
			return kind === 'webgl' ? new FakeWebGL() : new FakeCanvas2D();
		}
		toDataURL() {
			return 'data:image/png;base64,AA';
		}
		toBlob(cb) {
			cb(null);
		}
	}
	class FakeAudioBuffer {
		constructor() {
			this._ch = new Float32Array([0.1, 0.2, 0.3, 0.4]);
		}
		getChannelData() {
			return this._ch;
		}
		copyFromChannel(dst) {
			dst.set(this._ch);
		}
	}
	class FakeAnalyserNode {
		getFloatFrequencyData(dst) {
			dst.fill(-50);
		}
	}
	class FakeFontFaceSet {
		check() {
			return true;
		}
	}
	const fonts = new FakeFontFaceSet();
	const g = {
		Screen: FakeScreen,
		Navigator: FakeNavigator,
		MediaDevices: FakeMediaDevices,
		Intl: { DateTimeFormat: FakeDateTimeFormat },
		Date: FakeDate,
		CanvasRenderingContext2D: FakeCanvas2D,
		HTMLCanvasElement: FakeHTMLCanvas,
		AudioBuffer: FakeAudioBuffer,
		AnalyserNode: FakeAnalyserNode,
		FontFaceSet: FakeFontFaceSet,
		document: {
			fonts,
			createElement: () => new FakeHTMLCanvas(),
		},
	};
	Object.defineProperties(g, {
		outerWidth: { configurable: true, get: () => 1437 },
		outerHeight: { configurable: true, get: () => 899 },
	});
	const client = {
		global: g,
		siteKey,
		fingerprintSeed: 123456789,
		realOrigin: () => 'https://' + siteKey,
		emulatesFingerprint: (surface) => enabled.has(surface),
		getModule: (Mod) => (Mod.name === 'ProxyModule' ? proxyModule : null),
	};
	return {
		g,
		client,
		fonts,
		FakeCanvas2D,
		FakeHTMLCanvas,
		FakeAudioBuffer,
		FakeAnalyserNode,
	};
}

test('FingerprintModule rounds screen, caps hardware/memory, deduplicates devices, and standardizes locale', async () => {
	const FingerprintModule = await loadFingerprintModule();
	const h = makeHarness([
		'screen',
		'hardwareConcurrency',
		'deviceMemory',
		'mediaDevices',
		'locale',
	]);
	new FingerprintModule(h.client).apply();

	const screen = new h.g.Screen();
	assert.equal(screen.width, 1900);
	assert.equal(screen.height, 1050);
	assert.equal(screen.availWidth, 1850);
	assert.equal(screen.availHeight, 1000);
	assert.equal(h.g.outerWidth, 1400);
	assert.equal(h.g.outerHeight, 850);

	const nav = new h.g.Navigator();
	assert.equal(nav.hardwareConcurrency, 2);
	assert.equal(nav.deviceMemory, 4);
	assert.deepEqual(nav.languages, ['en-US', 'en']);
	assert.equal(nav.language, 'en-US');

	const devices = await new h.g.MediaDevices().enumerateDevices();
	assert.deepEqual(
		devices.map((d) => d.kind),
		['audioinput', 'videoinput', 'audiooutput'],
	);

	assert.equal(new h.g.Intl.DateTimeFormat().resolvedOptions().timeZone, 'UTC');
	assert.equal(new h.g.Date().getTimezoneOffset(), 0);
});

test('FingerprintModule farbles canvas/webgl/audio/fonts deterministically per siteKey', async () => {
	const FingerprintModule = await loadFingerprintModule();
	const surfaces = ['canvas', 'webgl', 'audio', 'fonts'];
	const hA = makeHarness(surfaces, 'a.example');
	const hB = makeHarness(surfaces, 'b.example');
	new FingerprintModule(hA.client).apply();
	new FingerprintModule(hB.client).apply();

	// Canvas getImageData: deterministic per site, alpha untouched, delta in [-1, 1]
	const ctxA = new hA.FakeCanvas2D();
	const imgA1 = ctxA.getImageData();
	const imgA2 = ctxA.getImageData();
	const imgB = new hB.FakeCanvas2D().getImageData();
	assert.deepEqual(imgA1.data, imgA2.data);
	assert.equal(imgA1.data[3], 255);
	assert.equal(imgA1.data[7], 128);
	assert.notDeepEqual(imgA1.data, imgB.data);
	assert.ok(Math.abs(imgA1.data[0] - 100) <= 1);

	// WebGL getParameter spoofing & readPixels noise
	const gl = new hA.FakeHTMLCanvas().getContext('webgl');
	assert.equal(gl.getParameter(0x9245), 'Google Inc. (Google)');
	assert.match(gl.getParameter(0x9246), /SwiftShader/);
	assert.equal(gl.getParameter(0x1f00), 'param:7936');
	const pixels = new Uint8Array(8);
	gl.readPixels(0, 0, 2, 1, 0, 0, pixels);
	assert.ok(pixels.every((v) => v >= 99 && v <= 101));

	// AudioBuffer getChannelData farbles each channel once per buffer
	const buf = new hA.FakeAudioBuffer();
	const ch1 = Array.from(buf.getChannelData(0));
	const ch2 = Array.from(buf.getChannelData(0));
	assert.deepEqual(ch1, ch2);
	assert.ok(Math.abs(ch1[0] - 0.1) < 1e-6);

	// AnalyserNode getFloatFrequencyData perturbs output
	const freq = new Float32Array(4);
	new hA.FakeAnalyserNode().getFloatFrequencyData(freq);
	assert.ok(Math.abs(freq[0] + 50) < 1e-6);

	// Fonts measureText perturbs deterministically; check() blocks non-allowlisted fonts
	const m1 = ctxA.measureText('hi').width;
	const m2 = ctxA.measureText('hi').width;
	assert.equal(m1, m2);
	assert.notEqual(m1, 42);
	assert.equal(hA.fonts.check('12px Arial'), true);
	assert.equal(hA.fonts.check('12px SecretCustomFont'), false);
});
