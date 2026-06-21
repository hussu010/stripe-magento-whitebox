const { chromium } = require('playwright');
// args: email password firstname lastname  [useSavedCard:0/1]  -> registers, logs in, places a Stripe order (save card)
(async () => {
  const [email,password,fn,ln,useSaved] = process.argv.slice(2);
  const browser = await chromium.launch({ args: ['--ignore-certificate-errors'] });
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await ctx.newPage(); page.setDefaultTimeout(45000);
  const log=(...a)=>console.log(`[${email}]`,...a);
  try {
    // Register (idempotent: if exists, login instead)
    await page.goto('https://magento.test/customer/account/create/', { waitUntil:'domcontentloaded' });
    await page.fill('#firstname', fn); await page.fill('#lastname', ln);
    await page.fill('#email_address', email);
    await page.fill('#password', password); await page.fill('#password-confirmation', password);
    await page.click('button.action.submit.primary'); await page.waitForTimeout(5000);
    if (/account\/create/.test(page.url())) {
      log('register failed/exists -> login');
      await page.goto('https://magento.test/customer/account/login/', {waitUntil:'domcontentloaded'});
      await page.fill('#email', email); await page.fill('#pass', password);
      await page.click('#send2'); await page.waitForTimeout(5000);
    }
    log('post-auth url', page.url());

    // Add product + checkout
    await page.goto('https://magento.test/joust-duffle-bag.html', {waitUntil:'domcontentloaded'});
    await page.click('#product-addtocart-button'); await page.waitForTimeout(4000);
    await page.goto('https://magento.test/checkout/', {waitUntil:'domcontentloaded'});
    await page.waitForSelector('.checkout-shipping-address, #checkout-step-shipping, #customer-email', {timeout:60000}).catch(()=>{});
    await page.waitForTimeout(3000);
    const f=async(n,v)=>{ const s=`[name="${n}"]`; if(await page.locator(s).count()){ const el=page.locator(s).first(); if(await el.isVisible().catch(()=>false)) await el.fill(v).catch(()=>{}); } };
    await f('firstname',fn); await f('lastname',ln); await f('street[0]','5 Setup Ave');
    await f('city','Los Angeles'); await f('postcode','90001'); await f('telephone','3105551111');
    await page.selectOption('select[name="region_id"]', { label: 'California' }).catch(()=>{});
    await page.waitForTimeout(2500);
    await page.click('.table-checkout-shipping-method input[type="radio"]').catch(()=>{});
    await page.waitForTimeout(1500);
    const cont = page.locator('button[data-role="opc-continue"]');
    if (await cont.count() && await cont.first().isVisible().catch(()=>false)) { await cont.first().click(); }
    await page.waitForSelector('.payment-method', {timeout:60000}); await page.waitForTimeout(4000);
    await page.getByText('Pay online', {exact:false}).click().catch(()=>{});
    await page.waitForTimeout(6000);
    for (const fr of page.frames()){ try{ const c=fr.getByText('Card',{exact:true}); if(await c.count()){ await c.first().click({timeout:5000}); break; } }catch(e){} }
    await page.waitForTimeout(4000);
    let filled=false;
    for(let a=0;a<3&&!filled;a++){ for(const fr of page.frames()){ const num=fr.locator('input[name="number"]'); if(await num.count().catch(()=>0)){ await num.first().fill('4242424242424242'); await fr.locator('input[name="expiry"]').first().fill('12 / 34').catch(()=>{}); await fr.locator('input[name="cvc"]').first().fill('123').catch(()=>{}); const pc=fr.locator('input[name="postalCode"]'); if(await pc.count().catch(()=>0)) await pc.first().fill('90001').catch(()=>{}); filled=true; break; } } if(!filled) await page.waitForTimeout(3000); }
    // check "save my information"
    const save = page.getByText('Save my information for faster checkout', {exact:false});
    if (await save.count()) { await save.first().click().catch(()=>{}); log('checked save card'); }
    await page.waitForTimeout(1500);
    await page.locator('.payment-method._active button.checkout.action.primary, .payment-method._active button[title="Place Order"]').first().click();
    await page.waitForURL(/success/, {timeout:90000}).catch(()=>{});
    await page.waitForTimeout(4000);
    const t = await page.locator('.checkout-success').innerText().catch(()=>'(none)');
    log('RESULT:', t.replace(/\n+/g,' | ').slice(0,160));
  } catch(e){ log('ERROR', e.message); await page.screenshot({path:`reg_${fn}_err.png`,fullPage:true}).catch(()=>{}); }
  finally { await browser.close(); }
})();
