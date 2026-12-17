import { test, expect, type Page } from '@playwright/test';

/**
 * Shipping Method Display Style for WooCommerce E2E tests.
 *
 * No example file, plugin DOM, or test site was supplied. Configure the adapter
 * below against your installed version; plugin-specific selectors are NOT verified.
 * Targets an English-language WordPress site and CLASSIC WooCommerce checkout.
 * Checkout Blocks need a separate adapter and confirmed plugin compatibility.
 *
 * Required environment variables:
 * WP_BASE_URL, WP_ADMIN_USER, WP_ADMIN_PASSWORD, SHIPPING_PLUGIN_FILE,
 * SHIPPING_SETTINGS_PATH, SHIPPING_STYLE_SELECTOR, SHIPPING_RADIO_VALUE,
 * SHIPPING_DROPDOWN_VALUE, SHIPPING_PRODUCT_ID.
 *
 * SHIPPING_PLUGIN_FILE is the exact Plugins table data-plugin value (folder/file.php).
 * SHIPPING_STYLE_SELECTOR identifies the admin <select> that controls the style.
 * If your version uses admin radio controls, change readStyle/chooseStyle only.
 *
 * Fixture requirements:
 * - Dedicated disposable single-site WordPress installation; both plugins installed.
 * - WooCommerce setup completed; no onboarding redirects or maintenance page.
 * - A published, in-stock SIMPLE PHYSICAL product with a price.
 * - Exactly one shipping package, with at least two enabled methods for the
 *   administrator's saved billing/shipping address. Configure that address first.
 * - No other tests/users modifying shipping settings while this suite runs.
 *
 * Install: npm install -D @playwright/test typescript @types/node
 * Run: npx playwright test example.spec.ts
 * This suite changes global settings and activation state; do not run against production.
 * playwright.config.ts forces workers=1 (projects must not run concurrently on one site).
 * Type-check separately: npx tsc --noEmit (using your project's tsconfig.json).
 */

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

const config = {
  baseURL: 'http://playwrite.local',
  username: 'admin',
  password: 'admin',
  pluginFile: 'woo-shipping-display-mode/woo-shipping-display-mode.php',
  settingsPath: '/wp-admin/admin.php?page=wc-settings&tab=shipping_mode',
  // Admin UI is radio inputs (not a <select>); values are option values, not labels.
  styleSelector: 'input[name="woocommerce_shipping_method_format"]',
  radioValue: 'radio',
  dropdownValue: 'select',
  productId: 20,
  checkoutPath: process.env.CHECKOUT_PATH ?? '/checkout/',
  saveButton: process.env.SHIPPING_SAVE_BUTTON ?? 'Save changes',
  successSelector: process.env.SHIPPING_SUCCESS_SELECTOR ?? '#message, .notice-success',
  // Scope to a single package so unrelated payment/select controls cannot pass.
  shippingContainer: process.env.SHIPPING_CONTAINER_SELECTOR ??
    '#order_review .woocommerce-shipping-totals',
  frontendRadio: process.env.SHIPPING_RADIO_SELECTOR ??
    'input[type="radio"][name="shipping_method[0]"]',
  frontendDropdown: process.env.SHIPPING_DROPDOWN_SELECTOR ??
    'select.wsdm-shipping-select, select[name="shipping_method[0]"]',
};

