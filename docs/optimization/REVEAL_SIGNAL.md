# Dévoilement par signal privé

Pendant la restitution synchrone, le navigateur obtient un ticket via sa session PRC. Un canal privé par lancement porte seulement l’événement `changed` et un identifiant opaque. La transaction du professeur inscrit le message avec `realtime.send` ; la réplication logique rend le changement visible après commit. Un rollback ne déclenche pas de dévoilement. Une répétition sans changement de phase ou de masque ne crée pas de signal. Le client relit sa restitution HTTP authentifiée à l’abonnement, puis sur signal. Les droits et masques sont recalculés côté serveur. Les histogrammes réutilisent les comptes communs du snapshot fermé ; les notes et copies personnelles restent calculées par appel.

En ligne et au premier plan, le filet de secours relit les résultats toutes les 30 secondes. Le contrôle multi-cas reste actif à fréquence réduite pour détecter un changement de cas. Chaque identifiant reçu est dédupliqué et les lectures concurrentes sont regroupées. Au retour de connexion ou au premier plan, la page se réabonne et se resynchronise. À défaut de configuration ou de connexion au canal, la cadence HTTP antérieure reprend. La projection et le questionnaire gardent leurs mécanismes existants.

## Configuration facultative

La migration SQL versionnée dans `lib/prc-backend/optional-migrations/001_private_reveal.sql` est distincte des migrations ordinaires PostgreSQL. Elle installe deux triggers et un rôle sans login autorisé à lire uniquement son canal. Les navigateurs ne reçoivent aucun droit INSERT. Pour un projet Supabase dédié, désactiver les canaux publics, vérifier le rôle effectif de Realtime et faire relire ces règles avec les politiques déjà en place. Le rôle PostgreSQL de Realtime doit pouvoir prendre le rôle du lecteur. [Autorisation Realtime](https://supabase.com/docs/guides/realtime/authorization) · [Broadcast depuis la base](https://supabase.com/docs/guides/realtime/broadcast)

La fonction Netlify utilise quatre variables serveur : `PRC_REVEAL_URL` (origine HTTPS), `PRC_REVEAL_PUBLIC_KEY` (clé publiable), `PRC_REVEAL_KID` et `PRC_REVEAL_ES256_PEM` (clé privée P-256 dont la clé publique est approuvée par le vérificateur JWT du projet). Les clés de signature gérées et non exportables demandent une configuration de confiance appropriée. Aucun de ces paramètres ne prend le préfixe VITE. Le ticket expire en 120 secondes et son renouvellement revérifie le cookie et le lancement courant. Après révocation, un ancien ticket peut encore recevoir un indice de changement jusqu’à son expiration ; chaque lecture de données vérifie immédiatement la session PRC. Retirer la configuration serveur permet de reprendre le parcours HTTP. [Clés de signature](https://supabase.com/docs/guides/auth/signing-keys)

## Reproduction locale

Depuis la racine, utiliser Node 24, les dépendances pnpm verrouillées, Docker local et Chromium. Les scripts créent un réseau dédié et des conteneurs jetables avec ports publiés seulement sur 127.0.0.1. Une passerelle locale réécrit le préfixe WebSocket normalement traité par Kong. Les comptes, données et clés de test sont générés localement.

```sh
bash scripts/reveal-local/start.sh
source "$(cat .local-reveal-fixture-path)/env"
(cd lib/prc-backend && node --import tsx ../../artifacts/prc-pharmacie/e2e/support/reveal-load.ts)
(cd lib/prc-backend && node --import tsx ../../artifacts/prc-pharmacie/e2e/support/reveal-browser.ts)
bash scripts/reveal-local/stop.sh
```

Le pilote de charge utilise 300 sessions HTTP et 300 abonnements Realtime réels. Il mesure le temps qui sépare le commit PostgreSQL de la réception du JSON autorisé. Le scénario de perte ignore volontairement le signal de publication puis échelonne les échéances du filet de secours sur 30 secondes. Le scénario Chromium utilise un clic professeur et vérifie le graphique dans un second contexte navigateur. La campagne locale simule le comportement du réseau dégradé ; le service Realtime et le moteur PostgreSQL sont réels.

## Coûts et quotas

Un Broadcast reçu sur 300 onglets représente 301 messages facturables et 300 connexions simultanées. À un dévoilement par question, 20 questions et 14 séances, cela représente 84 280 messages. Ajouter séparément chaque correction, publication et transition ainsi que les autres onglets et projets. Le plan Free inclut 2 millions de messages et 200 connexions de pointe, Pro 5 millions et 500. Sur Pro, les dépassements sont facturés par tranches de 1 million de messages (2,50 USD) et de 1 000 connexions de pointe (10 USD). Les limites techniques publiées de Pro sont de 10 000 connexions et 2 500 adhésions ou messages par seconde ; la configuration effective du projet peut les restreindre. [Prix](https://supabase.com/docs/guides/realtime/pricing) · [Décompte des messages](https://supabase.com/docs/guides/platform/manage-your-usage/realtime-messages) · [Limites techniques](https://supabase.com/docs/guides/realtime/limits)

Pendant une minute d’attente stable sur 300 onglets, l’ancien contrôle à 5 secondes représente environ 3 600 lectures. En multi-cas connecté, deux contrôles à 30 secondes en représentent environ 1 200, auxquels s’ajoutent les renouvellements de tickets (environ 200 par minute) et les lectures liées aux changements. Cette estimation s’applique aux périodes d’attente devant la restitution. Le coût réel dépend du temps passé à cet écran et des métriques hébergées.

Les prix et limites ont été consultés le 10 décembre 2026. L’essai utilise PostgreSQL 17 et Realtime v2.78.5 dans Docker, avec des tickets ES256 émis par le serveur PRC. La clé de vérification locale est injectée au démarrage de Realtime. L’activation du projet Supabase hébergé, sa configuration de confiance et les démarrages à froid Netlify restent à vérifier séparément.

## Résultats locaux à 300 étudiants

| Commit → JSON autorisé | p50 | p95 | p99 |
|---|---:|---:|---:|
| Signal reçu, essai dédié | 0,803 s | 0,900 s | 0,918 s |
| Signal reçu, vérifications TypeScript et PostgreSQL concurrentes sur la machine | 1,835 s | 2,036 s | 2,049 s |
| Signal volontairement ignoré, filet à 30 s, essai dédié | 14,914 s | 28,435 s | 29,613 s |

Pour chaque essai, un signal distinct a provoqué 300 réceptions et 300 lectures autorisées du graphique. Les contrôles du total de classe, du score masqué, de l’accès inter-cas et du rollback ont réussi. Le gain par rapport au p95 HTTP local antérieur (4,742 s au dévoilement à 300) dépend de la charge du processus et de la disponibilité du canal. Le temps de secours est mesuré avec des échéances de contrôle réparties dans le cycle ; des onglets en arrière-plan ou hors ligne peuvent dépasser ce délai. [Essai dédié](measurements/reveal-300-dedicated.json) · [Essai concurrent](measurements/reveal-300-concurrent-checks.json) · [Référence avant changement](CHARGE.md)

Chromium a affiché le graphique au plus tard 81 ms après le commit observé, avec une seule lecture de restitution malgré la duplication de la trame. Aucune lecture d’état, de pulse ou de restitution dans la fenêtre de repos de 6,2 s. Une correction dont la trame a été supprimée a été affichée après 23.30 s. La publication survenue pendant une coupure a été retrouvée au retour en ligne. Une seule observation de rendu navigateur ne donne pas un p95 de rendu. [Mesure Chromium](measurements/reveal-chromium.json)
