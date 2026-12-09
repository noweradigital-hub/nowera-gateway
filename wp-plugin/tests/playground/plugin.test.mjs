// Integration tests for the Nowera CAPI WordPress plugin, run against a live
// WordPress Playground with WooCommerce. Start Playground first (see README in
// this folder), then: node --test wp-plugin/tests/playground/plugin.test.mjs
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const BASE = process.env.NWR_WP || 'http://127.0.0.1:9410';
const sha = (v) => createHash('sha256').update(v).digest('hex');

async function json(path) {
  const res = await fetch(BASE + path);
  const text = await res.text();
  try { return JSON.parse(text); } catch { throw new Error(`${path} → ${res.status}: ${text.slice(0, 400)}`); }
}
async function html(path, cookie) {
  const res = await fetch(BASE + path, { headers: cookie ? { cookie } : {} });
  return res.text();
}
const setConsent = (mode) => json(`/nwr-test/set.php?consent=${mode}`);
const fire = (event, cookies = '', extra = '') =>
  json(`/nwr-test/fire.php?event=${event}&cookies=${encodeURIComponent(cookies)}${extra}`);
const fireCs = (event, cs, cookies = '', extra = '') => fire(event, cookies, `&cs=${encodeURIComponent(cs)}${extra}`);

function inline(page, name) {
  const m = page.match(new RegExp(`window\\.${name}=(\\{.*?\\});`));
  return m ? JSON.parse(m[1]) : null;
}

let ids;
before(async () => {
  // Playground answers HTTP before its blueprint has finished activating
  // WooCommerce, so wait for the plugins rather than for the port.
  for (let i = 0; ; i++) {
    const d = await json('/nwr-test/diag.php').catch(() => ({}));
    if (d.woo_class && d.capi_loaded) break;
    if (i > 90) throw new Error('WooCommerce never finished activating in Playground');
    await new Promise((r) => setTimeout(r, 2000));
  }
  ids = (await json('/nwr-test/setup.php'));
  await fetch(BASE + '/nwr-test/remember.php', { method: 'POST', body: JSON.stringify(ids) });
  await setConsent('none');
});

// ---------------------------------------------------------------- frontend

test('a simple product page publishes cache-safe product data for ViewContent', async () => {
  const page = await html(`/?post_type=product&p=${ids.simple}`);
  assert.match(page, /<script async src="https:\/\/collector\.test\/px\.js"><\/script>/);
  const p = inline(page, 'nwrPage');
  assert.equal(p.type, 'product');
  assert.deepEqual(p.data.content_ids, [String(ids.simple)]);
  assert.equal(p.data.content_type, 'product');
  assert.equal(p.data.value, 24.9);
  assert.equal(p.data.currency, 'EUR');
  assert.equal(p.data.content_category, 'Osušky');
  assert.deepEqual(p.data.contents, [{ id: String(ids.simple), item_name: 'Detská osuška', quantity: 1, item_price: 24.9, price_net: 24.9, item_category: 'Osušky' }]);
  assert.equal(p.data.value_net, 24.9);
});

test('a variable product is a product group priced from its cheapest variation', async () => {
  const p = inline(await html(`/?post_type=product&p=${ids.variable}`), 'nwrPage');
  assert.equal(p.data.content_type, 'product_group');
  assert.equal(p.data.value, 30);
});

test('a category page lists the products on it', async () => {
  const p = inline(await html(`/?product_cat=osusky`), 'nwrPage');
  assert.equal(p.type, 'category');
  assert.equal(p.data.content_category, 'Osušky');
  assert.ok(p.data.content_ids.includes(String(ids.simple)));
  assert.ok(p.data.content_ids.includes(String(ids.variable)));
  assert.equal(p.data.content_type, 'product_group', 'one variable product makes it a group');
});

test('a product search page carries the search string', async () => {
  // Two matches on purpose: with exactly one, WooCommerce redirects to that
  // product, which then (correctly) fires ViewContent instead.
  const p = inline(await html(`/?s=de&post_type=product`), 'nwrPage');
  assert.equal(p.type, 'search');
  assert.equal(p.data.search_string, 'de');
  assert.equal(p.data.content_ids.length, 2);
});

test('a non-shop page publishes no page context', async () => {
  const page = await html('/');
  assert.equal(inline(page, 'nwrPage'), null);
  assert.match(page, /collector\.test\/px\.js/, 'the loader still loads');
});

test('guests never get identity in the page, even with Woo defaults present', async () => {
  const page = await html(`/?post_type=product&p=${ids.simple}`);
  assert.equal(inline(page, 'nwrUser'), null, 'a guest page may be cached and shown to others');
});

test('signed-in customers get hashed identity in the page', async () => {
  const { name, value } = await json('/nwr-test/login-cookie.php');
  const page = await html(`/?post_type=product&p=${ids.simple}`, `${name}=${encodeURIComponent(value)}`);
  const u = inline(page, 'nwrUser');
  assert.ok(u, 'nwrUser printed for a logged-in customer');
  assert.equal(u.em, sha('zakaznik@example.com'));
  assert.equal(u.fn, sha('ján'));
  assert.equal(u.external_id, sha(String(ids.user)));
  // WooCommerce itself preloads the cart state (with the e-mail) for block
  // themes; what matters is that our own output carries only digests.
  const ours = page.match(/<script>window\.nwr[^<]*<\/script>/)[0];
  assert.doesNotMatch(ours, /zakaznik|example\.com|ján|novák/i, 'our script holds no plaintext');
});

test('without consent handling the page does not announce a consent mode', async () => {
  assert.equal(inline(await html('/'), 'nwrConsent'), null);
});

test('with Complianz the page tells the loader how to read consent', async () => {
  await setConsent('complianz');
  try {
    assert.deepEqual(inline(await html('/'), 'nwrConsent'), { mode: 'complianz', prefix: 'cmplz_' });
  } finally {
    await setConsent('none');
  }
});

// --------------------------------------------------------- server events

test('AddToCart is signed and names the catalog item', async () => {
  const { sent } = await fire('add_to_cart');
  assert.equal(sent.length, 1);
  const [e] = sent;
  assert.equal(e.url, 'https://collector.test/s');
  assert.equal(e.signature_valid, true);
  assert.match(e.plugin, /^\d+\.\d+\.\d+$/, 'the gateway can tell which plugin version sent it');
  assert.equal(e.body.event_name, 'AddToCart');
  assert.deepEqual(e.body.custom_data.content_ids, [String(ids.simple)]);
  assert.equal(e.body.custom_data.contents[0].quantity, 3);
  assert.equal(e.body.custom_data.value, 74.7, 'rounded to the store precision');
  assert.equal(e.body.consent, undefined);
});

test('adding a variation reports the variation, which is what the catalog holds', async () => {
  const { sent } = await fire('add_to_cart_variation');
  assert.deepEqual(sent[0].body.custom_data.content_ids, [String(ids.variations[0])]);
  assert.equal(sent[0].body.custom_data.value, 30);
});

test('an ad click without the loader still leaves the click id behind', async () => {
  const cookieFor = async (path, headers = {}) =>
    (await fetch(`${BASE}${path}`, { headers, redirect: 'manual' })).headers.getSetCookie()
      .find((c) => c.startsWith('_fbc='));

  const set = await cookieFor('/?fbclid=CLICK-abc_123');
  assert.match(set, /^_fbc=fb\.1\.\d{13}\.CLICK-abc_123/);
  assert.match(set, /Max-Age=7776000/i);
  assert.doesNotMatch(set, /HttpOnly/i, 'the Meta pixel reads it too');

  const recent = `_fbc=fb.1.${Date.now() - 86400_000}.CLICK2`;
  assert.equal(await cookieFor('/?fbclid=CLICK2', { cookie: recent }), undefined,
    'the same click keeps the time it happened');
  assert.match(await cookieFor('/?fbclid=CLICK5', { cookie: recent }), /^_fbc=fb\.1\.\d{13}\.CLICK5/,
    'a new ad click replaces the earlier one');
  assert.equal(await cookieFor('/?fbclid=CLICK2', { cookie: `_fbc=fb.1.${Date.now() - 100 * 86400_000}.CLICK2` }),
    undefined, 'reopening an old ad link does not make its click new');
  assert.equal(await cookieFor('/'), undefined);
  assert.equal(await cookieFor('/?fbclid=%3Cscript%3E'), undefined, 'only a plausible click id');

  await setConsent('cookiescript');
  try {
    assert.equal(await cookieFor('/?fbclid=CLICK3', { cookie: csCookie(['strict', 'performance']) }), undefined,
      'no marketing consent, no click id');
    assert.ok(await cookieFor('/?fbclid=CLICK4', { cookie: csCookie(['strict', 'targeting']) }));
  } finally {
    await setConsent('none');
  }
});

test('the click id in the landing url travels with server events too', async () => {
  const { sent } = await fire('checkout', '', '&fbclid=CLICK-in-url');
  assert.equal(sent[0].body.fbclid, 'CLICK-in-url');
});

test('OpenAI Ads references travel with server events, under marketing consent only', async () => {
  const { sent } = await fire('checkout', '__oppref:opp_cookie,__obref:b-123', '&oppref=opp_url');
  assert.equal(sent[0].body.oppref, 'opp_url', 'the landing url wins over the cookie');
  assert.equal(sent[0].body.obref, 'b-123');
  const later = await fire('checkout', '__oppref:opp_A%2Fz');
  assert.equal(later.sent[0].body.oppref, 'opp_A%2Fz', 'passed on byte for byte, not cleaned');
  await setConsent('cookiescript');
  try {
    const refused = await fireCs('checkout', 'performance', '__oppref:opp_cookie,__obref:b-123', '&oppref=opp_url');
    assert.ok(refused.sent.length, 'statistics still reports the event');
    for (const ev of refused.sent) {
      assert.equal(ev.body.oppref, null);
      assert.equal(ev.body.obref, null);
    }
  } finally {
    await setConsent('none');
  }
});

test('InitiateCheckout lists what is in the cart', async () => {
  const { sent } = await fire('checkout');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.event_name, 'InitiateCheckout');
  assert.deepEqual(sent[0].body.custom_data.content_ids, [String(ids.simple), String(ids.variations[1])]);
});

test('AddPaymentInfo is sent once per order with full billing identity', async () => {
  const { sent } = await fire('payment_info');
  assert.equal(sent.length, 1, 'a retried checkout must not send it twice');
  const b = sent[0].body;
  assert.equal(b.event_name, 'AddPaymentInfo');
  assert.match(b.event_id, /^pay-\d+$/);
  assert.equal(b.user_data.em, sha('jan.novak@example.com'));
  assert.equal(b.user_data.ph, sha('421903123456'));
  assert.equal(b.user_data.ct, sha('banskábystrica'));
  assert.equal(b.user_data.zp, sha('97401'));
  assert.deepEqual(b.custom_data.content_ids, [String(ids.simple), String(ids.variations[1])]);
  assert.equal(sent[0].signature_valid, true);
});

test('InitiateCheckout is sent from the browser as well, with one shared id', async () => {
  const { sent, footer } = await fire('checkout');
  const b = sent[0].body;
  assert.equal(b.event_name, 'InitiateCheckout');

  const legs = [...footer.matchAll(/window\.nwr\("track","InitiateCheckout",(.*?),\{eventID:(".*?")\}\);<\/script>/g)];
  assert.equal(legs.length, 1);
  assert.equal(JSON.parse(legs[0][2]), b.event_id, 'one id, so Meta counts one checkout');
  assert.deepEqual(JSON.parse(legs[0][1]), b.custom_data);
});

test('the block checkout also triggers AddPaymentInfo', async () => {
  const { sent } = await fire('payment_info_block');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.event_name, 'AddPaymentInfo');
});

test('Purchase is sent once, with catalog ids, even when the thank-you page is reloaded', async () => {
  const { sent, footer } = await fire('purchase');
  assert.equal(sent.length, 1);
  const b = sent[0].body;
  assert.equal(b.event_name, 'Purchase');
  assert.match(b.event_id, /^ord-\d+$/);
  assert.deepEqual(b.custom_data.content_ids, [String(ids.simple), String(ids.variations[1])]);
  assert.equal(b.custom_data.num_items, 3);

  // The browser leg must carry the same products: Meta may keep the pixel copy.
  const legs = [...footer.matchAll(/window\.nwr\("track","Purchase",(.*?),\{eventID:(".*?")\}\);<\/script>/g)];
  assert.equal(legs.length, 1);
  assert.equal(JSON.parse(legs[0][2]), b.event_id);
  assert.deepEqual(JSON.parse(legs[0][1]), b.custom_data);
});

