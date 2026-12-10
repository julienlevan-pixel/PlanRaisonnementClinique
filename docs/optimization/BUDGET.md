# Budget pour 14 séances par mois

Tarifs publics en USD consultés le 10 décembre 2026. Un groupe correspond à un onglet visible par étudiant, cinq minutes par question. Une question est modélisée comme un cas. Les lignes à 30 représentent un volume pédagogique à répartir, le plafond actuel étant de 20 cas par séance. Une séparation physique ajoute un deuxième accès et ses frais fixes.

## Mesures locales et hypothèses de facturation

Le cycle stable en phase de réponse provient des fichiers **before-100.json** et **after-100.json**. Les octets de JSON sont ceux du corps avant compression. Les octets PostgreSQL sont ceux reçus du serveur sur le socket pendant les lectures du cycle. Les deux flux ont des destinations et une facturation distinctes. Les appels SQL directs ne consomment aucun message Realtime. [Données locales](measurements/)

Hypothèses pour les autres appels, à remplacer par une observation autorisée sur cible hébergée. Par étudiant, 12 appels additionnels par question pour les sauvegardes, changements d’état, soumission et restitution, plus huit appels par séance. Corps moyen 4 096 octets pour les 12 appels et enveloppe fixe de 500 000 octets par séance pour chargement et autres lectures. Sortie SQL estimée à 8 192 octets pour chaque appel additionnel. Pour les Functions, 1 GB et 100 ms facturées par appel modélisé, avant comme après. Le temps en file local sous rafale ne donne pas la durée de compute facturée. Le modèle impute aussi les appels fixes au compute par prudence. Régions, compression, en-têtes, mise en cache des actifs, durée réelle d’écriture et fréquence de sauvegarde peuvent déplacer le budget. Autres projets du compte, nouvelles mises en production, impôts, sauvegardes additionnelles et croissance du disque sont exclus.

