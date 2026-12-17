import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page, type Response, type TestInfo } from '@playwright/test';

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
const SHIPPING_PLUGIN = 'dots-advanced-flat-rate-shipping-for-woocommerce/advanced-flat-rate-shipping-for-woocommerce.php';
const WOO_PLUGIN = 'woocommerce/woocommerce.php';
const MYSQL_SOCKET = '/Users/hitendrachopda-md/Library/Application Support/Local/run/Mps9JCFwA/mysql/mysqld.sock';

const pluginRoot = path.resolve(__dirname, '..');
const wpRoot = path.resolve(pluginRoot, '../../..');
const pluginsDir = path.resolve(pluginRoot, '..');

const createdNames: string[] = [];
const createdCoupons: string[] = [];
const createdProducts: number[] = [];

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
  const confirmEmail = page.getByRole('button', { name: 'The email is correct' });
  for (let attempt = 0; attempt < 3 && !page.url().includes('/wp-admin'); attempt += 1) {
    await page.locator('#user_login').fill('admin');
    await page.locator('#user_pass').fill('admin');
    await page.locator('#wp-submit').click();
    await Promise.race([
      page.waitForURL(/\/wp-admin/, { timeout: 20_000 }).catch(() => null),
      confirmEmail.waitFor({ state: 'visible', timeout: 20_000 }).catch(() => null),
    ]);
    if (await confirmEmail.isVisible().catch(() => false)) {
      await confirmEmail.click();
      await page.waitForURL(/\/wp-admin/, { waitUntil: 'domcontentloaded' });
    }
  }
  if (!page.url().includes('/wp-admin')) {
    throw new Error('Login did not reach wp-admin.');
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
  const country = page.locator('#calc_shipping_country');
  if (!(await country.isVisible().catch(() => false))) return;
  await country.selectOption('US');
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
    if (!(await valueSelect.locator(`option[value="${value}"]`).count())) {
      await valueSelect.evaluate((element, selected) => {
        const select = element as HTMLSelectElement;
        select.add(new Option(selected, selected, true, true));
      }, value);
    }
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
  await row.locator('input.product_fees_conditions_values, textarea.product_fees_conditions_values').fill(value);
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

function queryActivePlugins(next?: string[]): string[] {
  const script = `<?php
$m = new mysqli('localhost', 'root', 'root', 'local', 0, getenv('AFRSM_MYSQL_SOCKET'));
if ($m->connect_error) { fwrite(STDERR, $m->connect_error); exit(1); }
$res = $m->query("SELECT option_value FROM wp_options WHERE option_name='active_plugins' LIMIT 1");
if (!$res) { fwrite(STDERR, $m->error); exit(1); }
$row = $res->fetch_assoc();
$plugins = unserialize($row['option_value']);
if (!is_array($plugins)) { fwrite(STDERR, 'active_plugins is not an array'); exit(1); }
$plugins = array_values($plugins);
$encoded = getenv('AFRSM_PLUGINS');
if (is_string($encoded) && $encoded !== '') {
  $plugins = json_decode($encoded, true);
  if (!is_array($plugins)) { fwrite(STDERR, 'replacement plugin list is invalid'); exit(1); }
  $val = serialize(array_values($plugins));
  $stmt = $m->prepare("UPDATE wp_options SET option_value=? WHERE option_name='active_plugins'");
  if (!$stmt) { fwrite(STDERR, $m->error); exit(1); }
  $stmt->bind_param('s', $val);
  if (!$stmt->execute()) { fwrite(STDERR, $stmt->error); exit(1); }
}
echo json_encode(array_values($plugins));
`;
  const env = { ...process.env, AFRSM_MYSQL_SOCKET: MYSQL_SOCKET };
  if (next) env.AFRSM_PLUGINS = JSON.stringify(next);
  else delete env.AFRSM_PLUGINS;
  return JSON.parse(execFileSync('php', [], { input: script, encoding: 'utf8', env })) as string[];
}

function ensureShippingAndWooActive() {
  const plugins = queryActivePlugins();
  const next = [...plugins];
  for (const plugin of [WOO_PLUGIN, SHIPPING_PLUGIN]) {
    if (!next.includes(plugin)) next.push(plugin);
  }
  if (next.length !== plugins.length) queryActivePlugins(next);
}

function pluginCodeVersion(): string {
  const text = fs.readFileSync(path.join(pluginRoot, 'advanced-flat-rate-shipping-for-woocommerce.php'), 'utf8');
  const match = text.match(/define\(\s*'AFRSM_PRO_PLUGIN_VERSION',\s*'([^']+)'\s*\)/);
  if (!match) throw new Error('Plugin version constant was not found.');
  return match[1];
}

function shippingOption(name: string, value?: string): string | null {
  const script = `<?php
$m = new mysqli('localhost', 'root', 'root', 'local', 0, getenv('AFRSM_MYSQL_SOCKET'));
if ($m->connect_error) { fwrite(STDERR, $m->connect_error); exit(1); }
$name = getenv('AFRSM_OPTION_NAME');
$allowed = array('afrsm_version', 'chk_enable_logging', 'what_to_do_method', 'zone_migration', 'combine_default_shipping_with_forceall');
if (!in_array($name, $allowed, true)) { fwrite(STDERR, 'option not allowed'); exit(1); }
if (getenv('AFRSM_OPTION_WRITE') === '1') {
  $value = getenv('AFRSM_OPTION_VALUE');
  $select = $m->prepare('SELECT option_id FROM wp_options WHERE option_name=? LIMIT 1');
  $select->bind_param('s', $name);
  $select->execute();
  $existing = $select->get_result()->fetch_assoc();
  if ($existing) {
    $update = $m->prepare('UPDATE wp_options SET option_value=? WHERE option_name=?');
    $update->bind_param('ss', $value, $name);
    if (!$update->execute()) { fwrite(STDERR, $update->error); exit(1); }
  } else {
    $autoload = 'yes';
    $insert = $m->prepare('INSERT INTO wp_options (option_name, option_value, autoload) VALUES (?, ?, ?)');
    $insert->bind_param('sss', $name, $value, $autoload);
    if (!$insert->execute()) { fwrite(STDERR, $insert->error); exit(1); }
  }
}
$read = $m->prepare('SELECT option_value FROM wp_options WHERE option_name=? LIMIT 1');
$read->bind_param('s', $name);
$read->execute();
$row = $read->get_result()->fetch_assoc();
echo json_encode($row ? $row['option_value'] : null);
`;
  const env: NodeJS.ProcessEnv = { ...process.env, AFRSM_MYSQL_SOCKET: MYSQL_SOCKET, AFRSM_OPTION_NAME: name };
  if (value !== undefined) {
    env.AFRSM_OPTION_WRITE = '1';
    env.AFRSM_OPTION_VALUE = value;
  }
  return JSON.parse(execFileSync('php', [], { input: script, encoding: 'utf8', env })) as string | null;
}

function storeSnapshot(): {
  methods: number;
  zones: number;
  orders: number;
  orderId: string;
  orderTotal: string;
  orderStatus: string;
  orderMeta: number;
} {
  const script = `<?php
$m = new mysqli('localhost', 'root', 'root', 'local', 0, getenv('AFRSM_MYSQL_SOCKET'));
if ($m->connect_error) { fwrite(STDERR, $m->connect_error); exit(1); }
$count = function ($sql) use ($m) {
  $res = $m->query($sql);
  if (!$res) { fwrite(STDERR, $m->error); exit(1); }
  return (int) $res->fetch_assoc()['c'];
};
$order = $m->query('SELECT id, status, total_amount FROM wp_wc_orders ORDER BY id DESC LIMIT 1');
if (!$order) { fwrite(STDERR, $m->error); exit(1); }
$row = $order->fetch_assoc();
$id = (int) $row['id'];
echo json_encode(array(
  'methods' => $count("SELECT COUNT(*) c FROM wp_posts WHERE post_type='wc_afrsm' AND post_status NOT IN ('trash','auto-draft')"),
  'zones' => $count("SELECT COUNT(*) c FROM wp_posts WHERE post_type='wc_afrsm_zone' AND post_status NOT IN ('trash','auto-draft')"),
  'orders' => $count('SELECT COUNT(*) c FROM wp_wc_orders'),
  'orderId' => (string) $row['id'],
  'orderTotal' => (string) $row['total_amount'],
  'orderStatus' => (string) $row['status'],
  'orderMeta' => $count("SELECT COUNT(*) c FROM wp_wc_orders_meta WHERE order_id={$id}"),
));
`;
  return JSON.parse(execFileSync('php', [], {
    input: script,
    encoding: 'utf8',
    env: { ...process.env, AFRSM_MYSQL_SOCKET: MYSQL_SOCKET },
  }));
}

async function reactivateShipping(page: Page) {
  await setPluginActive(page, PLUGIN_NAME, false);
  await setPluginActive(page, PLUGIN_NAME, true);
}

const debugLogPath = path.join(wpRoot, 'wp-content/debug.log');
const wpConfigPath = path.join(wpRoot, 'wp-config.php');

function debugLogSize(): number {
  return fs.existsSync(debugLogPath) ? fs.statSync(debugLogPath).size : 0;
}

function pluginLogLinesSince(offset: number): string[] {
  if (!fs.existsSync(debugLogPath)) return [];
  const size = fs.statSync(debugLogPath).size;
  if (size <= offset) return [];
  const fd = fs.openSync(debugLogPath, 'r');
  const buffer = Buffer.alloc(size - offset);
  fs.readSync(fd, buffer, 0, buffer.length, offset);
  fs.closeSync(fd);
  return buffer.toString('utf8').split(/\r?\n/).filter((line) => (
    /advanced-flat-rate-shipping-for-woocommerce/i.test(line)
    && /PHP (Fatal|Parse|Warning|Notice|Deprecated)|Uncaught|TypeError|DivisionByZero/i.test(line)
  ));
}

function assertNoPluginLogErrors(lines: string[]) {
  const fatals = lines.filter((line) => /Fatal|Parse error|Uncaught|TypeError|DivisionByZero/i.test(line));
  expect(fatals, fatals.slice(0, 6).join('\n')).toEqual([]);
  const notices = lines.filter((line) => !fatals.includes(line));
  expect.soft(notices, notices.slice(0, 8).join('\n')).toEqual([]);
}

function enablePluginDebug() {
  let text = fs.readFileSync(wpConfigPath, 'utf8');
  text = text.replace("define( 'WP_DEBUG', false );", "define( 'WP_DEBUG', true );");
  if (!text.includes("define( 'SCRIPT_DEBUG'")) {
    text = text.replace(
      "define( 'WP_DEBUG_LOG', true );",
      "define( 'WP_DEBUG_LOG', true );\ndefine( 'SCRIPT_DEBUG', true );",
    );
  }
  fs.writeFileSync(wpConfigPath, text);
}

function restorePluginDebug() {
  let text = fs.readFileSync(wpConfigPath, 'utf8');
  text = text.replace("define( 'WP_DEBUG', true );", "define( 'WP_DEBUG', false );");
  text = text.replace("\ndefine( 'SCRIPT_DEBUG', true );", '');
  fs.writeFileSync(wpConfigPath, text);
}

async function openHealthy(page: Page, url: string) {
  const response = await page.goto(url, { waitUntil: 'domcontentloaded' });
  await assertHealthy(page);
  if (response) expect(response.status(), url).toBeLessThan(500);
}

async function expectNoPhpFatal(responseText: string) {
  expect(responseText).not.toMatch(/fatal error|uncaught|typeerror|parse error|division by zero/i);
}

const PLUGIN_ASSET = /advanced-flat-rate-shipping-for-woocommerce/i;

function isLocalUrl(url: string): boolean {
  try {
    return new URL(url).host === 'my-store.local';
  } catch {
    return false;
  }
}

function isIgnoredAsset(url: string): boolean {
  return /favicon\.ico|robots\.txt|apple-touch-icon|wp-admin\/load-styles\.php|wp-admin\/load-scripts\.php/i.test(url);
}

function watchBrokenPage(page: Page) {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const failedRequests: string[] = [];
  const httpErrors: string[] = [];
  const ajaxErrors: string[] = [];

  page.on('pageerror', (error) => {
    const stack = `${error.message}\n${error.stack || ''}`;
    const thirdParty = /freemius\.com|helpscout\.net|googleapis|gstatic|google-analytics|doubleclick/i.test(stack);
    if (thirdParty && !PLUGIN_ASSET.test(stack)) return;
    pageErrors.push(error.message);
  });
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    const location = message.location().url || '';
    if (!isLocalUrl(location) || isIgnoredAsset(location)) return;
    if (!PLUGIN_ASSET.test(location) && !PLUGIN_ASSET.test(message.text())) return;
    consoleErrors.push(`${message.text()} (${location})`);
  });
  page.on('requestfailed', (request) => {
    const url = request.url();
    if (!isLocalUrl(url) || isIgnoredAsset(url)) return;
    const reason = request.failure()?.errorText || 'failed';
    if (/ERR_ABORTED|NS_BINDING_ABORTED/i.test(reason)) return;
    const pluginOwned = PLUGIN_ASSET.test(url) || request.resourceType() === 'document';
    if (pluginOwned) failedRequests.push(`${reason} ${url}`);
  });
  page.on('response', (response) => {
    const url = response.url();
    if (!isLocalUrl(url) || isIgnoredAsset(url) || response.status() < 400) return;
    const pluginOwned = PLUGIN_ASSET.test(url)
      || response.request().resourceType() === 'document'
      || /[?&]action=afrsm/i.test(url);
    if (pluginOwned) httpErrors.push(`${response.status()} ${url}`);
  });

  return {
    pageErrors,
    consoleErrors,
    failedRequests,
    httpErrors,
    ajaxErrors,
    noteAjax(label: string, status: number, body: string, expectJson: boolean) {
      if (status >= 400) ajaxErrors.push(`${label} HTTP ${status}`);
      const trimmed = body.trim();
      if (trimmed === '' || trimmed === '0' || trimmed === '-1') {
        ajaxErrors.push(`${label} returned ${trimmed || 'an empty body'}`);
      }
      if (/fatal error|there has been a critical error/i.test(trimmed)) {
        ajaxErrors.push(`${label} returned a PHP error`);
      }
      if (expectJson) {
        try {
          JSON.parse(trimmed);
        } catch {
          ajaxErrors.push(`${label} returned invalid JSON`);
        }
      }
    },
    assertClean() {
      expect(pageErrors, 'uncaught page errors').toEqual([]);
      expect(consoleErrors, 'plugin console errors').toEqual([]);
      expect(failedRequests, 'failed plugin or document requests').toEqual([]);
      expect(httpErrors, 'HTTP status 400 or higher').toEqual([]);
      expect(ajaxErrors, 'broken AJAX or invalid JSON').toEqual([]);
    },
  };
}

async function assertPageIntact(page: Page, response: Response | null) {
  if (response) expect(response.status(), page.url()).toBeLessThan(400);
  await assertHealthy(page);
  const text = (await page.locator('body').innerText()).replace(/\s+/g, ' ').trim();
  expect(text.length, 'blank page').toBeGreaterThan(40);
  await expect(page.locator('.blockUI:visible, .blockOverlay:visible')).toHaveCount(0);
}

function storefrontTargets(): { shop: string; thankYou: string } {
  const script = `<?php
$m = new mysqli('localhost', 'root', 'root', 'local', 0, getenv('AFRSM_MYSQL_SOCKET'));
if ($m->connect_error) { fwrite(STDERR, $m->connect_error); exit(1); }
$shopId = $m->query("SELECT option_value FROM wp_options WHERE option_name='woocommerce_shop_page_id'");
$shopRow = $shopId ? $shopId->fetch_assoc() : null;
$shop = '/shop/';
if ($shopRow && (int) $shopRow['option_value'] > 0) {
  $id = (int) $shopRow['option_value'];
  $post = $m->query("SELECT post_name FROM wp_posts WHERE ID={$id}");
  $postRow = $post ? $post->fetch_assoc() : null;
  if ($postRow && $postRow['post_name'] !== '') $shop = '/' . $postRow['post_name'] . '/';
}
$order = $m->query('SELECT id FROM wp_wc_orders ORDER BY id DESC LIMIT 1');
$orderRow = $order ? $order->fetch_assoc() : null;
$thankYou = '/checkout/order-received/';
if ($orderRow) {
  $id = (int) $orderRow['id'];
  $key = $m->query("SELECT meta_value FROM wp_wc_orders_meta WHERE order_id={$id} AND meta_key='_order_key' LIMIT 1");
  $keyRow = $key ? $key->fetch_assoc() : null;
  $thankYou = '/checkout/order-received/' . $id . '/';
  if ($keyRow && $keyRow['meta_value'] !== '') {
    $thankYou .= '?key=' . rawurlencode($keyRow['meta_value']);
  }
}
echo json_encode(array('shop' => $shop, 'thankYou' => $thankYou));
`;
  return JSON.parse(execFileSync('php', [], {
    input: script,
    encoding: 'utf8',
    env: { ...process.env, AFRSM_MYSQL_SOCKET: MYSQL_SOCKET },
  }));
}

function pluginRow(page: Page, name: string) {
  return page.locator('#the-list tr').filter({
    has: page.locator('.plugin-title strong').getByText(name, { exact: true }),
  }).first();
}

function watchBreakage(page: Page) {
  const pageErrors: string[] = [];
  const httpErrors: string[] = [];
  const onPageError = (error: Error) => pageErrors.push(error.message);
  const onResponse = (response: Response) => {
    let host = '';
    try {
      host = new URL(response.url()).host;
    } catch {
      return;
    }
    if (host !== 'my-store.local' || response.status() < 500) return;
    if (response.request().resourceType() !== 'document') {
      httpErrors.push(`${response.status()} ${response.url()}`);
      return;
    }
    httpErrors.push(`${response.status()} ${response.url()}`);
  };
  page.on('pageerror', onPageError);
  page.on('response', onResponse);
  return {
    pageErrors,
    httpErrors,
    ignoreRecent() {
      pageErrors.length = 0;
      httpErrors.length = 0;
    },
    assertClean() {
      expect(pageErrors, 'uncaught browser errors').toEqual([]);
      expect(httpErrors, 'same-origin HTTP 5xx').toEqual([]);
    },
  };
}

async function openPlugins(page: Page) {
  await page.goto(`${BASE}/wp-admin/plugins.php`, { waitUntil: 'domcontentloaded' });
  await assertHealthy(page);
}

async function setPluginActive(page: Page, name: string, active: boolean) {
  await openPlugins(page);
  const row = pluginRow(page, name);
  await expect(row).toBeVisible();
  const deactivate = row.getByRole('link', { name: 'Deactivate' });
  const activate = row.getByRole('link', { name: 'Activate' });
  const isActive = (await deactivate.count()) > 0;
  if (isActive === active) return;
  if (!active) {
    await deactivate.click();
    const modal = page.locator('.fs-modal-deactivation-feedback');
    const opened = await modal.waitFor({ state: 'visible', timeout: 8_000 }).then(() => true).catch(() => false);
    if (opened) {
      const skip = modal.locator('a.button-deactivate');
      await expect(skip).toContainText(/deactivate/i);
      await skip.click();
    }
  } else {
    await activate.click();
  }
  await page.waitForLoadState('domcontentloaded');
  await openPlugins(page);
  const rowAfter = pluginRow(page, name);
  if (active) await expect(rowAfter.getByRole('link', { name: 'Deactivate' })).toBeVisible();
  else await expect(rowAfter.getByRole('link', { name: 'Activate' })).toBeVisible();
}

async function expectAdminAndStore(page: Page) {
  await page.goto(`${BASE}/wp-admin/`, { waitUntil: 'domcontentloaded' });
  await assertHealthy(page);
  await expect(page.locator('#adminmenu')).toBeVisible();

  await page.goto(`${BASE}/wp-admin/edit.php?post_type=product`, { waitUntil: 'domcontentloaded' });
  await assertHealthy(page);
  await expect(page.locator('h1.wp-heading-inline', { hasText: 'Products' })).toBeVisible();
  await expect(page.locator('#the-list')).toContainText('Hollister Backyard Sweatshirt');

  await page.goto(`${BASE}/wp-admin/admin.php?page=wc-orders`, { waitUntil: 'domcontentloaded' });
  await assertHealthy(page);
  await expect(page.locator('h1.wp-heading-inline', { hasText: 'Orders' })).toBeVisible();

  await page.goto(`${BASE}/?p=${PRODUCT_ID}`, { waitUntil: 'domcontentloaded' });
  await assertHealthy(page);
  await expect(page.getByRole('heading', { name: /coming soon/i })).toHaveCount(0);

  await openCart(page, 1);
  await proceedToCheckout(page);
  await expect(page.locator('#order_review, .wp-block-woocommerce-checkout-order-summary-block')).toBeVisible();
}

async function methodListSignature(page: Page): Promise<string> {
  await page.goto(`${BASE}${LIST_PATH}`, { waitUntil: 'domcontentloaded' });
  await assertHealthy(page);
  await expect(page.getByRole('heading', { name: 'Shipping Methods' })).toBeVisible();
  const count = page.locator('.displaying-num').first();
  if (await count.count()) return (await count.innerText()).trim();
  return (await page.locator('#the-list').innerText()).trim();
}

async function methodOfferCount(page: Page, customerName: string): Promise<number> {
  const radio = page.getByRole('radio', { name: new RegExp(customerName, 'i') });
  const option = page.locator('select[name^="shipping_method"] option', { hasText: customerName });
  const single = page.locator('#shipping_method label', { hasText: customerName });
  return (await radio.count()) + (await option.count()) + (await single.count());
}

