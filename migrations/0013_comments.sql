-- Commentaires YouTube des vidéos du corpus, lus dans un fichier `comments--<id>.json` par vidéo
-- (`schemas/comments.schema.json`, `src/core/comments.ts`). Un corpus à part : la parole des spectateurs
-- n'est jamais une preuve de ce que dit ou montre une vidéo, et aucune recherche dans les vidéos ne lit
-- ces tables (elles ont leur propre recherche, `src/core/comments-search.ts`). La collection d'un
-- commentaire est celle de sa vidéo.
CREATE TABLE comments (
  id                bigserial PRIMARY KEY,
  -- Identifiant YouTube du commentaire.
  comment_id        text NOT NULL UNIQUE,
  video_id          text NOT NULL REFERENCES videos(video_id) ON DELETE CASCADE,
  -- Réponse : identifiant YouTube du commentaire de premier niveau de son fil ; NULL pour celui-ci.
  parent_id         text,
  -- Pseudo affiché par YouTube, et identifiant de la chaîne de l'auteur quand YouTube le donne
  -- (le pseudo change, l'identifiant non : c'est lui qui compte les personnes).
  author            text NOT NULL,
  author_channel_id text,
  -- Écrit par la chaîne qui a publié la vidéo.
  by_channel_owner  boolean NOT NULL,
  text              text NOT NULL,
  likes             integer NOT NULL CHECK (likes >= 0),
  published_at      timestamptz NOT NULL,
  -- Dernière modification par son auteur. YouTube la rend même pour un commentaire jamais modifié, égale
  -- à published_at : « modifié » se lit updated_at > published_at, pas updated_at IS NOT NULL.
  updated_at        timestamptz,
  -- Empreinte du texte : repère un commentaire modifié.
  text_hash         text NOT NULL,
  -- Texte encodé : le titre de la vidéo, le commentaire de tête pour une réponse, puis le commentaire
  -- (`commentEmbedText`). Son empreinte efface le vecteur quand il change.
  embed_text        text NOT NULL,
  embed_hash        text NOT NULL,
  -- Même encodeur que les entrées et les blocs ; calculé par `npm run embed`.
  embedding         halfvec(2560),
  CHECK (parent_id IS NULL OR parent_id <> comment_id)
);
CREATE INDEX comments_video_idx ON comments (video_id, published_at);
-- Commentaires sans vecteur : l'encodage les lit par lots et chaque recherche en compte le reste. Sans
-- cet index, les deux parcourraient toute la table (plusieurs centaines de milliers de lignes).
CREATE INDEX comments_pending_vector_idx ON comments (id) WHERE embedding IS NULL;
-- Fil d'un commentaire : ses réponses, dont celles de la chaîne.
CREATE INDEX comments_parent_idx ON comments (parent_id) WHERE parent_id IS NOT NULL;

-- Recherche par mots dans le texte des commentaires. Sans tampon d'écriture, comme les autres index BM25
-- (migration 0010). L'index vectoriel HNSW est construit après l'encodage (`src/db/vector-index.ts`).
CREATE INDEX comments_search_idx ON comments
  USING paradedb (id, (text::pdb.simple('stemmer=french', 'ascii_folding=true')))
  WITH (key_field = 'id');
ALTER INDEX comments_search_idx SET (mutable_segment_rows = 0);

-- Dernier fichier de commentaires ingéré pour chaque vidéo : son empreinte rend l'ingestion idempotente.
CREATE TABLE comment_files (
  video_id     text PRIMARY KEY REFERENCES videos(video_id) ON DELETE CASCADE,
  content_hash text NOT NULL,
  -- Instant de la collecte, déclaré par le fichier.
  fetched_at   timestamptz NOT NULL,
  -- Le fichier portait tous les commentaires publics de la vidéo à cet instant.
  complete     boolean NOT NULL,
  ingested_at  timestamptz NOT NULL DEFAULT now()
);