test('Purchase items carry name, category and variant; the order its tax and shipping', async () => {
  const { sent } = await fire('purchase');
  const d = sent[0].body.custom_data;
  assert.deepEqual(d.contents[0], { id: String(ids.simple), item_name: 'Detská osuška', quantity: 2, item_price: 24.9, price_net: 24.9, item_category: 'Osušky' });
  assert.equal(d.contents[1].id, String(ids.variations[1]));
  assert.equal(d.contents[1].item_name, 'Deka', 'the product, not "Deka - M"');
  assert.equal(d.contents[1].item_variant, 'M');
  assert.equal(d.contents[1].item_price, 38);
  assert.equal(d.value, 87.8);
  assert.equal(d.value_net, 87.8, 'no VAT set up in this shop');
  assert.equal(d.tax, 0);
  assert.equal(d.shipping, 0);
});

test('Google gets e-mail and phone hashed its own way, only with marketing consent', async () => {
  const { sent } = await fire('purchase');
  assert.deepEqual(sent[0].body.google_user, {
    sha256_email_address: [sha('jan.novak@example.com')],
    sha256_phone_number: [sha('+421903123456')],
  });
  const gmail = await fire('purchase', '', '&email=Jan.Novak@Gmail.com');
  assert.deepEqual(gmail.sent[0].body.google_user.sha256_email_address, [sha('jannovak@gmail.com')], 'Gmail ignores dots');
  await setConsent('cookiescript');
  try {
    const statsOnly = await fireCs('purchase', 'performance');
    assert.equal(statsOnly.sent[0].body.google_user, null);
  } finally {
    await setConsent('none');
  }
});

test('GA4 user_id: the customer account, never a guest', async () => {
  const guest = await fire('purchase');
  assert.equal(guest.sent[0].body.account_id, null);
  const customer = await fire('purchase', '', '&as_user=1');
  assert.equal(customer.sent[0].body.account_id, sha(`nwr-account|${BASE}/|${ids.user}`));
  assert.notEqual(customer.sent[0].body.user_data.external_id, customer.sent[0].body.account_id);
});

test('checkout and payment carry the cart as items, payment its method', async () => {
  const checkout = await fire('checkout');
  const items = checkout.sent[0].body.custom_data.contents;
  assert.deepEqual(items.map((i) => i.item_name), ['Detská osuška', 'Deka']);
  const pay = await fire('payment_info');
  assert.equal(pay.sent[0].body.custom_data.contents.length, 2);
  assert.ok('payment_type' in pay.sent[0].body.custom_data);
});

test('Purchase tells Meta whether the buyer is new or returning', async () => {
  const email = `Novy.${Date.now()}@Example.com`;
  const segment = async (extra) => (await fire('purchase', '', extra)).sent[0].body.custom_data.customer_segmentation;

  assert.equal(await segment(`&email=${encodeURIComponent(email)}`), 'new_customer_to_business');
  assert.equal(await segment(`&email=${encodeURIComponent('x' + email)}&prior=failed`), 'new_customer_to_business',
    'a failed earlier order is not a purchase');
  assert.equal(await segment(`&email=${encodeURIComponent('y' + email)}&prior=completed`), 'existing_customer_to_business',
    'found even though the earlier order stored the email in lower case');
  assert.equal(await segment(`&email=${encodeURIComponent('z' + email)}&prior=on-hold`), 'existing_customer_to_business');
});

test('server events on a full page load carry the referrer, without its query', async () => {
  const ref = encodeURIComponent('https://shop.test/kosik/?coupon=ZLAVA#top');
  const page = await fire('checkout', '', `&ref=${ref}`);
  assert.equal(page.sent[0].body.referrer_url, 'https://shop.test/kosik/');

  const ajax = await fire('checkout', '', `&ajax=1&ref=${ref}`);
  assert.equal(ajax.sent[0].body.referrer_url, null, 'an AJAX call only knows the page itself');

  const direct = await fire('checkout');
  assert.equal(direct.sent[0].body.referrer_url, null);
});

test('every order records whether its Purchase was reported, and why not', async () => {
  const withConsent = await fire('purchase');
  assert.equal(withConsent.purchase.consent, 'marketing');
  assert.equal(withConsent.purchase.sent, true);
  assert.match(withConsent.purchase.notes.join(' '), /Nowera CAPI: Purchase odoslaný do Mety/);

  await setConsent('cookiescript');
  try {
    const statsOnly = await fireCs('purchase', 'performance');
    assert.equal(statsOnly.purchase.consent, 'statistics');
    assert.equal(statsOnly.sent.length, 1, 'GA4 may still have it');
    assert.match(statsOnly.purchase.notes.join(' '), /bez marketingového súhlasu/);

    // No decision at all: nothing leaves the site and the order stays open, so
    // accepting the banner on the thank-you page still reports the purchase.
    const undecided = await fire('purchase');
    assert.equal(undecided.purchase.consent, 'none');
    assert.equal(undecided.purchase.sent, false);
    assert.equal(undecided.sent.length, 0);
    assert.match(undecided.purchase.notes.join(' '), /nedal súhlas/);

    const recovered = await fireCs('purchase', 'targeting', '', `&reuse=${undecided.purchase.order}`);
    assert.equal(recovered.purchase.order, undecided.purchase.order);
    assert.equal(recovered.purchase.consent, 'marketing');
    assert.equal(recovered.sent.length, 1, 'the same order is reported once it may be');
  } finally {
    await setConsent('none');
  }
});

test('a buyer who pays but never returns to the site is still reported, from checkout data', async () => {
  const { sent, purchase } = await fire('paid_no_return', '_fbp:fb.1.1700000000000.1234567890,_nwr_id:visitor-abcdef12');
  assert.equal(purchase.scheduled, true, 'queued for half an hour later');
  assert.equal(sent.length, 1);
  const b = sent[0].body;
  assert.equal(b.event_name, 'Purchase');
  assert.equal(b.event_id, `ord-${purchase.order}`, 'same id the thank-you page would have used');
  assert.equal(b.fbp, 'fb.1.1700000000000.1234567890', 'browser id remembered from checkout');
  assert.equal(b.client_ip_address, '203.0.113.9');
  assert.match(b.client_user_agent, /TestSafari/);
  assert.equal(b.user_data.external_id, sha('visitor-abcdef12'));
  assert.equal(b.user_data.em, sha('jan.novak@example.com'));
  assert.ok(b.custom_data.value > 0);
  assert.ok(Math.abs(b.event_time - Date.now() / 1000) < 120, 'timed at the payment');
  assert.equal(purchase.sent, true);
  assert.match(purchase.notes.join(' '), /Po potvrdení platby/);
});

test('when the thank-you page did load, the payment confirmation adds nothing', async () => {
  const { sent, purchase } = await fire('paid_with_return', '_fbp:fb.1.1700000000000.1234567890');
  assert.equal(purchase.scheduled, false);
  assert.equal(sent.length, 0, 'reported once, by the thank-you page');
  assert.equal(purchase.consent, 'marketing');
});

test('back on the thank-you page before the payment was confirmed: reported a minute after it is', async () => {
  const { sent, purchase } = await fire('unpaid_return_then_paid', '_fbp:fb.1.1700000000000.1234567890');
  assert.equal(purchase.scheduled, true);
  assert.ok(purchase.delay <= 60 && purchase.delay > 0, `not half an hour (${purchase.delay} s)`);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.event_name, 'Purchase');
  assert.equal(sent[0].body.browserless, true, 'the page loaded unpaid and reported nothing');
});

test('a failed or unpaid order is not a purchase, however often its thank-you page loads', async () => {
  for (const status of ['failed', 'pending', 'cancelled']) {
    const { sent, purchase } = await fire('purchase', '', `&status=${status}`);
    assert.equal(sent.length, 0, status);
    assert.equal(purchase.sent, false, status);
    assert.equal(purchase.consent, '', `${status}: nothing decided, a later payment still counts`);
  }
});

test('cash on delivery and bank transfer count when placed', async () => {
  const { sent } = await fire('purchase', '', '&status=on-hold');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.event_name, 'Purchase');
});

test('a counted order cancelled later is taken back in GA4, once', async () => {
  const { sent, purchase } = await fire('cancel_after_purchase');
  assert.equal(sent.length, 1);
  const b = sent[0].body;
  assert.equal(b.event_name, 'Refund');
  assert.equal(b.event_id, `cancel-${purchase.order}`);
  assert.equal(b.custom_data.order_id, purchase.order);
  assert.ok(b.custom_data.value > 0);
  assert.equal(b.custom_data.contents, undefined, 'the whole order');
  assert.equal(b.browserless, true);
  const unpaid = await fire('cancel_unpaid');
  assert.equal(unpaid.sent.length, 0, 'never counted, nothing to take back');
  const both = await fire('cancel_after_purchase', '', '&refund_after=1');
  assert.deepEqual(both.sent.map((c) => c.body.event_id), [`cancel-${both.purchase.order}`], 'a refund after the cancellation takes nothing back twice');
});

test('a buyer without consent at checkout is not reported after payment either', async () => {
  await setConsent('cookiescript');
  try {
    const { sent, purchase } = await fire('paid_no_return', '_fbp:fb.1.1700000000000.1234567890');
    assert.equal(sent.length, 0);
    assert.equal(purchase.consent, 'none');
    assert.equal(purchase.sent, false);
    assert.match(purchase.notes.join(' '), /Po potvrdení platby.*nedal súhlas/);
  } finally {
    await setConsent('none');
  }
});

// ------------------------------------------------------ phone and e-mail links

