# Charge locale de la séance multi-cas

Séances synthétiques de deux cas complets et vingt observations par cas. Les groupes de 100, 300 et 500 élèves démarrent chaque étape ensemble. La séquence inclut inscription, ouverture par l’enseignant, polling stable, sauvegarde, pic de soumission, reconnexion dans une nouvelle session avec le même identifiant de reprise, nouvel envoi de la soumission, vérification de l’analyse professeur, fermeture, dévoilement, publication, cas suivant et bilan de classe. Les contrôles comparent le nombre de copies uniques en base, les accusés, les effectifs de l’analyse, la visibilité du dévoilement et le score personnel attendu de 26. Un score ne doit pas apparaître pendant la comparaison avant publication.

PostgreSQL 17 sur socket Unix local, sans écoute TCP. Chaque exécution crée une base à nom aléatoire et la supprime ensuite. Le client de charge construit des objets HTTP Request/Response et traverse le handler applicatif réel avec cookies de test et SQL. Le test navigateur distinct utilise Chromium, Vite et l’adaptateur Netlify sur loopback. Un seul processus applicatif et un pool de deux connexions. Les six mesures de référence sont séquentielles, une répétition par cellule. Les quantiles décrivent les participants de cet essai. La variabilité entre cours, les démarrages à froid, le TLS Internet, la concurrence entre instances et le rendu sur appareil étudiant restent à mesurer.

## Latences en secondes

Chaque cellule présente p50 / p95 / p99. Accusé = début du POST jusqu’à réception et lecture de sa réponse après commit. Dévoilement = autorisation professeur acquittée jusqu’au JSON de comparaison reçu par le client. Les échéances de polling sont réparties régulièrement entre 0 et 5 secondes, sans bruit réseau. À chaque transition le client effectue aussi la lecture d’état nécessaire avant restitution. Reconnexion = réinscription avec la même clé. Les erreurs et échecs de bilan peuvent désigner le même appel.

| Étudiants | Version | Accusé | Dévoilement applicatif | Reconnexion | Bilan final | Erreurs HTTP / échecs bilan |
|---:|---|---|---|---|---|---:|
| 100 | before | 0.226/0.394/0.407 | 2.471/4.709/4.908 | 0.057/0.102/0.110 | 0.289/0.388/0.396 | 0 / 0 |
| 100 | after | 0.179/0.324/0.338 | 2.459/4.709/4.908 | 0.069/0.125/0.137 | 0.137/0.137/0.137 | 0 / 0 |
| 300 | before | 0.454/0.718/0.745 | 2.492/4.741/4.940 | 0.198/0.357/0.385 | 1.646/2.493/2.568 | 0 / 0 |
| 300 | after | 0.461/0.739/0.791 | 2.495/4.740/4.941 | 0.163/0.281/0.293 | 0.492/0.501/0.501 | 0 / 0 |
| 500 | before | 0.725/1.132/1.174 | 2.498/4.746/4.947 | 0.273/0.478/0.510 | 4.265/6.991/7.216 | 0 / 0 |
| 500 | after | 0.784/1.153/1.197 | 2.497/4.748/4.946 | 0.274/0.470/0.487 | 0.653/0.658/0.658 | 0 / 0 |

## Trafic de deux cycles stables en phase de réponse

Corps HTTP JSON non compressés et octets du protocole PostgreSQL reçus par le processus applicatif pendant les deux vagues. Les écritures, reprises et changements de phase sont exercés séparément. À charge stable la phase initiale et les relectures de transition ne sont pas comprises.

| Étudiants | Version | Appels | SQL | Octets HTTP | Octets PostgreSQL | Copies soumises | Pertes | Doublons |
|---:|---|---:|---:|---:|---:|---:|---:|---:|
| 100 | before | 400 | 2200 | 825980 | 11725992 | 200 | 0 | 0 |
| 100 | after | 200 | 600 | 22800 | 238580 | 200 | 0 | 0 |
| 300 | before | 1200 | 6600 | 2478380 | 35179880 | 600 | 0 | 0 |
| 300 | after | 600 | 1800 | 68400 | 716180 | 600 | 0 | 0 |
| 500 | before | 2000 | 11000 | 4130780 | 58629620 | 1000 | 0 | 0 |
| 500 | after | 1000 | 3000 | 114000 | 1193780 | 1000 | 0 | 0 |

## Navigateur et limites

Les 39 tests Playwright des trois suites de participation et de séance ont réussi. Les sept tests de séance couvrent l’enseignant, l’élève, le changement automatique de cas, le bilan et la projection avec API simulée. Un autre test utilise PostgreSQL et des contextes Chromium distincts pour administrateur, professeur, expert et étudiant. Lors de ses deux cas synchrones, le temps entre clic professeur et questionnaire visible était de 5,035 s et 3,907 s. Entre clic de publication et titre du résultat visible, 6,299 s et 5,986 s. Deux observations ne permettent pas d’estimer une distribution de rendu navigateur à 500. La cible de dévoilement p95 <2 s est manquée. Les quantiles applicatifs couvrent les trois tailles, sans simuler 500 moteurs Chromium. Les phases lobby, présentation et restitution ainsi que les transitions sont couvertes fonctionnellement, sans mesure individuelle de leur volume SQL.

