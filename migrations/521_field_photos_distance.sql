-- 521 (CompanyCam completion, 2026-11-29): LiDAR distance on field photos. When a photo is taken
-- on a LiDAR device (iPhone/iPad Pro), the app samples ARKit scene depth at capture time and sends
-- the median subject distance with the upload; it lands here so the photo can show "about X m to
-- subject". Filled only when the row has none (same rule as the EXIF GPS fill). Additive + idempotent.
ALTER TABLE field_photos ADD COLUMN IF NOT EXISTS distance_m DECIMAL(8,2) NULL;
