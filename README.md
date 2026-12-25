# LP_Bot

Bot Discord pour Lewd Paradise avec commandes slash, gestion des niveaux et tâches planifiées.

## Prérequis
- Node.js 21.6.2 (ou version compatible) et npm.
- Un compte développeur Discord, une application/bot avec les intents privilégiés activés (Message Content, Server Members, Presence).
- Un accès à une base MySQL

## Installation
1) Cloner le dépôt puis entrer dans le dossier :  
   `git clone <url-du-repo> && cd LP_Bot`
2) Installer les dépendances :  
   `npm install`

## Configuration

### Variables d'Environnement

Créez un fichier `.env` à la racine du projet (un template `.env.example` est fourni) :

```env
# Discord Configuration
DISCORD_TOKEN=votre_token_bot_discord
DISCORD_CLIENT_ID=votre_client_id
DISCORD_GUILD_ID=votre_guild_id

# Database Configuration
DB_HOST=votre_host_mysql
DB_NAME=votre_base_de_donnees
DB_USER=votre_utilisateur_sql
DB_PASSWORD=votre_mot_de_passe_sql
DB_DIALECT=mysql

# Rule34 API (commande /tournoi)
RULE34_USER_ID=votre_user_id_rule34
RULE34_API_KEY=votre_cle_api_rule34

# Logging Configuration
LOG_LEVEL=debug

# Environment
NODE_ENV=production
```

**Variables importantes:**
- `DISCORD_TOKEN` : Token du bot Discord
- `DISCORD_CLIENT_ID` : Application ID (Client ID) de votre bot
- `DISCORD_GUILD_ID` : ID du serveur pour déployer les commandes slash
- `DB_HOST`, `DB_NAME`, `DB_USER`, `DB_PASSWORD` : Accès MySQL utilisé par Sequelize
- `RULE34_USER_ID`, `RULE34_API_KEY` : identifiants API à générer dans les options du compte sur rule34.xxx, utilisés par `/tournoi duel`
- `LOG_LEVEL` : Niveau de logs (`debug`, `info`, `warn`, `error`)

⚠️ **Sécurité:** Le fichier `.env` contient des secrets et ne doit JAMAIS être commité sur Git. Il est déjà listé dans `.gitignore`.

À la première exécution, un fichier `scripts/commands.json` est généré pour versionner les commandes slash.

## Lancer le bot
```bash
npm start
```
Le démarrage enregistre automatiquement les commandes slash (`scripts/deploy-commands.js`), synchronise les modèles Sequelize et connecte le bot à Discord avec le token fourni.

## Tournoi d'artistes (`/tournoi`, administrateurs)

1. `/tournoi creer nom salon` : ouvre un tournoi. Le salon doit être soumis à une limite d'âge.
2. `/tournoi ajouter artistes` : colle la liste, séparée par des virgules. Possible jusqu'à la fin du tour 1.
3. `/tournoi duel [artiste1] [artiste2] [duree]` : aperçu privé des 9 images par artiste, puis publication des deux messages et du sondage. Les artistes laissés vides sont tirés au sort. À lancer depuis un salon soumis à une limite d'âge.
4. `/tournoi resultat` : lit tous les sondages terminés et qualifie les gagnants. `gagnant` permet de trancher à la main (égalité, sondage supprimé…).
5. `/tournoi tableau` : avancement, duels par tour et artistes encore à passer.

Autres : `/tournoi retirer`, `/tournoi annuler` (annule le dernier duel d'un artiste), `/tournoi cloturer`.
S'il reste un artiste seul à la fin d'un tour, il est qualifié d'office.
