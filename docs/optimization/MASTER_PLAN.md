# Plan directeur d’optimisation de PRC

PRC est une application universitaire de raisonnement clinique. Elle doit accueillir jusqu’à 300 étudiants dans une même activité synchrone, rester disponible toute l’année et absorber environ trois mois d’usage intensif. Les décisions suivent cet ordre : fiabilité des réponses, sécurité et intégrité, stabilité à 300, fluidité pédagogique, maîtrise des coûts, maintenabilité.

## Règles de travail

- Travailler dans une branche dédiée. Mettre à jour l’audit, la feuille de route et le journal selon les conclusions de chaque phase. Julien a autorisé les phases 2 à 5 en continu avec un point de validation local par phase.
- Phase 1 limitée à l’analyse et aux quatre documents de ce dossier. Les phases autorisées ultérieurement peuvent modifier le code et livrer des migrations versionnées, compatibles avec les cas, corrigés et copies existants.
- Toute campagne de charge utilise un site et une base de test isolés, avec des comptes, des groupes et des réponses fictifs. Traiter séparément les mesures locales, les mesures hébergées et les hypothèses. Toute charge de production demande une autorisation explicite.
- Réserver les déploiements de production, migrations destructives, changements d’abonnement et dépenses à une autorisation explicite. Prévoir des migrations additives, une sauvegarde vérifiée et un retour au code précédent compatible avec le schéma avant une mise en production autorisée.

## Contrat pédagogique et de données

1. L’enseignant pilote la salle d’attente, la présentation, l’ouverture et la fermeture de la collecte.
2. PostgreSQL enregistre le brouillon et confirme la soumission après validation et commit. Les reprises et doubles clics doivent retrouver la même copie. Les révisions volontaires de brouillon restent possibles pendant la collecte et les conflits entre onglets restent visibles.
3. Pendant la collecte, seuls les enseignants autorisés accèdent aux résultats de classe. Les étudiants voient leur propre état et les informations d’animation nécessaires.
4. Après une action explicite de l’enseignant, les étudiants reçoivent les données agrégées et les éléments de correction autorisés pour l’étape courante. La publication de la note personnelle reste distincte. Le backend décide de la visibilité à chaque lecture.
5. À la reprise, au rafraîchissement ou à l’arrivée tardive, l’application retrouve le cas actif, sa phase et la copie autorisée. Le mode asynchrone conserve la correction personnelle après soumission, les panels experts gardent leurs règles et les versions historiques gardent leur pointage.

## Phases et conditions de sortie

| Phase | Travail | Conditions de sortie |
| --- | --- | --- |
| 1 — Architecture | Cartographier les routes et flux, l’authentification, les contrôles d’accès et le schéma. Inventorier polling, écritures, agrégats, index, Serverless et mécanismes à préserver. | Audit traçable au commit, risques et inconnues explicites, quatre documents publiés sur une branche dédiée. |
| 2 — Synchronisation | Mesurer l’activité de départ, simplifier les lectures d’état, contrôler le cycle de vie et limiter les rafraîchissements des graphiques. Comparer polling optimisé et essai Broadcast privé si nécessaire. En cas de push, segmenter enseignant et étudiants par séance, réduire les messages à l’état/version utile, puis réconcilier avec l’API après reconnexion. | Démonstration sur test du déroulement complet, compte de lectures et messages avant/après, contrôle d’accès avant dévoilement, documentation mise à jour. |
| 3 — Fiabilité, sécurité et SQL | Valider les invariants de soumission, concurrence et reprise. Vérifier les droits SQL, la Data API, les sessions et la visibilité par étape. Mesurer la contention, les plans SQL, les lectures et l’intérêt de figer les agrégats réutilisables. Corriger par petites étapes compatibles avec l’historique. | Vérifications d’autorisation et d’intégrité, preuve des gains SQL retenus, migrations versionnées si utiles et procédure de retour. |
| 4 — Charge | Réutiliser le banc PostgreSQL local pour les régressions. Ajouter un pilote HTTP multi-utilisateur et des contrôles navigateur représentatifs sur un environnement isolé. Instrumenter WebSocket uniquement si le transport retenu l’utilise. | Scripts, jeu fictif, configuration et reproduction documentés. Résultats bruts et synthèse pour A–G si la cible existe. Si elle manque, livrer les scripts et les étapes, avec les scénarios distants indiqués comme non exécutés. |
| 5 — Infrastructure et surveillance | Vérifier les références officielles et les conditions des comptes. Recommander le plan Netlify et la taille Supabase les moins chers à capacité suffisante. Chiffrer les scénarios, définir les seuils de montée en gamme, la surveillance et la checklist de séance. | Hypothèses datées, limites techniques et quotas de facturation distincts, coûts mensuels standard/intensif, comparaison avant/après et pull request finale. |