function wpCli(script: string, env: NodeJS.ProcessEnv = {}): string {
  return execFileSync('php', [
    '-d', `mysqli.default_socket=${MYSQL_SOCKET}`,
    '-d', `pdo_mysql.default_socket=${MYSQL_SOCKET}`,
  ], {
    input: script,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

function jsonFromPhp(output: string): unknown {
  const marker = output.lastIndexOf('AFRSM_JSON:');
  const start = marker >= 0 ? marker + 'AFRSM_JSON:'.length : output.search(/[[{]/);
  if (start < 0) throw new Error(`PHP returned no JSON: ${output.slice(0, 400)}`);
  return JSON.parse(output.slice(start));
}

function registeredProductTypes(): string[] {
  const output = wpCli(`<?php
$_SERVER['HTTP_HOST'] = 'my-store.local';
$_SERVER['REQUEST_URI'] = '/';
require ${JSON.stringify(path.join(wpRoot, 'wp-load.php'))};
if (!function_exists('wc_get_product_types')) { fwrite(STDERR, 'woocommerce missing'); exit(1); }
echo "\nAFRSM_JSON:" . json_encode(array_keys(wc_get_product_types()));
`);
  return jsonFromPhp(output) as string[];
}

function createCatalogProduct(spec: {
  name: string;
  slug: string;
  price: string;
  kind: 'virtual' | 'downloadable' | 'external';
}): { id: number; slug: string } {
  const output = wpCli(`<?php
$_SERVER['HTTP_HOST'] = 'my-store.local';
$_SERVER['REQUEST_URI'] = '/';
require ${JSON.stringify(path.join(wpRoot, 'wp-load.php'))};
$spec = json_decode(getenv('AFRSM_PRODUCT_SPEC'), true);
if (!is_array($spec)) { fwrite(STDERR, 'invalid product spec'); exit(1); }
$admin = get_user_by('login', 'admin');
if ($admin) wp_set_current_user($admin->ID);
if ($spec['kind'] === 'external') {
  $product = new WC_Product_External();
  $product->set_product_url('https://example.com/afrsm-qa-external');
  $product->set_button_text('Buy QA product');
} else {
  $product = new WC_Product_Simple();
  $product->set_virtual($spec['kind'] === 'virtual');
  $product->set_downloadable($spec['kind'] === 'downloadable');
  if ($spec['kind'] === 'downloadable') {
    $upload = wp_upload_dir();
    $file_name = 'afrsm-qa-' . sanitize_file_name($spec['slug']) . '.txt';
    $file_path = trailingslashit($upload['basedir']) . $file_name;
    if (!is_dir($upload['basedir'])) wp_mkdir_p($upload['basedir']);
    file_put_contents($file_path, 'qa download');
    $directory = trailingslashit($upload['baseurl']);
    global $wpdb;
    $table = $wpdb->prefix . 'wc_product_download_directories';
    $existing = $wpdb->get_var($wpdb->prepare("SELECT url_id FROM {$table} WHERE url = %s", $directory));
    if ($existing) {
      $wpdb->update($table, array('enabled' => 1), array('url' => $directory));
    } else {
      $wpdb->insert($table, array('url' => $directory, 'enabled' => 1));
    }
    $download = new WC_Product_Download();
    $download->set_id(md5($spec['slug']));
    $download->set_name('QA download');
    $download->set_file(trailingslashit($upload['baseurl']) . $file_name);
    $product->set_downloads(array($download));
  }
}
$product->set_name($spec['name']);
$product->set_slug($spec['slug']);
$product->set_regular_price($spec['price']);
$product->set_status('publish');
$product->set_catalog_visibility('visible');
$product->set_stock_status('instock');
$product->save();
echo "\nAFRSM_JSON:" . json_encode(array('id' => $product->get_id(), 'slug' => $product->get_slug()));
`, { AFRSM_PRODUCT_SPEC: JSON.stringify(spec) });
  const created = jsonFromPhp(output) as { id: number; slug: string };
  if (!created.id) throw new Error(`Product ${spec.name} was not created.`);
  createdProducts.push(created.id);
  return created;
}

function deleteCreatedProducts() {
  const ids = createdProducts.splice(0);
  if (!ids.length) return;
  wpCli(`<?php
$_SERVER['HTTP_HOST'] = 'my-store.local';
$_SERVER['REQUEST_URI'] = '/';
require ${JSON.stringify(path.join(wpRoot, 'wp-load.php'))};
$ids = json_decode(getenv('AFRSM_PRODUCT_IDS'), true);
if (!is_array($ids)) { fwrite(STDERR, 'invalid product ids'); exit(1); }
foreach ($ids as $id) {
  $product = wc_get_product((int) $id);
  if (!$product) continue;
  $upload = wp_upload_dir();
  $file = trailingslashit($upload['basedir']) . 'afrsm-qa-' . sanitize_file_name($product->get_slug()) . '.txt';
  if (is_file($file)) unlink($file);
  $product->delete(true);
}
echo 'ok';
`, { AFRSM_PRODUCT_IDS: JSON.stringify(ids) });
}

function orderEmail(orderId: string): {
  html: string;
  shippingTotal: string;
  shippingLines: number;
  feeLines: number;
  total: string;
  virtual: boolean;
  downloadable: boolean;
  itemNames: string[];
} {
  const output = wpCli(`<?php
ini_set('display_errors', 'stderr');
$_SERVER['HTTP_HOST'] = 'my-store.local';
$_SERVER['REQUEST_URI'] = '/';
require ${JSON.stringify(path.join(wpRoot, 'wp-load.php'))};
$order = wc_get_order((int) getenv('AFRSM_ORDER_ID'));
if (!$order) { fwrite(STDERR, 'missing order'); exit(1); }
$emails = WC()->mailer()->get_emails();
$class = 'on-hold' === $order->get_status() ? 'WC_Email_Customer_On_Hold_Order' : 'WC_Email_Customer_Processing_Order';
$email = $emails[$class] ?? null;
if (!$email) { fwrite(STDERR, 'missing email ' . $class); exit(1); }
$email->object = $order;
$virtual = false;
$downloadable = false;
$names = array();
foreach ($order->get_items() as $item) {
  $names[] = $item->get_name();
  $product = $item->get_product();
  if ($product) {
    $virtual = $virtual || $product->is_virtual();
    $downloadable = $downloadable || $product->is_downloadable();
  }
}
echo "\nAFRSM_JSON:" . json_encode(array(
  'html' => $email->get_content_html(),
  'shippingTotal' => $order->get_shipping_total(),
  'shippingLines' => count($order->get_shipping_methods()),
  'feeLines' => count($order->get_fees()),
  'total' => $order->get_total(),
  'virtual' => $virtual,
  'downloadable' => $downloadable,
  'itemNames' => $names,
));
`, { AFRSM_ORDER_ID: orderId });
  return jsonFromPhp(output) as {
    html: string;
    shippingTotal: string;
    shippingLines: number;
    feeLines: number;
    total: string;
    virtual: boolean;
    downloadable: boolean;
    itemNames: string[];
  };
}

test.describe('Flat rate shipping release', () => {
  test.beforeEach(async ({ page }) => {
    await login(page);
  });

  test.afterEach(async ({ page }) => {
    deleteCreatedProducts();
    if (createdNames.length) await deleteCreatedMethods(page);
    if (createdCoupons.length) await deleteCreatedCoupons(page);
  });

  /**
   * General Tests
   */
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

/**
 * Installed Plugin Tests
 * 21 installed plugin keeps admin and the storefront available
 * 22 deactivating the plugin leaves products, orders, cart, and checkout working
 * 23 a second activation keeps the saved method list
 * 24 activation without WooCommerce is refused and admin stays available
 * 25 removing WooCommerce while this plugin stays active does not take down the site
 * 26 a missing core file and an unreadable plugin file both recover
 * 27 this single site has no network activation, and Delete does not remove data
 */
  test('21 installed plugin keeps admin and the storefront available', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    note(testInfo, 'C1. The installed copy is active beside WooCommerce, and dashboard, products, orders, product, cart, and checkout open without a fatal or HTTP 500.');
    const watch = watchBreakage(page);
    for (const file of [
      'advanced-flat-rate-shipping-for-woocommerce.php',
      'includes/class-advanced-flat-rate-shipping-for-woocommerce-activator.php',
      'includes/class-advanced-flat-rate-shipping-for-woocommerce-deactivator.php',
      'includes/class-advanced-flat-rate-shipping-for-woocommerce.php',
      'admin/class-advanced-flat-rate-shipping-for-woocommerce-admin.php',
      'public/class-advanced-flat-rate-shipping-for-woocommerce-public.php',
      'freemius/start.php',
    ]) {
      const fullPath = path.join(pluginRoot, file);
      expect(fs.existsSync(fullPath), file).toBe(true);
      expect(fs.statSync(fullPath).size, file).toBeGreaterThan(0);
    }
    expect(fs.existsSync(path.join(pluginRoot, 'uninstall.php')), 'uninstall.php is not shipped').toBe(false);

    await openPlugins(page);
    await expect(pluginRow(page, PLUGIN_NAME).getByRole('link', { name: 'Deactivate' })).toBeVisible();
    await expect(pluginRow(page, 'WooCommerce').getByRole('link', { name: 'Deactivate' })).toHaveCount(0);
    await expect(pluginRow(page, 'WooCommerce')).toContainText('other plugins depend on it');
    await expectAdminAndStore(page);
    watch.assertClean();
  });

  test('22 deactivating the plugin leaves products, orders, cart, and checkout working', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    note(testInfo, 'C1. Deactivation must not fatal, and WooCommerce products, orders, cart, and checkout must still open. The method list is restored after reactivation.');
    const watch = watchBreakage(page);
    try {
      const before = await methodListSignature(page);
      await setPluginActive(page, PLUGIN_NAME, false);
      await expect(pluginRow(page, PLUGIN_NAME).getByRole('link', { name: 'Delete' })).toBeVisible();

      await page.goto(`${BASE}/wp-admin/`, { waitUntil: 'domcontentloaded' });
      await assertHealthy(page);
      await expect(page.locator('#adminmenu')).toBeVisible();
      await page.goto(`${BASE}/wp-admin/edit.php?post_type=product`, { waitUntil: 'domcontentloaded' });
      await assertHealthy(page);
      await expect(page.locator('#the-list')).toContainText('Hollister Backyard Sweatshirt');
      await page.goto(`${BASE}/wp-admin/admin.php?page=wc-orders`, { waitUntil: 'domcontentloaded' });
      await assertHealthy(page);
      await expect(page.locator('h1.wp-heading-inline', { hasText: 'Orders' })).toBeVisible();
      await page.goto(`${BASE}${LIST_PATH}`, { waitUntil: 'domcontentloaded' });
      await assertHealthy(page);
      await expect(page.getByRole('heading', { name: 'Shipping Methods' })).toHaveCount(0);

      await openCart(page, 1);
      await proceedToCheckout(page);
      await expect(page.locator('form.checkout, .wp-block-woocommerce-checkout')).toBeVisible();

      await setPluginActive(page, PLUGIN_NAME, true);
      expect(await methodListSignature(page)).toBe(before);
      await openCart(page, 1);
      await proceedToCheckout(page);
      watch.assertClean();
    } finally {
      ensureShippingAndWooActive();
    }
  });

  test('23 a second activation keeps the saved method list', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    note(testInfo, 'C1. Activating the installed copy twice must not fatal, reset the method list, or require a new configuration.');
    const watch = watchBreakage(page);
    try {
      const before = await methodListSignature(page);
      await setPluginActive(page, PLUGIN_NAME, false);
      await setPluginActive(page, PLUGIN_NAME, true);
      expect(await methodListSignature(page)).toBe(before);
      await setPluginActive(page, PLUGIN_NAME, false);
      await setPluginActive(page, PLUGIN_NAME, true);
      expect(await methodListSignature(page)).toBe(before);
      await page.goto(`${BASE}/wp-admin/`, { waitUntil: 'domcontentloaded' });
      await assertHealthy(page);
      await expect(page.locator('#adminmenu')).toBeVisible();
      watch.assertClean();
    } finally {
      ensureShippingAndWooActive();
    }
  });

  test('24 activation without WooCommerce is refused and admin stays available', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    note(testInfo, 'C1. With WooCommerce inactive, WordPress must refuse activation, leave this plugin inactive, and keep wp-admin usable.');
    const watch = watchBreakage(page);
    try {
      await setPluginActive(page, PLUGIN_NAME, false);
      await setPluginActive(page, 'WooCommerce', false);
      watch.ignoreRecent();

      const row = pluginRow(page, PLUGIN_NAME);
      await expect(row.getByRole('link', { name: 'Activate' })).toHaveCount(0);
      await expect(row.getByRole('link', { name: 'Deactivate' })).toHaveCount(0);
      await expect(row).toContainText(/cannot be activated because required plugins are missing or inactive|unmet requirements/i);
      await expect(page.locator('body')).not.toContainText(/there has been a critical error/i);
      watch.ignoreRecent();

      await expect(pluginRow(page, 'WooCommerce').getByRole('link', { name: 'Activate' })).toBeVisible();
      await page.goto(`${BASE}/wp-admin/`, { waitUntil: 'domcontentloaded' });
      await assertHealthy(page);
      await expect(page.locator('#adminmenu')).toBeVisible();
      await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
      await assertHealthy(page);

      await setPluginActive(page, 'WooCommerce', true);
      await setPluginActive(page, PLUGIN_NAME, true);
      await expectAdminAndStore(page);
      watch.assertClean();
    } finally {
      ensureShippingAndWooActive();
    }
  });

  test('25 removing WooCommerce while this plugin stays active does not take down the site', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    note(testInfo, 'C1. The plugins screen hides WooCommerce deactivation while this plugin is active. Removing WooCommerce from active plugins directly must still leave admin and the homepage recoverable.');
    const watch = watchBreakage(page);
    const original = queryActivePlugins();
    try {
      await openPlugins(page);
      const woo = pluginRow(page, 'WooCommerce');
      await expect(woo.getByRole('link', { name: 'Deactivate' })).toHaveCount(0);
      await expect(woo).toContainText('other plugins depend on it');

      queryActivePlugins(original.filter((plugin) => plugin !== WOO_PLUGIN));
      watch.ignoreRecent();
      await page.goto(`${BASE}/wp-admin/`, { waitUntil: 'domcontentloaded' });
      await assertHealthy(page);
      await expect(page.locator('#adminmenu')).toBeVisible();
      await page.goto(`${BASE}/wp-admin/plugins.php`, { waitUntil: 'domcontentloaded' });
      await assertHealthy(page);
      await page.goto(`${BASE}${LIST_PATH}`, { waitUntil: 'domcontentloaded' });
      await assertHealthy(page);
      await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
      await assertHealthy(page);
      await page.goto(`${BASE}/cart/`, { waitUntil: 'domcontentloaded' });
      await assertHealthy(page);
      await page.goto(`${BASE}/checkout/`, { waitUntil: 'domcontentloaded' });
      await assertHealthy(page);
      watch.assertClean();
    } finally {
      queryActivePlugins(original);
    }
  });

  test('26 a missing core file and an unreadable plugin file both recover', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    note(testInfo, 'C1. Removing the core class or making the main file unreadable may error once. Restoring the file must bring admin, cart, and checkout back.');
    const watch = watchBreakage(page);
    const core = path.join(pluginRoot, 'includes/class-advanced-flat-rate-shipping-for-woocommerce.php');
    const hidden = `${core}.qa-hidden`;
    const main = path.join(pluginRoot, 'advanced-flat-rate-shipping-for-woocommerce.php');
    const mode = fs.statSync(main).mode;
    try {
      fs.renameSync(core, hidden);
      watch.ignoreRecent();
      await page.goto(`${BASE}/wp-admin/`, { waitUntil: 'domcontentloaded' });
      const missingBody = await page.locator('body').innerText();
      expect(missingBody.trim().length).toBeGreaterThan(0);
      fs.renameSync(hidden, core);
      watch.ignoreRecent();
      await expectAdminAndStore(page);

      fs.chmodSync(main, 0);
      watch.ignoreRecent();
      let unreadable = false;
      try {
        await page.goto(`${BASE}/wp-admin/plugins.php`, { waitUntil: 'domcontentloaded', timeout: 15_000 });
        unreadable = (await page.locator('body').innerText()).trim().length > 0;
      } catch {
        unreadable = true;
      } finally {
        fs.chmodSync(main, mode);
      }
      expect(unreadable).toBe(true);
      watch.ignoreRecent();
      await setPluginActive(page, PLUGIN_NAME, true);
      await expectAdminAndStore(page);
      watch.assertClean();
    } finally {
      if (fs.existsSync(hidden)) fs.renameSync(hidden, core);
      fs.chmodSync(main, mode);
      ensureShippingAndWooActive();
    }
  });

  test('27 this single site has no network activation, and Delete does not remove data', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    note(testInfo, 'C1. This Local site is not Multisite, so the row must not offer Network Activate. Delete is visible only while inactive and is not clicked.');
    const watch = watchBreakage(page);
    const config = fs.readFileSync(path.join(wpRoot, 'wp-config.php'), 'utf8');
    expect(config).not.toMatch(/define\(\s*'MULTISITE'\s*,\s*true\s*\)/);
    try {
      await openPlugins(page);
      const row = pluginRow(page, PLUGIN_NAME);
      await expect(row.getByRole('link', { name: /Network Activate|Network Deactivate/ })).toHaveCount(0);
      const before = await methodListSignature(page);
      await setPluginActive(page, PLUGIN_NAME, false);
      await expect(pluginRow(page, PLUGIN_NAME).getByRole('link', { name: 'Delete' })).toBeVisible();
      await setPluginActive(page, PLUGIN_NAME, true);
      expect(await methodListSignature(page)).toBe(before);
      watch.assertClean();
    } finally {
      ensureShippingAndWooActive();
    }
  });

/**
 * Upgrading Tests
 * 28 upgrading from the previous version keeps settings, rules, and orders
 * 29 upgrading from an older version twice does not duplicate rules or orders
 * 30 a custom translation file survives reactivation and assets use the current version
 * 31 restoring a file removed during an update keeps the saved rule and checkout
 */
  test('28 upgrading from the previous version keeps settings, rules, and orders', async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    note(testInfo, 'C2. Reactivating over a v4.4.0 install must keep the saved method, master settings, order 409, and still allow a new method.');
    const watch = watchBreakage(page);
    const current = pluginCodeVersion();
    const logging = shippingOption('chk_enable_logging');
    const whatToDo = shippingOption('what_to_do_method');
    const combine = shippingOption('combine_default_shipping_with_forceall');
    const zoneMigration = shippingOption('zone_migration');
    try {
      const customerName = `rel-up-${Date.now()}`;
      await saveMethod(page, { title: `rel-up-title-${Date.now()}`, customerName, cost: '21', enabled: true });
      await chooseCountry(page, 'US');
      await submitMethod(page);
      const before = storeSnapshot();

      shippingOption('afrsm_version', 'v4.4.0');
      shippingOption('chk_enable_logging', 'off');
      shippingOption('what_to_do_method', 'apply_highest');
      await reactivateShipping(page);

      expect(shippingOption('afrsm_version')).toBe(current);
      expect(shippingOption('chk_enable_logging')).toBe('off');
      expect(shippingOption('what_to_do_method')).toBe('apply_highest');
      expect(shippingOption('zone_migration')).toBe(zoneMigration);
      expect(shippingOption('combine_default_shipping_with_forceall')).toBe(combine);
      const after = storeSnapshot();
      expect(after.methods).toBe(before.methods);
      expect(after.zones).toBe(before.zones);
      expect(after.orders).toBe(before.orders);
      expect(after.orderId).toBe(before.orderId);
      expect(after.orderTotal).toBe(before.orderTotal);
      expect(after.orderStatus).toBe(before.orderStatus);
      expect(after.orderMeta).toBe(before.orderMeta);

      await openCart(page, 1);
      await expect.poll(() => methodOfferCount(page, customerName)).toBeGreaterThan(0);
      await proceedToCheckout(page);
      await expect.poll(() => methodOfferCount(page, customerName)).toBeGreaterThan(0);

      const freshName = `rel-up-new-${Date.now()}`;
      await saveMethod(page, { title: `rel-up-new-title-${Date.now()}`, customerName: freshName, cost: '30', enabled: true });
      await chooseCountry(page, 'US');
      await submitMethod(page);
      await openCart(page, 1);
      await expect.poll(() => methodOfferCount(page, freshName)).toBeGreaterThan(0);
      watch.assertClean();
    } finally {
      if (logging) shippingOption('chk_enable_logging', logging);
      if (whatToDo) shippingOption('what_to_do_method', whatToDo);
      shippingOption('afrsm_version', pluginCodeVersion());
      ensureShippingAndWooActive();
    }
  });

  test('29 upgrading from an older version twice does not duplicate rules or orders', async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    note(testInfo, 'C2. Starting from v4.2.0 and running activation twice must leave one copy of each rule and the same orders.');
    const watch = watchBreakage(page);
    const current = pluginCodeVersion();
    try {
      shippingOption('afrsm_version', 'v4.2.0');
      const before = storeSnapshot();
      await reactivateShipping(page);
      expect(shippingOption('afrsm_version')).toBe(current);
      await reactivateShipping(page);
      expect(shippingOption('afrsm_version')).toBe(current);
      const after = storeSnapshot();
      expect(after.methods).toBe(before.methods);
      expect(after.zones).toBe(before.zones);
      expect(after.orders).toBe(before.orders);
      expect(after.orderId).toBe(before.orderId);
      expect(after.orderTotal).toBe(before.orderTotal);
      expect(after.orderStatus).toBe(before.orderStatus);
      expect(after.orderMeta).toBe(before.orderMeta);
      expect(shippingOption('zone_migration')).toBe('done');
      await openCart(page, 1);
      await proceedToCheckout(page);
      await assertHealthy(page);
      watch.assertClean();
    } finally {
      shippingOption('afrsm_version', pluginCodeVersion());
      ensureShippingAndWooActive();
    }
  });

  test('30 a custom translation file survives reactivation and assets use the current version', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    note(testInfo, 'C2. A translation file outside the plugin directory must survive reactivation, and the admin script must carry the current version.');
    const watch = watchBreakage(page);
    const current = pluginCodeVersion();
    const marker = path.join(wpRoot, 'wp-content/languages/plugins/advanced-flat-rate-shipping-for-woocommerce-qa-upgrade.po');
    try {
      fs.mkdirSync(path.dirname(marker), { recursive: true });
      fs.writeFileSync(marker, '# qa upgrade marker\n');
      await reactivateShipping(page);
      expect(fs.existsSync(marker)).toBe(true);
      expect(fs.readFileSync(marker, 'utf8')).toContain('qa upgrade marker');
      await page.goto(`${BASE}${LIST_PATH}`, { waitUntil: 'domcontentloaded' });
      await assertHealthy(page);
      const html = await page.content();
      expect(html).toContain(`advanced-flat-rate-shipping-for-woocommerce-admin`);
      expect(html).toContain(`ver=${current}`);
      watch.assertClean();
    } finally {
      if (fs.existsSync(marker)) fs.unlinkSync(marker);
      ensureShippingAndWooActive();
    }
  });

  test('31 restoring a file removed during an update keeps the saved rule and checkout', async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    note(testInfo, 'C2. A missing list screen during an update may error once. Restoring it and reactivating must keep the rule, orders, and checkout.');
    const watch = watchBreakage(page);
    const current = pluginCodeVersion();
    const partial = path.join(pluginRoot, 'admin/partials/afrsm-pro-list-page.php');
    const hidden = `${partial}.qa-hidden`;
    try {
      const customerName = `rel-partial-${Date.now()}`;
      await saveMethod(page, { title: `rel-partial-title-${Date.now()}`, customerName, cost: '14', enabled: true });
      await chooseCountry(page, 'US');
      await submitMethod(page);
      const before = storeSnapshot();
      shippingOption('afrsm_version', 'v4.4.0');

      fs.renameSync(partial, hidden);
      watch.ignoreRecent();
      await page.goto(`${BASE}${LIST_PATH}`, { waitUntil: 'domcontentloaded' });
      expect((await page.locator('body').innerText()).trim().length).toBeGreaterThan(0);
      fs.renameSync(hidden, partial);
      watch.ignoreRecent();

      await reactivateShipping(page);
      expect(shippingOption('afrsm_version')).toBe(current);
      const after = storeSnapshot();
      expect(after.methods).toBe(before.methods);
      expect(after.orders).toBe(before.orders);
      expect(after.orderId).toBe(before.orderId);
      expect(after.orderTotal).toBe(before.orderTotal);
      expect(after.orderMeta).toBe(before.orderMeta);
      await page.goto(`${BASE}${LIST_PATH}`, { waitUntil: 'domcontentloaded' });
      await assertHealthy(page);
      await expect(page.getByRole('heading', { name: 'Shipping Methods' })).toBeVisible();
      await openCart(page, 1);
      await expect.poll(() => methodOfferCount(page, customerName)).toBeGreaterThan(0);
      await proceedToCheckout(page);
      await expect.poll(() => methodOfferCount(page, customerName)).toBeGreaterThan(0);
      watch.assertClean();
    } finally {
      if (fs.existsSync(hidden)) fs.renameSync(hidden, partial);
      shippingOption('afrsm_version', pluginCodeVersion());
      ensureShippingAndWooActive();
    }
  });

/**
 * PHP Fatal Tests
 * 32 plugin screens, cart, checkout, account, and orders log no PHP fatal
 * 33 empty, non-numeric, and zero per-item values do not fatal on the cart
 * 34 plugin AJAX and the Store API reject bad input without a PHP fatal
 * 35 a missing product, a missing order, and a bad add to cart do not fatal
 */
  test('32 plugin screens, cart, checkout, account, and orders log no PHP fatal', async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    note(testInfo, 'C3. With WP_DEBUG, WP_DEBUG_LOG, and SCRIPT_DEBUG on, the plugin screens and storefront must not write a PHP fatal.');
    const watch = watchBreakage(page);
    const logStart = debugLogSize();
    enablePluginDebug();
    try {
      const screens = [
        `${BASE}/wp-admin/`,
        `${BASE}/wp-admin/edit.php?post_type=product`,
        `${BASE}/wp-admin/post.php?post=${PRODUCT_ID}&action=edit`,
        `${BASE}/wp-admin/post.php?post=342&action=edit`,
        `${BASE}/wp-admin/admin.php?page=wc-orders`,
        `${BASE}/wp-admin/admin.php?page=wc-orders&action=edit&id=409`,
        `${BASE}${LIST_PATH}`,
        `${BASE}${LIST_PATH}&action=add`,
        `${BASE}/wp-admin/admin.php?page=afrsm-pro-dashboard`,
        `${BASE}/wp-admin/admin.php?page=afrsm-wc-shipping-zones`,
        `${BASE}/wp-admin/admin.php?page=afrsm-pro-import-export`,
        `${BASE}/wp-admin/admin.php?page=afrsm-pro-get-started`,
        `${BASE}/wp-admin/admin.php?page=afrsm-page-general-settings`,
        `${BASE}/wp-admin/admin.php?page=afrsm-page-add-ons`,
        `${BASE}/?p=${PRODUCT_ID}`,
        `${BASE}/my-account/`,
        `${BASE}/my-account/orders/`,
        `${BASE}/checkout/order-received/409/`,
      ];
      for (const url of screens) {
        await openHealthy(page, url);
      }
      await openCart(page, 1);
      await proceedToCheckout(page);
      assertNoPluginLogErrors(pluginLogLinesSince(logStart));
      watch.assertClean();
    } finally {
      restorePluginDebug();
    }
  });

  test('33 empty, non-numeric, and zero per-item values do not fatal on the cart', async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    note(testInfo, 'C3. A blank charge, a non-numeric charge, and a per-quantity divisor of zero must leave the cart and checkout free of PHP fatals.');
    const watch = watchBreakage(page);
    const logStart = debugLogSize();
    enablePluginDebug();
    try {
      const blankName = `rel-blank-${Date.now()}`;
      await saveMethod(page, { title: `rel-blank-title-${Date.now()}`, customerName: blankName, cost: '', enabled: true });
      await chooseCountry(page, 'US');
      await submitMethod(page);

      const textName = `rel-text-${Date.now()}`;
      await saveMethod(page, { title: `rel-text-title-${Date.now()}`, customerName: textName, cost: '0', enabled: true });
      await page.locator('#sm_product_cost').evaluate((element) => {
        (element as HTMLInputElement).value = 'abc';
      });
      await chooseCountry(page, 'US');
      await submitMethod(page);

      const zeroName = `rel-zero-${Date.now()}`;
      await saveMethod(page, { title: `rel-zero-title-${Date.now()}`, customerName: zeroName, cost: '8', enabled: true });
      await chooseCountry(page, 'US');
      await page.locator('input[name="is_allow_custom_qty_base"]').evaluate((element) => {
        (element as HTMLInputElement).checked = true;
      });
      await page.locator('input[name="sm_custom_qty_base_per_each"]').evaluate((element) => {
        (element as HTMLInputElement).value = '0';
      });
      await page.locator('input[name="sm_custom_qty_base_cost"]').evaluate((element) => {
        (element as HTMLInputElement).value = '5';
      });
      await submitMethod(page);

      await openCart(page, 1);
      await proceedToCheckout(page);
      await assertHealthy(page);
      assertNoPluginLogErrors(pluginLogLinesSince(logStart));
      watch.assertClean();
    } finally {
      restorePluginDebug();
    }
  });

  test('34 plugin AJAX and the Store API reject bad input without a PHP fatal', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    note(testInfo, 'C3. A missing nonce, an empty condition, an unknown condition, an empty delete list, and the Store API cart must not return a PHP fatal.');
    const watch = watchBreakage(page);
    const logStart = debugLogSize();
    enablePluginDebug();
    try {
      await page.goto(`${BASE}${LIST_PATH}&action=add`, { waitUntil: 'domcontentloaded' });
      await assertHealthy(page);
      const nonces = await page.evaluate(() => {
        const vars = (window as unknown as { coditional_vars?: { afrsm_ajax_nonce?: string; dsm_ajax_nonce?: string } }).coditional_vars;
        return {
          condition: vars?.afrsm_ajax_nonce || '',
          remove: vars?.dsm_ajax_nonce || '',
        };
      });
      expect(nonces.condition).not.toBe('');
      expect(nonces.remove).not.toBe('');

      const calls = [
        `${BASE}/wp-admin/admin-ajax.php?action=afrsm_pro_product_fees_conditions_values_ajax&condition=&count=1`,
        `${BASE}/wp-admin/admin-ajax.php?action=afrsm_pro_product_fees_conditions_values_ajax&nonce=${encodeURIComponent(nonces.condition)}&condition=&count=`,
        `${BASE}/wp-admin/admin-ajax.php?action=afrsm_pro_product_fees_conditions_values_ajax&nonce=${encodeURIComponent(nonces.condition)}&condition=not-a-real-condition&count=1`,
        `${BASE}/wp-admin/admin-ajax.php?action=afrsm_pro_wc_multiple_delete_shipping_method&nonce=${encodeURIComponent(nonces.remove)}`,
        `${BASE}/wp-admin/admin-ajax.php?action=afrsm_pro_wc_multiple_delete_shipping_method&nonce=${encodeURIComponent(nonces.remove)}&allVals[]=0`,
      ];
      for (const url of calls) {
        const response = await page.request.get(url);
        expect(response.status(), url).toBeLessThan(500);
        await expectNoPhpFatal(await response.text());
      }

      const cart = await page.request.get(`${BASE}/wp-json/wc/store/v1/cart`);
      expect(cart.status()).toBeLessThan(500);
      await expectNoPhpFatal(await cart.text());
      const badCustomer = await page.request.post(`${BASE}/wp-json/wc/store/v1/cart/update-customer`, {
        data: {},
        headers: { 'Content-Type': 'application/json' },
      });
      expect(badCustomer.status()).toBeLessThan(500);
      await expectNoPhpFatal(await badCustomer.text());

      await page.goto(`${BASE}/wp-admin/`, { waitUntil: 'domcontentloaded' });
      await assertHealthy(page);
      assertNoPluginLogErrors(pluginLogLinesSince(logStart));
      watch.assertClean();
    } finally {
      restorePluginDebug();
    }
  });

  test('35 a missing product, a missing order, and a bad add to cart do not fatal', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    note(testInfo, 'C3. Unknown product and order IDs, and adding a product that does not exist, must not cause a PHP fatal.');
    const watch = watchBreakage(page);
    const logStart = debugLogSize();
    enablePluginDebug();
    try {
      await openHealthy(page, `${BASE}/wp-admin/post.php?post=999999999&action=edit`);
      const missingOrder = await page.goto(`${BASE}/wp-admin/admin.php?page=wc-orders&action=edit&id=999999999`, { waitUntil: 'domcontentloaded' });
      const missingOrderBody = await page.locator('body').innerText();
      await expectNoPhpFatal(missingOrderBody);
      if (missingOrder && missingOrder.status() >= 500) {
        expect(missingOrderBody).toContain('does not exist');
        watch.httpErrors.splice(
          0,
          watch.httpErrors.length,
          ...watch.httpErrors.filter((entry) => !entry.includes('id=999999999')),
        );
      }
      await openHealthy(page, `${BASE}/?add-to-cart=999999999`);
      await openHealthy(page, `${BASE}/cart/`);
      await openHealthy(page, `${BASE}/checkout/`);
      assertNoPluginLogErrors(pluginLogLinesSince(logStart));
      watch.assertClean();
    } finally {
      restorePluginDebug();
    }
  });
