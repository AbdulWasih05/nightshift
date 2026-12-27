-- v2: the first verdict, which candidates were read, the comparison and the gate's reason. NULL when no check ran.
ALTER TABLE triage ADD COLUMN dup_check jsonb;
