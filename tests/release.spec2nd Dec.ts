import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page, type TestInfo } from '@playwright/test';

/**
 * Release checks for Flat Rate Shipping Method for WooCommerce (Premium).
 *
 * Order is admin, then customer, then configuration mistakes a merchant can make.
 * Each test carries a short note in the Playwright report.
 *
 * Defaults for this Local site (my-store.local):
 * - Log in as admin, because guests hit WooCommerce Coming Soon.
 * - Stay on the active theme. Do not switch themes.
 * - Classic cart is required. Checkout may be classic or the Checkout block.
 * - Product 81 is the simple physical product (T-Shirt).
 * - Methods created here are deleted before the test finishes.
 * - Compatibility covers WooCommerce and the active theme. Shipping Method Display Style is checked only when it is active.
 *
 * Run: npx playwright test tests/release.spec.ts
 */

const BASE = 'http://my-store.local';
const PRODUCT_ID = 81;
const LIST_PATH = '/wp-admin/admin.php?page=afrsm-pro-list';
/**
 * New Arrivals products from the catalog.
 * 342 and 348 are variable, so the cart uses an in-stock variation of each.
 */
const NEW_ARRIVAL_PRODUCTS = [
  { id: 333, cartId: 333, name: 'Hollister Backyard Sweatshirt' },
  { id: 342, cartId: 343, name: 'Sparta Gym Tank' },
  { id: 348, cartId: 349, name: 'Gabrielle Micro Sleeve Top' },
];
const NEW_ARRIVAL_TAG_ID = '50';

const LATEST = {
  wordpress: '7.1.5',
  woocommerce: '11.3.1',
  freemius: '2.13.5',
};

const PLUGIN_NAME = 'Flat Rate Shipping Method for WooCommerce Current';

const pluginRoot = path.resolve(__dirname, '..');
const wpRoot = path.resolve(pluginRoot, '../../..');
const pluginsDir = path.resolve(pluginRoot, '..');

const createdNames: string[] = [];
const createdCoupons: string[] = [];

function note(testInfo: TestInfo, description: string) {
  testInfo.annotations.push({ type: 'note', description });
}

function compareVersions(left: string, right: string): number {
  const a = left.split('.').map((part) => parseInt(part, 10) || 0);
  const b = right.split('.').map((part) => parseInt(part, 10) || 0);
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** "Tested up to: 7.1" covers 7.1.4. A lower minor version does not. */
function testedUpToCovers(declared: string, installed: string): boolean {
  const declaredParts = declared.split('.').map((part) => parseInt(part, 10) || 0);
  const installedParts = installed.split('.').map((part) => parseInt(part, 10) || 0);
  const length = Math.min(declaredParts.length, installedParts.length);
  for (let i = 0; i < length; i += 1) {
    if (declaredParts[i] > installedParts[i]) return true;
    if (declaredParts[i] < installedParts[i]) return false;
  }
  return true;
}

function installedPluginHeaders(): Array<{ name: string; headers: Record<string, string> }> {
  const plugins: Array<{ name: string; headers: Record<string, string> }> = [];
  for (const dir of fs.readdirSync(pluginsDir)) {
    const pluginDir = path.join(pluginsDir, dir);
    if (!fs.statSync(pluginDir).isDirectory()) continue;
    const phpFiles = fs.readdirSync(pluginDir).filter((file) => file.endsWith('.php'));
    for (const file of phpFiles) {
      const text = fs.readFileSync(path.join(pluginDir, file), 'utf8').slice(0, 5000);
      if (!text.includes('Plugin Name:')) continue;
      const headers: Record<string, string> = {};
      for (const key of ['Plugin Name', 'Version', 'WP tested up to', 'WC tested up to', 'Requires at least', 'Requires PHP']) {
        const match = text.match(new RegExp(`^[\\t *]*${key}:\\s*(.+)$`, 'mi'));
        if (match) headers[key] = match[1].trim();
      }
      const freemius = path.join(pluginDir, 'freemius/start.php');
      if (fs.existsSync(freemius)) {
        const sdk = fs.readFileSync(freemius, 'utf8').match(/\$this_sdk_version = '([^']+)'/);
        if (sdk) headers.Freemius = sdk[1];
      }
      plugins.push({ name: headers['Plugin Name'] || dir, headers });
      break;
    }
  }
  return plugins;
}

function headerValue(file: string, key: string): string {
  const text = fs.readFileSync(file, 'utf8').slice(0, 5000);
  const match = text.match(new RegExp(`^[\\t *]*${key}:\\s*(.+)$`, 'mi'));
  if (!match) throw new Error(`Missing "${key}" in ${file}`);
  return match[1].trim();
}

function wordpressVersion(): string {
  const text = fs.readFileSync(path.join(wpRoot, 'wp-includes/version.php'), 'utf8');
  const match = text.match(/\$wp_version = '([^']+)'/);
  if (!match) throw new Error('WordPress version was not found.');
  return match[1];
}

function freemiusVersion(): string {
  const text = fs.readFileSync(path.join(pluginRoot, 'freemius/start.php'), 'utf8');
  const match = text.match(/\$this_sdk_version = '([^']+)'/);
  if (!match) throw new Error('Freemius SDK version was not found.');
  return match[1];
}

