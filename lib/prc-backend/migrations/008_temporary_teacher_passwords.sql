BEGIN;

ALTER TABLE prc_private.users
  ADD COLUMN temporary_password_ciphertext text,
  ADD CONSTRAINT temporary_password_requires_change
    CHECK (temporary_password_ciphertext IS NULL OR (role = 'teacher' AND must_change_password));

COMMIT;
