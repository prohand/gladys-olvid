# Olvid pour Gladys Assistant

Cette intégration ajoute [Olvid](https://olvid.io) comme canal de discussion
dans Gladys, exactement comme l'intégration Telegram : vous posez une question
à votre maison depuis Olvid, Gladys répond dans la conversation, et vos scènes
peuvent vous envoyer des notifications par ce même canal — le tout chiffré de
bout en bout, sans annuaire d'entreprise, avec un **profil Olvid particulier**.

## Comment ça marche

Olvid n'a pas d'API bot dans le cloud : il n'existe pas d'équivalent du
« BotFather » de Telegram. Un bot Olvid est constitué de deux moitiés :

- le **démon Olvid** (`olvid/bot-daemon`) : une application Olvid complète, qui
  embarque le moteur cryptographique et héberge votre profil. Elle expose une
  API gRPC ;
- le **bot** : cette intégration. Elle pilote le démon, relaie les messages
  vers Gladys et renvoie les réponses.

**Gladys fait tourner le démon pour vous** : il est déclaré dans le manifeste de
l'intégration, donc le superviseur de Gladys le lance dans son propre conteneur,
sur le réseau privé de l'intégration. Vous n'avez ni fichier `docker-compose` à
écrire, ni ligne de commande à taper, ni clé à recopier.

Vos messages ne transitent par aucun service tiers ajouté : le démon est un
client Olvid comme votre téléphone, et son API gRPC n'est publiée sur aucun
port — seule l'intégration peut lui parler.

## 1. Installer l'intégration

L'intégration nécessite **Gladys 5.3.0 ou plus récent**.

Installez l'intégration Olvid depuis le magasin de Gladys. L'écran
d'installation vous indique ce qu'elle va lancer en plus d'elle-même
(`olvid/bot-daemon`, sa limite mémoire, et le fait qu'aucun port n'est publié) :
c'est le contrat que vous acceptez.

Au premier démarrage, sans rien remplir, l'intégration :

1. génère la clé admin du démon (vous ne la voyez ni ne la saisissez jamais) et
   démarre le conteneur du démon ;
2. crée un profil Olvid particulier, puisque le démon est vide ;
3. se crée sa propre clé client, limitée à ce profil (la clé admin ne sert qu'à
   ça) ;
4. active l'acceptation automatique des invitations reçues ;
5. règle la conservation des messages : le démon supprime les messages de plus
   de 30 jours (champ **Conservation des messages**, 0 garde tout).

Le démarrage du démon prend quelques dizaines de secondes la première fois
(téléchargement de l'image comprise) : le statut de l'intégration passe de
« Démarrage du démon Olvid… » à connecté tout seul. Cliquez sur **Tester la
connexion** pour le vérifier : Gladys répond avec la version du démon et le nom
du profil.

Vous pouvez ensuite ajuster, si vous le souhaitez :

| Champ        | Valeur                                               |
| ------------ | ---------------------------------------------------- |
| Prénom / nom | le nom affiché à vos contacts (« Gladys Assistant ») |

Un changement de nom est appliqué tout de suite au profil Olvid : vos contacts
voient le nouveau.

Pour donner une **photo de profil** à Gladys, utilisez le bouton **Changer la
photo du profil** : collez l'adresse (`https://…`) d'une image JPEG ou PNG de
5 Mo au plus. Gladys la télécharge et la pose sur son profil Olvid. Laissez
l'adresse vide pour retirer la photo.

Avec le démon géré par Gladys, le profil reçoit le **logo de Gladys** comme
photo au premier démarrage, s'il n'en a pas encore. Une seule fois : une photo
que vous retirez ne revient pas. Votre propre démon n'est jamais touché.

La dernière section de la page, **Uniquement pour mon propre démon**, reste vide
quand Gladys gère le démon.

> Votre **identité Olvid** (profil, contacts, messages) vit dans le volume du
> conteneur du démon, géré par Gladys avec les données de l'intégration.
> Désinstaller l'intégration détruit ce profil : vos contacts devront vous
> réinviter. Pensez-y avant de désinstaller, et sauvegardez les données de votre
> Gladys comme d'habitude.

## 2. Ajouter Gladys à vos contacts Olvid

C'est le parcours normal d'un particulier sur Olvid : une invitation, puis un
code à 4 chiffres échangé entre les deux appareils. Olvid n'automatise jamais
cette étape — c'est elle qui garantit que vous parlez bien à votre maison.

1. cliquez sur **Afficher le lien d'invitation** : Gladys affiche un lien
   `https://invitation.olvid.io/…` ;
2. ouvrez ce lien sur le téléphone où est installé Olvid, et envoyez
   l'invitation ;
3. Gladys accepte l'invitation automatiquement (si vous avez désactivé cette
   option, cliquez sur **Accepter les invitations en attente**). Votre
   application affiche alors un code à 4 chiffres et en attend un autre ;
4. dans Gladys, cliquez sur **Invitations en cours** : le code à saisir dans
   Olvid y est affiché. Recopiez-le dans l'application ;
5. saisissez le code affiché par Olvid dans l'action **Valider une invitation**
   de Gladys.

Une fois l'échange terminé, « Gladys Assistant » apparaît dans vos contacts
Olvid.

## 3. Lier votre compte Olvid à votre utilisateur Gladys

Être en contact ne suffit pas : Gladys doit savoir **quel utilisateur** parle,
puisqu'un message reçu commande la maison avec ses droits.

1. dans Gladys, sur la page de l'intégration Olvid, cliquez sur
   **Lier mon compte** : un code court s'affiche (valable 15 minutes) ;
2. envoyez ce code à Gladys dans la discussion Olvid ;
3. Gladys répond « Compte lié à … ». C'est terminé.

Tant qu'un contact n'est pas lié, Gladys ne transmet rien à son cerveau : elle
répond simplement la marche à suivre. Un contact non lié a droit à **5 messages
par tranche de 15 minutes** : après un cinquième message sans code valide,
Gladys le signale, puis ignore cette discussion (aucune tentative de liaison,
aucune réponse) jusqu'à la fin des 15 minutes — quiconque détient le lien
d'invitation ne peut pas essayer des codes en boucle. Vous pouvez révoquer un
lien à tout moment depuis la même page.

Le bouton **Lister les contacts** montre chaque contact Olvid de Gladys et
l'utilisateur Gladys auquel il est lié (ou « non lié »). Il signale aussi un
lien resté vers un contact qui n'existe plus dans Olvid : révoquez-le.

### Mode contrôlé par l'administrateur

Pour décider vous-même qui peut parler à Gladys :

1. désactivez **Accepter automatiquement les invitations** : personne ne
   devient contact sans votre accord ;
2. activez **Ignorer les contacts non liés** : Gladys ne répond rien tant qu'un
   contact n'est pas lié (pas d'instructions, pas d'erreur) ;
3. quand quelqu'un invite Gladys, cliquez sur **Accepter les invitations en
   attente**, puis échangez le code à 4 chiffres ;
4. expliquez-lui de cliquer sur **Lier mon compte** dans Gladys et d'envoyer le
   code reçu : c'est la seule étape de son côté, une seule fois.

Le code de liaison reste nécessaire : c'est lui qui prouve que l'utilisateur
Gladys est d'accord pour qu'un contact Olvid parle en son nom.

## Utilisation

- posez vos questions en langage naturel : « quelle est la température du
  salon ? », « allume la lumière du bureau » ;
- les scènes qui envoient un message peuvent choisir le canal Olvid ;
- les images envoyées par Gladys (photo de caméra) arrivent en pièce jointe ;
- les réponses longues sont découpées en plusieurs messages ;
- les anciens messages sont supprimés par le démon après le délai du champ
  **Conservation des messages** (30 jours par défaut), pour la confidentialité
  et la place disque.

Les discussions **de groupe** sont volontairement ignorées : un message reçu
parle avec les droits de l'utilisateur lié, ce qui n'a de sens qu'en tête-à-tête.
Gladys peut en revanche **écrire** dans un groupe (voir plus bas).

## Commandes pour les scènes

Un message qui commence par **`!`** n'est pas envoyé à l'assistant : c'est une
**commande** qui lance vos scènes.

1. créez une scène avec le déclencheur **Commande Olvid reçue** (catégorie
   Intégrations) ;
2. dans le champ **Commande**, tapez le mot attendu, sans le `!` et en
   minuscules : `garage` ;
3. dans Olvid, envoyez `!garage ouvre`. Gladys répond « Commande « garage »
   transmise à vos scènes. ».

À savoir :

- le mot est mis en minuscules : `!Garage` et `!garage` sont la même commande ;
- un champ **Commande** vide accepte toutes les commandes ;
- la scène peut lire ces valeurs : la commande, le **texte après la commande**
  (`ouvre`), le nom du contact Olvid, le prénom et le sélecteur de
  l'utilisateur Gladys ;
- seuls les **comptes liés** peuvent envoyer des commandes. Le lien est vérifié
  auprès de Gladys à chaque commande : un lien révoqué coupe tout de suite
  l'accès ;
- une commande reçue **plus de 5 minutes** avant d'être traitée (Gladys ou
  l'intégration étaient arrêtées) n'est pas exécutée : ouvrir le garage une
  heure trop tard serait pire que ne rien faire. Gladys vous le signale ;
- le champ **Préfixe des commandes de scène** permet de choisir `!`, `/` ou
  `#`, ou de couper les commandes (« Pas de commandes ») : tous les messages
  vont alors à l'assistant.

### L'aide : `!aide`

Envoyez `!aide` (ou `!help`) : Gladys rappelle comment marchent les commandes
et liste celles du champ **Commandes affichées par « !aide »**. Gladys ne sait
pas lire vos scènes : tapez-y vous-même vos commandes, séparées par des
virgules, par exemple `garage ouvre, garage ferme, alarme on`. Le préfixe est
ajouté tout seul.

- seuls les comptes liés reçoivent l'aide ;
- `help`, `aide`, `hilfe` et `ayuda` affichent l'aide. Une scène qui attend un
  de ces mots est quand même lancée, sans message en plus.

Pour ne pas tout retaper : testez vos commandes depuis Olvid, puis cliquez sur
**Commandes récentes** dans l'écran de configuration. Gladys liste les commandes
transmises aux scènes depuis le démarrage de l'intégration, et donne la valeur
du champ toute prête : la liste actuelle plus les nouvelles. Retirez les fautes
de frappe avant de la coller : Gladys ne sait pas si une scène a répondu, elle
ne peut donc pas les trier pour vous.

## Écrire dans une discussion ou un groupe

L'action de scène **Envoyer dans une discussion Olvid** écrit un message dans
n'importe quelle discussion de Gladys : un contact Olvid (même sans compte
Gladys) ou un **groupe** (famille, annonces…).