async function assertHealthy(page: Page) {
  const body = page.locator('body');
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await expect(body).toBeVisible();
    const text = await body.innerText();
    if (/bad gateway|service unavailable|gateway time-?out|briefly unavailable for scheduled maintenance/i.test(text) && attempt < 2) {
      await page.waitForTimeout(1000 * (attempt + 1));
      await page.reload({ waitUntil: 'domcontentloaded' });
      continue;
    }
    expect(text, 'page response').not.toMatch(/bad gateway|service unavailable|gateway time-?out|briefly unavailable for scheduled maintenance/i);
    await expect(body).not.toContainText(/there has been a critical error/i);
    await expect(body).not.toContainText(/fatal error:/i);
    await expect(body).not.toContainText(/parse error:/i);
    await expect(body).not.toContainText(/uncaught (error|exception)/i);
    return;
  }
}

async function login(page: Page) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await page.goto(`${BASE}/wp-login.php`, { waitUntil: 'domcontentloaded' });
    const text = await page.locator('body').innerText();
    if (/briefly unavailable for scheduled maintenance/i.test(text)) {
      await page.waitForTimeout(1500 * (attempt + 1));
      continue;
    }
    break;
  }
  await assertHealthy(page);
  if (!page.url().includes('/wp-admin')) {
    await page.locator('#user_login').fill('admin');
    await page.locator('#user_pass').fill('admin');
    await page.locator('#wp-submit').click();
  }
  const confirmEmail = page.getByRole('button', { name: 'The email is correct' });
  await Promise.race([
    page.waitForURL(/\/wp-admin/, { waitUntil: 'domcontentloaded' }),
    confirmEmail.waitFor({ state: 'visible' }),
  ]);
  if (await confirmEmail.isVisible().catch(() => false)) {
    await confirmEmail.click();
    await page.waitForURL(/\/wp-admin/, { waitUntil: 'domcontentloaded' });
  }
  const loginError = page.locator('#login_error');
  if (await loginError.isVisible().catch(() => false)) {
    throw new Error(`Login failed: ${(await loginError.innerText()).trim()}`);
  }
  await assertHealthy(page);
}

async function chooseCountry(page: Page, code: string) {
  const select = page.locator('#tbl-shipping-method select.product_fees_conditions_values_country').first();
  await select.evaluate((element, value) => {
    const countrySelect = element as HTMLSelectElement;
    Array.from(countrySelect.options).forEach((option) => {
      option.selected = option.value === value;
    });
    const jquery = (window as unknown as {
      jQuery?: (el: Element) => { val: (v: string[]) => { trigger: (event: string) => void } };
    }).jQuery;
    if (jquery) jquery(countrySelect).val([value]).trigger('change');
    countrySelect.dispatchEvent(new Event('change', { bubbles: true }));
  }, code);
}

async function saveMethod(page: Page, fields: {
  title: string;
  customerName: string;
  cost: string;
  enabled: boolean;
}) {
  await page.goto(`${BASE}${LIST_PATH}&action=add`);
  await assertHealthy(page);
  await page.locator('#fee_settings_unique_shipping_title').fill(fields.title);
  await page.locator('#fee_settings_product_fee_title').fill(fields.customerName);
  await page.locator('#sm_product_cost').fill(fields.cost);
  const status = page.locator('input[name="sm_status"]');
  await status.evaluate((element, shouldEnable) => {
    const input = element as HTMLInputElement;
    if (input.checked !== shouldEnable) input.click();
  }, fields.enabled);
  createdNames.push(fields.customerName);
}

async function submitMethod(page: Page) {
  await page.getByRole('button', { name: 'Save changes' }).click();
  await page.waitForLoadState('domcontentloaded');
  await assertHealthy(page);
}

async function deleteCreatedMethods(page: Page) {
  const names = createdNames.splice(0);
  for (const name of names) {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await page.goto(`${BASE}${LIST_PATH}`);
      const search = page.locator('#shipping-method-search-input');
      if (!(await search.count())) break;
      await search.fill(name);
      await page.locator('#search-submit').click();
      await assertHealthy(page);
      const deleteLink = page.locator('#the-list a', { hasText: 'Delete' }).first();
      if (!(await deleteLink.count())) break;
      const href = await deleteLink.getAttribute('href');
      if (!href) break;
      await page.goto(href, { waitUntil: 'domcontentloaded' });
      await assertHealthy(page);
    }
  }
}

async function setUsAddress(page: Page) {
  const changeAddress = page.getByRole('button', { name: /Change address|Calculate shipping/i });
  if (await changeAddress.isVisible().catch(() => false)) {
    await changeAddress.click();
  }
  await page.locator('#calc_shipping_country').selectOption('US');
  const state = page.locator('#calc_shipping_state');
  if (await state.count()) {
    const options = await state.locator('option').evaluateAll((nodes) =>
      nodes.map((node) => (node as HTMLOptionElement).value).filter(Boolean));
    if (options.includes('CA')) await state.selectOption('CA');
    else if (options.length) await state.selectOption(options[0]);
  }
  const postcode = page.locator('#calc_shipping_postcode');
  if (await postcode.count()) await postcode.fill('30000');
  await page.getByRole('button', { name: 'Update', exact: true }).click();
  await expect(page.locator('.blockUI:visible, .processing:visible')).toHaveCount(0);
}