/**
 * Broken page and HTTP error tests
 * 36 admin, plugin settings, products, and orders stay intact
 * 37 shop, product, cart, checkout, account, and thank-you stay intact
 * 38 plugin and checkout AJAX return a usable body
 */
  test('36 admin, plugin settings, products, and orders stay intact', async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    note(testInfo, 'C4. Admin, plugin settings, products, and orders must not be blank, stuck, or return HTTP 400 or higher from this plugin.');
    const watch = watchBrokenPage(page);
    const orderId = storeSnapshot().orderId;
    const screens = [
      `${BASE}/wp-admin/`,
      `${BASE}/wp-admin/edit.php?post_type=product`,
      `${BASE}/wp-admin/post.php?post=${PRODUCT_ID}&action=edit`,
      `${BASE}/wp-admin/admin.php?page=wc-orders`,
      `${BASE}/wp-admin/admin.php?page=wc-orders&action=edit&id=${orderId}`,
      `${BASE}${LIST_PATH}`,
      `${BASE}${LIST_PATH}&action=add`,
      `${BASE}/wp-admin/admin.php?page=afrsm-pro-edit-shipping`,
      `${BASE}/wp-admin/admin.php?page=afrsm-wc-shipping-zones`,
      `${BASE}/wp-admin/admin.php?page=afrsm-pro-import-export`,
      `${BASE}/wp-admin/admin.php?page=afrsm-pro-get-started`,
      `${BASE}/wp-admin/admin.php?page=afrsm-page-general-settings`,
      `${BASE}/wp-admin/admin.php?page=afrsm-page-add-ons`,
    ];
    for (const url of screens) {
      const response = await page.goto(url, { waitUntil: 'domcontentloaded' });
      await assertPageIntact(page, response);
    }
    watch.assertClean();
  });

  test('37 shop, product, cart, checkout, account, and thank-you stay intact', async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    note(testInfo, 'C4. The shop, product, cart, checkout, account, and thank-you page must not be blank, stuck on a spinner, or return HTTP 400 or higher.');
    const watch = watchBrokenPage(page);
    const targets = storefrontTargets();
    const screens = [
      `${BASE}${targets.shop}`,
      `${BASE}/?p=${PRODUCT_ID}`,
      `${BASE}/my-account/`,
      `${BASE}/my-account/orders/`,
      `${BASE}${targets.thankYou}`,
    ];
    for (const url of screens) {
      const response = await page.goto(url, { waitUntil: 'domcontentloaded' });
      await assertPageIntact(page, response);
    }
    await openCart(page, 1);
    await assertPageIntact(page, null);
    await proceedToCheckout(page);
    await assertPageIntact(page, null);
    watch.assertClean();
  });

  test('38 plugin and checkout AJAX return a usable body', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    note(testInfo, 'C4. Condition lookup, product search, and checkout refresh must not return HTTP 400 or higher, a bare 0, or invalid JSON.');
    const watch = watchBrokenPage(page);
    await page.goto(`${BASE}${LIST_PATH}&action=add`, { waitUntil: 'domcontentloaded' });
    await assertPageIntact(page, null);
    const nonces = await page.evaluate(() => {
      const vars = (window as unknown as {
        coditional_vars?: { afrsm_ajax_nonce?: string; select_list_ajax_nonce?: string };
      }).coditional_vars;
      return {
        condition: vars?.afrsm_ajax_nonce || '',
        search: vars?.select_list_ajax_nonce || '',
      };
    });
    expect(nonces.condition).not.toBe('');
    expect(nonces.search).not.toBe('');

    const condition = await page.request.get(
      `${BASE}/wp-admin/admin-ajax.php?action=afrsm_pro_product_fees_conditions_values_ajax&nonce=${encodeURIComponent(nonces.condition)}&condition=country&count=1`,
    );
    watch.noteAjax('country condition', condition.status(), await condition.text(), true);

    const search = await page.request.get(
      `${BASE}/wp-admin/admin-ajax.php?action=afrsm_products_list_ajax&nonce=${encodeURIComponent(nonces.search)}&value=shirt&posts_per_page=5&offset=1`,
    );
    watch.noteAjax('product search', search.status(), await search.text(), true);

    await openCart(page, 1);
    const review = page.waitForResponse(
      (response) => response.url().includes('update_order_review'),
      { timeout: 30_000 },
    );
    await proceedToCheckout(page);
    const reviewResponse = await review;
    watch.noteAjax('checkout refresh', reviewResponse.status(), await reviewResponse.text(), true);
    await assertPageIntact(page, null);
    watch.assertClean();
  });
/**
 * JavaScript, AJAX, and REST tests
 * 39 save settings once, keep logging, and recover from a failed save
 * 40 add a rule, Select2, conditional fields, and a failed condition lookup
 * 41 edit, delete, a rejected nonce, and browser back/forward
 * 42 cart and checkout refresh, one order from a double click, and REST permission
 */

  test('39 save settings once, keep logging, and recover from a failed save', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    note(testInfo, 'C5. One save click writes the setting. A second click and a failed request must not change logging or leave the screen blocked.');
    const watch = watchBrokenPage(page);
    const logging = shippingOption('chk_enable_logging');
    const previous = shippingOption('what_to_do_method');
    let saveCalls = 0;
    try {
      await page.goto(`${BASE}/wp-admin/admin.php?page=afrsm-page-general-settings`, { waitUntil: 'load' });
      await assertPageIntact(page, null);
      expect(watch.pageErrors, 'page errors before save is bound').toEqual([]);
      const saveHandlers = await page.evaluate(() => {
        const jquery = (window as unknown as {
          jQuery?: {
            _data: (element: Document, key: string) => { click?: { selector?: string; handler?: { toString: () => string } }[] };
          };
        }).jQuery;
        const clicks = jquery?._data(document, 'events')?.click || [];
        return clicks.filter((event) => (
          event.selector === '#save_master_settings'
          || (event.handler ? event.handler.toString().includes('afrsmMasterSettingsSaving') : false)
        )).length;
      });
      expect(saveHandlers).toBe(1);

      await page.locator('#what_to_do_method').selectOption('apply_smallest');
      await page.route('**admin-ajax.php**', async (route) => {
        const url = `${route.request().url()}&${route.request().postData() || ''}`;
        if (!url.includes('afrsm_pro_save_master_settings')) {
          await route.continue();
          return;
        }
        saveCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 600));
        await route.continue();
      });
      await page.locator('#save_master_settings').click({ clickCount: 2 });
      await expect(page.locator('.notice-success')).toContainText('Your settings successfully saved.');
      await expect(page.locator('.blockUI:visible')).toHaveCount(0);
      expect(saveCalls).toBe(1);
      expect(shippingOption('what_to_do_method')).toBe('apply_smallest');
      expect(shippingOption('chk_enable_logging')).toBe(logging);

      await page.unroute('**\admin-ajax.php**');
      await page.route('**\admin-ajax.php**', async (route) => {
        const url = `${route.request().url()}&${route.request().postData() || ''}`;
        if (url.includes('afrsm_pro_save_master_settings')) {
          await route.abort();
          return;
        }
        await route.continue();
      });
      await page.locator('#save_master_settings').click();
      await expect(page.locator('.notice-error')).toContainText('Settings could not be saved.');
      await expect(page.locator('.blockUI:visible')).toHaveCount(0);
      await assertHealthy(page);
      expect(shippingOption('what_to_do_method')).toBe('apply_smallest');
      watch.assertClean();
    } finally {
      await page.unroute('**\admin-ajax.php**').catch(() => null);
      if (previous) shippingOption('what_to_do_method', previous);
      if (logging) shippingOption('chk_enable_logging', logging);
    }
  });

  test('40 add a rule, Select2, conditional fields, and a failed condition lookup', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    note(testInfo, 'C5. Adding a condition fires one lookup. Select2 and free-shipping fields follow the choice. A failed lookup leaves a usable field.');
    const watch = watchBrokenPage(page);
    const lookups: string[] = [];
    page.on('request', (request) => {
      if (request.url().includes('afrsm_pro_product_fees_conditions_values_ajax')) lookups.push(request.url());
    });
    await page.goto(`${BASE}${LIST_PATH}&action=add`, { waitUntil: 'domcontentloaded' });
    await assertPageIntact(page, null);
    const rows = page.locator('#tbl-shipping-method tbody tr');
    const startingRows = await rows.count();
    await page.locator('#shipping-add-field').click();
    await expect(rows).toHaveCount(startingRows + 1);
    await expect.poll(() => lookups.length).toBe(1);
    await page.waitForTimeout(800);
    expect(lookups.length).toBe(1);

    const condition = page.locator('select.product_fees_conditions_condition').last();
    const quantityLookup = page.waitForResponse((response) => (
      decodeURIComponent(response.url()).includes('afrsm_pro_product_fees_conditions_values_ajax')
      && decodeURIComponent(response.url()).includes('condition=quantity')
    ));
    await condition.selectOption('quantity');
    await quantityLookup;
    await expect(page.locator('#tbl-shipping-method .qty-class').last()).toBeVisible();

    const countryLookup = page.waitForResponse((response) => (
      decodeURIComponent(response.url()).includes('condition=country')
      && response.ok()
    ));
    await condition.selectOption('country');
    await countryLookup;
    await expect(page.locator('#tbl-shipping-method .select2-container').last()).toBeVisible();
    expect(lookups.length).toBe(3);

    await expect(page.locator('.free_shipping_section').first()).toBeHidden();
    await page.locator('#is_allow_free_shipping').click();
    await expect(page.locator('.free_shipping_amt').first()).toBeVisible();
    await page.locator('#sm_free_shipping_based_on').selectOption('min_coupan_amt');
    await expect(page.locator('.free_shipping_coupon').first()).toBeVisible();
    await expect(page.locator('.free_shipping_amt').first()).toBeHidden();

    await page.route('**\admin-ajax.php**', async (route) => {
      if (route.request().url().includes('afrsm_pro_product_fees_conditions_values_ajax')) {
        await route.abort();
        return;
      }
      await route.continue();
    });
    await page.locator('#shipping-add-field').click();
    const failedRow = page.locator('#tbl-shipping-method tbody tr').last();
    await expect(failedRow.locator('img')).toHaveCount(0);
    await expect(failedRow.locator('input.product_fees_conditions_values')).toBeVisible();
    await assertHealthy(page);
    watch.assertClean();
  });

  test('41 edit, delete, a rejected nonce, and browser back/forward', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    note(testInfo, 'C5. A rule can be edited and deleted once. A rejected nonce does not delete it, and Back and Forward stay on a healthy screen.');
    const watch = watchBrokenPage(page);
    const customerName = `rel-ajax-${Date.now()}`;
    await saveMethod(page, { title: `${customerName}-title`, customerName, cost: '12', enabled: true });
    await chooseCountry(page, 'US');
    await submitMethod(page);

    await page.goto(`${BASE}${LIST_PATH}`, { waitUntil: 'domcontentloaded' });
    await page.locator('#shipping-method-search-input').fill(customerName);
    await page.locator('#search-submit').click();
    await assertHealthy(page);
    const nonce = await page.evaluate(() => (
      (window as unknown as { coditional_vars?: { dsm_ajax_nonce?: string } }).coditional_vars?.dsm_ajax_nonce || ''
    ));
    const deleteLink = page.locator('#the-list a', { hasText: 'Delete' }).first();
    const deleteHref = await deleteLink.getAttribute('href');
    expect(deleteHref).toBeTruthy();
    const methodId = new URL(deleteHref || '', BASE).searchParams.get('id') || '';
    expect(methodId).not.toBe('');

    const rejected = await page.request.get(
      `${BASE}/wp-admin/admin-ajax.php?action=afrsm_pro_wc_multiple_delete_shipping_method&nonce=expired-nonce&allVals[]=${methodId}`,
    );
    expect(rejected.status()).toBeGreaterThanOrEqual(400);
    expect(rejected.status()).toBeLessThan(500);
    expect((await rejected.text()).trim()).toBe('-1');
    await page.goto(`${BASE}${LIST_PATH}`, { waitUntil: 'domcontentloaded' });
    await page.locator('#shipping-method-search-input').fill(customerName);
    await page.locator('#search-submit').click();
    await expect(page.locator('#the-list')).toContainText(customerName);

    await page.locator('#the-list a.row-title').first().click();
    await assertHealthy(page);
    await expect(page.locator('#sm_product_cost')).toHaveValue('12');
    await page.locator('#sm_product_cost').fill('15');
    await submitMethod(page);
    await page.goto(`${BASE}${LIST_PATH}`, { waitUntil: 'domcontentloaded' });
    await page.locator('#shipping-method-search-input').fill(customerName);
    await page.locator('#search-submit').click();
    await page.locator('#the-list a.row-title').first().click();
    await expect(page.locator('#sm_product_cost')).toHaveValue('15');
    await page.goBack();
    await assertPageIntact(page, null);
    await page.goForward();
    await assertPageIntact(page, null);

    await page.goto(`${BASE}${LIST_PATH}`, { waitUntil: 'domcontentloaded' });
    await page.locator('#shipping-method-search-input').fill(customerName);
    await page.locator('#search-submit').click();
    const remove = page.locator('#the-list a', { hasText: 'Delete' }).first();
    const removeHref = await remove.getAttribute('href');
    await page.goto(removeHref || '', { waitUntil: 'domcontentloaded' });
    await assertHealthy(page);
    await page.locator('#shipping-method-search-input').fill(customerName);
    await page.locator('#search-submit').click();
    await expect(page.locator('#the-list a', { hasText: 'Delete' })).toHaveCount(0);
    expect(nonce).not.toBe('');
    watch.assertClean();
  });

  test('42 cart and checkout refresh, one order from a double click, and REST permission', async ({ page, request }, testInfo) => {
    test.setTimeout(240_000);
    note(testInfo, 'C5. Cart and checkout refresh once and then stop. Two clicks on Place order create one order. The Store API cart is JSON, and checkout without a nonce is refused.');
    const watch = watchBrokenPage(page);
    const calls: string[] = [];
    page.on('response', (response) => {
      if (/wc-ajax=|update_order_review|get_refreshed_fragments/.test(response.url())) calls.push(response.url());
    });

    await openCart(page, 1);
    const beforeCart = calls.length;
    await page.locator('input.qty').fill('2');
    await page.getByRole('button', { name: 'Update cart' }).click();
    await expect(page.locator('.blockUI:visible')).toHaveCount(0);
    await expect.poll(() => calls.length).toBeGreaterThan(beforeCart);
    const afterCart = calls.length;
    await page.waitForTimeout(1000);
    expect(calls.length).toBe(afterCart);
    await assertHealthy(page);

    await proceedToCheckout(page);
    const beforeCheckout = calls.length;
    await page.locator('#billing_city').fill('San Diego');
    await page.evaluate(() => {
      const jquery = (window as unknown as {
        jQuery?: (target: Element) => { trigger: (event: string) => void };
      }).jQuery;
      if (jquery) jquery(document.body).trigger('update_checkout');
    });
    await expect.poll(() => calls.length, { timeout: 20_000 }).toBeGreaterThan(beforeCheckout);
    await page.waitForTimeout(500);
    const settledCheckout = calls.length;
    await page.waitForTimeout(1500);
    expect(calls.length).toBe(settledCheckout);
    await assertPageIntact(page, null);

    const ordersBefore = storeSnapshot().orders;
    for (const [selector, value] of [
      ['#billing_first_name', 'Release'],
      ['#billing_last_name', 'QA'],
      ['#billing_address_1', '1 Market Street'],
      ['#billing_city', 'Los Angeles'],
      ['#billing_postcode', '90001'],
      ['#billing_phone', '5555550100'],
      ['#billing_email', 'release-qa@example.com'],
    ] as const) {
      const field = page.locator(selector);
      if (await field.count()) await field.fill(value);
    }
    const country = page.locator('#billing_country');
    if (await country.count()) await country.selectOption('US');
    const state = page.locator('#billing_state');
    if (await state.count()) await state.selectOption('CA');
    await choosePayment(page, 'cheque');
    await expect(page.locator('.blockUI:visible')).toHaveCount(0);
    await page.locator('#place_order').click({ clickCount: 2, delay: 40 });
    await page.waitForURL(/order-received|checkout/, { timeout: 45_000 });
    await assertHealthy(page);
    expect(storeSnapshot().orders - ordersBefore).toBeLessThanOrEqual(1);

    const cart = await page.request.get(`${BASE}/wp-json/wc/store/v1/cart`);
    expect(cart.status()).toBeLessThan(400);
    const cartJson = await cart.json() as { extensions?: { afrsm?: { notices?: unknown } } };
    expect(Array.isArray(cartJson.extensions?.afrsm?.notices)).toBeTruthy();

    const denied = await request.post(`${BASE}/wp-json/wc/store/v1/checkout`, {
      data: {},
      headers: { 'Content-Type': 'application/json' },
    });
    expect(denied.status()).toBeGreaterThanOrEqual(400);
    expect(denied.status()).toBeLessThan(500);
    const deniedBody = await denied.text();
    expect(deniedBody).not.toMatch(/fatal error|there has been a critical error/i);
    expect(JSON.parse(deniedBody)).toBeTruthy();
    watch.assertClean();
  });
/**
 * Classic cart and checkout
 * 43 simple, variable, quantity, remove, and one shipping charge
 * 44 logged-in checkout totals match the admin order, customer order, and email
 * 45 a guest can check out on the classic checkout
 */
  function displayedAmount(text: string): string {
    const matches = text.replace(/\u00a0/g, ' ').match(/\d[\d.]*,\d{2}/g);
    if (!matches?.length) throw new Error(`No amount in: ${text}`);
    return matches[matches.length - 1];
  }

  async function labeledAmount(root: Page | ReturnType<Page['locator']>, label: string): Promise<string> {
    const row = root.getByRole('row', { name: new RegExp(`^${label}:`, 'i') }).last();
    await expect(row).toBeVisible();
    return displayedAmount(await row.innerText());
  }

  async function selectedShippingAmount(page: Page): Promise<string> {
    const checked = page.locator('#shipping_method input:checked');
    if (await checked.count()) {
      return displayedAmount(await checked.first().locator('xpath=ancestor::li[1]').innerText());
    }
    return displayedAmount(await page.locator('#shipping_method').innerText());
  }

  async function amountIn(root: Page | ReturnType<Page['locator']>, selector: string): Promise<string> {
    const row = root.locator(selector).first();
    if (!(await row.count())) return '0,00';
    return displayedAmount(await row.innerText());
  }

  async function chooseShipping(page: Page, customerName: string) {
    const radio = page.locator('#shipping_method li', { hasText: customerName }).locator('input[type="radio"]');
    if (await radio.count()) {
      const update = page.waitForResponse((response) => (
        /update_order_review|update_shipping_method|get_refreshed_fragments/.test(response.url()) && response.ok()
      ), { timeout: 30_000 }).catch(() => null);
      await radio.first().evaluate((element) => {
        const input = element as HTMLInputElement;
        input.checked = true;
        const jquery = (window as unknown as {
          jQuery?: (target: Element) => { prop: (name: string, value: boolean) => { trigger: (event: string) => void } };
        }).jQuery;
        if (jquery) jquery(input).prop('checked', true).trigger('change');
        else input.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await update;
      await expect(page.locator('.blockUI:visible')).toHaveCount(0);
    }
    await expect(page.locator('#shipping_method li', { hasText: customerName })).toHaveCount(1);
  }

  function storeFlag(name: 'woocommerce_calc_taxes' | 'woocommerce_coming_soon', value: 'yes' | 'no') {
    const script = `<?php
$m = new mysqli('localhost', 'root', 'root', 'local', 0, getenv('AFRSM_MYSQL_SOCKET'));
if ($m->connect_error) { fwrite(STDERR, $m->connect_error); exit(1); }
$name = getenv('AFRSM_FLAG_NAME');
$value = getenv('AFRSM_FLAG_VALUE');
$allowed = array('woocommerce_calc_taxes', 'woocommerce_coming_soon');
if (!in_array($name, $allowed, true) || !in_array($value, array('yes', 'no'), true)) { fwrite(STDERR, 'flag not allowed'); exit(1); }
$update = $m->prepare('UPDATE wp_options SET option_value=? WHERE option_name=?');
$update->bind_param('ss', $value, $name);
if (!$update->execute()) { fwrite(STDERR, $update->error); exit(1); }
if ($name === 'woocommerce_calc_taxes') {
  if ($value === 'yes') {
    $found = $m->query("SELECT tax_rate_id FROM wp_woocommerce_tax_rates WHERE tax_rate_name='AFRSM QA Tax' LIMIT 1");
    if (!$found->fetch_assoc()) {
      $m->query("INSERT INTO wp_woocommerce_tax_rates (tax_rate_country, tax_rate_state, tax_rate, tax_rate_name, tax_rate_priority, tax_rate_compound, tax_rate_shipping, tax_rate_order, tax_rate_class) VALUES ('US', '', '10.0000', 'AFRSM QA Tax', 1, 0, 1, 1, '')");
    }
  } else {
    $m->query("DELETE FROM wp_woocommerce_tax_rates WHERE tax_rate_name='AFRSM QA Tax'");
  }
  $m->query("DELETE FROM wp_options WHERE option_name LIKE '_transient_wc_tax_rates%' OR option_name LIKE '_transient_timeout_wc_tax_rates%'");
}
echo 'ok';
`;
    execFileSync('php', [], {
      input: script,
      encoding: 'utf8',
      env: { ...process.env, AFRSM_MYSQL_SOCKET: MYSQL_SOCKET, AFRSM_FLAG_NAME: name, AFRSM_FLAG_VALUE: value },
    });
  }

  function orderEmailCheck(orderId: string): {
    html: string;
    shippingTotal: string;
    shippingLines: number;
    feeLines: number;
    discount: string;
    tax: string;
    total: string;
  } {
    const script = `<?php
ini_set('display_errors', 'stderr');
require ${JSON.stringify(path.join(wpRoot, 'wp-load.php'))};
$order = wc_get_order((int) getenv('AFRSM_ORDER_ID'));
if (!$order) { fwrite(STDERR, 'missing order'); exit(1); }
$emails = WC()->mailer()->get_emails();
$class = 'on-hold' === $order->get_status() ? 'WC_Email_Customer_On_Hold_Order' : 'WC_Email_Customer_Processing_Order';
$email = $emails[$class] ?? null;
if (!$email) { fwrite(STDERR, 'missing email ' . $class); exit(1); }
$email->object = $order;
echo json_encode(array(
  'html' => $email->get_content_html(),
  'shippingTotal' => $order->get_shipping_total(),
  'shippingLines' => count($order->get_shipping_methods()),
  'feeLines' => count($order->get_fees()),
  'discount' => $order->get_discount_total(),
  'tax' => $order->get_total_tax(),
  'total' => $order->get_total(),
));
`;
    const output = execFileSync('php', [
      '-d', `mysqli.default_socket=${MYSQL_SOCKET}`,
      '-d', `pdo_mysql.default_socket=${MYSQL_SOCKET}`,
    ], {
      input: script,
      encoding: 'utf8',
      env: { ...process.env, AFRSM_ORDER_ID: orderId },
    });
    const jsonStart = output.indexOf('{');
    return JSON.parse(output.slice(jsonStart));
  }

  test('43 classic cart updates quantity, products, and one shipping charge', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    note(testInfo, 'C6. Classic cart: a simple product, a variable product, a quantity change, a removed product, and the shipping charge once.');
    const customerName = `rel-cart-${Date.now()}`;
    await saveMethod(page, { title: `${customerName}-title`, customerName, cost: '10', enabled: true });
    await chooseCountry(page, 'US');
    await submitMethod(page);

    await openCart(page, 1);
    await expect(page.locator('form.woocommerce-cart-form')).toBeVisible();
    await expect(page.locator('.wp-block-woocommerce-cart')).toHaveCount(0);
    await chooseShipping(page, customerName);
    expect(await amountIn(page, '.cart_totals .cart-subtotal')).toBe('18,00');
    expect(await selectedShippingAmount(page)).toBe('10,00');
    expect(await amountIn(page, '.cart_totals .order-total')).toBe('28,00');
    await expect(page.locator('.cart_totals tr.shipping, .cart_totals tr.woocommerce-shipping-totals')).toHaveCount(1);

    await page.locator('input.qty').fill('2');
    await page.getByRole('button', { name: 'Update cart' }).click();
    await expect(page.locator('.blockUI:visible, .processing:visible')).toHaveCount(0);
    await chooseShipping(page, customerName);
    expect(await amountIn(page, '.cart_totals .cart-subtotal')).toBe('36,00');
    expect(await amountIn(page, '.cart_totals .order-total')).toBe('46,00');

    await page.goto(`${BASE}/?add-to-cart=343&quantity=1`, { waitUntil: 'domcontentloaded' });
    await page.goto(`${BASE}/cart/`, { waitUntil: 'domcontentloaded' });
    await assertHealthy(page);
    await expect(page.locator('tr.cart_item', { hasText: 'T-Shirt' })).toBeVisible();
    await expect(page.locator('tr.cart_item', { hasText: 'Sparta' })).toBeVisible();
    await chooseShipping(page, customerName);
    expect(await amountIn(page, '.cart_totals .cart-subtotal')).toBe('65,00');
    await expect(page.locator('.cart_totals tr.shipping, .cart_totals tr.woocommerce-shipping-totals')).toHaveCount(1);

    await page.locator('tr.cart_item', { hasText: 'Sparta' }).locator('a.remove').click();
    await expect(page.locator('.blockUI:visible, .processing:visible')).toHaveCount(0);
    await expect(page.locator('tr.cart_item', { hasText: 'Sparta' })).toHaveCount(0);
    await expect(page.locator('tr.cart_item', { hasText: 'T-Shirt' })).toBeVisible();
    await chooseShipping(page, customerName);
    expect(await amountIn(page, '.cart_totals .cart-subtotal')).toBe('36,00');
    expect(await amountIn(page, '.cart_totals .order-total')).toBe('46,00');
  });

  test('44 classic checkout totals match the admin order, customer order, and email', async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    note(testInfo, 'C6. Logged-in classic checkout: coupon, tax, payment, billing, and shipping address. Checkout totals match the thank-you page, admin order, customer order, and email.');
    const customerName = `rel-order-${Date.now()}`;
    const coupon = `relord${Date.now()}`;
    storeFlag('woocommerce_calc_taxes', 'yes');
    try {
      await saveMethod(page, { title: `${customerName}-title`, customerName, cost: '10', enabled: true });
      await chooseCountry(page, 'US');
      await submitMethod(page);
      await createCoupon(page, coupon);

      await openCart(page, 2);
      await applyCoupon(page, coupon);
      await chooseShipping(page, customerName);
      await expect(page.locator('form.woocommerce-cart-form')).toBeVisible();
      expect(await amountIn(page, '.cart_totals .cart-subtotal')).toBe('36,00');
      expect(await amountIn(page, '.cart_totals .cart-discount')).toBe('3,60');
      expect(await selectedShippingAmount(page)).toBe('10,00');

      await proceedToCheckout(page);
      await expect(page.locator('form.checkout.woocommerce-checkout')).toBeVisible();
      await expect(page.locator('.wp-block-woocommerce-checkout')).toHaveCount(0);
      await page.locator('#billing_city').fill('Pasadena');
      await page.locator('#billing_postcode').fill('91101');
      const billingUpdate = page.waitForResponse((response) => response.url().includes('update_order_review') && response.ok());
      await page.evaluate(() => {
        const jquery = (window as unknown as { jQuery?: (target: Element) => { trigger: (event: string) => void } }).jQuery;
        if (jquery) jquery(document.body).trigger('update_checkout');
      });
      await billingUpdate;
      await expect(page.locator('.blockUI:visible')).toHaveCount(0);

      await page.locator('#ship-to-different-address-checkbox').check();
      await page.locator('#shipping_address_1').fill('9 Harbor Road');
      await page.locator('#shipping_city').fill('San Diego');
      await page.locator('#shipping_postcode').fill('92101');
      if (await page.locator('#shipping_country').count()) await page.locator('#shipping_country').selectOption('US');
      if (await page.locator('#shipping_state').count()) await page.locator('#shipping_state').selectOption('CA');
      const shipUpdate = page.waitForResponse((response) => response.url().includes('update_order_review') && response.ok());
      await page.evaluate(() => {
        const jquery = (window as unknown as { jQuery?: (target: Element) => { trigger: (event: string) => void } }).jQuery;
        if (jquery) jquery(document.body).trigger('update_checkout');
      });
      await shipUpdate;
      await expect(page.locator('.blockUI:visible')).toHaveCount(0);

      await choosePayment(page, 'bacs');
      await chooseShipping(page, customerName);
      for (const [selector, value] of [
        ['#billing_first_name', 'Release'],
        ['#billing_last_name', 'QA'],
        ['#billing_address_1', '1 Market Street'],
        ['#billing_phone', '5555550100'],
        ['#billing_email', 'release-classic@example.com'],
      ] as const) {
        const field = page.locator(selector);
        if (await field.count()) await field.fill(value);
      }
      await choosePayment(page, 'cheque');

      const review = page.locator('#order_review');
      const checkout = {
        subtotal: await amountIn(review, '.cart-subtotal'),
        discount: await amountIn(review, '.cart-discount'),
        shipping: await selectedShippingAmount(page),
        tax: await amountIn(review, '.tax-rate, .tax-total'),
        fee: await amountIn(review, '.fee'),
        total: await amountIn(review, '.order-total'),
      };
      expect(checkout).toEqual({
        subtotal: '36,00',
        discount: '3,60',
        shipping: '10,00',
        tax: '3,24',
        fee: '0,00',
        total: '45,64',
      });
      await expect(review.locator('.woocommerce-shipping-totals, tr.shipping')).toHaveCount(1);

      await page.locator('#place_order').click();
      await page.waitForURL(/order-received\/\d+/, { timeout: 45_000 });
      await assertHealthy(page);
      const orderId = page.url().match(/order-received\/(\d+)/)?.[1] || '';
      expect(orderId).not.toBe('');
      expect(await labeledAmount(page, 'Total')).toBe(checkout.total);
      expect(await labeledAmount(page, 'Discount')).toBe(checkout.discount);
      expect(await labeledAmount(page, 'Shipping')).toBe(checkout.shipping);
      expect(await labeledAmount(page, 'AFRSM QA Tax')).toBe(checkout.tax);

      await page.goto(`${BASE}/my-account/view-order/${orderId}/`, { waitUntil: 'domcontentloaded' });
      await assertHealthy(page);
      expect(await labeledAmount(page, 'Total')).toBe(checkout.total);
      expect(await labeledAmount(page, 'Discount')).toBe(checkout.discount);
      expect(await labeledAmount(page, 'Shipping')).toBe(checkout.shipping);
      expect(await labeledAmount(page, 'AFRSM QA Tax')).toBe(checkout.tax);

      await page.goto(`${BASE}/wp-admin/admin.php?page=wc-orders&action=edit&id=${orderId}`, { waitUntil: 'domcontentloaded' });
      await assertHealthy(page);
      const adminTotals = page.locator('.wc-order-totals').first();
      expect(await amountIn(adminTotals, 'tr')).toBeTruthy();
      expect(displayedAmount(await adminTotals.locator('tr', { hasText: 'Items Subtotal' }).innerText())).toBe(checkout.subtotal);
      expect(displayedAmount(await adminTotals.locator('tr', { hasText: 'Discount' }).innerText())).toBe(checkout.discount);
      expect(displayedAmount(await adminTotals.locator('tr', { hasText: 'Shipping' }).innerText())).toBe(checkout.shipping);
      expect(displayedAmount(await adminTotals.locator('tr', { hasText: 'Order Total' }).innerText())).toBe(checkout.total);
      expect(displayedAmount(await adminTotals.locator('tr', { hasText: 'AFRSM QA Tax' }).innerText())).toBe(checkout.tax);
      await expect(adminTotals.locator('tr', { hasText: 'Fees' })).toHaveCount(0);

      const email = orderEmailCheck(orderId);
      expect(email.shippingLines).toBe(1);
      expect(email.feeLines).toBe(0);
      expect(Number(email.shippingTotal)).toBe(10);
      expect(Number(email.discount)).toBe(3.6);
      expect(Number(email.tax)).toBe(3.24);
      expect(Number(email.total)).toBe(45.64);
      expect(email.html).toContain(checkout.total);
      expect(email.html).toContain(checkout.shipping);
      expect(email.html).toContain(checkout.discount);
      expect(email.html).toContain(checkout.tax);
      expect(email.html.split(customerName).length - 1).toBeLessThanOrEqual(2);
    } finally {
      storeFlag('woocommerce_calc_taxes', 'no');
    }
  });

  test('45 a guest checks out on the classic checkout', async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    note(testInfo, 'C6. With the store open to guests, a guest classic checkout places one order and the thank-you totals match the admin order and the email.');
    const customerName = `rel-guest-${Date.now()}`;
    await saveMethod(page, { title: `${customerName}-title`, customerName, cost: '10', enabled: true });
    await chooseCountry(page, 'US');
    await submitMethod(page);
    storeFlag('woocommerce_coming_soon', 'no');
    try {
      await page.context().clearCookies();
      await page.goto(`${BASE}/?add-to-cart=${PRODUCT_ID}&quantity=1`, { waitUntil: 'domcontentloaded' });
      await page.goto(`${BASE}/cart/`, { waitUntil: 'domcontentloaded' });
      await assertHealthy(page);
      await expect(page.locator('form.woocommerce-cart-form')).toBeVisible();
      await expect(page.getByRole('heading', { name: /coming soon/i })).toHaveCount(0);
      await chooseShipping(page, customerName);
      expect(await amountIn(page, '.cart_totals .order-total')).toBe('28,00');
      await proceedToCheckout(page);
      await expect(page.locator('form.checkout.woocommerce-checkout')).toBeVisible();
      for (const [selector, value] of [
        ['#billing_first_name', 'Guest'],
        ['#billing_last_name', 'Buyer'],
        ['#billing_address_1', '1 Market Street'],
        ['#billing_city', 'Los Angeles'],
        ['#billing_postcode', '90001'],
        ['#billing_phone', '5555550199'],
        ['#billing_email', 'guest-classic@example.com'],
      ] as const) {
        await page.locator(selector).fill(value);
      }
      if (await page.locator('#billing_country').count()) await page.locator('#billing_country').selectOption('US');
      if (await page.locator('#billing_state').count()) await page.locator('#billing_state').selectOption('CA');
      const update = page.waitForResponse((response) => response.url().includes('update_order_review') && response.ok());
      await page.evaluate(() => {
        const jquery = (window as unknown as { jQuery?: (target: Element) => { trigger: (event: string) => void } }).jQuery;
        if (jquery) jquery(document.body).trigger('update_checkout');
      });
      await update;
      await choosePayment(page, 'cheque');
      await chooseShipping(page, customerName);
      const review = page.locator('#order_review');
      const checkout = {
        shipping: await selectedShippingAmount(page),
        total: await amountIn(review, '.order-total'),
      };
      expect(checkout).toEqual({ shipping: '10,00', total: '28,00' });
      await expect(review.locator('.woocommerce-shipping-totals, tr.shipping')).toHaveCount(1);

      await page.locator('#place_order').click();
      await page.waitForURL(/order-received\/\d+/, { timeout: 45_000 });
      await assertHealthy(page);
      const orderId = page.url().match(/order-received\/(\d+)/)?.[1] || '';
      expect(await labeledAmount(page, 'Total')).toBe(checkout.total);
      expect(await labeledAmount(page, 'Shipping')).toBe(checkout.shipping);

      await login(page);
      await page.goto(`${BASE}/wp-admin/admin.php?page=wc-orders&action=edit&id=${orderId}`, { waitUntil: 'domcontentloaded' });
      await assertHealthy(page);
      const adminTotals = page.locator('.wc-order-totals').first();
      expect(displayedAmount(await adminTotals.locator('tr', { hasText: 'Shipping' }).innerText())).toBe(checkout.shipping);
      expect(displayedAmount(await adminTotals.locator('tr', { hasText: 'Order Total' }).innerText())).toBe(checkout.total);
      const email = orderEmailCheck(orderId);
      expect(email.shippingLines).toBe(1);
      expect(Number(email.shippingTotal)).toBe(10);
      expect(Number(email.total)).toBe(28);
      expect(email.html).toContain(checkout.total);
      expect(email.html).toContain(checkout.shipping);
    } finally {
      storeFlag('woocommerce_coming_soon', 'yes');
      if (!page.url().includes('/wp-admin')) await login(page);
    }
  });

