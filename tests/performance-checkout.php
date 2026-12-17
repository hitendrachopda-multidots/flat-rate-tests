<?php
/**
 * Checkout performance probe for the flat rate shipping plugin.
 *
 * Creates a temporary catalog and temporary country rules, measures one cart
 * calculation, then deletes only those temporary records.
 */
define( 'SAVEQUERIES', true );
$_SERVER['HTTP_HOST'] = 'my-store.local';
$_SERVER['REQUEST_URI'] = '/';
$_SERVER['PHP_SELF'] = '/index.php';

$wp_load = getenv( 'AFRSM_WP_LOAD' );
if ( ! is_string( $wp_load ) || ! file_exists( $wp_load ) ) {
	fwrite( STDERR, "wp-load missing\n" );
	exit( 1 );
}
require $wp_load;

/**
 * Delete products and rules created by this probe.
 */
function afrsm_perf_cleanup() {
	global $wpdb;
	$product_ids = $wpdb->get_col( "SELECT ID FROM {$wpdb->posts} WHERE post_type = 'product' AND post_name LIKE 'afrsm-perf-%'" );
	if ( $product_ids ) {
		$in = implode( ',', array_map( 'intval', $product_ids ) );
		$wpdb->query( "DELETE FROM {$wpdb->postmeta} WHERE post_id IN ($in)" );
		$wpdb->query( "DELETE FROM {$wpdb->term_relationships} WHERE object_id IN ($in)" );
		$wpdb->query( "DELETE FROM {$wpdb->prefix}wc_product_meta_lookup WHERE product_id IN ($in)" );
		$wpdb->query( "DELETE FROM {$wpdb->posts} WHERE ID IN ($in)" );
	}
	$rule_ids = $wpdb->get_col( "SELECT ID FROM {$wpdb->posts} WHERE post_type = 'wc_afrsm' AND post_title LIKE 'rel-perf-%'" );
	if ( $rule_ids ) {
		$in = implode( ',', array_map( 'intval', $rule_ids ) );
		$wpdb->query( "DELETE FROM {$wpdb->postmeta} WHERE post_id IN ($in)" );
		$wpdb->query( "DELETE FROM {$wpdb->posts} WHERE ID IN ($in)" );
	}
}

/**
 * Insert simple published products without loading the admin screens.
 *
 * @param int $count How many products to add.
 */
function afrsm_perf_products( $count ) {
	global $wpdb;
	$admin = get_user_by( 'login', 'admin' );
	$author = $admin ? (int) $admin->ID : 1;
	$now = current_time( 'mysql' );
	$gmt = current_time( 'mysql', true );
	$type = get_term_by( 'slug', 'simple', 'product_type' );
	$taxonomy_id = $type ? (int) $type->term_taxonomy_id : 0;
	$stamp = time();
	for ( $i = 0; $i < $count; $i++ ) {
		$slug = 'afrsm-perf-' . $stamp . '-' . $i . '-' . wp_rand( 1000, 9999 );
		$wpdb->insert(
			$wpdb->posts,
			array(
				'post_author' => $author,
				'post_date' => $now,
				'post_date_gmt' => $gmt,
				'post_content' => '',
				'post_title' => 'AFRSM Perf ' . $slug,
				'post_excerpt' => '',
				'post_status' => 'publish',
				'comment_status' => 'closed',
				'ping_status' => 'closed',
				'post_password' => '',
				'post_name' => $slug,
				'to_ping' => '',
				'pinged' => '',
				'post_modified' => $now,
				'post_modified_gmt' => $gmt,
				'post_content_filtered' => '',
				'post_parent' => 0,
				'guid' => '',
				'menu_order' => 0,
				'post_type' => 'product',
				'post_mime_type' => '',
				'comment_count' => 0,
			)
		);
		$id = (int) $wpdb->insert_id;
		if ( $id < 1 ) {
			fwrite( STDERR, "product insert failed\n" );
			exit( 1 );
		}
		$meta = array(
			'_price' => '18',
			'_regular_price' => '18',
			'_stock_status' => 'instock',
			'_virtual' => 'no',
			'_tax_status' => 'taxable',
			'_tax_class' => '',
			'_manage_stock' => 'no',
		);
		$rows = array();
		foreach ( $meta as $key => $value ) {
			$rows[] = $wpdb->prepare( '(%d,%s,%s)', $id, $key, $value );
		}
		$wpdb->query( "INSERT INTO {$wpdb->postmeta} (post_id, meta_key, meta_value) VALUES " . implode( ',', $rows ) );
		if ( $taxonomy_id ) {
			$wpdb->insert(
				$wpdb->term_relationships,
				array(
					'object_id' => $id,
					'term_taxonomy_id' => $taxonomy_id,
					'term_order' => 0,
				)
			);
		}
	}
	if ( $taxonomy_id ) {
		wp_update_term_count_now( array( $taxonomy_id ), 'product_type' );
	}
}