async function openCart(page: Page, quantity = 1, productId = PRODUCT_ID) {
  await page.goto(`${BASE}/cart/`, { waitUntil: 'domcontentloaded' });
  await assertHealthy(page);
  for (let i = 0; i < 8; i += 1) {
    const remove = page.locator('a.remove').first();
    if (!(await remove.count())) break;
    const href = await remove.getAttribute('href');
    if (!href) break;
    await page.goto(href, { waitUntil: 'domcontentloaded' });
    await assertHealthy(page);
  }
  await page.goto(`${BASE}/?add-to-cart=${productId}&quantity=${quantity}`, { waitUntil: 'domcontentloaded' });
  await page.goto(`${BASE}/cart/`, { waitUntil: 'domcontentloaded' });
  await assertHealthy(page);
  await expect(page.getByRole('heading', { name: /coming soon/i })).toHaveCount(0);
  await expect(page.locator('form.woocommerce-cart-form, .woocommerce-cart-form')).toBeVisible();
  const qty = page.locator('input.qty');
  await expect(qty).toHaveCount(1);
  if ((await qty.inputValue()) !== String(quantity)) {
    await qty.fill(String(quantity));
    await page.getByRole('button', { name: 'Update cart' }).click();
    await expect(page.locator('.blockUI:visible, .processing:visible')).toHaveCount(0);
  }
  await setUsAddress(page);
  await assertHealthy(page);
}

async function enableAdvancedRule(page: Page, tabId: string) {
  await page.locator('input[name="ap_rule_status"]').evaluate((element) => {
    const input = element as HTMLInputElement;
    if (!input.checked) input.click();
  });
  await expect(page.locator('.pricing_rules')).toBeVisible();
  await page.locator(`ul.tabs li[data-tab="${tabId}"]`).evaluate((element) => {
    (element as HTMLElement).click();
  });
  await expect(page.locator(`#${tabId}`)).toHaveClass(/current/);
}

async function deleteCreatedCoupons(page: Page) {
  const codes = createdCoupons.splice(0);
  for (const code of codes) {
    await page.goto(`${BASE}/wp-admin/edit.php?post_type=shop_coupon&s=${encodeURIComponent(code)}`);
    await assertHealthy(page);
    const trash = page.locator('#the-list tr', { hasText: code }).first().locator('a.submitdelete');
    if (!(await trash.count())) continue;
    const href = await trash.getAttribute('href');
    if (!href) continue;
    await page.goto(href, { waitUntil: 'domcontentloaded' });
    await assertHealthy(page);
  }
}

async function startFreeMethod(page: Page, title: string, customerName: string) {
  await saveMethod(page, { title, customerName, cost: '0', enabled: true });
  await page.locator('#general_rule_match').selectOption('all');
  await chooseCountry(page, 'US');
}

async function addShippingRule(page: Page, condition: string, value: string, operator = 'is_equal_to') {
  const initialValues = page.waitForResponse((response) => (
    response.url().includes('afrsm_pro_product_fees_conditions_values_ajax')
  ), { timeout: 8000 }).catch(() => null);
  await page.locator('#shipping-add-field').click();
  await initialValues;
  const conditionSelect = page.locator('select.product_fees_conditions_condition').last();
  const valuesResponse = page.waitForResponse((response) => {
    const url = decodeURIComponent(response.url());
    return response.ok()
      && url.includes('afrsm_pro_product_fees_conditions_values_ajax')
      && url.includes(`condition=${condition}`);
  });
  await conditionSelect.evaluate((element, next) => {
    const select = element as HTMLSelectElement;
    select.value = next;
    const jquery = (window as unknown as {
      jQuery?: (el: Element) => { val: (v: string) => { trigger: (event: string) => void } };
    }).jQuery;
    if (jquery) jquery(select).val(next).trigger('change');
    else select.dispatchEvent(new Event('change', { bubbles: true }));
  }, condition);
  await valuesResponse;
  const row = conditionSelect.locator('xpath=ancestor::tr[1]');
  const operatorSelect = row.locator('select.product_fees_conditions_is');
  await expect(operatorSelect.locator(`option[value="${operator}"]`)).toHaveCount(1);
  await operatorSelect.selectOption(operator);
  const valueSelect = row.locator('select.product_fees_conditions_values');
  if (await valueSelect.count()) {
    await expect(valueSelect.locator(`option[value="${value}"]`)).toHaveCount(1);
    await valueSelect.evaluate((element, selected) => {
      const select = element as HTMLSelectElement;
      Array.from(select.options).forEach((option) => {
        option.selected = option.value === selected;
      });
      const jquery = (window as unknown as {
        jQuery?: (el: Element) => { val: (v: string[]) => { trigger: (event: string) => void } };
      }).jQuery;
      if (jquery) jquery(select).val([selected]).trigger('change');
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }, value);
    return;
  }
  await row.locator('input.product_fees_conditions_values').fill(value);
}

async function createCoupon(page: Page, code: string): Promise<string> {
  createdCoupons.push(code);
  await page.goto(`${BASE}/wp-admin/post-new.php?post_type=shop_coupon`);
  await assertHealthy(page);
  await page.locator('#title').fill(code);
  await page.locator('#discount_type').selectOption('percent');
  await page.locator('#coupon_amount').fill('10');
  await page.locator('#publish').click();
  await assertHealthy(page);
  await expect(page).toHaveURL(/[?&]post=\d+/);
  const coupon = new URL(page.url()).searchParams.get('post');
  if (!coupon) throw new Error(`Coupon ${code} was not saved.`);
  return coupon;
}

async function applyCoupon(page: Page, code: string) {
  await page.locator('#coupon_code').fill(code);
  await page.getByRole('button', { name: 'Apply coupon' }).click();
  await expect(page.locator('.blockUI:visible, .processing:visible')).toHaveCount(0);
  await expect(page.locator('.cart-discount', { hasText: code })).toBeVisible();
}

