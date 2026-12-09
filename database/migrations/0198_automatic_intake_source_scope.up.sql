-- Apply only under the separately approved Node/migration release gate.
-- Existing all-source behavior remains explicit; this does not enable any schedule.
ALTER TABLE automatic_source_schedules
  ADD COLUMN intake_scope ENUM('all','amazon_product') NOT NULL DEFAULT 'all';