/**
 * Insert published country rules for the United States.
 *
 * @param int $count How many rules to add.
 * @return int[]
 */
function afrsm_perf_rules( $count ) {
	$ids = array();
	$stamp = time();
	for ( $i = 0; $i < $count; $i++ ) {
		$id = wp_insert_post(
			array(
				'post_title' => 'rel-perf-' . $stamp . '-' . $i . '-' . wp_rand( 1000, 9999 ),
				'post_status' => 'publish',
				'post_type' => 'wc_afrsm',
				'menu_order' => $i + 1,
			)
		);
		if ( ! $id || is_wp_error( $id ) ) {
			fwrite( STDERR, "rule insert failed\n" );
			exit( 1 );
		}
		update_post_meta(
			$id,
			'sm_metabox',
			array(
				array(
					'product_fees_conditions_condition' => 'country',
					'product_fees_conditions_is' => 'is_equal_to',
					'product_fees_conditions_values' => array( 'US' ),
				),
			)
		);
		update_post_meta( $id, 'sm_product_cost', '4' );
		update_post_meta( $id, 'cost_rule_match', array( 'general_rule_match' => 'all' ) );
		update_post_meta( $id, 'sm_select_taxable', 'no' );
		$ids[] = (int) $id;
	}
	return $ids;
}

/**
 * Put product 81 in a US cart and calculate shipping once.
 *
 * @param string $label    Sample name.
 * @param int    $products Extra products currently in the catalog.
 * @param int    $rules    Rules created for this sample.
 * @param int[]  $rule_ids Rule post ids that should match.
 * @return array<string, mixed>
 */
function afrsm_perf_measure( $label, $products, $rules, $rule_ids ) {
	global $wpdb;
	$http = array();
	$capture = function ( $pre, $args, $url ) use ( &$http ) {
		unset( $args );
		$host = (string) wp_parse_url( $url, PHP_URL_HOST );
		if ( '' !== $host && 'my-store.local' !== $host && 'localhost' !== $host ) {
			$http[] = $host;
		}
		return $pre;
	};
	add_filter( 'pre_http_request', $capture, 10, 3 );
	if ( WC()->session ) {
		foreach ( WC()->cart->get_shipping_packages() as $index => $package ) {
			unset( $package );
			WC()->session->set( 'shipping_for_package_' . $index, false );
		}
	}
	WC()->shipping()->reset_shipping();
	$mark = is_array( $wpdb->queries ) ? count( $wpdb->queries ) : 0;
	$memory_before = memory_get_usage();
	$started = microtime( true );
	WC()->cart->calculate_totals();
	$elapsed = (int) round( ( microtime( true ) - $started ) * 1000 );
	$memory = memory_get_usage() - $memory_before;
	remove_filter( 'pre_http_request', $capture, 10 );
	$slice = array_slice( is_array( $wpdb->queries ) ? $wpdb->queries : array(), $mark );
	$counts = array();
	$product_queries = 0;
	foreach ( $slice as $query ) {
		$sql = preg_replace( '/\s+/', ' ', (string) $query[0] );
		$counts[ $sql ] = isset( $counts[ $sql ] ) ? $counts[ $sql ] + 1 : 1;
		if ( false !== stripos( $sql, 'product' ) && ( false !== stripos( $sql, 'post_type' ) || false !== stripos( $sql, 'wc_product_meta_lookup' ) ) ) {
			$product_queries++;
		}
	}
	$duplicate_extra = 0;
	$max_repeat = 0;
	foreach ( $counts as $times ) {
		if ( $times > 1 ) {
			$duplicate_extra += $times - 1;
		}
		if ( $times > $max_repeat ) {
			$max_repeat = $times;
		}
	}
	$matched = get_option( 'matched_method' );
	$matched_ids = array_map( 'intval', is_array( $matched ) ? $matched : array() );
	$ours = count( array_intersect( $rule_ids, $matched_ids ) );
	return array(
		'label' => $label,
		'products' => $products,
		'rules' => $rules,
		'ms' => $elapsed,
		'queries' => count( $slice ),
		'productQueries' => $product_queries,
		'duplicateExtra' => $duplicate_extra,
		'maxRepeat' => $max_repeat,
		'memoryBytes' => $memory,
		'http' => count( $http ),
		'httpHosts' => array_values( array_unique( $http ) ),
		'matchedRules' => $ours,
	);
}

/**
 * Prepare a logged-in cart for product 81.
 */
function afrsm_perf_cart() {
	$admin = get_user_by( 'login', 'admin' );
	if ( ! $admin ) {
		fwrite( STDERR, "admin user missing\n" );
		exit( 1 );
	}
	wp_set_current_user( $admin->ID );
	if ( null === WC()->session ) {
		WC()->initialize_session();
	}
	WC()->customer = new WC_Customer( $admin->ID, true );
	WC()->cart = new WC_Cart();
	WC()->customer->set_billing_country( 'US' );
	WC()->customer->set_shipping_country( 'US' );
	WC()->customer->set_billing_state( 'CA' );
	WC()->customer->set_shipping_state( 'CA' );
	WC()->customer->set_billing_postcode( '30000' );
	WC()->customer->set_shipping_postcode( '30000' );
	WC()->customer->set_billing_city( 'Los Angeles' );
	WC()->customer->set_shipping_city( 'Los Angeles' );
	WC()->customer->set_billing_address_1( '1 Market Street' );
	WC()->cart->empty_cart();
	WC()->cart->add_to_cart( 81, 1 );
}

