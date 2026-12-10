-- Refresh only the built-in fictitious example. Existing launch snapshots keep their text.
WITH changed AS (
 SELECT p.id, p.current_version, v.name, v.instructions, v.diagnostics, v.observations
 FROM prc_private.prcs p JOIN prc_private.prc_versions v
 ON v.prc_id=p.id AND v.version=p.current_version
 WHERE p.is_demo AND v.name='Toux' AND v.scenario IS DISTINCT FROM 'Une femme de 55 ans consulte à la pharmacie pour une toux sèche persistante depuis huit semaines. Elle n’avait pas de toux chronique auparavant.

La toux s’accentue parfois après les repas et en position couchée. Elle présente des épisodes nocturnes sans réveil par suffocation. Elle décrit des brûlures d’estomac après certains repas, environ deux fois par semaine, une rhinorrhée claire et des éternuements plus marqués au printemps. Elle ressent parfois un écoulement dans l’arrière-gorge et se racle souvent la gorge le jour.

Elle ne signale ni fièvre, ni frissons, ni hémoptysie, ni perte de poids involontaire. Elle ne perçoit aucun sifflement et ne rapporte ni essoufflement à l’effort habituel ni nouvelle limitation dans ses activités.

Elle a des antécédents de rhinite allergique et n’a jamais reçu de diagnostic d’asthme. Elle ne fume pas et ne rapporte aucune exposition professionnelle respiratoire connue.

À la consultation médicale, l’auscultation pulmonaire ne révélait ni râles ni sibilances. Sa température était de 36,7 °C et sa saturation de 98 % à l’air ambiant. Une radiographie pulmonaire récente ne montre aucune anomalie aiguë.

Elle prend du ramipril pour une hypertension depuis trois mois et se demande s’il est en cause. La toux a commencé environ trois semaines après l’introduction du médicament. Un bref essai de bronchodilatateur prescrit n’a pas apporté d’amélioration nette.'
 FOR UPDATE OF p
), inserted AS (
 INSERT INTO prc_private.prc_versions(prc_id,version,name,scenario,instructions,diagnostics,observations)
 SELECT id,current_version+1,name,'Une femme de 55 ans consulte à la pharmacie pour une toux sèche persistante depuis huit semaines. Elle n’avait pas de toux chronique auparavant.

La toux s’accentue parfois après les repas et en position couchée. Elle présente des épisodes nocturnes sans réveil par suffocation. Elle décrit des brûlures d’estomac après certains repas, environ deux fois par semaine, une rhinorrhée claire et des éternuements plus marqués au printemps. Elle ressent parfois un écoulement dans l’arrière-gorge et se racle souvent la gorge le jour.

Elle ne signale ni fièvre, ni frissons, ni hémoptysie, ni perte de poids involontaire. Elle ne perçoit aucun sifflement et ne rapporte ni essoufflement à l’effort habituel ni nouvelle limitation dans ses activités.

Elle a des antécédents de rhinite allergique et n’a jamais reçu de diagnostic d’asthme. Elle ne fume pas et ne rapporte aucune exposition professionnelle respiratoire connue.

À la consultation médicale, l’auscultation pulmonaire ne révélait ni râles ni sibilances. Sa température était de 36,7 °C et sa saturation de 98 % à l’air ambiant. Une radiographie pulmonaire récente ne montre aucune anomalie aiguë.

Elle prend du ramipril pour une hypertension depuis trois mois et se demande s’il est en cause. La toux a commencé environ trois semaines après l’introduction du médicament. Un bref essai de bronchodilatateur prescrit n’a pas apporté d’amélioration nette.',instructions,diagnostics,observations FROM changed
 RETURNING prc_id,version
)
UPDATE prc_private.prcs p SET current_version=i.version, updated_at=now()
FROM inserted i WHERE p.id=i.prc_id;
