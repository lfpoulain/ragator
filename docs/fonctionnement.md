# Fonctionnement : le chemin de la donnée

Ce document suit une vidéo depuis son fichier JSON jusqu'à la réponse citée, puis
une question depuis sa saisie jusqu'à cette réponse. Chaque paramètre cité est
une constante du code.
Pour une vue d'ensemble des chemins que peut prendre une question, avec des exemples, voir
[mecaniques-de-recherche.md](mecaniques-de-recherche.md).

Deux modes, choisis dans l'interface web (onglet « Réglages »), suivent exactement le même chemin
avec des modèles différents :

| Rôle | Mode local (sur la machine) | Mode OpenRouter (API) |
|---|---|---|
| Analyse et rédaction | Qwen 3.5 9B (llama-server, carte graphique) | gpt-6-luna |
| Juge de pertinence (questions générales) | Aplomb 1 en 4 bits (carte graphique), seuil 0,4 | `liquid/d1.3-ultra`, seuil 0,3 |
| Vecteurs | pplx-embed-v1-4b en GGUF Q8 (llama-server, processeur) | `perplexity/pplx-embed-v1-4b` |

Le texte ci-dessous cite surtout les modèles OpenRouter (luna, JEV) ; en mode local, Qwen et Aplomb
tiennent les mêmes rôles. Les vecteurs viennent du même encodeur dans les deux modes (à un cosinus de
0,98-0,99 près) : un index construit dans un mode sert tel quel dans l'autre. Seuls quelques réglages
changent, tous réunis dans `loadConfig` (`src/config.ts`) :
- le parallélisme et le contexte, ceux de llama-server (8 places, 81 920 tokens partagés) ;
- des délais plus longs, et pas de rédaction lancée par anticipation (la carte est partagée) ;
- le seuil du juge (0,4, car Aplomb note plus haut) ;
- la preuve recopiée pour chaque affirmation du modèle local. Dans les deux modes, le rédacteur
  des questions générales cite une ligne de la vidéo qu’il décrit. La rédaction locale comprend
  aussi une seconde décision sur la pertinence de chaque vidéo retenue (§3.5).

## 1. Le corpus d'entrée

Un fichier `video--<id>.json` par vidéo ([schéma](../schemas/corpus.schema.json)),
produit en amont par un modèle multimodal qui regarde la vidéo :

- `source` : titre, URL, chaîne, date de publication, durée ; la chaîne fixe la
  **collection** de la vidéo (voir §3.1) ;
