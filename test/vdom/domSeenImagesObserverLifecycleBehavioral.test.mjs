import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadSeenImages() {
	const built = await esbuild.build({
		entryPoints: ['src/inject/dom/seenImages.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(built.outputFiles[0].text).toString('base64');
	const mod = await import(`data:text/javascript;base64,${b64}`);
	const msgBuilt = await esbuild.build({
		entryPoints: ['src/transport/messages.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const msgMod = await import(
		`data:text/javascript;base64,${Buffer.from(msgBuilt.outputFiles[0].text).toString('base64')}`
	);
	return { seenImages: mod.seenImages, IMAGES_SEEN: msgMod.IMAGES_SEEN };
}

test('seenImages skips watching when natives are missing or all images are complete', async () => {
	const { seenImages } = await loadSeenImages();
	const client = {
		global: { document: { readyState: 'complete' } },
		postToWorker() {},
	};
	assert.equal(
		seenImages(client, null, () => {}),
		false,
	);

	const completeImg = { complete: true, src: 'https://img.example/done.png' };
	const natives = [
		() => {},
		class {},
		() => {},
		() => {},
		() => {},
		() => [completeImg],
		function () {
			return this.length;
		},
		function () {
			return this.complete;
		},
		function () {
			return this.src;
		},
		function () {
			return this.target;
		},
		function () {
			return this.isIntersecting;
		},
	];
	assert.equal(
		seenImages(client, natives, () => {}),
		false,
	);
});

test('seenImages observes incomplete images, posts IMAGES_SEEN on intersect, and disconnects when loaded', async () => {
	const { seenImages, IMAGES_SEEN } = await loadSeenImages();
	const posted = [];
	const rafQueue = [];
	const observed = [];
	const unobserved = [];
	let disconnected = 0;
	let observerCb = null;

	const img1 = { complete: false, src: 'https://img.example/hero.png' };
	const img2 = { complete: true, src: 'https://img.example/done.png' };

	class FakeObserver {
		constructor(cb) {
			observerCb = cb;
		}
		observe(el) {
			observed.push(el);
		}
		unobserve(el) {
			unobserved.push(el);
		}
		disconnect() {
			disconnected++;
		}
	}

	const natives = [
		(fn) => rafQueue.push(fn),
		FakeObserver,
		FakeObserver.prototype.observe,
		FakeObserver.prototype.unobserve,
		FakeObserver.prototype.disconnect,
		() => [img1, img2],
		function () {
			return this.length;
		},
		function () {
			return this.complete;
		},
		function () {
			return this.src;
		},
		function () {
			return this.target;
		},
		function () {
			return this.isIntersecting;
		},
	];

	const client = {
		global: { document: { readyState: 'complete' } },
		postToWorker: (msg) => posted.push(msg),
	};

	let openListener = null;
	const started = seenImages(client, natives, (_g, fn) => {
		openListener = fn;
	});
	assert.equal(started, true);
	assert.equal(typeof openListener, 'function');

	// Run first rAF tick to scan and observe img1 only.
	rafQueue.shift()();
	assert.deepEqual(observed, [img1]);

	// Fire intersection report.
	observerCb([{ target: img1, isIntersecting: true }]);
	assert.deepEqual(unobserved, [img1]);
	assert.deepEqual(posted, [
		{ [IMAGES_SEEN]: ['https://img.example/hero.png'] },
	]);

	// Mark img1 complete and flush next/stop rAF ticks.
	img1.complete = true;
	while (rafQueue.length) rafQueue.shift()();
	assert.equal(disconnected, 1);
});
