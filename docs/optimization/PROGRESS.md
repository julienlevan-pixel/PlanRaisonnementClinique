# Suivi du projet d’optimisation

Dernière mise à jour : 10 décembre 2026. Phase 1 terminée sur le périmètre statique. Phase 2 en attente d’autorisation explicite.

| Phase | État | Résultat ou étape d’entrée |
| --- | --- | --- |
| 1 — Audit | Terminée | Inventaire, constats priorisés, éléments à préserver, première projection du polling et limites de preuve. |
| 2 — Communications | En attente d’autorisation | Relever la ligne de base sur une cible isolée et évaluer la consolidation du polling. |
| 3 — Fiabilité, sécurité et base | À venir | Vérifier la reprise, les autorisations et les coûts SQL après validation de la phase 2. |
| 4 — Charge | À venir | Identifier la cible de test et réutiliser les scripts existants pour la comparaison. |
| 5 — Infrastructure et surveillance | À venir | Vérifier tarifs et paramètres effectifs, puis consolider coûts, capacité, alertes et pull request. |

## Journal des décisions

| Date | Décision | Justification |
| --- | --- | --- |
| 2026-12-10 | Auditer `a90ebd3` à partir du checkout `ee6c6c5` et du diff GitHub. Dédier la branche `docs/optimization-phase-1` à la documentation. | Main contient des changements interface/tests au-delà du checkout, contrôlés par le connecteur GitHub. Les configurations et révisions déployées ne sont pas déduites du dépôt. |
| 2026-12-10 | Prendre l’API HTTP et PostgreSQL comme architecture de référence. | Le code s’appuie sur du polling, des cookies PRC et un schéma PostgreSQL privé. Les coûts Realtime actuels du code sont nuls. |
| 2026-12-10 | Conserver comme invariants le commit avant accusé, la copie unique, les états pédagogiques et les snapshots des cas/barèmes. | Ces mécanismes protègent la soumission, la confidentialité et l’historique. Les optimisations du transport doivent les préserver. |
| 2026-12-10 | Comparer d’abord un état HTTP allégé à un éventuel Broadcast privé. | Les deux lectures périodiques et leurs lectures SQL associées sont avérées en multi-cas. Le choix d’un transport dépend de la latence mesurée, des droits et des coûts. |
| 2026-12-10 | Distinguer les chiffres historiques locaux des hypothèses de dimensionnement. | Le rapport local couvre un seul lancement et un seul pool. Aucune mesure hébergée, connexion à la base distante, campagne de charge, migration ou déploiement de production pendant cette phase. |

## Points à résoudre

| Point | Preuve attendue | Phase |
| --- | --- | --- |
| Cible de test isolée | URL, projet PostgreSQL distinct, réglages de déploiement, jeux synthétiques et périmètre confirmé. | 2/4 |
| Production effective | Révision déployée, migrations présentes, régions, mode et plafond du pooler, rôle d’exécution, schémas exposés et ACL réels. Relever la configuration avec un accès en lecture autorisé et garder les secrets hors dépôt. | 2/3 |
| Fréquence et poids des appels | Mesures par rôle, cas, retour au premier plan et changement de phase, plus tailles HTTP et PostgreSQL. | 2 |
| Accusé incertain au changement de cas | Décision sur le contrat de reprise et vérification des résultats par révision et identifiant de cas. | 3 |
| Charge d’entrée et dévoilement | Mesure de contention des verrous, travail du bilan et agrégats répétés par destinataire. | 3/4 |
| Nombre réel de questions | Préciser si une question correspond à un cas PRC et la durée active moyenne. La limite actuelle est de 20 cas dans une séance. | 4/5 |
| Transport et quotas | Établir si la cible de synchronisation < 2 s est atteignable avec le polling optimisé. Vérifier quotas, crédits, plans par compte et coût avec la documentation actuelle. | 2/5 |
| Capacité à 300 et marge à 500 | Mesurer sur la cible de test avec la campagne A–G et collecter métriques, erreurs et invariants de sécurité. | 4 |

Livrables de cette phase. [Plan directeur](MASTER_PLAN.md) · [Audit](ARCHITECTURE_AUDIT.md) · [Feuille de route](ROADMAP.md).

## Phase 2 réalisée localement

Main vérifié par ls-remote à a90ebd3, plan importé de 264c6dc dans un worktree distinct. Les phases 2–5 sont autorisées. Lecture conditionnelle par signature toutes les 5 secondes dans la séance synchrone. Les changements déclenchent les lectures métier existantes. La signature porte sur l’état public de séance, les révélations, la révision de la copie propre et l’effectif du lobby. Aucun canal Realtime. La simple suppression du polling de contexte aurait perdu les transitions après publication du cas. À 100 étudiants et deux cas, pendant deux cycles stables en réponse, 400 → 200 appels, 2 200 → 600 instructions SQL, 825 980 → 22 800 octets JSON, hors en-têtes. Les transitions ajoutent des lectures. Le polling à 5 secondes conserve un délai de détection potentiellement supérieur à 2 secondes.

## Phase 3 réalisée localement

L’accusé inclut le lancement et la révision définitive. Un retry avec révision attendue peut retrouver la copie déjà soumise d’un ancien cas du même membre. Une copie absente ou une révision différente donne un conflit. Le navigateur vérifie l’accusé avant navigation. Le test PostgreSQL de séance ordonnée couvre le retry tardif, le refus pour un autre membre et la signature minimale. Les tests existants couvrent publication, histogrammes, autorisations professeur et projection. Aucune migration ou modification d’index.
