-- 0103 a ramené les revues `escalated` à `changes` sans toucher à la décision déposée
-- au plafond ni à la session auteure, qui attendait la réponse. On prévient l'auteure,
-- puis on retire la décision restée ouverte. Une base où 0103 n'a pas encore tourné n'a
-- aucune revue `escalated` ici : le rattrapage ne touche alors que des lignes déjà `changes`.
INSERT INTO `session_messages` (`id`, `project_id`, `from_conversation_id`, `to_conversation_id`, `kind`, `body`, `reply_to`, `created_at`)
SELECT lower(hex(randomblob(16))), r.`project_id`, r.`author_conversation_id`, r.`author_conversation_id`, 'decision',
  'La revue de la PR #' || r.`pr_number` || ' ne s''arrête plus pour demander à une personne : la décision déposée est retirée. Corrige les remarques de la relectrice, pousse avec `push_branch`, puis rappelle `request_review` avec la même PR.',
  r.`decision_id`, CAST(strftime('%s','now') AS integer) * 1000
FROM `card_reviews` AS r
INNER JOIN `agent_requests` AS a ON a.`id` = r.`decision_id`
WHERE r.`state` = 'changes' AND a.`resolved_at` IS NULL;
--> statement-breakpoint
UPDATE `agent_requests` SET `resolved_at` = CAST(strftime('%s','now') AS integer) * 1000, `answer` = '{"by":"withdrawn"}'
WHERE `resolved_at` IS NULL AND `id` IN (SELECT `decision_id` FROM `card_reviews` WHERE `decision_id` IS NOT NULL AND `state` <> 'escalated');