async function proceedToCheckout(page: Page) {
  await page.getByRole('link', { name: 'Proceed to checkout' }).click();
  await assertHealthy(page);
  await expect(page.locator('form.checkout, .wp-block-woocommerce-checkout')).toBeVisible();
  await useUsCheckoutAddress(page);
}

async function useUsCheckoutAddress(page: Page) {
  const shipElsewhere = page.locator('#ship-to-different-address-checkbox');
  const prefix = await shipElsewhere.isChecked().catch(() => false) ? 'shipping' : 'billing';
  const country = page.locator(`#${prefix}_country`);
  if (!(await country.count())) return;
  await country.selectOption('US');
  const state = page.locator(`#${prefix}_state`);
  if (await state.count()) {
    const options = await state.locator('option').evaluateAll((nodes) =>
      nodes.map((node) => (node as HTMLOptionElement).value));
    if (options.includes('CA')) await state.selectOption('CA');
  }
  const city = page.locator(`#${prefix}_city`);
  if (await city.count()) await city.fill('Los Angeles');
  const postcode = page.locator(`#${prefix}_postcode`);
  if (await postcode.count()) await postcode.fill('30000');
  const update = page.waitForResponse(
    (response) => response.url().includes('update_order_review') && response.ok(),
    { timeout: 30_000 },
  );
  await page.evaluate(() => {
    const jquery = (window as unknown as {
      jQuery?: (target: Element) => { trigger: (event: string) => void };
    }).jQuery;
    if (jquery) jquery(document.body).trigger('update_checkout');
  });
  await update;
  await expect(page.locator('.blockUI:visible')).toHaveCount(0);
}

async function choosePayment(page: Page, gatewayId: string) {
  const input = page.locator(`input[name="payment_method"][value="${gatewayId}"]`);
  await expect(input).toBeAttached();
  await expect(page.locator('.blockUI:visible')).toHaveCount(0);
  const update = page.waitForResponse(
    (response) => response.url().includes('update_order_review') && response.ok(),
    { timeout: 30_000 },
  );
  await input.evaluate((element) => {
    const radio = element as HTMLInputElement;
    radio.checked = true;
    const jquery = (window as unknown as {
      jQuery?: (target: Element) => {
        prop: (name: string, value: boolean) => void;
        trigger: (event: string) => void;
      };
    }).jQuery;
    if (!jquery) return;
    jquery(radio).prop('checked', true);
    jquery(document.body).trigger('update_checkout');
  });
  await update;
  await expect(page.locator('.blockUI:visible')).toHaveCount(0);
}

async function methodOfferCount(page: Page, customerName: string): Promise<number> {
  const radio = page.getByRole('radio', { name: new RegExp(customerName, 'i') });
  const option = page.locator('select[name^="shipping_method"] option', { hasText: customerName });
  const single = page.locator('#shipping_method label', { hasText: customerName });
  return (await radio.count()) + (await option.count()) + (await single.count());
}

