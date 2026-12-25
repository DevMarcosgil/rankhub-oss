-- resumable
-- Legacy records remain one-time entries. No filings or future deadlines are created by migration.
ALTER TABLE ros_business_licenses ADD COLUMN record_type VARCHAR(16) NOT NULL DEFAULT 'license';
ALTER TABLE ros_business_licenses ADD COLUMN cadence VARCHAR(16) NOT NULL DEFAULT 'none';
ALTER TABLE ros_business_licenses ADD COLUMN anchor_day TINYINT UNSIGNED NULL;
ALTER TABLE ros_business_licenses ADD COLUMN responsible VARCHAR(80) NOT NULL DEFAULT '';
ALTER TABLE ros_business_licenses ADD COLUMN source_url VARCHAR(500) NOT NULL DEFAULT '';
ALTER TABLE ros_business_licenses ADD COLUMN checked_on DATE NULL;
ALTER TABLE ros_business_licenses ADD COLUMN recorded_on DATE NULL;

ALTER TABLE ros_license_history ADD COLUMN record_type VARCHAR(16) NOT NULL DEFAULT 'license';
ALTER TABLE ros_license_history ADD COLUMN cadence VARCHAR(16) NOT NULL DEFAULT 'none';
ALTER TABLE ros_license_history ADD COLUMN source_url VARCHAR(500) NOT NULL DEFAULT '';
ALTER TABLE ros_license_history ADD COLUMN checked_on DATE NULL;
ALTER TABLE ros_license_history ADD COLUMN recorded_on DATE NULL;
