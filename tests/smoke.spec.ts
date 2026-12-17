import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page, type Response, type TestInfo } from '@playwright/test';

/**
 * Final smoke suite. This is the run before every release.
 *
 *   npx playwright test tests/smoke.spec.ts
 *
 * It stays logged in as admin, creates one US shipping method, places one
 * cheque order, then deactivates and reactivates the plugin. The method is
 * removed afterwards. The plugin is left active.
 */

const BASE = 'http://my-store.local';
const PRODUCT_ID = 81;
const PLUGIN_NAME = 'Flat Rate Shipping Method for WooCommerce Current';
const PLUGIN_FILE = 'dots-advanced-flat-rate-shipping-for-woocommerce/advanced-flat-rate-shipping-for-woocommerce.php';
const LIST_PATH = '/wp-admin/admin.php?page=afrsm-pro-list';
const MYSQL_SOCKET = '/Users/hitendrachopda-md/Library/Application Support/Local/run/Mps9JCFwA/mysql/mysqld.sock';
const pluginRoot = path.resolve(__dirname, '..');
const wpRoot = path.resolve(pluginRoot, '../../..');
const debugLogPath = path.join(wpRoot, 'wp-content/debug.log');
const wcLogDir = path.join(wpRoot, 'wp-content/uploads/wc-logs');

function note(testInfo: TestInfo, description: string) {
  testInfo.annotations.push({ type: 'note', description });
}

async function assertHealthy(page: Page) {
  const body = page.locator('body');
  await expect(body).toBeVisible();
  const text = await body.innerText();
  expect(text, 'page response').not.toMatch(/bad gateway|service unavailable|gateway time-?out|briefly unavailable for scheduled maintenance/i);
  await expect(body).not.toContainText(/there has been a critical error/i);
  await expect(body).not.toContainText(/fatal error:/i);
  await expect(body).not.toContainText(/parse error:/i);
  await expect(body).not.toContainText(/uncaught (error|exception)/i);
}

async function login(page: Page) {
  await page.goto(`${BASE}/wp-login.php`, { waitUntil: 'domcontentloaded' });
  await assertHealthy(page);
  if (page.url().includes('/wp-admin')) return;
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
  if (!page.url().includes('/wp-admin')) throw new Error('Login did not reach wp-admin.');
  await assertHealthy(page);
}

function pluginRow(page: Page) {
  return page.locator('#the-list tr').filter({
    has: page.locator('.plugin-title strong').getByText(PLUGIN_NAME, { exact: true }),
  }).first();
}

async function setPluginActive(page: Page, active: boolean) {
  await page.goto(`${BASE}/wp-admin/plugins.php`, { waitUntil: 'domcontentloaded' });
  await assertHealthy(page);
  const row = pluginRow(page);
  await expect(row).toBeVisible();
  const deactivate = row.getByRole('link', { name: 'Deactivate' });
  const activate = row.getByRole('link', { name: 'Activate' });
  const isActive = (await deactivate.count()) > 0;
  if (isActive === active) return;
  if (!active) {
    await deactivate.click();
    const modal = page.locator('.fs-modal-deactivation-feedback');
    const opened = await modal.waitFor({ state: 'visible', timeout: 8_000 }).then(() => true).catch(() => false);
    if (opened) await modal.locator('a.button-deactivate').click();
  } else {
    await activate.click();
  }
  await page.waitForLoadState('domcontentloaded');
  await assertHealthy(page);
  await page.goto(`${BASE}/wp-admin/plugins.php`, { waitUntil: 'domcontentloaded' });
  await assertHealthy(page);
  const rowAfter = pluginRow(page);
  if (active) await expect(rowAfter.getByRole('link', { name: 'Deactivate' })).toBeVisible();
  else await expect(rowAfter.getByRole('link', { name: 'Activate' })).toBeVisible();
}

