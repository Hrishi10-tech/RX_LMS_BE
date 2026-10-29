-- The per-department indent setting is a question about the MANAGER's
-- signature, not a choice between two signatories: the department admin signs
-- either way. MANAGER_OR_ADMIN / MANAGER_AND_ADMIN said otherwise and were
-- actively misleading, so they are renamed to say what they mean.
--
--   MANAGER_OR_ADMIN   -> MANAGER_OPTIONAL   (manager expected first, admin not held up)
--   MANAGER_AND_ADMIN  -> MANAGER_REQUIRED   (manager signs first, admin refused until then)
--
-- RENAME VALUE rewrites the label in place, so every existing row keeps its
-- setting and the column default follows the rename automatically. No data is
-- reclassified: a department that wanted both signatures still wants both.
ALTER TYPE "IndentApprovalMode" RENAME VALUE 'MANAGER_OR_ADMIN' TO 'MANAGER_OPTIONAL';
ALTER TYPE "IndentApprovalMode" RENAME VALUE 'MANAGER_AND_ADMIN' TO 'MANAGER_REQUIRED';