1. pour un groupe, activez d'abord **Rejoindre les groupes Olvid** dans la
   configuration, puis invitez Gladys dans le groupe depuis votre application.
   Avec l'acceptation automatique désactivée, cliquez sur **Accepter les
   invitations en attente** ;
2. cliquez sur **Lister les discussions** : chaque discussion a un **code** de
   16 caractères, par exemple `Famille (groupe) — code: 3f9a2c1b7d4e8a01` ;
3. dans la scène, ajoutez l'action **Envoyer dans une discussion Olvid**,
   collez le code et écrivez le message (les variables de scène sont
   acceptées).

À savoir :

- le code ne change pas si le démon est restauré depuis une sauvegarde. On
  utilise un code et non le nom du groupe, car n'importe qui peut créer un
  groupe « Famille » ;
- Gladys **n'écoute pas** les groupes : ni question à l'assistant, ni commande.
  Les messages écrits dans un groupe sont ignorés ;
- dans un groupe en lecture seule, seuls les administrateurs écrivent : nommez
  Gladys administrateur, sinon la liste affiche « lecture seule » et l'action
  échoue ;
- si le démon est arrêté, le message attend jusqu'à 5 minutes, comme les autres
  notifications.

## Utiliser votre propre démon (avancé)

Si vous faites **déjà** tourner un démon Olvid — parce que vous l'utilisez pour
d'autres bots, ou que vous voulez maîtriser sa version et ses sauvegardes —
passez le champ **Démon Olvid** sur « Mon propre démon », puis remplissez la
dernière section de la page, **Uniquement pour mon propre démon** :

