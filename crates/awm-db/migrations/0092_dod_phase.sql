
UPDATE projects
SET definition_of_done = (
  SELECT json_group_array(json(
    CASE WHEN json_extract(value, '$.text') IN (
      'Merged to the default branch via PR',
      'Typecheck and tests green on the merged main'
    ) THEN json_set(value, '$.phase', 'after-merge') ELSE value END
  ) ORDER BY key)
  FROM json_each(projects.definition_of_done)
)
WHERE definition_of_done LIKE '%"Merged to the default branch via PR"%'
   OR definition_of_done LIKE '%"Typecheck and tests green on the merged main"%';
