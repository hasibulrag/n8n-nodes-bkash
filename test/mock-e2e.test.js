// End-to-end test: the built node + credential talk over real HTTP to the
// mock bKash server (mock-server/mock-bkash.js). A small harness imitates
// what n8n does around a credential: run preAuthentication() when the
// expirable idToken is empty or a request returns 401, then add the
// `authenticate` headers. Run with `npm test`.
'use strict';

const PORT = 45871;
process.env.PORT = String(PORT);
process.env.TOKEN_TTL_SECONDS = '2';
// Each test uses a fresh credential, so the mock's hourly grant limit is off here.
process.env.GRANT_LIMIT_PER_HOUR = '0';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const { server, CREDS } = require('../mock-server/mock-bkash.js');
const { BkashApi } = require('../dist/credentials/BkashApi.credentials.js');
const { Bkash } = require('../dist/nodes/Bkash/Bkash.node.js');

const BASE = `http://localhost:${PORT}`;

before(() => new Promise((r) => server.listen(PORT, r)));
after(() => new Promise((r) => server.close(r)));

// ------------------------------------------------------------ n8n-like harness
async function httpRequest(options) {
	const full = options.baseURL ? options.baseURL.replace(/\/+$/, '') + options.url : options.url;
	const res = await fetch(full, {
		method: options.method,
		headers: options.headers,
		body: options.body ? JSON.stringify(options.body) : undefined,
	});
	const json = await res.json();
	if (res.status >= 400) {
		const e = new Error(`HTTP ${res.status}: ${json.message}`);
		e.httpCode = String(res.status);
		throw e;
	}
	return json;
}

function makeCredentialStore(overrides = {}) {
	const credential = new BkashApi();
	const data = {
		environment: 'custom',
		customBaseUrl: `${BASE}/`,
		username: CREDS.username,
		password: CREDS.password,
		appKey: CREDS.appKey,
		appSecret: CREDS.appSecret,
		idToken: '',
		...overrides,
	};
	const stats = { grants: 0 };
	const helperCtx = { helpers: { httpRequest } };

	async function refreshToken() {
		stats.grants++;
		const { idToken } = await credential.preAuthentication.call(helperCtx, data);
		data.idToken = idToken;
	}

	async function httpRequestWithAuthentication(name, options) {
		assert.equal(name, 'bkashApi');
		if (!data.idToken) await refreshToken();
		const withAuth = () => ({
			...options,
			headers: { ...options.headers, Authorization: data.idToken, 'X-APP-Key': data.appKey },
		});
		try {
			return await httpRequest(withAuth());
		} catch (e) {
			if (e.httpCode !== '401') throw e;
			await refreshToken();
			return await httpRequest(withAuth());
		}
	}
	return { data, stats, httpRequestWithAuthentication };
}

async function runNode(store, params, { continueOnFail = false } = {}) {
	const node = new Bkash();
	const ctx = {
		getInputData: () => [{ json: {} }],
		getNodeParameter: (name, i, fallback) => {
			if (name in params) return params[name];
			if (fallback !== undefined) return fallback;
			throw new Error(`Unexpected parameter: ${name}`);
		},
		getCredentials: async () => store.data,
		getNode: () => ({
			name: 'bKash',
			type: 'n8n-nodes-bkash.bkash',
			typeVersion: 1,
			parameters: {},
		}),
		continueOnFail: () => continueOnFail,
		helpers: { httpRequestWithAuthentication: store.httpRequestWithAuthentication },
	};
	const [[item]] = await node.execute.call(ctx);
	return item.json;
}

/** Plays the customer on the mock payment page. Returns the callback redirect URL. */
async function customerPays(
	bkashURL,
	{ wallet = '01770618575', otp = '123456', pin = '12121', action = 'confirm' } = {},
) {
	const page = await fetch(bkashURL);
	assert.equal(page.status, 200);
	const res = await fetch(bkashURL, {
		method: 'POST',
		headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
		body: new URLSearchParams({ wallet, otp, pin, action }).toString(),
		redirect: 'manual',
	});
	assert.equal(res.status, 302, 'payment page should redirect to callbackURL');
	return new URL(res.headers.get('location'));
}

const createParams = (extra = {}) => ({
	resource: 'payment',
	operation: 'create',
	mode: '0011',
	payerReference: '01770618575',
	callbackURL: 'https://example.com/bkash/callback',
	amount: 150,
	currency: 'BDT',
	intent: 'sale',
	merchantInvoiceNumber: 'INV-1001',
	additionalFields: {},
	...extra,
});