1. **URL du démon Olvid** : `http://olvid-daemon:50051` (l'adresse gRPC de
   votre démon).
2. Puis **une** de ces deux clés :
   - **Clé client** (le plus simple) : la clé client d'un profil Olvid que vous
     avez créé sur votre démon (par exemple avec son CLI). Gladys n'accède
     alors qu'à ce profil, et rien d'autre n'est nécessaire : laissez vides la
     clé admin et le numéro du profil.
   - **Clé client admin** : la valeur de `OLVID_ADMIN_CLIENT_KEY_GLADYS`.
     Gladys s'en sert pour choisir un profil (le **Numéro du profil** : `0`
     prend le premier, ou en crée un si le démon est vide) et créer sa propre
     clé client.

Si les deux clés sont remplies, c'est la clé client qui est utilisée.

Sur votre propre démon, le nom d'un profil existant est gardé : Gladys ne le
renomme que si vous changez le prénom ou le nom dans le formulaire.

Gladys arrête alors le démon qu'elle gérait, pour ne pas faire tourner deux
clients Olvid en parallèle. Le démon doit être joignable depuis le conteneur de
l'intégration : partagez un réseau Docker (le conteneur est alors joignable par
son nom), ou publiez le port 50051 et utilisez l'adresse IP de la machine.

