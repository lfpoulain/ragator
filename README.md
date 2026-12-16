<p align="center">
  <img src="docs/images/banner.svg" alt="Ragator : posez vos questions à une chaîne YouTube" width="100%">
</p>

<p align="center">
  <a href="LICENSE"><img alt="Licence MIT" src="https://img.shields.io/badge/licence-MIT-d2452f"></a>
  <img alt="100 % local possible" src="https://img.shields.io/badge/100%20%25-local-2e7d32">
  <img alt="llama.cpp" src="https://img.shields.io/badge/llama.cpp-Qwen%203.5%209B-8a5cf6">
  <img alt="Docker" src="https://img.shields.io/badge/Docker-Compose-2496ED?logo=docker&logoColor=white">
  <img alt="PostgreSQL 17 + ParadeDB" src="https://img.shields.io/badge/PostgreSQL-17%20%2B%20ParadeDB-4169E1?logo=postgresql&logoColor=white">
  <img alt="OpenRouter en option" src="https://img.shields.io/badge/OpenRouter-en%20option-6467F2">
  <img alt="MCP" src="https://img.shields.io/badge/MCP-serveur%20inclus-1b1b1f">
</p>

<p align="center">
  <b>Posez vos questions à une chaîne YouTube, et obtenez la réponse avec l'instant exact de la vidéo qui la prouve.</b>
</p>

Ragator indexe les transcriptions et les descriptions visuelles des vidéos d'une ou plusieurs chaînes YouTube, puis répond aux questions en langage naturel en **citant chaque affirmation au timecode près**. Quand les vidéos ne contiennent pas la réponse, il le dit au lieu d'inventer.

- 🏠 **Inférence locale** : Qwen et le juge Aplomb utilisent la carte graphique, pplx-embed utilise le processeur. Une fois les modèles installés, vos questions et vos vidéos sont traitées par les serveurs que vous avez choisis.
- ☁️ **Ou OpenRouter**, sans carte graphique : un clic dans les Réglages pour changer de mode, sans réindexer.
- 🎯 **Réponses citées** : chaque phrase renvoie au moment exact de la vidéo, vérifié par le code.
- 🔎 **Recherche hybride** : mots exacts (BM25 : marques, noms propres, fautes de frappe) et sens (vecteurs).
- 🧭 **Plusieurs types de questions** : précises, générales, décomptes, « la première fois que… ».
- 💬 **Relances sur une scène**. Demandez « à quel moment exactement ? ». Si la parole et l’image désignent le même passage, le chat donne directement un lien au bon minutage. Si deux passages sont distincts, choisissez « la première » ou indiquez son minutage. Quand un détail manque, répondez « oui » à la proposition de chercher dans les autres épisodes du projet.
- 📚 **Plusieurs chaînes** dans une même base, avec un filtre par chaîne.
- 🖥️ **Interface web**, ligne de commande et **serveur MCP** pour Claude, Cursor et les autres clients IA.

```text
> Quelle colle utilisent-ils pour fixer le plan de travail ?
Ils collent le plan de travail à la colle polyuréthane, puis le maintiennent avec des serre-joints
pendant le séchage. [▶ 12:41]
Sources :
- Rénover une cuisine pour 300 € — 12:41
  https://www.youtube.com/watch?v=…&t=761s
```

## Sommaire