## Campagne de charge à préparer en phase 4

| Scénario | Parcours à reproduire |
| --- | --- |
| A — 100 étudiants | Arrivée, salle d’attente, réponses et professeur actif. |
| B — 300 étudiants | Une même séance et des copies indépendantes, avec l’enseignant et la projection. |
| C — 500 étudiants | Même parcours, avec mesure de la marge et des limites. |
| D — Pic à 300 | Soumissions dans une fenêtre de quelques secondes, retries, doubles clics et fermeture concurrente. |
| E — Dévoilement à 300 | Comparaison puis correction progressive, graphique visible après action autorisée, notes individuelles au moment prévu. |
| F — Reconnexion | Coupure temporaire d’une fraction documentée du groupe, reprise, rafraîchissement, arrivée tardive et plusieurs onglets, avec changement d’état pendant la coupure. |
| G — Séance complète | Cas successifs, dévoilements, avancement et bilan. Tester 10 et 20 cas. Si 30 questions signifient 30 cas, enchaîner deux séances compatibles avec la limite actuelle et le signaler dans les chiffres. |

Mesurer p50/p95/p99 par étape, taux d’erreurs et limites de débit, soumission confirmée → affichage enseignant, dévoilement → réception et rendu étudiant, réponses perdues ou dupliquées, déconnexions et reconnexions, volume d’appels, de messages, de données et consommation des ressources serveur. Rapprocher les réponses confirmées du contenu PostgreSQL et des graphiques. Cibles initiales : soumission < 1 s au p95, synchronisation et dévoilement < 2 s au p95, zéro perte confirmée, doublon non autorisé ou divulgation prématurée.

## Consommation, infrastructure et exploitation

- Matrice à produire pour 100, 300 et 500 étudiants, 10, 20 et 30 questions par séance, 14 séances pour chaque scénario mensuel. Compter connexions Realtime, messages par question/séance/mois, débit de pointe, appels HTTP, lectures et écritures SQL, octets Supabase et Netlify, crédits Netlify. Mesurer les files, la mémoire et le calcul où disponibles. Expliciter rôle des onglets, phases, reconnexions, cache et durée des questions.
- Comparer Netlify Personal / Pro et Supabase Pro avec Micro / Small / Medium, pour un projet PRC dédié. Inclure les coûts fixes, dépassements éventuels et conditions de changement temporaire. Comparer les périodes normale et intensive selon des hypothèses d’usage explicites. La recommandation doit être étayée par les mesures sur la cible.
- Utiliser d’abord les métriques et journaux Netlify/Supabase. Surveiller disponibilité HTTP et parcours synthétique, erreurs de soumission, latences, saturation du pool et de PostgreSQL, quotas, crédits, connexions et messages si Realtime est adopté. Préparer une checklist courte avant les séances (URL et rôle test, essai fictif de bout en bout, capacité et crédits disponibles, état des alertes, personne et procédure de repli).
- Références à vérifier et dater en phase 5, avec les tableaux de bord effectifs pour le plan et les achats. [Tarification Supabase](https://supabase.com/pricing) · [Limites Realtime](https://supabase.com/docs/guides/realtime/limits) · [Compute et disque](https://supabase.com/docs/guides/platform/compute-and-disk) · [Tarification Netlify](https://www.netlify.com/pricing/) · [Plans à crédits Netlify](https://docs.netlify.com/manage/accounts-and-billing/billing/credit-based-plans/).

La livraison finale regroupera l’architecture initiale et cible, les constats priorisés, les corrections et migrations, les consommations avant/après, les scripts et résultats reproductibles, les limites, les abonnements et coûts, la surveillance et la pull request.
