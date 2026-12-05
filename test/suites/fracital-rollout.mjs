// Fracital rollout & smart ad-replacement integration suite:
// 1. RequestRuleAction.body + contentType + rule priority before built-in adblock
// 2. Live controller.setAdblock(false | AdblockOptions) after boot with adblock: false
// 3. Shared transport worker across multiple StompController instances
// 4. Selective adblock option AdblockOptions.cosmetic: false
import { done, FIXTURE, launch, ok, PROXY } from '../lib.mjs';

const browser = await launch();
const page = await browser.newPage();
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(e.stack || e.message));

await page.goto(`${PROXY}?noadblock`);
await page.waitForFunction(
	() => window.controller && window.controller.isReady,
	null,
	{ timeout: 45000 },
);

const result = await page.evaluate(async (fixture) => {
	const out = {};

	// 1 + 5: Synthetic rule body + priority over adblock + cosmetic: false
	const ctrl = new window.StompController({
		serviceworker: window.controller.serviceworker,
		directory: window.controller.directory.pathname,
		codec: 'xor',
		cache: false,
		transport: window.controller,
		adblock: {
			lists: [
				{
					url: 'inline://smart-ad-test',
					filters: [
						'/pages/echo.js',
						'/pages/blocked-only.js',
						'##.should-stay-visible',
					].join('\n'),
				},
			],
			cosmetic: false,
		},
		rules: [
			{
				match: { url: 'http://127.0.0.1:*/pages/echo.js' },
				action: {
					status: 200,
					contentType: 'application/javascript',
					responseHeaders: { 'x-synthetic-rule': 'yes' },
					body: 'window.__shimRan = "from-rule";',
				},
			},
			{
				match: { url: 'http://127.0.0.1:*/pages/synthetic-text' },
				action: {
					body: 'hello synthetic',
				},
			},
		],
	});
	await ctrl.wait();

	// Load a simple fixture page in a frame on the shared-transport controller
	const iframe = document.createElement('iframe');
	document.body.appendChild(iframe);
	const f = ctrl.createFrame(iframe);
	await f.go(`${fixture}pages/simple.html`);
	await new Promise((r) => setTimeout(r, 800));

	out.sharedLoaded = iframe.contentDocument?.body?.textContent?.length > 0;

	// Check synthetic rule body won over EasyList-style block rule on /pages/echo.js
	const shimRes = await iframe.contentWindow.fetch(`${fixture}pages/echo.js`);
	out.shimStatus = shimRes.status;
	out.shimHeader = shimRes.headers.get('x-synthetic-rule');
	out.shimText = await shimRes.text();

	// Check default text/plain synthetic body
	const txtRes = await iframe.contentWindow.fetch(
		`${fixture}pages/synthetic-text`,
	);
	out.txtStatus = txtRes.status;
	out.txtType = txtRes.headers.get('content-type');
	out.txtBody = await txtRes.text();

	// Check blocked-only.js IS blocked by adblock (no host rule overrides it)
	let blockedErr = false;
	try {
		await iframe.contentWindow.fetch(`${fixture}pages/blocked-only.js`);
	} catch {
		blockedErr = true;
	}
	out.adblockStillBlocks = blockedErr;

	// Check cosmetic: false left .should-stay-visible unhidden
	const marker = iframe.contentDocument.createElement('div');
	marker.className = 'should-stay-visible';
	marker.textContent = 'visible';
	iframe.contentDocument.body.appendChild(marker);
	await new Promise((r) => setTimeout(r, 150));
	out.cosmeticDisabledVisible =
		iframe.contentWindow.getComputedStyle(marker).display !== 'none';

	// 2: Live setAdblock on a controller booted with adblock: false + shareTransport() port
	const ctrl2 = new window.StompController({
		serviceworker: window.controller.serviceworker,
		directory: window.controller.directory.pathname,
		codec: 'xor',
		cache: false,
		transport: window.controller.shareTransport(),
		adblock: false,
	});
	await ctrl2.wait();
	const iframe2 = document.createElement('iframe');
	document.body.appendChild(iframe2);
	const f2 = ctrl2.createFrame(iframe2);
	await f2.go(`${fixture}pages/simple.html`);
	await new Promise((r) => setTimeout(r, 600));

	// Before enabling adblock: /pages/simple.html fetches cleanly
	const beforeRes = await iframe2.contentWindow.fetch(
		`${fixture}pages/simple.html`,
	);
	out.liveBeforeStatus = beforeRes.status;

	// Enable adblock live via setAdblock()
	const appliedOn = await ctrl2.setAdblock({
		lists: [
			{
				url: 'inline://live-toggle',
				filters: '/pages/simple.html$xmlhttprequest',
			},
		],
	});
	out.appliedOn = appliedOn.applied;

	let blockedAfterOn = false;
	try {
		await iframe2.contentWindow.fetch(`${fixture}pages/simple.html`);
	} catch {
		blockedAfterOn = true;
	}
	out.blockedAfterOn = blockedAfterOn;

	// Disable adblock live via setAdblock(false)
	const appliedOff = await ctrl2.setAdblock(false);
	out.appliedOff = appliedOff.applied;

	const afterOffRes = await iframe2.contentWindow.fetch(
		`${fixture}pages/simple.html`,
	);
	out.afterOffStatus = afterOffRes.status;

	return out;
}, FIXTURE);

ok(
	'child controller sharing parent transport loaded fixture',
	result.sharedLoaded,
	JSON.stringify(result),
);
ok(
	'RequestRule synthetic JS body won over adblock list',
	result.shimStatus === 200 &&
		result.shimHeader === 'yes' &&
		result.shimText.includes('from-rule'),
	JSON.stringify({
		shimStatus: result.shimStatus,
		shimHeader: result.shimHeader,
		shimText: result.shimText,
	}),
);
ok(
	'RequestRule synthetic body defaults to 200 text/plain',
	result.txtStatus === 200 &&
		result.txtType?.startsWith('text/plain') &&
		result.txtBody === 'hello synthetic',
	JSON.stringify({
		txtStatus: result.txtStatus,
		txtType: result.txtType,
		txtBody: result.txtBody,
	}),
);
ok(
	'adblock still blocks URLs without overriding host rule',
	result.adblockStillBlocks,
	JSON.stringify(result.adblockStillBlocks),
);
ok(
	'AdblockOptions.cosmetic: false keeps ad container visible',
	result.cosmeticDisabledVisible,
);
ok(
	'controller booted with adblock: false fetches normally',
	result.liveBeforeStatus === 200,
	String(result.liveBeforeStatus),
);
ok(
	'setAdblock(options) lazily enables blocker and blocks live',
	result.appliedOn === 'live' && result.blockedAfterOn,
	JSON.stringify({
		appliedOn: result.appliedOn,
		blockedAfterOn: result.blockedAfterOn,
	}),
);
ok(
	'setAdblock(false) disables blocker live without reload',
	result.appliedOff === 'off' && result.afterOffStatus === 200,
	JSON.stringify({
		appliedOff: result.appliedOff,
		afterOffStatus: result.afterOffStatus,
	}),
);
ok('no page errors', pageErrors.length === 0, pageErrors.join('; '));

await done(browser, pageErrors);