async function chooseCountry(page: Page) {
  const select = page.locator('#tbl-shipping-method select.product_fees_conditions_values_country').first();
  await select.evaluate((element) => {
    const countrySelect = element as HTMLSelectElement;
    Array.from(countrySelect.options).forEach((option) => {
      option.selected = option.value === 'US';
    });
    const jquery = (window as unknown as {
      jQuery?: (el: Element) => { val: (v: string[]) => { trigger: (event: string) => void } };
    }).jQuery;
    if (jquery) jquery(countrySelect).val(['US']).trigger('change');
    countrySelect.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

async function createSmokeMethod(page: Page, name: string) {
  await page.goto(`${BASE}${LIST_PATH}&action=add`, { waitUntil: 'domcontentloaded' });
  await assertHealthy(page);
  await page.locator('#fee_settings_unique_shipping_title').fill(name);
  await page.locator('#fee_settings_product_fee_title').fill(name);
  await page.locator('#sm_product_cost').fill('5');
  await chooseCountry(page);
  await page.getByRole('button', { name: 'Save changes' }).click();
  await page.waitForLoadState('domcontentloaded');
  await assertHealthy(page);
}

async function deleteSmokeMethod(page: Page, name: string) {
  await page.goto(`${BASE}${LIST_PATH}`, { waitUntil: 'domcontentloaded' });
  const search = page.locator('#shipping-method-search-input');
  if (!(await search.count())) return;
  await search.fill(name);
  await page.locator('#search-submit').click();
  await assertHealthy(page);
  const deleteLink = page.locator('#the-list a', { hasText: 'Delete' }).first();
  if (!(await deleteLink.count())) return;
  const href = await deleteLink.getAttribute('href');
  if (!href) return;
  await page.goto(href, { waitUntil: 'domcontentloaded' });
  await assertHealthy(page);
}

function mysql(sql: string): string {
  const script = `<?php
$m = new mysqli('localhost', 'root', 'root', 'local', 0, getenv('AFRSM_MYSQL_SOCKET'));
if ($m->connect_error) { fwrite(STDERR, $m->connect_error); exit(1); }
$m->set_charset('utf8mb4');
$sql = getenv('AFRSM_SQL');
$result = $m->query($sql);
if ($result === false) { fwrite(STDERR, $m->error); exit(1); }
if ($result === true) { echo 'ok'; exit; }
$row = $result->fetch_row();
echo $row ? (string) $row[0] : '';
`;
  return execFileSync('php', ['-d', `mysqli.default_socket=${MYSQL_SOCKET}`], {
    input: script,
    encoding: 'utf8',
    env: { ...process.env, AFRSM_MYSQL_SOCKET: MYSQL_SOCKET, AFRSM_SQL: sql },
  }).trim();
}

function ensurePluginActive() {
  const script = `<?php
$_SERVER['HTTP_HOST'] = 'my-store.local';
$_SERVER['REQUEST_URI'] = '/';
require ${JSON.stringify(path.join(wpRoot, 'wp-load.php'))};
require_once ABSPATH . 'wp-admin/includes/plugin.php';
$admin = get_user_by('login', 'admin');
if ($admin) wp_set_current_user($admin->ID);
$plugin = ${JSON.stringify(PLUGIN_FILE)};
if (!is_plugin_active($plugin)) {
  $result = activate_plugin($plugin);
  if (is_wp_error($result)) { fwrite(STDERR, $result->get_error_message()); exit(1); }
}
echo is_plugin_active($plugin) ? 'active' : 'inactive';
`;
  const output = execFileSync('php', [
    '-d', `mysqli.default_socket=${MYSQL_SOCKET}`,
    '-d', `pdo_mysql.default_socket=${MYSQL_SOCKET}`,
  ], { input: script, encoding: 'utf8' });
  if (!output.includes('active')) throw new Error(output);
}

function deleteSmokePosts(name: string) {
  const safe = name.replace(/'/g, '');
  const ids = mysql(`SELECT GROUP_CONCAT(ID) FROM wp_posts WHERE post_type='wc_afrsm' AND post_title='${safe}'`);
  if (!ids) return;
  mysql(`DELETE FROM wp_postmeta WHERE post_id IN (${ids})`);
  mysql(`DELETE FROM wp_posts WHERE ID IN (${ids}) AND post_type='wc_afrsm'`);
}

function fileSize(file: string): number {
  return fs.existsSync(file) ? fs.statSync(file).size : 0;
}

function pluginLogFiles(): string[] {
  if (!fs.existsSync(wcLogDir)) return [];
  return fs.readdirSync(wcLogDir)
    .filter((file) => file.includes('advanced-flat-rate-shipping-for-woocommerce'))
    .map((file) => path.join(wcLogDir, file));
}

function addedText(file: string, offset: number): string {
  const size = fileSize(file);
  if (!fs.existsSync(file) || size <= offset) return '';
  const fd = fs.openSync(file, 'r');
  const buffer = Buffer.alloc(size - offset);
  fs.readSync(fd, buffer, 0, buffer.length, offset);
  fs.closeSync(fd);
  return buffer.toString('utf8');
}

function watchSmoke(page: Page) {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const httpErrors: string[] = [];
  const pluginAsset = /advanced-flat-rate-shipping-for-woocommerce/i;
  const ignored = /favicon\.ico|robots\.txt|apple-touch-icon|load-styles\.php|load-scripts\.php/i;
  page.on('pageerror', (error) => {
    const stack = `${error.message}\n${error.stack || ''}`;
    const thirdParty = /freemius\.com|helpscout\.net|googleapis|gstatic|google-analytics|doubleclick/i.test(stack);
    if (thirdParty && !pluginAsset.test(stack)) return;
    pageErrors.push(error.message);
  });
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    const location = message.location().url || '';
    if (ignored.test(location)) return;
    if (!pluginAsset.test(location) && !pluginAsset.test(message.text())) return;
    consoleErrors.push(message.text());
  });
  page.on('response', (response: Response) => {
    if (response.status() < 500) return;
    let host = '';
    try {
      host = new URL(response.url()).host;
    } catch {
      return;
    }
    if (host !== 'my-store.local' || ignored.test(response.url())) return;
    httpErrors.push(`${response.status()} ${response.url()}`);
  });
  return {
    assertClean() {
      expect(pageErrors, 'uncaught browser errors').toEqual([]);
      expect(consoleErrors, 'plugin console errors').toEqual([]);
      expect(httpErrors, 'HTTP 5xx').toEqual([]);
    },
  };
}

test('99 C33 release smoke: install through order, logs, and reactivation', async ({ page }, testInfo) => {
  test.setTimeout(12 * 60 * 1000);
  note(testInfo, 'C33. One pass installs nothing new, opens settings, saves a US rate, buys the T-shirt with cheque, checks the order and logs, then deactivates and reactivates the plugin.');
  const name = `rel-smoke-${Date.now()}`;
  const watch = watchSmoke(page);
  const debugOffset = fileSize(debugLogPath);
  const wcOffsets = new Map(pluginLogFiles().map((file) => [file, fileSize(file)]));
  try {
    expect(fs.existsSync(path.join(pluginRoot, 'advanced-flat-rate-shipping-for-woocommerce.php')), 'plugin main file').toBe(true);
    await login(page);

    await page.goto(`${BASE}/wp-admin/plugins.php`, { waitUntil: 'domcontentloaded' });
    await assertHealthy(page);
    await expect(pluginRow(page)).toBeVisible();
    await setPluginActive(page, true);
    await expect(pluginRow(page).getByRole('link', { name: 'Delete' })).toHaveCount(0);

    await page.goto(`${BASE}/wp-admin/admin.php?page=afrsm-page-general-settings`, { waitUntil: 'domcontentloaded' });
    await assertHealthy(page);
    await expect(page.getByRole('heading', { name: /General Settings/ })).toBeVisible();
    await expect(page.locator('#save_master_settings')).toBeVisible();

    await createSmokeMethod(page, name);
    await page.goto(`${BASE}${LIST_PATH}`, { waitUntil: 'domcontentloaded' });
    await page.locator('#shipping-method-search-input').fill(name);
    await page.locator('#search-submit').click();
    await assertHealthy(page);
    await expect(page.locator('#the-list tr', { hasText: name })).toHaveCount(1);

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

    await page.goto(`${BASE}/?p=${PRODUCT_ID}`, { waitUntil: 'domcontentloaded' });
    await assertHealthy(page);
    await expect(page.locator('div.product .summary h1.product_title').first()).toBeVisible();
    await page.locator('button[name="add-to-cart"]').click();
    await page.waitForLoadState('domcontentloaded');
    await assertHealthy(page);

    await page.goto(`${BASE}/cart/`, { waitUntil: 'domcontentloaded' });
    await assertHealthy(page);
    await expect(page.locator('form.woocommerce-cart-form, .woocommerce-cart-form')).toBeVisible();
    await expect(page.locator('.cart_item')).toHaveCount(1);

    await page.getByRole('link', { name: 'Proceed to checkout' }).click();
    await assertHealthy(page);
    await expect(page.locator('form.checkout')).toBeVisible();
    for (const [selector, value] of [
      ['#billing_first_name', 'Smoke'],
      ['#billing_last_name', 'Buyer'],
      ['#billing_address_1', '1 Market Street'],
      ['#billing_city', 'Los Angeles'],
      ['#billing_postcode', '90001'],
      ['#billing_phone', '5555550100'],
      ['#billing_email', 'smoke@example.com'],
    ] as const) {
      const field = page.locator(selector);
      if (await field.count()) await field.fill(value);
    }
    if (await page.locator('#billing_country').count()) await page.locator('#billing_country').selectOption('US');
    if (await page.locator('#billing_state').count()) await page.locator('#billing_state').selectOption('CA');
    const reviewed = page.waitForResponse((response) => response.url().includes('update_order_review') && response.ok());
    await page.evaluate(() => {
      const jquery = (window as unknown as { jQuery?: (target: Element) => { trigger: (event: string) => void } }).jQuery;
      if (jquery) jquery(document.body).trigger('update_checkout');
    });
    await reviewed;
    await expect(page.locator('.blockUI:visible')).toHaveCount(0);

    const cheque = page.locator('input[name="payment_method"][value="cheque"]');
    await expect(cheque).toBeAttached();
    await cheque.evaluate((element) => {
      const radio = element as HTMLInputElement;
      radio.checked = true;
    });
    const shipping = page.locator('#shipping_method li', { hasText: name });
    await expect(shipping).toHaveCount(1);
    const radio = shipping.locator('input[type="radio"]');
    if (await radio.count()) {
      await radio.evaluate((element) => {
        (element as HTMLInputElement).checked = true;
      });
    }

    await page.locator('#place_order').click();
    await page.waitForURL(/order-received\/\d+/, { timeout: 45_000 });
    await assertHealthy(page);
    const orderId = page.url().match(/order-received\/(\d+)/)?.[1] || '';
    expect(orderId).not.toBe('');
    await expect(page.locator('body')).toContainText(name);

    await page.goto(`${BASE}/wp-admin/admin.php?page=wc-orders&action=edit&id=${orderId}`, { waitUntil: 'domcontentloaded' });
    await assertHealthy(page);
    await expect(page.locator('body')).toContainText(name);
    await expect(page.locator('.wc-order-totals tr', { hasText: 'Order Total' }).first()).toBeVisible();
    const status = mysql(`SELECT status FROM wp_wc_orders WHERE id=${Number(orderId)} LIMIT 1`);
    expect(status).toBe('wc-on-hold');
    const safeName = name.replace(/'/g, '');
    const shippingRows = mysql(`SELECT COUNT(*) FROM wp_woocommerce_order_items WHERE order_id=${Number(orderId)} AND order_item_type='shipping' AND order_item_name LIKE '${safeName}%'`);
    expect(shippingRows).toBe('1');

    expect(mysql(`SELECT COUNT(*) FROM wp_posts WHERE post_type='wc_afrsm' AND post_title='${name.replace(/'/g, '')}' AND post_status='publish'`)).toBe('1');
    expect(mysql("SELECT option_value FROM wp_options WHERE option_name='afrsm_version' LIMIT 1")).toMatch(/^v/);
    expect(mysql("SELECT option_value FROM wp_options WHERE option_name='what_to_do_method' LIMIT 1")).toBe('allow_customer');
    expect(mysql("SELECT option_value FROM wp_options WHERE option_name='afrsm_hide_other_shipping' LIMIT 1")).toBe('on');

    await setPluginActive(page, false);
    await page.goto(`${BASE}/?p=${PRODUCT_ID}`, { waitUntil: 'domcontentloaded' });
    await assertHealthy(page);
    await expect(page.locator('div.product .summary h1.product_title').first()).toBeVisible();
    await setPluginActive(page, true);
    await page.goto(`${BASE}${LIST_PATH}`, { waitUntil: 'domcontentloaded' });
    await assertHealthy(page);
    await page.locator('#shipping-method-search-input').fill(name);
    await page.locator('#search-submit').click();
    await assertHealthy(page);
    await expect(page.locator('#the-list tr', { hasText: name })).toHaveCount(1);

    const debugAdded = addedText(debugLogPath, debugOffset);
    const pluginDebug = debugAdded.split(/\r?\n/).filter((line) => (
      /advanced-flat-rate-shipping-for-woocommerce/i.test(line)
      && /PHP (Fatal|Parse)|Uncaught|TypeError/i.test(line)
    ));
    expect(pluginDebug, pluginDebug.slice(0, 4).join('\n')).toEqual([]);
    const wcAdded = pluginLogFiles().map((file) => addedText(file, wcOffsets.get(file) ?? 0)).join('\n');
    expect(wcAdded).not.toMatch(/\b(CRITICAL|EMERGENCY|ALERT|FATAL)\b/);

    watch.assertClean();
    await deleteSmokeMethod(page, name);
  } finally {
    ensurePluginActive();
    deleteSmokePosts(name);
  }
});