Cycles mensuels = 14 × étudiants × questions × 60. Multiplier chaque cycle par le nombre de lectures et le volume mesurés, puis ajouter les hypothèses ci-dessus. Crédits Netlify = 2 par 10 000 requêtes + 20 par GB distribué + 10 par GB-heure de Functions. Un déploiement de production ajouterait 15 crédits. À 1 GB, chaque tranche additionnelle de 100 ms par million d’appels ajoute environ 278 crédits. [Barème Netlify](https://docs.netlify.com/manage/accounts-and-billing/billing/billing-for-credit-based-plans/billing-faq-for-credit-based-plans/)

## Matrice mensuelle

Netlify est chiffré en Pro de base à 20 USD pour 3 000 crédits, puis par packs entiers de 1 500 crédits à 10 USD, solde initial nul. Les paliers Pro et le report de crédits peuvent modifier le devis. Supabase suppose une organisation Pro dédiée à 25 USD avec un projet Micro couvert par le crédit compute, moins de 8 GB de disque et 250 GB de trafic sortant non mis en cache inclus. Au-delà, le calcul de dépassement utilise 0,09 USD/GB si la facturation du dépassement est autorisée. Un plafond de dépenses actif change le traitement du dépassement. [Plans Netlify](https://www.netlify.com/pricing/) · [Plans Supabase](https://supabase.com/pricing) · [Trafic sortant Supabase](https://supabase.com/kb/faqs/platform/egress-cost)

| Étudiants | Questions | Millions de requêtes après | GB Netlify après | GB SQL avant → après | Crédits Netlify avant → après | Netlify USD avant → après | Supabase USD avant → après |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 100 | 10 | 1.02 | 1.5 | 50.7 → 2.5 | 985 → 517 | 20 → 20 | 25.00 → 25.00 |
| 100 | 20 | 2.03 | 2.3 | 101.3 → 4.8 | 1,952 → 1,014 | 20 → 20 | 25.00 → 25.00 |
| 100 | 30 | 3.04 | 3.1 | 152.0 → 7.2 | 2,918 → 1,511 | 20 → 20 | 25.00 → 25.00 |
| 300 | 10 | 3.06 | 4.5 | 152.2 → 7.4 | 2,956 → 1,550 | 20 → 20 | 25.00 → 25.00 |
| 300 | 20 | 6.08 | 6.8 | 304.0 → 14.5 | 5,855 → 3,042 | 40 → 30 | 29.86 → 25.00 |
| 300 | 30 | 9.11 | 9.2 | 455.9 → 21.7 | 8,753 → 4,534 | 60 → 40 | 43.53 → 25.00 |
| 500 | 10 | 5.10 | 7.4 | 253.6 → 12.4 | 4,927 → 2,583 | 40 → 20 | 25.32 → 25.00 |
| 500 | 20 | 10.14 | 11.3 | 506.7 → 24.2 | 9,758 → 5,070 | 70 → 40 | 48.10 → 25.00 |
| 500 | 30 | 15.18 | 15.3 | 759.8 → 36.1 | 14,588 → 7,556 | 100 → 60 | 70.89 → 25.00 |

## Décision et préparation d’un cours

Pour une équipe pédagogique de 300 étudiants, budgéter Netlify Pro avec le volume de crédits de la ligne pertinente et Supabase Pro avec un Micro comme point de départ. Une instance Micro annonce 200 clients pooler pour 60 connexions directes. Le navigateur utilise Netlify, chaque instance Node peut ouvrir deux connexions clientes. La simultanéité effective des instances, le temps d’attente du pool et la région déterminent la taille utile. Small est d’environ 15 USD de compute mensuel contre 10 pour Micro, soit environ 5 USD de plus à crédit constant. Un changement de taille nécessite une mesure ciblée. [Compute et limites Supabase](https://supabase.com/docs/guides/platform/compute-and-disk)

- Vérifier le type de contrat Netlify (legacy ou crédits), le solde partagé et le budget restant. Déclencher une alerte à 75 % du budget mensuel, puis à 90 %. Avant le cours, réserver la consommation prévue pour cette séance plus 30 %.
- Vérifier région, version déployée, migrations, sauvegarde utilisable, rôles privés, connexion au pooler transactionnel, plafond de clients, disque et trafic disponibles. Examiner à 70 % d’occupation du pool ou du disque et à 80 % du quota de trafic. Ne déduire aucun de ces réglages du test local.
- En répétition isolée, contrôler un accusé après coupure, le changement de cas, le résultat privé et la projection avant/après dévoilement. Conserver une alerte dès la première perte, copie en double ou divulgation. Examiner un taux d’erreur supérieur à 1 % sur une minute et des p95 d’accusé ≥1 s ou de dévoilement ≥2 s. La cadence retenue dépasse déjà ce dernier seuil.
- Prévoir du temps entre dévoilement et commentaire. En cas d’accusé absent, reprendre dans le même navigateur et contrôler la copie avant une nouvelle tentative. Vérifier les comptes déposés et l’effectif avant le bilan.

### Sensibilité aux abonnements et au calendrier

Avec un seul membre d’équipe, Personal inclut 1 000 crédits à 9 USD par mois, puis 500 crédits pour 5 USD. Au scénario 300 × 10 après optimisation, 1 550 crédits donnent environ 19 USD en Personal contre 20 USD en Pro. À 300 × 20, 3 042 crédits donnent environ 34 USD en Personal contre 30 USD en Pro. Les deux estimations utilisent des packs entiers, sans solde antérieur. À 500 × 10, les 2 583 crédits prévus laissent 417 crédits de marge sur les 3 000 inclus. [Tarifs Netlify](https://www.netlify.com/pricing/)

Sur un projet Supabase dédié, un mois complet de Small correspond à environ 30 USD au total et Medium à environ 75 USD, contre 25 USD pour Micro, avant dépassements. Une augmentation temporaire se calcule au prorata des heures de compute. Chiffrer Small ou Medium si la mémoire, l’attente SQL ou les connexions restent saturées après optimisation. Les mesures à pool unique ne permettent pas de désigner la plus petite instance capable d’absorber un amphithéâtre hébergé. [Compute et disque](https://supabase.com/docs/guides/platform/compute-and-disk)

Pour 300 × 20, le mois à 14 séances est estimé à 55 USD, contre un plancher de 45 USD pour un mois sans séance si les deux abonnements restent actifs et les autres usages dans les quotas inclus. Trois mois sur ce profil et neuf mois sans séance représentent environ 570 USD par an, hors taxes, autres projets, dépassements et éventuels crédits reportés. Les corps SQL de référence proviennent d’une séance à deux cas. Sur l’ancienne route qui charge tous les cas, augmenter leur nombre ou la taille des énoncés peut majorer fortement l’ancien budget de trafic.