test('admin can create quantity-based advanced flat rate shipping method', async ({ page }) => {
  await page.goto('https://playwright.dev/');
  await page.goto('http://my-store.local/wp-login.php?redirect_to=http%3A%2F%2Fplaywrite.local%2Fwp-admin%2Fadmin.php%3Fpage%3Dafrsm-pro-list&reauth=1');
  await page.getByRole('textbox', { name: 'Username or Email Address' }).fill('admin');
  await page.getByRole('textbox', { name: 'Username or Email Address' }).press('Tab');
  await page.getByRole('textbox', { name: 'Password' }).fill('admin');
  await page.getByRole('button', { name: 'Log In' }).click();
  await page.getByRole('link', { name: 'Add New', exact: true }).click();
  await page.getByRole('button', { name: 'Save changes' }).click();
  await page.getByRole('textbox', { name: 'Shipping Title * This will' }).fill('test shipping');
  await page.getByRole('textbox', { name: 'Shipping Method Name * This' }).click();
  await page.getByRole('textbox', { name: 'Shipping Method Name * This' }).fill('test customer shipping');
  await page.getByRole('textbox', { name: 'Shipping Charge (₹) * You can' }).click();
  await page.getByRole('textbox', { name: 'Shipping Charge (₹) * You can' }).fill('21');
  await page.getByRole('rowheader', { name: 'Shipping Charge (₹) * You can' }).click();
  await page.getByRole('row', { name: 'Default selected shipping?' }).getByLabel('Yes').check();
  await page.getByRole('row', { name: 'Default selected shipping?' }).getByLabel('No', { exact: true }).check();
  await page.getByText('below Any One All rule match').first().click();
  await page.getByRole('searchbox', { name: 'Select a Country' }).click();
  await page.getByRole('searchbox', { name: 'Select a Country' }).fill('unite');
  await page.getByRole('option', { name: 'United States (US)', exact: true }).click();
  await page.getByRole('button', { name: 'Save changes' }).click();
  await page.getByRole('link', { name: '+ Add Rule' }).click();
  await page.locator('#product_fees_conditions_condition_3').selectOption('quantity');
  await page.getByRole('row', { name: 'Quantity Equal to ( = )  ' }).locator('select[name="fees[product_fees_conditions_is][]"]').selectOption('greater_equal_to');
  await page.getByRole('textbox', { name: '10' }).click();
  await page.getByRole('textbox', { name: '10' }).fill('10');
  await page.getByRole('cell', { name: 'Greater or Equal to ( >= )' }).click();
  await page.getByRole('button', { name: 'Save changes' }).click();
  await page.getByRole('button', { name: 'Save changes' }).click();
});

test('cart shows quantity-based shipping after address and qty update', async ({ page }) => {
  test.setTimeout(90_000);

  // Must be logged in: site is in WooCommerce "Coming soon" mode for guests.
  await page.goto('http://my-store.local/wp-login.php');
  await page.getByRole('textbox', { name: 'Username or Email Address' }).fill('admin');
  await page.getByRole('textbox', { name: 'Password' }).fill('admin');
  await Promise.all([
    page.waitForURL(url => url.pathname.includes('/wp-admin')),
    page.getByRole('button', { name: 'Log In' }).click(),
  ]);

  await page.goto('http://my-store.local/shop/');
  await expect(page.getByRole('heading', { name: /coming soon/i })).toHaveCount(0);

  const beanie = page.getByRole('button', { name: /Add to cart:.*Beanie/i });
  if (await beanie.count()) {
    await beanie.first().click();
    await page.getByRole('link', { name: 'View cart' }).click();
  } else {
    await page.goto('http://my-store.local/?add-to-cart=20&quantity=1');
    await page.goto('http://my-store.local/cart/');
  }

  await expect(page.locator('.woocommerce-cart-form, form.woocommerce-cart-form')).toBeVisible();

  // Rule: quantity >= 10
  await page.getByRole('spinbutton', { name: 'Product quantity' }).fill('11');
  await page.getByRole('button', { name: 'Update cart' }).click();
  await expect(page.locator('.blockUI:visible, .processing:visible')).toHaveCount(0);

  // Rule: country United States — use the native shipping calculator selects.
  const changeAddress = page.getByRole('button', { name: /Change address|Calculate shipping/i });
  if (await changeAddress.isVisible().catch(() => false)) {
    await changeAddress.click();
  }
  await page.locator('#calc_shipping_country').selectOption('US');
  const state = page.locator('#calc_shipping_state');
  if (await state.count()) {
    const options = await state.locator('option').evaluateAll(nodes =>
      nodes.map(n => (n as HTMLOptionElement).value).filter(Boolean));
    if (options.includes('CA')) {
      await state.selectOption('CA');
    } else if (options.length) {
      await state.selectOption(options[0]!);
    }
  }
  const postcode = page.locator('#calc_shipping_postcode');
  if (await postcode.count()) {
    await postcode.fill('30000');
  }
  await page.getByRole('button', { name: 'Update', exact: true }).click();
  await expect(page.locator('.blockUI:visible, .processing:visible')).toHaveCount(0);

  // Prior runs may leave duplicate methods; any matching rate proves the rule fired.
  const flatRate = page.getByRole('radio', { name: /test customer shipping/i });
  await expect.poll(() => flatRate.count(), {
    message: 'Flat rate should appear for qty>=10 + US address',
  }).toBeGreaterThanOrEqual(1);
  await flatRate.first().check();
  await expect(flatRate.first()).toBeChecked();

  await page.getByRole('link', { name: 'Proceed to checkout' }).click();
  await expect(page.locator('form.checkout')).toBeVisible();
  await expect(page.getByRole('radio', { name: /test customer shipping/i }).first()).toBeVisible();
});