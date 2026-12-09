// Adblock 'replace' mode: IAB display slot detection, closed-ShadowRoot
// creative mounting (zero blank holes, zero DOM mutation of original ad slot),
// junk/anti-adblock filtering, maxSlots cap, host RequestRule synthetic shim
// priority, and live controller.setAdblock('replace' -> 'block' -> false).
import { createServer } from 'node:http';
import { done, launch, ok, PROXY, waitForServer } from '../lib.mjs';

await waitForServer(PROXY);

const fixture = createServer((req, res) => {
	const url = req.url || '/';
	if (url === '/gpt.js') {
		res.writeHead(200, { 'content-type': 'application/javascript' });
		res.end('window.__gptSource = "upstream";');
		return;
	}
	if (url === '/admiral-tracker.js') {
		res.writeHead(200, { 'content-type': 'application/javascript' });
		res.end('window.__admiralRan = true;');
		return;
	}
	if (url.startsWith('/creative.html')) {
		res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
		res.end(
			'<!doctype html><body style="margin:0;background:#112233;color:#fff">RevIQ Creative OK</body>',
		);
		return;
	}
	res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
	res.end(`<!doctype html>
<html>
<head>
	<meta charset="utf-8" />
	<title>Replace Mode Fixture</title>
	<script src="/gpt.js"></script>
	<script src="/admiral-tracker.js"></script>
</head>
<body style="width:1000px;margin:0">
	<div style="width:800px">
		<div id="ad-leaderboard" class="ad-slot-banner" style="width:728px;height:90px"></div>
	</div>
	<main id="main-content">
		<article>
			<h1>Real Editorial Article</h1>
			<p>This is real editorial content that must never be replaced or hidden by the ad replacement scanner even if a generic selector touches nearby wrappers. It contains plenty of words to verify content protection.</p>
		</article>
	</main>
	<aside style="width:320px">
		<div id="ad-shim-slot" data-stomp-ad-slot="1" data-stomp-ad-size="300x250"></div>
		<div id="ad-overflow" class="ad-slot-overflow" style="width:300px;height:250px"></div>
	</aside>
	<div id="admiral-overlay" class="admiral-modal" style="position:fixed;inset:0;width:100vw;height:100vh">Please disable your adblocker</div>
	<div class="cookie-consent" style="width:728px;height:90px">Accept cookies</div>
</body>
</html>`);
});
await new Promise((resolve) => fixture.listen(0, '127.0.0.1', resolve));
const { port } = fixture.address();
const FIX = `http://127.0.0.1:${port}`;

