# Suivi du projet d’optimisation

Dernière mise à jour : 10 décembre 2026. Phases 2 à 5 autorisées le 10 décembre 2026. Les validations ci-dessous concernent la cible locale.

| Phase | État | Résultat ou étape d’entrée |
| --- | --- | --- |
| 1 — Audit | Terminée | Inventaire, constats priorisés, éléments à préserver, première projection du polling et limites de preuve. |
| 2 — Communications | Réalisée | Réduction des lectures périodiques et des octets, mesurée en collecte synchrone. |
| 3 — Fiabilité, sécurité et base | Réalisée | Accusés par cas et révision, reprise tardive et contrôles sur comptes fictifs. |
| 4 — Charge | Réalisée localement | Six campagnes sur PostgreSQL et parcours Chromium. Voir les seuils manqués ci-dessous. |
| 5 — Infrastructure et surveillance | Réalisée | Neuf scénarios mensuels avec hypothèses, alertes et checklist. |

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


## Phase 4 réalisée localement

Les six campagnes de comparaison ont complété les deux cas. À 100, 300 et 500 étudiants, chaque copie attendue existe une seule fois et le score individuel vérifié est exact. À 500, le p95 du bilan final passe de 6,991 s à 0,658 s après mutualisation du calcul concurrent et indexation en mémoire des copies. Les bilans personnels restent distincts. Un premier essai avec concurrence du navigateur sur la même machine avait produit des erreurs 500 avant ce changement.

L’accusé p95 après changement atteint 0,324 s à 100, 0,739 s à 300 et 1,153 s à 500. Dévoilement p95 compris entre 4,709 et 4,748 s pour un client suivant le polling de 5 s. La cible de synchronisation est manquée aux trois effectifs. À 500 le pic d’accusés dépasse également la cible. Le test de charge utilise un handler en processus et une base jetable, le navigateur utilise des services loopback. [Méthode et résultats détaillés](CHARGE.md)

La vérification finale de visibilité a également identifié l’ancien tableau expert mis à jour pendant la collecte. Le serveur réserve maintenant les résultats en direct au professeur. Le paneliste conserve sa réponse personnelle et retrouve la comparaison figée après fermeture. L’intégration vérifie le refus d’agrégats avant fermeture pour deux experts, la restriction de l’histogramme étudiant jusqu’au dévoilement et l’isolation concurrente des deux bilans personnels et de la projection.

Contre-épreuve HTTP sur loopback terminée aux trois tailles, avant et après. À 500, accusé p95 de 1,399 s, dévoilement de 4,748 s et bilan de 0,910 s après optimisation. Les séances de 10 et 20 cas à 100 étudiants ont confirmé les 1 000 et 2 000 copies attendues. Les huit campagnes HTTP ont rendu zéro erreur, perte ou doublon. Le dernier passage PostgreSQL couvre 36 tests réussis, dont fermeture concurrente et double accusé. Chromium a réussi 39 tests ciblés et un parcours complet avec PostgreSQL. TypeScript a réussi. Les tests unitaires ont réussi 26 contrôles, la suite PostgreSQL conditionnelle a été exécutée séparément.


## Phase 5 réalisée

À 300 étudiants, 20 questions et 14 séances par mois, l’estimation après optimisation est de 30 USD pour Netlify Pro et 25 USD pour Supabase Pro avec un projet Micro. Le modèle utilise le trafic local en collecte et une hypothèse de compute et de lectures additionnelles. Les mesures de dévoilement imposent de conserver une marge de plusieurs secondes pendant le cours. La taille de l’instance et le coût facturé restent à confirmer sur infrastructure hébergée. [Matrice, sources officielles et checklist](BUDGET.md)

## Signal de dévoilement après les phases 2–5

Branche locale dédiée à partir de 32bcaae. Broadcast privé optionnel et lecture HTTP autorisée. Deux essais à 300 abonnements sur un serveur Realtime réel en local, p95 0,900 s en essai dédié et 2,036 s avec charge concurrente ; p95 28,435 s lorsque le client ignore le signal. Le parcours Chromium exerce le clic professeur, le doublon, la perte de trame et la reconnexion. Le parcours Chromium avec PostgreSQL sans configuration cloud réussit aussi, ainsi que les vérifications TypeScript, les 36 tests PostgreSQL et les 26 tests unitaires. [Procédure, limites, coûts et mesures](REVEAL_SIGNAL.md)
