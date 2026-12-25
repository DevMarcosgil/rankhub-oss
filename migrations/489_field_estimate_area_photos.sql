-- resumable
-- Photo packet (plan 2026-11-14, CPS insurance room scan, step 2): job photos pinned to an estimate area (a room). The packet PDF
-- (/field/estimate/<id>/packet.pdf, src/field/estimate-packet.js) prints each room's plan, size and its photos. One row per area and
-- photo; sort_order is the order in the packet. Deleting an area or a photo leaves no row behind (the code deletes them).
CREATE TABLE IF NOT EXISTS field_estimate_area_photos (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  estimate_id BIGINT NOT NULL,
  area_id BIGINT NOT NULL,
  photo_id BIGINT NOT NULL,
  sort_order INT NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_estimate_area_photo (area_id, photo_id),
  INDEX idx_field_estimate_area_photos (workspace_id, project_id, estimate_id)
);