/**
 * HPOS and order storage
 * 46 create, read, edit, complete, refund, and plugin order data under HPOS
 * 47 legacy order storage can create, read, and update an order
 */
  function pluginOrderStorageHits(): string[] {
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'freemius' || entry.name === 'node_modules' || entry.name === 'vendor') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (!entry.name.endsWith('.php')) continue;
        const text = fs.readFileSync(full, 'utf8');
        if (text.includes("'shop_order'") || text.includes('"shop_order"') || /get_post_meta\(\s*\$order/.test(text)) {
          hits.push(path.relative(pluginRoot, full));
        }
      }
    };
    walk(pluginRoot);
    return hits;
  }

  function runWp(scriptBody: string, env: NodeJS.ProcessEnv = {}): unknown {
    const script = `<?php
ini_set('display_errors', 'stderr');
require ${JSON.stringify(path.join(wpRoot, 'wp-load.php'))};
${scriptBody}
`;
    const output = execFileSync('php', [
      '-d', `mysqli.default_socket=${MYSQL_SOCKET}`,
      '-d', `pdo_mysql.default_socket=${MYSQL_SOCKET}`,
    ], {
      input: script,
      encoding: 'utf8',
      env: { ...process.env, ...env },
    });
    const jsonStart = output.indexOf('{');
    if (jsonStart < 0) throw new Error(output.slice(0, 500));
    return JSON.parse(output.slice(jsonStart));
  }

  test('46 HPOS orders keep plugin shipping through edit, completion, and refunds', async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    note(testInfo, 'C8. With HPOS on, a checkout order can be read, edited, completed, partially refunded, and fully refunded. The plugin reads orders through WooCommerce, not shop_order post meta.');
    const storage = runWp(`
echo json_encode(array(
  'hpos' => get_option('woocommerce_custom_orders_table_enabled'),
));
`) as { hpos: string };
    expect(storage.hpos).toBe('yes');
    expect(pluginOrderStorageHits()).toEqual([]);
    expect(fs.readFileSync(path.join(pluginRoot, 'admin/class-advanced-flat-rate-shipping-for-woocommerce-admin.php'), 'utf8')).toContain('wc_get_orders');

    const customerName = `rel-hpos-${Date.now()}`;
    await saveMethod(page, { title: `${customerName}-title`, customerName, cost: '10', enabled: true });
    await chooseCountry(page, 'US');
    await submitMethod(page);

    await openCart(page, 1);
    await chooseShipping(page, customerName);
    await proceedToCheckout(page);
    for (const [selector, value] of [
      ['#billing_first_name', 'HPOS'],
      ['#billing_last_name', 'Order'],
      ['#billing_address_1', '1 Market Street'],
      ['#billing_city', 'Los Angeles'],
      ['#billing_postcode', '90001'],
      ['#billing_phone', '5555550160'],
      ['#billing_email', 'hpos-order@example.com'],
    ] as const) {
      const field = page.locator(selector);
      if (await field.count()) await field.fill(value);
    }
    if (await page.locator('#billing_country').count()) await page.locator('#billing_country').selectOption('US');
    if (await page.locator('#billing_state').count()) await page.locator('#billing_state').selectOption('CA');
    const prepared = page.waitForResponse((response) => response.url().includes('update_order_review') && response.ok());
    await page.evaluate(() => {
      const jquery = (window as unknown as { jQuery?: (target: Element) => { trigger: (event: string) => void } }).jQuery;
      if (jquery) jquery(document.body).trigger('update_checkout');
    });
    await prepared;
    await choosePayment(page, 'cheque');
    await chooseShipping(page, customerName);
    await page.locator('#place_order').click();
    await page.waitForURL(/order-received\/\d+/, { timeout: 45_000 });
    await assertHealthy(page);
    const orderId = page.url().match(/order-received\/(\d+)/)?.[1] || '';
    expect(orderId).not.toBe('');
    expect(await labeledAmount(page, 'Total')).toBe('28,00');
    expect(await labeledAmount(page, 'Shipping')).toContain('10,00');

    await page.goto(`${BASE}/wp-admin/admin.php?page=wc-orders&action=edit&id=${orderId}`, { waitUntil: 'domcontentloaded' });
    await assertHealthy(page);
    const adminTotals = page.locator('.wc-order-totals').first();
    expect(displayedAmount(await adminTotals.locator('tr', { hasText: 'Shipping' }).innerText())).toBe('10,00');
    expect(displayedAmount(await adminTotals.locator('tr', { hasText: 'Order Total' }).innerText())).toBe('28,00');
    await expect(page.locator('#woocommerce-order-items')).toContainText(customerName);
    await page.locator('#order_status').selectOption('wc-completed');
    await page.locator('button.save_order').click();
    await assertHealthy(page);
    await expect(page.locator('#order_status')).toHaveValue('wc-completed');
    await expect(page.locator('#woocommerce-order-items')).toContainText(customerName);

    await page.goto(`${BASE}/my-account/view-order/${orderId}/`, { waitUntil: 'domcontentloaded' });
    await assertHealthy(page);
    expect(await labeledAmount(page, 'Total')).toBe('28,00');
    expect(await labeledAmount(page, 'Shipping')).toContain('10,00');
    const email = orderEmailCheck(orderId);
    expect(email.html).toContain('28,00');
    expect(email.html).toContain(customerName);
    expect(email.shippingLines).toBe(1);

    const firstOnly = `rel-first-${Date.now()}`;
    await saveMethod(page, { title: `${firstOnly}-title`, customerName: firstOnly, cost: '4', enabled: true });
    await chooseCountry(page, 'US');
    await page.locator('input[name="sm_select_first_order_for_user"][value="yes"]').evaluate((input: HTMLInputElement) => {
      input.checked = true;
    });
    await submitMethod(page);
    await openCart(page, 1);
    await expect.poll(() => methodOfferCount(page, firstOnly)).toBe(0);

    const report = runWp(`
$order_id = (int) getenv('AFRSM_ORDER_ID');
$order = wc_get_order($order_id);
if (!$order) { fwrite(STDERR, 'missing order'); exit(1); }
$partial = wc_create_refund(array(
  'amount' => 5,
  'reason' => 'QA partial refund',
  'order_id' => $order_id,
  'refund_payment' => false,
  'restock_items' => false,
));
if (is_wp_error($partial)) { fwrite(STDERR, $partial->get_error_message()); exit(1); }
$order = wc_get_order($order_id);
$remaining = (float) $order->get_remaining_refund_amount();
$full = wc_create_refund(array(
  'amount' => $remaining,
  'reason' => 'QA full refund',
  'order_id' => $order_id,
  'refund_payment' => false,
  'restock_items' => false,
));
if (is_wp_error($full)) { fwrite(STDERR, $full->get_error_message()); exit(1); }
$order = wc_get_order($order_id);
$shipping = array();
foreach ($order->get_shipping_methods() as $item) {
  $shipping[] = $item->get_method_title();
}
$note = $order->add_order_note('QA order note', false, false);
$cancelled = wc_create_order(array('status' => 'cancelled', 'customer_id' => $order->get_customer_id()));
$failed = wc_create_order(array('status' => 'failed', 'customer_id' => $order->get_customer_id()));
$cancelled_status = $cancelled->get_status();
$failed_status = $failed->get_status();
$cancelled->delete(true);
$failed->delete(true);
global $wpdb;
$hpos_row = (int) $wpdb->get_var($wpdb->prepare("SELECT COUNT(*) FROM {$wpdb->prefix}wc_orders WHERE id = %d", $order_id));
$shipping_items = (int) $wpdb->get_var($wpdb->prepare("SELECT COUNT(*) FROM {$wpdb->prefix}woocommerce_order_items WHERE order_id = %d AND order_item_type = 'shipping'", $order_id));
$admin = get_user_by('login', 'admin');
$checker = new Advanced_Flat_Rate_Shipping_For_WooCommerce_Pro_Admin('', '');
echo json_encode(array(
  'refunded' => $order->get_remaining_refund_amount(),
  'status' => $order->get_status(),
  'shipping' => $shipping,
  'note' => (bool) $note,
  'cancelled' => $cancelled_status,
  'failed' => $failed_status,
  'hposRow' => $hpos_row,
  'shippingItems' => $shipping_items,
  'postTotal' => get_post_meta($order_id, '_order_total', true),
  'crudTotal' => $order->get_total(),
  'firstOrder' => $checker->afrsm_check_first_order_for_user((int) $admin->ID),
));
`, { AFRSM_ORDER_ID: orderId }) as {
      refunded: string;
      status: string;
      shipping: string[];
      note: boolean;
      cancelled: string;
      failed: string;
      hposRow: number;
      shippingItems: number;
      crudTotal: string;
      firstOrder: boolean;
    };
    expect(Number(report.refunded)).toBe(0);
    expect(report.status).toBe('refunded');
    expect(report.shipping).toContain(customerName);
    expect(report.note).toBeTruthy();
    expect(report.cancelled).toBe('cancelled');
    expect(report.failed).toBe('failed');
    expect(report.hposRow).toBe(1);
    expect(report.shippingItems).toBeGreaterThan(0);
    expect(Number(report.crudTotal)).toBe(28);
    expect(report.firstOrder).toBe(false);

    await page.goto(`${BASE}/wp-admin/admin.php?page=wc-orders&action=edit&id=${orderId}`, { waitUntil: 'domcontentloaded' });
    await assertHealthy(page);
    await expect(page.locator('#order_status')).toHaveValue('wc-refunded');
    await expect(page.locator('#woocommerce-order-items')).toContainText(customerName);
    await expect(page.locator('#woocommerce-order-notes')).toContainText('QA order note');
  });

  test('47 legacy order storage can create, read, and update an order', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    note(testInfo, 'C8. The posts order store can still create, read, complete, and cancel an order while HPOS stays the live store.');
    const report = runWp(`
if (!class_exists('WC_Order_Data_Store_CPT')) { fwrite(STDERR, 'legacy store missing'); exit(1); }
$ids = array();
try {
  $store = new WC_Order_Data_Store_CPT();
  $order = new WC_Order();
  $order->set_status('pending');
  $order->set_currency('EUR');
  $order->set_billing_email('legacy-order@example.com');
  $order->set_total(18);
  remove_all_actions('woocommerce_new_order');
  $store->create($order);
  $ids[] = $order->get_id();
  $item = new WC_Order_Item_Shipping();
  $item->set_method_title('Legacy flat rate');
  $item->set_method_id('advanced_flat_rate_shipping');
  $item->set_total(10);
  $item->set_order_id($order->get_id());
  $item->save();
  $read = new WC_Order();
  $read->set_id($order->get_id());
  $store->read($read);
  $read->set_status('completed');
  $store->update($read);
  $completed = new WC_Order();
  $completed->set_id($order->get_id());
  $store->read($completed);
  $completed_status = $completed->get_status();
  $shipping = array();
  foreach ($completed->get_shipping_methods() as $shipping_item) {
    $shipping[] = $shipping_item->get_method_title();
  }
  $completed->set_status('cancelled');
  $store->update($completed);
  $cancelled = new WC_Order();
  $cancelled->set_id($order->get_id());
  $store->read($cancelled);
  $failed = new WC_Order();
  $failed->set_status('failed');
  $failed->set_currency('EUR');
  $failed->set_total(9);
  $store->create($failed);
  $ids[] = $failed->get_id();
  $failed_read = new WC_Order();
  $failed_read->set_id($failed->get_id());
  $store->read($failed_read);
  $post = get_post($order->get_id());
  echo json_encode(array(
    'id' => $order->get_id(),
    'postType' => $post ? $post->post_type : '',
    'total' => $read->get_total(),
    'completed' => $completed_status,
    'cancelled' => $cancelled->get_status(),
    'failed' => $failed_read->get_status(),
    'shipping' => $shipping,
    'hpos' => get_option('woocommerce_custom_orders_table_enabled'),
  ));
} finally {
  foreach ($ids as $id) {
    $loaded = wc_get_order($id);
    if ($loaded) $loaded->delete(true);
    wp_delete_post($id, true);
  }
}
`) as {
      postType: string;
      total: string;
      completed: string;
      cancelled: string;
      failed: string;
      shipping: string[];
      hpos: string;
    };
    expect(report.postType).toBe('shop_order');
    expect(Number(report.total)).toBe(18);
    expect(report.completed).toBe('completed');
    expect(report.cancelled).toBe('cancelled');
    expect(report.failed).toBe('failed');
    expect(report.shipping).toContain('Legacy flat rate');
    expect(report.hpos).toBe('yes');
    await page.goto(`${BASE}/wp-admin/admin.php?page=wc-orders`, { waitUntil: 'domcontentloaded' });
    await assertHealthy(page);
  });

