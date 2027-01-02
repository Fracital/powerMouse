// The ports no request goes to (https://fetch.spec.whatwg.org/#port-blocking):
// the browser answers a network error before it connects, whatever the
// scheme's default is not on the list. The proxy's transport would connect.
const BAD_PORT_LIST = [
	0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77,
	79, 87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135,
	137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531,
	532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720,
	1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668,
	6669, 6679, 6697, 10080,
];
const BAD_PORTS_LUT = new Uint8Array(10081);
for (let i = 0; i < BAD_PORT_LIST.length; i++) {
	BAD_PORTS_LUT[BAD_PORT_LIST[i]] = 1;
}

/** whether the browser refuses a request to `url` for its port */
export function badPort(url: URL): boolean {
	if (url.port === '') return false;
	const p = Number(url.port);
	return p <= 10080 && BAD_PORTS_LUT[p] === 1;
}