Un `docker-compose.yml` minimal pour ce cas :

```yaml
services:
  olvid-daemon:
    image: olvid/bot-daemon:2.0.1
    container_name: olvid-daemon
    restart: unless-stopped
    environment:
      # Une valeur longue et aléatoire (openssl rand -hex 32) : c'est la clé
      # que vous collerez dans Gladys. Elle donne un contrôle total sur le démon.
      - OLVID_ADMIN_CLIENT_KEY_GLADYS=changez-moi-par-une-valeur-aleatoire
    volumes:
      - ./daemon-data:/daemon/data
```

> Dans ce mode, l'identité Olvid est dans votre dossier `./daemon-data` : c'est
> à vous de le sauvegarder.

## Dépannage

| Symptôme                                                                              | Cause probable                                                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Logs : `Gladys does not answer on 172.30.0.1:…` (or `connect ETIMEDOUT`)              | Un pare-feu sur la machine Gladys bloque le trafic du réseau Docker des intégrations (`172.30.0.0/24`) vers Gladys. Autorisez-le vers le port indiqué dans le log, par exemple `sudo ufw allow from 172.30.0.0/24 to any port 8080 proto tcp`.                                                                        |
| « Démarrage du démon Olvid… » qui persiste                                            | Le téléchargement de l'image est encore en cours, ou il a échoué : regardez les logs de l'intégration.                                                                                                                                                                                                                |
| « Le conteneur du démon Olvid s'est arrêté »                                          | Le démon a quitté au démarrage : ses propres logs, dans Gladys, en donnent la raison.                                                                                                                                                                                                                                 |
| « Le démon Olvid a perdu le profil de Gladys… »                                       | Le démon a démarré avec un dossier de données vide : l'ancienne identité Olvid est perdue et une nouvelle a été créée. Vos contacts doivent inviter Gladys à nouveau. Cause habituelle : le dossier de données du démon n'a pas été conservé à la recréation de son conteneur (voir la ligne suivante).               |
| « Les données du démon Olvid ne sont pas stockées dans le dossier de l'intégration… » | Le volume `/daemon/data` du démon n'est pas monté depuis les données de l'intégration : l'identité Olvid disparaît avec le conteneur. Mettez Gladys à jour, puis réinstallez l'intégration.                                                                                                                           |
| « Démon Olvid injoignable »                                                           | Le démon n'a pas fini de démarrer (l'intégration réessaie toute seule). En mode « mon propre démon » : URL ou réseau Docker.                                                                                                                                                                                          |
| `unauthenticated` au test de connexion                                                | Mode « mon propre démon » : la clé client (ou la clé admin) est fausse, ou appartient à un autre démon.                                                                                                                                                                                                               |
| L'invitation reste bloquée                                                            | Le code à 4 chiffres n'a pas été échangé des deux côtés (actions « Invitations » et « Valider »).                                                                                                                                                                                                                     |
| « Votre compte Olvid n'est pas encore lié »                                           | Le code de liaison n'a pas été envoyé, ou il a expiré (15 minutes).                                                                                                                                                                                                                                                   |
| Rien n'arrive après un redémarrage                                                    | Les messages reçus hors ligne sont rejoués au démarrage ; vérifiez les logs de l'intégration.                                                                                                                                                                                                                         |
| Une notification de scène n'est jamais arrivée                                        | Elle a été envoyée pendant une coupure du démon et a attendu plus de 5 minutes, ou plus de 20 messages se sont accumulés : les logs de l'intégration le disent.                                                                                                                                                       |
| « Connexion au démon Olvid perdue » de temps en temps                                 | Le conteneur du démon s'est arrêté — souvent parce que Gladys lui-même a redémarré. L'intégration s'en aperçoit tout de suite, le relance si besoin et se reconnecte en quelques secondes ; un démon déjà en marche n'est jamais redémarré. La raison d'un arrêt isolé est dans les logs du conteneur `olvid-daemon`. |

Les logs de l'intégration (`LOG_LEVEL=debug` pour le détail) indiquent chaque
étape : provisionnement du profil, invitations, messages reçus.