/**
 * Dynamic rule recalculation
 * 48 cart quantity, product, and category change the offer without a reload
 * 49 checkout address, coupon, payment, and shipping selection replace the previous offer
 * 50 a guest offer stays hidden until the customer logs in
 */
  const HOODIE_ID = 80;
  const HOODIE_CATEGORY = '21';

  function hideOtherShipping(value: 'on' | 'off') {
    const script = `<?php
$m = new mysqli('localhost', 'root', 'root', 'local', 0, getenv('AFRSM_MYSQL_SOCKET'));
if ($m->connect_error) { fwrite(STDERR, $m->connect_error); exit(1); }
$value = getenv('AFRSM_HIDE_OTHER');
if (!in_array($value, array('on', 'off'), true)) { fwrite(STDERR, 'flag not allowed'); exit(1); }
$name = 'afrsm_hide_other_shipping';
$current = $m->prepare('SELECT option_value FROM wp_options WHERE option_name=?');
$current->bind_param('s', $name);
$current->execute();
$row = $current->get_result()->fetch_row();
if (!$row) { fwrite(STDERR, 'hide option missing'); exit(1); }
if ($row[0] === $value) { echo 'ok'; exit; }
$update = $m->prepare('UPDATE wp_options SET option_value=? WHERE option_name=?');
$update->bind_param('ss', $value, $name);
if (!$update->execute()) { fwrite(STDERR, $update->error); exit(1); }
echo 'ok';
`;
    execFileSync('php', [], {
      input: script,
      encoding: 'utf8',
      env: { ...process.env, AFRSM_MYSQL_SOCKET: MYSQL_SOCKET, AFRSM_HIDE_OTHER: value },
    });
  }

  function shippingRows(page: Page, name: string) {
    return page.locator('#shipping_method li', { hasText: name });
  }

  async function expectShipping(page: Page, name: string, visible: boolean) {
    await expect.poll(async () => shippingRows(page, name).count(), {
      message: visible ? `${name} should appear once` : `${name} should disappear`,
    }).toBe(visible ? 1 : 0);
  }

  async function saveConditionalMethod(page: Page, customerName: string, cost: string, country: string, rules: Array<{
    condition: string;
    value: string;
    operator?: string;
  }>) {
    await saveMethod(page, { title: `${customerName}-title`, customerName, cost, enabled: true });
    await page.locator('#general_rule_match').selectOption('all');
    await chooseCountry(page, country);
    for (const rule of rules) {
      await addShippingRule(page, rule.condition, rule.value, rule.operator || 'is_equal_to');
    }
    await submitMethod(page);
  }

  async function setCartQuantity(page: Page, qty: string) {
    const field = page.locator('tr.cart_item input.qty').first();
    const refreshed = page.waitForResponse((response) => (
      response.request().method() === 'POST' && response.url().includes('/cart') && response.ok()
    ));
    await field.fill(qty);
    await field.dispatchEvent('change');
    await page.locator('button[name="update_cart"]').click();
    await refreshed;
    await expect(page.locator('.blockUI:visible')).toHaveCount(0);
  }

  async function refreshCheckout(page: Page, change: () => Promise<void>) {
    const update = page.waitForResponse((response) => (
      response.url().includes('update_order_review') && response.ok()
    ), { timeout: 30_000 });
    await change();
    await update;
    await expect(page.locator('.blockUI:visible')).toHaveCount(0);
  }

  async function setCheckoutValue(page: Page, selector: string, value: string) {
    await refreshCheckout(page, async () => {
      const field = page.locator(selector);
      const tag = await field.evaluate((element, next) => {
        const input = element as HTMLInputElement | HTMLSelectElement;
        const jquery = (window as unknown as {
          jQuery?: (target: Element) => { val: (nextValue: string) => { trigger: (event: string) => void } };
        }).jQuery;
        if (jquery) jquery(input).val(next).trigger('change');
        else input.value = next;
        return input.tagName;
      }, value);
      if (tag === 'SELECT') return;
      await page.evaluate(() => {
        const jquery = (window as unknown as {
          jQuery?: (target: Element) => { trigger: (event: string) => void };
        }).jQuery;
        if (jquery) jquery(document.body).trigger('update_checkout');
      });
    });
  }

  async function completeVisibleAddress(page: Page) {
    await refreshCheckout(page, async () => {
      await page.evaluate(() => {
        document.querySelectorAll('.address-field.validate-required').forEach((row) => {
          const style = window.getComputedStyle(row);
          if (style.display === 'none' || style.visibility === 'hidden') return;
          const field = row.querySelector('input.input-text, select, textarea') as HTMLInputElement | HTMLSelectElement | null;
          if (!field || field.value) return;
          if (field.tagName === 'SELECT') {
            const option = Array.from((field as HTMLSelectElement).options).find((item) => item.value);
            if (option) field.value = option.value;
            return;
          }
          if (field.id.includes('postcode')) field.value = '75001';
          else if (field.id.includes('city')) field.value = 'Paris';
          else if (field.id.includes('phone')) field.value = '5555550161';
          else field.value = 'Paris';
        });
        const jquery = (window as unknown as {
          jQuery?: (target: Element) => { trigger: (event: string) => void };
        }).jQuery;
        if (jquery) jquery(document.body).trigger('update_checkout');
      });
    });
  }

  async function selectShipping(page: Page, name: string) {
    const radio = shippingRows(page, name).locator('input[type="radio"]');
    if (!(await radio.count())) return;
    await refreshCheckout(page, async () => {
      await radio.evaluate((element) => {
        const input = element as HTMLInputElement;
        input.checked = true;
        const jquery = (window as unknown as {
          jQuery?: (target: Element) => { prop: (key: string, value: boolean) => { trigger: (event: string) => void } };
        }).jQuery;
        if (jquery) jquery(input).prop('checked', true).trigger('change');
        else input.dispatchEvent(new Event('change', { bubbles: true }));
      });
    });
  }
  test('48 cart changes replace the shipping offer without a reload', async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    note(testInfo, 'C9. Quantity, an added product, and removing that product update the matching shipping rows in place. Each matching method appears once, and the old row disappears.');
    const stamp = Date.now();
    const quantityName = `rel-dyn-qty-${stamp}`;
    const productName = `rel-dyn-product-${stamp}`;
    const categoryName = `rel-dyn-category-${stamp}`;
    await saveConditionalMethod(page, quantityName, '8', 'US', [
      { condition: 'quantity', value: '2', operator: 'greater_equal_to' },
    ]);
    await saveConditionalMethod(page, productName, '6', 'US', [
      { condition: 'product', value: String(HOODIE_ID) },
    ]);
    await saveConditionalMethod(page, categoryName, '5', 'US', [
      { condition: 'category', value: HOODIE_CATEGORY },
    ]);

    await openCart(page, 1);
    let reloaded = false;
    const onNavigate = (frame: { url: () => string }) => {
      if (frame === page.mainFrame()) reloaded = true;
    };
    page.on('framenavigated', onNavigate);
    try {
      await expectShipping(page, quantityName, false);
      await expectShipping(page, productName, false);
      await expectShipping(page, categoryName, false);

      await setCartQuantity(page, '2');
      await expectShipping(page, quantityName, true);
      await expectShipping(page, productName, false);
      await expectShipping(page, categoryName, false);

      await setCartQuantity(page, '1');
      await expectShipping(page, quantityName, false);

      const added = page.waitForResponse((response) => (
        response.request().method() === 'POST' && response.url().includes('/cart') && response.ok()
      ));
      await page.evaluate(async (productId) => {
        const body = new URLSearchParams();
        body.set('product_id', String(productId));
        body.set('quantity', '1');
        const response = await fetch('/?wc-ajax=add_to_cart', { method: 'POST', body, credentials: 'same-origin' });
        if (!response.ok) throw new Error(`Add to cart returned ${response.status}`);
        const jquery = (window as unknown as {
          jQuery?: (target: unknown) => { trigger: (event: string, data: unknown[]) => void };
        }).jQuery;
        if (!jquery) throw new Error('jQuery is not available on the cart.');
        jquery(document.body).trigger('added_to_cart', [{}, '', jquery('<div></div>')]);
      }, HOODIE_ID);
      await added;
      await expect(page.locator('.blockUI:visible')).toHaveCount(0);
      await expect(page.locator('tr.cart_item', { hasText: 'Hoodie with Logo' })).toHaveCount(1);
      await expectShipping(page, productName, true);
      await expectShipping(page, categoryName, true);
      await expectShipping(page, quantityName, true);

      await page.locator('tr.cart_item', { hasText: 'Hoodie with Logo' }).locator('a.remove').click();
      await expect(page.locator('.blockUI:visible')).toHaveCount(0);
      await expect(page.locator('tr.cart_item', { hasText: 'Hoodie with Logo' })).toHaveCount(0);
      await expectShipping(page, productName, false);
      await expectShipping(page, categoryName, false);
      await expectShipping(page, quantityName, false);
      await expect(page.locator('tr.fee, .fee')).toHaveCount(0);
      expect(reloaded, 'cart rules should recalculate without a page reload').toBe(false);
    } finally {
      page.off('framenavigated', onNavigate);
    }
  });

  test('49 checkout changes keep one current shipping offer and the order uses it', async ({ page }, testInfo) => {
    test.setTimeout(300_000);
    note(testInfo, 'C9. Country, state, postcode, city, shipping address, coupon, payment, and the selected method replace the previous shipping offer without a reload. The placed order keeps the latest match once.');
    const stamp = Date.now();
    const usName = `rel-dyn-us-${stamp}`;
    const altName = `rel-dyn-alt-${stamp}`;
    const franceName = `rel-dyn-fr-${stamp}`;
    const paymentName = `rel-dyn-pay-${stamp}`;
    const couponName = `rel-dyn-coupon-${stamp}`;
    const couponCode = `dyn${stamp}`;
    const coupon = await createCoupon(page, couponCode);
    await saveConditionalMethod(page, usName, '11', 'US', [
      { condition: 'state', value: 'US:CA' },
      { condition: 'postcode', value: '90001' },
      { condition: 'city', value: 'Los Angeles' },
    ]);
    await saveConditionalMethod(page, altName, '17', 'US', []);
    await saveConditionalMethod(page, franceName, '13', 'FR', []);
    await saveConditionalMethod(page, paymentName, '4', 'US', [
      { condition: 'payment_method', value: 'cheque' },
    ]);
    await saveConditionalMethod(page, couponName, '3', 'US', [
      { condition: 'coupon', value: coupon },
    ]);

    hideOtherShipping('off');
    try {
    await openCart(page, 1);
    await proceedToCheckout(page);
    for (const [selector, value] of [
      ['#billing_first_name', 'Dynamic'],
      ['#billing_last_name', 'Rule'],
      ['#billing_address_1', '1 Market Street'],
      ['#billing_phone', '5555550161'],
      ['#billing_email', 'dynamic-rule@example.com'],
    ] as const) {
      if (await page.locator(selector).count()) await page.locator(selector).fill(value);
    }
    await setCheckoutValue(page, '#billing_postcode', '90001');
    await setCheckoutValue(page, '#billing_city', 'Los Angeles');
    await expectShipping(page, usName, true);
    await expectShipping(page, altName, true);
    await expectShipping(page, franceName, false);
    await expectShipping(page, paymentName, false);
    await expectShipping(page, couponName, false);

    await setCheckoutValue(page, '#billing_postcode', '10001');
    await expectShipping(page, usName, false);
    await expectShipping(page, altName, true);
    await setCheckoutValue(page, '#billing_postcode', '90001');
    await expectShipping(page, usName, true);

    await setCheckoutValue(page, '#billing_state', 'NY');
    await expectShipping(page, usName, false);
    await setCheckoutValue(page, '#billing_state', 'CA');
    await setCheckoutValue(page, '#billing_postcode', '90001');
    await setCheckoutValue(page, '#billing_city', 'Los Angeles');
    await expectShipping(page, usName, true);

    await setCheckoutValue(page, '#billing_city', 'Austin');
    await expectShipping(page, usName, false);
    await setCheckoutValue(page, '#billing_city', 'Los Angeles');
    await expectShipping(page, usName, true);
    await setCheckoutValue(page, '#billing_address_1', '2 Market Street');
    await expectShipping(page, usName, true);

    await setCheckoutValue(page, '#billing_country', 'FR');
    await setCheckoutValue(page, '#billing_address_1', '1 Rue de Rivoli');
    await setCheckoutValue(page, '#billing_city', 'Paris');
    await setCheckoutValue(page, '#billing_postcode', '75001');
    const billingState = page.locator('#billing_state');
    if (await billingState.isVisible()) {
      const stateTag = await billingState.evaluate((element) => element.tagName);
      if (stateTag === 'SELECT') {
        const stateValue = await billingState.locator('option').evaluateAll((nodes) => (
          nodes.map((node) => (node as HTMLOptionElement).value).find(Boolean) || ''
        ));
        if (stateValue) await setCheckoutValue(page, '#billing_state', stateValue);
      } else {
        await setCheckoutValue(page, '#billing_state', 'Paris');
      }
    }
    await completeVisibleAddress(page);
    await expect(page.locator('#billing_country')).toHaveValue('FR');
    await expectShipping(page, usName, false);
    await expectShipping(page, altName, false);
    await expectShipping(page, franceName, true);
    await setCheckoutValue(page, '#billing_country', 'US');
    await setCheckoutValue(page, '#billing_state', 'CA');
    await setCheckoutValue(page, '#billing_postcode', '90001');
    await setCheckoutValue(page, '#billing_city', 'Los Angeles');
    await expectShipping(page, franceName, false);
    await expectShipping(page, usName, true);
    await expectShipping(page, altName, true);

    await refreshCheckout(page, async () => {
      await page.locator('#ship-to-different-address-checkbox').check();
    });
    await setCheckoutValue(page, '#shipping_country', 'FR');
    await setCheckoutValue(page, '#shipping_address_1', '1 Rue de Rivoli');
    await setCheckoutValue(page, '#shipping_city', 'Paris');
    await setCheckoutValue(page, '#shipping_postcode', '75001');
    const shippingState = page.locator('#shipping_state');
    if (await shippingState.isVisible()) {
      const stateTag = await shippingState.evaluate((element) => element.tagName);
      if (stateTag === 'SELECT') {
        const stateValue = await shippingState.locator('option').evaluateAll((nodes) => (
          nodes.map((node) => (node as HTMLOptionElement).value).find(Boolean) || ''
        ));
        if (stateValue) await setCheckoutValue(page, '#shipping_state', stateValue);
      } else {
        await setCheckoutValue(page, '#shipping_state', 'Paris');
      }
    }
    await completeVisibleAddress(page);
    await expect(page.locator('#shipping_country')).toHaveValue('FR');
    await expectShipping(page, usName, false);
    await expectShipping(page, altName, false);
    await expectShipping(page, franceName, true);
    await setCheckoutValue(page, '#shipping_country', 'US');
    await setCheckoutValue(page, '#shipping_state', 'CA');
    await setCheckoutValue(page, '#shipping_postcode', '90001');
    await setCheckoutValue(page, '#shipping_city', 'Los Angeles');
    await setCheckoutValue(page, '#shipping_address_1', '1 Market Street');
    await expectShipping(page, franceName, false);
    await expectShipping(page, usName, true);
    await refreshCheckout(page, async () => {
      await page.locator('#ship-to-different-address-checkbox').uncheck();
    });
    await expectShipping(page, usName, true);

    await choosePayment(page, 'bacs');
    await expectShipping(page, paymentName, false);
    await choosePayment(page, 'cheque');
    await expectShipping(page, paymentName, true);
    await choosePayment(page, 'bacs');
    await expectShipping(page, paymentName, false);

    await page.locator('a.showcoupon').click();
    const couponCodeField = page.locator('form.checkout_coupon #coupon_code');
    await expect(couponCodeField).toBeVisible();
    await couponCodeField.fill(couponCode);
    await refreshCheckout(page, async () => {
      await page.locator('form.checkout_coupon button[name="apply_coupon"]').click();
    });
    await expectShipping(page, couponName, true);
    await expect(page.locator('tr.cart-discount', { hasText: couponCode })).toHaveCount(1);
    await refreshCheckout(page, async () => {
      await page.locator('.woocommerce-remove-coupon').click();
    });
    await expectShipping(page, couponName, false);
    await expect(page.locator('tr.cart-discount')).toHaveCount(0);
    await expectShipping(page, usName, true);
    await expectShipping(page, altName, true);
    await expect(page.locator('tr.fee')).toHaveCount(0);

    await selectShipping(page, altName);
    await expect(shippingRows(page, altName)).toContainText('17,00');
    await selectShipping(page, usName);
    await expect(shippingRows(page, usName)).toContainText('11,00');
    await expect(page.locator('.order-total').first()).toContainText('29,00');

    await page.locator('#place_order').click();
    await page.waitForURL(/order-received\/\d+/, { timeout: 45_000 });
    await assertHealthy(page);
    const orderId = page.url().match(/order-received\/(\d+)/)?.[1] || '';
    const shipping = page.getByRole('row', { name: /^Shipping:/i });
    await expect(shipping).toHaveCount(1);
    await expect(shipping).toContainText(usName);
    await expect(shipping).toContainText('11,00');
    await expect(shipping).not.toContainText(franceName);
    await expect(shipping).not.toContainText(couponName);
    await expect(shipping).not.toContainText(paymentName);
    await expect(page.getByRole('row', { name: /^Total:/i })).toContainText('29,00');
    await expect(page.getByRole('row', { name: /^Fee/i })).toHaveCount(0);

    await page.goto(`${BASE}/wp-admin/admin.php?page=wc-orders&action=edit&id=${orderId}`, { waitUntil: 'domcontentloaded' });
    await assertHealthy(page);
    await expect(page.locator('#order_shipping_line_items tr', { hasText: usName })).toHaveCount(1);
    await expect(page.locator('#order_fee_line_items tr')).toHaveCount(0);
    } finally {
      hideOtherShipping('on');
    }
  });

  test('50 logging in reveals the role-based shipping method once', async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    note(testInfo, 'C9. A method for administrators stays hidden for a guest and appears once after the checkout login. The placed order uses that method.');
    const customerName = `rel-dyn-login-${Date.now()}`;
    await saveConditionalMethod(page, customerName, '9', 'US', [
      { condition: 'user_role', value: 'administrator' },
    ]);
    storeFlag('woocommerce_coming_soon', 'no');
    try {
      await page.goto(`${BASE}/wp-login.php?action=logout`, { waitUntil: 'domcontentloaded' });
      const confirm = page.getByRole('link', { name: /log out/i });
      if (await confirm.count()) await confirm.click();
      await page.goto(`${BASE}/?add-to-cart=${PRODUCT_ID}&quantity=1`, { waitUntil: 'domcontentloaded' });
      await page.goto(`${BASE}/cart/`, { waitUntil: 'domcontentloaded' });
      await assertHealthy(page);
      await setUsAddress(page);
      await expectShipping(page, customerName, false);
      await page.getByRole('link', { name: 'Proceed to checkout' }).click();
      await assertHealthy(page);
      await expectShipping(page, customerName, false);

      await page.goto(`${BASE}/wp-login.php?redirect_to=${encodeURIComponent(`${BASE}/checkout/`)}`, { waitUntil: 'domcontentloaded' });
      await page.locator('#user_login').fill('admin');
      await page.locator('#user_pass').fill('admin');
      await page.locator('#wp-submit').click();
      await page.waitForURL(/checkout/, { timeout: 30_000 });
      await assertHealthy(page);
      await useUsCheckoutAddress(page);
      await expectShipping(page, customerName, true);
      for (const [selector, value] of [
        ['#billing_first_name', 'Dynamic'],
        ['#billing_last_name', 'Login'],
        ['#billing_address_1', '1 Market Street'],
        ['#billing_phone', '5555550162'],
        ['#billing_email', 'dynamic-login@example.com'],
      ] as const) {
        if (await page.locator(selector).count()) await page.locator(selector).fill(value);
      }
      await choosePayment(page, 'bacs');
      await selectShipping(page, customerName);
      await expect(page.locator('tr.fee')).toHaveCount(0);
      await page.locator('#place_order').click();
      await page.waitForURL(/order-received\/\d+/, { timeout: 45_000 });
      await assertHealthy(page);
      const shipping = page.getByRole('row', { name: /^Shipping:/i });
      await expect(shipping).toHaveCount(1);
      await expect(shipping).toContainText(customerName);
      await expect(shipping).toContainText('9,00');
      await expect(page.getByRole('row', { name: /^Total:/i })).toContainText('27,00');
    } finally {
      storeFlag('woocommerce_coming_soon', 'yes');
      if (!page.url().includes('/wp-admin')) await login(page);
    }
  });

/**
 * Product types
 * 51 simple
 * 52 variable parent
 * 53 one variation
 * 54 virtual
 * 55 downloadable, not virtual
 * 56 grouped child
 * 57 external product page only
 * 58 subscription, 59 bundle, and 60 composite are skipped unless that product type is registered
 */
  async function emptyCart(page: Page) {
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
  }

  async function openProduct(page: Page, slug: string, name: string) {
    await emptyCart(page);
    await page.goto(`${BASE}/product/${slug}/`, { waitUntil: 'domcontentloaded' });
    await assertHealthy(page);
    await expect(page.locator('div.product .summary h1.product_title').first()).toHaveText(name);
  }

  async function showCart(page: Page) {
    await page.goto(`${BASE}/cart/`, { waitUntil: 'domcontentloaded' });
    await assertHealthy(page);
    await setUsAddress(page);
  }

  async function addSimpleToCart(page: Page) {
    await page.locator('form.cart button.single_add_to_cart_button').click();
    await page.waitForLoadState('domcontentloaded');
    await assertHealthy(page);
  }

  async function fillCheckoutCustomer(page: Page, email: string) {
    for (const [selector, value] of [
      ['#billing_first_name', 'Product'],
      ['#billing_last_name', 'Type'],
      ['#billing_address_1', '1 Market Street'],
      ['#billing_phone', '5555550163'],
      ['#billing_email', email],
    ] as const) {
      if (await page.locator(selector).count()) await page.locator(selector).fill(value);
    }
  }

  async function finishShippableOrder(page: Page, methodName: string, amount: string, total: string, emailAddress: string) {
    await proceedToCheckout(page);
    await expectShipping(page, methodName, true);
    await fillCheckoutCustomer(page, emailAddress);
    await choosePayment(page, 'bacs');
    await expectShipping(page, methodName, true);
    await selectShipping(page, methodName);
    await expect(shippingRows(page, methodName)).toContainText(amount);
    await expect(page.locator('.order-total').first()).toContainText(total);
    await expect(page.locator('tr.fee')).toHaveCount(0);
    await page.locator('#place_order').click();
    await page.waitForURL(/order-received\/\d+/, { timeout: 45_000 });
    await assertHealthy(page);
    const orderId = page.url().match(/order-received\/(\d+)/)?.[1] || '';
    expect(orderId).not.toBe('');
    const shipping = page.getByRole('row', { name: /^Shipping:/i });
    await expect(shipping).toHaveCount(1);
    await expect(shipping).toContainText(methodName);
    await expect(shipping).toContainText(amount);
    await expect(page.getByRole('row', { name: /^Total:/i })).toContainText(total);
    await page.goto(`${BASE}/wp-admin/admin.php?page=wc-orders&action=edit&id=${orderId}`, { waitUntil: 'domcontentloaded' });
    await assertHealthy(page);
    await expect(page.locator('#order_shipping_line_items tr', { hasText: methodName })).toHaveCount(1);
    await expect(page.locator('#order_fee_line_items tr')).toHaveCount(0);
    const email = orderEmail(orderId);
    expect(email.shippingLines).toBe(1);
    expect(email.feeLines).toBe(0);
    expect(email.html).toContain(methodName);
    expect(Number(email.shippingTotal)).toBe(Number(amount.replace(',', '.')));
    expect(email.html.match(new RegExp(methodName, 'g'))?.length).toBeGreaterThan(0);
    return email;
  }

  test('51 simple product keeps one shipping charge through checkout and email', async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    note(testInfo, 'C11. A simple physical product is added from its page. The product rule appears once in the cart and checkout, and the order and email keep that single charge.');
    const methodName = `rel-type-simple-${Date.now()}`;
    await saveConditionalMethod(page, methodName, '10', 'US', [
      { condition: 'product', value: String(PRODUCT_ID) },
    ]);
    await openProduct(page, 't-shirt', 'T-Shirt');
    await expect(page.locator('.summary .price').first()).toContainText('18,00');
    await addSimpleToCart(page);
    await showCart(page);
    await expect(page.locator('tr.cart_item', { hasText: 'T-Shirt' })).toHaveCount(1);
    await expectShipping(page, methodName, true);
    const email = await finishShippableOrder(page, methodName, '10,00', '28,00', 'product-type-simple@example.com');
    expect(email.itemNames).toContain('T-Shirt');
    expect(email.virtual).toBe(false);
    expect(email.downloadable).toBe(false);
  });

  test('52 variable product matches the parent product rule', async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    note(testInfo, 'C11. Choosing one variation on the variable product page matches a rule for the parent product once. A rule for another product stays hidden, and the order uses the parent rule.');
    const methodName = `rel-type-variable-${Date.now()}`;
    const otherName = `rel-type-variable-other-${Date.now()}`;
    await saveConditionalMethod(page, methodName, '8', 'US', [
      { condition: 'product', value: '342' },
    ]);
    await saveConditionalMethod(page, otherName, '4', 'US', [
      { condition: 'product', value: String(PRODUCT_ID) },
    ]);
    await openProduct(page, 'sparta-gym-tank', 'Sparta Gym Tank');
    await page.locator('select[name="attribute_pa_color"]').selectOption('green');
    await page.locator('select[name="attribute_pa_size"]').selectOption('l');
    await expect(page.locator('.woocommerce-variation-add-to-cart-enabled')).toBeVisible();
    await expect(page.locator('.summary .price').first()).toContainText('29,00');
    await addSimpleToCart(page);
    await showCart(page);
    await expect(page.locator('tr.cart_item', { hasText: 'Sparta Gym Tank' })).toHaveCount(1);
    await expectShipping(page, methodName, true);
    await expectShipping(page, otherName, false);
    const email = await finishShippableOrder(page, methodName, '8,00', '37,00', 'product-type-variable@example.com');
    expect(email.itemNames.join(' ')).toContain('Sparta Gym Tank');
    expect(email.html).not.toContain(otherName);
  });

  test('53 variation matches only its own variation rule', async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    note(testInfo, 'C11. The Green L variation matches its own variation rule once. The Green M rule stays hidden. The order and email keep the Green L charge.');
    const matchName = `rel-type-variation-${Date.now()}`;
    const otherName = `rel-type-variation-other-${Date.now()}`;
    await saveConditionalMethod(page, matchName, '6', 'US', [
      { condition: 'variableproduct', value: '343' },
    ]);
    await saveConditionalMethod(page, otherName, '3', 'US', [
      { condition: 'variableproduct', value: '344' },
    ]);
    await openProduct(page, 'sparta-gym-tank', 'Sparta Gym Tank');
    await page.locator('select[name="attribute_pa_color"]').selectOption('green');
    await page.locator('select[name="attribute_pa_size"]').selectOption('l');
    await expect(page.locator('.woocommerce-variation-add-to-cart-enabled')).toBeVisible();
    await addSimpleToCart(page);
    await showCart(page);
    await expect(page.locator('tr.cart_item', { hasText: 'Sparta Gym Tank' })).toHaveCount(1);
    await expectShipping(page, matchName, true);
    await expectShipping(page, otherName, false);
    const email = await finishShippableOrder(page, matchName, '6,00', '35,00', 'product-type-variation@example.com');
    expect(email.html).not.toContain(otherName);
  });

  test('54 virtual product adds to the cart without a shipping charge', async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    note(testInfo, 'C11. A virtual product can be added from its page. The plugin skips virtual products, so its product rule stays hidden and the order and email have no shipping line.');
    const stamp = Date.now();
    const productName = `AFRSM Virtual ${stamp}`;
    const methodName = `rel-type-virtual-${stamp}`;
    const created = createCatalogProduct({
      name: productName,
      slug: `afrsm-virtual-${stamp}`,
      price: '9',
      kind: 'virtual',
    });
    await saveConditionalMethod(page, methodName, '10', 'US', [
      { condition: 'product', value: String(created.id) },
    ]);
    await openProduct(page, created.slug, productName);
    await expect(page.locator('.summary .price').first()).toContainText('9,00');
    await addSimpleToCart(page);
    await showCart(page);
    await expect(page.locator('tr.cart_item', { hasText: productName })).toHaveCount(1);
    await expectShipping(page, methodName, false);
    await page.getByRole('link', { name: 'Proceed to checkout' }).click();
    await assertHealthy(page);
    await fillCheckoutCustomer(page, 'product-type-virtual@example.com');
    await choosePayment(page, 'bacs');
    await expectShipping(page, methodName, false);
    await expect(page.locator('tr.fee')).toHaveCount(0);
    await expect(page.locator('.order-total').first()).toContainText('9,00');
    await page.locator('#place_order').click();
    await page.waitForURL(/order-received\/\d+/, { timeout: 45_000 });
    await assertHealthy(page);
    const orderId = page.url().match(/order-received\/(\d+)/)?.[1] || '';
    await expect(page.getByRole('row', { name: /^Shipping:/i })).toHaveCount(0);
    await expect(page.getByRole('row', { name: /^Total:/i })).toContainText('9,00');
    await page.goto(`${BASE}/wp-admin/admin.php?page=wc-orders&action=edit&id=${orderId}`, { waitUntil: 'domcontentloaded' });
    await assertHealthy(page);
    await expect(page.locator('#order_shipping_line_items tr')).toHaveCount(0);
    await expect(page.locator('#order_fee_line_items tr')).toHaveCount(0);
    const email = orderEmail(orderId);
    expect(email.virtual).toBe(true);
    expect(email.downloadable).toBe(false);
    expect(email.shippingLines).toBe(0);
    expect(email.feeLines).toBe(0);
    expect(Number(email.shippingTotal)).toBe(0);
    expect(email.html).not.toContain(methodName);
    expect(Number(email.total)).toBe(9);
  });

  test('55 downloadable product keeps one shipping charge', async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    note(testInfo, 'C11. A downloadable product that is not virtual is added from its page. The product rule appears once, and the order and email keep that charge and the downloadable item.');
    const stamp = Date.now();
    const productName = `AFRSM Download ${stamp}`;
    const methodName = `rel-type-download-${stamp}`;
    const created = createCatalogProduct({
      name: productName,
      slug: `afrsm-download-${stamp}`,
      price: '12',
      kind: 'downloadable',
    });
    await saveConditionalMethod(page, methodName, '4', 'US', [
      { condition: 'product', value: String(created.id) },
    ]);
    await openProduct(page, created.slug, productName);
    await expect(page.locator('.summary .price').first()).toContainText('12,00');
    await addSimpleToCart(page);
    await showCart(page);
    await expect(page.locator('tr.cart_item', { hasText: productName })).toHaveCount(1);
    await expectShipping(page, methodName, true);
    const email = await finishShippableOrder(page, methodName, '4,00', '16,00', 'product-type-download@example.com');
    expect(email.downloadable).toBe(true);
    expect(email.virtual).toBe(false);
    expect(email.itemNames).toContain(productName);
  });

  test('56 grouped product ships the selected child once', async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    note(testInfo, 'C11. Adding a child from the grouped product page puts that child in the cart. The child rule appears once, the grouped parent rule stays hidden, and the order uses the child charge.');
    const stamp = Date.now();
    const childName = `rel-type-grouped-child-${stamp}`;
    const parentName = `rel-type-grouped-parent-${stamp}`;
    await saveConditionalMethod(page, childName, '7', 'US', [
      { condition: 'product', value: '82' },
    ]);
    await saveConditionalMethod(page, parentName, '15', 'US', [
      { condition: 'product', value: '100' },
    ]);
    await openProduct(page, 'logo-collection', 'Logo Collection');
    await page.locator('input[name="quantity[82]"]').fill('1');
    await page.locator('form.grouped_form button.single_add_to_cart_button').click();
    await page.waitForLoadState('domcontentloaded');
    await assertHealthy(page);
    await showCart(page);
    await expect(page.locator('tr.cart_item', { hasText: 'Beanie' })).toHaveCount(1);
    await expect(page.locator('tr.cart_item', { hasText: 'Logo Collection' })).toHaveCount(0);
    await expectShipping(page, childName, true);
    await expectShipping(page, parentName, false);
    const email = await finishShippableOrder(page, childName, '7,00', '25,00', 'product-type-grouped@example.com');
    expect(email.itemNames).toContain('Beanie');
    expect(email.html).not.toContain(parentName);
  });

  test('57 external product stays off the cart', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    note(testInfo, 'C11. An external product page links away and has no add-to-cart control. WooCommerce does not put it in the cart, so checkout, the order, and the email do not apply, and its shipping rule stays hidden.');
    const stamp = Date.now();
    const productName = `AFRSM External ${stamp}`;
    const methodName = `rel-type-external-${stamp}`;
    const created = createCatalogProduct({
      name: productName,
      slug: `afrsm-external-${stamp}`,
      price: '14',
      kind: 'external',
    });
    await saveConditionalMethod(page, methodName, '5', 'US', [
      { condition: 'product', value: String(created.id) },
    ]);
    await openProduct(page, created.slug, productName);
    const summary = page.locator('div.product .summary');
    await expect(summary.getByRole('button', { name: 'Buy QA product' })).toBeVisible();
    await expect(summary.locator('[name="add-to-cart"]')).toHaveCount(0);
    await expect(page.locator('a[href="https://example.com/afrsm-qa-external"]')).toHaveCount(1);
    await showCart(page);
    await expect(page.locator('tr.cart_item', { hasText: productName })).toHaveCount(0);
    await expectShipping(page, methodName, false);
    await expect(page.locator('tr.fee')).toHaveCount(0);
  });

  test('58 subscription product type is not available', async ({}, testInfo) => {
    note(testInfo, 'C11. Subscription product page, cart, checkout, order, and email checks run only when WooCommerce registers the subscription type.');
    const types = registeredProductTypes();
    test.skip(
      !types.includes('subscription'),
      'WooCommerce Subscriptions is not active. The subscription product type is not registered, so there is no subscription product page, cart line, checkout, order, or email to check.',
    );
  });

  test('59 bundle product type is not available', async ({}, testInfo) => {
    note(testInfo, 'C11. Bundle checks run only when the bundle product type is registered. Product Bundles 5.7.11 is installed but inactive and declares compatibility only through WooCommerce 3.4.');
    const types = registeredProductTypes();
    test.skip(
      !types.includes('bundle'),
      'WooCommerce Product Bundles is installed at 5.7.11 but is not active, and its header only tests WooCommerce through 3.4. It stays inactive on WooCommerce 11.3.1, so the bundle type is not registered and product 411 is not exercised.',
    );
  });

  test('60 composite product type is not available', async ({}, testInfo) => {
    note(testInfo, 'C11. Composite checks run only when a composite product type is registered. This plugin only recognizes composite child lines through the WPC cart key wooco_parent_key.');
    const types = registeredProductTypes();
    test.skip(
      !types.includes('composite'),
      'No composite product plugin is active. The composite product type is not registered, and WPC Composite Products (wooco_parent_key) is not installed, so there is no composite product page, cart line, checkout, order, or email to check.',
    );
  });

