-- MySQL-only baseline for existing installations.
-- The rerunnable Node migration is preferred because it also adds missing
-- legacy Orders columns and checks index names safely:
--   node scripts/migrate-polling-diagnostics.js

CREATE TABLE IF NOT EXISTS `ProviderApiFailures` (
  `id` INT UNSIGNED NOT NULL AUTO_INCREMENT,
  `action` VARCHAR(40) NOT NULL DEFAULT 'getNumber',
  `server_id` VARCHAR(255) NOT NULL DEFAULT '',
  `server_name` VARCHAR(255) NOT NULL DEFAULT '',
  `user_id` VARCHAR(255) NOT NULL DEFAULT '',
  `order_id` VARCHAR(255) NOT NULL DEFAULT '',
  `service` VARCHAR(100) NOT NULL DEFAULT '',
  `country` VARCHAR(40) NOT NULL DEFAULT '',
  `failure_type` VARCHAR(40) NOT NULL DEFAULT 'provider_error',
  `message` VARCHAR(500) NOT NULL DEFAULT '',
  `http_status` INT NULL,
  `attempts` INT NOT NULL DEFAULT 1,
  `request_id` VARCHAR(80) NOT NULL DEFAULT '',
  `createdAt` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updatedAt` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `provider_api_failures_action_created` (`action`, `createdAt`),
  KEY `provider_api_failures_server_created` (`server_id`, `createdAt`),
  KEY `provider_api_failures_created` (`createdAt`),
  KEY `provider_api_failures_user` (`user_id`),
  KEY `provider_api_failures_user_created` (`user_id`, `createdAt`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `ProviderPollFailures` (
  `id` INT UNSIGNED NOT NULL AUTO_INCREMENT,
  `server_id` VARCHAR(255) NOT NULL DEFAULT '',
  `server_name` VARCHAR(255) NOT NULL DEFAULT '',
  `order_id` VARCHAR(255) NOT NULL DEFAULT '',
  `provider_order_id` VARCHAR(255) NOT NULL DEFAULT '',
  `failure_type` VARCHAR(40) NOT NULL,
  `message` VARCHAR(500) NOT NULL DEFAULT '',
  `http_status` INT NULL,
  `attempts` INT NOT NULL DEFAULT 1,
  `createdAt` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updatedAt` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `provider_poll_failures_server_created` (`server_id`, `createdAt`),
  KEY `provider_poll_failures_created` (`createdAt`),
  KEY `provider_poll_failures_order` (`order_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- If your existing Orders table predates polling leases, run the Node
-- migration instead of manually applying ALTER TABLE statements. It checks
-- each column and index first, so it can be safely rerun.

-- The polling queue index is also created by the Node migration. Apply this
-- statement only if the index does not already exist.
CREATE INDEX `idx_orders_poll_queue`
  ON `Orders` (`status`, `next_check_at`, `poll_lease_until`, `id`);