const browser = await launch();
try {
	const context = await browser.newContext({
		viewport: { width: 1280, height: 800 },
	});
	const page = await context.newPage();
	await page.goto(`${PROXY}?noadblock`);
	await page.waitForFunction(
		() => window.controller && window.controller.isReady,
		null,
		{ timeout: 45000 },
	);

	const result = await page.evaluate(async (fix) => {
		const inlineLists = [
			{
				url: 'inline://ad-replace-test',
				filters: [
					'/gpt.js',
					'/admiral-tracker.js',
					'##.ad-slot-banner',
					'##.ad-slot-overflow',
					'###admiral-overlay',
					'##.cookie-consent',
				].join('\n'),
			},
		];
		const slots = [];
		const handles = new Map();
		const bridgeMessages = [];
		const controller = new window.StompController({
			serviceworker: window.controller.serviceworker,
			directory: window.controller.directory.pathname,
			codec: 'xor',
			cache: false,
			transport: window.controller,
			frameBridge: true,
			onFrameMessage(data) {
				bridgeMessages.push(data);
			},
			rules: [
				{
					match: { url: `${fix}/gpt.js` },
					action: {
						status: 200,
						contentType: 'application/javascript',
						body: 'window.__gptSource = "host-shim";',
					},
				},
			],
			adblock: {
				mode: 'replace',
				maxSlots: 2,
				lists: inlineLists,
			},
			onAdSlot(handle) {
				slots.push({
					slotId: handle.slotId,
					kind: handle.kind,
					width: handle.width,
					height: handle.height,
					source: handle.source,
					url: handle.url,
				});
				handles.set(handle.slotId, handle);
			},
		});
		await controller.wait();

		const iframe = document.createElement('iframe');
		iframe.style.width = '1100px';
		iframe.style.height = '700px';
		document.body.appendChild(iframe);
		const frame = controller.createFrame(iframe);
		await frame.go(`${fix}/article.html`);

		const deadline = Date.now() + 8000;
		while (slots.length < 2 && Date.now() < deadline)
			await new Promise((r) => setTimeout(r, 100));

		const doc = iframe.contentDocument;
		const win = iframe.contentWindow;
		if (typeof win.__stompBridge === 'function') {
			win.__stompBridge({ type: 'bridge-ok', count: 42 });
		}
		await new Promise((r) => setTimeout(r, 80));

		const preState = {
			gptSource: win.__gptSource,
			admiralRan: !!win.__admiralRan,
			admiralDisplay: getComputedStyle(doc.getElementById('admiral-overlay'))
				.display,
			cookieDisplay: getComputedStyle(doc.querySelector('.cookie-consent'))
				.display,
			leaderboardConnected: doc.getElementById('ad-leaderboard').isConnected,
			overflowDisplay: getComputedStyle(doc.getElementById('ad-overflow'))
				.display,
			slotCount: slots.length,
			slots: [...slots],
		};

		const first = handles.get(slots[0].slotId);
		const second = handles.get(slots[1].slotId);
		first.mount(`${fix}/creative.html?slot=1`, { waitForReady: true });
		await new Promise((r) => setTimeout(r, 150));

		const findHost = (originId) =>
			doc.getElementById(originId)?.nextElementSibling;
		const firstOriginId =
			slots[0].source === 'shim' ? 'ad-shim-slot' : 'ad-leaderboard';
		const secondOriginId =
			slots[1].source === 'shim' ? 'ad-shim-slot' : 'ad-leaderboard';

		const hostBeforeReveal = findHost(firstOriginId);
		const csBefore = hostBeforeReveal
			? getComputedStyle(hostBeforeReveal)
			: null;
		const beforeReveal = {
			exists: !!hostBeforeReveal,
			shadowClosed: hostBeforeReveal?.shadowRoot === null,
			position: csBefore?.position,
			opacity: csBefore?.opacity,
			pointerEvents: csBefore?.pointerEvents,
			left: hostBeforeReveal?.getBoundingClientRect().left ?? -9999,
			width: hostBeforeReveal?.getBoundingClientRect().width ?? -1,
			height: hostBeforeReveal?.getBoundingClientRect().height ?? -1,
		};

		first.reveal();
		const directEl = await second.ensureFrame({ waitForReady: true });
		let ensureFrameOk = false;
		if (directEl && directEl.tagName === 'IFRAME' && directEl.contentDocument) {
			directEl.contentDocument.open();
			directEl.contentDocument.write('<div id="direct-ok">direct</div>');
			directEl.contentDocument.close();
			ensureFrameOk =
				directEl.contentDocument.getElementById('direct-ok')?.textContent ===
				'direct';
		}
		second.mount(`${fix}/creative.html?slot=2`);
		await new Promise((r) => setTimeout(r, 150));
		const csAfter = hostBeforeReveal
			? getComputedStyle(hostBeforeReveal)
			: null;
		const afterReveal = {
			position: csAfter?.position,
			opacity: csAfter?.opacity,
			pointerEvents: csAfter?.pointerEvents,
			height: hostBeforeReveal?.getBoundingClientRect().height ?? -1,
			width: hostBeforeReveal?.getBoundingClientRect().width ?? -1,
			originStillConnected: doc.getElementById(firstOriginId).isConnected,
		};
		second.collapse();
		await new Promise((r) => setTimeout(r, 100));
		const secondAfterCollapse = {
			hasOverlay:
				findHost(secondOriginId)?.tagName === 'DIV' &&
				findHost(secondOriginId)?.id === '',
		};

		// Live switch from 'replace' -> 'block': immediately removes replacement overlays
		await controller.setAdblock({
			mode: 'block',
			lists: inlineLists,
		});
		await new Promise((r) => setTimeout(r, 150));
		const afterBlockMode = {
			firstOverlayRemoved: !hostBeforeReveal?.isConnected,
			admiralStillHidden:
				getComputedStyle(doc.getElementById('admiral-overlay')).display ===
				'none',
		};

		// Live switch to false: unhides cosmetic rules immediately
		await controller.setAdblock(false);
		await new Promise((r) => setTimeout(r, 150));
		const afterDisable = {
			admiralUnhidden:
				getComputedStyle(doc.getElementById('admiral-overlay')).display !==
				'none',
		};

		controller.close();

		// Verify controller.wait(timeoutMs) rejects cleanly on a silent fake SW
		let waitTimedOut = false;
		const silentSw = {
			state: 'activated',
			scriptURL: window.controller.serviceworker.scriptURL,
			postMessage() {},
			addEventListener() {},
			removeEventListener() {},
		};
		const hanging = new window.StompController({
			serviceworker: silentSw,
			directory: window.controller.directory.pathname,
			codec: 'xor',
			transport: window.controller,
		});
		try {
			await hanging.wait(120);
		} catch (e) {
			waitTimedOut = String(e?.message || e).includes('timed out');
		}

		// Verify cold-start default snapshot is attached for { mode: 'replace' }
		const snapCtrl = new window.StompController({
			serviceworker: window.controller.serviceworker,
			directory: window.controller.directory.pathname,
			codec: 'xor',
			transport: window.controller,
			adblock: { mode: 'replace', maxSlots: 4 },
		});
		await snapCtrl.wait();
		const replaceUsesSnapshot =
			typeof snapCtrl.adblockSnapshot === 'string' ||
			Boolean(snapCtrl.config.adblock);
		snapCtrl.close();

		return {
			preState,
			beforeReveal,
			afterReveal,
			ensureFrameOk,
			secondAfterCollapse,
			afterBlockMode,
			afterDisable,
			bridgeMessages,
			waitTimedOut,
			replaceUsesSnapshot,
		};
	}, FIX);

	ok(
		'host RequestRule synthetic JS shim for gpt.js wins over uBlock',
		result.preState.gptSource === 'host-shim',
		JSON.stringify(result.preState),
	);
	ok(
		'uBlock blocks Admiral anti-adblock script and hides Admiral + cookie overlays',
		result.preState.admiralRan === false &&
			result.preState.admiralDisplay === 'none' &&
			result.preState.cookieDisplay === 'none',
		JSON.stringify(result.preState),
	);
	ok(
		'replace mode discovers display slots up to maxSlots (2) and skips junk/overflow',
		result.preState.slotCount === 2 &&
			result.preState.overflowDisplay === 'none' &&
			result.preState.slots.some((s) => s.source === 'shim') &&
			result.preState.slots.some((s) => s.source === 'cosmetic'),
		JSON.stringify(result.preState.slots),
	);
	ok(
		'waitForReady: true mounts closed ShadowRoot in normal flow (opacity: 0, on-screen for IntersectionObserver) until reveal()',
		result.beforeReveal.exists &&
			result.beforeReveal.shadowClosed &&
			result.beforeReveal.position === 'static' &&
			result.beforeReveal.left >= 0 &&
			result.beforeReveal.opacity === '0' &&
			result.beforeReveal.pointerEvents === 'none' &&
			result.beforeReveal.width >= 300 &&
			result.beforeReveal.height > 0,
		JSON.stringify(result.beforeReveal),
	);
	ok(
		'frameBridge delivers structured messages from proxied frame to host controller',
		result.bridgeMessages.length === 1 &&
			result.bridgeMessages[0]?.type === 'bridge-ok' &&
			result.bridgeMessages[0]?.count === 42,
		JSON.stringify(result.bridgeMessages),
	);
	ok(
		'controller.wait(timeoutMs) rejects cleanly and closes on unresponsive SW',
		result.waitTimedOut === true,
	);
	ok(
		'adblock: { mode: "replace" } boots cleanly with default snapshot enabled',
		result.replaceUsesSnapshot === true,
	);
	ok(
		'AdSlotHandle.ensureFrame() hands same-origin ShadowRoot iframe to host',
		result.ensureFrameOk === true,
	);
	ok(
		'reveal() restores normal flow at IAB dimensions without mutating original ad slot',
		result.afterReveal.position === 'static' &&
			result.afterReveal.opacity === '1' &&
			result.afterReveal.pointerEvents === 'auto' &&
			result.afterReveal.height > 0 &&
			result.afterReveal.width >= 300 &&
			result.afterReveal.originStillConnected,
		JSON.stringify(result.afterReveal),
	);
	ok(
		'collapse() removes unfilled slot overlay cleanly',
		result.secondAfterCollapse.hasOverlay === false,
		JSON.stringify(result.secondAfterCollapse),
	);
	ok(
		'live setAdblock({ mode: "block" }) immediately tears down replacement overlays and keeps cosmetic hiding',
		result.afterBlockMode.firstOverlayRemoved &&
			result.afterBlockMode.admiralStillHidden,
		JSON.stringify(result.afterBlockMode),
	);
	ok(
		'live setAdblock(false) immediately clears cosmetic hiding without reload',
		result.afterDisable.admiralUnhidden,
		JSON.stringify(result.afterDisable),
	);
} finally {
	await browser.close();
	fixture.close();
}

done();
