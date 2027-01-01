import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWebPlatform() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/realm/mdnWebPlatform.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('VirtualScreen and VirtualScreenOrientation handle portrait defaults, lock angles, change events, and unsupported errors', async () => {
	const { VirtualScreen } = await loadWebPlatform();

	const screen = new VirtualScreen({ width: 390, height: 844 });
	assert.equal(screen.availHeight, 804);
	assert.equal(screen.pixelDepth, 24);
	assert.equal(screen.orientation.type, 'portrait-primary');
	assert.equal(screen.orientation.angle, 0);

	const changes = [];
	screen.orientation.onchange = (ev) => changes.push(ev.type);
	await screen.orientation.lock('landscape-secondary');
	assert.equal(screen.orientation.type, 'landscape-secondary');
	assert.equal(screen.orientation.angle, 180);
	assert.deepEqual(changes, ['change']);

	await screen.orientation.lock('any');
	assert.equal(screen.orientation.type, 'landscape-secondary');
	assert.equal(changes.length, 1);

	await assert.rejects(
		() => screen.orientation.lock('diagonal'),
		(err) => err && err.name === 'NotSupportedError',
	);
});

test('VirtualHistory handles state cloning, forward truncation, cross-origin SecurityError, go(0), and scrollRestoration', async () => {
	const { VirtualHistory } = await loadWebPlatform();

	const navs = [];
	const pops = [];
	const history = new VirtualHistory({
		url: 'https://example.test/start',
		onNavigate: (url, state) => navs.push([url, state]),
		onPopState: (state, url) => pops.push([url, state]),
	});

	const s1 = { step: 1 };
	history.pushState(s1, '', '/a');
	s1.step = 99;
	assert.deepEqual(history.state, { step: 1 });
	assert.equal(history.currentUrl, 'https://example.test/a');

	history.pushState({ step: 2 }, '', '/b');
	assert.equal(history.length, 3);
	history.back();
	assert.equal(history.currentUrl, 'https://example.test/a');
	assert.equal(pops.length, 1);

	history.go(0);
	assert.equal(pops.length, 1);
	assert.equal(navs.at(-1)[0], 'https://example.test/a');

	history.go(99);
	assert.equal(history.currentUrl, 'https://example.test/a');

	history.pushState({ step: 3 }, '', '/c');
	assert.equal(history.length, 3);
	assert.equal(history.currentUrl, 'https://example.test/c');

	assert.throws(
		() => history.pushState({}, '', 'https://other.test/x'),
		(err) => err && err.name === 'SecurityError',
	);

	history.scrollRestoration = 'manual';
	assert.equal(history.scrollRestoration, 'manual');
	history.scrollRestoration = 'bogus';
	assert.equal(history.scrollRestoration, 'manual');
});

test('VirtualPerformance validates mark startTime and measure options accurately', async () => {
	const { VirtualPerformance } = await loadWebPlatform();

	let tick = 100;
	const perf = new VirtualPerformance({ timeOrigin: 1000, now: () => tick });
	assert.equal(perf.timeOrigin, 1000);
	assert.throws(() => perf.mark('neg', { startTime: -1 }), TypeError);
	assert.throws(() => perf.mark('inf', { startTime: Infinity }), TypeError);

	perf.mark('start');
	tick = 175;
	const m1 = perf.measure('span', 'start');
	assert.equal(m1.startTime, 100);
	assert.equal(m1.duration, 75);

	const m2 = perf.measure('from-dur', { start: 10, duration: 25 });
	assert.equal(m2.startTime, 10);
	assert.equal(m2.duration, 25);

	const m3 = perf.measure('end-dur', { end: 80, duration: 30 });
	assert.equal(m3.startTime, 50);
	assert.equal(m3.duration, 30);

	assert.throws(() => perf.measure('both', { start: 0 }, 'start'), TypeError);
	assert.throws(() => perf.measure('empty', {}), TypeError);
	assert.throws(
		() => perf.measure('all3', { start: 0, duration: 1, end: 2 }),
		TypeError,
	);
	assert.throws(
		() => perf.measure('bad-dur', { start: 0, duration: NaN }),
		TypeError,
	);
});