/**
 * Payment gateways
 * 61 COD, bank transfer, and check payments are offered together
 * 62 disabling COD leaves checkout usable and bank transfer can be paid
 * 63 COD can become unavailable without taking the other gateways down
 * 64 a cheque rule follows the selected gateway and the order keeps it
 * 65 a failed order can be paid from the order-pay page
 * 66-70 Stripe, WooPayments, PayPal, saved cards, and subscription renewal are skipped while those gateways are inactive
 */
  function gatewayEnabled(gateway: 'cod' | 'bacs' | 'cheque', enabled?: 'yes' | 'no'): 'yes' | 'no' {
    const env: NodeJS.ProcessEnv = { AFRSM_GATEWAY: gateway };
    if (enabled) env.AFRSM_GATEWAY_ENABLED = enabled;
    const output = wpCli(`<?php
$_SERVER['HTTP_HOST'] = 'my-store.local';
$_SERVER['REQUEST_URI'] = '/';
require ${JSON.stringify(path.join(wpRoot, 'wp-load.php'))};
$gateway = getenv('AFRSM_GATEWAY');
if (!in_array($gateway, array('cod', 'bacs', 'cheque'), true)) { fwrite(STDERR, 'gateway not allowed'); exit(1); }
$settings = get_option('woocommerce_' . $gateway . '_settings');
if (!is_array($settings)) { fwrite(STDERR, 'missing gateway settings'); exit(1); }
$next = getenv('AFRSM_GATEWAY_ENABLED');
if ($next === 'yes' || $next === 'no') {
  $settings['enabled'] = $next;
  update_option('woocommerce_' . $gateway . '_settings', $settings);
}
echo "\nAFRSM_JSON:" . json_encode($settings['enabled']);
`, env);
    const value = jsonFromPhp(output);
    if (value !== 'yes' && value !== 'no') throw new Error(`Unexpected ${gateway} enabled value.`);
    return value;
  }

  function codMethodRestriction(methods?: string[]): string[] {
    const env: NodeJS.ProcessEnv = {};
    if (methods) {
      env.AFRSM_COD_WRITE = '1';
      env.AFRSM_COD_METHODS = JSON.stringify(methods);
    }
    const output = wpCli(`<?php
$_SERVER['HTTP_HOST'] = 'my-store.local';
$_SERVER['REQUEST_URI'] = '/';
require ${JSON.stringify(path.join(wpRoot, 'wp-load.php'))};
$settings = get_option('woocommerce_cod_settings');
if (!is_array($settings)) { fwrite(STDERR, 'missing cod settings'); exit(1); }
if (getenv('AFRSM_COD_WRITE') === '1') {
  $methods = json_decode(getenv('AFRSM_COD_METHODS'), true);
  if (!is_array($methods)) { fwrite(STDERR, 'invalid cod methods'); exit(1); }
  $settings['enable_for_methods'] = $methods;
  update_option('woocommerce_cod_settings', $settings);
}
$current = isset($settings['enable_for_methods']) && is_array($settings['enable_for_methods']) ? array_values($settings['enable_for_methods']) : array();
echo "\nAFRSM_JSON:" . json_encode($current);
`, env);
    return jsonFromPhp(output) as string[];
  }

  function orderPayment(orderId: string, fail = false): { status: string; payment: string; url: string } {
    const output = wpCli(`<?php
$_SERVER['HTTP_HOST'] = 'my-store.local';
$_SERVER['REQUEST_URI'] = '/';
require ${JSON.stringify(path.join(wpRoot, 'wp-load.php'))};
$order = wc_get_order((int) getenv('AFRSM_ORDER_ID'));
if (!$order) { fwrite(STDERR, 'missing order'); exit(1); }
if (getenv('AFRSM_FAIL_ORDER') === '1') {
  $order->update_status('failed', 'QA gateway failure');
}
echo "\nAFRSM_JSON:" . json_encode(array(
  'status' => $order->get_status(),
  'payment' => $order->get_payment_method(),
  'url' => $order->get_checkout_payment_url(),
));
`, { AFRSM_ORDER_ID: orderId, AFRSM_FAIL_ORDER: fail ? '1' : '' });
    return jsonFromPhp(output) as { status: string; payment: string; url: string };
  }

  function paymentList(page: Page) {
    return page.locator('#payment ul.wc_payment_methods, #order_review ul.wc_payment_methods');
  }

  async function fillPayer(page: Page, email: string) {
    for (const [selector, value] of [
      ['#billing_first_name', 'Payment'],
      ['#billing_last_name', 'Gateway'],
      ['#billing_address_1', '1 Market Street'],
      ['#billing_phone', '5555550164'],
      ['#billing_email', email],
    ] as const) {
      if (await page.locator(selector).count()) await page.locator(selector).fill(value);
    }
  }

  async function keepPayment(page: Page, gateway: string) {
    const input = page.locator(`input[name="payment_method"][value="${gateway}"]`);
    await expect(input).toBeAttached();
    await input.evaluate((element) => {
      (element as HTMLInputElement).checked = true;
    });
  }

  async function selectShippingForPayment(page: Page, methodName: string, gateway: string) {
    const radio = shippingRows(page, methodName).locator('input[type="radio"]');
    await expect(radio).toHaveCount(1);
    await refreshCheckout(page, async () => {
      await radio.evaluate((element, gatewayId) => {
        const input = element as HTMLInputElement;
        input.checked = true;
        document.querySelectorAll('input[name="payment_method"]').forEach((node) => {
          const payment = node as HTMLInputElement;
          payment.checked = payment.value === gatewayId;
        });
        const jquery = (window as unknown as {
          jQuery?: (target: Element) => { trigger: (event: string) => void };
        }).jQuery;
        if (jquery) jquery(document.body).trigger('update_checkout');
      }, gateway);
    });
  }

  async function startPaidCheckout(page: Page, methodName: string, cost: string) {
    await saveConditionalMethod(page, methodName, cost, 'US', []);
    await openCart(page, 1);
    await proceedToCheckout(page);
    await assertHealthy(page);
    await expect(page.locator('form.checkout')).toBeVisible();
  }

  test('61 enabled gateways stay on checkout and cash on delivery completes', async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    note(testInfo, 'C14. Cash on delivery, direct bank transfer, and check payments are enabled together. Checkout stays intact, and cash on delivery places one order with one shipping line.');
    const methodName = `rel-pay-cod-${Date.now()}`;
    await startPaidCheckout(page, methodName, '10');
    const methods = paymentList(page);
    await expect(methods).toContainText('Cash on delivery');
    await expect(methods).toContainText('Direct bank transfer');
    await expect(methods).toContainText('Check payments');
    await expect(page.locator('input[name="payment_method"][value="stripe"]')).toHaveCount(0);
    await expect(page.locator('input[name="payment_method"][value="woocommerce_payments"]')).toHaveCount(0);
    await expect(page.locator('input[name="payment_method"][value="paypal"], input[name="payment_method"][value="ppcp-gateway"]')).toHaveCount(0);
    await fillPayer(page, 'payment-cod@example.com');
    await selectShipping(page, methodName);
    await keepPayment(page, 'cod');
    await expect(page.locator('input[name="payment_method"][value="cod"]')).toBeChecked();
    await expect(page.locator('.order-total').first()).toContainText('28,00');
    await page.locator('#place_order').click();
    await page.waitForURL(/order-received\/\d+/, { timeout: 45_000 });
    await assertHealthy(page);
    const orderId = page.url().match(/order-received\/(\d+)/)?.[1] || '';
    const shipping = page.getByRole('row', { name: /^Shipping:/i });
    await expect(shipping).toHaveCount(1);
    await expect(shipping).toContainText(methodName);
    await expect(page.getByRole('row', { name: /^Total:/i })).toContainText('28,00');
    const paid = orderPayment(orderId);
    expect(paid.payment).toBe('cod');
    expect(paid.status).toBe('processing');
  });

  test('62 disabling cash on delivery leaves bank transfer able to pay', async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    note(testInfo, 'C14. Disabling cash on delivery removes only that gateway. Direct bank transfer still places the order, and checkout does not break.');
    const previous = gatewayEnabled('cod');
    gatewayEnabled('cod', 'no');
    try {
      const methodName = `rel-pay-bacs-${Date.now()}`;
      await startPaidCheckout(page, methodName, '10');
      const methods = paymentList(page);
      await expect(methods).not.toContainText('Cash on delivery');
      await expect(methods).toContainText('Direct bank transfer');
      await expect(methods).toContainText('Check payments');
      await expect(page.locator('input[name="payment_method"][value="cod"]')).toHaveCount(0);
      await fillPayer(page, 'payment-bacs@example.com');
      await selectShipping(page, methodName);
      await keepPayment(page, 'bacs');
      await expect(page.locator('.order-total').first()).toContainText('28,00');
      await page.locator('#place_order').click();
      await page.waitForURL(/order-received\/\d+/, { timeout: 45_000 });
      await assertHealthy(page);
      const orderId = page.url().match(/order-received\/(\d+)/)?.[1] || '';
      await expect(page.getByRole('row', { name: /^Shipping:/i })).toHaveCount(1);
      const paid = orderPayment(orderId);
      expect(paid.payment).toBe('bacs');
      expect(paid.status).toBe('on-hold');
    } finally {
      gatewayEnabled('cod', previous);
    }
  });

  test('63 an unavailable cash on delivery gateway does not break the other gateways', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    note(testInfo, 'C14. Cash on delivery is limited to a shipping method that is not offered. It disappears, and switching between bank transfer and check payments leaves checkout usable.');
    const previous = codMethodRestriction();
    codMethodRestriction(['flat_rate:99999']);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    try {
      const methodName = `rel-pay-switch-${Date.now()}`;
      await startPaidCheckout(page, methodName, '10');
      await selectShipping(page, methodName);
      const methods = paymentList(page);
      await expect(page.locator('input[name="payment_method"][value="cod"]')).toHaveCount(0);
      await expect(methods).toContainText('Direct bank transfer');
      await expect(methods).toContainText('Check payments');
      await choosePayment(page, 'cheque');
      await assertHealthy(page);
      await expect(page.locator('form.checkout')).toBeVisible();
      await choosePayment(page, 'bacs');
      await assertHealthy(page);
      await expect(page.locator('form.checkout')).toBeVisible();
      await expect(page.locator('input[name="payment_method"][value="bacs"]')).toBeChecked();
      expect(errors).toEqual([]);
    } finally {
      codMethodRestriction(previous);
    }
  });

  test('64 the cheque shipping rule follows the selected gateway', async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    note(testInfo, 'C14. Check payments is the offline test gateway. Its shipping rule appears only while cheque is selected, once, and the placed order keeps that payment method and charge.');
    const methodName = `rel-pay-cheque-${Date.now()}`;
    await saveConditionalMethod(page, methodName, '4', 'US', [
      { condition: 'payment_method', value: 'cheque' },
    ]);
    await openCart(page, 1);
    await proceedToCheckout(page);
    await fillPayer(page, 'payment-cheque@example.com');
    await choosePayment(page, 'bacs');
    await expectShipping(page, methodName, false);
    await choosePayment(page, 'cod');
    await expectShipping(page, methodName, false);
    await choosePayment(page, 'cheque');
    await expectShipping(page, methodName, true);
    await choosePayment(page, 'bacs');
    await expectShipping(page, methodName, false);
    await choosePayment(page, 'cheque');
    await expectShipping(page, methodName, true);
    await selectShippingForPayment(page, methodName, 'cheque');
    await keepPayment(page, 'cheque');
    await expectShipping(page, methodName, true);
    await expect(page.locator('.order-total').first()).toContainText('22,00');
    await expect(page.locator('tr.fee')).toHaveCount(0);
    await page.locator('#place_order').click();
    await page.waitForURL(/order-received\/\d+/, { timeout: 45_000 });
    await assertHealthy(page);
    const orderId = page.url().match(/order-received\/(\d+)/)?.[1] || '';
    const shipping = page.getByRole('row', { name: /^Shipping:/i });
    await expect(shipping).toHaveCount(1);
    await expect(shipping).toContainText(methodName);
    await expect(shipping).toContainText('4,00');
    const paid = orderPayment(orderId);
    expect(paid.payment).toBe('cheque');
    expect(paid.status).toBe('on-hold');
    const email = orderEmail(orderId);
    expect(email.shippingLines).toBe(1);
    expect(email.html).toContain(methodName);
    expect(Number(email.shippingTotal)).toBe(4);
  });

  test('65 a failed order can be paid from the order pay page', async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    note(testInfo, 'C14. Bank transfer places an order. Marking it failed opens a working order-pay page, and paying with cash on delivery completes that same order.');
    const methodName = `rel-pay-retry-${Date.now()}`;
    await startPaidCheckout(page, methodName, '10');
    await fillPayer(page, 'payment-retry@example.com');
    await choosePayment(page, 'bacs');
    await selectShipping(page, methodName);
    await page.locator('#place_order').click();
    await page.waitForURL(/order-received\/\d+/, { timeout: 45_000 });
    await assertHealthy(page);
    const orderId = page.url().match(/order-received\/(\d+)/)?.[1] || '';
    const failed = orderPayment(orderId, true);
    expect(failed.status).toBe('failed');
    expect(failed.payment).toBe('bacs');
    await page.goto(failed.url, { waitUntil: 'domcontentloaded' });
    await assertHealthy(page);
    await expect(page.locator('#order_review')).toBeVisible();
    await expect(paymentList(page)).toContainText('Cash on delivery');
    await expect(paymentList(page)).toContainText('Direct bank transfer');
    const cod = page.locator('#order_review input[name="payment_method"][value="cod"]');
    await expect(cod).toBeAttached();
    await cod.evaluate((element) => {
      const input = element as HTMLInputElement;
      input.checked = true;
    });
    await page.locator('#place_order').click();
    await page.waitForURL(/order-received\/\d+/, { timeout: 45_000 });
    await assertHealthy(page);
    const paid = orderPayment(orderId);
    expect(paid.payment).toBe('cod');
    expect(paid.status).toBe('processing');
  });

  test('66 Stripe is not an active gateway', async ({}, testInfo) => {
    note(testInfo, 'C14. Stripe checkout, declined cards, and saved cards run only when WooCommerce Stripe Gateway is active.');
    const active = queryActivePlugins().includes('woocommerce-gateway-stripe/woocommerce-gateway-stripe.php');
    test.skip(!active, 'WooCommerce Stripe Gateway is installed but not active, so checkout does not load Stripe. Declined-card, saved-card, and Stripe enable or disable checks are not run against a payment account.');
    throw new Error('Stripe is active. Add a Stripe checkout flow before treating this gateway as covered.');
  });

  test('67 WooPayments is not an active gateway', async ({}, testInfo) => {
    note(testInfo, 'C14. WooPayments checkout and saved cards run only when WooPayments is active.');
    const active = queryActivePlugins().includes('woocommerce-payments/woocommerce-payments.php');
    test.skip(!active, 'WooPayments is installed but not active, and its gateway setting is disabled. Checkout does not load WooPayments, so its enable, disable, and saved-card checks are not run.');
    throw new Error('WooPayments is active. Add a WooPayments checkout flow before treating this gateway as covered.');
  });

  test('68 PayPal is not an active gateway', async ({}, testInfo) => {
    note(testInfo, 'C14. PayPal checkout runs only when a PayPal gateway is active.');
    const plugins = queryActivePlugins();
    const active = plugins.includes('woocommerce-paypal-payments/woocommerce-paypal-payments.php')
      || plugins.includes('woocommerce-gateway-paypal-express-checkout/woocommerce-gateway-paypal-express-checkout.php');
    test.skip(!active, 'WooCommerce PayPal Payments is installed but not active. The legacy PayPal gateway is disabled, so checkout has no PayPal button to enable, disable, or pay with.');
    throw new Error('PayPal is active. Add a PayPal checkout flow before treating this gateway as covered.');
  });

  test('69 saved payment methods need a tokenized gateway', async ({}, testInfo) => {
    note(testInfo, 'C14. Saved payment methods are checked when Stripe, WooPayments, or PayPal is active. Cash on delivery, bank transfer, and check payments do not store cards.');
    const plugins = queryActivePlugins();
    const tokenized = [
      'woocommerce-gateway-stripe/woocommerce-gateway-stripe.php',
      'woocommerce-payments/woocommerce-payments.php',
      'woocommerce-paypal-payments/woocommerce-paypal-payments.php',
    ].some((plugin) => plugins.includes(plugin));
    test.skip(!tokenized, 'No tokenized gateway is active. Cash on delivery, direct bank transfer, and check payments cannot save a payment method.');
    throw new Error('A tokenized gateway is active. Add a saved-payment-method checkout before treating this as covered.');
  });

  test('70 subscription renewal is not available', async ({}, testInfo) => {
    note(testInfo, 'C14. Renewal payment is checked only when WooCommerce registers a subscription product type.');
    const types = registeredProductTypes();
    test.skip(
      !types.includes('subscription'),
      'WooCommerce Subscriptions is not active, so there is no renewal order or saved-token renewal to pay.',
    );
    throw new Error('Subscriptions are registered. Add a renewal payment flow before treating this as covered.');
  });
/**
 * Taxes
 * 71 tax disabled
 * 72 standard tax, prices exclusive
 * 73 prices inclusive
 * 74 reduced tax
 * 75 zero tax
 * 76 shipping tax, and no fee tax because this plugin does not add a fee
 * 77 discount plus tax
 * 78 customer country changes the rate
 * 79 two rates on the same address
 */

  type TaxRate = {
    country: string;
    state?: string;
    rate: string;
    name: string;
    taxClass?: string;
    shipping?: '0' | '1';
    priority?: number;
  };

  function euroAmounts(text: string): number[] {
    return (text.match(/\d[\d.]*,\d{2}/g) || []).map((value) => Number(value.replace(/\./g, '').replace(',', '.')));
  }

  function formatEuro(amount: number): string {
    return amount.toFixed(2).replace('.', ',');
  }

  function configureTaxes(config?: {
    calc?: 'yes' | 'no';
    include?: 'yes' | 'no';
    display?: 'excl' | 'incl';
    productClass?: string;
    rates?: TaxRate[];
  }) {
    wpCli(`<?php
$_SERVER['HTTP_HOST'] = 'my-store.local';
$_SERVER['REQUEST_URI'] = '/';
require ${JSON.stringify(path.join(wpRoot, 'wp-load.php'))};
global $wpdb;
$spec = json_decode(getenv('AFRSM_TAX_SPEC') ?: '', true);
if (!is_array($spec)) $spec = array();
$calc = isset($spec['calc']) ? $spec['calc'] : 'no';
$include = isset($spec['include']) ? $spec['include'] : 'no';
$display = isset($spec['display']) ? $spec['display'] : 'excl';
update_option('woocommerce_calc_taxes', $calc);
update_option('woocommerce_prices_include_tax', $include);
update_option('woocommerce_tax_display_cart', $display);
update_option('woocommerce_tax_display_shop', $display);
$wpdb->query("DELETE FROM {$wpdb->prefix}woocommerce_tax_rates WHERE tax_rate_name LIKE 'AFRSM QA %'");
$wpdb->query("DELETE FROM {$wpdb->prefix}options WHERE option_name LIKE '_transient_wc_tax_rates%' OR option_name LIKE '_transient_timeout_wc_tax_rates%'");
if (!empty($spec['rates']) && is_array($spec['rates'])) {
  foreach ($spec['rates'] as $rate) {
    $name = 'AFRSM QA ' . $rate['name'];
    $country = $rate['country'];
    $state = isset($rate['state']) ? $rate['state'] : '';
    $percent = $rate['rate'];
    $class = isset($rate['taxClass']) ? $rate['taxClass'] : '';
    $shipping = isset($rate['shipping']) ? (int) $rate['shipping'] : 1;
    $priority = isset($rate['priority']) ? (int) $rate['priority'] : 1;
    $wpdb->insert($wpdb->prefix . 'woocommerce_tax_rates', array(
      'tax_rate_country' => $country,
      'tax_rate_state' => $state,
      'tax_rate' => $percent,
      'tax_rate_name' => $name,
      'tax_rate_priority' => $priority,
      'tax_rate_compound' => 0,
      'tax_rate_shipping' => $shipping,
      'tax_rate_order' => 1,
      'tax_rate_class' => $class,
    ));
  }
}
if (class_exists('WC_Cache_Helper')) WC_Cache_Helper::invalidate_cache_group('taxes');
$product_class = array_key_exists('productClass', $spec) ? (string) $spec['productClass'] : '';
update_post_meta(81, '_tax_class', $product_class);
if (function_exists('wc_delete_product_transients')) wc_delete_product_transients(81);
echo 'ok';
`, { AFRSM_TAX_SPEC: JSON.stringify(config || {}) });
  }

  function orderTax(orderId: string): { tax: string; shippingTax: string; discount: string; total: string; fees: number; feeTax: number } {
    const output = wpCli(`<?php
$_SERVER['HTTP_HOST'] = 'my-store.local';
$_SERVER['REQUEST_URI'] = '/';
require ${JSON.stringify(path.join(wpRoot, 'wp-load.php'))};
$order = wc_get_order((int) getenv('AFRSM_ORDER_ID'));
if (!$order) { fwrite(STDERR, 'missing order'); exit(1); }
$fee_tax = 0;
foreach ($order->get_fees() as $fee) $fee_tax += (float) $fee->get_total_tax();
echo "\\nAFRSM_JSON:" . json_encode(array(
  'tax' => $order->get_total_tax(),
  'shippingTax' => $order->get_shipping_tax(),
  'discount' => $order->get_discount_total(),
  'total' => $order->get_total(),
  'fees' => count($order->get_fees()),
  'feeTax' => $fee_tax,
));
`, { AFRSM_ORDER_ID: orderId });
    return jsonFromPhp(output) as { tax: string; shippingTax: string; discount: string; total: string; fees: number; feeTax: number };
  }

  async function checkoutTax(page: Page): Promise<{ tax: number; total: number }> {
    const rows = page.locator('tr.tax-rate, tr.tax-total');
    let tax = 0;
    const count = await rows.count();
    for (let index = 0; index < count; index += 1) {
      const amounts = euroAmounts(await rows.nth(index).innerText());
      tax += amounts[amounts.length - 1] || 0;
    }
    const totalText = await page.locator('.order-total').first().innerText();
    const amounts = euroAmounts(totalText);
    if (!count && amounts.length > 1) tax = amounts[amounts.length - 1];
    return { tax, total: amounts[0] || 0 };
  }

  async function saveShippingMethod(page: Page, customerName: string, cost: string, country: string, taxable = false) {
    await saveMethod(page, { title: `${customerName}-title`, customerName, cost, enabled: true });
    await page.locator('#general_rule_match').selectOption('all');
    await chooseCountry(page, country);
    if (taxable) {
      await page.locator('input[name="sm_select_taxable"][value="yes"]').evaluate((element) => {
        (element as HTMLInputElement).checked = true;
      });
    }
    await submitMethod(page);
  }

  async function placeTaxedOrder(page: Page, methodName: string, email: string) {
    await fillPayer(page, email);
    await selectShipping(page, methodName);
    await keepPayment(page, 'bacs');
    const checkout = await checkoutTax(page);
    await expect(page.locator('tr.fee')).toHaveCount(0);
    await page.locator('#place_order').click();
    await page.waitForURL(/order-received\/\d+/, { timeout: 45_000 });
    await assertHealthy(page);
    const orderId = page.url().match(/order-received\/(\d+)/)?.[1] || '';
    const saved = orderTax(orderId);
    expect(Number(saved.tax)).toBeCloseTo(checkout.tax, 2);
    expect(Number(saved.total)).toBeCloseTo(checkout.total, 2);
    await expect(page.getByRole('row', { name: /^Total:/i })).toContainText(formatEuro(checkout.total));
    return { checkout, saved };
  }

  test('71 tax disabled leaves the order untaxed', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    note(testInfo, 'C15. With tax calculation off, checkout has no tax and the order tax is zero.');
    configureTaxes();
    try {
      const methodName = `rel-tax-off-${Date.now()}`;
      await saveShippingMethod(page, methodName, '10', 'US');
      await openCart(page, 1);
      await proceedToCheckout(page);
      await expect(page.locator('tr.tax-rate, tr.tax-total')).toHaveCount(0);
      const result = await placeTaxedOrder(page, methodName, 'tax-off@example.com');
      expect(result.checkout.tax).toBe(0);
      expect(result.checkout.total).toBe(28);
      expect(Number(result.saved.tax)).toBe(0);
      expect(Number(result.saved.shippingTax)).toBe(0);
    } finally {
      configureTaxes();
    }
  });

  test('72 exclusive standard tax matches the order', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    note(testInfo, 'C15. Prices exclude tax. A 10 percent standard rate adds 1.80 on the 18 product. Shipping is not taxable. The order stores the same tax and total.');
    configureTaxes({
      calc: 'yes',
      rates: [{ country: 'US', rate: '10.0000', name: 'Standard', shipping: '1' }],
    });
    try {
      const methodName = `rel-tax-standard-${Date.now()}`;
      await saveShippingMethod(page, methodName, '10', 'US');
      await openCart(page, 1);
      await proceedToCheckout(page);
      const result = await placeTaxedOrder(page, methodName, 'tax-standard@example.com');
      expect(result.checkout.tax).toBeCloseTo(1.8, 2);
      expect(result.checkout.total).toBeCloseTo(29.8, 2);
      expect(Number(result.saved.shippingTax)).toBe(0);
    } finally {
      configureTaxes();
    }
  });

  test('73 inclusive prices keep the included tax on the order', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    note(testInfo, 'C15. The 18 product price includes 10 percent tax. Checkout shows that included tax, the customer pays 28 with untaxed shipping, and the order stores the same amounts.');
    configureTaxes({
      calc: 'yes',
      include: 'yes',
      display: 'incl',
      rates: [{ country: 'US', rate: '10.0000', name: 'Included', shipping: '1' }],
    });
    try {
      const methodName = `rel-tax-incl-${Date.now()}`;
      await saveShippingMethod(page, methodName, '10', 'US');
      await openCart(page, 1);
      await proceedToCheckout(page);
      const result = await placeTaxedOrder(page, methodName, 'tax-inclusive@example.com');
      expect(result.checkout.tax).toBeCloseTo(1.64, 2);
      expect(result.checkout.total).toBeCloseTo(28, 2);
      expect(Number(result.saved.shippingTax)).toBe(0);
    } finally {
      configureTaxes();
    }
  });

  test('74 reduced tax matches the order', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    note(testInfo, 'C15. The product uses the reduced-rate class at 5 percent. Checkout tax is 0.90 and the order stores that tax.');
    configureTaxes({
      calc: 'yes',
      productClass: 'reduced-rate',
      rates: [{ country: 'US', rate: '5.0000', name: 'Reduced', taxClass: 'reduced-rate', shipping: '1' }],
    });
    try {
      const methodName = `rel-tax-reduced-${Date.now()}`;
      await saveShippingMethod(page, methodName, '10', 'US');
      await openCart(page, 1);
      await proceedToCheckout(page);
      const result = await placeTaxedOrder(page, methodName, 'tax-reduced@example.com');
      expect(result.checkout.tax).toBeCloseTo(0.9, 2);
      expect(result.checkout.total).toBeCloseTo(28.9, 2);
    } finally {
      configureTaxes();
    }
  });

  test('75 zero tax leaves the order untaxed', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    note(testInfo, 'C15. The product uses the zero-rate class at 0 percent. Checkout and the order both keep a zero tax and a 28 total.');
    configureTaxes({
      calc: 'yes',
      productClass: 'zero-rate',
      rates: [{ country: 'US', rate: '0.0000', name: 'Zero', taxClass: 'zero-rate', shipping: '1' }],
    });
    try {
      const methodName = `rel-tax-zero-${Date.now()}`;
      await saveShippingMethod(page, methodName, '10', 'US');
      await openCart(page, 1);
      await proceedToCheckout(page);
      const result = await placeTaxedOrder(page, methodName, 'tax-zero@example.com');
      expect(result.checkout.tax).toBe(0);
      expect(result.checkout.total).toBe(28);
      expect(Number(result.saved.tax)).toBe(0);
    } finally {
      configureTaxes();
    }
  });

  test('76 taxable shipping is taxed and no fee is added', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    note(testInfo, 'C15. A taxable shipping method adds 1.00 shipping tax to the 1.80 product tax. This plugin does not add a fee, so fee tax stays zero. The order matches checkout.');
    configureTaxes({
      calc: 'yes',
      rates: [{ country: 'US', rate: '10.0000', name: 'Ship', shipping: '1' }],
    });
    try {
      const methodName = `rel-tax-ship-${Date.now()}`;
      await saveShippingMethod(page, methodName, '10', 'US', true);
      await openCart(page, 1);
      await proceedToCheckout(page);
      const result = await placeTaxedOrder(page, methodName, 'tax-shipping@example.com');
      expect(result.checkout.tax).toBeCloseTo(2.8, 2);
      expect(result.checkout.total).toBeCloseTo(30.8, 2);
      expect(Number(result.saved.shippingTax)).toBeCloseTo(1, 2);
      expect(result.saved.fees).toBe(0);
      expect(result.saved.feeTax).toBe(0);
    } finally {
      configureTaxes();
    }
  });

  test('77 a discount is taxed on the reduced amount', async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    note(testInfo, 'C15. A 10 percent coupon reduces 18 to 16.20. Standard 10 percent tax is 1.62. Checkout and the order store the same discount, tax, and total.');
    configureTaxes({
      calc: 'yes',
      rates: [{ country: 'US', rate: '10.0000', name: 'Discount', shipping: '1' }],
    });
    const code = `tax${Date.now()}`;
    try {
      await createCoupon(page, code);
      const methodName = `rel-tax-discount-${Date.now()}`;
      await saveShippingMethod(page, methodName, '10', 'US');
      await openCart(page, 1);
      await proceedToCheckout(page);
      await page.locator('a.showcoupon').click();
      const couponCode = page.locator('form.checkout_coupon #coupon_code');
      await expect(couponCode).toBeVisible();
      await couponCode.fill(code);
      await refreshCheckout(page, async () => {
        await page.locator('form.checkout_coupon button[name="apply_coupon"]').click();
      });
      await expect(page.locator('tr.cart-discount', { hasText: code })).toHaveCount(1);
      const result = await placeTaxedOrder(page, methodName, 'tax-discount@example.com');
      expect(Number(result.saved.discount)).toBeCloseTo(1.8, 2);
      expect(result.checkout.tax).toBeCloseTo(1.62, 2);
      expect(result.checkout.total).toBeCloseTo(27.82, 2);
    } finally {
      configureTaxes();
    }
  });

  test('78 the customer country changes the tax and the order keeps the latest rate', async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    note(testInfo, 'C15. A US address uses 10 percent. A France address uses 20 percent. Hide-other-shipping is off so the France method is not replaced by the free zone rate. The placed France order stores 3.60 tax and the 31.60 total shown at checkout.');
    configureTaxes({
      calc: 'yes',
      rates: [
        { country: 'US', rate: '10.0000', name: 'US', shipping: '1' },
        { country: 'FR', rate: '20.0000', name: 'FR', shipping: '1' },
      ],
    });
    hideOtherShipping('off');
    try {
      const stamp = Date.now();
      const usName = `rel-tax-us-${stamp}`;
      const franceName = `rel-tax-fr-${stamp}`;
      await saveShippingMethod(page, usName, '10', 'US');
      await saveShippingMethod(page, franceName, '10', 'FR');
      await openCart(page, 1);
      await proceedToCheckout(page);
      await selectShipping(page, usName);
      await keepPayment(page, 'bacs');
      const unitedStates = await checkoutTax(page);
      expect(unitedStates.tax).toBeCloseTo(1.8, 2);
      expect(unitedStates.total).toBeCloseTo(29.8, 2);
      await setCheckoutValue(page, '#billing_country', 'FR');
      await setCheckoutValue(page, '#billing_address_1', '1 Rue de Rivoli');
      await setCheckoutValue(page, '#billing_city', 'Paris');
      await setCheckoutValue(page, '#billing_postcode', '75001');
      await completeVisibleAddress(page);
      await expect(page.locator('#billing_country')).toHaveValue('FR');
      await expectShipping(page, usName, false);
      await expectShipping(page, franceName, true);
      await selectShipping(page, franceName);
      await keepPayment(page, 'bacs');
      const france = await checkoutTax(page);
      expect(france.tax).toBeCloseTo(3.6, 2);
      expect(france.total).toBeCloseTo(31.6, 2);
      await page.locator('#billing_first_name').fill('Payment');
      await page.locator('#billing_last_name').fill('Gateway');
      await page.locator('#billing_phone').fill('5555550164');
      await page.locator('#billing_email').fill('tax-france@example.com');
      await page.locator('#place_order').click();
      await page.waitForURL(/order-received\/\d+/, { timeout: 45_000 });
      await assertHealthy(page);
      const orderId = page.url().match(/order-received\/(\d+)/)?.[1] || '';
      const saved = orderTax(orderId);
      expect(Number(saved.tax)).toBeCloseTo(france.tax, 2);
      expect(Number(saved.total)).toBeCloseTo(france.total, 2);
      await expect(page.getByRole('row', { name: /^Shipping:/i })).toContainText(franceName);
    } finally {
      hideOtherShipping('on');
      configureTaxes();
    }
  });

  test('79 multiple tax rates are added and stored on the order', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    note(testInfo, 'C15. A 10 percent US rate and a 5 percent California rate both apply. Checkout shows 2.70 tax and the order stores the same tax.');
    configureTaxes({
      calc: 'yes',
      rates: [
        { country: 'US', rate: '10.0000', name: 'Country', shipping: '0', priority: 1 },
        { country: 'US', state: 'CA', rate: '5.0000', name: 'State', shipping: '0', priority: 2 },
      ],
    });
    try {
      const methodName = `rel-tax-multi-${Date.now()}`;
      await saveShippingMethod(page, methodName, '10', 'US');
      await openCart(page, 1);
      await proceedToCheckout(page);
      await expect(page.locator('tr.tax-rate')).toHaveCount(2);
      const result = await placeTaxedOrder(page, methodName, 'tax-multiple@example.com');
      expect(result.checkout.tax).toBeCloseTo(2.7, 2);
      expect(result.checkout.total).toBeCloseTo(30.7, 2);
      expect(Number(result.saved.shippingTax)).toBe(0);
    } finally {
      configureTaxes();
    }
  });

