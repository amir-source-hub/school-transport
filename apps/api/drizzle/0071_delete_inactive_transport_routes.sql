DELETE FROM transport_service_run_students
WHERE service_run_id IN (SELECT id FROM transport_service_runs WHERE NOT is_active);

DELETE FROM transport_service_runs WHERE NOT is_active;
