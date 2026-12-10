# Audit d’architecture — Phase 1

Audit statique du 10 décembre 2026. La révision de référence est [`a90ebd3` sur GitHub](https://github.com/julienlevan-pixel/PlanRaisonnementClinique/commit/a90ebd3c4d225c470fd08c76df6e718f665dad23). La lecture du checkout `ee6c6c5` a été complétée par le diff GitHub jusqu’à cette révision. Le diff touche l’interface et ses tests. Les modifications de `Participant.tsx` portent sur le rendu de la matrice clinique, et le polling de l’éditeur partagé a été revérifié sur la révision distante. Les mesures citées sont historiques. Le code déployé, la configuration des fournisseurs, les ACL et index effectivement installés et les données de production restent à confirmer.

## Composants et chemins d’exécution

| Couche | Fonctionnement observé |
| --- | --- |
| Frontend | React, Vite, Wouter et TanStack Query dans `artifacts/prc-pharmacie`. API de même origine, état serveur périodique, brouillons en mémoire tant qu’ils restent sans accusé. Les contrats OpenAPI sont dans `lib/api-spec`, avec des clients/types générés dans `lib/api-client-react` et `lib/api-zod`. |
| Netlify | Fichiers statiques depuis `artifacts/prc-pharmacie/dist/public`. `/api` et `/api/*` sont réécrits vers la fonction Node `api` avant le fallback SPA. L’adaptateur transforme le paramètre de réécriture en chemin API. `artifacts/api-server/build-netlify.mjs` produit le bundle autonome de la fonction. |
| Backend | Le routeur Request/Response de `lib/prc-backend/src/handler.ts` applique les règles métier et appelle `pg` via `lib/db`. Express partage le moteur pour le développement. Le sandbox de maquettes reste hors de la chaîne de build Netlify. Aucun code de Supabase Edge Function utilisé par ces flux. |
| Supabase | PostgreSQL joint directement côté serveur via `DATABASE_URL` ou son alias prioritaire `SUPABASE_DATABASE_URL`. Le guide prévoit le pooler transactionnel et TLS vérifié. Chaque instance Node a un pool plafonné à 2, 10 s d’attente de connexion configurée et 10 s d’inactivité. Plusieurs instances multiplient les connexions clientes potentielles au pooler. Le rôle SQL d’exécution et le mode effectif du pooler restent à vérifier. |
| Auth et temps réel | Authentification PRC par sessions opaques SQL. Le client ne référence ni Supabase Auth, ni le SDK Realtime, ni la Data API Supabase. Zéro socket, canal ou abonnement Realtime par utilisateur dans ce code. Postgres Changes, Broadcast, Presence et SSE sont absents du chemin d’exécution audité. |

Sources. [Netlify](../../netlify.toml) · [Adaptateur](../../artifacts/prc-pharmacie/netlify/functions/api.ts) · [Build de la fonction](../../artifacts/api-server/build-netlify.mjs) · [Connexion](../../lib/db/src/connection.ts) · [Guide opérateur](../../DEPLOY_NETLIFY_SUPABASE.md).

## Flux d’une activité synchrone

1. **Entrée.** `GET /api/join/:code` oriente la participation et le POST correspondant au lancement, à l’invitation ou à la séance crée/reprend une identité et un cookie. En multi-cas, une nouvelle inscription verrouille la séance et préalloue, pour chaque cas, une ligne `participants` et une ligne `responses`. Le participant courant est résolu à partir du membre et de la position.
2. **Présentation et écriture.** Le professeur appelle `POST /api/launches/:id/session`. Le navigateur lit `GET /api/participant/response` puis `GET /api/participant/state`. Le `PUT /api/participant/response` enregistre le brouillon révisionné. Le `POST /api/participant/submit` valide la copie, calcule la note étudiante requise dans la transaction, écrit en base et accuse réception après commit.
3. **Collecte.** La vue professeur récupère les compteurs du lancement. `GET /api/launches/:id/choice-analysis` permet de consulter les agrégats des copies définitives lorsque l’analyse est ouverte. Les étudiants lisent l’état de la séance et leur propre copie, sans diffusion des réponses individuelles. Le compte de participants inscrits peut accompagner l’état de la salle d’attente.
4. **Fermeture, dévoilement puis notes.** `POST /api/launches/:id/close` fige `aggregate_snapshot` sous verrou. `discussion` pilote le parcours étudiant guidé, `reveal` les champs historiques avec leurs masques, `publish` la publication des notes. Dans le parcours guidé, `GET /api/participant/results` renvoie les comparaisons et corrigés autorisés par l’étape. La réponse comprend la copie de l’appelant et, au stade prévu, sa note et l’histogramme de classe. La projection authentifiée transmet les vues de groupe, sans liste nominative. Le parcours asynchrone libère la correction personnelle après soumission.
5. **Cas suivant et bilan.** `/api/teaching-sessions/:id/next` vérifie la position attendue. La frontière React recharge le parcours au changement de cas. En fin de séance, `/api/participant/teaching-session` transmet le bilan personnel et la distribution autorisée, tandis que le professeur reçoit le rapport nominatif.

Sources. [Routeur, séance et participant](../../lib/prc-backend/src/handler.ts) · [Client participant](../../artifacts/prc-pharmacie/src/features/Participant.tsx) · [Frontière multi-cas](../../artifacts/prc-pharmacie/src/features/TeachingSessions.tsx).

## Synchronisation et fréquence des appels

| Vue ou fonction | Cadence pendant l’activité | Coût et cycle de vie |
| --- | --- | --- |
| Questionnaire étudiant | État toutes les 5 s en synchrone piloté, 15 s sur les parcours sans état piloté. | Conditionné par visibilité, connexion et état terminal. Relecture au retour de connexion ou au focus selon la requête. En synchrone piloté, `/state` charge `l.*`, peut renvoyer le cas déjà transmis et recalcule l’effectif via un comptage joint aux copies. |
| Restitution étudiante | État toutes les 5 s pour l’attente guidée, 15 s pour l’attente historique. | La restitution complète est relue au changement de signature de statut/révélations et lors des reprises configurées. Les experts soumis consultent leurs agrégats toutes les 15 s si leur panel est encore ouvert. |
| Encadrement multi-cas étudiant | Contexte toutes les 5 s pendant la séance ou tant que le groupe doit finir. | Le contexte peut tourner en parallèle de l’état du questionnaire **ou** de l’état de la restitution. Le handler exécute la vérification de migration, résout l’identité puis lit séance, liste de cas, membre et état de la copie. Après fin individuelle asynchrone, il peut reconstruire le bilan toutes les 5 s jusqu’à fin du groupe. |
| Professeur | Lancement 5 s si ouvert, enveloppe de séance 5 s si ouverte, analyse des choix 15 s si ouverte et visible. | Ces vues peuvent coexister. L’enveloppe reconstruit le rapport multi-cas. Les réponses définitives sont relues et agrégées lors d’une analyse des choix. |
| Projection | Enveloppe de séance 5 s jusqu’à la fin, projection du lancement 5 s tant qu’elle est visible. | Peut cumuler rapport de séance et projection de l’activité. Le polling de la projection du lancement reste actif sur un écran visible après fermeture/publication. |
| Présences et édition partagée | Registre ouvert et activité ouverte à 15 s, éditeur de PRC partagé et visible à 15 s. | Présences métier persistées, distinctes de Supabase Presence. Le chronomètre visuel à 1 s utilise un timer local. |

Sur une séance pilotée multi-cas avec une page visible par étudiant, les deux lectures d’état à 5 s représentent **120 appels HTTP/s en moyenne pour 300 étudiants**. Le chemin statique courant donne environ 4 requêtes SQL pour `/state` et 7 pour `/teaching-session` (dont garde de schéma et résolution d’identité), soit **660 instructions SQL/s** à la même cadence. Un lancement isolé piloté utilise un seul polling et représente environ 60 appels HTTP/s, avec environ 3 requêtes SQL par appel d’état. Ces moyennes excluent inscriptions, écritures, résultats, professeur, présence, chargements initiaux, changements d’onglet et reprises. Un départ groupé ou un rafraîchissement peut concentrer les appels sur une fraction de seconde. Les cadences de 5 s et 15 s peuvent à elles seules dépasser l’objectif de synchronisation p95 < 2 s.

### Volume de référence du polling étudiant

Hypothèse de dimensionnement illustrative : cinq minutes de polling actif par question, deux routes à 5 s, une page visible par étudiant et 14 séances identiques par mois. Formule : `120 × étudiants × questions × séances`. Les chiffres sont des appels HTTP de polling seulement. Au rythme de croisière, la charge SQL correspondante s’estime en multipliant par 5,5 instructions par appel en moyenne. Le scénario à 30 questions modélise un volume de travail, à répartir sur plusieurs séances si chaque question est un cas PRC. Realtime du code actuel : 0 connexion et 0 message dans ces neuf scénarios.

| Étudiants | Appels de polling/s | Appels/question | Appels/séance à 10 / 20 / 30 questions | Appels/mois à 10 / 20 / 30 questions |
| ---: | ---: | ---: | ---: | ---: |
| 100 | 40 | 12 000 | 120 000 / 240 000 / 360 000 | 1 680 000 / 3 360 000 / 5 040 000 |
| 300 | 120 | 36 000 | 360 000 / 720 000 / 1 080 000 | 5 040 000 / 10 080 000 / 15 120 000 |
| 500 | 200 | 60 000 | 600 000 / 1 200 000 / 1 800 000 | 8 400 000 / 16 800 000 / 25 200 000 |

La durée effective de présence au premier plan, les octets transférés, les taux de reprise et les tarifs réels feront l’objet de mesures et du modèle de phase 5. Les sources de cadence sont les composants cités ci-dessus, ainsi que [l’activité et la projection](../../artifacts/prc-pharmacie/src/features/Activity.tsx), [l’analyse enseignant](../../artifacts/prc-pharmacie/src/features/StudentChoiceAnalysis.tsx) et [les présences](../../artifacts/prc-pharmacie/src/features/Attendance.tsx).

## PostgreSQL, index et contrôle d’accès

| Surface | Structure et mécanismes observés |
| --- | --- |
| Comptes et sessions | `users`, `sessions`, `login_attempts`. Compte enseignant/admin, index unique `lower(username)`, clé de session sur empreinte et index d’expiration. Mot de passe scrypt, limitation persistante du login, cookies distincts enseignant et participant, HttpOnly et SameSite, Secure en production. Contrôle d’origine des mutations privées. Mots de passe temporaires chiffrés par le serveur pour la fonctionnalité administrative correspondante. |
| Contenu | `prcs`, `prc_versions`, `prc_collaborators`, `references`. PK composée pour les versions, accès par propriétaire/collaborateur, index sur propriétaire et date ainsi que sur collaborateur. Cas, référence et barème associés au lancement préservent les versions historiques. |
| Activités et réponses | `launches`, `invitations`, `participants`, `responses`. Codes et jetons uniques, `participants(launch_id)`, index unique conditionnel de reprise, PK `responses(participant_id)` et index `responses(launch_id,state)`. `launches(code)` a aussi un index explicite qui recouvre l’unicité du code. `participants(launch_id)` partage un préfixe avec `UNIQUE(launch_id,id)` et mérite une vérification d’usage avant toute décision. |
| Séances multi-cas | `teaching_sessions`, `teaching_session_cases`, `teaching_members`. Clés `(session_id,position)`, unicité du lancement dans une séance, de la reprise par séance et de `(teaching_member_id,launch_id)` quand renseigné. Position individuelle en asynchrone. La migration 007 fournit également tables et index de présences. Les vues de présence automatique actuelles lisent les inscriptions persistées du groupe. |
| Autorisation | Fonctions SQL internes `can_access_prc`, `can_manage_launch`, `can_manage_teaching_session`, appelées via le rôle SQL serveur. Requêtes métier paramétrées. Aucun RPC de navigateur ni politique RLS applicative dans les migrations 001–008. La frontière effective déclarée dans le dépôt est le schéma privé avec révocations à PUBLIC, anon et authenticated, et l’autorisation côté handler. Les réglages du projet Supabase, les privilèges réels, le rôle du pool et la publication Realtime restent à contrôler avant tout changement de transport. |

Les réponses JSON passent par `Cache-Control: no-store`. Préserver ce comportement pour les copies et restitutions privées. Les contenus figés publics ou réutilisés côté serveur peuvent être évalués séparément, avec une clé de version et le contrôle d’accès effectué avant lecture. Mesurer les octets et plans des requêtes chaudes avec des données fictives représentatives avant d’ajouter un index ou un cache. Les requêtes `SELECT *` et les gardes de compatibilité de schéma répétées sont des candidats à mesurer.

Sources. [Migrations versionnées](../../lib/prc-backend/migrations/) · [Authentification](../../lib/prc-backend/src/security.ts) · [Présences](../../lib/prc-backend/src/attendance.ts).

## Risques et éléments à préserver

| Priorité | Constat et impact | État de preuve |
| --- | --- | --- |
| P0 — Intégrité de soumission | Sauvegarde et soumission prennent un verrou exclusif sur le lancement commun. La transaction de soumission lit aussi la référence et calcule la note sous verrou. Les inscriptions multi-cas se sérialisent sur la séance et créent jusqu’à 42 lignes par nouveau membre à 20 cas (membre, participants, brouillons, cookie). Les files peuvent retarder les confirmations à l’arrivée et à la fermeture. | Sections critiques confirmées dans le code. Latences hébergées et files à mesurer. |
| P0 — Reprise et identité | Une soumission déjà enregistrée est relue sans deuxième écriture pour la même copie. En multi-cas, la réponse idempotente est actuellement construite avant la validation de l’identifiant de cas du POST, à partir du cas courant. Spécifier le résultat d’une requête retardée lors d’un changement de cas et vérifier qu’un accusé correspond toujours au cas demandé. La saisie locale sans accusé est exposée à un rafraîchissement. | Ordre des contrôles et état local observés. Comportement aux coupures et transitions à valider. |
| P0 — Confidentialité | Les vues étudiantes synchrones sont filtrées par rôle et révélation côté serveur. Les parcours experts et asynchrones ont des règles distinctes. Vérifier les schémas exposés, les droits effectifs et la matrice de visibilité, notamment les états historiques et l’articulation entre publication de cas et fin de séance asynchrone. Préserver l’isolation lors de toute évolution de la synchronisation. | Défenses constatées dans le dépôt. Configuration et couverture de toutes les variantes à confirmer sur une cible isolée. |
| P1 — Polling et saturation | Deux lectures périodiques étudiantes en multi-cas, comptage répété et lecture du snapshot, avec fan-out HTTP sur les retours de visibilité et les transitions. Les pools Node se multiplient avec les instances. | Fréquences et requêtes confirmées. Charge projetée sous hypothèses. |
| P1 — Dévoilement et bilan | Le snapshot de classe figé évite de relire toutes les copies pour certains agrégats après fermeture. Les corrections sont néanmoins reconstruites par destinataire. Après publication, la route d’histogramme relit les scores de toute l’activité par appel. Le rapport multi-cas relit tous les membres et copies, puis cherche une copie dans un tableau pour chaque couple membre/cas avant de filtrer la sortie. La projection et le bilan individuel peuvent répéter ce calcul. | Travail redondant visible dans `studentDiscussion`, `launchGradeDistribution` et `teachingReport`. Coûts à chiffrer. |
| P2 — Observabilité et maintenance | Les journaux classent les erreurs inattendues sans enregistrer leurs détails sensibles. La route `/api/healthz` indique que le handler répond avec sa configuration ; elle ne vérifie pas une lecture PostgreSQL. Taille de pool, crédits, métriques SQL, index redondants et nettoyage des sessions expirées restent à vérifier avec les opérateurs. | Code et migrations revus. Historique de métriques hébergées indisponible. |

À conserver comme base des phases suivantes :

- Accusé après commit, unicité de la copie, révision optimiste du brouillon, répétition identique sans réécriture et suivi d’une seule sauvegarde en vol côté navigateur. Le debounce d’autosauvegarde est de 650 ms, avec pause hors ligne et indication des conflits.
- Clé de reprise ou invitation, empreintes des jetons, cookies distincts, contrôle d’origine et autorisation côté serveur. En multi-cas, l’identité stable et le contrôle de position protègent la progression.
- Séparation présentation/ouverture/fermeture/discussion/publication, agrégat figé à la fermeture, notes historiques et copies de barème, correction asynchrone personnelle et projections sans réponses ni notes individuelles.
- Polling hors arrière-plan désactivé, état de restitution interrogé séparément des résultats complets, et analyse détaillée chargée à la demande de l’enseignant. Préserver ces économies lors de la consolidation des routes.
- Fonction Netlify autonome, TLS vérifié, petit pool par instance et garde de prévisualisation. La garde repose sur le marquage du contexte de test et doit être complétée par la vérification de la cible configurée.

## Mesures déjà disponibles

Le [rapport historique versionné du 25 octobre 2026](../validation/local-load-results.json) consigne 300 participants achevés, 2 100 requêtes HTTP comptabilisées, 12 601 requêtes SQL rapportées et deux connexions occupées au maximum. Soumission p50 **432 ms**, p95 **508 ms**, p99 **513 ms** (arrondis). Aucune perte, aucun doublon, aucun score manquant et aucune erreur dans cette campagne. Le fichier historique comptabilise sept étapes HTTP par participant et ne liste pas de série distincte de reprise d’inscription. Le script actuel contient aussi cette étape et doit être rejoué pour une comparaison rigoureuse.

La campagne historique utilise un lancement unique, PostgreSQL local jetable et un handler en mémoire. Elle ne couvre ni le navigateur et le dévoilement collectif, ni la séance multi-cas complète, ni la latence Internet/TLS, Netlify à froid, le pooler distant ou les instances concurrentes. Le runner local est plafonné à 300 participants concurrents. La validation de capacité hébergée et le scénario à 500 restent ouverts. [Runner local](../../scripts/run-local-checks.mjs) · [Pilote de charge existant](../../lib/prc-backend/src/tools/load.ts) · [Tests intégrés](../../lib/prc-backend/src/workflow.integration.test.ts).

## Suite de l’audit

Ce document décrit le main de départ. Les changements du polling synchrone, du bilan final, des accusés et de la visibilité du panel expert sont consignés dans le [journal par phase](PROGRESS.md).
