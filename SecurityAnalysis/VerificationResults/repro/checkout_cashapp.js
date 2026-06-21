const { chromium } = require('playwright');
(async () => {
  const browser = await chromium.launch({ args: ['--ignore-certificate-errors'] });
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await ctx.newPage(); page.setDefaultTimeout(45000);
  const log=(...a)=>console.log('[CASH]',...a);
  try {
    await page.goto('https://magento.test/joust-duffle-bag.html', { waitUntil: 'domcontentloaded' });
    await page.click('#product-addtocart-button'); await page.waitForTimeout(4000);
    await page.goto('https://magento.test/checkout/', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#customer-email', { timeout: 60000 });
    await page.fill('#customer-email', 'victim.cashapp@example.com');
    const f=async(n,v)=>{await page.fill(`[name="${n}"]`,v);};
    await f('firstname','Victim'); await f('lastname','Cashapp'); await f('street[0]','9 Victim Rd');
    await f('city','Los Angeles'); await f('postcode','90001'); await f('telephone','3105550000');
    await page.selectOption('select[name="region_id"]', { label: 'California' }).catch(()=>{});
    await page.waitForTimeout(2500);
    await page.click('.table-checkout-shipping-method input[type="radio"]').catch(()=>{});
    await page.waitForTimeout(1500);
    await page.click('button[data-role="opc-continue"]');
    await page.waitForSelector('.payment-method', { timeout: 60000 }); await page.waitForTimeout(4000);
    await page.getByText('Pay online', { exact: false }).click().catch(()=>{});
    await page.waitForTimeout(7000);
    // Select the "Cash App Pay" accordion item inside the Stripe Element
    let picked=false;
    for (const fr of page.frames()) { try { const c=fr.getByText('Cash App Pay',{exact:false}); if (await c.count()){ await c.first().click({timeout:5000}); picked=true; log('selected Cash App Pay in', fr.url().slice(0,45)); break; } } catch(e){} }
    log('cashapp picked:', picked);
    await page.waitForTimeout(4000);
    await page.screenshot({ path: 'cashapp_pre.png', fullPage: true });
    // Place order -> Cash App test modal/redirect appears; do NOT complete it
    await page.locator('.payment-method._active button.checkout.action.primary, .payment-method._active button[title="Place Order"]').first().click();
    log('clicked Place Order; waiting (will NOT authorize)');
    await page.waitForTimeout(12000);
    await page.screenshot({ path: 'cashapp_post.png', fullPage: true });
    log('final url', page.url());
  } catch(e){ log('ERROR', e.message); await page.screenshot({path:'cashapp_err.png',fullPage:true}).catch(()=>{}); }
  finally { await browser.close(); }
})();