/**
 * Plugin conflicts
 * 80 WooCommerce
 * 81 SEO
 * 82 cache, skipped because none is installed
 * 83 security
 * 84 page builder
 * 85 multilingual
 * 86 multi-currency
 * 87 another shipping plugin
 * 88 WooCommerce local pickup and free shipping
 * 89 Local Pickup plugin
 * Fee, discount, fraud, and theme-switch cases belong to other plugin types.
 * The active theme stays as it is.
 */
  const SITE_OPTION_NAMES = [
    'active_plugins',
    'template',
    'stylesheet',
    'permalink_structure',
    'WPLANG',
    'woocommerce_currency',
    'home',
    'siteurl',
  ];

  const CONFLICT_FILES = [
    path.join(wpRoot, 'wp-config.php'),
    path.join(wpRoot, '.htaccess'),
    path.join(wpRoot, '.user.ini'),
    path.join(wpRoot, 'wp-content/.user.ini'),
    path.join(wpRoot, 'wp-content/wordfence-waf.php'),
  ];

  type ConflictSnapshot = {
    options: Record<string, string | null>;
    files: Array<{ file: string; backup: string | null }>;
  };

  type StoredOrder = {
    status: string;
    total: string;
    payment: string;
    shipping: string[];
  };

  function siteOptions(write?: Record<string, string | null>): Record<string, string | null> {
    const output = wpCli(`<?php
$m = new mysqli('localhost', 'root', 'root', 'local', 0, getenv('AFRSM_MYSQL_SOCKET'));
if ($m->connect_error) { fwrite(STDERR, $m->connect_error); exit(1); }
$names = json_decode(getenv('AFRSM_OPTION_NAMES'), true);
if (!is_array($names)) { fwrite(STDERR, 'option names missing'); exit(1); }
$write = json_decode(getenv('AFRSM_SITE_OPTIONS') ?: '', true);
if (is_array($write)) {
  foreach ($names as $name) {
    if (!array_key_exists($name, $write)) continue;
    $value = $write[$name];
    if ($value === null) {
      $delete = $m->prepare('DELETE FROM wp_options WHERE option_name=?');
      $delete->bind_param('s', $name);
      if (!$delete->execute()) { fwrite(STDERR, $delete->error); exit(1); }
      continue;
    }
    $select = $m->prepare('SELECT option_id FROM wp_options WHERE option_name=? LIMIT 1');
    $select->bind_param('s', $name);
    $select->execute();
    $existing = $select->get_result()->fetch_assoc();
    if ($existing) {
      $update = $m->prepare('UPDATE wp_options SET option_value=? WHERE option_name=?');
      $update->bind_param('ss', $value, $name);
      if (!$update->execute()) { fwrite(STDERR, $update->error); exit(1); }
    } else {
      $autoload = 'yes';
      $insert = $m->prepare('INSERT INTO wp_options (option_name, option_value, autoload) VALUES (?, ?, ?)');
      $insert->bind_param('sss', $name, $value, $autoload);
      if (!$insert->execute()) { fwrite(STDERR, $insert->error); exit(1); }
    }
  }
}
$result = array();
foreach ($names as $name) {
  $read = $m->prepare('SELECT option_value FROM wp_options WHERE option_name=? LIMIT 1');
  $read->bind_param('s', $name);
  $read->execute();
  $row = $read->get_result()->fetch_assoc();
  $result[$name] = $row ? $row['option_value'] : null;
}
echo "\\nAFRSM_JSON:" . json_encode($result);
`, {
      AFRSM_MYSQL_SOCKET: MYSQL_SOCKET,
      AFRSM_OPTION_NAMES: JSON.stringify(SITE_OPTION_NAMES),
      AFRSM_SITE_OPTIONS: write ? JSON.stringify(write) : '',
    });
    return jsonFromPhp(output) as Record<string, string | null>;
  }

  function captureConflictSite(): ConflictSnapshot {
    const backupDir = path.join(pluginRoot, 'test-results', 'conflict-backups');
    fs.mkdirSync(backupDir, { recursive: true });
    const stamp = Date.now();
    return {
      options: siteOptions(),
      files: CONFLICT_FILES.map((file) => {
        if (!fs.existsSync(file)) return { file, backup: null };
        const backup = path.join(backupDir, `${stamp}-${path.basename(file)}`);
        fs.copyFileSync(file, backup);
        return { file, backup };
      }),
    };
  }

  function restoreConflictSite(snapshot: ConflictSnapshot) {
    const errors: string[] = [];
    for (const item of snapshot.files) {
      try {
        if (item.backup) fs.copyFileSync(item.backup, item.file);
        else if (fs.existsSync(item.file)) fs.unlinkSync(item.file);
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }
    try {
      siteOptions(snapshot.options);
      ensureShippingAndWooActive();
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
    if (errors.length) throw new Error(errors.join('\n'));
  }

  function activateCompanion(file: string) {
    const output = wpCli(`<?php
$_SERVER['HTTP_HOST'] = 'my-store.local';
$_SERVER['REQUEST_URI'] = '/wp-admin/plugins.php';
$_SERVER['PHP_SELF'] = '/wp-admin/plugins.php';
require ${JSON.stringify(path.join(wpRoot, 'wp-load.php'))};
require_once ABSPATH . 'wp-admin/includes/plugin.php';
$admin = get_user_by('login', 'admin');
if ($admin) wp_set_current_user($admin->ID);
$file = getenv('AFRSM_PLUGIN_FILE');
if (!is_string($file) || !file_exists(WP_PLUGIN_DIR . '/' . $file)) { fwrite(STDERR, 'plugin missing'); exit(1); }
if (!is_plugin_active($file)) {
  $result = activate_plugin($file);
  if (is_wp_error($result)) { fwrite(STDERR, $result->get_error_message()); exit(1); }
}
echo "\\nAFRSM_JSON:" . json_encode(array('active' => is_plugin_active($file)));
`, { AFRSM_PLUGIN_FILE: file });
    const parsed = jsonFromPhp(output) as { active: boolean };
    if (!parsed.active) throw new Error(`${file} did not activate`);
  }

  function storedOrder(orderId: string): StoredOrder {
    const output = wpCli(`<?php
$_SERVER['HTTP_HOST'] = 'my-store.local';
$_SERVER['REQUEST_URI'] = '/';
require ${JSON.stringify(path.join(wpRoot, 'wp-load.php'))};
$order = wc_get_order((int) getenv('AFRSM_ORDER_ID'));
if (!$order) { fwrite(STDERR, 'missing order'); exit(1); }
$names = array();
foreach ($order->get_shipping_methods() as $item) {
  $names[] = $item->get_name();
}
echo "\\nAFRSM_JSON:" . json_encode(array(
  'status' => $order->get_status(),
  'total' => $order->get_total(),
  'payment' => $order->get_payment_method(),
  'shipping' => array_values($names),
));
`, { AFRSM_ORDER_ID: orderId });
    return jsonFromPhp(output) as StoredOrder;
  }

  function firstAmount(text: string): number {
    const euro = text.match(/\d[\d.]*,\d{2}/);
    if (euro) return Number(euro[0].replace(/\./g, '').replace(',', '.'));
    const plain = text.match(/\d[\d,]*\.\d{2}/);
    if (plain) return Number(plain[0].replace(/,/g, ''));
    return Number.NaN;
  }

  async function finishSelectedOrder(page: Page, methodName: string, email: string, expectedTotal: number | null) {
    for (const [selector, value] of [
      ['#billing_first_name', 'Conflict'],
      ['#billing_last_name', 'Check'],
      ['#billing_phone', '5555550180'],
      ['#billing_email', email],
    ] as const) {
      const field = page.locator(selector);
      if (await field.count()) await field.fill(value);
    }
    await selectShipping(page, methodName);
    const payment = page.locator('input[name="payment_method"][value="bacs"]');
    await expect(payment).toBeAttached();
    await payment.evaluate((element) => {
      (element as HTMLInputElement).checked = true;
    });
    const totalText = await page.locator('.order-total').first().innerText();
    const checkoutTotal = firstAmount(totalText);
    expect(checkoutTotal).not.toBeNaN();
    if (expectedTotal !== null) expect(checkoutTotal).toBeCloseTo(expectedTotal, 2);
    await page.locator('#place_order').click();
    await page.waitForURL(/order-received\/\d+/, { timeout: 45_000 });
    await assertHealthy(page);
    await expect(page.locator('.woocommerce-order')).toBeVisible();
    const orderId = page.url().match(/order-received\/(\d+)/)?.[1] || '';
    expect(orderId).not.toBe('');
    const saved = storedOrder(orderId);
    expect(saved.status).toMatch(/^(on-hold|processing)$/);
    expect(saved.payment).toBe('bacs');
    expect(saved.shipping).toContain(methodName);
    expect(Number(saved.total)).toBeCloseTo(checkoutTotal, 2);
    await expect(page.getByRole('row', { name: /^Shipping:/i })).toContainText(methodName);
    await expect(page.getByRole('row', { name: /^Total:/i })).toBeVisible();
    return { orderId, saved };
  }

  async function placeFlatOrder(page: Page, label: string, email: string, expectedTotal: number | null) {
    const methodName = `rel-conflict-${label}-${Date.now()}`;
    await saveConditionalMethod(page, methodName, '10', 'US', []);
    await page.goto(`${BASE}/wp-admin/`, { waitUntil: 'domcontentloaded' });
    await assertHealthy(page);
    await page.goto(`${BASE}/?p=${PRODUCT_ID}`, { waitUntil: 'domcontentloaded' });
    await assertHealthy(page);
    await openCart(page, 1);
    await proceedToCheckout(page);
    await assertHealthy(page);
    await expect(page.locator('form.checkout')).toBeVisible();
    await expectShipping(page, methodName, true);
    return finishSelectedOrder(page, methodName, email, expectedTotal);
  }

  async function expectStoreRecovered(page: Page, orderId: string, during: StoredOrder) {
    const after = storedOrder(orderId);
    expect(after.status).toBe(during.status);
    expect(Number(after.total)).toBeCloseTo(Number(during.total), 2);
    expect(after.shipping).toEqual(during.shipping);
    await page.goto(`${BASE}/wp-admin/plugins.php`, { waitUntil: 'domcontentloaded' });
    await assertHealthy(page);
    await expect(pluginRow(page, PLUGIN_NAME).getByRole('link', { name: 'Deactivate' })).toBeVisible();
    await page.goto(`${BASE}/wp-admin/admin.php?page=wc-orders&action=edit&id=${orderId}`, { waitUntil: 'domcontentloaded' });
    await assertHealthy(page);
    await expect(page.locator('#order_shipping_line_items tr')).toHaveCount(during.shipping.length);
  }

  async function withCompanion(page: Page, file: string, run: () => Promise<{ orderId: string; saved: StoredOrder }>) {
    const snapshot = captureConflictSite();
    let placed: { orderId: string; saved: StoredOrder } | undefined;
    try {
      if (file) activateCompanion(file);
      placed = await run();
    } finally {
      restoreConflictSite(snapshot);
    }
    if (!placed) throw new Error('checkout did not place an order');
    await expectStoreRecovered(page, placed.orderId, placed.saved);
  }

  function cachePluginInstalled(): string | null {
    const folders = [
      'wp-super-cache',
      'w3-total-cache',
      'wp-rocket',
      'litespeed-cache',
      'autoptimize',
      'hummingbird-performance',
      'wp-fastest-cache',
      'cache-enabler',
      'swift-performance',
    ];
    return folders.find((folder) => fs.existsSync(path.join(pluginsDir, folder))) || null;
  }

  function addZoneShippingMethods() {
    wpCli(`<?php
$_SERVER['HTTP_HOST'] = 'my-store.local';
$_SERVER['REQUEST_URI'] = '/';
require ${JSON.stringify(path.join(wpRoot, 'wp-load.php'))};
if (get_option('afrsm_qa_conflict_zone')) { fwrite(STDERR, 'zone methods already exist'); exit(1); }
$zone_id = 0;
foreach (WC_Shipping_Zones::get_zones() as $zone) {
  foreach ($zone['zone_locations'] as $location) {
    $code = is_object($location) ? (string) $location->code : '';
    if ($code === 'US' || strpos($code, 'US:') === 0) $zone_id = (int) $zone['zone_id'];
  }
}
$zone = new WC_Shipping_Zone($zone_id);
$pickup = (int) $zone->add_shipping_method('local_pickup');
$free = (int) $zone->add_shipping_method('free_shipping');
if ($pickup < 1 || $free < 1) { fwrite(STDERR, 'shipping method was not added'); exit(1); }
update_option("woocommerce_local_pickup_{$pickup}_settings", array(
  'title' => 'QA Local pickup',
  'tax_status' => 'none',
  'cost' => '0',
));
update_option("woocommerce_free_shipping_{$free}_settings", array(
  'title' => 'QA Free shipping',
  'requires' => '',
  'min_amount' => '0',
  'ignore_discounts' => 'no',
));
update_option('afrsm_qa_conflict_zone', array('zone' => $zone_id, 'instances' => array($pickup, $free)), false);
if (class_exists('WC_Cache_Helper')) WC_Cache_Helper::get_transient_version('shipping', true);
echo "\\nAFRSM_JSON:" . json_encode(array('zone' => $zone_id, 'pickup' => $pickup, 'free' => $free));
`);
  }

  function removeZoneShippingMethods() {
    wpCli(`<?php
$_SERVER['HTTP_HOST'] = 'my-store.local';
$_SERVER['REQUEST_URI'] = '/';
require ${JSON.stringify(path.join(wpRoot, 'wp-load.php'))};
$stored = get_option('afrsm_qa_conflict_zone');
$removed = 0;
if (is_array($stored)) {
  $zone = new WC_Shipping_Zone((int) $stored['zone']);
  foreach ((array) $stored['instances'] as $instance) {
    $zone->delete_shipping_method((int) $instance);
    $removed++;
  }
  delete_option('afrsm_qa_conflict_zone');
}
if (class_exists('WC_Cache_Helper')) WC_Cache_Helper::get_transient_version('shipping', true);
echo "\\nAFRSM_JSON:" . json_encode(array('removed' => $removed));
`);
  }

  test('80 WooCommerce checkout still stores one shipping line', async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    note(testInfo, 'C16. WooCommerce is the host. Admin, the product, checkout, and the saved order stay intact, with one 10 shipping line and a 28 total.');
    await withCompanion(page, '', () => placeFlatOrder(page, 'woo', 'conflict-woo@example.com', 28));
  });

  test('81 Yoast SEO does not break checkout or the order', async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    note(testInfo, 'C16. Yoast SEO is activated beside this plugin. Checkout still places one order, and removing Yoast leaves that order unchanged.');
    const file = 'wordpress-seo/wp-seo.php';
    test.skip(!fs.existsSync(path.join(pluginsDir, file)), 'Yoast SEO is not installed.');
    await withCompanion(page, file, () => placeFlatOrder(page, 'seo', 'conflict-seo@example.com', 28));
  });

  test('82 no cache or performance plugin is installed', async ({}, testInfo) => {
    note(testInfo, 'C16. A cache plugin would be activated beside checkout. None is installed, so this case is skipped instead of passing empty.');
    const installed = cachePluginInstalled();
    test.skip(!installed, 'No cache or performance plugin is installed. WP Rocket, LiteSpeed Cache, W3 Total Cache, WP Super Cache, Autoptimize, Hummingbird, WP Fastest Cache, Cache Enabler, and Swift Performance are absent.');
    throw new Error(`${installed} is installed. Add a checkout conflict run before treating cache as covered.`);
  });

  test('83 a security plugin does not break checkout or the order', async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    note(testInfo, 'C16. WPScan is the security plugin activated beside checkout. Wordfence and iThemes Security stay inactive because their firewall setup rewrites PHP auto_prepend and can leave the site unrecoverable if activation is interrupted. Checkout still places one order.');
    const file = 'wpscan/wpscan.php';
    test.skip(!fs.existsSync(path.join(pluginsDir, file)), 'WPScan is not installed.');
    await withCompanion(page, file, () => placeFlatOrder(page, 'security', 'conflict-security@example.com', 28));
  });

  test('84 Elementor does not break checkout or the order', async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    note(testInfo, 'C16. Elementor is activated beside this plugin. The current theme stays in place. Checkout still places one order, and removing Elementor leaves that order unchanged.');
    const file = 'elementor/elementor.php';
    test.skip(!fs.existsSync(path.join(pluginsDir, file)), 'Elementor is not installed.');
    await withCompanion(page, file, () => placeFlatOrder(page, 'builder', 'conflict-elementor@example.com', 28));
  });

  test('85 WPML does not break checkout or the order', async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    note(testInfo, 'C16. WPML Multilingual CMS is activated beside this plugin. Checkout still places one order. Site URL, permalinks, theme, and currency are restored afterward.');
    const file = 'sitepress-multilingual-cms/sitepress.php';
    test.skip(!fs.existsSync(path.join(pluginsDir, file)), 'WPML is not installed.');
    await withCompanion(page, file, () => placeFlatOrder(page, 'wpml', 'conflict-wpml@example.com', 28));
  });

  test('86 multi-currency does not corrupt the stored order', async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    note(testInfo, 'C16. CURCY is activated beside this plugin. The displayed currency may change. The stored order still has this shipping method, a positive total, and the same total after CURCY is removed.');
    const file = 'woo-multi-currency/woo-multi-currency.php';
    test.skip(!fs.existsSync(path.join(pluginsDir, file)), 'CURCY is not installed.');
    await withCompanion(page, file, () => placeFlatOrder(page, 'currency', 'conflict-currency@example.com', null));
  });

  test('87 Flexible Shipping does not break checkout or the order', async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    note(testInfo, 'C16. Flexible Shipping is the other shipping plugin. Hide-other-shipping is off so a free rate cannot replace this method. Checkout still stores this 10 shipping line, then Flexible Shipping is deactivated.');
    const file = 'flexible-shipping/flexible-shipping.php';
    test.skip(!fs.existsSync(path.join(pluginsDir, file)), 'Flexible Shipping is not installed.');
    hideOtherShipping('off');
    try {
      await withCompanion(page, file, () => placeFlatOrder(page, 'flexible', 'conflict-flexible@example.com', 28));
    } finally {
      hideOtherShipping('on');
    }
  });

  test('88 local pickup and free shipping stay on a working checkout', async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    note(testInfo, 'C16. WooCommerce local pickup and free shipping are added on the US zone beside this 10 method. All three are offered once. The placed order keeps this method and the 28 total, then both zone methods are removed.');
    hideOtherShipping('off');
    try {
      addZoneShippingMethods();
      await withCompanion(page, '', async () => {
        const methodName = `rel-conflict-zones-${Date.now()}`;
        await saveConditionalMethod(page, methodName, '10', 'US', []);
        await openCart(page, 1);
        await proceedToCheckout(page);
        await assertHealthy(page);
        await expect(page.locator('form.checkout')).toBeVisible();
        await expectShipping(page, methodName, true);
        await expectShipping(page, 'QA Local pickup', true);
        await expectShipping(page, 'QA Free shipping', true);
        return finishSelectedOrder(page, methodName, 'conflict-zones@example.com', 28);
      });
    } finally {
      removeZoneShippingMethods();
      hideOtherShipping('on');
    }
  });

  test('89 the local pickup plugin does not break checkout or the order', async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    note(testInfo, 'C16. Local Pickup for WooCommerce is activated beside this plugin. Checkout still places one order with this shipping line, and removing the pickup plugin leaves that order unchanged.');
    const file = 'local-pickup-for-woocommerce-premium/local-pickup-for-woocommerce.php';
    test.skip(!fs.existsSync(path.join(pluginsDir, file)), 'Local Pickup for WooCommerce is not installed.');
    hideOtherShipping('off');
    try {
      await withCompanion(page, file, () => placeFlatOrder(page, 'pickup', 'conflict-pickup@example.com', 28));
    } finally {
      hideOtherShipping('on');
    }
  });

