const { chromium } = require('playwright');
(async () => {
  const browser = await chromium.launch({ args: ['--ignore-certificate-errors'] });
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await ctx.newPage();
  page.setDefaultTimeout(45000);
  const log = (...a) => console.log('[CK]', ...a);
  try {
    await page.goto('https://magento.test/joust-duffle-bag.html', { waitUntil: 'domcontentloaded' });
    await page.click('#product-addtocart-button');
    await page.waitForTimeout(4000);
    await page.goto('https://magento.test/checkout/', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#customer-email', { timeout: 60000 });
    await page.fill('#customer-email', 'attacker.poc@example.com');
    const f = async (n,v)=>{await page.fill(`[name="${n}"]`,v);};
    await f('firstname','Poc'); await f('lastname','Tester'); await f('street[0]','123 Test St');
    await f('city','Los Angeles'); await f('postcode','90001'); await f('telephone','3105551234');
    await page.selectOption('select[name="region_id"]', { label: 'California' }).catch(()=>{});
    await page.waitForTimeout(2500);
    await page.click('.table-checkout-shipping-method input[type="radio"]').catch(()=>{});
    await page.waitForTimeout(1500);
    await page.click('button[data-role="opc-continue"]');
    await page.waitForSelector('.payment-method', { timeout: 60000 });
    await page.waitForTimeout(4000);
    await page.getByText('Pay online', { exact: false }).click().catch(()=>{});
    log('selected Pay online'); await page.waitForTimeout(7000);

    // Click the "Card" accordion item inside the Stripe Element
    for (const fr of page.frames()) {
      try {
        const card = fr.getByText('Card', { exact: true });
        if (await card.count()) { await card.first().click({timeout:5000}); log('clicked Card tab in', fr.url().slice(0,45)); break; }
      } catch(e){}
    }
    await page.waitForTimeout(5000);
    await page.screenshot({ path: 'pay_card.png', fullPage: true });

    // Fill card fields wherever they appear
    let filled = false;
    for (let attempt=0; attempt<3 && !filled; attempt++) {
      for (const fr of page.frames()) {
        const num = fr.locator('input[name="number"]');
        if (await num.count().catch(()=>0)) {
          await num.first().fill('4242424242424242');
          await fr.locator('input[name="expiry"]').first().fill('12 / 34').catch(()=>{});
          await fr.locator('input[name="cvc"]').first().fill('123').catch(()=>{});
          const pc = fr.locator('input[name="postalCode"]');
          if (await pc.count().catch(()=>0)) await pc.first().fill('90001').catch(()=>{});
          filled = true; log('FILLED card in', fr.url().slice(0,45)); break;
        }
      }
      if (!filled) await page.waitForTimeout(3000);
    }
    log('card filled:', filled);
    await page.waitForTimeout(1500);
    await page.screenshot({ path: 'pay_filled.png', fullPage: true });

    await page.locator('.payment-method._active button.checkout.action.primary, .payment-method._active button[title="Place Order"]').first().click();
    log('clicked Place Order');
    await page.waitForURL(/success/, { timeout: 90000 }).catch(()=>{});
    await page.waitForTimeout(5000);
    log('final url', page.url());
    const ordTxt = await page.locator('.checkout-success').innerText().catch(()=>'(no success block)');
    log('SUCCESS TEXT:', ordTxt.replace(/\n+/g,' | ').slice(0,200));
    await page.screenshot({ path: 'success.png', fullPage: true });
  } catch(e){ log('ERROR', e.message); await page.screenshot({path:'err2.png',fullPage:true}).catch(()=>{}); }
  finally { await browser.close(); }
})();