test('phone and e-mail clicks: off by default, opt-in names them for px.js', async () => {
  await setConsent('faz');
  try {
    assert.doesNotMatch(await html('/'), /ContactPhone/, 'nothing unless the site asks');
  } finally {
    await setConsent('none');
  }
  await json('/nwr-test/set.php?consent=faz&contacts=1');
  try {
    const page = await html('/');
    const config = page.match(/<script>(window\.nwrConsent=[^<]*)<\/script>/)[1];
    assert.ok(page.indexOf('ContactPhone') < page.indexOf('/px.js'), 'listening before px.js loads');
    assert.doesNotMatch(config, /gtag\('event'/, 'no Google call of its own: px.js decides under consent');

    // Run the page's own snippet against a stand-in document.
    let onClick = null;
    const doc = { addEventListener: (type, fn, capture) => { if (type === 'click' && capture === true) onClick = fn; } };
    const win = {};
    const start = config.indexOf('(function(w,d){if(!d.addEventListener)return;var last=');
    const snippet = config.slice(start, config.indexOf('})(window,document);', start) + '})(window,document);'.length);
    new Function('window', 'document', snippet)(win, doc);
    assert.ok(onClick, 'capture-phase listener on the document');
    const link = (href) => ({ nodeType: 1, nodeName: 'A', getAttribute: (n) => (n === 'href' ? href : null) });
    const icon = (parent) => ({ nodeType: 1, nodeName: 'svg', getAttribute: () => null, parentNode: parent });
    onClick({ target: link('https://example.test/kontakt') });
    onClick({ target: { nodeType: 1, nodeName: 'DIV', getAttribute: () => null, parentNode: { nodeType: 9, parentNode: null } } });
    onClick({ target: { nodeType: 3, parentNode: icon(link(' TEL:+421 900 000 000')) } });
    onClick({ target: link(' TEL:+421 900 000 000') }); // a double tap is one contact
    onClick({ target: link('mailto:info@example.test') });
    assert.deepEqual(win.nwr.q.map((args) => [...args]), [
      ['track', 'ContactPhone', { content_category: 'phone' }],
      ['track', 'ContactEmail', { content_category: 'email' }],
    ], 'queued for px.js, without the number or the address');
  } finally {
    await setConsent('none');
  }
});

// ---------------------------------------------------------- FAZ Cookie Manager

test('FAZ: the page tells the loader to read FAZ', async () => {
  await setConsent('faz');
  try {
    assert.deepEqual(inline(await html('/'), 'nwrConsent'), { mode: 'faz', prefix: 'cmplz_' });
  } finally {
    await setConsent('none');
  }
});

test('FAZ: marketing goes to Meta, analytics alone only to GA4, no decision nowhere', async () => {
  await setConsent('faz');
  try {
    const both = await fire('purchase', '', '&faz=marketing|analytics');
    assert.equal(both.purchase.consent, 'marketing');
    assert.deepEqual(both.sent[0].body.consent, { marketing: true, statistics: true });

    const statsOnly = await fire('purchase', '', '&faz=analytics');
    assert.equal(statsOnly.purchase.consent, 'statistics');
    assert.deepEqual(statsOnly.sent[0].body.consent, { marketing: false, statistics: true });

    // "performance" is a different FAZ category; it is not GA4's.
    const perf = await fire('purchase', '', '&faz=performance');
    assert.equal(perf.sent.length, 0);

    const undecided = await fire('purchase', '', '&faz=marketing|analytics&faz_undecided=1');
    assert.equal(undecided.purchase.consent, 'none', 'a cookie without a decision does not count');
    assert.equal(undecided.sent.length, 0);

    const none = await fire('purchase');
    assert.equal(none.sent.length, 0);
  } finally {
    await setConsent('none');
  }
});

test('FAZ: a decision under an older policy revision no longer counts', async () => {
  await json('/nwr-test/set.php?consent=faz&rev=2');
  try {
    const old = await fire('purchase', '', '&faz=marketing|analytics');
    assert.equal(old.purchase.consent, 'none');
    assert.equal(old.sent.length, 0);
  } finally {
    await setConsent('none');
  }
});

test('FAZ: without FAZ itself nobody counts as consenting', async () => {
  await json('/nwr-test/set.php?consent=faz&stub=0');
  try {
    const r = await fire('purchase', '', '&faz=marketing|analytics');
    assert.equal(r.purchase.consent, 'none');
    assert.equal(r.sent.length, 0);
  } finally {
    await setConsent('none');
  }
});

// ------------------------------------------------------------- Google tag

test('the Google tag: the page only names it, before px.js, under a denied default', async () => {
  assert.doesNotMatch(await html('/'), /googletagmanager\.com\/gtag|nwrGtag/);
  await json('/nwr-test/set.php?consent=faz&ga4=G-TEST1234');
  try {
    const page = await html('/');
    assert.doesNotMatch(page, /googletagmanager\.com\/gtag/, 'nothing loads from Google before consent');
    const config = page.match(/<script>(window\.nwrConsent=[^<]*)<\/script>/)[1];
    assert.match(config, /window\.nwrGtag="G-TEST1234"/);
    assert.match(config, /gtag\('consent','default',\{[^}]*analytics_storage:'denied'/);
    assert.doesNotMatch(config, /gtag\('config'/, 'config comes from px.js, after consent');
    assert.ok(page.indexOf('nwrGtag') < page.indexOf('/px.js'), 'there before px.js can run');
    assert.doesNotMatch(page, /gtag\('event'/, 'events come from the gateway');

    // The safety default only applies when the consent tool has not set one.
    const stub = config.slice(config.indexOf('window.dataLayer='));
    const run = new Function('window', 'dataLayer', `${stub.replace('window.dataLayer=window.dataLayer||[];', '')} return dataLayer;`);
    const after = run({}, [['consent', 'default', { analytics_storage: 'denied' }]]);
    assert.equal(after.filter((a) => a[0] === 'consent').length, 1, 'the tool\'s own default is kept, not duplicated');
  } finally {
    await setConsent('none');
  }
});

test('the Google tag without px.js: only on a site that does not ask for consent', async () => {
  await json('/nwr-test/set.php?consent=faz&ga4=G-TEST1234&loader=0');
  try {
    assert.doesNotMatch(await html('/'), /googletagmanager\.com\/gtag/, 'nothing could wait for consent');
  } finally {
    await setConsent('none');
  }
  await json('/nwr-test/set.php?consent=none&ga4=G-TEST1234&loader=0');
  try {
    const page = await html('/');
    assert.match(page, /<script async src="https:\/\/www\.googletagmanager\.com\/gtag\/js\?id=G-TEST1234"><\/script>/);
    assert.match(page, /gtag\('config',"G-TEST1234"\)/);
  } finally {
    await setConsent('none');
  }
});

test('refunds give GA4 back item revenue only: shipping alone is none', async () => {
  const { sent } = await fire('refund_shipping');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.custom_data.value, 3.9);
  assert.equal(sent[0].body.custom_data.value_net, 0);
});

test('a cancellation after a partial refund takes back only the rest of the item revenue', async () => {
  const { sent, purchase } = await fire('refund_then_cancel');
  const [refund, cancel] = sent.map((c) => c.body.custom_data);
  assert.equal(sent.length, 2);
  assert.equal(refund.value_net, 24.9);
  assert.equal(cancel.value_net, 87.8 - 24.9, 'together exactly the purchase\'s item revenue');
  assert.equal(Math.round((refund.value + cancel.value) * 100) / 100, purchase.total);
});

test('the order list for the completeness check: signed, paged, no contact data, what the plugin did', async () => {
  const { sent, purchase } = await fire('audit');
  assert.equal(purchase.days, true);
  assert.equal(purchase.scheduled, true, 'repeats every hour');
  assert.ok(sent.length >= 1);
  for (const [i, c] of sent.entries()) {
    assert.match(c.url, /^https:\/\/collector\.test\/r$/);
    assert.equal(c.signature_valid, true);
    assert.equal(c.body.page, i + 1);
    assert.equal(c.body.pages, sent.length);
    assert.ok(c.body.orders.length <= 200);
    assert.ok(c.body.total >= c.body.orders.length);
  }
  const orders = sent.flatMap((c) => c.body.orders);
  const line = (id) => orders.find((o) => o.id === id);
  assert.deepEqual(Object.keys(line(purchase.paid)).sort(), ['bookings', 'consent', 'created', 'ctx', 'currency', 'day', 'expect', 'goods', 'id', 'kind',
    'paid', 'parts', 'ready', 'refunded', 'sent', 'status', 'tender', 'thankyou', 'total', 'via'].sort());
  assert.equal(line(purchase.paid).kind, 'product');
  assert.deepEqual(line(purchase.paid).expect, ['Purchase']);
  assert.deepEqual(line(purchase.paid).parts, { product: line(purchase.paid).total });
  assert.deepEqual(sent[0].body.bookings, [], 'no booking plugin here: an empty list, on the first page');
  assert.match(line(purchase.paid).day, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(line(purchase.paid).ready, true);
  assert.equal(line(purchase.paid).sent, true);
  assert.equal(line(purchase.paid).consent, 'marketing');
  assert.equal(line(purchase.paid).thankyou, true);
  assert.equal(line(purchase.failed).ready, false);
  assert.equal(line(purchase.admin).via, 'admin');
  assert.doesNotMatch(JSON.stringify(orders), /example\.com|Novák|0903|421 ?903/i, 'no contact data'); // not a bare 903: timestamps contain it
  assert.deepEqual(Object.keys(sent[0].body.cron).sort(), ['disabled', 'due', 'oldest'], 'how the scheduler is doing');
  assert.equal(typeof sent[0].body.cron.disabled, 'boolean');
});

test('a payment confirmed before the checkout context is visible still gets its after-payment job', async () => {
  const { purchase, sent } = await fire('paid_ctx_unseen');
  assert.equal(purchase.scheduled, true, 'scheduled on the checkout order even without the context in that copy');
  assert.equal(purchase.sent, true);
  assert.deepEqual(sent.map((c) => c.body.event_name), ['Purchase']);
  assert.equal(purchase.admin_scheduled, false, 'an order the admin made never went through the checkout');
});

test('the hourly list re-queues a paid order whose after-payment job was lost, once', async () => {
  const { purchase } = await fire('heal');
  assert.ok(purchase.queued >= 1);
  assert.equal(purchase.scheduled, true);
  assert.equal(purchase.again, 0, 'a job already waiting is not queued twice');
  assert.equal(purchase.recent, false, 'an order under 45 minutes old still has its own chance');
  assert.equal(purchase.done, false, 'a reported order is not even read');
});

// ---------------------------------------------------------------- bookings, gift cards, subscriptions

const kindOrder = (lines, extra = '', cookies = '') => fire('kind_order', cookies, `&lines=${lines}${extra}`);
const names = (sent) => sent.map((e) => e.body.event_name);

test('a paid booking is a Lead and a Purchase: named after the service, worth what was paid, once each', async () => {
  const { sent, footer, purchase } = await kindOrder('booking');
  assert.deepEqual(names(sent), ['Lead', 'Purchase']);
  const b = sent[0].body;
  assert.equal(b.event_id, `book-${purchase.order}`);
  assert.equal(b.custom_data.content_category, 'booking');
  assert.equal(b.custom_data.content_name, 'Masáž 60 min');
  assert.equal(b.custom_data.value, purchase.total);
  assert.equal(b.custom_data.currency, 'EUR');
  assert.equal(b.custom_data.num_items, 1);
  assert.equal(b.user_data.em, sha('jan.novak@example.com'), 'the buyer is matched like on a purchase');
  assert.doesNotMatch(JSON.stringify(sent), /secret@example\.com|ameliabooking/, 'nothing of the booking plugin’s own data travels');
  // The same booking as a sale: the whole order, its line named after the service.
  const buy = sent[1].body;
  assert.equal(buy.event_id, `ord-${purchase.order}`);
  assert.equal(buy.custom_data.value, purchase.total);
  assert.equal(buy.custom_data.content_category, 'booking', 'a conversion of its own can pick bookings out');
  assert.equal(buy.custom_data.contents[0].item_name, 'Masáž 60 min');
  // The browser halves under the same ids, so Meta keeps one of each.
  const legs = [...footer.matchAll(/window\.nwr\("track","(\w+)",(.*?),\{eventID:(".*?")\}\);<\/script>/g)];
  assert.deepEqual(legs.map((l) => [l[1], JSON.parse(l[3])]), [['Lead', b.event_id], ['Purchase', buy.event_id]]);
  assert.equal(purchase.sent, true);
  assert.match(purchase.notes.join(' '), /Nowera CAPI: Lead \+ Purchase odoslaný do Mety/);
  assert.deepEqual(purchase.line.expect, ['Lead', 'Purchase']);
  assert.equal(purchase.line.kind, 'booking');
  assert.equal(purchase.line.bookings, 1);
  assert.deepEqual(purchase.line.parts, { booking: purchase.total });
});

test('a free booking is a Lead only (nothing was sold); several bookings on one order are one Lead and one Purchase', async () => {
  const free = await kindOrder('booking', '&free=1');
  assert.deepEqual(names(free.sent), ['Lead']);
  assert.equal(free.sent[0].body.custom_data.value, 0);
  assert.equal(free.purchase.total, 0);
  assert.deepEqual(free.purchase.line.expect, ['Lead']);

  const two = await kindOrder('booking,booking2');
  assert.deepEqual(names(two.sent), ['Lead', 'Purchase']);
  assert.equal(two.sent[0].body.custom_data.content_name, 'Masáž 60 min + Konzultácia');
  assert.equal(two.sent[0].body.custom_data.num_items, 2);
  assert.equal(two.sent[0].body.custom_data.value, two.purchase.total);
  assert.equal(two.sent[1].body.custom_data.value, two.purchase.total);
});

test('a booking paid with a gift card: Lead and Purchase worth only the money added on top', async () => {
  const { sent, purchase } = await kindOrder('booking', '&tender=10');
  assert.deepEqual(names(sent), ['Lead', 'Purchase']);
  assert.equal(purchase.total, Math.round((purchase.goods - 10) * 100) / 100);
  assert.equal(sent[0].body.custom_data.value, purchase.total);
  assert.equal(sent[1].body.custom_data.value, purchase.total);
  assert.equal(purchase.line.tender, 10);
  assert.equal(purchase.line.goods, purchase.goods);
});

test('goods and a booking on one order: one Purchase of all of it, and a Lead of the booking', async () => {
  const { sent, purchase } = await kindOrder('booking,product');
  assert.deepEqual(names(sent), ['Lead', 'Purchase']);
  const lead = sent.find((e) => e.body.event_name === 'Lead').body;
  const buy = sent.find((e) => e.body.event_name === 'Purchase').body;
  assert.equal(buy.event_id, `ord-${purchase.order}`);
  assert.deepEqual(buy.custom_data.content_ids, [String(ids.variations[1]), String(ids.simple)], 'the booking is among the purchased items');
  assert.equal(buy.custom_data.num_items, 3);
  assert.equal(buy.custom_data.value, purchase.total);
  assert.ok(lead.custom_data.value > 0 && lead.custom_data.value < purchase.total, 'the Lead is worth the booking alone');
  assert.equal(buy.custom_data.content_category, 'mixed');
  assert.equal(purchase.line.kind, 'mixed');
  assert.deepEqual(purchase.line.expect, ['Lead', 'Purchase']);
});

test('a site that counts bookings as leads only: no Purchase for them, the goods’ share for the rest', async () => {
  const one = await kindOrder('booking', '&leads_only=1');
  assert.deepEqual(names(one.sent), ['Lead']);
  const mixed = await kindOrder('booking,product', '&leads_only=1');
  const lead = mixed.sent.find((e) => e.body.event_name === 'Lead').body;
  const buy = mixed.sent.find((e) => e.body.event_name === 'Purchase').body;
  assert.deepEqual(buy.custom_data.content_ids, [String(ids.simple)]);
  assert.equal(Math.round((lead.custom_data.value + buy.custom_data.value) * 100) / 100, mixed.purchase.total);
});

test('an order that cost nothing is reported to nobody and kept in the order list', async () => {
  const { sent, footer, purchase } = await kindOrder('product', '&free=1');
  assert.equal(sent.length, 0);
  assert.doesNotMatch(footer, /nwr\("track"/);
  assert.equal(purchase.consent, 'ledger');
  assert.equal(purchase.sent, false);
  assert.equal(purchase.notes.filter((n) => /len v evidencii/.test(n)).length, 1, 'said once, however often the page loads');
  assert.deepEqual(purchase.line.expect, []);
  assert.equal(purchase.line.consent, '');
  assert.equal(purchase.line.total, 0);
});

test('goods paid partly with a gift card: the Purchase is the money paid, for Meta and for GA4', async () => {
  const { sent, purchase } = await kindOrder('product', '&tender=20');
  assert.deepEqual(names(sent), ['Purchase']);
  const d = sent[0].body.custom_data;
  assert.equal(d.value, purchase.total);
  assert.equal(d.value, Math.round((purchase.goods - 20) * 100) / 100);
  assert.equal(d.value_net, d.value, 'no VAT in this shop: GA4 gets the same money');
  const items = d.contents.reduce((sum, c) => sum + c.price_net * c.quantity, 0);
  assert.ok(Math.abs(items - d.value_net) < 0.03, 'the items add up to the money paid, not to their shelf prices');
  assert.deepEqual(purchase.line.parts, { product: purchase.total });

  // Paid in full with the card: nothing is left to count.
  const all = await kindOrder('product', `&tender=${purchase.goods}`);
  assert.equal(all.sent.length, 0);
  assert.equal(all.purchase.line.tender, purchase.goods);
});

test('selling a gift card is a Purchase of its own kind', async () => {
  const { sent, purchase } = await kindOrder('giftcard');
  assert.deepEqual(names(sent), ['Purchase']);
  assert.equal(sent[0].body.custom_data.content_category, 'gift_card');
  assert.equal(purchase.line.kind, 'gift_card');
});

test('a new subscription is a Purchase and a Subscribe; its renewal is reported to nobody', async () => {
  const first = await kindOrder('subscription');
  assert.deepEqual(names(first.sent), ['Purchase', 'Subscribe']);
  const sub = first.sent[1].body;
  assert.equal(sub.event_id, `sub-${first.purchase.order}`);
  assert.equal(sub.custom_data.value, 7.5);
  assert.equal(sub.custom_data.content_name, 'Členstvo 1 mesiac');
  assert.equal(first.sent[0].body.custom_data.content_category, 'subscription');
  assert.deepEqual(first.purchase.line.expect, ['Purchase', 'Subscribe']);

  const renewal = await kindOrder('subscription', '&renewal=1');
  assert.equal(renewal.sent.length, 0);
  assert.equal(renewal.purchase.line.kind, 'renewal');
  assert.deepEqual(renewal.purchase.line.expect, []);
  assert.deepEqual(renewal.purchase.line.parts, { subscription: 7.5 }, 'its money is still in the list');
});

test('a booking paid without a return to the site is still a Lead and a Purchase, from checkout data', async () => {
  const { sent, purchase } = await kindOrder('booking', '&noreturn=1');
  assert.deepEqual(names(sent), ['Lead', 'Purchase']);
  assert.equal(sent[0].body.browserless, true);
  assert.equal(purchase.sent, true);
  assert.match(purchase.notes.join(' '), /Po potvrdení platby.*Lead \+ Purchase odoslaný/);
});

test('refunds of a booking take its money back from GA4, as for any purchase; a leads-only booking gives nothing back', async () => {
  for (const then of ['refund', 'cancel']) {
    const { sent, purchase } = await kindOrder('booking', `&then=${then}`);
    assert.deepEqual(names(sent), ['Lead', 'Purchase', 'Refund'], then);
    const back = sent[2].body.custom_data;
    assert.equal(back.value, then === 'refund' ? Math.round((purchase.total / 2) * 100) / 100 : purchase.total);
  }
  // Line by line on a mixed order: the booking's line and the goods' lines each take back their own money.
  const onlyBooking = await kindOrder('booking,product', '&then=refund_booking');
  assert.deepEqual(names(onlyBooking.sent), ['Lead', 'Purchase', 'Refund']);
  assert.equal(onlyBooking.sent[2].body.custom_data.contents.length, 1);
  const onlyGoods = await kindOrder('booking,product', '&then=refund_goods');
  assert.equal(onlyGoods.sent[2].body.custom_data.contents[0].id, String(ids.simple));
  // Part paid with a gift card: the booking's line still takes back its share of the money.
  const card = await kindOrder('booking,product', '&tender=10&then=refund_booking');
  const cardBack = card.sent.find((e) => e.body.event_name === 'Refund');
  assert.ok(cardBack && cardBack.body.custom_data.value > 0, 'a refunded booking is taken back');

  // Bookings as leads only: nothing of a booking was a purchase, so nothing comes back.
  for (const then of ['refund', 'cancel']) {
    const { sent } = await kindOrder('booking', `&leads_only=1&then=${then}`);
    assert.deepEqual(names(sent), ['Lead'], then);
  }
  const twice = await kindOrder('booking,product', '&leads_only=1&then=refund_small,refund_goods');
  const backs = twice.sent.filter((e) => e.body.event_name === 'Refund').map((e) => e.body.custom_data);
  const worth = twice.sent.find((e) => e.body.event_name === 'Purchase').body.custom_data;
  assert.equal(backs.length, 2);
  assert.ok(Math.abs(backs[0].value + backs[1].value - worth.value) < 0.02, 'never more than the purchase was worth');
  const early = await kindOrder('booking', '&leads_only=1&unreported=1&then=refund');
  assert.equal(early.sent.length, 0);
  const earlyGoods = await kindOrder('product', '&unreported=1&then=refund');
  assert.deepEqual(names(earlyGoods.sent), ['Refund']);
});

test('without consent a booking is not reported, and stays open for a later yes', async () => {
  await setConsent('cookiescript');
  try {
    const { sent, purchase } = await kindOrder('booking');
    assert.equal(sent.length, 0);
    assert.equal(purchase.consent, 'none');
    assert.match(purchase.notes.join(' '), /Lead \+ Purchase neodoslaný — návštevník nedal súhlas/);
    assert.deepEqual(purchase.line.expect, ['Lead', 'Purchase']);
  } finally {
    await setConsent('none');
  }
});

test('a thank-you page that never runs WooCommerce’s hook still reports the order, once, with its browser half', async () => {
  const { sent, footer, purchase } = await fire('thankyou_nohook');
  assert.deepEqual(names(sent), ['Purchase']);
  assert.equal(sent[0].body.event_id, `ord-${purchase.order}`);
  assert.equal(sent[0].body.browserless, undefined, 'a page showed it');
  assert.match(footer, new RegExp(`window\\.nwr\\("track","Purchase",.*?\\{eventID:"ord-${purchase.order}"\\}`));
  assert.equal(purchase.thankyou, true);
  assert.equal(purchase.waited, true, 'the payment had scheduled its own report');
  assert.equal(purchase.scheduled, false, 'nothing left for the payment confirmation to do');

  // Another order's key, or none: the page belongs to nobody, nothing is reported.
  const wrong = await fire('thankyou_nohook', '', '&key=wc_order_wrong');
  assert.equal(wrong.sent.length, 0);
  const malformed = await fire('thankyou_nohook', '', '&key[]=x');
  assert.equal(malformed.sent.length, 0, 'an odd key is no key, and no crash');
  // WooCommerce shows a customer's order only to that customer, logged in, and
  // asks for the e-mail on an older guest order: then it is no thank-you page.
  const notTheirs = await fire('thankyou_nohook', '', '&as_customer=1');
  assert.equal(notTheirs.sent.length, 0);
  assert.equal(notTheirs.purchase.thankyou, false);
  const oldGuest = await fire('thankyou_nohook', '', '&old=1');
  assert.equal(oldGuest.sent.length, 0);
  // A theme that does run the hook: reported by it, not twice.
  const both = await fire('thankyou_nohook', '', '&with_hook=1');
  assert.deepEqual(names(both.sent), ['Purchase']);
});

test('taking things out of the cart reports the removed quantity', async () => {
  const { sent } = await fire('remove_from_cart');
  assert.deepEqual(sent.map((c) => [c.body.event_name, c.body.custom_data.contents[0].quantity]), [['RemoveFromCart', 1], ['RemoveFromCart', 2]]);
  assert.equal(sent[1].body.custom_data.value, 49.8);
});

test('the shipping choice goes as AddShippingInfo, before AddPaymentInfo', async () => {
  const { sent } = await fire('shipping_info');
  assert.deepEqual(sent.map((c) => c.body.event_name), ['AddShippingInfo', 'AddPaymentInfo']);
  assert.equal(sent[0].body.custom_data.shipping_tier, 'Kuriér');
  assert.equal(sent[0].body.custom_data.contents.length, 2);
});

test('a new customer account is reported once, as CompleteRegistration with its account', async () => {
  const { sent, purchase } = await fire('register');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.event_name, 'CompleteRegistration');
  assert.equal(sent[0].body.event_id, `reg-${purchase.user}`);
  assert.equal(sent[0].body.user_data.em, sha(purchase.email.toLowerCase()));
  assert.equal(sent[0].body.account_id, sha(`nwr-account|${BASE}/|${purchase.user}`));
});

test('a form counts only as the settings say, as Lead with its kind and contact data', async () => {
  const none = await fire('form', '', '&role=none');
  assert.equal(none.sent.length, 0, 'unclassified forms are no conversion');
  assert.equal(none.purchase.seen['cf7:42'].name, 'Kontakt', 'but listed in the settings to choose from');
  const lead = await fire('form', '', '&role=lead');
  assert.equal(lead.sent.length, 1);
  const b = lead.sent[0].body;
  assert.equal(b.event_name, 'Lead');
  assert.equal(b.custom_data.content_category, 'enquiry');
  assert.equal(b.user_data.em, sha('dopyt@example.com'));
  assert.equal(b.user_data.ph, sha('421903123456'));
  assert.doesNotMatch(JSON.stringify(b), /Dobrý deň/, 'the message itself stays on the site');
  const news = await fire('form', '', '&role=newsletter');
  assert.equal(news.sent[0].body.custom_data.content_category, 'newsletter');
});

test('a Bricksforge Pro Forms submission counts once, keyed by page and element, as the settings say', async () => {
  const none = await fire('bricksforge', '', '&role=none');
  assert.equal(none.sent.length, 0, 'unclassified forms are no conversion');
  assert.deepEqual(Object.keys(none.purchase.seen), [none.purchase.key], 'one form, under its element id, not the loop\'s random one');
  assert.match(none.purchase.key, /^bricksforge:\d+-cnt001$/);
  assert.equal(none.purchase.seen[none.purchase.key].name, 'Kontaktný formulár', 'the element\'s name from the structure panel');

  const lead = await fire('bricksforge', '', '&role=lead');
  assert.equal(lead.sent.length, 1, 'once, though the legacy Bricks hook and after_submit both ran, and after_submit twice');
  const b = lead.sent[0].body;
  assert.equal(b.event_name, 'Lead');
  assert.equal(b.custom_data.content_category, 'enquiry');
  assert.equal(b.custom_data.content_name, 'Kontaktný formulár');
  assert.equal(b.custom_data.form_id, lead.purchase.key);
  assert.equal(b.user_data.em, sha('dopyt@example.com'), 'the e-mail field, not an address in a hidden field before it');
  assert.equal(b.user_data.ph, sha('421903123456'), 'the tel field');
  assert.doesNotMatch(JSON.stringify(b), /Dobrý deň|0911|office@/, 'the message and other fields stay on the site');
  assert.ok(lead.sent[0].signature_valid);

  const news = await fire('bricksforge', '', '&role=newsletter&variant=footer');
  assert.equal(news.sent.length, 1);
  assert.equal(news.purchase.key, 'bricksforge:77-nlf001', 'a footer form is keyed by its template, the same on every page');
  assert.equal(news.sent[0].body.custom_data.content_category, 'newsletter');
  assert.equal(news.sent[0].body.custom_data.content_name, 'Newsletter v pätičke', 'Bricksforge\'s own "Form Title" first');
  assert.equal(news.sent[0].body.user_data.em, sha('news@example.com'), 'a field with a custom ID');

  const failed = await fire('bricksforge', '', '&role=lead&variant=error');
  assert.equal(failed.sent.length, 0, 'an action that reported an error shows the visitor an error: no lead');
});

test('a Bricksforge form is the one Bricksforge itself resolved, and only its e-mail field gives the address', async () => {
  const forged = await fire('bricksforge', '', '&role=lead&variant=forged');
  assert.equal(forged.sent.length, 0, 'the footer newsletter named as fallback does not get the page form\'s submission');
  assert.deepEqual(Object.keys(forged.purchase.seen), [forged.purchase.key], 'recorded as the form that was really sent');
  assert.match(forged.purchase.key, /^bricksforge:\d+-cnt001$/);

  const empty = await fire('bricksforge', '', '&role=lead&variant=emptymail');
  assert.equal(empty.sent.length, 1);
  assert.equal(empty.sent[0].body.user_data.em, undefined, 'an address in the message is not the visitor\'s e-mail');
  assert.equal(empty.sent[0].body.user_data.ph, sha('421903123456'), 'the tel field still counts');
});

test('Bricksforge without Bricks helpers still lists the form under its page; plain Bricks forms keep their own key', async () => {
  const bare = await fire('bricksforge', '', '&role=none&variant=nostub');
  assert.match(bare.purchase.key, /^bricksforge:\d+-cnt001$/);
  assert.deepEqual(Object.keys(bare.purchase.seen), [bare.purchase.key]);
  assert.equal(bare.purchase.seen[bare.purchase.key].name, 'Pro Forms – Detská osuška', 'named after the page it was on');
  const native = await fire('bricksforge', '', '&variant=native');
  assert.deepEqual(Object.keys(native.purchase.seen), ['bricks:brx001'], 'a Bricks form outside Bricksforge still counts as before');
});

test('the cart page describes this visitor\'s cart for ViewCart', async () => {
  const { purchase } = await fire('cart_page');
  assert.equal(purchase.page.type, 'cart');
  assert.equal(purchase.page.data.value, 49.8);
  assert.equal(purchase.page.data.contents[0].quantity, 2);
});

// ------------------------------------------------------------ cookie keeper

test('pages publish where px.js can refresh the identifiers', async () => {
  assert.match(await html('/'), /window\.nwrKeep="[^"]*nowera-capi\\?\/keep\.php"/);
});

test('the cookie keeper writes the visitor\u2019s own identifiers back for 90 days', async () => {
  const ud = encodeURIComponent(JSON.stringify({ em: 'a'.repeat(64) }));
  const res = await fetch(`${BASE}/wp-content/plugins/nowera-capi/keep.php`, {
    headers: { cookie: `_fbp=fb.1.1700000000000.1234567890; _fbc=fb.1.${Date.now() - 30 * 86400_000}.IwAR-abc_1; _nwr_id=visitor-abcdef12; _nwr_ud=${ud}; other=1` },
  });
  assert.equal(res.status, 204);
  assert.match(res.headers.get('cache-control') || '', /no-store/);
  const set = res.headers.getSetCookie();
  assert.deepEqual(set.map((c) => c.split('=')[0]).sort(), ['_fbc', '_fbp', '_nwr_id', '_nwr_ud'], 'nothing else is touched');
  for (const c of set) {
    // The click id lives only as long as Meta accepts it: 90 days from the click.
    if (c.startsWith('_fbc=')) {
      const age = Number(/Max-Age=(\d+)/i.exec(c)[1]);
      assert.ok(age > 59 * 86400 && age <= 60 * 86400, `fbc max-age ${age}`);
    } else assert.match(c, /Max-Age=7776000/i);
    assert.doesNotMatch(c, /HttpOnly/i, 'the pixel and px.js must still read them');
    assert.doesNotMatch(c, /Domain=/i, 'an IP host gets host-only cookies');
  }
  assert.ok(set.find((c) => c.startsWith('_fbp=fb.1.1700000000000.1234567890;')), 'value unchanged');
});

test('the cookie keeper never renews a click id Meta no longer accepts', async () => {
  const res = await fetch(`${BASE}/wp-content/plugins/nowera-capi/keep.php`, {
    headers: { cookie: `_fbc=fb.1.${Date.now() - 100 * 86400_000}.OLD` },
  });
  assert.deepEqual(res.headers.getSetCookie(), [], 'left to lapse; px.js removes it');
});

test('the cookie keeper ignores anything that is not an identifier', async () => {
  const res = await fetch(`${BASE}/wp-content/plugins/nowera-capi/keep.php`, {
    headers: { cookie: '_fbp=%3Cscript%3E; _nwr_id=x; _fbc=fb.1.1.nope nope' },
  });
  assert.equal(res.status, 204);
  assert.deepEqual(res.headers.getSetCookie(), []);
});

// ------------------------------------------------ returning customers

const csCookie = (categories, action = 'accept') =>
  'CookieScriptConsent=' + encodeURIComponent(JSON.stringify({ action, categories: JSON.stringify(categories), key: 'k' }));
const storedCookie = (res) => (res.headers.getSetCookie() || []).find((c) => c.startsWith('_nwr_ud='));
const storedFrom = (res) => {
  const c = storedCookie(res);
  return c ? JSON.parse(decodeURIComponent(c.split(';')[0].slice('_nwr_ud='.length))) : null;
};

test('the thank-you page of a fresh order stores the buyer, hashed, for later visits', async () => {
  const { received_url: url } = await fire('order_url');
  const res = await fetch(url, { redirect: 'manual' });
  const ud = storedFrom(res);
  assert.ok(ud, `cookie set on ${url}`);
  assert.equal(ud.em, sha('jan.novak@example.com'));
  assert.equal(ud.ph, sha('421903123456'));
  assert.equal(ud.ct, sha('banskábystrica'));
  assert.equal(ud.external_id, undefined, 'the visitor id stays the only external_id');
  assert.ok(Object.values(ud).every((v) => /^[a-f0-9]{64}$/.test(v)), 'nothing in plaintext');
  const raw = storedCookie(res);
  assert.match(raw, /Max-Age=7776000/i, '90 days');
  assert.doesNotMatch(raw, /HttpOnly/i, 'px.js has to read it');
  assert.match(res.headers.get('cache-control') || '', /no-cache|no-store/, 'never page-cached');
});

test('a wrong order key or an old order stores nothing', async () => {
  const { received_url: url } = await fire('order_url');
  const forged = await fetch(url.replace(/key=[^&]+/, 'key=wc_order_forged'), { redirect: 'manual' });
  assert.equal(storedCookie(forged), undefined);

  const { received_url: old } = await fire('order_url_old');
  assert.equal(storedCookie(await fetch(old, { redirect: 'manual' })), undefined);
});

test('without marketing consent the thank-you page stores nothing', async () => {
  const { received_url: url } = await fire('order_url');
  await setConsent('cookiescript');
  try {
    const stats = await fetch(url, { redirect: 'manual', headers: { cookie: csCookie(['strict', 'performance']) } });
    assert.equal(storedCookie(stats), undefined);
    const undecided = await fetch(url, { redirect: 'manual' });
    assert.equal(storedCookie(undecided), undefined);
    const yes = await fetch(url, { redirect: 'manual', headers: { cookie: csCookie(['strict', 'targeting']) } });
    assert.ok(storedCookie(yes), 'stored once targeting is accepted');
  } finally {
    await setConsent('none');
  }
});

test('a login stores the account billing identity', async () => {
  const res = await fetch(`${BASE}/nwr-test/fire.php?event=login`);
  const ud = storedFrom(res);
  assert.ok(ud, 'cookie set on login');
  assert.equal(ud.em, sha('fakturacia@example.com'), 'billing email wins over the account email');
  assert.equal(ud.ph, sha('421903123456'), 'national number, shop country SK');
  assert.equal(ud.fn, sha('ján'));
});

test('phone numbers get the country code Meta matches them by', async () => {
  const cases = [
    ['0905 123 456', 'SK', '421905123456'],
    ['905123456', 'SK', '421905123456'],
    ['421905123456', 'SK', '421905123456'],
    ['+421 0905 123 456', 'SK', '421905123456'],
    ['00420 603 123 456', 'SK', '420603123456'],
    ['603 123 456', 'CZ', '420603123456'],
    ['06 30 123 4567', 'HU', '36301234567'],
    ['0905 123 456', null, '421905123456'],
  ];
  const got = await json(`/nwr-test/phones.php?cases=${encodeURIComponent(JSON.stringify(cases))}`);
  assert.deepEqual(got, cases.map((c) => c[2]), 'no country: the shop country (SK) is assumed');
});

test('a signed-in customer: server events add the billing phone and address', async () => {
  const { sent } = await fire('add_to_cart', '', '&as_user=1');
  const u = sent[0].body.user_data;
  assert.equal(u.em, sha('zakaznik@example.com'), 'the account e-mail wins');
  assert.equal(u.ph, sha('421903123456'));
  assert.equal(u.ct, sha('žilina'));
  assert.equal(u.zp, sha('01001'));
  assert.equal(u.external_id, sha(String(ids.user)));
});

test('a returning guest: server events carry the stored identity, only with marketing consent', async () => {
  const ud = JSON.stringify({ em: sha('stored@example.com'), ph: sha('421900000000'), junk: sha('x'), fn: 'plain' });
  const { sent } = await fire('add_to_cart', '', `&ud=${encodeURIComponent(ud)}`);
  const u = sent[0].body.user_data;
  assert.equal(u.em, sha('stored@example.com'));
  assert.equal(u.ph, sha('421900000000'));
  assert.equal(u.junk, undefined);
  assert.equal(u.fn, undefined, 'a non-hash value in the cookie is ignored');

  await setConsent('cookiescript');
  try {
    const { sent: stats } = await fire('add_to_cart', '', `&cs=performance&ud=${encodeURIComponent(ud)}`);
    assert.equal(stats[0].body.user_data.em, undefined);
  } finally {
    await setConsent('none');
  }
});

// ------------------------------------------------------------- consent

test('with Complianz and no decision yet nothing leaves the site', async () => {
  await setConsent('complianz');
  try {
    for (const ev of ['add_to_cart', 'checkout', 'payment_info', 'purchase']) {
      const { sent } = await fire(ev, '_fbp:fb.1.1.2');
      assert.equal(sent.length, 0, `${ev} must not be sent without consent`);
    }
  } finally {
    await setConsent('none');
  }
});

test('statistics-only consent sends the event without contact details or marketing ids', async () => {
  await setConsent('complianz');
  try {
    const { sent } = await fire('purchase', 'cmplz_statistics:allow,_fbp:fb.1.1.2,_fbc:fb.1.1.abc');
    assert.equal(sent.length, 1);
    const b = sent[0].body;
    assert.deepEqual(b.consent, { marketing: false, statistics: true });
    assert.equal(b.fbp, null);
    assert.equal(b.fbc, null);
    assert.deepEqual(Object.keys(b.user_data), ['country'], 'only the country survives');
    assert.equal(sent[0].signature_valid, true);
  } finally {
    await setConsent('none');
  }
});

test('full consent sends everything, marked as consented', async () => {
  await setConsent('complianz');
  try {
    const { sent } = await fire('purchase', 'cmplz_marketing:allow,cmplz_statistics:allow,_fbp:fb.1.1.2');
    const b = sent[0].body;
    assert.deepEqual(b.consent, { marketing: true, statistics: true });
    assert.equal(b.fbp, 'fb.1.1.2');
    assert.equal(b.user_data.em, sha('jan.novak@example.com'));
  } finally {
    await setConsent('none');
  }
});

test('a denied marketing cookie is not mistaken for consent', async () => {
  await setConsent('complianz');
  try {
    const { sent } = await fire('add_to_cart', 'cmplz_marketing:deny,cmplz_statistics:deny');
    assert.equal(sent.length, 0);
  } finally {
    await setConsent('none');
  }
});

test('another consent tool works through its own cookie prefix', async () => {
  await setConsent('custom');
  try {
    const { sent } = await fire('add_to_cart', 'my_marketing:allow');
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].body.consent, { marketing: true, statistics: false });
    const none = await fire('add_to_cart', 'cmplz_marketing:allow');
    assert.equal(none.sent.length, 0, 'the Complianz cookie means nothing when another prefix is configured');
  } finally {
    await setConsent('none');
  }
});

// --------------------------------------------------------- CookieScript

test('CookieScript: the page tells the loader to read CookieScript', async () => {
  await setConsent('cookiescript');
  try {
    assert.equal(inline(await html('/'), 'nwrConsent').mode, 'cookiescript');
  } finally {
    await setConsent('none');
  }
});

test('CookieScript: no decision and a rejection both send nothing', async () => {
  await setConsent('cookiescript');
  try {
    for (const ev of ['add_to_cart', 'checkout', 'payment_info', 'purchase']) {
      assert.equal((await fire(ev, '_fbp:fb.1.1.2')).sent.length, 0, `${ev} without a decision`);
      assert.equal((await fireCs(ev, 'reject', '_fbp:fb.1.1.2')).sent.length, 0, `${ev} after reject`);
    }
  } finally {
    await setConsent('none');
  }
});

test('CookieScript: targeting + performance sends everything', async () => {
  await setConsent('cookiescript');
  try {
    const { sent } = await fireCs('purchase', 'targeting|performance', '_fbp:fb.1.1.2');
    assert.equal(sent.length, 1);
    const b = sent[0].body;
    assert.deepEqual(b.consent, { marketing: true, statistics: true });
    assert.equal(b.fbp, 'fb.1.1.2');
    assert.equal(b.user_data.em, sha('jan.novak@example.com'));
    assert.equal(sent[0].signature_valid, true);
  } finally {
    await setConsent('none');
  }
});

test('CookieScript: performance only reaches GA4 without contact details', async () => {
  await setConsent('cookiescript');
  try {
    const { sent } = await fireCs('purchase', 'performance', '_fbp:fb.1.1.2');
    const b = sent[0].body;
    assert.deepEqual(b.consent, { marketing: false, statistics: true });
    assert.equal(b.fbp, null);
    assert.deepEqual(Object.keys(b.user_data), ['country']);
  } finally {
    await setConsent('none');
  }
});

test('CookieScript: targeting only still reaches Meta', async () => {
  await setConsent('cookiescript');
  try {
    const { sent } = await fireCs('add_to_cart', 'targeting');
    assert.deepEqual(sent[0].body.consent, { marketing: true, statistics: false });
  } finally {
    await setConsent('none');
  }
});

test('CookieScript: a malformed cookie is treated as no consent, not a crash', async () => {
  await setConsent('cookiescript');
  try {
    for (const raw of ['{not json', '{"categories":"not json"}', '{"categories":42}', '"just a string"']) {
      const { sent } = await fire('add_to_cart', '', `&cs_raw=${encodeURIComponent(raw)}`);
      assert.equal(sent.length, 0, `cookie ${raw}`);
    }
  } finally {
    await setConsent('none');
  }
});

test('CookieScript: a Complianz cookie means nothing in CookieScript mode', async () => {
  await setConsent('cookiescript');
  try {
    const { sent } = await fire('add_to_cart', 'cmplz_marketing:allow,cmplz_statistics:allow');
    assert.equal(sent.length, 0);
  } finally {
    await setConsent('none');
  }
});

// ------------------------------------------------------------- plugin 1.0

test('events leave only after the page, not while it is being built', async () => {
  const { sent, purchase } = await fire('queued');
  assert.equal(purchase.before_flush, 0);
  assert.equal(sent.length, 1, 'delivered at the end of the request');
});

test('InitiateCheckout once per cart: reloading the checkout sends nothing new', async () => {
  const { sent, footer } = await fire('checkout_twice');
  assert.equal(sent.length, 1);
  assert.equal([...footer.matchAll(/"InitiateCheckout"/g)].length, 1);
});

test('an AJAX add to cart hands its id to the browser in the cart fragments', async () => {
  const { sent, purchase } = await fire('atc_ajax');
  assert.equal(sent.length, 1);
  assert.equal(typeof purchase.fragment, 'string', 'themes expect every fragment to be a string');
  const leg = JSON.parse(purchase.fragment);
  assert.equal(leg.event_id, sent[0].body.event_id, 'one id, so Meta counts one add to cart');
  assert.deepEqual(leg.data, sent[0].body.custom_data);
  assert.equal(purchase.pending, null, 'nothing left waiting for a next page');
});

test('a plain add-to-cart post shows the browser leg on the next page, which is not cached', async () => {
  const { sent, footer, purchase } = await fire('atc_form');
  const legs = [...footer.matchAll(/window\.nwr\("track","AddToCart",(.*?),\{eventID:(".*?")\}\);<\/script>/g)];
  assert.equal(legs.length, 1);
  assert.equal(JSON.parse(legs[0][2]), sent[0].body.event_id);
  assert.equal(purchase.nocache, true);
  assert.equal(purchase.left, null, 'shown once');
});

// A real Store API add to cart, as block buttons and custom buy boxes make it:
// no fragments, so px.js asks ?wc-ajax=nwr_legs for the browser leg.
async function storeApiAdd(cookie = '') {
  const res = await fetch(`${BASE}/?rest_route=/wc/store/v1/cart/add-item`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: JSON.stringify({ id: ids.simple, quantity: 2 }),
  });
  const jar = new Map(cookie.split('; ').filter(Boolean).map((c) => c.split(/=(.*)/s).slice(0, 2)));
  for (const c of res.headers.getSetCookie()) {
    const [pair] = c.split(';');
    const [k, v] = pair.split(/=(.*)/s);
    jar.set(k, v);
  }
  return { res, body: await res.json(), cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') };
}
const legs = (cookie, opts = {}) => fetch(`${BASE}/?wc-ajax=nwr_legs`, { method: 'POST', ...opts, headers: { cookie, ...(opts.headers || {}) } });
async function serverAtc(count = 1) {
  let sent = [];
  for (let i = 0; i < 80 && sent.length < count; i++) {
    if (i) await new Promise((r) => setTimeout(r, 250)); // sent after the response, by a worker that may be cold
    sent = (await json('/nwr-test/http.php')).sent.filter((s) => s.body?.event_name === 'AddToCart');
  }
  return sent;
}

test('a Store API add to cart hands px.js the browser leg under the server id, once', async (t) => {
  await setConsent('none');
  await json('/nwr-test/http.php?capture=1');
  t.after(() => json('/nwr-test/http.php?capture=0'));

  const page = await html('/');
  assert.match(page, /window\.nwrLegs="[^"]*\?wc-ajax=nwr_legs"/, 'the page tells px.js where to ask');

  const add = await storeApiAdd();
  assert.equal(add.res.status, 201, JSON.stringify(add.body).slice(0, 300));
  assert.equal(add.body.items_count, 2);
  const sent = await serverAtc();
  assert.equal(sent.length, 1, 'the server leg went out');
  const eventId = sent[0].body.event_id;

  // Nothing for a GET (prefetchers, caches) or for another site's page.
  const get = await fetch(`${BASE}/?wc-ajax=nwr_legs`, { headers: { cookie: add.cookie } });
  assert.deepEqual((await get.json()).legs, []);
  const foreign = await legs(add.cookie, { headers: { 'Sec-Fetch-Site': 'cross-site' } });
  assert.deepEqual((await foreign.json()).legs, []);
  assert.deepEqual((await (await legs('')).json()).legs, [], 'another visitor gets nothing');

  const res = await legs(add.cookie);
  assert.match(res.headers.get('cache-control') || '', /no-store|no-cache/, 'never cached');
  const body = await res.json();
  assert.equal(body.legs.length, 1);
  assert.equal(body.legs[0].event, 'AddToCart');
  assert.equal(body.legs[0].event_id, eventId, 'one id with the server leg, so Meta counts one');
  assert.deepEqual(body.legs[0].data, sent[0].body.custom_data);
  assert.equal(body.legs[0].data.value, 49.8);

  assert.deepEqual((await (await legs(add.cookie)).json()).legs, [], 'handed out once');
  const later = await html('/', add.cookie);
  assert.doesNotMatch(later, /window\.nwr\("track","AddToCart"/, 'and not again on the next page');
});

test('a Store API add to cart px.js never asked about shows on the next page instead', async (t) => {
  await setConsent('none');
  await json('/nwr-test/http.php?capture=1');
  t.after(() => json('/nwr-test/http.php?capture=0'));

  const add = await storeApiAdd();
  assert.equal(add.res.status, 201);
  const [sent] = await serverAtc();
  const page = await html('/', add.cookie);
  const shown = [...page.matchAll(/window\.nwr\("track","AddToCart",(.*?),\{eventID:(".*?")\}\);<\/script>/g)];
  assert.equal(shown.length, 1);
  assert.equal(JSON.parse(shown[0][2]), sent.body.event_id);
  assert.deepEqual((await (await legs(add.cookie)).json()).legs, [], 'shown once');
});

test('adding a product already in the cart through the Store API is an add to cart too; raising it on the cart page is not', async (t) => {
  await setConsent('none');
  await json('/nwr-test/http.php?capture=1');
  t.after(() => json('/nwr-test/http.php?capture=0'));

  const first = await storeApiAdd();
  assert.equal(first.res.status, 201);
  await serverAtc(1);
  // Again, the way atrium-studio.sk's buy box does it: one add-item inside a batch.
  const again = await fetch(`${BASE}/?rest_route=/wc/store/v1/batch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', cookie: first.cookie },
    body: JSON.stringify({ requests: [{ method: 'POST', path: '/wc/store/v1/cart/add-item', body: { id: ids.simple, quantity: 1 } }] }),
  });
  const batch = await again.json();
  assert.equal(batch.responses[0].status, 201);
  assert.equal(batch.responses[0].body.items_count, 3);
  const sent = await serverAtc(2);
  assert.equal(sent.length, 2, 'the second add reached the server too');
  assert.equal(sent[1].body.custom_data.value, 24.9, 'worth what was added, not the whole line');
  assert.equal(sent[1].body.custom_data.contents[0].quantity, 1);

  const key = batch.responses[0].body.items[0].key;
  const update = await fetch(`${BASE}/?rest_route=/wc/store/v1/cart/update-item`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', cookie: first.cookie },
    body: JSON.stringify({ key, quantity: 5 }),
  });
  assert.equal((await update.json()).items_count, 5);
  await new Promise((r) => setTimeout(r, 3000)); // what it would send goes after the response
  const after = (await json('/nwr-test/http.php')).sent.filter((s) => s.body?.event_name === 'AddToCart');
  assert.equal(after.length, 2, 'a quantity raised on the cart page is no add to cart');

  const handed = (await (await legs(first.cookie)).json()).legs;
  assert.deepEqual(handed.map((l) => l.event_id), sent.map((s) => s.body.event_id), 'both browser legs, under the server ids');
});

test('picking up the legs never puts back a cart that changed meanwhile', async (t) => {
  await setConsent('none');
  await json('/nwr-test/http.php?capture=1&slow=1');
  t.after(() => json('/nwr-test/http.php?capture=0&slow=0'));

  const first = await storeApiAdd();
  const pickup = legs(first.cookie).then((r) => r.json()); // reads the session, then waits 2 s
  await new Promise((r) => setTimeout(r, 600));
  const second = await storeApiAdd(first.cookie);
  assert.equal(second.body.items_count, 4);
  const picked = (await pickup).legs;

  const cart = await (await fetch(`${BASE}/?rest_route=/wc/store/v1/cart`, { headers: { cookie: second.cookie } })).json();
  assert.equal(cart.items_count, 4, 'the second add survives the pickup');
  await json('/nwr-test/http.php?slow=0');
  const rest = (await (await legs(second.cookie)).json()).legs;
  const sentIds = (await serverAtc(2)).map((s) => s.body.event_id).sort();
  assert.equal(sentIds.length, 2);
  assert.deepEqual([...picked, ...rest].map((l) => l.event_id).sort(), sentIds, 'both legs, each once');
});

test('a gateway outage pauses sending, and the purchase is retried from the order', async () => {
  const { sent, purchase } = await fire('purchase_gateway_down');
  assert.equal(purchase.attempts, 1, 'after the first timeout the next event is not even tried');
  assert.equal(purchase.paused, true);
  assert.equal(purchase.sent, false, 'the order no longer claims it was sent');
  assert.equal(purchase.retry, 1);
  assert.equal(purchase.scheduled, true);
  assert.equal(purchase.status.failing, true);
  assert.match(purchase.status.error, /timed out/);
  assert.match(purchase.notes.join(' '), /skúsi sa znova o 2 min/);
  assert.equal(purchase.queued, 1, 'the AddToCart that met the outage waits in Action Scheduler');
  assert.deepEqual(sent.map((c) => c.body.event_name).sort(), ['AddToCart', 'Purchase'], 'the retries delivered both');
  assert.equal(sent.find((c) => c.body.event_name === 'Purchase').body.event_id, `ord-${purchase.order}`);
  assert.ok(sent.every((c) => c.signature_valid), 'signed afresh, so the gateway takes them');
  assert.equal(purchase.sent_after, true);
});

test('the settings page never prints the key, and takes a pairing code', async () => {
  const s = await json('/nwr-test/settings-page.php');
  assert.equal(s.key_in_page, false);
  assert.equal(s.has_pairing_input, true);
  assert.equal(s.has_test_button, true);
  assert.deepEqual(s.paired, { host: 't.novy-klient.sk', key: true });
  assert.equal(s.bad_pairing.key_kept, true);
  assert.match(s.bad_pairing.error, /Párovací kód/);
  assert.equal(s.blank_key_kept, true, 'an empty key field keeps the stored key');
  assert.equal(s.host_cleaned, 'collector.test');
  assert.equal(s.has_faz, true);
  assert.equal(s.faz_mode, 'faz');
  assert.equal(s.has_ga4_input, true);
  assert.equal(s.ga4_ok, 'G-ABC1234');
  assert.equal(s.ga4_bad, '', 'anything but a measurement id is dropped');
});

test('the cookie prefix field shows only for the consent modes that read it, and is still sent', async () => {
  const { prefix_row: rows } = await json('/nwr-test/settings-page.php');
  for (const mode of ['none', 'faz', 'cookiescript']) assert.equal(rows[mode].hidden, true, `${mode} ignores the prefix`);
  for (const mode of ['complianz', 'custom']) assert.equal(rows[mode].hidden, false, `${mode} reads it`);
  for (const mode of Object.keys(rows)) assert.equal(rows[mode].input, true, `${mode}: the stored prefix stays in the form`);
});

test('catalog setting: only the site\'s public custom types, each with a Meta content_type', async () => {
  const s = await json('/nwr-test/settings-page.php');
  assert.ok(s.cpt_offered.includes('nwr_listing') && s.cpt_offered.includes('nwr_project'));
  for (const type of ['post', 'page', 'attachment', 'product', 'nwr_internal']) {
    assert.ok(!s.cpt_offered.includes(type), `${type} is not offered`);
  }
  assert.deepEqual(s.cpt_saved, { nwr_listing: 'home_listing' }, 'saved through the sanitizer: no built-in type, no unknown content_type');
  assert.equal(s.cpt_saved_key_kept, true);
  assert.equal(s.cpt_selected, true, 'the saved choice shows as selected');
  assert.deepEqual(s.cpt_clean, { nwr_listing: 'home_listing', nwr_project: 'vehicle' });
  assert.deepEqual(s.cpt_bad_value, []);
  assert.deepEqual(s.cpt_not_array, []);
  assert.deepEqual(s.cpt_default, [], 'nothing is measured until chosen');
});

test('the visitor address comes from Cloudflare or a local proxy only', async () => {
  const r = await json('/nwr-test/misc.php');
  assert.equal(r.via_cloudflare, '2a02:ab88:1:2::3');
  assert.equal(r.forged_direct, '198.51.100.7', 'a header typed by the sender is ignored');
  assert.equal(r.local_proxy, '203.0.113.5');
  assert.equal(r.already_resolved, '203.0.113.8');
});

test('WooCommerce sees the plugin as compatible with HPOS and the block checkout', async () => {
  const r = await json('/nwr-test/misc.php');
  assert.deepEqual(r.compat, { custom_order_tables: true, cart_checkout_blocks: true });
});

test('an update installs only with a valid signature from the release key', async (t) => {
  const { readFileSync, existsSync } = await import('node:fs');
  const dir = new URL('../../releases/', import.meta.url);
  if (!existsSync(new URL('latest.json', dir))) return t.skip('no release built yet (scripts/release-plugin.mjs)');
  const latest = JSON.parse(readFileSync(new URL('latest.json', dir), 'utf8'));
  const zip = readFileSync(new URL(latest.file, dir));
  const res = await fetch(`${BASE}/nwr-test/release.php`, {
    method: 'POST',
    body: JSON.stringify({ zip: zip.toString('base64'), signature: latest.signature, sha256: latest.sha256, version: '9.9.9' }),
  });
  const r = JSON.parse(await res.text());
  assert.equal(r.valid, true);
  assert.equal(r.tampered, false);
  assert.equal(r.wrong_sha, false);
  assert.equal(r.garbage_sig, false);
  assert.equal(r.update.version, '9.9.9');
  assert.equal(r.update.package, 'https://collector.test/wp/nowera-capi/nowera-capi-9.9.9.zip');
  assert.equal(r.foreign, null, 'a package on another host is ignored');
  assert.equal(r.auto_off, false);
  assert.equal(r.auto_on, true);
  assert.equal(r.update_uri, 'https://signals.nwra.sk/wp/nowera-capi');
});

// ------------------------------------------------------------- plugin 1.0.1

test('a partial refund goes from the server with the refunded items, marked as never seen by a browser', async () => {
  const { sent, purchase } = await fire('refund_partial');
  const refunds = sent.filter((e) => e.body.event_name === 'Refund');
  assert.equal(refunds.length, 1);
  const b = refunds[0].body;
  assert.equal(b.browserless, true);
  assert.match(b.event_id, /^refund-\d+$/);
  assert.equal(b.custom_data.order_id, purchase.order, 'GA4 matches it to the purchase by this id');
  assert.equal(b.custom_data.contents.length, 1);
  assert.equal(b.custom_data.contents[0].quantity, 1);
  assert.ok(b.custom_data.value > 0 && b.custom_data.value < purchase.total);
  assert.equal(Object.keys(b.user_data).length, 0, 'no contact details: GA4 needs none');
  assert.equal(refunds[0].signature_valid, true);
});

test('a full refund reports the whole order', async () => {
  const { sent, purchase } = await fire('refund_full', '', '&reported=1');
  const refunds = sent.filter((e) => e.body.event_name === 'Refund');
  assert.equal(refunds.length, 1);
  assert.equal(refunds[0].body.custom_data.value, purchase.total);
});

test('a full refund before the purchase was reported sends nothing: no Purchase will ever follow it', async () => {
  const { sent } = await fire('refund_full');
  assert.deepEqual(sent.map((e) => e.body.event_name), [], 'GA4 would hold a refund it cannot match');
});

test('no refund for a buyer who allowed no statistics: GA4 never counted the purchase', async () => {
  await setConsent('cookiescript');
  try {
    const { sent } = await fireCs('refund_partial', 'targeting');
    assert.equal(sent.filter((e) => e.body.event_name === 'Refund').length, 0);
  } finally {
    await setConsent('none');
  }
});

// consent_refund: CookieScript categories at checkout and on the thank-you page,
// then a refund or a cancellation; returns the consent of each Refund sent.
const consentRefund = async (opts) => {
  const q = Object.entries(opts).map(([k, v]) => `&${k}=${encodeURIComponent(v)}`).join('');
  const r = await json(`/nwr-test/fire.php?event=consent_refund${q}`);
  return { ...r, refunds: r.sent.filter((e) => e.body.event_name === 'Refund').map((e) => e.body.consent) };
};

test('a refund or cancellation goes to GA4 only for a purchase it counted, under the consent that purchase went with', async () => {
  await setConsent('cookiescript');
  try {
    const both = { marketing: true, statistics: true };
    for (const then of ['refund', 'cancel']) {
      // Statistics refused: Meta got the Purchase, GA4 did not. Nothing to take back.
      const meta = await consentRefund({ at_checkout: 'targeting', then });
      assert.equal(meta.purchase.consent, 'marketing');
      assert.deepEqual(meta.purchase.reported, [{ marketing: true, statistics: false }]);
      assert.deepEqual(meta.refunds, [], `${then}: no GA4 refund claiming a statistics consent the buyer refused`);
      assert.deepEqual(meta.purchase.sent_consent, { marketing: true, statistics: false }, 'written down with the Purchase');
      // Both allowed: taken back with both.
      assert.deepEqual((await consentRefund({ at_checkout: 'targeting|performance', then })).refunds, [both], then);
      // Statistics only: taken back without claiming marketing.
      const stats = await consentRefund({ at_checkout: 'performance', then });
      assert.equal(stats.purchase.consent, 'statistics');
      assert.deepEqual(stats.refunds, [{ marketing: false, statistics: true }], then);
    }
    // The consent the Purchase went with counts, not the one recorded at checkout.
    const withdrawn = await consentRefund({ at_checkout: 'targeting|performance', at_thankyou: 'targeting' });
    assert.deepEqual(withdrawn.purchase.reported, [{ marketing: true, statistics: false }]);
    assert.deepEqual(withdrawn.refunds, [], 'statistics refused by the time the purchase was reported');
    const granted = await consentRefund({ at_checkout: 'targeting', at_thankyou: 'targeting|performance' });
    assert.deepEqual(granted.refunds, [both], 'statistics allowed on the thank-you page, which reported it');
    // Paid without a return: reported with the checkout's consent, taken back the same way.
    assert.deepEqual((await consentRefund({ at_checkout: 'targeting', noreturn: 1 })).refunds, []);
    const paid = await consentRefund({ at_checkout: 'performance', noreturn: 1 });
    assert.equal(paid.purchase.sent, true);
    assert.deepEqual(paid.refunds, [{ marketing: false, statistics: true }]);
    // The thank-you page found no consent, so nothing was reported: GA4 holds no purchase,
    // whatever the checkout allowed.
    const refused = await consentRefund({ at_checkout: 'targeting|performance', at_thankyou: 'reject' });
    assert.equal(refused.purchase.consent, 'none');
    assert.equal(refused.purchase.sent, false);
    assert.deepEqual(refused.refunds, []);
  } finally {
    await setConsent('none');
  }
});

test('an order an older plugin reported is taken back only where its outcome proves statistics consent', async () => {
  await setConsent('cookiescript');
  try {
    for (const then of ['refund', 'cancel']) {
      // Outcome 'statistics': the Purchase went with statistics and without marketing.
      const stats = await consentRefund({ at_checkout: 'performance', legacy: 'statistics', then });
      assert.deepEqual(stats.refunds, [{ marketing: false, statistics: true }], then);
      // Outcome 'marketing' says nothing about statistics, and the checkout's record cannot
      // tell: the thank-you page that reported it may have had other consent.
      const meta = await consentRefund({ at_checkout: 'targeting|performance', legacy: 'marketing', then });
      assert.deepEqual(meta.refunds, [], `${then}: statistics at checkout is no proof GA4 got the purchase`);
      // Reported before any consent was written down: nothing goes.
      assert.deepEqual((await consentRefund({ at_checkout: 'targeting|performance', legacy: '-', then })).refunds, [], then);
    }
  } finally {
    await setConsent('none');
  }
});

test('a retry after one of the order\'s events failed does not forget that GA4 got the purchase with statistics consent', async () => {
  await setConsent('cookiescript');
  try {
    // Checkout with marketing only; the thank-you page with both reports Purchase and
    // Subscribe, the gateway refuses the Subscribe, and the retry goes with the checkout's consent.
    for (const then of ['refund', 'cancel']) {
      const r = await consentRefund({ at_checkout: 'targeting', at_thankyou: 'targeting|performance', subscription: 1, fail_event: 'Subscribe', then });
      assert.equal(r.purchase.retry, 1, 'the refused Subscribe scheduled a retry');
      assert.deepEqual(r.purchase.reported, [{ marketing: true, statistics: true }, { marketing: true, statistics: false }]);
      assert.equal(r.purchase.sent, true);
      assert.deepEqual(r.purchase.sent_consent, { marketing: true, statistics: true }, 'never downgraded');
      assert.deepEqual(r.refunds, [{ marketing: true, statistics: true }], then);
      // Statistics only on the thank-you page: GA4 counted the first copy without ad consent,
      // and the retry's marketing consent (for Meta) does not change that.
      const ga4 = await consentRefund({ at_checkout: 'targeting', at_thankyou: 'performance', subscription: 1, fail_event: 'Subscribe', then });
      assert.deepEqual(ga4.purchase.reported, [{ marketing: false, statistics: true }, { marketing: true, statistics: false }]);
      assert.deepEqual(ga4.purchase.sent_consent, { marketing: false, statistics: true }, 'the first consent GA4 counted it under');
      assert.deepEqual(ga4.refunds, [{ marketing: false, statistics: true }], `${then}: no ad consent the purchase never carried`);
    }
  } finally {
    await setConsent('none');
  }
});

test('refunded in full or cancelled while that retry is due: taken back once, and the retry reports nothing more', async () => {
  await setConsent('cookiescript');
  try {
    for (const then of ['refund_full', 'cancel']) {
      // The thank-you page's consent (statistics only), not the checkout's (marketing only).
      const r = await consentRefund({ at_checkout: 'targeting', at_thankyou: 'performance', subscription: 1, fail_event: 'Subscribe', retry_last: 1, then });
      assert.deepEqual(r.purchase.reported, [{ marketing: false, statistics: true }], 'the Purchase reached the gateway');
      assert.equal(r.purchase.retry, 1, 'the refused Subscribe scheduled a retry');
      assert.equal(r.purchase.status, then === 'cancel' ? 'cancelled' : 'refunded');
      assert.deepEqual(r.sent.map((e) => e.body.event_name), ['Refund'], `${then}: one Refund, and no second Purchase from the retry`);
      assert.deepEqual(r.refunds, [{ marketing: false, statistics: true }], then);
      assert.ok(r.sent[0].body.custom_data.value > 0, then);
    }
  } finally {
    await setConsent('none');
  }
});

test('only a purchase whose thank-you page never loaded is marked as browserless', async () => {
  const noReturn = await fire('paid_no_return', '_fbp:fb.1.1700000000000.1234567890');
  assert.equal(noReturn.sent[0].body.browserless, true, 'nothing in the browser reported it');
  const thankYou = await fire('purchase');
  assert.equal(thankYou.sent[0].body.browserless, undefined, 'the page loaded, its own tags reported it');
  const retried = await fire('purchase_gateway_down');
  assert.equal(retried.sent[0].body.browserless, undefined, 'a retry after the page loaded is not the only copy');
});

test('the GA4 session id is read from the current GS2 cookie as well', async () => {
  const gs2 = await fire('checkout', '_ga:GA1.1.123456789.1700000000,_ga_XYZ:GS2.1.s1759740000$o12$g1$t1759740300$j60$l0$h0');
  assert.equal(gs2.sent[0].body.ga_client_id, '123456789.1700000000');
  assert.equal(gs2.sent[0].body.ga_session_id, '1759740000');
  const gs1 = await fire('checkout', '_ga_XYZ:GS1.1.1700000500.4.1.1700000600.0.0.0');
  assert.equal(gs1.sent[0].body.ga_session_id, '1700000500');
});

test('the GA4 session comes from the site\'s own stream when another property left a cookie too', async () => {
  await json('/nwr-test/set.php?consent=none&ga4=G-ABCD1234');
  try {
    const cookies = '_ga:GA1.1.123456789.1700000000,_ga_OTHER99:GS2.1.s1111111111$o1$g0$t1111111111,_ga_ABCD1234:GS2.1.s2222222222$o3$g1$t2222222299';
    const both = await fire('checkout', cookies);
    assert.equal(both.sent[0].body.ga_session_id, '2222222222');
    const onlyOther = await fire('checkout', '_ga:GA1.1.123456789.1700000000,_ga_OTHER99:GS2.1.s1111111111$o1$g0$t1111111111');
    assert.equal(onlyOther.sent[0].body.ga_session_id, '1111111111', 'without ours, whichever there is, as before');
    const unreadable = await fire('checkout', '_ga:GA1.1.123456789.1700000000,_ga_ABCD1234:garbage,_ga_OTHER99:GS2.1.s1111111111$o1$g0$t1111111111');
    assert.equal(unreadable.sent[0].body.ga_session_id, '1111111111', 'an unreadable own cookie does not end the search');
  } finally {
    await setConsent('none');
  }
});

// ------------------------------------------- custom post type catalog

const cpt = (query = '') => json(`/nwr-test/cpt.php?${query}`);
const ours = (page) => (page.match(/<script>window\.nwr[^<]*<\/script>/) || [null])[0];
const listingTitle = 'RODINNÝ DOM | TRNAVA & okolie';

test('a listing of a selected type publishes ViewContent context: post ID, chosen content_type, no price', async () => {
  const { ids, settings } = await cpt('catalog=nwr_listing:home_listing&filter=none');
  try {
    assert.deepEqual(settings, { nwr_listing: 'home_listing' });
    const page = await html(`/?post_type=nwr_listing&p=${ids.listing}`);
    assert.match(page, /collector\.test\/px\.js/);
    const p = inline(page, 'nwrPage');
    assert.equal(p.type, 'product', 'px.js fires ViewContent from it, as from a product page');
    assert.deepEqual(p.data, {
      content_name: listingTitle,
      content_ids: [String(ids.listing)],
      content_type: 'home_listing',
      contents: [{ id: String(ids.listing), item_name: listingTitle, quantity: 1 }],
    }, 'no price found: no value and no currency');
  } finally {
    await setConsent('none');
  }
});

test('the site\'s nowera_capi_cpt_item filter adds price and category, never another id', async () => {
  const { ids } = await cpt('catalog=nwr_listing:home_listing&filter=price');
  try {
    const p = inline(await html(`/?post_type=nwr_listing&p=${ids.listing}`), 'nwrPage');
    assert.deepEqual(p.data.content_ids, [String(ids.listing)], 'the feed knows the listing by its post ID');
    assert.equal(p.data.value, 385000);
    assert.equal(p.data.value_net, 385000);
    assert.equal(p.data.currency, 'EUR');
    assert.equal(p.data.content_category, 'Rodinné domy');
    assert.deepEqual(p.data.contents, [{
      id: String(ids.listing), item_name: listingTitle, quantity: 1, item_price: 385000, price_net: 385000, item_category: 'Rodinné domy',
    }], 'only known item fields');

    await cpt('filter=price_no_currency');
    const woo = inline(await html(`/?post_type=nwr_listing&p=${ids.listing}`), 'nwrPage');
    assert.equal(woo.data.currency, 'EUR', 'without one from the filter, WooCommerce\'s currency');
    assert.equal(woo.data.value, 1000);

    await cpt('filter=price_inf');
    const inf = inline(await html(`/?post_type=nwr_listing&p=${ids.listing}`), 'nwrPage');
    assert.ok(inf, 'a price JSON cannot carry does not break the page context');
    assert.equal(inf.data.value, undefined);
    await cpt('filter=net_inf');
    const net = inline(await html(`/?post_type=nwr_listing&p=${ids.listing}`), 'nwrPage');
    assert.equal(net.data.value_net, 1200, 'an unusable net price falls back to the price');

    await cpt('filter=skip');
    assert.equal(inline(await html(`/?post_type=nwr_listing&p=${ids.listing}`), 'nwrPage'), null, 'the filter can leave a listing out');
  } finally {
    await cpt('filter=none');
    await setConsent('none');
  }
});

test('types not selected, archives, drafts and protected posts publish no catalog context', async () => {
  const { ids } = await cpt('catalog=nwr_listing:home_listing,nwr_internal:product&filter=none');
  try {
    for (const path of [
      `/?post_type=nwr_project&p=${ids.project}`,
      `/?p=${ids.post}`,
      `/?post_type=nwr_listing`,
      `/?post_type=nwr_listing&p=${ids.draft}`,
      `/?post_type=nwr_listing&p=${ids.locked}`,
    ]) {
      const page = await html(path);
      assert.equal(inline(page, 'nwrPage'), null, path);
      assert.match(page, /collector\.test\/px\.js/, `${path}: the loader still loads`);
    }
    await cpt('catalog=nwr_project:product');
    assert.equal(inline(await html(`/?post_type=nwr_listing&p=${ids.listing}`), 'nwrPage'), null, 'no longer selected');
    const project = inline(await html(`/?post_type=nwr_project&p=${ids.project}`), 'nwrPage');
    assert.equal(project.data.content_type, 'product');
    assert.deepEqual(project.data.content_ids, [String(ids.project)]);
  } finally {
    await setConsent('none');
  }
});

test('a listing page is the same for every visitor, so it can be cached; consent is px.js\'s to apply', async () => {
  await setConsent('cookiescript');
  const { ids } = await cpt('catalog=nwr_listing:home_listing&filter=none');
  try {
    const path = `/?post_type=nwr_listing&p=${ids.listing}`;
    const undecided = await html(path);
    const accepted = await html(path, csCookie(['strict', 'targeting', 'performance']));
    const refused = await html(path, csCookie(['strict'], 'reject'));
    assert.ok(ours(undecided));
    assert.equal(ours(accepted), ours(undecided), 'consent does not change the page');
    assert.equal(ours(refused), ours(undecided));
    assert.deepEqual(inline(undecided, 'nwrConsent'), { mode: 'cookiescript', prefix: 'cmplz_' }, 'px.js waits for CookieScript');
    assert.deepEqual(inline(undecided, 'nwrPage').data.content_ids, [String(ids.listing)]);

    // Built in-process, where requests to the gateway are captured.
    for (const cs of ['', 'targeting|performance']) {
      const r = await cpt(`render=${ids.listing}${cs ? `&cs=${encodeURIComponent(cs)}` : ''}`);
      assert.equal(r.context.data.content_type, 'home_listing');
      assert.match(r.head, /window\.nwrPage=/);
      assert.deepEqual(r.sent, [], 'the site sends nothing for a view: px.js does, under consent, and the gateway makes the server leg');
      assert.equal(r.nocache, false, 'the page stays cacheable');
      assert.doesNotMatch(r.head, /nwrUser/, 'no visitor identity in a guest page');
    }
  } finally {
    await setConsent('none');
  }
});

test('the catalog works on a site without WooCommerce', async () => {
  const { ids } = await cpt('catalog=nwr_listing:home_listing&filter=price_no_currency&woo=off');
  try {
    const page = await html(`/?post_type=nwr_listing&p=${ids.listing}`);
    assert.doesNotMatch(page, /NWR_FATAL|critical error/i);
    const p = inline(page, 'nwrPage');
    assert.deepEqual(p.data.content_ids, [String(ids.listing)]);
    assert.equal(p.data.value, undefined, 'a price without any currency is left out');
    assert.equal(p.data.contents[0].item_price, undefined);

    await cpt('filter=price');
    const priced = inline(await html(`/?post_type=nwr_listing&p=${ids.listing}`), 'nwrPage');
    assert.equal(priced.data.currency, 'EUR');
    assert.equal(priced.data.value, 385000);
    assert.equal(inline(await html('/'), 'nwrPage'), null, 'other pages: no context, no error');
  } finally {
    await cpt('woo=on&filter=none');
    await setConsent('none');
  }
  const d = await json('/nwr-test/diag.php');
  assert.equal(d.woo_class, true, 'WooCommerce is back for the other tests');
});