À 500, un premier essai non isolé de la charge CPU du navigateur de test a produit des erreurs 500 lors des lectures simultanées du bilan de référence. La version modifiée indexe les copies par membre/cas pour le calcul et partage uniquement le calcul en cours d’un bilan terminé entre appelants du même processus. La projection des données nominatives ou privées est effectuée par appelant authentifié. Aucun résultat n’est conservé après résolution. Les mesures comparables ci-dessus ont été rejouées après la fermeture de Chromium. Les JSON incluent également les latences d’entrée, sauvegarde, polling, retry et lecture des résultats. [Données détaillées](measurements/)

## Rejouer

Utiliser Node 24, pnpm 10, PostgreSQL de test local et ses outils client, Chromium pour Playwright. Dans cet environnement, `source /workspace/.prc-pg/env.sh` puis `prc_pg_start` prépare le socket dédié. Ailleurs, configurer PRC_TEST_HOST, PRC_TEST_PORT, PRC_TEST_USER et éventuellement PRC_PG_BIN sur un cluster jetable exclusivement local. Le runner ignore les URL de production et refuse les adresses de base non locales. Installer les dépendances verrouillées avec pnpm dans chaque worktree.

Pour la comparaison historique, créer un worktree détaché à a90ebd3 et y copier scripts/run-local-checks.mjs, lib/prc-backend/src/test-support.ts et lib/prc-backend/src/tools/lesson-load.ts de la version finale. Depuis chaque worktree, exécuter les commandes suivantes, avec PRC_LOAD_COMPACT=0 pour la base historique et 1 pour la branche finale. Les rapports se trouvent dans lib/prc-backend/.local/lesson/. Garder le processus navigateur et les autres campagnes arrêtés pendant la mesure de charge.

```sh
for n in 100 300 500; do
  PRC_LOAD_USERS="$n" PRC_LOAD_PROFILE=lesson node scripts/run-local-checks.mjs load
done
node scripts/run-local-checks.mjs integration
PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium node scripts/run-local-checks.mjs browser
```

Exporter PRC_LOAD_COMPACT avant la boucle. Le test navigateur lance des services locaux et la compilation de l’adaptateur. Le suivi et la tarification du fournisseur sont traités dans le [budget](BUDGET.md).


## Contre-épreuve HTTP sur loopback

Le même pilote ouvre un serveur sur un port éphémère de 127.0.0.1. Les appels passent par la pile HTTP locale. Activer ce mode avec `PRC_LOAD_HTTP=1`. Pour une séance longue, ajouter `PRC_LOAD_CASES=10` ou `PRC_LOAD_CASES=20`. Chaque séance de cette série a été exécutée une fois. Le serveur applicatif et le générateur partagent une machine. Les colonnes de temps donnent les p50 / p95 / p99 en secondes.

| Étudiants | Cas | Version | Accusé | Dévoilement applicatif | Bilan final | Copies confirmées | Erreurs |
|---:|---:|---|---|---|---|---:|---:|
| 100 | 2 | avant | 0.191 / 0.276 / 0.285 | 2.461 / 4.709 / 4.908 | 0.360 / 0.476 / 0.483 | 200 | 0 |
| 300 | 2 | avant | 0.570 / 0.865 / 0.909 | 2.491 / 4.742 / 4.942 | 1.946 / 2.764 / 2.834 | 600 | 0 |
| 500 | 2 | avant | 0.818 / 1.276 / 1.406 | 2.504 / 4.748 / 4.954 | 4.727 / 7.608 / 7.861 | 1000 | 0 |
| 100 | 10 | après | 0.195 / 0.300 / 0.346 | 2.467 / 4.714 / 4.925 | 0.428 / 0.447 / 0.449 | 1000 | 0 |
| 100 | 20 | après | 0.178 / 0.273 / 0.294 | 2.462 / 4.731 / 4.918 | 0.598 / 0.600 / 0.600 | 2000 | 0 |
| 100 | 2 | après | 0.211 / 0.349 / 0.370 | 2.461 / 4.708 / 4.911 | 0.197 / 0.198 / 0.198 | 200 | 0 |
| 300 | 2 | après | 0.583 / 0.883 / 0.934 | 2.496 / 4.743 / 4.947 | 0.665 / 0.700 / 0.701 | 600 | 0 |
| 500 | 2 | après | 0.977 / 1.399 / 1.442 | 2.502 / 4.748 / 4.951 | 0.905 / 0.910 / 0.911 | 1000 | 0 |
