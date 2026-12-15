ALTER TABLE `conversations` ADD `autonomous` integer DEFAULT false NOT NULL;--> statement-breakpoint
-- D15 (#425) : le réglage « Sessions autonomes » du projet disparaît. Une tâche ou un
-- pilotage qui le suivait reçoit le choix qu'il donnait, pour que rien ne change de
-- confinement en silence : null vaut désormais confinée pour une tâche, et non pour un pilotage.
UPDATE `scheduled_tasks` SET `confined` = (SELECT `autonomous_confined` FROM `projects` WHERE `projects`.`id` = `scheduled_tasks`.`project_id`) WHERE `confined` IS NULL AND `project_id` IS NOT NULL;--> statement-breakpoint
UPDATE `milestone_runs` SET `confined` = 1 WHERE `confined` IS NULL AND `project_id` IN (SELECT `id` FROM `projects` WHERE `autonomous_confined` = 1);--> statement-breakpoint
-- Les tâches qui tournent dans l'environnement du projet passent en auto mode, et Codex y
-- garde son bac à sable : plus de bypass, ni de demande que personne n'attend.
UPDATE `scheduled_tasks` SET `config` = json_set(`config`, '$.permissionMode', 'auto') WHERE `agent` IN ('claude', 'grok') AND (`confined` = 0 OR `project_id` IS NULL);--> statement-breakpoint
UPDATE `scheduled_tasks` SET `config` = json_set(`config`, '$.sandbox', 'workspace-write') WHERE `agent` = 'codex' AND (`confined` = 0 OR `project_id` IS NULL) AND json_extract(`config`, '$.askForApproval') = 'never' AND json_extract(`config`, '$.sandbox') = 'danger-full-access';--> statement-breakpoint
ALTER TABLE `projects` DROP COLUMN `autonomous_confined`;