$mode = getenv( 'AFRSM_PERF_MODE' );
if ( ! is_string( $mode ) || '' === $mode ) {
	$mode = 'matrix';
}
$admin = get_user_by( 'login', 'admin' );
$admin_id = $admin ? (int) $admin->ID : 0;
$cart_key = '_woocommerce_persistent_cart_' . get_current_blog_id();
$saved_cart = $admin_id ? get_user_meta( $admin_id, $cart_key, true ) : '';
global $wpdb;
$had_matched = (bool) $wpdb->get_var( "SELECT option_id FROM {$wpdb->options} WHERE option_name = 'matched_method' LIMIT 1" );
$saved_matched = $had_matched ? get_option( 'matched_method' ) : null;
add_action(
	'shutdown',
	static function () use ( $mode, $admin_id, $cart_key, $saved_cart, $had_matched, $saved_matched ) {
		if ( 'prepare' !== $mode ) {
			afrsm_perf_cleanup();
		}
		if ( $admin_id ) {
			if ( $saved_cart ) {
				update_user_meta( $admin_id, $cart_key, $saved_cart );
			} else {
				delete_user_meta( $admin_id, $cart_key );
			}
		}
		if ( $had_matched ) {
			update_option( 'matched_method', $saved_matched );
		} else {
			delete_option( 'matched_method' );
		}
	},
	9999
);

afrsm_perf_cleanup();

if ( 'cleanup' === $mode ) {
	if ( $had_matched ) {
		update_option( 'matched_method', $saved_matched );
	}
	echo "\nAFRSM_JSON:" . wp_json_encode( array( 'cleaned' => true ) );
	exit( 0 );
}

$samples = array();
$admin_catalog = null;
try {
	afrsm_perf_cart();
	if ( 'prepare' === $mode ) {
		$products = (int) getenv( 'AFRSM_PERF_PRODUCTS' );
		$rules = (int) getenv( 'AFRSM_PERF_RULES' );
		if ( $products > 0 ) {
			afrsm_perf_products( $products );
		}
		if ( $rules > 0 ) {
			afrsm_perf_rules( $rules );
		}
		echo "\nAFRSM_JSON:" . wp_json_encode( array( 'products' => $products, 'rules' => $rules ) );
		exit( 0 );
	}

	afrsm_perf_products( 10 );
	$rule_ids = afrsm_perf_rules( 10 );
	$samples[] = afrsm_perf_measure( 'products-10', 10, 10, $rule_ids );
	afrsm_perf_products( 90 );
	$samples[] = afrsm_perf_measure( 'products-100', 100, 10, $rule_ids );
	afrsm_perf_products( 900 );
	$samples[] = afrsm_perf_measure( 'products-1000', 1000, 10, $rule_ids );

	$admin = new Advanced_Flat_Rate_Shipping_For_WooCommerce_Pro_Admin( '', '' );
	$mark = is_array( $wpdb->queries ) ? count( $wpdb->queries ) : 0;
	$admin->afrsm_pro_get_product_list( '1', array(), false );
	$admin->afrsm_pro_get_product_list( '1', array(), true );
	$admin_slice = array_slice( is_array( $wpdb->queries ) ? $wpdb->queries : array(), $mark );
	$admin_catalog = 0;
	foreach ( $admin_slice as $query ) {
		if ( preg_match( '/\bproduct\b/i', (string) $query[0] ) && preg_match( '/post_type|wc_product_meta_lookup/i', (string) $query[0] ) ) {
			$admin_catalog++;
		}
	}

	afrsm_perf_cleanup();
	afrsm_perf_products( 10 );
	$rule_ids = afrsm_perf_rules( 10 );
	$samples[] = afrsm_perf_measure( 'rules-10', 10, 10, $rule_ids );
	$rule_ids = array_merge( $rule_ids, afrsm_perf_rules( 40 ) );
	$samples[] = afrsm_perf_measure( 'rules-50', 10, 50, $rule_ids );
	$rule_ids = array_merge( $rule_ids, afrsm_perf_rules( 70 ) );
	$samples[] = afrsm_perf_measure( 'rules-120', 10, 120, $rule_ids );
} finally {
	if ( 'prepare' !== $mode ) {
		afrsm_perf_cleanup();
	}
	if ( isset( WC()->cart ) ) {
		WC()->cart->empty_cart();
	}
}

echo "\nAFRSM_JSON:" . wp_json_encode(
	array(
		'samples' => $samples,
		'adminCatalogQueries' => $admin_catalog,
	)
);