test.describe('Flat rate shipping release', () => {
  test.beforeEach(async ({ page }) => {
    await login(page);
  });

  test.afterEach(async ({ page }) => {
    if (createdNames.length) await deleteCreatedMethods(page);
    if (createdCoupons.length) await deleteCreatedCoupons(page);
  });

  test('01 admin pages load with the plugin active', async ({ page }, testInfo) => {
    note(testInfo, 'Activating this plugin must not take down wp-admin or the shop with a critical error.');
    await page.goto(`${BASE}/wp-admin/plugins.php`);
    await assertHealthy(page);
    const row = page.locator('tr', { hasText: PLUGIN_NAME });
    await expect(row.getByRole('link', { name: 'Deactivate' })).toBeVisible();
    await page.goto(`${BASE}/wp-admin/`);
    await assertHealthy(page);
    await page.goto(`${BASE}/shop/`);
    await assertHealthy(page);
    await expect(page.getByRole('heading', { name: /coming soon/i })).toHaveCount(0);
  });

  test('02 admin can open the shipping method list', async ({ page }, testInfo) => {
    note(testInfo, 'The method list is the screen merchants use before every other shipping change.');
    await page.goto(`${BASE}${LIST_PATH}`);
    await assertHealthy(page);
    await expect(page.getByRole('heading', { name: 'Shipping Methods' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Add New', exact: true })).toBeVisible();
  });

  test('03 admin can save an enabled flat rate method', async ({ page }, testInfo) => {
    note(testInfo, 'A method with a title, customer name, charge, and US country rule must save and show in the list.');
    const title = `rel-admin-${Date.now()}`;
    const customerName = `rel-rate-${Date.now()}`;
    await saveMethod(page, { title, customerName, cost: '21', enabled: true });
    await chooseCountry(page, 'US');
    await submitMethod(page);
    await expect(page.locator('#fee_settings_product_fee_title')).toHaveValue(customerName);
    await page.goto(`${BASE}${LIST_PATH}`);
    await page.locator('#shipping-method-search-input').fill(customerName);
    await page.locator('#search-submit').click();
    await assertHealthy(page);
    await expect(page.locator('#the-list')).toContainText(customerName);
  });

  test('04 disabling a method keeps the shop available', async ({ page }, testInfo) => {
    note(testInfo, 'Turning a method off from the list must hide it on the cart and must not break checkout.');
    const title = `rel-off-title-${Date.now()}`;
    const customerName = `rel-off-${Date.now()}`;
    await saveMethod(page, { title, customerName, cost: '18', enabled: true });
    await chooseCountry(page, 'US');
    await submitMethod(page);

    await page.goto(`${BASE}${LIST_PATH}`);
    await page.locator('#shipping-method-search-input').fill(customerName);
    await page.locator('#search-submit').click();
    const editHref = await page.locator('#the-list tr', { hasText: customerName }).first()
      .locator('a', { hasText: 'Edit' }).getAttribute('href');
    expect(editHref).toBeTruthy();
    await page.goto(editHref!, { waitUntil: 'domcontentloaded' });
    await page.locator('input[name="sm_status"]').evaluate((element) => {
      const input = element as HTMLInputElement;
      if (input.checked) input.click();
    });
    await submitMethod(page);
    await page.goto(`${BASE}${LIST_PATH}`);
    await page.locator('#shipping-method-search-input').fill(customerName);
    await page.locator('#search-submit').click();
    await expect(page.locator('#the-list tr', { hasText: customerName }).first()
      .locator('input[name="shipping_status"]')).not.toBeChecked();

    await openCart(page, 1);
    await expect.poll(() => methodOfferCount(page, customerName)).toBe(0);
    await page.getByRole('link', { name: 'Proceed to checkout' }).click();
    await assertHealthy(page);
    await expect(page.locator('form.checkout, .wp-block-woocommerce-checkout')).toBeVisible();
  });

  test('05 duplicate and delete finish without a critical error', async ({ page }, testInfo) => {
    note(testInfo, 'Duplicating and deleting are everyday list actions and must leave the method list usable.');
    const title = `rel-copy-title-${Date.now()}`;
    const customerName = `rel-copy-${Date.now()}`;
    await saveMethod(page, { title, customerName, cost: '12', enabled: true });
    await chooseCountry(page, 'US');
    await submitMethod(page);

    await page.goto(`${BASE}${LIST_PATH}`);
    await page.locator('#shipping-method-search-input').fill(customerName);
    await page.locator('#search-submit').click();
    const duplicate = page.locator('#the-list tr', { hasText: customerName }).first().locator('a', { hasText: 'Duplicate' });
    const duplicateHref = await duplicate.getAttribute('href');
    expect(duplicateHref).toBeTruthy();
    await page.goto(duplicateHref!, { waitUntil: 'domcontentloaded' });
    await expect(page).toHaveURL(/action=edit/);
    await assertHealthy(page);
    await expect(page.locator('#fee_settings_product_fee_title')).toHaveValue(`${customerName}-duplicate`);
    createdNames.push(`${customerName}-duplicate`);

    await page.goto(`${BASE}${LIST_PATH}`);
    await page.locator('#shipping-method-search-input').fill(customerName);
    await page.locator('#search-submit').click();
    await expect(page.locator('#the-list tr', { hasText: `${customerName}-duplicate` })).toBeVisible();
  });

  test('06 WordPress, WooCommerce, and Freemius match current compatible versions', async ({ page }, testInfo) => {
    note(testInfo, 'Release fails when this plugin is behind the WordPress, WooCommerce, or Freemius versions installed on this site.');
    const wp = wordpressVersion();
    const wc = headerValue(path.join(pluginsDir, 'woocommerce/woocommerce.php'), 'Version');
    const plugins = installedPluginHeaders().filter((plugin) => plugin.name === PLUGIN_NAME);

    expect.soft(wp, 'WordPress on disk').toBe(LATEST.wordpress);
    expect.soft(wc, 'WooCommerce on disk').toBe(LATEST.woocommerce);
    expect.soft(freemiusVersion(), 'Flat rate plugin Freemius SDK').toBe(LATEST.freemius);

    for (const plugin of plugins) {
      if (plugin.headers['Requires at least']) {
        expect.soft(
          compareVersions(plugin.headers['Requires at least'], wp) <= 0,
          `${plugin.name} Requires at least`,
        ).toBe(true);
      }
      if (plugin.headers['WP tested up to']) {
        expect.soft(
          testedUpToCovers(plugin.headers['WP tested up to'], wp),
          `${plugin.name} WP tested up to ${plugin.headers['WP tested up to']} vs WordPress ${wp}`,
        ).toBe(true);
      }
      if (plugin.headers['WC tested up to']) {
        expect.soft(
          testedUpToCovers(plugin.headers['WC tested up to'], wc),
          `${plugin.name} WC tested up to ${plugin.headers['WC tested up to']} vs WooCommerce ${wc}`,
        ).toBe(true);
      }
      if (plugin.headers.Freemius) {
        expect.soft(plugin.headers.Freemius, `${plugin.name} Freemius SDK`).toBe(LATEST.freemius);
      }
    }

    await page.goto(`${BASE}/wp-admin/site-health.php?tab=debug`);
    await assertHealthy(page);
    for (const section of ['WordPress', 'Active Plugins', 'Server']) {
      const trigger = page.locator('.health-check-accordion-trigger', { hasText: section }).first();
      if (await trigger.count()) await trigger.click();
    }
    const info = await page.locator('body').innerText();
    expect.soft(info).toContain(wp);
    expect.soft(info).toContain(wc);
    expect.soft(info).toMatch(/PHP version[\s\S]{0,80}\d+\.\d+/);
  });

  test('07 WooCommerce, the display-style plugin, and the active theme still load', async ({ page }, testInfo) => {
    note(testInfo, 'WooCommerce and the active theme must still open with this plugin active.');
    await page.goto(`${BASE}/wp-admin/plugins.php`);
    await assertHealthy(page);
    const activeRows = page.locator('#the-list tr.active');
    expect(await activeRows.count()).toBeGreaterThanOrEqual(2);
    const activeNames = (await activeRows.locator('.plugin-title strong').allInnerTexts()).join('\n');
    for (const name of ['WooCommerce', 'Flat Rate Shipping']) {
      expect(activeNames, `${name} is active`).toContain(name);
    }
    const hrefs = await activeRows.locator('.row-actions .settings a').evaluateAll((links) =>
      links
        .map((link) => (link as HTMLAnchorElement).href)
        .filter((href) => href.includes('admin.php')));
    for (const href of hrefs) {
      await page.goto(href, { waitUntil: 'domcontentloaded' });
      await assertHealthy(page);
    }
    await page.goto(`${BASE}/wp-admin/plugins.php`);

    await page.goto(`${BASE}/wp-admin/admin.php?page=wc-settings&tab=shipping`);
    await assertHealthy(page);
    await expect(page.getByRole('heading', { name: /shipping/i }).first()).toBeVisible();

    if (/Shipping Method Display Style/i.test(activeNames)) {
      await page.goto(`${BASE}/wp-admin/admin.php?page=wc-settings&tab=shipping_mode`);
      await assertHealthy(page);
    }

    await page.goto(`${BASE}/wp-admin/themes.php`);
    await assertHealthy(page);
    const active = page.locator('.theme.active');
    await expect(active).toBeVisible();
    const slug = await active.getAttribute('data-slug');
    expect(slug).toBeTruthy();

    await page.goto(`${BASE}/shop/`);
    await assertHealthy(page);
    await expect(page.locator('body')).toHaveClass(new RegExp(`theme-${slug}`));
  });

  test('08 cart and checkout show the saved shipping rate', async ({ page }, testInfo) => {
    note(testInfo, 'A US country rule with a fixed charge must appear on the cart and still be there at checkout.');
    const title = `rel-front-title-${Date.now()}`;
    const customerName = `rel-front-${Date.now()}`;
    await saveMethod(page, { title, customerName, cost: '21', enabled: true });
    await chooseCountry(page, 'US');
    await submitMethod(page);

    await openCart(page, 1);
    await expect.poll(() => methodOfferCount(page, customerName), {
      message: `${customerName} should be offered for a US address`,
    }).toBeGreaterThan(0);

    const radio = page.getByRole('radio', { name: new RegExp(customerName, 'i') });
    if (await radio.count()) await radio.first().check();
    await page.getByRole('link', { name: 'Proceed to checkout' }).click();
    await assertHealthy(page);
    await expect(page.locator('form.checkout, .wp-block-woocommerce-checkout')).toBeVisible();
    await expect.poll(() => methodOfferCount(page, customerName)).toBeGreaterThan(0);
  });

  test('09 a non-matching country hides the method and checkout still opens', async ({ page }, testInfo) => {
    note(testInfo, 'A France-only method must stay hidden for a US cart, and the customer must still reach checkout.');
    const title = `rel-hide-title-${Date.now()}`;
    const customerName = `rel-hide-${Date.now()}`;
    await saveMethod(page, { title, customerName, cost: '30', enabled: true });
    await chooseCountry(page, 'FR');
    await submitMethod(page);

    await openCart(page, 1);
    await expect.poll(() => methodOfferCount(page, customerName)).toBe(0);
    await page.getByRole('link', { name: 'Proceed to checkout' }).click();
    await assertHealthy(page);
    await expect(page.locator('form.checkout, .wp-block-woocommerce-checkout')).toBeVisible();
  });

  test('10 checkout and the Store API respond without a server error', async ({ page }, testInfo) => {
    note(testInfo, 'Classic checkout or the Checkout block must render, and the WooCommerce Store API must not return a server error.');
    await openCart(page, 1);
    await page.getByRole('link', { name: 'Proceed to checkout' }).click();
    await assertHealthy(page);
    await expect(page.locator('form.checkout, .wp-block-woocommerce-checkout')).toBeVisible();

    const response = await page.request.get(`${BASE}/wp-json/wc/store/v1/cart`);
    expect(response.status()).toBeLessThan(500);
    if (response.ok()) {
      const cart = await response.json() as { shipping_rates?: unknown };
      expect(Array.isArray(cart.shipping_rates) || cart.shipping_rates === undefined).toBe(true);
    }
  });

  test('11 empty required fields keep the admin form open', async ({ page }, testInfo) => {
    note(testInfo, 'Saving a method with the title, name, or charge empty must stay on the form and must not cause a critical error.');
    await page.goto(`${BASE}${LIST_PATH}&action=add`);
    await assertHealthy(page);
    await page.locator('#fee_settings_unique_shipping_title').fill('');
    await page.locator('#fee_settings_product_fee_title').fill('');
    await page.locator('#sm_product_cost').fill('');
    await page.getByRole('button', { name: 'Save changes' }).click();
    const invalid = await page.locator('#fee_settings_unique_shipping_title, #fee_settings_product_fee_title, #sm_product_cost')
      .evaluateAll((fields) => fields.some((field) => !(field as HTMLInputElement).validity.valid));
    expect(invalid).toBe(true);
    await expect(page).toHaveURL(/action=add/);
    await assertHealthy(page);
    await expect(page.getByRole('heading', { name: 'Shipping Method Configuration' })).toBeVisible();
  });

  test('12 min quantity higher than max shows a warning and stays in admin', async ({ page }, testInfo) => {
    note(testInfo, 'A cart-quantity price row with min 10 and max 2 must warn the merchant and must not save a broken method.');
    await page.goto(`${BASE}${LIST_PATH}&action=add`);
    await page.locator('#fee_settings_unique_shipping_title').fill(`rel-minmax-title-${Date.now()}`);
    await page.locator('#fee_settings_product_fee_title').fill(`rel-minmax-${Date.now()}`);
    await page.locator('#sm_product_cost').fill('10');
    await enableAdvancedRule(page, 'tab-10');
    const qtyRows = page.locator('#tbl_ap_total_cart_qty_method tr.ap_total_cart_qty_row_tr');
    if (!(await qtyRows.count())) {
      await page.locator('#tab-10 #ap-add-field').evaluate((element) => {
        (element as HTMLElement).click();
      });
    }
    const row = page.locator('#tbl_ap_total_cart_qty_method tr.ap_total_cart_qty_row_tr').last();
    await row.locator('input[name="fees[ap_fees_ap_total_cart_qty_min_qty][]"]').fill('10');
    await row.locator('input[name="fees[ap_fees_ap_total_cart_qty_max_qty][]"]').fill('2');
    await row.locator('input[name="fees[ap_fees_ap_price_total_cart_qty][]"]').fill('5');
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText(/Max qty should greater then min qty/i)).toBeVisible();
    await assertHealthy(page);
    await expect(page.getByRole('heading', { name: 'Shipping Method Configuration' })).toBeVisible();
  });

  test('13 a negative charge larger than the order leaves the cart usable', async ({ page }, testInfo) => {
    note(testInfo, 'A large negative charge must not fatal the cart. The order total stays a price, including zero when the credit exceeds the total.');
    const title = `rel-minus-title-${Date.now()}`;
    const customerName = `rel-minus-${Date.now()}`;
    await saveMethod(page, { title, customerName, cost: '-500', enabled: true });
    await chooseCountry(page, 'US');
    await submitMethod(page);

    await openCart(page, 1);
    await expect.poll(() => methodOfferCount(page, customerName)).toBeGreaterThan(0);
    const total = page.locator('.order-total .woocommerce-Price-amount, .cart_totals .order-total');
    await expect(total.first()).toBeVisible();
    await expect(total.first()).not.toContainText(/nan|fatal|warning:/i);
  });

  test('14 All rules hide the method when only the country matches', async ({ page }, testInfo) => {
    note(testInfo, 'Match type All, with US plus quantity at least 999, must hide the method for quantity 1 and still leave the cart usable.');
    const title = `rel-all-title-${Date.now()}`;
    const customerName = `rel-all-${Date.now()}`;
    await saveMethod(page, { title, customerName, cost: '16', enabled: true });
    await page.locator('#general_rule_match').selectOption('all');
    await chooseCountry(page, 'US');
    await page.locator('#shipping-add-field').click();
    const condition = page.locator('select.product_fees_conditions_condition').last();
    await condition.selectOption('quantity');
    const row = condition.locator('xpath=ancestor::tr[1]');
    await row.locator('select.product_fees_conditions_is').selectOption('greater_equal_to');
    await row.locator('input[type="text"], input[type="number"]').last().fill('999');
    await submitMethod(page);

    await openCart(page, 1);
    await expect.poll(() => methodOfferCount(page, customerName)).toBe(0);
    await expect(page.locator('form.woocommerce-cart-form, .woocommerce-cart-form')).toBeVisible();
    await page.getByRole('link', { name: 'Proceed to checkout' }).click();
    await assertHealthy(page);
  });

  test('15 an unmet cart-weight price rule does not break checkout', async ({ page }, testInfo) => {
    note(testInfo, 'Advanced pricing that requires a huge cart weight must leave the cart and checkout working for a normal product.');
    const title = `rel-weight-title-${Date.now()}`;
    const customerName = `rel-weight-${Date.now()}`;
    await saveMethod(page, { title, customerName, cost: '11', enabled: true });
    await chooseCountry(page, 'US');
    await enableAdvancedRule(page, 'tab-11');
    const weightTab = page.locator('#tab-11');
    await weightTab.locator('input[name="cost_on_total_cart_weight_status"]').evaluate((element) => {
      const input = element as HTMLInputElement;
      if (!input.checked) input.click();
    });
    const weightRows = page.locator('#tbl_ap_total_cart_weight_method tr.ap_total_cart_weight_row_tr');
    if (!(await weightRows.count())) {
      await weightTab.locator('#ap-add-field').evaluate((element) => {
        (element as HTMLElement).click();
      });
    }
    const row = page.locator('#tbl_ap_total_cart_weight_method tr.ap_total_cart_weight_row_tr').last();
    await row.locator('input[name="fees[ap_fees_ap_total_cart_weight_min_weight][]"]').fill('99999');
    await row.locator('input[name="fees[ap_fees_ap_price_total_cart_weight][]"]').fill('9');
    await submitMethod(page);

    await openCart(page, 1);
    await assertHealthy(page);
    await expect(page.locator('.cart_totals')).toBeVisible();
    await page.getByRole('link', { name: 'Proceed to checkout' }).click();
    await assertHealthy(page);
    await expect(page.locator('form.checkout, .wp-block-woocommerce-checkout')).toBeVisible();
  });

  test('16 Cheque at checkout offers the free shipping method', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    note(testInfo, 'A free method limited to Cheque stays hidden for another payment and appears after Cheque is selected.');
    const title = `rel-cheque-title-${Date.now()}`;
    const customerName = `rel-cheque-${Date.now()}`;
    await startFreeMethod(page, title, customerName);
    await addShippingRule(page, 'payment_method', 'cheque');
    await submitMethod(page);

    await openCart(page, 1);
    await proceedToCheckout(page);
    await choosePayment(page, 'bacs');
    await expect.poll(() => methodOfferCount(page, customerName)).toBe(0);
    await choosePayment(page, 'cheque');
    await expect.poll(() => methodOfferCount(page, customerName)).toBeGreaterThan(0);
  });

  test('17 an applied coupon offers the free shipping method', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    note(testInfo, 'The free method stays hidden until its coupon is applied, then it is offered on the cart and at checkout.');
    const code = `relship${Date.now()}`;
    const title = `rel-coupon-title-${Date.now()}`;
    const customerName = `rel-coupon-${Date.now()}`;
    const coupon = await createCoupon(page, code);
    await startFreeMethod(page, title, customerName);
    await addShippingRule(page, 'coupon', coupon);
    await submitMethod(page);

    await openCart(page, 1);
    await expect.poll(() => methodOfferCount(page, customerName)).toBe(0);
    await applyCoupon(page, code);
    await expect.poll(() => methodOfferCount(page, customerName)).toBeGreaterThan(0);
    await proceedToCheckout(page);
    await expect.poll(() => methodOfferCount(page, customerName)).toBeGreaterThan(0);
  });

  test('18 a New Arrivals product offers the free shipping method', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    note(testInfo, 'Free shipping is offered for Hollister (333), Sparta Gym Tank (342), and Gabrielle (348), and hidden for the untagged T-shirt.');
    const title = `rel-tag-title-${Date.now()}`;
    const customerName = `rel-tag-${Date.now()}`;
    await startFreeMethod(page, title, customerName);
    await addShippingRule(page, 'tag', NEW_ARRIVAL_TAG_ID);
    await submitMethod(page);

    for (const product of NEW_ARRIVAL_PRODUCTS) {
      await openCart(page, 1, product.cartId);
      await expect.poll(() => methodOfferCount(page, customerName), {
        message: `${product.name} (${product.id}) should offer ${customerName}`,
      }).toBeGreaterThan(0);
    }

    await openCart(page, 1, PRODUCT_ID);
    await expect.poll(() => methodOfferCount(page, customerName)).toBe(0);
    await proceedToCheckout(page);
    await assertHealthy(page);
  });

  test('19 free shipping requires both Cheque and a New Arrivals product', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    note(testInfo, 'Match All: Cheque with the T-shirt stays hidden, and a New Arrivals product stays hidden until Cheque is selected.');
    const title = `rel-both-title-${Date.now()}`;
    const customerName = `rel-both-${Date.now()}`;
    await startFreeMethod(page, title, customerName);
    await addShippingRule(page, 'tag', NEW_ARRIVAL_TAG_ID);
    await addShippingRule(page, 'payment_method', 'cheque');
    await submitMethod(page);

    await openCart(page, 1, NEW_ARRIVAL_PRODUCTS[1].cartId);
    await proceedToCheckout(page);
    await choosePayment(page, 'bacs');
    await expect.poll(() => methodOfferCount(page, customerName)).toBe(0);
    await choosePayment(page, 'cheque');
    await expect.poll(() => methodOfferCount(page, customerName)).toBeGreaterThan(0);

    await openCart(page, 1, PRODUCT_ID);
    await proceedToCheckout(page);
    await choosePayment(page, 'cheque');
    await expect.poll(() => methodOfferCount(page, customerName)).toBe(0);
  });

  test('20 free shipping requires the coupon and a quantity of at least 2', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    note(testInfo, 'Match All: one item with the coupon stays hidden, and two items without the coupon stay hidden.');
    const code = `relqty${Date.now()}`;
    const title = `rel-qty-title-${Date.now()}`;
    const customerName = `rel-qty-${Date.now()}`;
    const coupon = await createCoupon(page, code);
    await startFreeMethod(page, title, customerName);
    await addShippingRule(page, 'coupon', coupon);
    await addShippingRule(page, 'quantity', '2', 'greater_equal_to');
    await submitMethod(page);

    await openCart(page, 1);
    await expect.poll(() => methodOfferCount(page, customerName)).toBe(0);
    await applyCoupon(page, code);
    await expect.poll(() => methodOfferCount(page, customerName)).toBe(0);
    await page.locator('a.woocommerce-remove-coupon').click();
    await expect(page.locator('.blockUI:visible, .processing:visible')).toHaveCount(0);
    await expect.poll(() => methodOfferCount(page, customerName)).toBe(0);

    await page.locator('input.qty').fill('2');
    await page.getByRole('button', { name: 'Update cart' }).click();
    await expect(page.locator('.blockUI:visible, .processing:visible')).toHaveCount(0);
    await expect.poll(() => methodOfferCount(page, customerName)).toBe(0);
    await applyCoupon(page, code);
    await expect.poll(() => methodOfferCount(page, customerName)).toBeGreaterThan(0);
    await proceedToCheckout(page);
    await expect.poll(() => methodOfferCount(page, customerName)).toBeGreaterThan(0);
  });

});
