-- Fail closed: removing a restricted policy would broaden old code to all sources.
CREATE TEMPORARY TABLE scoutops_intake_scope_guard (id INT PRIMARY KEY) ENGINE=InnoDB;
INSERT INTO scoutops_intake_scope_guard VALUES (1);
INSERT INTO scoutops_intake_scope_guard
  SELECT 1 FROM automatic_source_schedules WHERE intake_scope <> 'all' LIMIT 1;
DROP TEMPORARY TABLE scoutops_intake_scope_guard;
ALTER TABLE automatic_source_schedules DROP COLUMN intake_scope;