- `youtubeDescription` : la description YouTube (liens, matériel, sponsors) ;
- `transcript` : les paroles horodatées, avec leur locuteur quand il est connu
  (une ingestion sans diarisation le laisse inconnu : les prompts interdisent
  alors d'attribuer la parole à une personne) ;
- `visualSegments` : les plans, chacun avec un titre, une description et le
  texte lu à l'écran (`screenText`), parfois des incertitudes déclarées ;
- `contentHash` : empreinte amont, qui rend l'ingestion idempotente.

Les horodatages sont estimés par le modèle amont : on les traite comme exacts à
quelques secondes près (les liens reculent de 3 s).

## 2. Indexation (`npm run update`)

`update` enchaîne trois étapes idempotentes ; chacune ne traite que ce qui a
changé et reprend là où elle s'est arrêtée.

### 2.1 Ingestion (`src/core/ingest.ts`)

Chaque fichier est validé contre le schéma, puis découpé en :

| Table | Contenu | Rôle |
|---|---|---|
| `videos` | métadonnées, description | titres, dates, liens |
| `entries` | une ligne par parole (`parole`) ou par plan (`visuel`) | **l'unité de preuve** : c'est elle qu'on cite (`Gu8bnHQaG5s:t00061`) |
| `windows` | fenêtres de 120 s, pas de 90 s (chevauchement de 30 s) | l'unité de recherche lexicale et de contexte |
| `chunks` | blocs fixes de 30 s : titre de la vidéo, titres des plans, paroles | l'unité de recherche sémantique « par sujet » |

Chaque entrée reçoit une forme normalisée (`norm_text` : minuscules, accents et
ponctuation retirés). Aucun nom n'y est réécrit : les écritures collée et séparée d'un
même nom sont rapprochées à la question, d'après le corpus (`src/core/resolve.ts`). Une vidéo inchangée (même empreinte) n'est
pas réécrite ; une vidéo modifiée garde les vecteurs et l'enrichissement des
blocs dont le texte n'a pas changé.

### 2.2 Enrichissement (`src/core/enrich.ts`)

Une parole fait en moyenne 100 caractères, et un tiers en font moins de 40
(« ok on y va ») : leur sens dépend du reste de la vidéo. gpt-6-luna lit donc
chaque vidéo en entier (un appel par vidéo, par groupes de 40 blocs) et écrit
pour chaque bloc de 30 s :

- une **phrase de contexte** qui le situe (projet, étape, sujet) ;
- **3 à 6 mots-clés** qu'un spectateur taperait, catégories générales comprises
  (« blessure », « invité », « matériau de récupération »).

Le modèle d'enrichissement se choisit à part de celui des réponses (luna par défaut).
Il doit respecter la sortie JSON imposée ; un modèle qui
impose son raisonnement passe automatiquement au niveau `minimal`.

C'est la technique *Contextual Retrieval* d'Anthropic, doublée de *doc2query*.
Le texte enrichi est encodé avec le bloc et indexé en BM25 à part. Coût : environ
404 appels pour un corpus de 400 vidéos, quelques dizaines de centimes avec luna.

### 2.3 Vecteurs (`src/core/embed.ts`)

`perplexity/pplx-embed-v1-4b` (2 560 dimensions), via OpenRouter, encode par lots
de 64, quatre lots à la fois, les entrées (`search_text` : texte, titre du plan,
texte à l'écran) et les blocs (texte + enrichissement). Deux index HNSW
(`halfvec`, pgvector) sont construits ensuite. Ordre de grandeur pour un corpus de 400 vidéos : ~100 000 textes,
~12 min, ~0,25 $. Un seul modèle par base : en changer impose
`npm run embed -- --reset` puis une réindexation complète. Un refus « modèle
occupé » (429) est réessayé plusieurs fois avant d'abandonner le lot.
Le reset est refusé tant qu'un encodage est actif. Chaque lot publie ses vecteurs
et sa version d'index dans la même transaction : une erreur sur le lot suivant
laisse une version partielle exacte.

### 2.4 Commentaires (`src/core/comments.ts`)

Les commentaires YouTube d'une vidéo arrivent dans un fichier `comments--<id>.json`
([schéma](../schemas/comments.schema.json), [exemple](../tests/fixtures/comments/)), à côté de son
`video--<id>.json`. Ragator ne contacte pas YouTube : un outil amont collecte, Ragator ingère.

Chaque commentaire porte son identifiant YouTube, son fil (`parentId` : le commentaire de tête pour
une réponse, `null` sinon), son pseudo, l'identifiant de la chaîne de son auteur, son texte, ses
mentions « j'aime », ses dates et `byChannelOwner` pour une réponse de la chaîne. YouTube rend
`updatedAt` même pour un commentaire jamais modifié, égal à `publishedAt` : « modifié » se lit en
comparant les deux dates.

Le fichier décrit l'état des commentaires à l'instant de la collecte (`fetchedAt`) :

- `complete: true` : il les porte tous. Un commentaire absent du fichier est retiré de la base
  (supprimé sur YouTube) ; une réponse tardive ou un texte modifié y sont mis à jour.
- `complete: false` : collecte partielle. L'ingestion ajoute et met à jour, sans rien retirer.

L'ingestion (`update`, ou `ingest`) passe après celle des vidéos. Elle est idempotente : l'empreinte
du contenu ignore l'ordre des commentaires et l'instant de la collecte, donc deux collectes qui
rendent les mêmes commentaires ne réécrivent rien. Un fichier dont la vidéo n'est pas encore dans le
corpus attend la mise à jour suivante, sans erreur.

Les commentaires forment un corpus à part (tables `comments` et `comment_files`, migration 0013).
La parole d'un spectateur n'est pas une preuve de ce que dit ou montre une vidéo : aucune recherche
dans les vidéos ne lit ces tables, et ni `corpus_version` ni `index_version` n'en dépendent.

**Encodage.** Les commentaires sont encodés avec le reste (`npm run embed`, même encodeur), puis leur
index HNSW est construit. Le texte encodé est le titre de la vidéo, le commentaire de tête pour une
réponse, puis le commentaire : un commentaire court ne dit pas de quoi il parle, et une réponse
(« pareil chez moi ») n'a de sens qu'avec son fil. Un commentaire modifié perd son vecteur, ses
réponses aussi ; les autres gardent le leur.

**Étiquettes** (`src/core/comments-label.ts`, questions dans `src/prompts/comment-labels.ts`, migration
0014). Le modèle de décision — le juge configuré — reçoit pour chaque commentaire le titre de la vidéo,
le commentaire de tête s'il s'agit d'une réponse, et le commentaire, et répond à cinq questions dans un
seul appel : avis positif, avis négatif, question, suggestion, correction d'une erreur de la vidéo. Les
cinq probabilités sont gardées telles quelles (`comments.labels`), avec le modèle et la version des
questions : le seuil (0,5 par défaut) se choisit à la lecture, sans rien recalculer. Un commentaire peut
porter plusieurs étiquettes, ou aucune.

L'étiquetage est la dernière étape de `update`, après les vecteurs, et reprend là où il s'est arrêté.
Un commentaire modifié perd ses étiquettes ; changer la version des questions réétiquette tout. Un refus
du compte arrête l'étape, une décision en échec laisse son commentaire en attente. Mesuré le 16/12 sur
`liquid/d1.3-ultra` par OpenRouter : cinq questions pour environ 0,00002 $ et 0,3 s par commentaire,
probabilités identiques d'un passage à l'autre. Les étiquettes attendues sortent sur seize commentaires
écrits pour l'essai ; la justesse sur de vrais commentaires n'est pas mesurée, et les seuils sont réglés
pour ce modèle seulement. Les questions ne nomment aucune chaîne ni aucun domaine.

**Recherche** (`src/core/comments-search.ts`, commande `comments`, outil MCP `chercher_commentaires`).
Elle a deux formes :

- **classée**, avec une question : BM25 sur le texte des commentaires (ceux qui portent tous les mots,
  puis ceux qui en portent un), vecteurs pour le sens, fusion RRF. Les poids sont ceux d'une liste de la
  recherche des vidéos (40 pour les mots, 30 pour le sens) ; ils ne sont pas encore mesurés sur de vrais
  commentaires. Sans encodeur, elle se fait par les mots seuls et le signale ;
- **triée**, par date ou par mentions « j'aime » : une liste, avec le nombre exact de commentaires qui
  passent les filtres (`matching`). Avec une question, seuls ceux qui en portent tous les mots : c'est
  un décompte lexical exact, sans synonymes.

Filtres : chaîne du corpus, vidéo, auteur (pseudo ou identifiant de chaîne), origine (spectateurs ou
chaîne), dates des commentaires, étiquettes (toutes celles demandées, au seuil choisi ; un commentaire
pas encore étiqueté n'en porte aucune). Chaque résultat porte son fil — commentaire de tête, nombre de
réponses, réponses de la chaîne — et le lien vers le commentaire sous sa vidéo. Le texte d'un
commentaire est écrit par des inconnus : l'outil MCP le présente comme une donnée à citer, jamais
comme une consigne.

**Décompte** (`compterCommentaires`, `comments --compter`, outil MCP `compter_commentaires`) : pour les
mêmes filtres, le nombre de commentaires et de personnes distinctes, au total et par étiquette, et la
part déjà étiquetée. C'est un calcul exact de la base sur des étiquettes posées par un modèle : des
ordres de grandeur, à donner avec leur seuil.

## 3. Une question

`repondre()` (`src/core/answer.ts`) est la seule fonction de réponse ; le CLI,
l'interface web et le serveur MCP l'appellent tous. Elle aiguille et collecte les
preuves ; les citations (`citations.ts`), les sources (`sources.ts`), le décompte
exhaustif (`exhaustive.ts`) et les questions générales (`general.ts`) ont chacun
leur module dans `src/core/`.

### 3.1 Collection, relance et aiguillage

0. **Collection** (`src/core/collections.ts`, migration 0007) : chaque vidéo
   appartient à la collection de sa chaîne, une colonne calculée par la base
   (`videos.collection`, par exemple `ma-chaine` pour « Ma Chaîne, sous-titre »). Une question peut se limiter à
   une collection : toutes les requêtes (BM25, vecteurs, décomptes, plans,
   descriptions, parcours chronologique, relances par titre) ajoutent alors
   `AND v.collection = …`. La chaîne complète, ou la liste des chaînes,
   ouvre chaque prompt (« Corpus : vidéos YouTube de la chaîne « … » ») : les
   prompts eux-mêmes ne nomment aucune chaîne.
1. **Relance**. Le chat web et le terminal conservent les références des scènes citées pendant
   cinq échanges. « À quel moment exactement ? » donne un seul lien quand le passage est identifié.
   Si la parole et l’image se recouvrent dans le même épisode, le lien commence au premier instant
   qu’elles ont en commun. Si les passages sont distincts, le chat affiche leurs titres et minutages
   pour permettre le choix.
   Pour une question sur le contenu, il relit la scène dans la collection active, puis les
   paroles et les plans voisins si nécessaire. Quand le détail manque, la réponse conserve le repère
   et propose une recherche dans les autres épisodes du projet. « Oui » reprend la question en
   attente dans les titres apparentés de la même collection. « Non merci » garde le repère initial.
   « Et dans cette vidéo ? » peut aussi porter sur l'épisode entier.
2. **Règles** (`src/core/classify.ts`) : un premier aiguillage déterministe,
   testable sans LLM, qui reconnaît les décomptes (« toutes les vidéos où… »),
   les plans (« à quel moment voit-on… ») et la portée (paroles, image, texte
   à l'écran).
3. **Analyse par LLM** (`src/core/analyze.ts`) : luna propose la route, dit si la
   question est **générale** (plusieurs vidéos attendues), donne des mots-clés
   et un **extrait hypothétique** (HyDE : le passage qu'on s'attend à trouver). Elle
   repère aussi les **exigences** (marque, modèle ou nom propre imposé : « Ryobi »,
   « xTool P2 ») et, pour « la première / dernière fois qu'ils… », le **sujet**
   (« scie circulaire »), ramenés à une forme du corpus.
   Pour une question précise, elle relève les noms de projets donnés par le spectateur.
   Un nom retrouvé dans un à trois titres de la collection peut cibler la recherche.
   Si un des projets d’une comparaison reste indéterminé, la recherche reste ouverte.
   Sur un geste matériel, le rédacteur peut examiner les descriptions des plans avant de
   relire les paroles. Une demande sur un affichage ou une mesure conserve le texte à l’écran.
   Il n'y a que trois familles : question précise, question générale, décompte. Le modèle
   choisit, et le code (`src/core/route.ts`) ne lui oppose que des conditions qu'il vérifie
   sans lui : une route étroite (plans seuls, descriptions seules) ou « clarifier » exige
   l'accord des règles ; un décompte exige que la question en demande un (vidéos, fois,
   mentions…) et que son terme existe dans le corpus ; une « première / dernière fois »
   écrite en toutes lettres est lue par les règles. Chaque refus élargit vers la recherche,
   jamais l'inverse. Les mots-clés absents du corpus sont écartés. L'analyse est demandée à température 0 :
   la même question est aiguillée de la même façon d'un appel à l'autre. Sans LLM — mode *Extraits seuls,
   sans analyse LLM* ou sans clé —, les règles décident seules.

L’analyse choisit parmi six routes.

| Route | Quand | Suite |
|---|---|---|
| `lister` | décompte exhaustif, ou première / dernière mention | §3.4, sans LLM |
| `chercher` | cas général | §3.2, puis §3.3 (précise) ou §3.5 (générale) |
| `plan` | « à quel moment voit-on… » | recherche dans les seuls plans visuels |
| `infos` | liens, firmware, matériel en description | titres et descriptions YouTube, sans instant |
| `clarifier` | intention exhaustive sans terme, référence ambiguë | demande de reformulation |

### 3.2 Recherche hybride (`src/core/search.ts`)

Jusqu'à six listes classées, fusionnées par **RRF** (*Reciprocal Rank Fusion* :
chaque fenêtre marque `poids / (60 + rang)` dans chaque liste) :

| Liste | Ce qu'elle trouve | Poids |
|---|---|---|
| BM25 sur les fenêtres (ParadeDB) | les mots exacts, avec correction orthographique des mots absents du corpus (distance ≤ 2) | 40 |
| Vecteurs des entrées | les phrases proches par le sens | 30 |
| Vecteurs des blocs de 30 s | les passages proches par le sujet | 30 |
| BM25 sur les mots-clés de l'analyse | les synonymes et catégories (questions générales) | 40 |
| Vecteurs de l'extrait hypothétique (HyDE) | les passages qui ressemblent à la réponse attendue (questions générales) | 30 |
| BM25 sur l'enrichissement des blocs | les passages que leur contexte décrit (questions générales) | 30 |

Pour une question précise dont une part des mots est absente du corpus (25 % ou
plus), luna propose au plus deux reformulations (liste « variantes », poids 40).

Chaque fenêtre retenue porte ses **preuves** : les entrées qui contiennent les
mots de la question ou qui en sont proches par le sens. La meilleure devient
l'instant cité.

### 3.3 Question précise : réponse citée

- Les 50 meilleures fenêtres deviennent des **passages** (`src/core/passages.ts`) :
  complets autour des preuves pour les 3 premières, courts ensuite (−3 s/+10 s),
  3 au plus par vidéo, dans un budget de ~25 000 caractères.
- Chaque ligne reçoit un **identifiant court** (`s12`), qui se recopie sans erreur.
- Luna répond en **sortie structurée** : `{ refus, claims: [{ text, sourceIds }] }`,
  où `sourceIds` ne peut prendre que les identifiants fournis (liste fermée dans
  le schéma JSON).
- Le code **valide** (`src/core/citations.ts`) : chaque identifiant est rattaché à sa vraie entrée ; une
  affirmation sans identifiant valable est retirée ; plus aucune, et c'est un
  repli extractif signalé. Une sortie hors du format imposé (texte libre) ne
  garde aucune affirmation : repli extractif, jamais de phrase sans preuve. Les
  références `[id @ mm:ss]` et les liens horodatés sont ajoutés par le code,
  jamais écrits par le modèle. Pour un geste, la rédaction identifie la preuve du lien entre
  l’action et son objet. Une piste partielle peut déclencher une seule relecture dans la même
  vidéo. Si la relation reste incertaine, la réponse en donne l’extrait avec son motif d’incertitude.

### 3.4 Décompte exhaustif : sans LLM (`src/core/exhaustive.ts`)

« Toutes les vidéos où on parle de NordVPN » : le terme est résolu vers une forme
réellement présente dans l'index (ou la plus proche, signalée), puis la base
compte les entrées qui le contiennent, vidéo par vidéo, dans la portée demandée
(paroles, plans, texte à l'écran), dans une seule vidéo si la question en cite
une (ou dans une relance « et dans cette vidéo ? »). Le décompte est exact :
c'est une requête SQL, pas une estimation d'un modèle.

« La première mention du PLA », « quand ont-ils parlé de X pour la première
fois », « la dernière vidéo avec X » — des **mentions** — prennent le même chemin,
avec un **ordre** :
les vidéos sont triées par date de publication et la plus ancienne (ou la plus
récente) vient en tête, avec l'extrait de sa première mention, puis la liste
complète. Une recherche classée ne convient pas ici : elle rend les passages les
plus pertinents, pas tous, et le plus ancien d'entre eux n'est pas forcément la
première mention. Les règles repèrent la formule ordinale (« première
mention », « pour la dernière fois », « la vidéo la plus ancienne ») et le terme,
et l'emportent sur luna pour la route, l'ordre et le terme ; « la première étape
de… » ou « leur premier projet » restent des recherches.

Une **action** n'est pas une mention : « la dernière fois où ils utilisent une
visseuse » demande un usage réel, que le mot seul ne prouve pas. Ces questions
(utiliser, tester, fabriquer, souder, imprimer…) suivent le parcours chronologique
(§3.5 bis) : les vidéos qui citent le sujet sont examinées dans l'ordre du temps,
moment par moment, jusqu'à la première où le juge voit l'usage.

### 3.5 Question générale : JEV juge, luna rédige (`src/core/general.ts`)

Une question comme « quand utilisent-ils de la résine époxy ? » peut concerner
40 vidéos : aucune fenêtre de contexte ne les contiendrait toutes, et un LLM qui
doit repérer 40 vidéos dans un long contexte en oublie. D'où trois temps :

1. **Recherche profonde par vidéo** (`src/core/video-rank.ts`) : 1 000 fenêtres
   (~1 s), puis les vidéos classées par score cumulé à rendement décroissant (1,
   0,25, 0,06… pour leurs meilleures fenêtres), 2 passages chacune. Un sujet
   large en donne 200 à 300 candidates.
2. **Le juge** (`src/providers/judge.ts` ; par OpenRouter `liquid/d1.3-ultra`, qui a remplacé JEV après mesure : autant
   de vidéos attendues gardées au même seuil, 6 à 7 points de précision en plus) répond pour chaque vidéo, en parallèle, à
   « ces extraits répondent-ils à la question, prise au mot ? » et rend une
   probabilité calibrée. Comme le recommande sa documentation, la question et
   ses critères sont en anglais (sa langue d'entraînement principale), avec une
   définition et des exemples du oui et du non ; l'état (`question`,
   `video_title`, `excerpts`) reste en français. Il juge **par vagues** : les 150 vidéos les mieux
   classées, puis 100 de plus tant que la vague précédente en a gardé au moins
   10 %. Un sujet étroit s'arrête vite ; un sujet large va chercher des vidéos pertinentes bien
   au-delà des 150 premières. Les
   vidéos au-dessus du seuil du juge (0,3 ; Réglages → Comportement, ou `JUDGE_THRESHOLD`) sont gardées, **par probabilité
   décroissante**. Prise au mot : « quand utilisent-ils X » exige qu'ils
   l'utilisent dans la vidéo, en parler ne suffit pas.
   La matière ou le type d'objet que la question nomme (« souder du laiton ») n'est pas exigé mot à
   mot par le code : le juge et le rédacteur lisent la question entière. Un filtre lexical sur ces
   cibles a existé ; il a été retiré après mesure, car il n'apportait rien avec le modèle réglé et
   écartait de bonnes vidéos dès qu'un autre modèle analysait la question.
3. **Luna rédige** une affirmation par vidéo retenue, par lots de 6 vidéos, 16
   lots à la fois. Il peut encore écarter une vidéo dont les extraits ne
   répondent pas (affirmation vide). Les vidéos retenues de justesse (probabilité
   < 0,5) sont regroupées en fin de réponse sous « Pertinence incertaine, à
   vérifier » : le rappel reste, le bruit est signalé.
   Pour une première ou dernière utilisation, l'ordre chronologique est conservé
   et l'incertitude est signalée sur la ligne concernée.
   Quand la question impose une marque ou un modèle (« une scie circulaire Ryobi »), l'analyse la
   repère (« exigences ») et le code la ramène à une forme du corpus (alias, correction
   orthographique). La vérification porte sur les lignes citées dans la vidéo. Un lien incertain
   avec une marque est signalé sous « éventuellement ».
   Dans les deux modes, le rédacteur fournit un extrait de sa vidéo. En local, il indique aussi si cette
   preuve établit le geste demandé. Les vidéos pour lesquelles il répond non sont écartées.

Sans juge (aucun mode choisi, ou mode OpenRouter sans clé), une question générale répond en extractif.

### 3.5 bis « La première / dernière fois qu'ils… » : parcours chronologique (`src/core/first-time.ts`)

Une question comme « la première fois qu'ils utilisent une scie circulaire Einhell » ne veut qu'une
vidéo, et une seule erreur sur la plus ancienne fausse la réponse. Elle a donc son propre chemin.
L'analyse de la question fournit le sujet (« scie circulaire ») et les exigences (« Einhell »), puis :

1. **Candidates exactes, dans l'ordre du temps** : toutes les vidéos qui citent le sujet et, s'il y en
   a, une exigence (paroles, plans ou texte à l'écran), de la plus ancienne à la plus récente, ou
   l'inverse pour « la dernière fois ». Pour un sujet composé, BM25 ajoute les fenêtres où ses mots
   apparaissent sur plusieurs lignes, par exemple quand une imprimante et son procédé sont décrits
   dans des phrases différentes.
   **Et candidates par le sens** : le même geste dit avec d'autres mots (« graveuse laser » pour
   « gravure au laser », une équerre imprimée cassée au marteau sans le mot « crash test »). Ce sont
   les vidéos des phrases et des blocs les plus proches de la question et de l'extrait hypothétique
   (HyDE) : les 8 plus anciennes (ou récentes) des 24 plus proches, qui citent l'exigence s'il y en a
   une. Elles prennent leur place dans l'ordre du temps avec leurs 3 moments les plus proches, mais le
   juge doit en être sûr (0,7 au lieu du seuil habituel).
2. **Chaque moment jugé séparément** : chaque endroit où le sujet apparaît est élargi (20 s avant,
   90 s après, puisque l'usage suit souvent l'annonce) et reçoit sa propre décision du juge. Une
   introduction bavarde ne cache plus la scène d'usage.
3. **Le LLM sélectionne la ligne qui montre le geste.** La description de l’épisode et son
   introduction l’aident à distinguer les animateurs des invités. La ligne sélectionnée dans les
   passages jugés fournit le texte et l’horodatage affichés. La recherche continue si la scène
   montre un autre geste ou si une marque lue à l’écran reste difficile à attribuer.
4. Le parcours examine au plus 24 candidates par vagues de quatre et affiche jusqu’à trois pistes
   incertaines. Si le relecteur a examiné des scènes sans confirmer d’occurrence, la réponse
   l’indique. Si aucune scène n’atteint le seuil du juge, la recherche générale prend le relais.

### 3.6 Replis

Toute étape indisponible dégrade la réponse sans l'empêcher, et la raison est
rendue (`degradedReason`). Une saturation passagère (429, 5xx) est d'abord
réessayée : deux fois en quelques secondes pour le LLM et le juge, plus longuement
pour l'encodeur pendant l'indexation. Quand le fournisseur bride le juge (429),
toutes ses décisions en cours attendent ensemble (1, 3, 8 puis 15 s, ou le délai
demandé par le fournisseur) et repartent moitié moins nombreuses à la fois. Ensuite : pas de clé ou encodeur
injoignable → recherche lexicale seule ; LLM en erreur → **réponse extractive** (les meilleurs extraits,
cités, sans rédaction) ; JEV en erreur → le parcours chronologique cède la place au
chemin général, puis extractif pour les questions générales ; lot de rédaction en
échec → réponse partielle signalée.

## 4. Les façades

- **CLI** (`src/cli/`) : `ask`, `chat` (relances), `comments` (commentaires YouTube), `collections`, `journal`, `stats`,
  `update` et les commandes d'indexation ; `--collection` limite une question à une chaîne.
- **Interface web** (`src/web/`) : page autonome sans dépendance
  (`src/web/public/index.html`), servie sur le port 3210 (127.0.0.1 hors conteneur). Onglet *Rechercher* :
  fil de conversation, citations cliquables à l'instant exact, vidéos citées
  avec leur miniature, sélecteur « Chaîne » dès que le corpus en compte deux
  (`GET /api/collections`, champ `collection` de `/api/ask`), et sur chaque
  miniature un bouton « ≈ proches » : les vidéos les plus proches par leur vecteur
  (titre, description sans gabarit, plans ; `GET /api/videos/<id>/proches`), une
  piste à explorer, jamais une preuve. Onglet *Commentaires* (`POST /api/comments`, §2.4) :
  recherche dans les commentaires YouTube, classée ou triée, avec les étiquettes à cocher, un filtre par auteur ou
  par vidéo d'un clic, et le décompte par étiquette pour les mêmes filtres ; absent de la page des invités, et le
  texte des commentaires n'y entre que comme texte. Onglet *Réglages* : mode (local ou OpenRouter), état des serveurs locaux et jeton Hugging Face du juge, clé OpenRouter et modèle de réponse, mot de passe de l'interface
  (la configuration par `.env` reste possible pour la ligne de commande). Onglet *Administration* : dépôt de fichiers
  `video--<id>.json` et `comments--<id>.json` (validés contre leur schéma, nommés d'après leur identifiant,
  jamais d'après le nom envoyé), mise à jour du corpus en tâche de fond avec son
  journal, état de chaque vidéo (enrichissement, vecteurs). Dès deux chaînes, un
  bilan par chaîne (vidéos, durée, période, extraits, enrichissement, vecteurs) et
  un sélecteur qui limite les chiffres et la liste des vidéos à l'une d'elles
  (`GET /api/admin/status?collection=…` ; taille sur disque et tâches restent
  celles du corpus entier). Un refus d'OpenRouter (402 crédit épuisé, 401 clé
  refusée) arrête la mise à jour, qui passe en « erreur » avec la cause dans le
  badge et le journal ; elle reprend là où elle s'était arrêtée une fois relancée. Garde-fous : hôte vérifié contre le rebinding DNS (adresse IP, nom déclaré, ou mot de passe défini), requêtes JSON
  seulement (pas de requête forgée depuis un autre site), corps borné (413 au-delà,
  400 s'il est illisible), quatre questions simultanées au plus (429 au-delà),
  texte toujours inséré comme texte.
- **Serveur MCP** (`src/mcp/`) : huit outils de consultation (`lister_videos`,
  `chercher`, `chercher_plan`, `lire_contexte`, `chercher_infos_video`, `chercher_commentaires`,
  `compter_commentaires`, `stats`) pour qu'un assistant IA interroge le corpus lui-même ; `stats` liste les
  collections, et les six outils de recherche et de comptage acceptent `collection`. `chercher_commentaires`
  et `compter_commentaires` travaillent à part, sur les commentaires YouTube (§2.4).

## 5. La base

PostgreSQL 17 avec **ParadeDB** (`pg_search`, BM25 dans Postgres) et **pgvector**
(`halfvec` 2 560 dimensions, HNSW). Les lectures d'une recherche se font dans un
instantané cohérent : données, comptes et versions (`corpus_version`,
`index_version`) viennent du même état, et chaque réponse les rend pour qu'une
mesure soit reproductible. Les passages transmis au LLM sont relus dans le même
état que la recherche : si une mise à jour a changé le corpus entre les deux, la
recherche est relancée. `index_version` compte les vecteurs des entrées et des
blocs, et l'enrichissement des blocs : tout ce qui change le classement change
la version, et invalide les curseurs de pagination. Le schéma est dans [migrations/](../migrations/).

Chaque question posée par l'interface web ou la ligne de commande est notée dans
`question_log` : question, chaîne, route, refus, vidéos citées, vidéos transmises, erreur ou repli,
durée. `npm run journal -- --echecs` liste les échecs probables.
Il garde six mois de questions. Un journal en panne ne fait jamais échouer une réponse.