- [Deux modes : local ou OpenRouter](#deux-modes--local-ou-openrouter)
- [La stack locale](#la-stack-locale)
- [Ce qu'il sait faire](#ce-quil-sait-faire)
- [Configuration requise](#configuration-requise)
- [Installation](#installation)
- [Premiers pas](#premiers-pas)
- [Préparer les vidéos](#préparer-les-vidéos)
- [Utilisation](#utilisation)
- [Données, sauvegarde et mise à jour](#données-sauvegarde-et-mise-à-jour)
- [Sécurité](#sécurité)
- [Fonctionnement](#fonctionnement)
- [Développement](#développement)
- [Licence](#licence)

## Deux modes : local ou OpenRouter

Une seule instance de Ragator, une seule base. Le mode se choisit dans l'onglet **Réglages** et se change à tout moment : les deux modes utilisent le même encodeur de vecteurs, donc le même index.

| | 🏠 Local | ☁️ OpenRouter |
|---|---|---|
| Réponses et enrichissement | Qwen 3.5 9B (llama.cpp, carte graphique) | `openai/gpt-6-luna` (modifiable) |
| Juge des questions générales | Aplomb 1 en 4 bits (carte graphique) | `liquid/d1.3-ultra` |
| Vecteurs | pplx-embed-v1-4b en GGUF Q8 (processeur) | `perplexity/pplx-embed-v1-4b` |
| Matériel | carte NVIDIA, 16 Go de mémoire vidéo | aucun |
| Clé | aucune (un jeton Hugging Face, une fois, pour télécharger Aplomb) | clé OpenRouter payante |
| Confidentialité | questions et extraits traités sur vos serveurs de modèles | questions et extraits envoyés à OpenRouter |
| Coût | l'électricité | ~0,001 $ par question précise, ~0,02 $ par question générale, < 1 $ pour indexer 400 vidéos |
| Vitesse | ~5 s par question précise sur une RTX 4090 ; indexation lente (~4 min par vidéo, vecteurs sur le processeur) | ~5 s par question précise ; indexation ~15 s par vidéo |

Sans mode choisi, Ragator reste utilisable : recherche par mots et réponses faites des extraits trouvés, avec leurs liens horodatés.

## La stack locale

Le mode local ajoute trois serveurs de modèles à côté de Ragator, dans la même pile Docker (profil `local` de [compose.yml](compose.yml)). Ragator les joint par le réseau interne de la pile : aucun port supplémentaire n'est ouvert sur la machine.

```mermaid
flowchart LR
  U[Navigateur<br/>CLI · MCP] -->|:3210| R
  subgraph Pile Docker
    R[ragator<br/>PostgreSQL 17 + ParadeDB<br/>application, interface]
    R -->|réponses, enrichissement| L[llm<br/>llama-server<br/>Qwen 3.5 9B]
    R -->|vecteurs| E[embed<br/>llama-server<br/>pplx-embed-v1-4b]
    R -->|questions générales| J[juge<br/>Aplomb 1]
  end
  L -.- G[(Carte NVIDIA)]
  J -.- G
  E -.- C[(Processeur)]
  M[(volume ragator-models<br/>~17 Go)] -.- L & E & J
```

| Service | Modèle | Rôle | Matériel | Taille |
|---|---|---|---|---|
| `ragator` | — | base PostgreSQL 17 + ParadeDB (BM25, pgvector), application, interface web, CLI, MCP | processeur, ~1 Go de RAM | image ~1 Go |
| `llm` | [Qwen 3.5 9B](https://huggingface.co/unsloth/Qwen3.5-9B-MTP-GGUF) `UD-Q4_K_XL`, tête MTP intégrée | analyse des questions, rédaction des réponses, enrichissement des passages à l'indexation | carte graphique, ~11 Go de mémoire vidéo | modèle ~6 Go |
| `juge` | [Aplomb 1](https://huggingface.co/empiriolabsai/aplomb-1), 4 bits (NF4), sans vision ni audio | probabilité que chaque vidéo candidate réponde à une question générale | carte graphique, ~5,3 Go de mémoire vidéo | modèle ~10 Go, image PyTorch CUDA |
| `embed` | [pplx-embed-v1-4b](https://huggingface.co/seamon67/PPLX-Embed-v1-4B-GGUF) `Q8_0` | vecteurs des passages et des questions | processeur, ~1,5 Go de RAM | modèle ~4 Go |

**Comment c'est réglé**

- **Qwen 3.5 9B** sert 8 requêtes à la fois sur un contexte de 81 920 tokens partagé (cache en 8 bits), à température 0 : réponses reproductibles. Le décodage spéculatif par sa tête MTP accélère la génération sans changer la sortie. Sa « réflexion » est coupée.
- **Petit modèle, garde-fous en plus** : en mode local, chaque affirmation commence par sa preuve recopiée mot pour mot, et le rédacteur revérifie chaque vidéo retenue par le juge (précision des questions générales 46 → 64 %).
- **Aplomb** est un modèle de *décision* : pour chaque vidéo, il donne la probabilité qu'elle réponde à la question prise au mot (« quand *utilisent*-ils » exige qu'ils l'utilisent). En 4 bits, il note environ 0,1 plus haut que JEV : son seuil est 0,4 au lieu de 0,3.
- **pplx-embed** tourne sur le processeur, par petits lots : il laisse la carte au LLM et au juge. C'est le même encodeur que celui d'OpenRouter (vecteurs identiques à un cosinus de 0,98-0,99 près), d'où l'index commun aux deux modes.

**Premier démarrage.** Chaque serveur télécharge son modèle dans le volume `ragator-models` (~17 Go en tout), puis le charge. Comptez plusieurs minutes. L'onglet Réglages affiche l'état de chacun. En mode local, afficher les résultats ne contacte pas YouTube. Ouvrir un lien vers une vidéo vous connecte à YouTube.

**Aplomb est sous licence.** Acceptez-la sur [huggingface.co/empiriolabsai/aplomb-1](https://huggingface.co/empiriolabsai/aplomb-1), créez un jeton de lecture ([huggingface.co/settings/tokens](https://huggingface.co/settings/tokens)) et collez-le dans **Réglages** : Ragator le transmet au juge, qui télécharge le modèle. Le jeton ne sert qu'à ce téléchargement ; le modèle n'est jamais redistribué.

<details>
<summary>Modèles sur une autre machine (PC à carte graphique qui sert un NAS)</summary>

Ragator peut tourner sur un NAS et utiliser le GPU d'un autre PC. Sur le PC, publiez les trois serveurs sur son adresse VPN privée. Par exemple, si celle-ci est `10.8.0.2`, ajoutez `ports: ['10.8.0.2:8080:8080']` à `llm`, `ports: ['10.8.0.2:8081:8080']` à `embed` et `ports: ['10.8.0.2:8000:8000']` à `juge`. Autorisez l'adresse du NAS dans le pare-feu du PC. Puis lancez les services :

```bash
docker compose --profile local up -d llm embed juge
```

Dans **Réglages → Serveurs sur une autre machine**, indiquez `http://10.8.0.2:8080/v1`, `http://10.8.0.2:8081/v1` et `http://10.8.0.2:8000`, en remplaçant l'adresse par celle de votre PC. Le VPN chiffre ces échanges, y compris le premier envoi du jeton Hugging Face au juge.

</details>

<details>
<summary>Ajuster la charge de la carte graphique</summary>

Les places (`-np 8`) et le contexte (`-c 81920`) de `llm` sont dans `compose.yml`. Ragator découpe ses requêtes en conséquence : si vous les changez, donnez les mêmes valeurs au service `ragator` (`environment: { LOCAL_LLM_PARALLEL: '4', LOCAL_LLM_CONTEXT: '65536' }`). Moins de places ou moins de contexte réduisent la mémoire vidéo occupée, au prix de questions générales plus lentes.

</details>

<details>
<summary>Unraid et autres NAS</summary>

Installez le pilote NVIDIA (plugin « Nvidia Driver », version 580 ou plus). Si la réservation de carte de `compose.yml` (`deploy.resources`) n'est pas prise en charge, remplacez-la dans `x-gpu` par :

```yaml
x-gpu: &gpu
  runtime: nvidia
  environment:
    NVIDIA_VISIBLE_DEVICES: all
    NVIDIA_DRIVER_CAPABILITIES: compute,utility
```

Placez les volumes sur un vrai disque (pas sur un dossier en mémoire vive) : voir [Installation](#installation).

</details>

## Ce qu'il sait faire

Chaque famille de questions suit son propre chemin :

| Question | Exemple | Réponse |
|---|---|---|
| **Précise** | « Quel firmware pour transformer un ESP32 en répéteur Wi-Fi ? » | quelques affirmations citées |
| **Générale** | « Quand utilisent-ils une imprimante 3D ? » | une ligne par vidéo pertinente, les plus sûres d'abord |
| **Décompte** | « Toutes les vidéos où on parle de Raspberry Pi » | liste exacte calculée par la base, sans IA, ~2 s |
| **Première / dernière mention** | « La première mention du PLA » | la plus ancienne (ou récente) vidéo avec son extrait, puis toutes par date |
| **Première / dernière fois** | « La première fois qu'ils utilisent une scie circulaire » | la première ou dernière occurrence confirmée parmi les vidéos examinées, avec les pistes encore incertaines |

## Configuration requise

| Élément | Mode local | Mode OpenRouter |
|---|---|---|
| Docker | Hôte Linux x86-64 ou Windows x86-64 avec WSL 2, Compose et GPU NVIDIA pour les modèles | Docker Desktop ou Docker Engine avec Compose ; image applicative prévue pour Linux amd64 et arm64 |
| Carte graphique | NVIDIA, 16 Go de mémoire vidéo ou plus, pilote 580 ou plus (CUDA 13) ; sous Linux, [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html) | aucune |
| Mémoire | ~4 Go de RAM | ~1 Go de RAM pour quelques centaines de vidéos |
| Disque | ~17 Go de modèles, plus les images Docker | quelques centaines de Mo |
| Compte | [Hugging Face](https://huggingface.co), licence d'Aplomb acceptée | [OpenRouter](https://openrouter.ai/keys), avec du crédit |
| Vidéos | un fichier JSON par vidéo, produit par [yt2md](https://github.com/lfpoulain/yt2md) (voir [Préparer les vidéos](#préparer-les-vidéos)) | idem |

## Installation

```bash
git clone https://github.com/lfpoulain/ragator.git
cd ragator
```

**Mode local** (Ragator et les trois serveurs de modèles) :

```bash
docker compose --profile local pull && docker compose --profile local up -d
```

**Mode OpenRouter seul** (Ragator, sans serveurs de modèles ni carte graphique) :

```bash
docker compose pull && docker compose up -d
```

Après les tests d’un push sur `main`, GitHub Actions publie `latest` et `sha-<commit court>` pour les deux images. Ragator est disponible pour Linux amd64 et arm64, le juge GPU pour Linux amd64. Pour construire la pile depuis le code, utilisez `docker compose up -d --build`, avec le profil `local` si vous utilisez les modèles locaux. [Image Ragator](https://github.com/lfpoulain/ragator/pkgs/container/ragator) · [Image du juge](https://github.com/lfpoulain/ragator/pkgs/container/ragator-juge)

Ouvrez <http://localhost:3210>. Par défaut, le port est publié sur la boucle locale. Sur un serveur, vous pouvez garder cette configuration et ouvrir un tunnel depuis votre poste avec `ssh -L 3210:127.0.0.1:3210 utilisateur@serveur`. Pour publier le port sur un réseau privé, suivez la section [Sécurité](#sécurité) avant le premier démarrage.

L'image `ragator` contient tout le reste : PostgreSQL 17 avec ParadeDB (recherche BM25 et vecteurs), l'application et l'interface web. Les données vivent dans le volume Docker `ragator-data`, les modèles dans `ragator-models`.

<details>
<summary>Sans Docker Compose (<code>docker run</code>, Portainer…), mode OpenRouter</summary>

```bash
docker run -d --name ragator --restart unless-stopped --shm-size 1g \
  -p 127.0.0.1:3210:3210 -e RAGATOR_BIND_ADDRESS=127.0.0.1 \
  -v /chemin/vers/ragator:/data ghcr.io/lfpoulain/ragator:latest
```

`/data` doit être sur un vrai disque : un dossier en mémoire vive serait perdu au redémarrage, et le conteneur refuse d'y créer la base. Pour le mode local, préférez Compose, ou pointez Ragator vers des serveurs de modèles existants (voir [La stack locale](#la-stack-locale), « Modèles sur une autre machine »).

</details>

## Premiers pas

1. **Réglages** → définissez votre mot de passe sur l'instance locale. Pour un accès réseau direct, provisionnez-le avant le démarrage.
2. **Réglages** → choisissez le mode.
   - **Local** : collez votre jeton Hugging Face, puis attendez que les trois serveurs soient « prêts ».
   - **OpenRouter** : collez votre clé. Elle est vérifiée, puis enregistrée dans la base de Ragator.
3. **Administration** → déposez vos fichiers `video--<id>.json`. Ils sont vérifiés, puis indexés automatiquement.
4. **Rechercher** → posez votre question.

L'onglet Administration suit les vidéos ajoutées, les passages enrichis et les vecteurs calculés. Une mise à jour partielle indique ce qui reste à traiter. Pendant le démarrage des modèles locaux, Ragator réessaie automatiquement. Vous pouvez aussi relancer la mise à jour après avoir corrigé le problème ou rechargé votre crédit. Les éléments déjà indexés sont conservés.

## Préparer les vidéos

Ragator n'analyse pas les vidéos lui-même : il lit un fichier JSON par vidéo, avec la transcription horodatée, la description des plans et le texte affiché à l'écran.

[**yt2md**](https://github.com/lfpoulain/yt2md) produit exactement ces fichiers, lui aussi entièrement en local : collez le lien d'une chaîne, transcrivez, puis déposez le contenu de son dossier `outputs/` (les `video--<id>.json`) dans l'onglet Administration. Avec le mode local de Ragator, toute la chaîne, de la vidéo YouTube à la réponse, tourne chez vous.

Pour un gros volume, montez directement le dossier dans le conteneur (dans `compose.yml`) :

```yaml
    volumes:
      - ragator-data:/data
      - /chemin/vers/yt2md/outputs:/data/corpus
```

Le format est décrit par [schemas/corpus.schema.json](schemas/corpus.schema.json). Deux exemples complets sont dans [tests/fixtures/](tests/fixtures/). Ragator indexe les fichiers `video--<id>.json`, ignore les fichiers de provenance `.local.json` et accepte jusqu’à 24 heures par vidéo. Chaque vidéo est rangée dans la collection de sa chaîne (« Ma Chaîne, sous-titre » → `ma-chaine`).

Les commentaires YouTube d'une vidéo se déposent de la même façon, dans un fichier `comments--<id>.json` décrit par [schemas/comments.schema.json](schemas/comments.schema.json) ([exemple](tests/fixtures/comments/)). Ragator les range à part des vidéos : ils ont leur propre recherche (commande `comments`, outil MCP `chercher_commentaires`) et n'entrent jamais dans les réponses sur le contenu des vidéos. Le modèle de décision les étiquette (avis positif ou négatif, question, suggestion, correction), ce qui permet de les filtrer et de les compter (`comments --compter`, outil MCP `compter_commentaires`) ; comptez environ 0,00002 $ par commentaire avec `liquid/d1.3-ultra`.

## Utilisation

### Interface web

**Accès invité par collection.** Une passerelle Caddy + authentik peut donner accès à la recherche depuis un second domaine, comme `https://ragator.example.org`. Dans le fichier `.env` de Ragator, renseignez `RAGATOR_PUBLIC_URL` et `RAGATOR_GATEWAY_SECRET` (secret dédié généré avec `openssl rand -hex 32`). Publiez le port sur l’adresse Tailscale avec `RAGATOR_BIND_ADDRESS` et définissez un mot de passe d’administration `RAGATOR_PASSWORD`. Pour une installation depuis ce dépôt, appliquez ces réglages avec `docker compose up -d --build ragator`.

Le site Caddy conserve le Host public, efface les en-têtes d’identité reçus du navigateur, délègue la connexion à authentik et envoie à Ragator `Remote-User`, `Remote-Name`, `Remote-Groups` et `X-Ragator-Gateway` (le secret partagé). Les seules routes à relayer sont `GET /`, `GET /invite`, `GET /api/guest/session` et `POST /api/guest/ask`. Le chemin `/outpost.goauthentik.io/*` va à authentik.

**Réglages → Accès invité** liste le groupe `ragator-collection-<clé>` de chaque collection. Chaque question invitée porte sur une seule collection autorisée. Pour couper l’accès invité, appliquez `RAGATOR_GATEWAY_TRUST=0` dans le déploiement Ragator. Si vous ouvrez l’administration par un nom DNS privé, ajoutez-le à `RAGATOR_HOSTS`.

Les invités utilisent la même interface que vous, sans les onglets Administration et Réglages : la page qu’ils reçoivent est la page principale privée de ce code. Garde-fous de cet accès :

- chaque invité pose une question à la fois et 30 par heure (Réglages → Comportement, ou `RAGATOR_GUEST_HOURLY`) ; les invités n’occupent jamais plus de deux des quatre places de réponse ;
- la réponse qu’ils reçoivent est une liste fermée de champs (ni modèle, ni motif interne d’une réponse partielle) ; leurs questions sont journalisées à part (`npm run journal`, origine `invite`), sans le compte ;
- `RAGATOR_GATEWAY_PEERS` (adresse Tailscale du VPS, ou plage CIDR) : seule cette machine peut se présenter comme la passerelle, et aucune de ses requêtes n’atteint l’administration, même avec le mot de passe. **Réglages → Accès invité** affiche l’adresse d’où la passerelle se connecte : ne renseignez la variable que si c’est bien celle du VPS (derrière certains réseaux Docker, Ragator ne voit que l’adresse du pont) ;
- un mauvais mot de passe d’administration répété depuis une même adresse reçoit des réponses de plus en plus tardives, puis `429` ;
- les pages partent avec une politique de contenu stricte (`Content-Security-Policy`) : seul leur propre script s’exécute. Si Caddy pose son propre en-tête, écrivez-le `?Content-Security-Policy` pour garder celui de Ragator.

Pour voir la progression d’une réponse au fil de l’eau derrière Caddy, ajoutez `flush_interval -1` au `reverse_proxy` de Ragator ; sans cela la réponse arrive d’un bloc.

**Fournisseur par rôle.** Les deux modes règlent les trois modèles d’un coup. **Réglages → Fournisseur par rôle** permet de confier chaque rôle à un autre fournisseur :

| Rôle | Fournisseurs | Par défaut chez ce fournisseur |
|---|---|---|
| Réponses | OpenRouter, OpenAI, Anthropic, local | `openai/gpt-6-luna`, `gpt-6-luna`, `claude-haiku-5-5`, Qwen 3.5 9B |
| Juge | OpenRouter (modèle de décision au choix), OpenAI (API Decisions), local | `liquid/d1.3-ultra`, `gpt-6-luna`, Aplomb 1 |
| Vecteurs | OpenRouter, local | pplx-embed-v1-4b des deux côtés |

Les vecteurs gardent le même encodeur : changer le fournisseur des réponses ou du juge ne demande aucune réindexation. Avec Claude, la réflexion ne se coupe pas : Ragator demande l’effort le plus bas, et un refus de sécurité est repris par le modèle de repli d’Anthropic quand le modèle choisi le permet. Les seuils du juge sont mesurés pour JEV (0,3), Aplomb (0,4) et OpenAI (0,4 : ses probabilités sont tranchées, le seuil y compte peu entre 0,3 et 0,55). Celui d’un autre modèle de décision par OpenRouter ne l’est pas : `JUDGE_THRESHOLD` le règle.

| Onglet | Rôle |
|---|---|
| **Rechercher** | questions, réponses approfondies, directes, courtes ou faites d'extraits ; filtre par chaîne ; vidéos proches de chaque vidéo citée |
| **Commentaires** | recherche dans les commentaires YouTube des vidéos (mots et sens), filtres par étiquette, auteur, vidéo et chaîne, décompte par étiquette |
| **Administration** | dépôt de vidéos, mise à jour de l'index, état du corpus et de chaque vidéo, bilan par chaîne |
| **Réglages** | mode local ou OpenRouter, état des serveurs locaux, jeton Hugging Face, clé et modèle OpenRouter, mot de passe |

Dans **Rechercher**, choisissez votre chaîne et la forme de la réponse. **Approfondie** (par défaut) : Ragator lit sa première réponse, pose lui-même d’autres questions au corpus ou relit une scène quand un détail manque (deux tours au plus), puis rédige une réponse construite — une liste d’éléments nommés, une explication, un oui ou un non. Chaque phrase cite ses sources et recopie une preuve que le code retrouve dans l’une d’elles ; une phrase sans preuve est retirée, et si rien ne tient la réponse directe est rendue. Toute réponse passe par cette rédaction, y compris un décompte exact : la liste complète calculée par le code reste affichée dessous, intacte. **Directe** : une seule recherche, une affirmation par passage. **Courte** : quelques lignes. Le chat garde les références des cinq derniers échanges : « et dans cette vidéo ? », « à quel moment exactement ? » reprennent les scènes déjà citées. Le mode **Courte** donne aussi une réponse directe aux demandes de confirmation. En ligne de commande, la commande `chat` permet le même dialogue.

### Ligne de commande

```bash
docker exec -it ragator ragator ask "Quand utilisent-ils une imprimante 3D ?"
docker exec -it ragator ragator chat             # conversation avec relances
docker exec -it ragator ragator stats            # état du corpus et de l'index
docker exec -it ragator ragator journal --echecs # questions posées sans réponse
```

| Commande | Rôle |
|---|---|
| `ask "question"` | réponse citée ; `--approfondi`, `--court`, `--extractif`, `--sources N`, `--collection clé`, `--json` |
| `chat` | conversation avec relances ; `/reset` efface l'historique |
| `update [--surveiller N]` | indexe les vidéos nouvelles ou modifiées (toutes les N minutes avec `--surveiller`) |
| `collections` | chaînes du corpus, avec leur clé et leur nombre de vidéos |
| `comments ["question"]` | commentaires YouTube : recherche par les mots et le sens, ou liste triée avec son compte exact ; `--video id`, `--auteur pseudo`, `--de spectateurs\|chaine`, `--tri pertinence\|recents\|aimes`, `--depuis`, `--jusqu`, `--etiquette positif,question`, `--seuil 0.5`, `--compter` (décompte par étiquette), `--collection clé`, `--json` |
| `journal [--echecs --jours N]` | questions posées : refus, rien de cité, erreurs |
| `stats` | état du corpus, des vecteurs et des index |

La ligne de commande et le serveur MCP utilisent le mode et les réglages choisis dans l'interface.

### Serveur MCP

Ragator expose huit outils de consultation à un client IA (Claude Desktop, Claude Code, Cursor…). Le client rédige la réponse à partir des passages et des liens horodatés renvoyés par ces outils. Deux d’entre eux, `chercher_commentaires` et `compter_commentaires`, travaillent à part sur les commentaires YouTube des vidéos.

**En HTTP**, sur l'adresse de l'interface, au chemin `/mcp`. Les règles d'accès sont celles de l'interface : aucun mot de passe depuis un réseau de `RAGATOR_TRUSTED_NETWORKS`, le mot de passe en HTTP Basic partout ailleurs. Toute requête envoyée par une page web (en-tête `Origin`) est refusée.

```bash
claude mcp add --transport http ragator http://192.168.1.20:3210/mcp
# hors des réseaux de confiance :
claude mcp add --transport http ragator http://192.168.1.20:3210/mcp --header "Authorization: Basic $(printf 'ragator:MOT_DE_PASSE' | base64)"
```

**En stdio**, sur la machine de Ragator, ou par `ssh` vers elle :

```json
{
  "mcpServers": {
    "ragator": { "command": "docker", "args": ["exec", "-i", "ragator", "ragator", "mcp"] }
  }
}
```

## Données, sauvegarde et mise à jour

Sauvegardez **tout `/data`**, qui comprend PostgreSQL, les réglages, le journal des questions et les JSON originaux de `corpus/`. Protégez l'archive comme vos identifiants : la base contient les clés que vous avez saisies dans l'interface. Le volume séparé des modèles peut être téléchargé à nouveau.

**Sauvegarder.** Depuis le dossier Compose, dans un shell Bash, créez un dossier privé hors du dépôt. L'arrêt temporaire de Ragator permet de copier une base et un corpus cohérents. Si un autre outil écrit dans un corpus monté, suspendez aussi ses écritures pendant la copie.

```bash
backup_dir=$(mktemp -d "$HOME/ragator-backup.XXXXXXXX")
image=$(docker inspect --format '{{.Image}}' ragator)
(
  set -eu
  docker compose stop ragator
  trap 'docker compose start ragator' EXIT
  docker run --rm --volumes-from ragator:ro \
    --mount "type=bind,src=$backup_dir,dst=/backup" --entrypoint tar "$image" \
    -czf /backup/ragator-data.tar.gz -C /data .
)
```

**Restaurer.** Sur une installation neuve, utilisez la même version de l'image, pointez `backup_dir` vers la sauvegarde et configurez un volume de destination vide. Créez le conteneur sans le démarrer, restaurez, puis attendez la sonde de santé. La commande s'arrête si la destination contient déjà des données.

```bash
docker compose create ragator
image=$(docker inspect --format '{{.Image}}' ragator)
docker run --rm --volumes-from ragator \
  --mount "type=bind,src=$backup_dir,dst=/backup,readonly" --entrypoint sh "$image" \
  -ec 'test -z "$(find /data -mindepth 1 ! -path /data/corpus -print -quit)" && tar -xzpf /backup/ragator-data.tar.gz -C /data' \
  && docker compose up -d --wait ragator
```

Si le corpus est un montage distinct sur `/data/corpus`, reproduisez ce montage avec un dossier vide sur la machine de destination. Pour mettre à jour une installation avec les modèles locaux, téléchargez les images et recréez les services sur leurs volumes existants.

```bash
docker compose --profile local pull && docker compose --profile local up -d
```

En mode OpenRouter, utilisez `docker compose pull && docker compose up -d`. Sur GHCR, les images `ghcr.io/lfpoulain/ragator` et `ghcr.io/lfpoulain/ragator-juge` portent le tag `latest` et un tag `sha-<commit court>` après publication. Ce dernier permet de retrouver la version testée pour une révision donnée.

## Sécurité

- **Accès distant**. Pour un VPN ou un réseau privé, renseignez dans le fichier `.env` ignoré par Git `RAGATOR_BIND_ADDRESS` avec l'adresse IP privée de l'hôte et `RAGATOR_PASSWORD` avec un mot de passe fort. Appliquez le changement avec `docker compose up -d` (ajoutez `--profile local` avant `up` pour les modèles locaux). Le service refuse de démarrer en écoute réseau sans mot de passe. L'utilisateur HTTP Basic est libre. Ce mot de passe donne aussi accès à l'administration.
- **Réseau de confiance**. `RAGATOR_TRUSTED_NETWORKS` liste des réseaux privés d'où l'interface, administration comprise, s'ouvre sans mot de passe, par exemple `10.0.0.0/24` pour le réseau de la maison. Le mot de passe reste obligatoire au démarrage et exigé depuis toute autre adresse (VPN, Tailscale). Ragator compare l'adresse d'où arrive la connexion : **Réglages → Mot de passe de l'interface** affiche celle qu'il voit pour vous. Une requête relayée par un proxy garde le mot de passe. N'y mettez pas un réseau où arrivent des machines que vous ne maîtrisez pas : Wi-Fi invité, ou routeur de sous-réseau Tailscale qui présenterait ses clients distants avec une adresse locale.
- **Nom de domaine**. Avec un mot de passe, `RAGATOR_HOSTS` permet de restreindre les noms acceptés, par exemple `ragator.maison.lan`. Pour un reverse proxy sur le même hôte, gardez le port sur la boucle locale, configurez le mot de passe avant d'ouvrir le proxy et transmettez le nom d'hôte d'origine.
- **Accès depuis Internet** : ne redirigez jamais le port sur votre box. Passez par un VPN, ou par un reverse proxy en HTTPS ; une question générale peut durer une minute, allongez son délai (`proxy_read_timeout 300s;` pour nginx).
- **Serveurs de modèles** : dans la pile, ils ne sont joignables que par Ragator. Si vous publiez leurs ports (modèles sur une autre machine), limitez-les à votre réseau local.
- La clé OpenRouter et le jeton Hugging Face ne sont jamais renvoyés à la page : seuls leurs quatre derniers caractères sont affichés.

## Fonctionnement

```mermaid
flowchart LR
  J[JSON par vidéo<br/>paroles, plans, écran] --> I[Ingestion<br/>fenêtres 2 min,<br/>blocs 30 s]
  I --> E[Enrichissement<br/>contexte et mots-clés<br/>par bloc]
  E --> V[Vecteurs<br/>pplx-embed-v1-4b]
  V --> DB[(PostgreSQL<br/>ParadeDB BM25<br/>+ pgvector)]
  Q[Question] --> A[Analyse<br/>aiguillage, mots-clés,<br/>extrait hypothétique]
  A --> S[Recherche hybride<br/>BM25 + vecteurs<br/>fusion RRF]
  DB --> S
  S -->|précise| P[Réponse citée]
  S -->|générale| G[Le juge trie<br/>chaque vidéo]
  S -->|première / dernière fois| C[Parcours<br/>chronologique]
  S -->|décompte| L[Comptage<br/>exact SQL]
  P --> R[Citations vérifiées<br/>par le code]
  E --> R
  G --> R
  C --> R
```

- **La recherche** combine un index lexical BM25 (mots exacts, marques, noms propres, correction orthographique) et une recherche par vecteurs (sens), sur les phrases et sur des blocs de 30 s enrichis. Les listes sont fusionnées (RRF).
- **Les citations** renvoient aux lignes numérotées des extraits. Pour les réponses par vidéo, le rédacteur recopie la preuve et Ragator vérifie qu’elle figure dans les lignes de cette vidéo avant de l’afficher.
- **Les relances de minutage** réutilisent les scènes citées dans le chat. Si la parole et l’image couvrent le même instant dans la même vidéo, Ragator donne un seul lien à cet instant. Si les passages sont distincts, il demande lequel revoir.
- **Les questions sur un geste** distinguent le geste montré, l’objet utilisé et sa marque. Pour une question précise, si seule une partie est établie, Ragator peut relire une fois les passages voisins et signaler ce qui reste incertain.
- **Les questions générales** passent par un modèle de *décision* (Aplomb en local, `liquid/d1.3-ultra` par OpenRouter) qui donne pour chaque vidéo candidate la probabilité qu'elle réponde à la question, prise au mot.

| Rôle | Mode local | Mode OpenRouter |
|---|---|---|
| Analyse de la question, rédaction, enrichissement | Qwen 3.5 9B | `openai/gpt-6-luna` (modifiable dans Réglages) |
| Tri des vidéos des questions générales | Aplomb 1 (seuil 0,4) | `liquid/d1.3-ultra` (seuil 0,3) |
| Vecteurs | pplx-embed-v1-4b (GGUF Q8) | `perplexity/pplx-embed-v1-4b` |

Pour aller plus loin : [les chemins de recherche](docs/mecaniques-de-recherche.md) et [le fonctionnement détaillé](docs/fonctionnement.md), de l'indexation à la réponse.

## Développement

Prérequis : Node.js 24.2+ et Docker (pour la base).

```bash
npm ci
cp .env.example .env     # mode, clé ou adresses des serveurs locaux ; les Réglages de l'interface priment
npm run db:up            # PostgreSQL + ParadeDB sur 127.0.0.1:15432
npm run db:migrate
npm run web              # http://127.0.0.1:3210
npm run check            # types + tests (les tests d'intégration demandent la base)
```

Pour évaluer les réponses avec de vrais modèles, ingérez les deux vidéos des Frères Poulain de `tests/fixtures` dans une base dédiée, puis lancez `npm run embed`. Avec la même `DATABASE_URL` et le même mode, `node --import tsx tests/evaluation/poulain.mjs` produit une ligne JSON par question avec la réponse attendue, chaque affirmation, ses sources, la durée et le coût LLM et juge communiqué par le fournisseur. Les deux modes peuvent ainsi être comparés sur le même index.

Le banc du premier tour mesure séparément la vidéo citée, le minutage et le fait demandé. Sur la collection locale de 404 vidéos des Frères Poulain, 16 réponses sur 20 remplissent automatiquement tous les critères, contre 11 avant les correctifs. Les essais de conversation vérifient aussi les relances de minutage, la liste des modèles testés et le maintien des citations quand on demande une autre présentation. [Protocoles et résultats](docs/evaluation.md)

```text
src/core/       pipeline : ingestion, enrichissement, vecteurs, recherche, aiguillage, réponse
src/db/         pool, migrations, accès aux tables
src/norm/       normalisation du texte, marques, locuteurs, mots vides
src/windows/    fenêtres de 2 min, blocs de 30 s
src/providers/  clients des modèles : LLM, vecteurs, juges (JEV, Aplomb)
src/prompts/    prompts et schémas de sortie, versionnés
src/cli/  src/web/  src/mcp/   ligne de commande, interface web, serveur MCP
migrations/     schéma SQL
docker/         démarrage du conteneur, serveur du juge local (docker/juge)
tests/          tests unitaires et d'intégration
```

Aucune liste de marques n'est à tenir : les écritures collée et séparée d'un même nom (« Bambu Lab », `bambulab`) sont rapprochées d'après le corpus lui-même, quelle que soit la chaîne.

## Licence

[MIT](LICENSE). Les modèles gardent leurs propres licences (Qwen, pplx-embed, Aplomb sous licence EmpirioLabs) : ils sont téléchargés depuis Hugging Face, jamais redistribués avec Ragator.
