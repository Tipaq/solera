-- list_actions n'existe plus (#792) : l'accord durable devient celui de manage_actions, type `list`.
UPDATE `scheduled_task_grants` SET `tool_name` = REPLACE(`tool_name`, 'list_actions', 'manage_actions'), `match` = '{"changes":[{"type":"list"}]}' WHERE `tool_name` LIKE '%list\_actions' ESCAPE '\' AND `match` IS NULL;--> statement-breakpoint
DELETE FROM `scheduled_task_grants` WHERE `tool_name` LIKE '%list\_actions' ESCAPE '\';