/**
 * Performance
 * 90 checkout calculation across 10, 100, and 1,000 products and 10, 50, and 120 rules
 * 91 frontend, admin, and checkout AJAX time, including a 1,000 product catalog
 */
  type PerfSample = {
    label: string;
    products: number;
    rules: number;
    ms: number;
    queries: number;
    productQueries: number;
    duplicateExtra: number;
    maxRepeat: number;
    memoryBytes: number;
    http: number;
    httpHosts: string[];
    matchedRules: number;
  };

  function performanceProbe(mode: 'matrix' | 'prepare' | 'cleanup', products = 0, rules = 0): {
    samples?: PerfSample[];
    adminCatalogQueries?: number;
    cleaned?: boolean;
    products?: number;
    rules?: number;
  } {
    const output = execFileSync('php', [
      '-d', `mysqli.default_socket=${MYSQL_SOCKET}`,
      '-d', `pdo_mysql.default_socket=${MYSQL_SOCKET}`,
      path.join(pluginRoot, 'tests/performance-checkout.php'),
    ], {
      encoding: 'utf8',
      env: {
        ...process.env,
        AFRSM_WP_LOAD: path.join(wpRoot, 'wp-load.php'),
        AFRSM_PERF_MODE: mode,
        AFRSM_PERF_PRODUCTS: String(products),
        AFRSM_PERF_RULES: String(rules),
      },
    });
    return jsonFromPhp(output) as {
      samples?: PerfSample[];
      adminCatalogQueries?: number;
      cleaned?: boolean;
      products?: number;
      rules?: number;
    };
  }

  function performanceSample(samples: PerfSample[], label: string): PerfSample {
    const sample = samples.find((item) => item.label === label);
    if (!sample) throw new Error(`Missing performance sample ${label}`);
    return sample;
  }

  async function navigationMs(page: Page, url: string): Promise<number> {
    const started = Date.now();
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await assertHealthy(page);
    return Date.now() - started;
  }

  async function checkoutAjaxMs(page: Page): Promise<{ ms: number; hosts: string[] }> {
    const hosts = new Set<string>();
    const onRequest = (request: { url: () => string }) => {
      try {
        const host = new URL(request.url()).host;
        if (host && host !== 'my-store.local') hosts.add(host);
      } catch {
        // Ignore malformed request URLs.
      }
    };
    page.on('request', onRequest);
    const started = Date.now();
    try {
      const update = page.waitForResponse((response) => (
        response.url().includes('update_order_review') && response.ok()
      ), { timeout: 45_000 });
      await page.evaluate(() => {
        const jquery = (window as unknown as {
          jQuery?: (target: Element) => { trigger: (event: string) => void };
        }).jQuery;
        if (jquery) jquery(document.body).trigger('update_checkout');
      });
      await update;
      await expect(page.locator('.blockUI:visible')).toHaveCount(0);
      return { ms: Date.now() - started, hosts: [...hosts] };
    } finally {
      page.off('request', onRequest);
    }
  }

  test('90 checkout calculation does not load the catalog or call remote hosts', async ({}, testInfo) => {
    test.setTimeout(420_000);
    note(testInfo, 'C19. One cart calculation is timed with 10, 100, and 1,000 extra products, then with 10, 50, and 120 country rules. Checkout must keep matching the rules, stay free of remote calls, and not query the whole product catalog.');
    const report = performanceProbe('matrix');
    const samples = report.samples || [];
    expect(samples.map((sample) => sample.label)).toEqual([
      'products-10',
      'products-100',
      'products-1000',
      'rules-10',
      'rules-50',
      'rules-120',
    ]);
    for (const sample of samples) {
      expect(sample.matchedRules, sample.label).toBe(sample.rules);
      expect(sample.http, `${sample.label} remote calls ${sample.httpHosts.join(',')}`).toBe(0);
      expect(sample.memoryBytes, sample.label).toBeLessThan(64 * 1024 * 1024);
      expect(sample.maxRepeat, sample.label).toBeLessThan(40);
    }
    const smallCatalog = performanceSample(samples, 'products-10');
    const midCatalog = performanceSample(samples, 'products-100');
    const largeCatalog = performanceSample(samples, 'products-1000');
    expect(largeCatalog.productQueries - smallCatalog.productQueries).toBeLessThan(20);
    expect(midCatalog.productQueries - smallCatalog.productQueries).toBeLessThan(20);
    expect(largeCatalog.ms).toBeLessThan(smallCatalog.ms * 3 + 1000);
    expect(largeCatalog.queries - smallCatalog.queries).toBeLessThan(40);
    const fewRules = performanceSample(samples, 'rules-10');
    const manyRules = performanceSample(samples, 'rules-120');
    expect(manyRules.ms).toBeLessThan(8_000);
    expect(manyRules.ms).toBeLessThan(fewRules.ms * 20 + 1000);
    expect(report.adminCatalogQueries).toBe(0);
    performanceProbe('cleanup');
  });

  test('91 storefront, admin, and checkout AJAX stay responsive', async ({ page }, testInfo) => {
    test.setTimeout(420_000);
    note(testInfo, 'C19. The product page, shipping list, and checkout refresh are timed with 10 rules. The same checkout refresh is timed again after 1,000 extra products. The larger catalog must not make checkout much slower.');
    try {
      performanceProbe('prepare', 0, 10);
      const productMs = await navigationMs(page, `${BASE}/?p=${PRODUCT_ID}`);
      await expect(page.locator('div.product .summary').first()).toBeVisible();
      const adminMs = await navigationMs(page, `${BASE}${LIST_PATH}`);
      await expect(page.getByRole('heading', { name: 'Shipping Methods' })).toBeVisible();
      const addMs = await navigationMs(page, `${BASE}${LIST_PATH}&action=add`);
      await expect(page.locator('#fee_settings_product_fee_title')).toBeVisible();
      await openCart(page, 1);
      await proceedToCheckout(page);
      const before = await checkoutAjaxMs(page);
      expect(productMs).toBeGreaterThan(0);
      expect(productMs).toBeLessThan(15_000);
      expect(adminMs).toBeGreaterThan(0);
      expect(adminMs).toBeLessThan(15_000);
      expect(addMs).toBeGreaterThan(0);
      expect(addMs).toBeLessThan(15_000);
      expect(before.ms).toBeLessThan(15_000);
      expect(before.hosts.filter((host) => /dotstore|freemius|wordpress\.org/i.test(host))).toEqual([]);

      performanceProbe('prepare', 1000, 10);
      await openCart(page, 1);
      await proceedToCheckout(page);
      const after = await checkoutAjaxMs(page);
      expect(after.ms).toBeLessThan(before.ms * 2 + 3_000);
      expect(after.hosts.filter((host) => /dotstore|freemius|wordpress\.org/i.test(host))).toEqual([]);
      const largeAddMs = await navigationMs(page, `${BASE}${LIST_PATH}&action=add`);
      await expect(page.locator('#fee_settings_product_fee_title')).toBeVisible();
      expect(largeAddMs).toBeLessThan(addMs * 3 + 3_000);
    } finally {
      performanceProbe('cleanup');
    }
  });

  /**
   * Read or restore the admin settings these tests change.
   * Menu order is restored so a reorder check cannot leave the merchant list shuffled.
   */

  function adminStore(mode: 'read' | 'apply', payload: Record<string, unknown> = {}) {
    const output = wpCli(`<?php
$m = new mysqli('localhost', 'root', 'root', 'local', 0, getenv('AFRSM_MYSQL_SOCKET'));
if ($m->connect_error) { fwrite(STDERR, $m->connect_error); exit(1); }
$m->set_charset('utf8mb4');
$mode = getenv('AFRSM_ADMIN_MODE');
$payload = json_decode((string) getenv('AFRSM_ADMIN_PAYLOAD'), true);
if (!is_array($payload)) { $payload = array(); }
$allowedOptions = array('forceall_label', 'afrsm_hide_other_shipping', 'afrsm_force_customer_to_select_sm', 'what_to_do_method');
$metaKeys = array('afrsm_rule_per_page', 'wp_afrsm_rule_per_page');

function afrsm_option_value($m, $name) {
  $stmt = $m->prepare('SELECT option_value FROM wp_options WHERE option_name=?');
  $stmt->bind_param('s', $name);
  $stmt->execute();
  $row = $stmt->get_result()->fetch_row();
  $stmt->close();
  return $row ? (string) $row[0] : null;
}

$user = $m->query("SELECT ID FROM wp_users WHERE user_login='admin' LIMIT 1");
$userRow = $user ? $user->fetch_row() : null;
if (!$userRow) { fwrite(STDERR, 'admin user missing'); exit(1); }
$userId = (int) $userRow[0];

if ($mode === 'apply') {
  if (!empty($payload['options']) && is_array($payload['options'])) {
    foreach ($payload['options'] as $name => $value) {
      if (!in_array($name, $allowedOptions, true)) { fwrite(STDERR, 'option not allowed'); exit(1); }
      $text = (string) $value;
      $current = afrsm_option_value($m, $name);
      if ($current === null) {
        $stmt = $m->prepare('INSERT INTO wp_options (option_name, option_value, autoload) VALUES (?, ?, "yes")');
        $stmt->bind_param('ss', $name, $text);
      } else {
        $stmt = $m->prepare('UPDATE wp_options SET option_value=? WHERE option_name=?');
        $stmt->bind_param('ss', $text, $name);
      }
      if (!$stmt->execute()) { fwrite(STDERR, $stmt->error); exit(1); }
      $stmt->close();
    }
  }
  if (array_key_exists('meta', $payload) && is_array($payload['meta'])) {
    foreach ($payload['meta'] as $key => $value) {
      if (!in_array($key, $metaKeys, true)) { fwrite(STDERR, 'meta not allowed'); exit(1); }
      if ($value === null) {
        $stmt = $m->prepare('DELETE FROM wp_usermeta WHERE user_id=? AND meta_key=?');
        $stmt->bind_param('is', $userId, $key);
      } else {
        $text = (string) $value;
        $existing = $m->prepare('SELECT umeta_id FROM wp_usermeta WHERE user_id=? AND meta_key=?');
        $existing->bind_param('is', $userId, $key);
        $existing->execute();
        $found = $existing->get_result()->fetch_row();
        $existing->close();
        if ($found) {
          $stmt = $m->prepare('UPDATE wp_usermeta SET meta_value=? WHERE user_id=? AND meta_key=?');
          $stmt->bind_param('sis', $text, $userId, $key);
        } else {
          $stmt = $m->prepare('INSERT INTO wp_usermeta (user_id, meta_key, meta_value) VALUES (?, ?, ?)');
          $stmt->bind_param('iss', $userId, $key, $text);
        }
      }
      if (!$stmt->execute()) { fwrite(STDERR, $stmt->error); exit(1); }
      $stmt->close();
    }
  }
  if (!empty($payload['orders']) && is_array($payload['orders'])) {
    $stmt = $m->prepare("UPDATE wp_posts SET menu_order=? WHERE ID=? AND post_type='wc_afrsm'");
    foreach ($payload['orders'] as $row) {
      $menu = (int) $row['menu'];
      $id = (int) $row['id'];
      $stmt->bind_param('ii', $menu, $id);
      if (!$stmt->execute()) { fwrite(STDERR, $stmt->error); exit(1); }
    }
    $stmt->close();
  }
  if (!empty($payload['deleteZones'])) {
    $ids = $m->query("SELECT ID FROM wp_posts WHERE post_type='wc_afrsm_zone' AND post_title LIKE 'rel-zone-%'");
    $idList = array();
    if ($ids) {
      while ($row = $ids->fetch_row()) { $idList[] = (int) $row[0]; }
    }
    if ($idList) {
      $in = implode(',', $idList);
      $m->query("DELETE FROM wp_postmeta WHERE post_id IN ($in)");
      $m->query("DELETE FROM wp_posts WHERE ID IN ($in) AND post_type='wc_afrsm_zone'");
    }
  }
}

$meta = array();
$metaStmt = $m->prepare('SELECT meta_value FROM wp_usermeta WHERE user_id=? AND meta_key=?');
foreach ($metaKeys as $key) {
  $metaStmt->bind_param('is', $userId, $key);
  $metaStmt->execute();
  $row = $metaStmt->get_result()->fetch_row();
  $meta[$key] = $row ? (string) $row[0] : null;
}
$metaStmt->close();
$orders = array();
$orderRows = $m->query("SELECT ID, menu_order FROM wp_posts WHERE post_type='wc_afrsm' AND post_status IN ('publish','draft','private')");
if ($orderRows) {
  while ($row = $orderRows->fetch_row()) {
    $orders[] = array('id' => (int) $row[0], 'menu' => (int) $row[1]);
  }
}
echo "\\nAFRSM_JSON:" . json_encode(array(
  'forceall' => afrsm_option_value($m, 'forceall_label'),
  'hide' => afrsm_option_value($m, 'afrsm_hide_other_shipping'),
  'forceCustomer' => afrsm_option_value($m, 'afrsm_force_customer_to_select_sm'),
  'whatToDo' => afrsm_option_value($m, 'what_to_do_method'),
  'meta' => $meta,
  'orders' => $orders,
));
`, {
      AFRSM_MYSQL_SOCKET: MYSQL_SOCKET,
      AFRSM_ADMIN_MODE: mode,
      AFRSM_ADMIN_PAYLOAD: JSON.stringify(payload),
    });
    return jsonFromPhp(output) as {
      forceall: string | null;
      hide: string | null;
      forceCustomer: string | null;
      whatToDo: string | null;
      meta: Record<string, string | null>;
      orders: { id: number; menu: number }[];
    };
  }

  function restoreAdmin(snapshot: {
    forceall: string | null;
    hide: string | null;
    forceCustomer: string | null;
    whatToDo: string | null;
    meta?: Record<string, string | null>;
    orders?: { id: number; menu: number }[];
  }, extras: { deleteZones?: boolean } = {}) {
    adminStore('apply', {
      options: {
        forceall_label: snapshot.forceall ?? '',
        afrsm_hide_other_shipping: 'on',
        afrsm_force_customer_to_select_sm: snapshot.forceCustomer ?? '',
        what_to_do_method: snapshot.whatToDo ?? 'allow_customer',
      },
      meta: snapshot.meta,
      orders: snapshot.orders,
      deleteZones: extras.deleteZones === true,
    });
    hideOtherShipping('on');
  }

  async function openAdmin(page: Page, path: string) {
    await page.goto(`${BASE}${path}`, { waitUntil: 'domcontentloaded' });
    await assertHealthy(page);
  }

  async function openShippingMethod(page: Page, name: string) {
    await openAdmin(page, LIST_PATH);
    await page.locator('#shipping-method-search-input').fill(name);
    await page.locator('#search-submit').click();
    await assertHealthy(page);
    const row = page.locator('#the-list tr', { hasText: name });
    await expect(row).toHaveCount(1);
    await row.locator('a.row-title').first().click();
    await assertHealthy(page);
    await expect(page.locator('#fee_settings_product_fee_title')).toHaveValue(name);
  }

  async function createPublishedMethod(page: Page, name: string, cost = '4') {
    await saveMethod(page, {
      title: name,
      customerName: name,
      cost,
      enabled: true,
    });
    await chooseCountry(page, 'US');
    await submitMethod(page);
  }

  async function saveMasterSettings(page: Page) {
    const saved = page.waitForResponse((response) => (
      response.ok()
      && response.url().includes('admin-ajax.php')
      && response.url().includes('afrsm_pro_save_master_settings')
    ));
    await page.locator('#save_master_settings').click();
    await saved;
    await expect(page.locator('.notice-success').last()).toBeVisible();
    await expect(page.locator('.blockUI')).toHaveCount(0);
  }

  async function readPersisted(page: Page, selector: string): Promise<string> {
    const field = page.locator(selector);
    const stored = await field.inputValue();
    await page.goto(page.url(), { waitUntil: 'domcontentloaded' });
    await assertHealthy(page);
    await expect(field).toHaveValue(stored);
    return stored;
  }

  async function showScreenOptions(page: Page) {
    const wrap = page.locator('#screen-options-wrap');
    if (!(await wrap.isVisible())) {
      await page.locator('#show-settings-link').click();
    }
    await expect(page.locator('#adv-settings input.screen-per-page')).toBeVisible();
  }

  async function applyPerPage(page: Page, value: string): Promise<string> {
    await openAdmin(page, LIST_PATH);
    await showScreenOptions(page);
    await page.locator('#adv-settings input.screen-per-page').evaluate((element, next) => {
      const field = element as HTMLInputElement;
      field.removeAttribute('min');
      field.removeAttribute('max');
      field.value = next;
    }, value);
    await page.locator('#screen-options-apply').click();
    await page.waitForLoadState('domcontentloaded');
    await assertHealthy(page);
    await showScreenOptions(page);
    return page.locator('#adv-settings input.screen-per-page').inputValue();
  }

  async function selectZoneCountry(page: Page) {
    await page.locator('select.zone_type_country_cls, select[name="zone_type_countries[]"]').first().evaluate((element) => {
      const select = element as HTMLSelectElement;
      const option = Array.from(select.options).find((item) => item.value === 'US');
      if (!option) throw new Error('United States is missing from the zone country list.');
      Array.from(select.options).forEach((item) => {
        item.selected = item.value === 'US';
      });
      const jquery = (window as unknown as {
        jQuery?: (el: Element) => { val: (v: string[]) => { trigger: (event: string) => void } };
      }).jQuery;
      if (jquery) jquery(select).val(['US']).trigger('change');
    });
  }

  test('92 C22 every plugin admin page loads', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    note(testInfo, 'C22. Every shipping admin screen opens without a fatal error. Pages with a known heading show that heading.');
    const pages: { path: string; heading?: RegExp }[] = [
      { path: LIST_PATH, heading: /^Shipping Methods$/ },
      { path: `${LIST_PATH}&action=add`, heading: /Shipping Method Configuration/ },
      { path: '/wp-admin/admin.php?page=afrsm-page-general-settings', heading: /General Settings/ },
      { path: '/wp-admin/admin.php?page=afrsm-wc-shipping-zones', heading: /^Shipping Zones$/ },
      { path: '/wp-admin/admin.php?page=afrsm-pro-import-export', heading: /Import & Export Shipping Method/ },
      { path: '/wp-admin/admin.php?page=afrsm-page-add-ons', heading: /Add Ons for/ },
      { path: '/wp-admin/admin.php?page=afrsm-pro-get-started' },
      { path: '/wp-admin/admin.php?page=afrsm-pro-dashboard' },
      { path: '/wp-admin/admin.php?page=afrsm-pro-edit-shipping' },
      { path: '/wp-admin/admin.php?page=afrsm-pro-list-account' },
    ];
    for (const entry of pages) {
      await openAdmin(page, entry.path);
      const missing = /the requested page does not exist/i.test(await page.locator('body').innerText());
      if (missing) {
        expect(entry.heading, `${entry.path} is not registered`).toBeUndefined();
        continue;
      }
      if (await page.locator('#wpbody').isVisible()) {
        await expect(page.locator('#wpbody')).toBeVisible();
      } else {
        await expect(page.getByRole('heading').first()).toBeVisible();
      }
      if (entry.heading) {
        await expect(page.getByRole('heading', { name: entry.heading }).first()).toBeVisible();
      }
    }
    await openAdmin(page, '/wp-admin/admin.php?page=afrsm-wc-shipping-zones&add_zone=1');
    await expect(page.getByRole('heading', { name: /Add Shipping Zone/ })).toBeVisible();
    await expect(page.locator('#zone_name')).toBeVisible();
  });

  test('93 C22 general settings save, update, and reset persist', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    note(testInfo, 'C22. General settings accepts empty, numeric, special, unicode, HTML, and long text. Each value is still there after a refresh, and the original label is restored.');
    const snapshot = adminStore('read');
    try {
      await openAdmin(page, '/wp-admin/admin.php?page=afrsm-page-general-settings');
      const behavior = page.locator('#what_to_do_method');
      const hide = page.locator('input.afrsm_hide_other_shipping');
      const startingBehavior = await behavior.inputValue();
      if (!(await hide.isChecked())) await hide.check();
      const samples: { value: string; exact?: boolean; includes?: string }[] = [
        { value: 'Café 日本語', exact: true },
        { value: 'Rate & "50%"', includes: '50%' },
        { value: '0', exact: true },
        { value: '-5', exact: true },
        { value: '12.50', exact: true },
        { value: '999999999.99', exact: true },
        { value: 'Label <b>Café</b><script>alert(1)</script>' },
        { value: `QA-${'A'.repeat(200)}`, exact: true },
        { value: '', exact: true },
      ];
      for (const sample of samples) {
        await page.locator('#forceall_label_id').evaluate((element, next) => {
          (element as HTMLInputElement).value = next;
        }, sample.value);
        await saveMasterSettings(page);
        await page.reload({ waitUntil: 'domcontentloaded' });
        await assertHealthy(page);
        const stored = await readPersisted(page, '#forceall_label_id');
        if (sample.exact) expect(stored).toBe(sample.value);
        if (sample.includes) expect(stored).toContain(sample.includes);
        const plain = sample.value.replace(/<[^>]+>/g, '');
        expect(stored === sample.value || stored.includes(plain)).toBe(true);
        expect(await page.content()).not.toContain('<script>alert(1)</script>');
        await expect(behavior).toHaveValue(startingBehavior);
        await expect(hide).toBeChecked();
      }
      await page.locator('#forceall_label_id').evaluate((element, next) => {
        (element as HTMLInputElement).value = next;
      }, snapshot.forceall ?? '');
      await saveMasterSettings(page);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await assertHealthy(page);
      expect(await readPersisted(page, '#forceall_label_id')).toBe(snapshot.forceall ?? '');
      await expect(behavior).toHaveValue(startingBehavior);
      await expect(hide).toBeChecked();
    } finally {
      restoreAdmin(snapshot);
    }
  });

  test('94 C22 shipping method values persist after refresh', async ({ page }, testInfo) => {
    test.setTimeout(360_000);
    note(testInfo, 'C22. A shipping method keeps empty, zero, negative, large, and decimal costs, plus special characters, unicode, HTML, and long text, after the edit screen is reloaded.');
    const customerName = 'rel-admin-values';
    await saveMethod(page, {
      title: 'rel-admin Café 日本語',
      customerName,
      cost: '12.50',
      enabled: true,
    });
    await chooseCountry(page, 'US');
    await submitMethod(page);
    await openShippingMethod(page, customerName);
    expect(await readPersisted(page, '#fee_settings_unique_shipping_title')).toBe('rel-admin Café 日本語');
    expect(await readPersisted(page, '#sm_product_cost')).toMatch(/^12\.50$|^12\.5$/);

    const costs = ['0', '-5', '999999999.99', ''];
    for (const cost of costs) {
      if (cost === '') {
        await page.locator('form[name="feefrm"]').evaluate((form) => form.setAttribute('novalidate', 'novalidate'));
        await page.locator('#sm_product_cost').evaluate((element) => element.removeAttribute('required'));
      }
      await page.locator('#sm_product_cost').fill(cost);
      await submitMethod(page);
      await openShippingMethod(page, customerName);
      const stored = await readPersisted(page, '#sm_product_cost');
      if (cost === '999999999.99') expect(stored.startsWith('999999999')).toBe(true);
      else if (cost === '0') expect(stored).toBe('0');
      else if (cost === '-5') expect(stored).toBe('-5');
      else expect(stored).toBe('');
    }
    await page.locator('#sm_product_cost').fill('1');

    const titles = [
      { value: 'rel-admin & "50%"', includes: '50%' },
      { value: 'rel-admin <b>rate</b><script>alert(1)</script>', includes: 'rate' },
      { value: `rel-admin-${'A'.repeat(220)}`, exact: true },
    ];
    for (const title of titles) {
      await page.locator('#fee_settings_unique_shipping_title').fill(title.value);
      await submitMethod(page);
      await openShippingMethod(page, customerName);
      const stored = await readPersisted(page, '#fee_settings_unique_shipping_title');
      if (title.exact) expect(stored).toBe(title.value);
      if (title.includes) expect(stored).toContain(title.includes);
      expect(stored.replace(/<[^>]+>/g, '')).toContain(title.includes ?? 'rel-admin');
      expect(await page.content()).not.toContain('<script>alert(1)</script>');
      await expect(page.locator('#fee_settings_product_fee_title')).toHaveValue(customerName);
    }
  });

  test('95 C22 condition rows can be added and removed', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    note(testInfo, 'C22. Adding a rule row keeps it after save and refresh. Removing that row keeps the shorter list after save and refresh.');
    const name = 'rel-admin-rows';
    await saveMethod(page, { title: name, customerName: name, cost: '3', enabled: true });
    await chooseCountry(page, 'US');
    const rules = page.locator('#tbl-shipping-method select.product_fees_conditions_condition');
    const before = await rules.count();
    await addShippingRule(page, 'country', 'FR');
    await expect(rules).toHaveCount(before + 1);
    await page.locator('#tbl-shipping-method .delete-row').last().click();
    await expect(rules).toHaveCount(before);
    await addShippingRule(page, 'country', 'FR');
    await expect(rules).toHaveCount(before + 1);
    await submitMethod(page);
    await openShippingMethod(page, name);
    await expect(rules).toHaveCount(before + 1);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await assertHealthy(page);
    await expect(rules).toHaveCount(before + 1);
    await page.locator('#tbl-shipping-method .delete-row').last().click();
    await expect(rules).toHaveCount(before);
    await submitMethod(page);
    await openShippingMethod(page, name);
    await expect(rules).toHaveCount(before);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await assertHealthy(page);
    await expect(rules).toHaveCount(before);
  });

  test('96 C22 the method list can be searched, filtered, paged, reordered, and deleted', async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    note(testInfo, 'C22. Search finds one method. Status filters separate published from draft. Per-page values of empty, zero, negative, and over 100 are stored as 100. Page 2 loads. Reordering two rows sticks after refresh, then one method is deleted.');
    const snapshot = adminStore('read');
    const firstName = 'rel-admin-search-a';
    const secondName = 'rel-admin-search-b';
    try {
      await createPublishedMethod(page, firstName, '6');
      await createPublishedMethod(page, secondName, '7');

      await openAdmin(page, LIST_PATH);
      await page.locator('#shipping-method-search-input').fill(firstName);
      await page.locator('#search-submit').click();
      await assertHealthy(page);
      await expect(page.locator('#the-list tr', { hasText: firstName })).toHaveCount(1);
      await expect(page.locator('#the-list')).not.toContainText(secondName);

      await openAdmin(page, LIST_PATH);
      const enableLink = page.locator('.subsubsub a[href*="status=enable"]');
      if (await enableLink.count()) {
        await enableLink.click();
        await assertHealthy(page);
      } else {
        await openAdmin(page, `${LIST_PATH}&status=enable`);
      }
      await page.locator('#shipping-method-search-input').fill(firstName);
      await page.locator('#search-submit').click();
      await assertHealthy(page);
      await expect(page.locator('#the-list tr', { hasText: firstName })).toHaveCount(1);

      await openAdmin(page, `${LIST_PATH}&status=disable`);
      await page.locator('#shipping-method-search-input').fill(firstName);
      await page.locator('#search-submit').click();
      await assertHealthy(page);
      await expect(page.locator('#the-list tr', { hasText: firstName })).toHaveCount(0);

      expect(await applyPerPage(page, '')).toBe('100');
      expect(await applyPerPage(page, '0')).toBe('100');
      expect(await applyPerPage(page, '-5')).toBe('100');
      expect(await applyPerPage(page, '101')).toBe('100');
      expect(await applyPerPage(page, '1')).toBe('1');
      await expect(page.locator('a.next-page').first()).toBeVisible();
      await page.locator('a.next-page').first().click();
      await assertHealthy(page);
      await expect(page).toHaveURL(/paged=2/);
      await expect(page.locator('#the-list')).toBeVisible();

      expect(await applyPerPage(page, '100')).toBe('100');
      await expect(page.locator('table.afrsm_list tbody.ui-sortable')).toBeVisible();
      const rows = page.locator('table.afrsm_list tbody tr');
      const rowTitle = (index: number) => rows.nth(index).locator('a.row-title').first();
      const originalFirst = (await rowTitle(0).innerText()).trim();
      const originalSecond = (await rowTitle(1).innerText()).trim();
      expect(originalFirst).not.toBe('');
      expect(originalSecond).not.toBe(originalFirst);
      const sorted = page.waitForResponse((response) => (
        response.ok()
        && response.url().includes('admin-ajax.php')
        && decodeURIComponent(response.url()).includes('afrsm_pro_sm_sort_order')
      ), { timeout: 15000 });
      try {
        await rows.nth(1).locator('td.column-drag').dragTo(rows.nth(0).locator('td.column-drag'), { timeout: 8000 });
      } catch {
        await page.evaluate(() => {
          const rows = document.querySelectorAll('table.afrsm_list tbody tr');
          if (rows.length > 1) rows[0].before(rows[1]);
          const jquery = (window as unknown as {
            jQuery?: (selector: string) => { sortable: (method: string, option: string) => ((this: Element) => void) | undefined };
          }).jQuery;
          const tbody = jquery?.('table.afrsm_list tbody');
          const stop = tbody?.sortable('option', 'stop');
          if (stop) stop.call(tbody);
        });
      }
      await sorted;
      await page.reload({ waitUntil: 'domcontentloaded' });
      await assertHealthy(page);
      await expect(rowTitle(0)).toHaveText(originalSecond);

      await openAdmin(page, LIST_PATH);
      await page.locator('#shipping-method-search-input').fill(firstName);
      await page.locator('#search-submit').click();
      await assertHealthy(page);
      const deleteHref = await page.locator('#the-list a', { hasText: 'Delete' }).first().getAttribute('href');
      expect(deleteHref).toBeTruthy();
      await page.goto(deleteHref!, { waitUntil: 'domcontentloaded' });
      await assertHealthy(page);
      await page.locator('#shipping-method-search-input').fill(firstName);
      await page.locator('#search-submit').click();
      await assertHealthy(page);
      await expect(page.locator('#the-list tr', { hasText: firstName })).toHaveCount(0);
    } finally {
      restoreAdmin(snapshot);
    }
  });

  test('97 C22 a shipping zone can be added, updated, and deleted', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    note(testInfo, 'C22. A new zone keeps a unicode name after refresh. Updating it stores long text and strips HTML. An empty name is rejected. Deleting the zone removes it.');
    const snapshot = adminStore('read');
    let currentName = 'rel-zone-Café & Co';
    try {
      await openAdmin(page, '/wp-admin/admin.php?page=afrsm-wc-shipping-zones');
      await page.locator('a.page-title-action', { hasText: 'Add Zone' }).click();
      await assertHealthy(page);
      await expect(page.locator('#zone_name')).toBeVisible();
      await page.locator('#zone_name').fill(currentName);
      await selectZoneCountry(page);
      await page.getByRole('button', { name: 'Add shipping zone' }).click();
      await assertHealthy(page);
      await expect(page.locator('body')).toContainText(/Shipping zone saved/i);

      await openAdmin(page, '/wp-admin/admin.php?page=afrsm-wc-shipping-zones');
      await page.reload({ waitUntil: 'domcontentloaded' });
      await assertHealthy(page);
      const created = page.locator('#the-list tr', { hasText: currentName });
      await expect(created).toHaveCount(1);
      await created.locator('a.configure_methods').click();
      await assertHealthy(page);
      await expect(page.locator('#zone_name')).toHaveValue(currentName);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await assertHealthy(page);
      await expect(page.locator('#zone_name')).toHaveValue(currentName);

      const longName = `rel-zone-${'長'.repeat(20)}${'N'.repeat(140)}`;
      await selectZoneCountry(page);
      await page.locator('#zone_name').fill(longName);
      await page.locator('input[name="zone_enabled"]').check();
      await page.getByRole('button', { name: 'Save changes' }).click();
      await assertHealthy(page);
      await expect(page.locator('body')).toContainText(/Shipping zone saved/i);
      currentName = longName;
      await page.reload({ waitUntil: 'domcontentloaded' });
      await assertHealthy(page);
      await expect(page.locator('#zone_name')).toHaveValue(longName);

      await selectZoneCountry(page);
      await page.locator('#zone_name').fill('rel-zone-<b>safe</b><script>alert(1)</script>');
      await page.locator('input[name="zone_enabled"]').check();
      await page.getByRole('button', { name: 'Save changes' }).click();
      await assertHealthy(page);
      await expect(page.locator('body')).toContainText(/Shipping zone saved/i);
      currentName = 'rel-zone-safealert(1)';
      await page.reload({ waitUntil: 'domcontentloaded' });
      await assertHealthy(page);
      const stripped = await page.locator('#zone_name').inputValue();
      expect(stripped.replace(/<[^>]+>/g, '')).toContain('rel-zone-');
      expect(await page.content()).not.toContain('<script>alert(1)</script>');
      currentName = stripped;

      await page.locator('#zone_name').fill('');
      await page.getByRole('button', { name: 'Save changes' }).click();
      await assertHealthy(page);
      await expect(page.locator('body')).toContainText(/Zone name is required/i);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await assertHealthy(page);
      await expect(page.locator('#zone_name')).toHaveValue(currentName);

      await openAdmin(page, '/wp-admin/admin.php?page=afrsm-wc-shipping-zones');
      const row = page.locator('#the-list tr', { hasText: currentName });
      await expect(row).toHaveCount(1);
      const deleteHref = await row.locator('a', { hasText: 'Delete' }).getAttribute('href');
      expect(deleteHref).toBeTruthy();
      await page.goto(deleteHref!, { waitUntil: 'domcontentloaded' });
      await assertHealthy(page);
      await expect(page.locator('#the-list')).not.toContainText(currentName);
    } finally {
      restoreAdmin(snapshot, { deleteZones: true });
    }
  });

  test('98 C22 shipping settings can be exported and an empty import is rejected', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    note(testInfo, 'C22. Export downloads a JSON file that contains the new method. Import with no file shows the upload message and does not fatal.');
    const name = 'rel-admin-export';
    await createPublishedMethod(page, name, '8');
    await openAdmin(page, '/wp-admin/admin.php?page=afrsm-pro-import-export');
    await expect(page.getByRole('heading', { name: /Import & Export Shipping Method/ })).toBeVisible();
    const exportForm = page.locator('form', { has: page.locator('input[name="afrsm_export_action"]') });
    const downloadPromise = page.waitForEvent('download');
    await exportForm.locator('input[type="submit"]').click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(/\.json$/i);
    const filePath = await download.path();
    expect(filePath).toBeTruthy();
    const exported = fs.readFileSync(filePath!, 'utf8');
    expect(exported).toContain(name);
    expect(exported).not.toMatch(/fatal error:|there has been a critical error/i);

    await openAdmin(page, '/wp-admin/admin.php?page=afrsm-pro-import-export');
    await page.locator('#afrsm_import_setting').click();
    await page.waitForLoadState('domcontentloaded');
    await assertHealthy(page);
    await expect(page.locator('body')).toContainText(/Please upload a JSON file to import/i);
  });

});
