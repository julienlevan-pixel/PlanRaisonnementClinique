-- Existing cases and their future edits retain their original launch criteria.
ALTER TABLE prc_private.prcs ADD COLUMN extended_requirements boolean NOT NULL DEFAULT false;
