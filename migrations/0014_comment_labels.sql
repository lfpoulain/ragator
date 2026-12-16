-- Étiquettes des commentaires : pour chaque commentaire, la probabilité (0 à 1) rendue par le modèle de
-- décision à chaque question de `src/prompts/comment-labels.ts` (avis positif, avis négatif, question,
-- suggestion, correction). On garde les probabilités, pas des cases : le seuil se choisit à la lecture,
-- sans rien recalculer. Un commentaire peut porter plusieurs étiquettes, ou aucune.
ALTER TABLE comments ADD COLUMN labels jsonb;
-- Version des questions qui ont produit ces probabilités : la changer réétiquette tout (`comments-label.ts`).
ALTER TABLE comments ADD COLUMN labels_version text;
-- Modèle de décision qui les a rendues. Un autre modèle ne note pas à la même échelle.
ALTER TABLE comments ADD COLUMN labels_model text;

-- Commentaires à étiqueter : l'étiquetage les lit par lots, l'état du corpus les compte.
CREATE INDEX comments_pending_labels_idx ON comments (id) WHERE labels IS NULL;