// ------------------------------------------------------------ tests
test('e2e: checkout create → customer pays → execute → query → search → refund', async () => {
	const store = makeCredentialStore();

	const created = await runNode(store, createParams());
	assert.equal(created.statusCode, '0000');
	assert.equal(created.amount, '150.00');
	assert.match(created.bkashURL, /\/pay\//);

	const cb = await customerPays(created.bkashURL);
	assert.equal(cb.searchParams.get('status'), 'success');
	assert.equal(cb.searchParams.get('paymentID'), created.paymentID);

	const executed = await runNode(store, {
		resource: 'payment',
		operation: 'execute',
		paymentID: created.paymentID,
	});
	assert.equal(executed.transactionStatus, 'Completed');
	assert.ok(executed.trxID);

	const queried = await runNode(store, {
		resource: 'payment',
		operation: 'query',
		paymentID: created.paymentID,
	});
	assert.equal(queried.transactionStatus, 'Completed');
	assert.equal(queried.trxID, executed.trxID);

	const found = await runNode(store, {
		resource: 'transaction',
		operation: 'search',
		trxID: executed.trxID,
	});
	assert.equal(found.amount, '150.00');

	const refund = await runNode(store, {
		resource: 'transaction',
		operation: 'refund',
		paymentID: created.paymentID,
		trxID: executed.trxID,
		amount: 50,
		sku: 'SKU-1',
		reason: 'Customer request',
	});
	assert.equal(refund.transactionStatus, 'Completed');
	assert.equal(refund.amount, '50.00');

	// Second execute must fail with bKash's "already executed" error.
	await assert.rejects(
		runNode(store, { resource: 'payment', operation: 'execute', paymentID: created.paymentID }),
		/2117/,
	);
	assert.equal(store.stats.grants, 1, 'token granted once and reused');
});

test('e2e: insufficient-balance wallet fails on execute with bKash error code', async () => {
	const store = makeCredentialStore();
	const created = await runNode(store, createParams({ merchantInvoiceNumber: 'INV-FAIL' }));
	const cb = await customerPays(created.bkashURL, { wallet: '01823074817' });
	assert.equal(cb.searchParams.get('status'), 'failure');
	const out = await runNode(
		store,
		{ resource: 'payment', operation: 'execute', paymentID: created.paymentID },
		{ continueOnFail: true },
	);
	assert.equal(out.statusCode, '2023');
	assert.match(out.error, /Insufficient Balance/);
});

test('e2e: agreement create → link → execute → pay with agreement → cancel', async () => {
	const store = makeCredentialStore();
	const ag = await runNode(store, {
		resource: 'agreement',
		operation: 'create',
		payerReference: '01929918378',
		callbackURL: 'https://example.com/cb',
	});
	assert.equal(ag.agreementStatus, 'Initiated');
	await customerPays(ag.bkashURL, { wallet: '01929918378' });
	const agExec = await runNode(store, {
		resource: 'agreement',
		operation: 'execute',
		paymentID: ag.paymentID,
	});
	assert.equal(agExec.agreementStatus, 'Completed');
	const agreementID = agExec.agreementID;

	const pay = await runNode(
		store,
		createParams({ mode: '0001', agreementID, merchantInvoiceNumber: 'INV-AG' }),
	);
	await customerPays(pay.bkashURL, { wallet: '01929918378' });
	const payExec = await runNode(store, {
		resource: 'payment',
		operation: 'execute',
		paymentID: pay.paymentID,
	});
	assert.equal(payExec.agreementID, agreementID);

	const status = await runNode(store, { resource: 'agreement', operation: 'query', agreementID });
	assert.equal(status.agreementStatus, 'Completed');
	const cancelled = await runNode(store, {
		resource: 'agreement',
		operation: 'cancel',
		agreementID,
	});
	assert.equal(cancelled.agreementStatus, 'Cancelled');
});

test('e2e: expired token (HTTP 401) is re-granted automatically', async () => {
	const store = makeCredentialStore();
	await runNode(store, createParams({ merchantInvoiceNumber: 'INV-EXP-1' }));
	await new Promise((r) => setTimeout(r, 2300)); // TOKEN_TTL_SECONDS = 2
	const again = await runNode(store, createParams({ merchantInvoiceNumber: 'INV-EXP-2' }));
	assert.equal(again.statusCode, '0000');
	assert.equal(store.stats.grants, 2, 'one grant at start, one after expiry');
});

test('e2e: wrong app secret gives a readable credential error', async () => {
	const store = makeCredentialStore({ appSecret: 'wrong' });
	await assert.rejects(runNode(store, createParams()), /Invalid App Key or App Secret/);
});
