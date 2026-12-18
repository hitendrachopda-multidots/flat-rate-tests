# QA Report: Flat Rate Shipping for WooCommerce v4.5.4

- **Where:** Anil's Mac, Local site my-store, plugin folder wp-content/plugins/dots-advanced-flat-rate-shipping-for-woocommerce
- **Branch / commit:** v4.5.4 at a59fc3d (Remove redundant version line from 4.5.4 changelog), in sync with origin/v4.5.4
- **Command:** npx grunt (default task)
- **Toolchain:** Node v23.7.0, grunt-cli v1.5.0, grunt v1.6.3

## Grunt setup for this run

Anil edited Gruntfile.js locally (uncommitted, M Gruntfile.js) to comment out the Playwright smoke test:

    grunt.registerTask( 'default', [ 'dotcmdstart', 'clean', 'jshint', 'checktextdomain', /*'phpcs', 'exec:phpstan', 'exec:playwright',*/ /*'makepot:src', 'compress',*/ 'dotcmdend'] );

He also commented out the exec:playwright command definition:

    //playwright: 'npx playwright test tests/smoke.spec.ts',

- **Enabled:** dotcmdstart, clean, jshint, checktextdomain, dotcmdend
- **Disabled (commented out):** phpcs, exec:phpstan, exec:playwright, makepot:src, compress

## Overall result of this run: PASS (static checks only)

Run: Friday, 18 Dec 2026, 4:48:15 PM to 4:48:26 PM IST (about 11 seconds), **exit code 0**, "Done."

| Step | Result | Details |
|---|---|---|
| dotcmdstart | PASS | Started at 18/12/2026, 4:48:15 pm |
| clean:bkp | PASS | 0 paths cleaned |
| jshint:src | PASS | 6 files lint free, 0 errors, 0 warnings |
| checktextdomain:files | PASS | "No problems" |
| phpcs | NOT RUN | Commented out in default. Report file is 0 bytes, last changed 4:25 PM IST before QA. |
| exec:phpstan | NOT RUN | Commented out in default. Report file is 0 bytes, last changed 4:25 PM IST before QA. |
| exec:playwright (tests/smoke.spec.ts) | NOT RUN | Commented out by Anil for this run |
| dotcmdend | PASS | Ended at 18/12/2026, 4:48:26 pm |

Note: this pass covers only the static checks (clean, jshint, checktextdomain). The Playwright smoke test, PHPCS and PHPStan were not run.

## Earlier runs

1. **4:27:55 PM to 4:29:38 PM IST, exit code 3.** clean, jshint and checktextdomain passed. exec:playwright failed: tests/smoke.spec.ts:247 "99 C33 release smoke: install through order, logs, and reactivation" failed at line 289, where expect(div.product .summary h1.product_title) to be visible timed out after 20000ms with the element not found. The T-Shirt product page (product 81) loaded normally. The likely cause, not confirmed, is that the page uses block-theme markup instead of the classic product template, so the test selector does not match. That would point to the test and the site theme, not the plugin.
2. **4:42:29 PM to 4:42:40 PM IST, exit code 3.** The smoke test had been commented out inside tests/smoke.spec.ts, but exec:playwright was still enabled. Playwright reported "No tests found." and failed, so the smoke test was not run. tests/smoke.spec.ts has since been restored (it is no longer modified).

## Git status after this run

    ## v4.5.4...origin/v4.5.4
     M Gruntfile.js
     M advanced_flat_rate_shipping_for_woocommerce_phpcs_report.txt
     M advanced_flat_rate_shipping_for_woocommerce_phpstan_report.txt
    ?? test-results/

- Gruntfile.js: Anil's local change that comments out the smoke test.
- The two report files were already modified (emptied to 0 bytes at 4:25 PM IST) before QA. This run did not change them.
- test-results/ is untracked Playwright output from the earlier runs.
- Nothing was committed or pushed, and QA did not edit any plugin source files.

## Grunt output (this run)

    Running "dotcmdstart" task
    Dotstore GruntJS (v2.0.0)
    Script has been started @ 18/12/2026, 4:48:15 pm

    Running "clean:bkp" (clean) task
    >> 0 paths cleaned.

    Running "jshint:src" (jshint) task
    >> 6 files lint free.

    Running "checktextdomain:files" (checktextdomain) task

    ✔ No problems

    Running "dotcmdend" task
    Script has been ended @ 18/12/2026, 4:48:26 pm

    Done.
